/** The replication runner itself, against real folders and a real HTTP peer: no partial copy is ever promoted. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Replication, type ReplOptions } from '../server/repl';
import type { Bundle } from '../shared/ops/repl';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64 = (s: string) => Buffer.from(s).toString('base64');
let dir: string; let alerts: string[]; let servers: Server[] = [];
const make = (extra: Partial<ReplOptions> = {}, role?: object) => {
  if (role) writeFileSync(path.join(dir, 'role.json'), JSON.stringify(role));
  return new Replication({ baseDir: dir, node: 'b', peerUrl: 'http://127.0.0.1:9', key: 'k'.repeat(32), fenceCmd: null, dns: null, witness: [], alert: (k) => { alerts.push(k); }, beforeRestart: async () => undefined, ...extra });
};
const bundle = (files: Record<string, string>, manifestExtra: Record<string, string> = {}, x: Partial<Bundle> = {}): Bundle => ({
  from: 'a', epoch: 1, seq: 10, changedAt: Date.now(), sentAt: Date.now(),
  manifest: { ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])), ...manifestExtra },
  files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, b64(v)])), ...x,
} as Bundle);

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tp-repl-')); alerts = [];
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); for (const s of servers) s.close(); servers = []; });

describe('replication safety', () => {
  it('a copy missing a file is refused, never marked usable and never promoted', async () => {
    writeFileSync(path.join(dir, 'journal.json'), 'MINE');
    const r = make({}, { role: 'standby', epoch: 1 });
    const ack = await r.receive(bundle({ 'alerts.json': '[]' }, { 'journal.json': sha('JOURNAL') }));
    expect(ack).toMatchObject({ ok: false, reason: expect.stringMatching(/incomplete/) });
    expect(ack.manifest).toEqual({ 'alerts.json': sha('[]') }); // tells the primary what is really here
    expect(await r.setRole('primary')).toMatchObject({ ok: false });
    // A handover on an incomplete copy is refused as well.
    expect(await r.receive(bundle({ 'alerts.json': '[]' }, { 'journal.json': sha('JOURNAL') }, { handover: true, seq: 11 }))).toMatchObject({ ok: false });
    expect(r.role).toBe('standby');
    expect(readFileSync(path.join(dir, 'journal.json'), 'utf8')).toBe('MINE');
  });

  it('a complete handover promotes, replaces the data and keeps a snapshot of the old data', async () => {
    writeFileSync(path.join(dir, 'journal.json'), 'OLD');
    const r = make({}, { role: 'standby', epoch: 1 });
    expect(await r.receive(bundle({ 'journal.json': 'NEW' }, {}, { handover: true }))).toMatchObject({ ok: true, promoted: true });
    expect(readFileSync(path.join(dir, 'journal.json'), 'utf8')).toBe('NEW');
    expect(JSON.parse(readFileSync(path.join(dir, 'role.json'), 'utf8'))).toMatchObject({ role: 'primary', epoch: 2 });
    const { readdirSync } = await import('node:fs');
    const snap = readdirSync(path.join(dir, 'snapshots'))[0];
    expect(readFileSync(path.join(dir, 'snapshots', snap, 'journal.json'), 'utf8')).toBe('OLD');
  });

  it('a handover request that was delayed is refused', async () => {
    const r = make({}, { role: 'standby', epoch: 1 });
    expect(await r.receive(bundle({ 'journal.json': 'NEW' }, {}, { handover: true, sentAt: Date.now() - 60_000 }))).toMatchObject({ ok: false, reason: expect.stringMatching(/too old/) });
    expect(r.role).toBe('standby');
  });

  it('overlapping copies are applied one after the other; the newest wins and the folder is consistent', async () => {
    const r = make({}, { role: 'standby', epoch: 1 });
    const big = (c: string) => c.repeat(2_000_000);
    await Promise.all([r.receive(bundle({ 'journal.json': big('1'), 'alerts.json': '1' }, {}, { seq: 11 })), r.receive(bundle({ 'journal.json': big('2'), 'alerts.json': '2' }, {}, { seq: 12 }))]);
    expect(readFileSync(path.join(dir, 'replica/journal.json'), 'utf8')[0]).toBe('2');
    expect(readFileSync(path.join(dir, 'replica/alerts.json'), 'utf8')).toBe('2');
  });

  it('public mode: a server without the password file cannot be promoted even by hand', async () => {
    const r = make({ requireData: true }, { role: 'standby', epoch: 1 });
    expect(await r.setRole('primary')).toMatchObject({ ok: false, reason: expect.stringMatching(/no data/) });
  });

  it('stopping the primary while the standby is down does not pause writes', async () => {
    mkdirSync(dir, { recursive: true });
    const r = make({ node: 'a' }, { role: 'primary', epoch: 3, promotedAt: Date.now() });
    expect(r.role).toBe('primary');
    expect(await r.switchover()).toMatchObject({ ok: false, reason: expect.stringMatching(/does not answer/) });
    expect(r.writable).toBe(true);
  });

  it('lost handover reply: writes stay paused, and the server steps down when the other one says it took over', async () => {
    let role = 'standby', epoch = 3;
    const s = createServer((req, res) => {
      req.resume();
      if (req.url === '/api/repl/push') { role = 'primary'; epoch = 4; req.socket.destroy(); return; } // took over, reply lost
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ role, epoch, hasData: true }));
    });
    servers.push(s);
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    writeFileSync(path.join(dir, 'journal.json'), '{}');
    const r = make({ node: 'a', peerUrl: `http://127.0.0.1:${(s.address() as { port: number }).port}` }, { role: 'primary', epoch: 3, promotedAt: Date.now() });
    const p = r.switchover();
    await new Promise((ok) => setTimeout(ok, 500));
    expect(r.writable).toBe(false);
    expect(await p).toMatchObject({ ok: true });
    expect(r.writable).toBe(false);
    expect(JSON.parse(readFileSync(path.join(dir, 'role.json'), 'utf8'))).toMatchObject({ role: 'standby', epoch: 4 });
    expect(existsSync(path.join(dir, 'failover.log.jsonl'))).toBe(true);
  }, 15_000);
});
