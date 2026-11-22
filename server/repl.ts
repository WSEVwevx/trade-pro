/**
 * Two-server operation: roles, journal replication, automatic failover and planned switchover.
 * The decisions are made by shared/ops/failover.ts; this file only observes and acts.
 *
 * Files in the real data folder (TRADEPRO_DATA):
 *   role.json          this node's role and epoch (written only here)
 *   replica/           the files received from the primary (standby only), plus replica/manifest.json
 *   failover.log.jsonl every decision and action, one JSON line each
 *   snapshots/         copies taken before a promotion replaces the data (rule: snapshot first)
 *
 * Modes. A primary runs on the real data folder. A standby (or a fenced ex-primary) runs on a throwaway copy
 * (the replica, or its own data) in the temp folder: the app works for smoke tests and reads, but nothing it
 * does can change the real data, and every write request is refused before it reaches the app.
 * Changing mode means restarting the gateway process: it exits with code 75 and server/supervisor.ts starts
 * it again at once (this is not counted as a crash).
 */
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootRole, decide, fenced, initialState, takeoverBlock, type Action, type NodeState, type Observation, type Role } from '../shared/ops/failover';
import { REPL_FILES, changed, lagStats, verify, type Ack, type Bundle, type Manifest, type ReplFile } from '../shared/ops/repl';

export const RESTART_CODE = 75;
const CHECK_EVERY_MS = 10_000;
const PUSH_POLL_MS = 30_000;

export interface ReplOptions {
  baseDir: string;
  node: 'a' | 'b';
  peerUrl: string | null;
  key: string | null;
  /** Shell command that stops the other server's VM and exits 0 only when it is confirmed stopped. */
  fenceCmd: string | null;
  /** DuckDNS: public subdomain and token; the update uses this server's own public address. */
  dns: { domain: string; token: string; url?: string } | null;
  /** Addresses on the internet; before fencing, at least one must answer. A standby that reaches none of
   *  them is the isolated one and must not stop a primary that is probably fine. */
  witness: string[];
  /** Public mode: a server without the password file has no data yet and must never become primary. */
  requireData?: boolean;
  alert: (key: string, text: string) => void | Promise<void>;
  /** Called before a mode change so the app can save and close sockets. */
  beforeRestart: () => Promise<void>;
  now?: () => number;
}

interface RoleFile { role: Role; epoch: number; promotedAt?: number; reason?: string }
const manifestKey = (m: Manifest) => REPL_FILES.map((f) => `${f}:${m[f] ?? ''}`).join('|');
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export class Replication {
  readonly peerConfigured: boolean;
  readonly viewDir: string;
  role: Role;
  epoch: number;
  private st: NodeState;
  private handingOver = false;
  private exiting = false;
  private acked: Manifest = {};
  /** Sequence numbers start at the clock so they keep increasing across restarts of the primary. */
  private seq = Date.now();
  private lastSeq = 0;
  private pendingSince: number | null = null;
  private gen = 0;              // bumps on every change, so a change during a push is never lost
  private midFlight: number | null = null;
  private pushing = false;
  private lags: number[] = [];
  private lastAckAt: number | null = null;
  private lastPeer: Observation | null = null;
  private lastPushError: string | null = null;
  private timers: NodeJS.Timeout[] = [];
  private restartOn = new Set<string>();
  /** Last time the primary's files were seen to match this standby's copy exactly. */
  private lastSyncedAt: number | null = null;
  /** How long this ex-primary was down before this start (from the heartbeat file); null = unknown. */
  private readonly downBeforeBootMs: number | null;
  private receiving: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private o: ReplOptions) {
    this.now = o.now ?? Date.now;
    this.peerConfigured = !!(o.peerUrl && o.key);
    mkdirSync(o.baseDir, { recursive: true });
    const saved = this.readRole();
    // Right after a promotion the restart must not wait for the (fenced) old primary to answer.
    const fresh = saved?.role === 'primary' && saved.promotedAt && this.now() - saved.promotedAt < 120_000;
    const b = fresh ? { role: 'primary' as Role, epoch: saved!.epoch } : bootRole(saved, o.node, this.peerConfigured);
    this.role = b.role; this.epoch = b.epoch;
    let down: number | null = null;
    try { down = this.now() - Number(readFileSync(path.join(o.baseDir, 'alive.txt'), 'utf8')); } catch { /* first start */ }
    this.downBeforeBootMs = saved?.role === 'primary' && down !== null && Number.isFinite(down) ? down : null;
    this.st = initialState(this.role, this.epoch);
    this.viewDir = this.role === 'primary' ? o.baseDir : this.makeView();
    this.log(`boot as ${this.role} (epoch ${this.epoch})${this.viewDir !== o.baseDir ? `, read-only view in ${this.viewDir}` : ''}`);
    try { const m = JSON.parse(readFileSync(path.join(this.replicaDir, 'manifest.json'), 'utf8')); this.lastSeq = m.seq ?? 0; } catch { /* none yet */ }
  }

  /** Restart the gateway (same role) once a copy of this file arrives (a new standby waiting for the password). */
  restartWhenReceived(file: ReplFile) { this.restartOn.add(file); }

  get replicaDir() { return path.join(this.o.baseDir, 'replica'); }
  /** True only on the primary, outside a planned switchover. Every write path checks this. */
  get writable() { return this.role === 'primary' && this.viewDir === this.o.baseDir && !this.handingOver && !this.exiting; }

  private readRole(): RoleFile | null {
    try { const r = JSON.parse(readFileSync(path.join(this.o.baseDir, 'role.json'), 'utf8')); return r && typeof r.epoch === 'number' ? r : null; } catch { return null; }
  }
  private writeRole(r: RoleFile) {
    const f = path.join(this.o.baseDir, 'role.json');
    writeFileSync(f + '.tmp', JSON.stringify(r)); renameSync(f + '.tmp', f);
  }
  private makeView(): string {
    // The standby reads the replica; a fenced ex-primary reads its own last data.
    const src = this.role === 'standby' && existsSync(this.replicaDir) ? this.replicaDir : this.o.baseDir;
    const dir = path.join(os.tmpdir(), `tradepro-view-${this.o.node}-${process.pid}`);
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    for (const f of REPL_FILES) if (existsSync(path.join(src, f))) cpSync(path.join(src, f), path.join(dir, f));
    for (const f of ['device-id.txt']) if (existsSync(path.join(this.o.baseDir, f))) cpSync(path.join(this.o.baseDir, f), path.join(dir, f));
    return dir;
  }

  log(text: string, extra: Record<string, unknown> = {}) {
    const line = JSON.stringify({ t: new Date(this.now()).toISOString(), node: this.o.node, role: this.role, epoch: this.epoch, text, ...extra });
    console.log(`[repl] ${text}`);
    try { appendFileSync(path.join(this.o.baseDir, 'failover.log.jsonl'), line + '\n'); } catch { /* disk full: still running */ }
  }
  recentLog(n = 50): unknown[] {
    try { return readFileSync(path.join(this.o.baseDir, 'failover.log.jsonl'), 'utf8').trim().split('\n').slice(-n).map((l) => JSON.parse(l)); } catch { return []; }
  }

  start() {
    if (!this.peerConfigured) {
      if (this.role !== 'primary') { this.role = 'primary'; }
      return;
    }
    this.timers.push(setInterval(() => void this.tick(), CHECK_EVERY_MS));
    void this.tick();
    if (this.role === 'primary') {
      try {
        const w = watch(this.o.baseDir, (_e, name) => { if (name && (REPL_FILES as readonly string[]).includes(String(name))) this.changedNow(); });
        w.on('error', () => undefined);
      } catch { /* the 30 s poll still replicates */ }
      this.timers.push(setInterval(() => this.changedNow(false), PUSH_POLL_MS));
      this.changedNow();
    }
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; }

  // ── Replication (primary side) ────────────────────────────────────────────
  private manifestOf(dir: string): { m: Manifest; bytes: Partial<Record<ReplFile, Buffer>> } {
    const m: Manifest = {}, bytes: Partial<Record<ReplFile, Buffer>> = {};
    for (const f of REPL_FILES) { try { const b = readFileSync(path.join(dir, f)); m[f] = sha(b); bytes[f] = b; } catch { /* absent */ } }
    return { m, bytes };
  }
  /** A data file changed (or the periodic check): send what changed. */
  changedNow(isChange = true) {
    if (!this.writable && !this.handingOver) return;
    if (isChange) { this.pendingSince ??= this.now(); this.gen++; if (this.pushing) this.midFlight ??= this.now(); }
    setTimeout(() => void this.push(), isChange ? 20 : 0);
  }
  async push(handover = false): Promise<Ack & { promoted?: boolean } | null> {
    if (!this.peerConfigured || (this.pushing && !handover)) return null;
    this.pushing = true;
    const genAtStart = this.gen;
    try {
      const { m, bytes } = this.manifestOf(this.o.baseDir);
      const files: Bundle['files'] = {};
      for (const f of changed(m, this.acked)) files[f] = bytes[f]!.toString('base64');
      const removed = Object.keys(this.acked).some((f) => !(f in m));
      if (!Object.keys(files).length && !removed && !handover) { this.pendingSince = null; return null; }
      const changedAt = this.pendingSince ?? this.now();
      const b: Bundle = { from: this.o.node, epoch: this.epoch, seq: ++this.seq, changedAt, sentAt: this.now(), manifest: m, files, handover };
      const r = await fetch(`${this.o.peerUrl}/api/repl/push`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.key}` }, body: JSON.stringify(b), signal: AbortSignal.timeout(handover ? 20_000 : 15_000) });
      const ack = (await r.json()) as Ack & { promoted?: boolean };
      if (!ack.ok) { this.lastPushError = ack.reason ?? `HTTP ${r.status}`; this.acked = ack.manifest ?? {}; return ack; }
      this.acked = ack.manifest; this.lastPushError = null; this.lastAckAt = this.now();
      if (Object.keys(files).length) { this.lags.push(this.now() - changedAt); if (this.lags.length > 500) this.lags.shift(); }
      this.pendingSince = null;
      return ack;
    } catch (e) {
      this.lastPushError = (e as Error).message;
      return null;
    } finally {
      this.pushing = false;
      if (this.gen !== genAtStart && !handover) {
        // Something changed while this bundle was in flight: send again now, timing lag from that change.
        this.pendingSince = this.midFlight ?? this.pendingSince ?? this.now(); this.midFlight = null;
        setTimeout(() => void this.push(), 0);
      } else this.midFlight = null;
    }
  }

  // ── Replication (standby side) ────────────────────────────────────────────
  authorized(header: unknown): boolean {
    if (!this.o.key || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    const a = Buffer.from(header.slice(7)), b = Buffer.from(this.o.key);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  /** One bundle at a time: two overlapping copies must not interleave their file writes. */
  receive(b: Bundle): Promise<Ack & { promoted?: boolean }> {
    const r = this.receiving.catch(() => undefined).then(() => this.receiveOne(b));
    this.receiving = r;
    return r;
  }
  private async receiveOne(b: Bundle): Promise<Ack & { promoted?: boolean }> {
    const v = verify(b, { epoch: this.epoch, role: this.role, lastSeq: b.epoch > this.epoch ? 0 : this.lastSeq }, sha, (x) => Buffer.from(x, 'base64'));
    if (!v.ok) return { ok: false, seq: this.lastSeq, manifest: this.replicaManifest(), reason: v.reason };
    mkdirSync(this.replicaDir, { recursive: true });
    for (const [name, bytes] of v.files) { const f = path.join(this.replicaDir, name); await fs.writeFile(f + '.tmp', bytes, { mode: 0o600 }); await fs.rename(f + '.tmp', f); }
    for (const f of REPL_FILES) if (!(f in b.manifest) && existsSync(path.join(this.replicaDir, f))) await fs.unlink(path.join(this.replicaDir, f));
    this.lastSeq = b.seq;
    const trigger = v.files.map(([n]) => n).find((n) => this.restartOn.has(n));
    if (trigger && !b.handover) { this.log(`received ${trigger}: restarting to load it`); setTimeout(() => void this.restart(), 200); }
    if (b.epoch > this.epoch) { this.epoch = b.epoch; this.st = { ...this.st, epoch: b.epoch }; this.writeRole({ role: this.role, epoch: this.epoch }); }
    const manifest = this.replicaManifest(true);
    // A partial copy (the primary believed this server already had a file it lost) is never marked usable.
    if (manifestKey(manifest) !== manifestKey(b.manifest)) {
      await fs.rm(path.join(this.replicaDir, 'manifest.json'), { force: true });
      return { ok: false, seq: b.seq, manifest, reason: 'incomplete copy: send the missing files' };
    }
    await fs.writeFile(path.join(this.replicaDir, 'manifest.json'), JSON.stringify({ seq: b.seq, epoch: b.epoch, from: b.from, receivedAt: this.now(), changedAt: b.changedAt, manifest }));
    if (b.handover) {
      if (this.role !== 'standby') return { ok: false, seq: b.seq, manifest, reason: 'handover refused: this server is not a standby' };
      if (Math.abs(this.now() - b.sentAt) > 15_000) return { ok: false, seq: b.seq, manifest, reason: 'handover request too old (or the clocks differ by more than 15 s)' };
      this.log(`planned switchover: taking over from ${b.from} at epoch ${b.epoch + 1}`);
      this.promoteFromReplica(b.epoch + 1, `planned switchover from ${b.from}`);
      this.role = 'primary'; this.epoch = b.epoch + 1;
      setTimeout(() => void this.restart(), 200);
      return { ok: true, seq: b.seq, manifest, promoted: true };
    }
    return { ok: true, seq: b.seq, manifest };
  }
  private replicaManifest(recompute = false): Manifest {
    if (!recompute) { try { return JSON.parse(readFileSync(path.join(this.replicaDir, 'manifest.json'), 'utf8')).manifest ?? {}; } catch { return {}; } }
    return this.manifestOf(this.replicaDir).m;
  }

  // ── Monitoring and failover ──────────────────────────────────────────────
  async observePeer(): Promise<Observation> {
    try {
      const r = await fetch(`${this.o.peerUrl}/api/repl/state`, { headers: { authorization: `Bearer ${this.o.key}` }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
      const j = (await r.json()) as { role?: Role; epoch?: number; hasData?: boolean; files?: string };
      if (!j.role || typeof j.epoch !== 'number') return { ok: false, error: 'bad answer' };
      if (j.role === 'primary' && this.role === 'standby' && j.files && this.replicaComplete() && j.files === sha(Buffer.from(manifestKey(this.replicaManifest())))) this.lastSyncedAt = this.now();
      return { ok: true, role: j.role, epoch: j.epoch, hasData: j.hasData };
    } catch (e) { return { ok: false, error: (e as Error).name === 'TimeoutError' ? 'timeout' : (e as Error).message.slice(0, 80) }; }
  }

  private replicaComplete(): boolean {
    try { const m = JSON.parse(readFileSync(path.join(this.replicaDir, 'manifest.json'), 'utf8')) as { manifest?: Manifest }; return !!m.manifest && manifestKey(m.manifest) === manifestKey(this.manifestOf(this.replicaDir).m); } catch { return false; }
  }
  private get hasData(): boolean {
    if (!this.o.requireData) return true;
    const f = path.join(this.role === 'standby' && existsSync(this.replicaDir) ? this.replicaDir : this.o.baseDir, 'auth.json');
    try { return readFileSync(f, 'utf8').includes('"hash"'); } catch { return false; }
  }
  private opts() {
    const hasData = this.hasData;
    return { peerConfigured: true, node: this.o.node, canFence: !!this.o.fenceCmd, hasData,
      blocked: takeoverBlock({ role: this.role, hasData, lastSyncedAt: this.lastSyncedAt, peerDownSince: this.st.peerDownSince, downBeforeBootMs: this.downBeforeBootMs }) };
  }

  private ticking = false;
  async tick() {
    if (this.ticking || this.exiting || this.handingOver) return;
    this.ticking = true;
    try {
      const obs = await this.observePeer();
      this.lastPeer = obs;
      if (this.role === 'primary') try { writeFileSync(path.join(this.o.baseDir, 'alive.txt'), String(this.now())); } catch { /* disk full */ }
      const r = decide(this.st, obs, this.now(), this.opts());
      this.st = r.state;
      await this.run(r.actions);
    } finally { this.ticking = false; }
  }

  private async run(actions: Action[]) {
    let restart = false;
    const sending: Promise<unknown>[] = [];
    for (const a of actions) {
      switch (a.kind) {
        case 'log': this.log(a.text); break;
        case 'alert': this.log(`alert: ${a.text}`, { alert: a.key }); sending.push(Promise.resolve(this.o.alert(a.key, a.text)).catch(() => undefined)); break;
        case 'fence-peer': {
          const ok = await this.fence();
          this.st = fenced(this.st, ok);
          this.log(ok ? 'fence confirmed: the other server is stopped' : 'fence FAILED: the other server could not be confirmed stopped', { fence: ok });
          if (ok) { const r = decide(this.st, { ok: false, error: 'fenced' }, this.now(), this.opts()); this.st = r.state; await this.run(r.actions); return; }
          break;
        }
        case 'promote': {
          const from = this.role;
          this.log(`promote to primary at epoch ${a.epoch}: ${a.reason}`);
          if (from === 'standby') {
            try { this.promoteFromReplica(a.epoch, a.reason); }
            catch (e) {
              this.st = { ...initialState('standby', this.epoch), peerDownSince: this.st.peerDownSince };
              this.log(`promotion refused: ${(e as Error).message}`);
              await this.o.alert('failover-blocked', `Promotion refused: ${(e as Error).message}`);
              return;
            }
          }
          else this.writeRole({ role: 'primary', epoch: a.epoch, promotedAt: this.now(), reason: a.reason });
          this.role = 'primary'; this.epoch = a.epoch;
          // Already running on the real data folder (no peer configured, or a restart right after promotion)?
          restart = this.viewDir !== this.o.baseDir;
          break;
        }
        case 'demote':
          this.log(`step down to standby at epoch ${a.epoch}: ${a.reason}`);
          this.writeRole({ role: 'standby', epoch: a.epoch, reason: a.reason });
          restart = this.role === 'primary' || this.role === 'fenced'; this.role = 'standby'; this.epoch = a.epoch;
          break;
        case 'repoint-dns': await this.repointDns(); break;
      }
    }
    // A promotion restarts the process: let the phone alert go out first (bounded).
    if (restart) { await Promise.race([Promise.all(sending), new Promise((r) => setTimeout(r, 5000))]); await this.restart(); }
  }

  /** Replace the data with the replica (after a snapshot of what was there) and record the new role. */
  private promoteFromReplica(epoch: number, reason: string) {
    // Never replace the data with an incomplete copy, and keep our own data if no copy was ever received.
    const has = this.replicaComplete();
    if (existsSync(this.replicaDir) && !has) throw new Error('the copy on this server is incomplete');
    const snap = path.join(this.o.baseDir, 'snapshots', `pre-promote-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`);
    mkdirSync(snap, { recursive: true });
    for (const f of REPL_FILES) if (existsSync(path.join(this.o.baseDir, f))) cpSync(path.join(this.o.baseDir, f), path.join(snap, f));
    for (const f of has ? REPL_FILES : []) {
      const src = path.join(this.replicaDir, f), dst = path.join(this.o.baseDir, f);
      if (existsSync(src)) { cpSync(src, dst + '.tmp'); renameSync(dst + '.tmp', dst); } else if (existsSync(dst)) rmSync(dst);
    }
    this.writeRole({ role: 'primary', epoch, promotedAt: this.now(), reason });
    this.log(`${has ? 'data replaced by the replica' : 'no copy received yet: this server keeps its own data'} (previous data kept in ${path.relative(this.o.baseDir, snap)})`);
  }

  /** Any HTTP answer from any witness counts (even an error page): it proves this server is online. */
  private async online(): Promise<string | null> {
    for (const u of this.o.witness) {
      try { await fetch(u, { method: 'HEAD', signal: AbortSignal.timeout(5000) }); return u; } catch { /* next */ }
    }
    return null;
  }
  private async fence(): Promise<boolean> {
    if (!this.o.fenceCmd) return false;
    if (this.o.witness.length) {
      const w = await this.online();
      if (!w) { this.log(`not fencing: this server cannot reach the internet either (${this.o.witness.join(', ')}), so it is probably the isolated one; the primary is left alone`); return false; }
      this.log(`online check passed (${w}): the other server is down, not this one`);
    }
    return this.runFence();
  }
  private runFence(): Promise<boolean> {
    this.log(`fencing: ${this.o.fenceCmd}`);
    return new Promise((resolve) => {
      const p = spawn(this.o.fenceCmd!, { shell: true, env: { ...process.env, TRADEPRO_PEER_NODE: this.o.node === 'a' ? 'b' : 'a' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
      const t = setTimeout(() => { p.kill('SIGKILL'); this.log('fence timed out after 4 min'); resolve(false); }, 240_000);
      p.on('exit', (code) => { clearTimeout(t); if (out.trim()) this.log(`fence output: ${out.trim().slice(-300)}`); resolve(code === 0); });
      p.on('error', () => { clearTimeout(t); resolve(false); });
    });
  }

  private async repointDns() {
    if (!this.o.dns) { this.log('no DuckDNS settings: the public name was not changed (traffic still reaches this server through the other one\'s proxy only if that one is up)'); return; }
    const sub = this.o.dns.domain.replace(/\.duckdns\.org$/, '');
    const url = `${this.o.dns.url ?? 'https://www.duckdns.org/update'}?domains=${encodeURIComponent(sub)}&token=${encodeURIComponent(this.o.dns.token)}&ip=`;
    for (let i = 0; i < 3; i++) {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) }).then((r) => r.text()).catch((e) => String(e));
      if (res.trim().startsWith('OK')) { this.log(`public name ${this.o.dns.domain} now points at this server`); return; }
      this.log(`DuckDNS update failed (${res.trim().slice(0, 40)}), retrying`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    this.o.alert('failover', `Failover done but ${this.o.dns.domain} could not be repointed; the other server's proxy may still send traffic here. Check DuckDNS.`);
  }

  /** Planned switchover: pause writes, send the final copy, the standby takes over, this server becomes standby. */
  async switchover(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.peerConfigured || this.role !== 'primary') return { ok: false, reason: 'No other server is configured' };
    // Nothing is paused unless the other server is up, is the standby and holds data: a stop while it is down must
    // not end in the "outcome unknown" state below.
    const before = await this.observePeer();
    if (!before.ok) return { ok: false, reason: `The other server does not answer (${before.error})` };
    if (before.role !== 'standby' || before.hasData === false) return { ok: false, reason: before.hasData === false ? 'The other server has no copy of the data yet' : `The other server is ${before.role}, not standby` };
    this.handingOver = true;
    this.log('planned switchover: writes paused, sending the final copy');
    await this.o.beforeRestart(); // flush the journal to disk first
    this.acked = {}; // the final copy carries every file
    const ack = await this.push(true);
    if (!ack) {
      // No answer: the other server may or may not have taken over. Writes stay paused until it says.
      this.log('switchover: no answer; writes stay paused until the other server says whether it took over');
      let not = 0;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const o = await this.observePeer();
        if (o.ok && o.role === 'primary' && o.epoch > this.epoch) {
          this.epoch = o.epoch; this.role = 'standby'; this.writeRole({ role: 'standby', epoch: o.epoch, reason: 'planned switchover (late answer)' });
          this.log(`switchover done: the other server is primary at epoch ${o.epoch}`);
          return { ok: true };
        }
        if (o.ok && o.role !== 'primary' && ++not >= 6) { this.handingOver = false; this.log('switchover cancelled: the other server did not take over'); return { ok: false, reason: 'The other server did not take over; this server stays primary.' }; }
      }
      this.writeRole({ role: 'fenced', epoch: this.epoch, reason: 'switchover outcome unknown' });
      this.role = 'fenced'; this.log('switchover outcome unknown: this server stops writing until the other one answers');
      void this.o.alert('failover-blocked', 'A switchover got no answer, so this server stopped writing. It resumes when the other server answers.');
      setTimeout(() => void this.restart(), 1500);
      return { ok: false, reason: 'The other server did not answer; this server stopped writing until it does.' };
    }
    if (!ack.ok || !ack.promoted) { this.handingOver = false; this.log(`switchover cancelled: ${ack.reason ?? 'refused'}`); return { ok: false, reason: `The other server did not take over (${ack.reason ?? 'refused'}); this server stays primary.` }; }
    this.epoch += 1; this.role = 'standby';
    this.writeRole({ role: 'standby', epoch: this.epoch, reason: 'planned switchover' });
    this.log(`switchover done: the other server is primary at epoch ${this.epoch}`);
    return { ok: true };
  }

  // ── Planned switchover and manual role changes (POST /api/repl/role) ───────
  async setRole(role: Role | 'fence'): Promise<{ ok: boolean; reason?: string }> {
    if (role === 'standby' && this.role === 'primary') {
      const r = await this.switchover();
      if (r.ok) setTimeout(() => void this.restart(), 200);
      return r;
    }
    if (role === 'primary' && this.role !== 'primary') {
      // Manual override for when the other server is known to be off (runbook "failover blocked").
      const epoch = this.epoch + 1;
      this.log('manual promotion requested on this server');
      if (!this.hasData) return { ok: false, reason: 'This server has no data yet' };
      if (this.role === 'standby') { try { this.promoteFromReplica(epoch, 'manual'); } catch (e) { return { ok: false, reason: (e as Error).message }; } } else this.writeRole({ role: 'primary', epoch, promotedAt: this.now(), reason: 'manual' });
      this.role = 'primary'; this.epoch = epoch;
      setTimeout(() => void this.restart(), 200);
      return { ok: true };
    }
    if (role === 'fence' || role === 'fenced') {
      this.writeRole({ role: 'fenced', epoch: this.epoch, reason: 'manual fence' });
      this.log('manually fenced: this server stops writing');
      this.role = 'fenced'; setTimeout(() => void this.restart(), 200);
      return { ok: true };
    }
    return { ok: true, reason: `already ${this.role}` };
  }

  private async restart() {
    if (this.exiting) return;
    this.exiting = true;
    this.log(`restarting the gateway as ${this.role}`);
    try { await this.o.beforeRestart(); } catch { /* restart anyway */ }
    process.exit(RESTART_CODE);
  }

  /** Graceful stop of a primary: make sure the standby has everything first (bounded wait). */
  async flushBeforeExit() {
    if (this.role !== 'primary' || !this.peerConfigured) return;
    this.pendingSince ??= this.now();
    await Promise.race([this.push(), new Promise((r) => setTimeout(r, 3000))]);
  }

  status() {
    return {
      node: this.o.node, role: this.role, epoch: this.epoch, writable: this.writable, peerConfigured: this.peerConfigured, hasData: this.hasData,
      files: this.role === 'primary' ? sha(Buffer.from(manifestKey(this.manifestOf(this.o.baseDir).m))) : undefined, lastSyncedAt: this.lastSyncedAt,
      peer: this.lastPeer ? (this.lastPeer.ok ? { ok: true, role: this.lastPeer.role, epoch: this.lastPeer.epoch } : { ok: false, error: this.lastPeer.error }) : null,
      lag: lagStats(this.lags, this.lastAckAt), lastPushError: this.lastPushError, lastSeq: this.role === 'primary' ? this.seq : this.lastSeq,
      fencing: !!this.o.fenceCmd, dns: !!this.o.dns, peerDownSince: this.st.peerDownSince,
    };
  }
}

/** Settings from the environment. */
export function replOptionsFromEnv(env: NodeJS.ProcessEnv, baseDir: string, alert: ReplOptions['alert'], beforeRestart: ReplOptions['beforeRestart']): ReplOptions {
  const node = env.TRADEPRO_NODE === 'b' ? 'b' : 'a';
  let token = env.TRADEPRO_DUCKDNS_TOKEN?.trim() || '';
  const tf = env.TRADEPRO_DUCKDNS_TOKEN_FILE?.trim() || '/etc/tradepro-duckdns.token';
  if (!token && existsSync(tf)) { try { const lines = readFileSync(tf, 'utf8').trim().split('\n'); token = (lines[1] ?? lines[0]).trim(); } catch { /* not readable by this user */ } }
  const domain = env.TRADEPRO_PUBLIC_NAME?.trim() || '';
  return {
    baseDir, node,
    peerUrl: env.TRADEPRO_PEER_URL?.trim().replace(/\/$/, '') || null,
    key: env.TRADEPRO_REPL_KEY?.trim() || null,
    fenceCmd: env.TRADEPRO_FENCE_CMD?.trim() || null,
    dns: domain && token ? { domain, token, url: env.TRADEPRO_DUCKDNS_URL?.trim() || undefined } : null,
    witness: (env.TRADEPRO_WITNESS_URLS ?? 'https://www.duckdns.org/,https://ntfy.sh/').split(',').map((s) => s.trim()).filter(Boolean),
    alert, beforeRestart, requireData: !!env.TRADEPRO_PUBLIC_URL?.trim(),
  };
}
