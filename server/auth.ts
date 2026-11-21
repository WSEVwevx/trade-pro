/**
 * Gateway password. Stored only as a salted scrypt hash in data/auth.json; sessions are random
 * in-memory tokens that expire after 12 hours or on restart.
 *
 * Local mode: optional (the gateway binds to 127.0.0.1). Public mode (`locked`): mandatory, cannot be
 * removed from the app, longer minimum; set it on the server with `npm run set-password`.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const TTL = 12 * 3_600_000;
const PER_IP = 5;      // failed sign-ins per address per minute
const GLOBAL = 30;     // failed sign-ins from all addresses per minute

export interface AuthOptions { locked?: boolean; minLength?: number }

export class Auth {
  private rec: { salt: string; hash: string } | null = null;
  private tokens = new Map<string, number>();
  private fails = new Map<string, number[]>();
  private file: string;
  readonly locked: boolean;
  readonly minLength: number;

  constructor(dataDir: string, opts: AuthOptions = {}) {
    this.file = path.join(dataDir, 'auth.json');
    this.locked = opts.locked === true;
    this.minLength = opts.minLength ?? 8;
    try {
      if (existsSync(this.file)) {
        const r = JSON.parse(readFileSync(this.file, 'utf8'));
        this.rec = r && typeof r.salt === 'string' && typeof r.hash === 'string' ? r : null;
      }
    } catch { this.rec = null; }
  }
  get required() { return this.rec !== null; }

  private hash(password: string, salt: string) { return scryptSync(password, Buffer.from(salt, 'hex'), 64); }
  private check(password: string): boolean {
    if (!this.rec) return true;
    const a = this.hash(password, this.rec.salt), b = Buffer.from(this.rec.hash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
  private issue(): string { const t = randomBytes(32).toString('hex'); this.tokens.set(t, Date.now() + TTL); return t; }
  private write(rec: { salt: string; hash: string } | null) {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.rec = rec;
  }

  valid(token: unknown): boolean {
    if (!this.rec) return true;
    if (typeof token !== 'string') return false;
    const exp = this.tokens.get(token);
    if (!exp || exp < Date.now()) { this.tokens.delete(token as string); return false; }
    return true;
  }

  private recent(key: string, now: number) {
    const list = (this.fails.get(key) ?? []).filter((t) => now - t < 60_000);
    if (list.length) this.fails.set(key, list); else this.fails.delete(key);
    return list;
  }

  /** Rate-limited per client address, plus a global ceiling against distributed guessing. */
  login(password: unknown, ip = 'local'): { ok: boolean; token?: string; reason?: string } {
    const now = Date.now();
    if (this.recent(ip, now).length >= PER_IP || this.recent('*', now).length >= GLOBAL) return { ok: false, reason: 'Too many attempts — wait a minute' };
    if (typeof password !== 'string' || !this.check(password)) {
      for (const k of [ip, '*']) this.fails.set(k, [...this.recent(k, now), now]);
      if (this.fails.size > 10_000) this.fails.clear(); // bound memory under a flood of addresses
      return { ok: false, reason: 'Incorrect password' };
    }
    return { ok: true, token: this.issue() };
  }

  /** Set, change or (with an empty new password, local mode only) remove the password. Changing requires the current one. */
  setPassword(current: unknown, next: unknown): { ok: boolean; token?: string; reason?: string } {
    if (this.rec && (typeof current !== 'string' || !this.check(current))) return { ok: false, reason: 'Current password is incorrect' };
    if (typeof next !== 'string') return { ok: false, reason: 'Invalid password' };
    if (next === '') {
      if (this.locked) return { ok: false, reason: 'This Trade Pro is on the internet, so the password cannot be removed' };
      this.tokens.clear(); this.write(null); return { ok: true };
    }
    if (next.length < this.minLength || next.length > 200) return { ok: false, reason: `Password must be at least ${this.minLength} characters` };
    this.tokens.clear();
    const salt = randomBytes(16).toString('hex');
    this.write({ salt, hash: this.hash(next, salt).toString('hex') });
    return { ok: true, token: this.issue() };
  }

  /** Server-side reset (used by `npm run set-password`, which needs shell access to the server). */
  reset(next: string): { ok: boolean; reason?: string } {
    if (next.length < this.minLength || next.length > 200) return { ok: false, reason: `Password must be at least ${this.minLength} characters` };
    this.tokens.clear();
    const salt = randomBytes(16).toString('hex');
    this.write({ salt, hash: this.hash(next, salt).toString('hex') });
    return { ok: true };
  }
}
