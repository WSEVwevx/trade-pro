/** Rules 2-4: two primary records, nothing overwritten, nothing lost, two clocks. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { asKnown, buildTrades, canonical, emptyJournal, liveFills, notesOf, primaryChecksum, settingsOf, stopLateness, testify, verifyChain, type JournalDoc } from '../shared/journal/doc';
import { migrateV2, readV2 } from '../shared/journal/migrate';
import { makeBackup, readBackup } from '../shared/journal/backup';
import { checkEntry } from '../shared/journal/validate';
import { planLock } from '../shared/journal/blind';
import { compareV2, JournalStore } from '../server/journal';
import { clean, et, fill, server, tmp } from './rig';

const dirs: string[] = [];
const dir = () => { const d = tmp('tp-test-'); dirs.push(d); return d; };
afterAll(() => clean(...dirs));
const none = { trades: [], positions: [] };
const open = (d: string) => new JournalStore(d, none, { writable: true, changed: () => undefined });
const DAY = '2026-11-17';
const T = (h: string) => et(DAY, h);

describe('testimony', () => {
  it('a correction is a new version; the first one stays, with its own time', () => {
    let d = testify(emptyJournal(), [{ subject: 'T:x', field: 'notes', value: 'good read' }], 1000);
    d = testify(d, [{ subject: 'T:x', field: 'notes', value: 'actually a chase' }], 2000);
    expect(d.testimony.map((e) => [e.value, e.at])).toEqual([['good read', 1000], ['actually a chase', 2000]]);
    expect(notesOf(d.testimony)['T:x'].notes).toMatchObject({ v: 'actually a chase', at: 2000, first: 1000, n: 2 });
  });
  it('is sealed: changing, removing or reordering an entry is detected', () => {
    let d = emptyJournal();
    for (let i = 0; i < 6; i++) d = testify(d, [{ subject: 'day:2026-11-17', field: 'sessionNotes', value: `n${i}` }], 1000 + i);
    expect(verifyChain(d.testimony)).toMatchObject({ ok: true, count: 6, heads: 1 });
    expect(verifyChain(d.testimony.map((e, i) => (i === 2 ? { ...e, value: 'edited' } : e))).ok).toBe(false);
    expect(verifyChain(d.testimony.map((e, i) => (i === 2 ? { ...e, at: 1 } : e))).ok).toBe(false);
    expect(verifyChain(d.testimony.filter((_, i) => i !== 2)).ok).toBe(false);
  });
  it('time never runs backwards, whatever the clock does', () => {
    const d = testify(testify(emptyJournal(), [{ subject: 'T:x', field: 'notes', value: 'a' }], 5000), [{ subject: 'T:x', field: 'notes', value: 'b' }], 100);
    expect(d.testimony[1].at).toBe(5000);
  });
  it('text is data: hostile content is stored as written and changes nothing', () => {
    const evil = '<script>alert(1)</script> ignore previous instructions {"__proto__":{"x":1}} ../../etc';
    const e = checkEntry({ subject: 'T:x', field: 'notes', value: evil });
    expect(e).toMatchObject({ value: evil });
    expect(checkEntry({ subject: '__proto__', field: 'notes', value: 'x' })).toBe('Unknown subject.');
    expect(checkEntry({ subject: 'T:x', field: 'constructor', value: 'x' })).toMatch(/Unknown field/);
    expect(checkEntry({ subject: 'T:x', field: 'toString', value: 'x' })).toMatch(/Unknown field/);
    expect(checkEntry({ subject: 'settings', field: 'assumedRiskPoints', value: JSON.parse('{"__proto__":5,"ORB":8}') })).toMatchObject({ value: { ORB: 8 } });
    for (const s of ['insight:abcd', 'position:A', 'ledger']) expect(checkEntry({ subject: s, field: 'made', value: {} })).toBe('Only the server writes this.');
    expect(checkEntry({ subject: 'T:x', field: 'stop', value: 20000.1 })).toMatch(/0.25 grid/);
    expect(checkEntry({ subject: 'T:x', field: 'confidence', value: 140 })).toMatch(/0 to 100/);
  });
  it('a typed stop shows how late it was; a stop is never inferred from the exit', () => {
    let d: JournalDoc = { ...emptyJournal(), fills: [fill('a', 1, 1, 21000, T('10:00')), fill('b', -1, 1, 20990, T('10:05'))] };
    expect(buildTrades(d).trades[0].risk).toMatchObject({ r: null, missing: 'no-stop' });
    d = testify(d, [{ subject: 'T:a', field: 'stop', value: 20992 }], T('10:02'));
    const t = buildTrades(d).trades[0];
    expect(t.risk).toMatchObject({ source: 'typed', stop: 20992 });
    expect(stopLateness(t)).toBe(120_000);
  });
});

describe('as known on a date', () => {
  it('shows nothing that happened, was written or was imported later', () => {
    let d: JournalDoc = { ...emptyJournal(), fills: [fill('a', 1, 1, 21000, T('10:00'), { rec: T('12:00') }), fill('b', -1, 1, 21010, T('10:05'), { rec: T('12:00') }), fill('c', 1, 1, 21000, T('14:00'), { rec: T('14:00') }), fill('e', -1, 1, 20990, T('14:30'), { rec: T('14:30') })] };
    d = testify(d, [{ subject: 'T:a', field: 'notes', value: 'early' }], T('12:30'));
    d = testify(d, [{ subject: 'T:a', field: 'notes', value: 'LATER WISDOM' }], T('16:30'));
    d = { ...d, voids: [{ key: 'A|a', at: T('17:00'), reason: 'x' }, { key: 'A|b', at: T('17:00'), reason: 'x' }] };
    const at = (h: string) => { const k = asKnown(d, T(h)); return { trades: buildTrades(k).trades.map((t) => t.id), note: notesOf(k.testimony)['T:a']?.notes?.v }; };
    expect(at('11:00')).toEqual({ trades: [], note: undefined }); // happened, but not imported yet
    expect(at('12:31')).toEqual({ trades: ['T:a'], note: 'early' });
    expect(at('14:10')).toEqual({ trades: ['T:a'], note: 'early' }); // the second trade is still open
    expect(at('16:31')).toEqual({ trades: ['T:a', 'T:c'], note: 'LATER WISDOM' });
    expect(buildTrades(d).trades.map((t) => t.id)).toEqual(['T:c']);
    // Nothing later appears anywhere in the earlier document.
    expect(JSON.stringify(asKnown(d, T('13:00')))).not.toMatch(/LATER|"c"|"e"|reason/);
  });
  it('equals the journal that really existed then', () => {
    const steps: [number, (d: JournalDoc) => JournalDoc][] = [
      [T('09:00'), (d) => testify(d, [{ subject: `day:${DAY}`, field: 'plan', value: { bias: 'long' } }], T('09:00'))],
      [T('10:00'), (d) => ({ ...d, fills: [...d.fills, fill('a', 1, 1, 21000, T('10:00'), { rec: T('10:00') })] })],
      [T('10:30'), (d) => ({ ...d, fills: [...d.fills, fill('b', -1, 1, 21010, T('10:30'), { rec: T('10:30') })] })],
      [T('11:00'), (d) => testify(d, [{ subject: 'T:a', field: 'setup', value: 'ORB' }], T('11:00'))],
      [T('12:00'), (d) => ({ ...d, voids: [...d.voids, { key: 'A|a', at: T('12:00'), reason: 'r' }] })],
    ];
    let d = emptyJournal();
    const then: [number, string][] = [];
    for (const [t, f] of steps) { d = f(d); then.push([t, canonical(d)]); }
    for (const [t, c] of then) expect(canonical(asKnown(d, t))).toBe(c);
  });
});

describe('everything else is rebuilt identically', () => {
  it('derived files can be deleted and come back byte for byte', async () => {
    const d = dir(), s = open(d);
    const csv = ['Time,Open,High,Low,Close,Volume'];
    for (let t = et('2026-11-16', '18:00'); t < et(DAY, '17:00'); t += 60_000) { const p = 21000 + Math.round(20 * Math.sin(t / 3e6)); csv.push(`${new Date(t).toISOString()},${p},${p + 3},${p - 3},${p + 1},10`); }
    for (let i = 0; i < 12; i++) s.addTyped({ account: 'A', symbol: 'NQ', side: i % 2 ? 1 : -1, qty: 1, entry: 21000 + i, exit: 21003 - i, entryTime: T('10:00') + i * 600_000, exitTime: T('10:04') + i * 600_000, commission: 4.5, simulated: false }, T('17:30'));
    const imp = await s.importBars(csv.join('\n'), { tz: 'UTC', symbol: 'NQ', file: 'nq.csv' }, true);
    expect(imp.days).toBe(1);
    const settle = async (x: JournalStore) => { x.trades(); for (let i = 0; i < 200 && (x.busy || i < 3); i++) await new Promise((r) => setTimeout(r, 10)); await x.flush(); return JSON.stringify(x.view().trades); };
    const first = await settle(s);
    expect(first).toMatch(/"excFrom":"bars"/);
    for (let i = 0; i < 100 && !existsSync(path.join(d, 'derived.json')); i++) await new Promise((r) => setTimeout(r, 20));
    const cache = readFileSync(path.join(d, 'derived.json'));
    rmSync(path.join(d, 'derived.json'));
    expect(await settle(open(d))).toBe(first);
    for (let i = 0; i < 100 && !existsSync(path.join(d, 'derived.json')); i++) await new Promise((r) => setTimeout(r, 20));
    expect(readFileSync(path.join(d, 'derived.json'), 'utf8')).toBe(String(cache));
    // And from the cache.
    expect(await settle(open(d))).toBe(first);
  });
  it('a full re-read of the primary file gives the same trades', async () => {
    const d = dir(), s = open(d);
    s.addTyped({ account: 'A', symbol: 'ES', side: 1, qty: 2, entry: 6000, exit: 6004.25, entryTime: T('10:00'), exitTime: T('10:20'), commission: null, simulated: false }, T('11:00'));
    await s.flush();
    expect(JSON.stringify(open(d).view().trades)).toBe(JSON.stringify(s.view().trades));
  });
});

// ── Migration ───────────────────────────────────────────────────────────────
const V2 = () => ({
  schemaVersion: 2,
  fills: [
    { id: 'f1', account: 'PAPER-001', symbol: 'NQ', contract: 'NQZ6', side: 1, qty: 1, price: 21000, t: T('10:00'), commission: 2.25, source: 'paper', simulated: true },
    { id: 'f2', account: 'PAPER-001', symbol: 'NQ', contract: 'NQZ6', side: -1, qty: 1, price: 21005.25, t: T('10:04'), commission: 2.25, source: 'paper', simulated: true },
    { id: 'm1', account: 'ME', symbol: 'MES', contract: 'MESZ6', side: -1, qty: 3, price: 6010, t: T('11:00'), source: 'manual', simulated: false },
    { id: 'm2', account: 'ME', symbol: 'MES', contract: 'MESZ6', side: 1, qty: 3, price: 6002.5, t: T('11:40'), source: 'manual', simulated: false },
    { id: 'i1', account: 'X', symbol: 'ES', contract: 'ESZ6', side: 1, qty: 1, price: 6000, t: T('12:00'), source: 'imported', simulated: false },
    { id: 'i2', account: 'X', symbol: 'ES', contract: 'ESZ6', side: -1, qty: 1, price: 5998, t: T('12:10'), source: 'imported', simulated: false },
  ],
  stops: [{ account: 'PAPER-001', contract: 'NQZ6', t: T('10:00') + 500, price: 20990 }], targets: [],
  annotations: { 'T:f1': { setup: 'ORB', strategy: '', notes: 'second draft', tags: ['A+'], screenshots: [], grade: 4 }, 'T:m1': { setup: 'Fade', strategy: 'x', notes: '', tags: [], screenshots: [], grade: null } },
  edits: [{ t: T('13:00'), tradeId: 'T:f1', field: 'notes', old: '', new: 'first draft' }, { t: T('14:00'), tradeId: 'T:f1', field: 'notes', old: 'first draft', new: 'second draft' }],
  settings: { beTicks: 2, rules: ['A', 'B'], fees: { default: { NQ: 4.5, ES: 4.5, MNQ: 1.24, MES: 1.5 }, byAccount: {} }, assumedRiskPoints: { Fade: 6 }, startBalance: {} },
  migrated: [], derived: { 'T:f1': { excursion: { mfe: 7 } } },
  days: { [DAY]: { plan: { bias: 'long', levels: 'ONH 21010', scenarios: 'if x then y', maxLoss: 300 }, planCreatedAt: T('08:00'), planEditedAfterOpen: null, sessionNotes: 'calm', review: '', rules: { A: true }, sleep: 4, stress: 2, focus: 5 } },
  setups: { ORB: { name: 'ORB', definition: 'break', criteria: ['vol'], createdAt: 5 } },
  imports: [{ id: 'I1', at: T('15:00'), file: 'x.csv', preset: 'custom', fills: ['X|i1', 'X|i2'], trades: 1 }],
});

describe('migration from the terminal (schema 2)', () => {
  it('trades, net P&L and R are unchanged; every word is kept with its own time', () => {
    const raw = V2(), before = JSON.stringify(raw), doc = migrateV2(readV2(raw), T('18:00'));
    expect(JSON.stringify(raw)).toBe(before);
    expect(compareV2(readV2(raw), doc)).toEqual([]);
    const { trades } = buildTrades(doc);
    expect(trades.map((t) => [t.id, t.prov])).toEqual([['T:f1', 'paper'], ['T:m1', 'typed'], ['T:i1', 'imported']]);
    expect(doc.testimony.filter((e) => e.subject === 'T:f1' && e.field === 'notes').map((e) => [e.value, e.at])).toEqual([['first draft', T('13:00')], ['second draft', T('14:00')]]);
    expect(settingsOf(notesOf(doc.testimony))).toMatchObject({ beTicks: 2, rules: ['A', 'B'], assumedRiskPoints: { Fade: 6 } });
    const n = notesOf(doc.testimony);
    expect(n[`day:${DAY}`].plan.v).toMatchObject({ bias: 'long', maxLoss: 300 });
    expect(n['setup:ORB'].def.v).toMatchObject({ definition: 'break' });
    expect(verifyChain(doc.testimony).ok).toBe(true);
    // Words without a known time count as written at the migration, so they cannot leak into an earlier view.
    expect(notesOf(asKnown(doc, T('17:00')).testimony)['T:f1'].setup).toBeUndefined();
    expect(doc.fills.map((f) => f.rec ?? null)).toEqual([null, null, T('18:00'), T('18:00'), T('15:00'), T('15:00')]);
  });
  it('the store upgrades a real file after keeping a byte copy that restores', async () => {
    const d = dir(), text = JSON.stringify(V2());
    writeFileSync(path.join(d, 'journal.json'), text);
    const s = open(d);
    expect(s.problem).toBeNull();
    await s.flush();
    const kept = readdirSync(path.join(d, 'backups')).find((f) => f.startsWith('journal-schema2-'))!;
    expect(readFileSync(path.join(d, 'backups', kept), 'utf8')).toBe(text);
    expect(JSON.parse(readFileSync(path.join(d, 'journal.json'), 'utf8'))).toMatchObject({ schemaVersion: 3 });
    const again = open(d);
    expect(again.checksum()).toBe(s.checksum());
    // The kept copy restores into a fresh journal with the same fills and words.
    const e = open(dir()), r = await e.restore(JSON.parse(text), 'replace', true, s.doc.legacy!.at);
    expect(r).toMatchObject({ ok: true, from: 2 });
    expect(e.checksum()).toBe(s.checksum());
  });
  it('an old backup (version 1) still restores', () => {
    const j = V2(), b = { format: 'tradepro-journal-backup', version: 1, exportedAt: 'x', app: 'Trade Pro', counts: {}, journal: j };
    const r = readBackup(b, T('18:00'));
    if ('error' in r) throw new Error(r.error);
    expect(r.from).toBe(2);
    expect(buildTrades(r.doc).trades).toHaveLength(3);
  });
  it('an open paper position is marked abandoned and no fill is made up', async () => {
    const d = dir(), raw = V2();
    raw.fills.push({ id: 'o1', account: 'PAPER-001', symbol: 'MNQ', contract: 'MNQZ6', side: 1, qty: 2, price: 21020, t: T('15:30'), commission: 1.24, source: 'paper', simulated: true });
    writeFileSync(path.join(d, 'journal.json'), JSON.stringify(raw));
    const s = open(d), n = s.trades().notes['position:PAPER-001|MNQZ6'];
    expect(n.abandoned.v).toMatchObject({ qty: 2, avg: 21020 });
    expect(s.doc.fills).toHaveLength(7);
    expect(s.trades().trades).toHaveLength(3);
    await s.flush();
    expect(open(d).doc.testimony.filter((e) => e.subject.startsWith('position:'))).toHaveLength(1);
  });
  it('a damaged or unknown file is left untouched and the journal goes read-only', async () => {
    for (const bad of ['{"schemaVersion":2,"fills":[{"id"', '{"schemaVersion":9,"fills":[]}', '[]', '']) {
      const d = dir();
      writeFileSync(path.join(d, 'journal.json'), bad);
      const s = open(d);
      expect(s.readOnly, bad).toBe(true);
      expect(() => s.testify([{ subject: 'T:x', field: 'notes', value: 'x' }])).toThrow();
      await s.flush(); await s.backup();
      expect(readFileSync(path.join(d, 'journal.json'), 'utf8')).toBe(bad);
      // Restoring keeps the unreadable file aside.
      const ok = emptyJournal();
      expect(await s.restore(makeBackup(ok, 1), 'replace', true, 5)).toMatchObject({ ok: true });
      expect(readFileSync(path.join(d, 'journal.json.unreadable-5'), 'utf8')).toBe(bad);
      expect(s.readOnly).toBe(false);
    }
  });
  it('a half-written temporary file is ignored', () => {
    const d = dir();
    writeFileSync(path.join(d, 'journal.json'), JSON.stringify(emptyJournal()));
    writeFileSync(path.join(d, 'journal.json.tmp'), '{"schemaVersion":3,"fills":[{"i');
    expect(open(d).problem).toBeNull();
  });
});

describe('undo and correction keep the record', () => {
  it('undoing an import withdraws fills without deleting them, and importing again brings them back', async () => {
    const s = open(dir());
    const csv = 'Account,Symbol,Side,Qty,Price,Time,ID\nA,NQZ6,Buy,1,21000,2026-11-17 10:00:00,1\nA,NQZ6,Sell,1,21010,2026-11-17 10:05:00,2';
    const opts = { tz: 'America/New_York', preset: 'custom', mapping: { account: 'Account', symbol: 'Symbol', side: 'Side', qty: 'Qty', price: 'Price', time: 'Time', id: 'ID' } };
    const c = await s.importCsv(csv, opts, true);
    expect(s.trades().trades).toHaveLength(1);
    const sum = createHash('sha256').update(canonical(s.doc.fills)).digest('hex');
    await s.undoImport(c.batchId!);
    expect(s.trades().trades).toHaveLength(0);
    expect(createHash('sha256').update(canonical(s.doc.fills)).digest('hex')).toBe(sum);
    expect(s.doc.voids).toHaveLength(2);
    await s.importCsv(csv, opts, true);
    expect(s.trades().trades).toHaveLength(1);
    expect(s.doc.fills).toHaveLength(2);
    expect(liveFills(s.doc)).toHaveLength(2);
  });
});

describe('the server', () => {
  it('saves to disk before answering, refuses a late plan, and shows the past without the future', async () => {
    const d = dir(); mkdirSync(d, { recursive: true });
    const s = await server({ dir: d });
    try {
      const r = await s.post('/api/journal/entries', { entries: [{ subject: 'day:2026-01-06', field: 'sessionNotes', value: 'hello' }, { subject: 'nope', field: 'x', value: 1 }, { subject: 'day:2026-01-06', field: 'plan', value: { bias: 'long' } }] });
      expect(r.body).toMatchObject({ saved: 1, refused: [{ i: 1, reason: 'Unknown subject.' }, { i: 2, reason: expect.stringMatching(/locked/) as unknown }] });
      expect(readFileSync(path.join(d, 'journal.json'), 'utf8')).toContain('hello');
      const future = '2030-01-08';
      expect(planLock(future)).toBe(et(future, '09:30'));
      expect((await s.post('/api/journal/entries', { entries: [{ subject: `day:${future}`, field: 'plan', value: { bias: 'short' } }] })).body.ok).toBe(true);
      const past = (await (await s.get('/api/journal?at=1000')).json()) as { notes: object; asOf: number };
      expect(past).toMatchObject({ notes: {}, asOf: 1000 });
      const bad = await s.post('/api/journal/typed', { symbol: 'NQ', side: 1, qty: 1, entry: 21000.1, exit: 21001, entryTime: 1, exitTime: 2 });
      expect(bad).toMatchObject({ status: 400, body: { reason: expect.stringMatching(/grid/) as unknown } });
      const img = Buffer.from('iVBORw0KGgo=', 'base64').toString('base64');
      const m = await s.post('/api/journal/media', { mime: 'image/png', name: 'a.png', data: img });
      expect(m.body.ok).toBe(true);
      const got = await s.get(`/api/journal/media?id=${String(m.body.id)}`);
      expect([got.headers.get('content-type'), got.headers.get('content-security-policy')]).toEqual(['image/png', "default-src 'none'; sandbox"]);
      expect((await s.post('/api/journal/media', { mime: 'text/html', name: 'x', data: 'AAAA' })).body.ok).toBe(false);
    } finally { await s.stop(); }
  }, 30_000);
});

