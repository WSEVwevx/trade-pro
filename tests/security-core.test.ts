import { describe, expect, it } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { base32, chainEntry, checkTotp, deviceLabel, hotp, looksLikeRecovery, normalizeRecovery, otpauthUri, recoveryCode, totp, unbase32, verifyChain, type AuditEntry } from '../shared/security/core';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sha1 = (k: Uint8Array, m: Uint8Array) => new Uint8Array(createHmac('sha1', k).update(m).digest());
const KEY = new TextEncoder().encode('12345678901234567890'); // RFC 4226 / 6238 test secret

describe('TOTP (published test vectors)', () => {
  it('HOTP matches RFC 4226 appendix D', () => {
    expect([0, 1, 2, 3, 9].map((c) => hotp(KEY, c, sha1))).toEqual(['755224', '287082', '359152', '969429', '520489']);
  });
  it('TOTP matches RFC 6238 appendix B (SHA-1, 8 digits)', () => {
    expect(totp(KEY, 59_000, sha1, 8)).toBe('94287082');
    expect(totp(KEY, 1111111109_000, sha1, 8)).toBe('07081804');
    expect(totp(KEY, 20000000000_000, sha1, 8)).toBe('65353130');
  });
  it('accepts ±1 step, rejects replays and garbage', () => {
    const t = 1_800_000_000_000;
    const code = totp(KEY, t, sha1);
    const step = checkTotp(KEY, code, t, sha1)!;
    expect(step).not.toBeNull();
    expect(checkTotp(KEY, code, t + 30_000, sha1)).toBe(step);          // next step: still valid (drift)
    expect(checkTotp(KEY, code, t + 90_000, sha1)).toBeNull();          // too late
    expect(checkTotp(KEY, code, t, sha1, step)).toBeNull();             // already used
    expect(checkTotp(KEY, '12345', t, sha1)).toBeNull();
    expect(checkTotp(KEY, 'abcdef', t, sha1)).toBeNull();
  });
  it('base32 round-trips and matches RFC 4648', () => {
    expect(base32(new TextEncoder().encode('foobar'))).toBe('MZXW6YTBOI');
    expect(new TextDecoder().decode(unbase32('mzxw 6ytb-oi'))).toBe('foobar');
    expect(() => unbase32('1')).toThrow();
  });
  it('builds a standard otpauth URI', () => {
    expect(otpauthUri('ABC', 'owner')).toBe('otpauth://totp/Trade%20Pro%3Aowner?secret=ABC&issuer=Trade%20Pro&algorithm=SHA1&digits=6&period=30');
  });
});

describe('audit chain', () => {
  const build = (n: number) => { const out: AuditEntry[] = []; for (let i = 0; i < n; i++) out.push(chainEntry(out[i - 1] ?? null, { t: 1000 + i, type: 'login.ok', ip: '1.2.3.4', detail: { method: 'password', n: i } }, sha)); return out; };
  it('verifies an intact chain', () => { expect(verifyChain(build(5), sha)).toEqual({ ok: true, count: 5 }); });
  it('detects an edited, deleted or reordered entry', () => {
    const edited = build(5); edited[2] = { ...edited[2], ip: '6.6.6.6' };
    expect(verifyChain(edited, sha)).toMatchObject({ ok: false, at: 3, reason: 'entry was modified' });
    const deleted = build(5); deleted.splice(2, 1);
    expect(verifyChain(deleted, sha)).toMatchObject({ ok: false, at: 3 });
    const swapped = build(5); [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
    expect(verifyChain(swapped, sha).ok).toBe(false);
  });
  it('detects a re-hashed forgery that does not link to its predecessor', () => {
    const c = build(3);
    const forged = chainEntry(null, { t: 1, type: 'login.ok' }, sha); // valid hash, wrong link
    expect(verifyChain([c[0], { ...forged, seq: 2 }], sha).ok).toBe(false);
  });
});

describe('recovery codes and devices', () => {
  it('formats codes without ambiguous characters and normalises input', () => {
    const c = recoveryCode(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 255]));
    expect(c).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    expect(c).not.toMatch(/[01oli]/);
    expect(normalizeRecovery(` ${c.toUpperCase()} `)).toBe(c.replace(/-/g, ''));
    expect(looksLikeRecovery('ABCD EFGH JKMN')).toBe(true);
    expect(looksLikeRecovery('123456')).toBe(false);
  });
  it('labels devices', () => {
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36')).toBe('Chrome on Windows');
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140 Safari/537.36 Edg/140')).toBe('Edge on Windows');
    expect(deviceLabel(undefined)).toBe('Unknown device');
  });
});
