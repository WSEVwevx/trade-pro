import { describe, expect, it } from 'vitest';
import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { advance, compareFingerprints, expired, fingerprint, latest, objectName, parseName, tiersFor } from '../shared/ops/backupPlan';
import { emptyJournal, testify, type JournalDoc } from '../shared/journal/doc';
import type { JFill } from '../shared/journal/model';
import { newKeyPair, readState, restoreTo, runBackup, verifyLatest } from '../server/ops/backup';
import { LocalDirStore, ParStore } from '../server/ops/store';
import { notifierFrom } from '../server/ops/notify';

const H = 3_600_000, D = 24 * H;
const T0 = Date.UTC(2026, 10, 21, 15, 30, 0);
let seq = 0;
const fill = (side: 1 | -1, qty: number, price: number, t: number): JFill => ({ id: `F${++seq}`, account: 'A', symbol: 'NQ', contract: 'NQZ6', side, qty, price, t, commission: 2.25, source: 'paper', simulated: true });
function journal(): JournalDoc {
  const d = emptyJournal();
  d.fills.push(fill(1, 1, 20000, T0), fill(-1, 1, 20010, T0 + 60_000), fill(-1, 2, 20020, T0 + 120_000), fill(1, 2, 20030, T0 + 180_000));
  return testify(d, [{ subject: 'T:F1', field: 'setup', value: 'ORB' }, { subject: 'T:F1', field: 'notes', value: 'café ✓ "quoted"' }], T0);
}
const tmp = () => mkdtempSync(path.join(tmpdir(), 'tp-ops-'));

describe('backup tiers', () => {
  it('writes hourly always, daily once per UTC day, monthly once per UTC month', () => {
    let s = {};
    expect(tiersFor(T0, s)).toEqual(['hourly', 'daily', 'monthly']);
    s = advance(T0, s, ['hourly', 'daily', 'monthly']);
    expect(tiersFor(T0 + H, s)).toEqual(['hourly']);
    expect(tiersFor(T0 + D, s)).toEqual(['hourly', 'daily']);
    expect(tiersFor(Date.UTC(2026, 11, 1, 0, 5), s)).toEqual(['hourly', 'daily', 'monthly']);
  });
  it('a failed write does not mark the day as done', () => {
    expect(tiersFor(T0 + H, advance(T0, {}, ['hourly']))).toEqual(['hourly', 'daily', 'monthly']);
  });
  it('names round-trip and expire by tier', () => {
    const n = objectName('hourly', T0, 'tp-a.example');
    expect(n).toBe('hourly/20261121T153000Z-tp-aexample.json.age');
    expect(parseName(n)).toEqual({ tier: 'hourly', time: T0, host: 'tp-aexample' });
    expect(expired(n, T0 + 47 * H)).toBe(false);
    expect(expired(n, T0 + 49 * H)).toBe(true);
    expect(expired(objectName('daily', T0, 'a'), T0 + 29 * D)).toBe(false);
    expect(expired(objectName('daily', T0, 'a'), T0 + 31 * D)).toBe(true);
    expect(expired(objectName('monthly', T0, 'a'), T0 + 300 * D)).toBe(false);
    expect(parseName('hourly/../../etc/passwd')).toBeNull();
  });
  it('latest picks the newest across tiers and ignores strangers', () => {
    expect(latest([objectName('monthly', T0, 'a'), objectName('hourly', T0 + H, 'a'), 'notes.txt'])).toBe(objectName('hourly', T0 + H, 'a'));
    expect(latest([])).toBeNull();
  });
  it('fingerprints catch a single changed price', () => {
    const a = journal(), b = journal();
    b.fills[1] = { ...b.fills[1], price: 20011 };
    expect(compareFingerprints(fingerprint(a), fingerprint(a))).toEqual([]);
    expect(compareFingerprints(fingerprint(a), fingerprint(b)).join(' ')).toMatch(/net P&L/);
  });
});

describe('encrypted backup round trip (local store)', () => {
  it('backs up, verifies, then rebuilds a deleted data folder byte for byte', async () => {
    const data = tmp(), store = new LocalDirStore(path.join(tmp(), 'store'));
    const doc = journal();
    const original = JSON.stringify(doc);
    await fs.writeFile(path.join(data, 'journal.json'), original);
    const media = JSON.stringify({ schemaVersion: 1, items: { x: { mime: 'image/png', at: 1, name: 'a', data: 'AAAA' } } });
    await fs.writeFile(path.join(data, 'media.json'), media);
    const { identity, recipient } = await newKeyPair();

    const r = await runBackup({ dataDir: data, store, recipient, host: 'a', now: T0 });
    expect(r.written).toHaveLength(3);
    expect(r.fingerprint.trades).toBe(2);
    const stored = await store.get(r.written[0]);
    expect(Buffer.from(stored).toString('latin1')).toMatch(/^age-encryption\.org\/v1/);
    expect(Buffer.from(stored).toString('latin1')).not.toContain('ORB');

    const v = await verifyLatest({ dataDir: data, store, identity, now: T0 + 60_000 });
    expect(v).toMatchObject({ ok: true, problems: [] });

    // Disaster: the data folder is gone. Rebuild from the store and the key alone.
    await fs.rm(data, { recursive: true });
    const rebuilt = tmp();
    const back = await restoreTo({ store, identity, targetDir: rebuilt });
    expect(await fs.readFile(back.file, 'utf8')).toBe(original);
    expect(await fs.readFile(path.join(rebuilt, 'media.json'), 'utf8')).toBe(media);
    expect(back.fingerprint).toEqual(fingerprint(doc, { media: JSON.parse(media) }));
    expect(back.fingerprint.counts.media).toBe(1);
  });

  it('refuses to back up a damaged journal and keeps the previous backups', async () => {
    const data = tmp(), store = new LocalDirStore(path.join(tmp(), 'store'));
    const { recipient } = await newKeyPair();
    const bad = journal(); (bad.fills[0] as unknown as { price: string }).price = 'oops';
    await fs.writeFile(path.join(data, 'journal.json'), JSON.stringify(bad));
    await expect(runBackup({ dataDir: data, store, recipient, host: 'a', now: T0 })).rejects.toThrow(/failed validation/);
    expect(await store.list()).toEqual([]);
  });

  it('verification fails loudly for a wrong key, a tampered file and a stale backup', async () => {
    const data = tmp(), dir = path.join(tmp(), 'store'), store = new LocalDirStore(dir);
    await fs.writeFile(path.join(data, 'journal.json'), JSON.stringify(journal()));
    const k = await newKeyPair(), other = await newKeyPair();
    const r = await runBackup({ dataDir: data, store, recipient: k.recipient, host: 'a', now: T0 });
    expect((await verifyLatest({ dataDir: data, store, identity: other.identity, now: T0 })).ok).toBe(false);
    expect((await verifyLatest({ dataDir: data, store, identity: k.identity, now: T0 + 5 * H })).problems.join(' ')).toMatch(/min old/);
    const f = path.join(dir, r.written[0]); const b = await fs.readFile(f); b[b.length - 5] ^= 0xff;
    for (const n of r.written) await fs.writeFile(path.join(dir, n), b);
    const v = await verifyLatest({ dataDir: data, store, identity: k.identity, now: T0 });
    expect(v.ok).toBe(false);
    expect((await readState(data)).lastVerify?.ok).toBe(false);
  });

  it('a restore keeps the existing journal aside instead of overwriting it', async () => {
    const data = tmp(), store = new LocalDirStore(path.join(tmp(), 'store'));
    await fs.writeFile(path.join(data, 'journal.json'), JSON.stringify(journal()));
    const k = await newKeyPair();
    await runBackup({ dataDir: data, store, recipient: k.recipient, host: 'a', now: T0 });
    const r = await restoreTo({ store, identity: k.identity, targetDir: data, now: T0 });
    expect(r.keptAside).toMatch(/before-restore-/);
    expect((await fs.readdir(data)).filter((f) => f.startsWith('journal.json'))).toHaveLength(2);
  });

  it('local store prunes expired copies only', async () => {
    const data = tmp(), store = new LocalDirStore(path.join(tmp(), 'store'));
    await fs.writeFile(path.join(data, 'journal.json'), JSON.stringify(journal()));
    const k = await newKeyPair();
    for (let i = 0; i < 60; i++) await runBackup({ dataDir: data, store, recipient: k.recipient, host: 'a', now: T0 + i * H });
    const names = await store.list();
    expect(names.filter((n) => n.startsWith('hourly/')).length).toBeLessThanOrEqual(49);
    expect(names.filter((n) => n.startsWith('daily/'))).toHaveLength(4); // 60 h from the 21st 15:30 reaches the 24th
    expect(names.filter((n) => n.startsWith('monthly/'))).toHaveLength(1);
  });
});

describe('Oracle pre-authenticated-request store', () => {
  it('puts, gets and pages through listings without exposing the URL', async () => {
    const calls: string[] = [];
    const objs = new Map<string, Uint8Array>();
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const u = new URL(url); const key = decodeURIComponent(u.pathname.replace('/p/SECRET/b/bk/o/', ''));
      if (init?.method === 'PUT') { objs.set(key, new Uint8Array(await (init.body as Blob).arrayBuffer())); return new Response(null, { status: 200 }); }
      if (!key) {
        const all = [...objs.keys()].sort(); const start = u.searchParams.get('start');
        const from = start ? all.indexOf(start) : 0; const page = all.slice(from, from + 1);
        return Response.json({ objects: page.map((name) => ({ name })), nextStartWith: all[from + 1] });
      }
      const v = objs.get(key); return v ? new Response(v as Uint8Array<ArrayBuffer>) : new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const s = new ParStore('https://objectstorage.example/p/SECRET/b/bk/o/', fake);
    await s.put('hourly/x.json.age', new Uint8Array([1, 2, 3]));
    await s.put('daily/y.json.age', new Uint8Array([4]));
    expect([...await s.get('hourly/x.json.age')]).toEqual([1, 2, 3]);
    expect(await s.list()).toEqual(['daily/y.json.age', 'hourly/x.json.age']);
    expect(s.label).not.toContain('SECRET');
    await expect(s.put('../../evil', new Uint8Array())).rejects.toThrow(/unexpected object name/);
    await expect(s.get('hourly/missing.json.age')).rejects.toThrow(/HTTP 404/);
    expect(() => new ParStore('http://insecure.example/')).toThrow(/https/);
  });
});

describe('ntfy alerts', () => {
  it('only sends to a long, unguessable topic and never throws', async () => {
    expect(() => notifierFrom({ TRADEPRO_NTFY_TOPIC: 'alerts' })).toThrow(/20–64/);
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const n = notifierFrom({ TRADEPRO_NTFY_TOPIC: 'tp-alerts-9f3k2m8q1x7z' }, (async (url: string, init: RequestInit) => { sent.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) }); return new Response('{}'); }) as unknown as typeof fetch);
    expect(await n.send('Server down — a', 'Restart it', 'urgent')).toBe(true);
    expect(sent[0]).toMatchObject({ url: 'https://ntfy.sh/tp-alerts-9f3k2m8q1x7z', body: 'Restart it' });
    expect(sent[0].headers.Priority).toBe('5');
    expect(sent[0].headers.Title).toBe('Server down - a');
    const down = notifierFrom({ TRADEPRO_NTFY_TOPIC: 'tp-alerts-9f3k2m8q1x7z' }, (async () => { throw new Error('offline'); }) as unknown as typeof fetch);
    expect(await down.send('x', 'y')).toBe(false);
  });
});
