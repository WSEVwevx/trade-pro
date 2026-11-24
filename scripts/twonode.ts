/**
 * Local two-server harness: runs servers a and b on this machine and measures the Phase 2 acceptance
 * scenarios. Nothing here touches the cloud.
 *
 *   npm run twonode                 all scenarios, report to docs/twonode-report.json
 *   npm run twonode -- --only stop  one scenario (stop | kill | deploy | cut | rebuild | stale)
 *
 * What runs:
 *   server a  gateway + supervisor on :8801, data in .twonode/a
 *   server b  gateway + supervisor on :8802, data in .twonode/b
 *             Both run in public mode with a test password set on a only: b gets it with its first copy.
 *   :8800     STAND-IN for Caddy: "lb_policy first", active health check GET /api/repl/writable every 2 s,
 *             retries for up to 10 s (lb_try_duration). Caddy itself is not installed on Windows.
 *   relays    every server-to-server and proxy-to-server link goes through a relay that can be cut
 *   :8899     fake DuckDNS (records the repoint), fake ntfy (records alerts), and the fence: it kills the
 *             other server's process tree and answers only once it is gone (stands in for "stop the VM").
 *
 * Deploys run the real scripts/deploy.ts; scripts/fake-ssh.mjs and receiver() below stand in for SSH and the
 * servers' deploy/receiver.sh.
 *
 * A writer saves a journal note or a typed trade every 500 ms through :8800 and waits for the answer, and a
 * prober asks :8800 for a writable server every 100 ms. Downtime = the longest run of failed probes.
 * Lost records = fills and testimony in the old primary's journal on disk that are missing from the new primary's.
 * Lost acknowledged writes = writes answered "saved" that the new primary does not have.
 */
import { spawn, execFileSync, execSync, type ChildProcess } from 'node:child_process';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { Auth } from '../server/auth';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = path.join(ROOT, '.twonode');
// Ports: 8800-8822 and 8899 by default; TRADEPRO_TWONODE_BASE=8880 moves all nine into 8880-8888.
const BASE = Number(process.env.TRADEPRO_TWONODE_BASE) || 0;
const PORT = BASE ? { a: BASE + 1, b: BASE + 2 } as const : { a: 8801, b: 8802 } as const, LB = BASE || 8800, CTL = BASE ? BASE + 8 : 8899;
const REL = BASE ? { aToB: BASE + 4, bToA: BASE + 3, lbA: BASE + 5, lbB: BASE + 6 } : { aToB: 8812, bToA: 8811, lbA: 8821, lbB: 8822 };
process.env.TRADEPRO_TWONODE_CTL = String(CTL);
const KEY = randomBytes(24).toString('hex'), TOPIC = 'twonode' + randomBytes(10).toString('hex');
const SMOKE = randomBytes(24).toString('hex'), PASSWORD = randomBytes(12).toString('hex');
type Node = 'a' | 'b';
const installed: Record<Node, { current: string | null; previous: string | null; env: Record<string, string> }> = {
  a: { current: null, previous: null, env: {} }, b: { current: null, previous: null, env: {} },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
const say = (s: string) => console.log(`[${ts()}s] ${s}`);

// ── Relays (cuttable links) ─────────────────────────────────────────────────
class Relay {
  up = true; private socks = new Set<net.Socket>();
  constructor(readonly port: number, readonly target: number) {
    net.createServer((c) => {
      if (!this.up) return c.destroy();
      const u = net.connect(this.target, '127.0.0.1');
      this.socks.add(c); this.socks.add(u);
      c.pipe(u); u.pipe(c);
      const end = () => { c.destroy(); u.destroy(); this.socks.delete(c); this.socks.delete(u); };
      c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
    }).listen(port, '127.0.0.1');
  }
  cut() { this.up = false; for (const s of this.socks) s.destroy(); this.socks.clear(); }
  heal() { this.up = true; }
}
const relays = { aToB: new Relay(REL.aToB, PORT.b), bToA: new Relay(REL.bToA, PORT.a), lbA: new Relay(REL.lbA, PORT.a), lbB: new Relay(REL.lbB, PORT.b) };
const cutNode = (n: Node) => { for (const r of n === 'b' ? [relays.aToB, relays.bToA, relays.lbB] : [relays.aToB, relays.bToA, relays.lbA]) r.cut(); };
const healAll = () => { for (const r of Object.values(relays)) r.heal(); };

// ── Stand-in for Caddy's lb_policy first + active health checks ─────────────
const upstreams = [{ node: 'a' as Node, port: REL.lbA, healthy: false }, { node: 'b' as Node, port: REL.lbB, healthy: false }];
function check(u: typeof upstreams[number]) {
  const r = httpRequest({ host: '127.0.0.1', port: u.port, path: '/api/repl/writable', headers: { host: `127.0.0.1:${PORT[u.node]}` }, timeout: 1500 }, (res) => { u.healthy = res.statusCode === 200; res.resume(); });
  r.on('timeout', () => r.destroy()); r.on('error', () => { u.healthy = false; }); r.end();
}
setInterval(() => upstreams.forEach(check), 2000);
const pick = () => upstreams.find((u) => u.healthy);
async function pickWithin(ms: number) { const end = Date.now() + ms; for (;;) { const u = pick(); if (u || Date.now() > end) return u; await sleep(250); } }
const lb = createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const end = Date.now() + 10_000;
  for (;;) {
    const u = await pickWithin(Math.max(0, end - Date.now()));
    if (!u) { res.writeHead(502); return res.end('no healthy upstream'); }
    const ok = await new Promise<boolean>((resolve) => {
      const p = httpRequest({ host: '127.0.0.1', port: u.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${PORT[u.node]}`, ...(req.headers.origin ? { origin: `http://127.0.0.1:${PORT[u.node]}` } : {}) }, timeout: 5000 }, (pr) => { res.writeHead(pr.statusCode ?? 502, pr.headers); pr.pipe(res); resolve(true); });
      p.on('timeout', () => p.destroy(new Error('timeout'))); p.on('error', () => { u.healthy = false; resolve(false); }); p.end(Buffer.concat(chunks));
    });
    if (ok) return;
    if (Date.now() > end) { res.writeHead(502); return res.end('upstream failed'); }
  }
});
lb.on('upgrade', async (req: IncomingMessage, sock: net.Socket, head: Buffer) => {
  const u = await pickWithin(10_000);
  if (!u) return sock.destroy();
  const up = net.connect(u.port, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(req.headers).map(([k, v]) => `${k}: ${k === 'host' ? `127.0.0.1:${PORT[u.node]}` : k === 'origin' ? `http://127.0.0.1:${PORT[u.node]}` : v}`), '', ''];
    up.write(lines.join('\r\n')); up.write(head); sock.pipe(up); up.pipe(sock);
  });
  const end = () => { sock.destroy(); up.destroy(); };
  up.on('error', end); sock.on('error', end); up.on('close', end); sock.on('close', end);
});
lb.listen(LB, '127.0.0.1');

// ── Fakes: DuckDNS, ntfy, fence ────────────────────────────────────────────
const events: { t: number; kind: string; detail: string }[] = [];
const sup: Partial<Record<Node, ChildProcess>> = {};
const isCut = (n: Node) => (n === 'b' ? !relays.lbB.up : !relays.lbA.up);
const ctl = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  let u = new URL(req.url ?? '/', 'http://x');
  // /n/<node>/...: a request made BY that server. A cut server reaches nothing outside (no DNS, ntfy, cloud API).
  const by = /^\/n\/([ab])(\/.*)$/.exec(u.pathname);
  if (by) { if (isCut(by[1] as Node)) { req.socket.destroy(); return; } u = new URL(by[2] + u.search, 'http://x'); }
  if (u.pathname === '/witness') { res.end('online'); return; }
  const parts: Buffer[] = []; for await (const c of req) parts.push(c as Buffer);
  const raw = Buffer.concat(parts), body = String(raw);
  if (u.pathname === '/ssh') {
    const n: Node = u.searchParams.get('host')!.endsWith(String(PORT.a)) ? 'a' : 'b';
    const r = await receiver(n, u.searchParams.get('cmd') ?? '', raw).catch((e) => ({ ok: false, out: String(e) }));
    res.writeHead(r.ok ? 200 : 500); res.end(r.out); return;
  }
  if (u.pathname === '/duckdns/update') { events.push({ t: Date.now(), kind: 'dns', detail: `repointed ${u.searchParams.get('domains')}` }); say(`DuckDNS (fake): repoint ${u.searchParams.get('domains')}`); res.end('OK'); return; }
  if (u.pathname.startsWith('/ntfy/')) { const title = String(req.headers['title'] ?? req.headers['x-title'] ?? ''); events.push({ t: Date.now(), kind: 'alert', detail: `${title} ${body}`.slice(0, 240) }); say(`ntfy (fake): ${title || body.slice(0, 80)}`); res.end('{}'); return; }
  if (u.pathname === '/fence') {
    const n = u.searchParams.get('node') as Node;
    events.push({ t: Date.now(), kind: 'fence', detail: `stop server ${n}` }); say(`fence: stopping server ${n} (stands in for stopping its VM)`);
    await killTree(n); res.end('stopped'); return;
  }
  res.writeHead(404); res.end();
});
ctl.listen(CTL, '127.0.0.1');

// ── Servers ─────────────────────────────────────────────────────────────────
function envFor(n: Node, extra: Record<string, string> = {}) {
  return {
    ...process.env, TRADEPRO_DATA: path.join(WORK, n), TRADEPRO_PORT: String(PORT[n]), TRADEPRO_NODE: n,
    TRADEPRO_PEER_URL: `http://127.0.0.1:${n === 'a' ? REL.aToB : REL.bToA}`, TRADEPRO_REPL_KEY: KEY,
    TRADEPRO_FENCE_CMD: `node -e "fetch('http://127.0.0.1:${CTL}/n/${n}/fence?node='+process.env.TRADEPRO_PEER_NODE).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`,
    TRADEPRO_PUBLIC_NAME: 'twonode.duckdns.org', TRADEPRO_DUCKDNS_TOKEN: 'fake-token', TRADEPRO_DUCKDNS_URL: `http://127.0.0.1:${CTL}/n/${n}/duckdns/update`,
    TRADEPRO_NTFY_TOPIC: TOPIC, TRADEPRO_NTFY_SERVER: `http://127.0.0.1:${CTL}/n/${n}/ntfy`, TRADEPRO_WITNESS_URLS: `http://127.0.0.1:${CTL}/n/${n}/witness`,
    TRADEPRO_PUBLIC_URL: 'https://twonode.test', ...(installed[n].current ? { TRADEPRO_RELEASE_ID: installed[n].current! } : {}), ...installed[n].env, ...extra,
  };
}
function startNode(n: Node, extra: Record<string, string> = {}) {
  const root = installed[n].current ? path.join(WORK, 'rel', n, installed[n].current!) : ROOT;
  const p = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'server/supervisor.ts')], { cwd: root, env: envFor(n, extra), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const tag = (d: Buffer) => { for (const l of String(d).split('\n')) if (/\[repl\]|\[supervisor\]|error/i.test(l)) say(`${n}| ${l.trim().slice(0, 200)}`); };
  p.stdout!.on('data', tag); p.stderr!.on('data', tag);
  sup[n] = p; return p;
}
async function killTree(n: Node) {
  const p = sup[n]; if (!p || p.exitCode !== null) return;
  if (process.platform === 'win32') { try { execSync(`taskkill /pid ${p.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ } } else p.kill('SIGKILL');
  await new Promise<void>((r) => (p.exitCode !== null || p.signalCode ? r() : p.once('exit', () => r())));
}
async function stopGraceful(n: Node) { const p = sup[n]!; p.send('stop'); await new Promise<void>((r) => p.once('exit', () => r())); }
async function state(n: Node): Promise<{ role: string; epoch: number; lag: { p50: number | null; p95: number | null; max: number | null; n: number }; lastSeq: number; hasData?: boolean } | null> {
  try { const r = await fetch(`http://127.0.0.1:${PORT[n]}/api/repl/state`, { headers: { authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(2000) }); return r.ok ? (await r.json()) as never : null; } catch { return null; }
}
async function waitFor(what: string, fn: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn().catch(() => false)) return true; await sleep(250); }
  throw new Error(`timed out waiting for: ${what}`);
}
const keysIn = (file: string): string[] => { try { const j = JSON.parse(readFileSync(file, 'utf8')) as { fills?: { id: string; account: string }[]; testimony?: { h: string }[] }; return [...(j.fills ?? []).map((f) => `${f.account}:${f.id}`), ...(j.testimony ?? []).map((e) => e.h)]; } catch { return []; } };
const replicaRecords = (n: Node): number => keysIn(path.join(WORK, n, 'replica', 'journal.json')).length;
const records = (n: Node): string[] => keysIn(path.join(WORK, n, 'journal.json'));
const primaryNow = async (): Promise<Node | null> => ((await state('a'))?.role === 'primary' ? 'a' : (await state('b'))?.role === 'primary' ? 'b' : null);

// ── Load: prober and trading client ────────────────────────────────────────
class Prober {
  fails: number[] = []; ok = 0; bad = 0; private on = true; private failStart: number | null = null; longest = 0; private timer: NodeJS.Timeout;
  constructor() {
    this.timer = setInterval(async () => {
      if (!this.on) return;
      const t = Date.now();
      const good = await fetch(`http://127.0.0.1:${LB}/api/repl/writable`, { signal: AbortSignal.timeout(12_000) }).then((r) => r.status === 200).catch(() => false);
      if (good) { this.ok++; if (this.failStart !== null) { this.longest = Math.max(this.longest, Date.now() - this.failStart); this.failStart = null; } }
      else { this.bad++; this.failStart ??= t; }
    }, 100);
  }
  stop() { this.on = false; clearInterval(this.timer); if (this.failStart !== null) this.longest = Math.max(this.longest, Date.now() - this.failStart); return { okProbes: this.ok, failedProbes: this.bad, longestOutageMs: this.longest }; }
}
let TOKEN = '';
async function signIn() {
  for (let i = 0; i < 20 && !TOKEN; i++) {
    const r = await fetch(`http://127.0.0.1:${LB}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) }).then((x) => x.json()).catch(() => ({})) as { ok?: boolean; token?: string };
    if (r.ok && r.token) TOKEN = r.token; else await sleep(1000);
  }
  if (!TOKEN) throw new Error('test sign-in failed');
}
class Writer {
  sent = 0; saved: string[] = []; refused: string[] = []; private on = true; private busy = false; private timer: NodeJS.Timeout;
  constructor() { this.timer = setInterval(() => void this.write(), 500); }
  private async write() {
    if (!this.on || this.busy) return;
    this.busy = true;
    const n = ++this.sent, mark = `w${process.pid}-${Date.now()}-${n}`, now = Date.now();
    const [url, data] = n % 4 === 0
      ? ['typed', { account: mark, symbol: 'MNQ', side: 1, qty: 1, entry: 20000, exit: 20001, entryTime: now - 120_000, exitTime: now - 60_000, commission: 1.24, simulated: true }]
      : ['entries', { entries: [{ subject: 'day:2026-01-05', field: 'sessionNotes', value: mark }] }];
    try {
      const r = await fetch(`http://127.0.0.1:${LB}/api/journal/${url}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(data), signal: AbortSignal.timeout(15_000) });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; reason?: string };
      if (j.ok) this.saved.push(mark); else this.refused.push(String(j.reason ?? `HTTP ${r.status}`).slice(0, 80));
    } catch (e) { this.refused.push((e as Error).message.slice(0, 80)); }
    this.busy = false;
  }
  stop() { this.on = false; clearInterval(this.timer); return { writes: this.sent, saved: this.saved.length, refused: this.refused.length, refusedSample: [...new Set(this.refused)].slice(0, 3) }; }
}
const missingMarks = (w: Writer, n: Node): number => { let text = ''; try { text = readFileSync(path.join(WORK, n, 'journal.json'), 'utf8'); } catch { /* none */ } return w.saved.filter((m) => !text.includes(m)).length; };

// ── Scenarios ───────────────────────────────────────────────────────────────
async function bothUp() {
  for (const n of ['a', 'b'] as const) if (!sup[n] || sup[n]!.exitCode !== null) startNode(n);
  await waitFor('one primary and one standby', async () => { const [x, y] = [await state('a'), await state('b')]; return !!x && !!y && [x.role, y.role].sort().join() === 'primary,standby'; }, 120_000);
  await waitFor('load balancer sees the primary', async () => !!pick(), 10_000);
  await signIn();
  // Both servers up, the standby holds the data and has confirmed it matches (a real pair runs like this for days).
  await waitFor('standby in sync', async () => { const s = (await primaryNow()) === 'a' ? 'b' : 'a'; const r = (await state(s)) as { lastSyncedAt?: number | null; hasData?: boolean } | null; return !!r?.lastSyncedAt && r.hasData === true; }, 60_000);
}
async function caughtUp() {
  // Wait until the standby's replica matches the primary's files (replication idle).
  await sleep(1500);
}

async function scenarioStop() {
  await bothUp(); const p = (await primaryNow())!, s: Node = p === 'a' ? 'b' : 'a';
  say(`SCENARIO stop: graceful stop of primary ${p} (systemctl stop) under load`);
  const prober = new Prober(), writer = new Writer();
  await sleep(8000);
  const before = records(p).length;
  const t = Date.now(); await stopGraceful(p); const stopMs = Date.now() - t;
  await waitFor(`${s} becomes primary`, async () => (await state(s))?.role === 'primary', 60_000);
  await sleep(8000);
  const load = writer.stop(), probe = prober.stop();
  const oldFills = records(p), newFills = new Set(records(s));
  const lost = oldFills.filter((f) => !newFills.has(f));
  startNode(p); await bothUp();
  return { scenario: 'stop', primary: p, stopTookMs: stopMs, recordsBeforeStop: before, recordsOnOldPrimary: oldFills.length, recordsOnNewPrimary: newFills.size, lostRecords: lost.length, lostAcknowledged: missingMarks(writer, s), ...probe, ...load };
}
async function scenarioKill() {
  await bothUp(); const p = (await primaryNow())!, s: Node = p === 'a' ? 'b' : 'a';
  say(`SCENARIO kill: primary ${p} killed outright (crash / VM gone) under load`);
  const prober = new Prober(), writer = new Writer();
  await sleep(8000);
  const killedAt = Date.now(); await killTree(p);
  await waitFor(`${s} promotes itself`, async () => (await state(s))?.role === 'primary', 240_000);
  const promotedAfterMs = Date.now() - killedAt;
  await sleep(8000);
  const load = writer.stop(), probe = prober.stop();
  const oldFills = records(p), newFills = new Set(records(s));
  const lost = oldFills.filter((f) => !newFills.has(f));
  const log = await fetch(`http://127.0.0.1:${PORT[s]}/api/repl/log`, { headers: { authorization: `Bearer ${KEY}` } }).then((r) => r.json()).then((j) => j.log.slice(-12).map((l: { t: string; text: string }) => `${l.t} ${l.text}`)).catch(() => []);
  startNode(p); await bothUp();
  const back = await state(p);
  return { scenario: 'kill', primary: p, promotedAfterMs, recordsOnOldPrimary: oldFills.length, recordsOnNewPrimary: newFills.size, lostRecords: lost.length, lostAcknowledged: missingMarks(writer, s), lostIds: lost.slice(0, 5), oldPrimaryRejoinedAs: back?.role, failoverLog: log, ...probe, ...load };
}
// ── Deploys: the real scripts/deploy.ts, with an emulated receiver instead of SSH ────────────────────
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe') : 'tar';
function makeRelease(name: string, edit?: (dir: string) => void): string {
  const src = path.join(WORK, 'build', name); rmSync(src, { recursive: true, force: true }); mkdirSync(src, { recursive: true });
  execFileSync(TAR, ['-xzf', path.join(ROOT, 'deploy-out/tradepro-deploy.tar.gz'), '-C', src]);
  writeFileSync(path.join(src, 'release.json'), JSON.stringify({ commit: name, builtAt: new Date().toISOString() }));
  edit?.(src);
  const file = path.join(WORK, 'build', `${name}.tar.gz`);
  execFileSync(TAR, ['-czf', file, '-C', src, 'dist', 'server', 'shared', 'scripts', 'deploy', 'package.json', 'package-lock.json', 'tsconfig.json', 'release.json']);
  return file;
}
const editFile = (dir: string, f: string, from: string, to: string) => { const p = path.join(dir, f), t = readFileSync(p, 'utf8'); if (!t.includes(from)) throw new Error(`cannot break ${f}: text not found`); writeFileSync(p, t.replace(from, to)); };
const sha256 = (x: Buffer | string) => createHash('sha256').update(x).digest('hex');

/** Emulates deploy/receiver.sh + setup.sh for one server: same actions, same order, same answers. */
async function receiver(n: Node, cmd: string, body: Buffer): Promise<{ ok: boolean; out: string }> {
  const [action, arg = ''] = cmd.trim().split(/\s+/);
  const no = (out: string) => ({ ok: false, out: `receiver: ${out}` }), yes = (out: string) => ({ ok: true, out });
  const inst = installed[n];
  switch (action) {
    case 'current': return yes(inst.current ?? 'none');
    case 'health': { const r = await fetch(`http://127.0.0.1:${PORT[n]}/api/status`, { signal: AbortSignal.timeout(5000) }).catch(() => null); return r?.ok ? yes(await r.text()) : no('no answer'); }
    case 'put': {
      if (!/^[0-9a-f]{64}$/.test(arg) || sha256(body) !== arg) return no('checksum mismatch');
      const dir = path.join(WORK, 'rel', n, arg); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
      const f = path.join(WORK, 'rel', n, `${arg}.tar.gz`); writeFileSync(f, body); execFileSync(TAR, ['-xzf', f, '-C', dir]);
      symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
      return yes(`stored ${arg}`);
    }
    case 'rollback': if (!inst.previous) return no('no previous release to roll back to'); return receiver(n, `activate ${inst.previous}`, body);
    case 'activate': {
      if (!existsSync(path.join(WORK, 'rel', n, arg))) return no(`release ${arg} is not uploaded`);
      if (inst.current && inst.current !== arg) inst.previous = inst.current;
      inst.current = arg;
      if (sup[n] && sup[n]!.exitCode === null) await stopGraceful(n);
      startNode(n);
      const up = await waitFor('health', async () => (await fetch(`http://127.0.0.1:${PORT[n]}/api/health`, { signal: AbortSignal.timeout(2000) })).ok, 60_000).catch(() => false);
      return up ? yes('running') : no('Trade Pro did not start: see the log above.');
    }
    case 'secret': inst.env[arg] = String(body).trim(); return yes(`saved ${arg}`);
    case 'secret-hash': return yes(inst.env[arg] ? sha256(inst.env[arg]) : 'none');
    case 'apply': if (sup[n] && sup[n]!.exitCode === null) { await stopGraceful(n); startNode(n); } return yes('applied');
    case 'role': { const r = await fetch(`http://127.0.0.1:${PORT[n]}/api/repl/role`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ role: arg }) }).catch(() => null); return r?.ok ? yes(await r.text()) : no(`role failed ${r?.status ?? ''}`); }
    case 'wait-boot': return yes('ready');
    default: return no(`not allowed: ${action}`);
  }
}
async function runDeploy(file: string): Promise<{ code: number; seconds: number; tail: string[] }> {
  const home = path.join(WORK, 'home'); mkdirSync(path.join(home, '.ssh'), { recursive: true }); writeFileSync(path.join(home, '.ssh/tradepro_deploy'), 'not a key (harness)');
  const t = Date.now();
  const p = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'scripts/deploy.ts'), '--skip-checks', '--release', file, '--no-changelog'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: '1', USERPROFILE: home, HOME: home, TRADEPRO_SSH: path.join(ROOT, 'scripts/fake-ssh.mjs'), TRADEPRO_URL_SCHEME: 'http', TRADEPRO_PUBLIC_NAME: `127.0.0.1:${LB}`, TRADEPRO_NODE_A: `127.0.0.1:${PORT.a}`, TRADEPRO_NODE_B: `127.0.0.1:${PORT.b}`,
      TRADEPRO_REPL_KEY: KEY, TRADEPRO_SMOKE_KEY: SMOKE, TRADEPRO_NTFY_TOPIC: TOPIC, TRADEPRO_NTFY_SERVER: `http://127.0.0.1:${CTL}/ntfy`, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), 'AppData/Local/ms-playwright') } });
  const lines: string[] = [];
  const on = (d: Buffer) => { for (const l of String(d).split('\n')) if (l.trim()) { lines.push(l.trimEnd()); say(`deploy| ${l.trim().slice(0, 220)}`); } };
  p.stdout!.on('data', on); p.stderr!.on('data', on);
  const code = await new Promise<number>((r) => p.once('close', (c) => r(c ?? 1)));
  return { code, seconds: Math.round((Date.now() - t) / 1000), tail: lines.slice(-3) };
}
async function deployOnce(kind: string, file: string) {
  await bothUp();
  const before = (await primaryNow())!, s: Node = before === 'a' ? 'b' : 'a', rels = { a: installed.a.current, b: installed.b.current };
  const alerts0 = events.filter((e) => e.kind === 'alert').length;
  say(`SCENARIO ${kind}: real deploy.ts, primary ${before}, under load`);
  const prober = new Prober(), writer = new Writer();
  // What the public address serves during the deploy: any answer that is not the app page is seen by users.
  let pages = 0, badPages = 0; const pageTimer = setInterval(async () => { pages++; const ok = await fetch(`http://127.0.0.1:${LB}/`, { signal: AbortSignal.timeout(12_000) }).then(async (r) => r.status === 200 && (await r.text()).includes('id="root"')).catch(() => false); if (!ok) badPages++; }, 500);
  await sleep(3000);
  const d = await runDeploy(file);
  await bothUp(); await sleep(3000);
  clearInterval(pageTimer);
  const load = writer.stop(), probe = prober.stop(), p2 = (await primaryNow())!;
  await sleep(1000);
  const fp = new Set(records(p2)), other: Node = p2 === 'a' ? 'b' : 'a', lost = records(other).filter((f) => !fp.has(f)).length;
  return { scenario: kind, deployExit: d.code, deploySeconds: d.seconds, said: d.tail, primaryBefore: before, standbyBefore: s, primaryAfter: p2, releaseBefore: rels, releaseAfter: { a: installed.a.current, b: installed.b.current },
    alerts: events.filter((e) => e.kind === 'alert').slice(alerts0).map((e) => e.detail.slice(0, 160)), publicPageRequests: pages, publicPageBroken: badPages, lostRecords: lost, lostAcknowledged: missingMarks(writer, p2), ...probe, ...load };
}
async function scenarioDeploy() {
  execFileSync(process.execPath, ['scripts/pack-deploy.mjs'], { cwd: ROOT, stdio: 'ignore' });
  const v1 = makeRelease('v1'), v2 = makeRelease('v2');
  const crash = makeRelease('crash', (d) => editFile(d, 'server/index.ts', 'const clients = new Map', "throw new Error('deliberately broken release');\nconst clients = new Map"));
  const page = makeRelease('badpage', (d) => writeFileSync(path.join(d, 'dist/index.html'), '<!doctype html><title>broken</title>'));
  // Works as a standby, breaks only once it is the primary: caught by the public smoke test after the switch.
  const late = makeRelease('badprimary', (d) => editFile(d, 'server/index.ts', "if (url.startsWith('/api/')) {", "if (repl.role === 'primary' && url === '/') return json(res, 500, { ok: false });\n  if (url.startsWith('/api/')) {"));
  const out: unknown[] = [];
  out.push(await deployOnce('deploy-first', v1)); say(`RESULT ${JSON.stringify(out.at(-1))}`);
  out.push(await deployOnce('deploy-good', v2)); say(`RESULT ${JSON.stringify(out.at(-1))}`);
  out.push(await deployOnce('deploy-crash', crash)); say(`RESULT ${JSON.stringify(out.at(-1))}`);
  out.push(await deployOnce('deploy-badpage', page)); say(`RESULT ${JSON.stringify(out.at(-1))}`);
  out.push(await deployOnce('deploy-badprimary', late)); say(`RESULT ${JSON.stringify(out.at(-1))}`);
  return out;
}
/** A standby rebuilt from scratch, and the primary dies before the first copy: the empty server must not take over. */
async function scenarioRebuild() {
  await bothUp(); const p = (await primaryNow())!, s: Node = p === 'a' ? 'b' : 'a';
  say(`SCENARIO rebuild: standby ${s} wiped, primary ${p} dies before the first copy`);
  const want = records(p).length;
  await stopGraceful(s); rmSync(path.join(WORK, s), { recursive: true, force: true }); mkdirSync(path.join(WORK, s));
  await killTree(p); const t = Date.now(); startNode(s);
  let promoted = false; while (Date.now() - t < 160_000) { const st = await state(s); if (st?.role === 'primary') promoted = true; await sleep(1000); }
  const fenced = events.some((e) => e.kind === 'fence' && e.t >= t);
  startNode(p); await bothUp();
  await waitFor('the rebuilt server has the data', async () => replicaRecords(s) === want && (await state(s))!.hasData === true, 60_000);
  return { scenario: 'rebuild', emptyServerPromoted: promoted, emptyServerFenced: fenced, primaryAfter: await primaryNow(), recordsBefore: want, recordsOnPrimaryAfter: records((await primaryNow())!).length, rebuiltReplicaRecords: replicaRecords(s) };
}
/** The old primary comes back alone, after the other server took over and was written to: it must not resume with old data. */
async function scenarioStale() {
  await bothUp(); const p = (await primaryNow())!, s: Node = p === 'a' ? 'b' : 'a';
  say(`SCENARIO stale: ${p} dies, ${s} takes over and saves records, ${s} dies, then ${p} comes back alone`);
  const t1 = new Writer(); await sleep(15_000);
  await killTree(p); t1.stop();
  await waitFor(`${s} promotes itself`, async () => (await state(s))?.role === 'primary', 240_000);
  const t2 = new Writer(); await sleep(8000); t2.stop(); await sleep(1000);
  const newer = records(s).length, older = records(p).length;
  await killTree(s); const t = Date.now(), alerts0 = events.filter((e) => e.kind === 'alert').length; startNode(p);
  let promoted = false; while (Date.now() - t < 160_000) { const st = await state(p); if (st?.role === 'primary') promoted = true; await sleep(1000); }
  const fenced = events.some((e) => e.kind === 'fence' && e.t >= t);
  const alerts = events.filter((e) => e.kind === 'alert').slice(alerts0).map((e) => e.detail.slice(0, 200));
  startNode(s); await bothUp();
  return { scenario: 'stale', oldPrimaryRecords: older, newPrimaryRecords: newer, stalePromoted: promoted, staleFenced: fenced, alerts, primaryAfter: await primaryNow(), expectedPrimary: s, recordsAfter: records((await primaryNow())!).length };
}
async function scenarioCut() {
  await bothUp(); const p = (await primaryNow())!, s: Node = p === 'a' ? 'b' : 'a';
  say(`SCENARIO cut: network to standby ${s} cut for 150 s; primary ${p} must carry on and alert`);
  const alertsBefore = events.filter((e) => e.kind === 'alert').length;
  const prober = new Prober(), writer = new Writer();
  await sleep(3000);
  cutNode(s); const cutAt = Date.now();
  await waitFor('peer-down alert', async () => events.filter((e) => e.kind === 'alert').length > alertsBefore, 200_000);
  const alertAfterMs = Date.now() - cutAt;
  await sleep(Math.max(0, 150_000 - (Date.now() - cutAt)));
  const roles = { [p]: (await state(p))?.role, [s]: (await state(s))?.role };
  healAll();
  await sleep(15_000);
  const load = writer.stop(), probe = prober.stop();
  const fp = records(p).length, fsr = replicaRecords(s);
  return { scenario: 'cut', primary: p, standby: s, alertAfterMs, rolesDuringCut: roles, primaryRecords: fp, standbyReplicaRecordsAfterHeal: fsr, replicaCaughtUp: fp === fsr, ...probe, ...load, lag: (await state(p))?.lag };
}

async function main() {
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
  rmSync(WORK, { recursive: true, force: true }); mkdirSync(path.join(WORK, 'a'), { recursive: true }); mkdirSync(path.join(WORK, 'b'), { recursive: true });
  // The password exists on server a only, as after a first install; b must receive it.
  new Auth(path.join(WORK, 'a'), { minLength: 12 }).reset(PASSWORD);
  const results: unknown[] = [];
  const run = { stop: scenarioStop, kill: scenarioKill, cut: scenarioCut, deploy: scenarioDeploy, rebuild: scenarioRebuild, stale: scenarioStale };
  try {
    for (const [name, fn] of Object.entries(run)) {
      if (only && only !== name) continue;
      const r = await fn(); results.push(...(Array.isArray(r) ? r : [r])); say(`RESULT ${JSON.stringify(r)}`);
    }
    const lag = (await state((await primaryNow())!))?.lag;
    const report = { ranAt: new Date().toISOString(), platform: `${process.platform} node ${process.version}`, note: 'Local harness: two gateways on one machine, a Node stand-in for Caddy, fake DuckDNS/ntfy, fence = kill the process tree. Simulated market data.', replicationLag: lag, results, events: events.map((e) => ({ ...e, t: new Date(e.t).toISOString() })) };
    if (!existsSync(path.join(ROOT, 'docs'))) mkdirSync(path.join(ROOT, 'docs'));
    // A single-scenario run does not replace the committed full report.
    writeFileSync(only ? path.join(WORK, 'report.json') : path.join(ROOT, 'docs', 'twonode-report.json'), JSON.stringify(report, null, 2).replaceAll(JSON.stringify(os.tmpdir()).slice(1, -1), '<tmp>'));
    say(`report written to ${only ? '.twonode/report.json' : 'docs/twonode-report.json'}`);
  } catch (e) { say(`FAILED: ${(e as Error).stack}`); process.exitCode = 1; }
  finally { await killTree('a'); await killTree('b'); process.exit(); }
}
void main();
