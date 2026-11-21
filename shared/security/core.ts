/**
 * Security primitives that are pure given a hash/HMAC function (injected, so this file runs anywhere and is
 * unit-tested against published test vectors).
 *
 *  - Audit chain: every audit entry stores the hash of the previous entry, so editing, deleting or reordering
 *    any past line breaks verification from that point on (tamper-evident, append-only).
 *  - TOTP (RFC 6238, SHA-1, 6 digits, 30 s) as used by authenticator apps, with ±1 step tolerance and
 *    replay protection (a code can only be used once).
 *  - Recovery codes: 10 one-time codes like "k7f3-9xq2-m4tp", stored only as hashes.
 *  - Device labels from a User-Agent, for the session list.
 */

export type Hash = (s: string) => string;            // hex digest
export type Hmac = (key: Uint8Array, msg: Uint8Array) => Uint8Array; // HMAC-SHA1

// ── Audit chain ─────────────────────────────────────────────────────────────
export const GENESIS = '0'.repeat(64);
export interface AuditEvent { t: number; type: string; ip?: string; detail?: Record<string, string | number | boolean | null> }
export interface AuditEntry extends AuditEvent { seq: number; prev: string; hash: string }

const stable = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
};
export function chainEntry(prev: { seq: number; hash: string } | null, ev: AuditEvent, hash: Hash): AuditEntry {
  const seq = prev ? prev.seq + 1 : 1, p = prev ? prev.hash : GENESIS;
  const body = { ...ev, seq, prev: p };
  return { ...body, hash: hash(stable(body)) };
}
/** Returns the 1-based line where the chain first breaks, or null if every entry is intact. */
export function verifyChain(entries: AuditEntry[], hash: Hash): { ok: true; count: number } | { ok: false; at: number; reason: string } {
  let prev: AuditEntry | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const { hash: h, ...body } = e;
    if (e.seq !== (prev ? prev.seq + 1 : 1)) return { ok: false, at: i + 1, reason: `sequence ${e.seq} follows ${prev?.seq ?? 0}` };
    if (e.prev !== (prev ? prev.hash : GENESIS)) return { ok: false, at: i + 1, reason: 'link to the previous entry is broken' };
    if (hash(stable(body)) !== h) return { ok: false, at: i + 1, reason: 'entry was modified' };
    prev = e;
  }
  return { ok: true, count: entries.length };
}

// ── Base32 (RFC 4648, no padding) ───────────────────────────────────────────
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(bytes: Uint8Array): string {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function unbase32(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  const out: number[] = []; let bits = 0, val = 0;
  for (const ch of clean) { const i = B32.indexOf(ch); if (i < 0) throw new Error('Invalid base32'); val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}

// ── TOTP ────────────────────────────────────────────────────────────────────
export const TOTP_STEP = 30;
export function hotp(key: Uint8Array, counter: number, hmac: Hmac, digits = 6): string {
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const h = hmac(key, msg);
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
export const stepAt = (ms: number) => Math.floor(ms / 1000 / TOTP_STEP);
export function totp(key: Uint8Array, ms: number, hmac: Hmac, digits = 6) { return hotp(key, stepAt(ms), hmac, digits); }
/** Accepts the current step ±1 (clock drift). Returns the matched step, or null. A step ≤ lastStep is refused (replay). */
export function checkTotp(key: Uint8Array, code: string, ms: number, hmac: Hmac, lastStep = -1): number | null {
  const c = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const now = stepAt(ms);
  for (const s of [now, now - 1, now + 1]) if (s > lastStep && hotp(key, s, hmac) === c) return s;
  return null;
}
export function otpauthUri(secretB32: string, account: string, issuer = 'Trade Pro'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_STEP}`;
}

// ── Recovery codes ──────────────────────────────────────────────────────────
const RC = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o/1/l/i
export function recoveryCode(random: Uint8Array): string {
  if (random.length < 12) throw new Error('need 12 random bytes');
  const s = [...random.slice(0, 12)].map((b) => RC[b % RC.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
export const normalizeRecovery = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
export const looksLikeRecovery = (s: string) => normalizeRecovery(s).length === 12;

// ── Device label ────────────────────────────────────────────────────────────
export function deviceLabel(ua: string | undefined): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|undici/i.test(ua) ? 'Script' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
