/**
 * Sign-in for the gateway: password (salted scrypt), optional two-factor (TOTP) with one-time recovery codes,
 * passkeys (WebAuthn, see security/passkeys.ts) and a session list.
 *
 * Stored in data/auth.json (mode 600): the password hash, the TOTP secret, recovery-code hashes and passkey
 * public keys. Never stored: the password, recovery codes, or session tokens. Sessions are random tokens; only
 * their SHA-256 is kept (data/sessions.json, mode 600), so a restart or a switch to the other server keeps you
 * signed in, while the file alone cannot be used to sign in. Sessions expire after 12 hours, on sign-out, on
 * revoke, and on any password change or reset (each session is bound to the password's salt).
 *
 * Local mode: the password is optional (the gateway binds to 127.0.0.1). Public mode (`locked`): mandatory,
 * cannot be removed, longer minimum; set or reset it on the server with `npm run set-password`.
 */
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { base32, checkTotp, deviceLabel, looksLikeRecovery, normalizeRecovery, otpauthUri, recoveryCode, unbase32 } from '../shared/security/core';

const TTL = 12 * 3_600_000;
const PER_IP = 5;       // failed sign-ins per address per minute
const GLOBAL = 30;      // failed sign-ins from all addresses per minute
const MAX_SESSIONS = 50;
const RECOVERY_COUNT = 10;

export type Method = 'password' | 'password+totp' | 'recovery' | 'passkey' | 'setup' | 'smoke';
export interface Passkey { id: string; publicKey: string; counter: number; transports?: string[]; name: string; createdAt: number; lastUsed: number | null; backedUp: boolean }
interface Rec {
  salt: string; hash: string;
  totp?: { secret: string; since: number; lastStep: number };
  recovery?: string[];
  passkeys?: Passkey[];
  userHandle?: string;
}
export interface Session { id: string; created: number; lastSeen: number; ip: string; device: string; method: Method }
interface Stored extends Session { pw: string }
export interface AuthOptions { locked?: boolean; minLength?: number; /** Deploy smoke tests: a key that signs in READ-ONLY (cannot trade or change anything). */ smokeKey?: string | null }
export interface LoginResult { ok: boolean; token?: string; reason?: string; need?: 'totp'; method?: Method }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Uint8Array, m: Uint8Array) => new Uint8Array(createHmac('sha1', k).update(m).digest());
export const sessionId = (token: string) => sha(token).slice(0, 16);
/** The key a session is stored under: SHA-256 of the token. */
export const sessionKey = (token: string) => sha(token);

export class Auth {
  private rec: Rec | null = null;
  private sessions = new Map<string, Stored>(); // sha256(token) → session
  private sessFile: string;
  private sessTimer: NodeJS.Timeout | null = null;
  private sessSavedAt = 0;
  private fails = new Map<string, number[]>();
  private pendingTotp: { secret: string; exp: number } | null = null;
  private file: string;
  readonly locked: boolean;
  readonly minLength: number;

  private readonly opts: AuthOptions;
  constructor(dataDir: string, opts: AuthOptions = {}) {
    this.file = path.join(dataDir, 'auth.json');
    this.sessFile = path.join(dataDir, 'sessions.json');
    this.locked = opts.locked === true;
    this.minLength = opts.minLength ?? 8;
    this.opts = opts;
    try {
      if (existsSync(this.file)) {
        const r = JSON.parse(readFileSync(this.file, 'utf8'));
        this.rec = r && typeof r.salt === 'string' && typeof r.hash === 'string' ? r : null;
      }
    } catch { this.rec = null; }
    try {
      const list = existsSync(this.sessFile) ? JSON.parse(readFileSync(this.sessFile, 'utf8')) : [];
      const now = Date.now();
      for (const [k, v] of Array.isArray(list) ? list : []) if (typeof k === 'string' && v && this.rec && v.pw === this.pwStamp() && now - v.created <= TTL) this.sessions.set(k, v);
    } catch { /* unreadable: everyone signs in again */ }
  }
  private pwStamp() { return this.rec ? this.rec.salt.slice(0, 12) : ''; }
  /** Writes the hashed sessions soon (lastSeen changes are written at most once a minute). */
  private persistSessions(urgent = true) {
    if (!urgent && Date.now() - this.sessSavedAt < 60_000) return;
    if (this.sessTimer) return;
    this.sessTimer = setTimeout(() => {
      this.sessTimer = null; this.sessSavedAt = Date.now();
      try {
        mkdirSync(path.dirname(this.sessFile), { recursive: true });
        writeFileSync(`${this.sessFile}.tmp`, JSON.stringify([...this.sessions]), { mode: 0o600 });
        renameSync(`${this.sessFile}.tmp`, this.sessFile);
      } catch (e) { console.error('[auth] could not save sessions', e); }
    }, urgent ? 50 : 1000);
    this.sessTimer.unref?.();
  }
  get required() { return this.rec !== null; }
  get totpEnabled() { return !!this.rec?.totp; }
  get passkeys(): Passkey[] { return this.rec?.passkeys ?? []; }
  get recoveryLeft() { return this.rec?.recovery?.length ?? 0; }
  /** Stable random WebAuthn user handle (never the username). */
  get userHandle(): string {
    if (!this.rec) throw new Error('Set a password first');
    if (!this.rec.userHandle) { this.rec.userHandle = randomBytes(32).toString('base64url'); this.save(); }
    return this.rec.userHandle;
  }

  private hash(password: string, salt: string) { return scryptSync(password, Buffer.from(salt, 'hex'), 64); }
  checkPassword(password: unknown): boolean {
    if (!this.rec) return true;
    if (typeof password !== 'string') return false;
    const a = this.hash(password, this.rec.salt), b = Buffer.from(this.rec.hash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
  private save() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.rec), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  // ── Sessions ────────────────────────────────────────────────────────────
  issue(method: Method, ip = 'local', ua?: string, now = Date.now()): string {
    const t = randomBytes(32).toString('hex');
    this.sessions.set(sessionKey(t), { id: sessionId(t), created: now, lastSeen: now, ip, device: deviceLabel(ua), method, pw: this.pwStamp() });
    if (this.sessions.size > MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      this.sessions.delete(oldest[0]);
    }
    this.persistSessions();
    return t;
  }
  valid(token: unknown, ip?: string, now = Date.now()): boolean {
    if (!this.rec) return true;
    if (typeof token !== 'string') return false;
    const k = sessionKey(token), s = this.sessions.get(k);
    if (!s || now - s.created > TTL || s.pw !== this.pwStamp()) { if (s) { this.sessions.delete(k); this.persistSessions(); } return false; }
    s.lastSeen = now; if (ip) s.ip = ip;
    this.persistSessions(false);
    return true;
  }
  session(token: unknown): Session | null { const s = typeof token === 'string' ? this.sessions.get(sessionKey(token)) : undefined; return s ? strip(s) : null; }
  listSessions(): Session[] { return [...this.sessions.values()].map(strip).sort((a, b) => b.lastSeen - a.lastSeen); }
  /** Ends a session by its public id. Returns its key (sessionKey of the token) so the caller can close its live connection. */
  revoke(id: string): string | null {
    for (const [k, s] of this.sessions) if (s.id === id) { this.sessions.delete(k); this.persistSessions(); return k; }
    return null;
  }
  logout(token: unknown) { if (typeof token === 'string' && this.sessions.delete(sessionKey(token))) this.persistSessions(); }
  private clearSessions() { this.sessions.clear(); this.persistSessions(); }

  // ── Rate limiting ───────────────────────────────────────────────────────
  private recent(key: string, now: number) {
    const list = (this.fails.get(key) ?? []).filter((t) => now - t < 60_000);
    if (list.length) this.fails.set(key, list); else this.fails.delete(key);
    return list;
  }
  limited(ip: string, now = Date.now()) { return this.recent(ip, now).length >= PER_IP || this.recent('*', now).length >= GLOBAL; }
  noteFail(ip: string, now = Date.now()) {
    for (const k of [ip, '*']) this.fails.set(k, [...this.recent(k, now), now]);
    if (this.fails.size > 10_000) this.fails.clear();
  }

  /** Password sign-in, then a 6-digit code or a recovery code when two-factor is on. Rate-limited per address. */
  login(password: unknown, ip = 'local', opts: { code?: unknown; ua?: string; now?: number } = {}): LoginResult {
    const now = opts.now ?? Date.now();
    if (this.limited(ip, now)) return { ok: false, reason: 'Too many attempts — wait a minute' };
    if (typeof password !== 'string' || !this.checkPassword(password)) { this.noteFail(ip, now); return { ok: false, reason: 'Incorrect password' }; }
    if (!this.rec?.totp) return { ok: true, token: this.issue('password', ip, opts.ua, now), method: 'password' };
    const code = typeof opts.code === 'string' ? opts.code.trim() : '';
    if (!code) return { ok: false, need: 'totp', reason: 'Enter the 6-digit code from your authenticator app, or a recovery code' };
    if (looksLikeRecovery(code)) {
      if (!this.useRecovery(code)) { this.noteFail(ip, now); return { ok: false, need: 'totp', reason: 'That recovery code is not valid (each works once)' }; }
      return { ok: true, token: this.issue('recovery', ip, opts.ua, now), method: 'recovery' };
    }
    const step = checkTotp(unbase32(this.rec.totp.secret), code, now, hmac, this.rec.totp.lastStep);
    if (step === null) { this.noteFail(ip, now); return { ok: false, need: 'totp', reason: 'Incorrect or already-used code' }; }
    this.rec.totp.lastStep = step; this.save();
    return { ok: true, token: this.issue('password+totp', ip, opts.ua, now), method: 'password+totp' };
  }

  // ── Password ────────────────────────────────────────────────────────────
  /** Set, change or (with an empty new password, local mode only) remove the password. Changing requires the current one and ends all sessions. */
  /** Read-only sign-in for the deploy pipeline's smoke test. Off unless a key of 32+ characters is configured. */
  smokeLogin(key: unknown, ip = 'local', ua?: string, now = Date.now()): LoginResult {
    const want = this.opts.smokeKey ?? '';
    if (!this.rec || want.length < 32 || typeof key !== 'string') return { ok: false, reason: 'Smoke-test sign-in is not enabled' };
    if (this.limited(ip, now)) return { ok: false, reason: 'Too many attempts — wait a minute' };
    const a = createHash('sha256').update(key).digest(), b = createHash('sha256').update(want).digest();
    if (!timingSafeEqual(a, b)) { this.noteFail(ip, now); return { ok: false, reason: 'Wrong key' }; }
    return { ok: true, token: this.issue('smoke', ip, ua, now), method: 'smoke' };
  }
  /** True for a read-only (smoke-test) session. */
  readOnly(token: unknown): boolean { return this.session(token)?.method === 'smoke'; }

  setPassword(current: unknown, next: unknown, ip = 'local', ua?: string): LoginResult {
    if (this.rec && !this.checkPassword(current)) return { ok: false, reason: 'Current password is incorrect' };
    if (typeof next !== 'string') return { ok: false, reason: 'Invalid password' };
    if (next === '') {
      if (this.locked) return { ok: false, reason: 'This Trade Pro is on the internet, so the password cannot be removed' };
      if (this.rec?.totp || this.passkeys.length) return { ok: false, reason: 'Remove two-factor and passkeys first' };
      this.clearSessions(); this.rec = null;
      mkdirSync(path.dirname(this.file), { recursive: true }); writeFileSync(this.file, 'null');
      return { ok: true };
    }
    if (next.length < this.minLength || next.length > 200) return { ok: false, reason: `Password must be at least ${this.minLength} characters` };
    this.clearSessions();
    const salt = randomBytes(16).toString('hex');
    this.rec = { ...(this.rec ?? {}), salt, hash: this.hash(next, salt).toString('hex') };
    this.save();
    return { ok: true, token: this.issue('setup', ip, ua) };
  }
  /** Server-side reset (`npm run set-password`, needs shell access). Two-factor and passkeys are kept. */
  reset(next: string): { ok: boolean; reason?: string } {
    if (next.length < this.minLength || next.length > 200) return { ok: false, reason: `Password must be at least ${this.minLength} characters` };
    this.clearSessions();
    const salt = randomBytes(16).toString('hex');
    this.rec = { ...(this.rec ?? {}), salt, hash: this.hash(next, salt).toString('hex') };
    this.save();
    return { ok: true };
  }
  /** Server-side: turn off two-factor (lost phone and lost recovery codes). */
  resetTwoFactor() { if (this.rec) { delete this.rec.totp; delete this.rec.recovery; this.save(); } }

  // ── Two-factor ──────────────────────────────────────────────────────────
  totpBegin(now = Date.now()): { secret: string; uri: string } {
    if (!this.rec) throw new Error('Set a password first');
    const secret = base32(randomBytes(20));
    this.pendingTotp = { secret, exp: now + 10 * 60_000 };
    return { secret, uri: otpauthUri(secret, 'owner') };
  }
  totpEnable(code: unknown, now = Date.now()): { ok: boolean; reason?: string; recovery?: string[] } {
    const p = this.pendingTotp;
    if (!this.rec || !p || p.exp < now) return { ok: false, reason: 'Setup expired — start again' };
    const step = typeof code === 'string' ? checkTotp(unbase32(p.secret), code, now, hmac) : null;
    if (step === null) return { ok: false, reason: 'That code does not match — check the time on your phone and try the next code' };
    this.rec.totp = { secret: p.secret, since: now, lastStep: step };
    this.pendingTotp = null;
    const recovery = this.newRecovery();
    this.save();
    return { ok: true, recovery };
  }
  totpDisable(password: unknown, code: unknown, now = Date.now()): { ok: boolean; reason?: string } {
    if (!this.rec?.totp) return { ok: false, reason: 'Two-factor is not on' };
    if (!this.checkPassword(password)) return { ok: false, reason: 'Password is incorrect' };
    const c = typeof code === 'string' ? code.trim() : '';
    const okCode = looksLikeRecovery(c) ? this.useRecovery(c) : checkTotp(unbase32(this.rec.totp.secret), c, now, hmac, this.rec.totp.lastStep) !== null;
    if (!okCode) return { ok: false, reason: 'Code is incorrect' };
    delete this.rec.totp; delete this.rec.recovery; this.save();
    return { ok: true };
  }
  regenerateRecovery(password: unknown): { ok: boolean; reason?: string; recovery?: string[] } {
    if (!this.rec?.totp) return { ok: false, reason: 'Turn on two-factor first' };
    if (!this.checkPassword(password)) return { ok: false, reason: 'Password is incorrect' };
    const recovery = this.newRecovery(); this.save();
    return { ok: true, recovery };
  }
  private newRecovery(): string[] {
    const codes = Array.from({ length: RECOVERY_COUNT }, () => recoveryCode(randomBytes(12)));
    this.rec!.recovery = codes.map((c) => sha(`tp-recovery:${normalizeRecovery(c)}`));
    return codes;
  }
  private useRecovery(code: string): boolean {
    const h = sha(`tp-recovery:${normalizeRecovery(code)}`);
    const list = this.rec?.recovery ?? [];
    const i = list.findIndex((x) => timingSafeEqual(Buffer.from(x), Buffer.from(h)));
    if (i < 0) return false;
    list.splice(i, 1); this.save();
    return true;
  }

  // ── Passkey storage (verification lives in security/passkeys.ts) ────────
  addPasskey(p: Passkey) { if (!this.rec) throw new Error('Set a password first'); this.rec.passkeys = [...this.passkeys.filter((x) => x.id !== p.id), p]; this.save(); }
  removePasskey(id: string): boolean { const before = this.passkeys.length; if (this.rec) { this.rec.passkeys = this.passkeys.filter((x) => x.id !== id); this.save(); } return this.passkeys.length < before; }
  touchPasskey(id: string, counter: number, now = Date.now()) { const p = this.passkeys.find((x) => x.id === id); if (p) { p.counter = counter; p.lastUsed = now; this.save(); } }
}

const strip = ({ pw: _pw, ...s }: Stored): Session => s;
