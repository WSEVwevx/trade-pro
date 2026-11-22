import { describe, expect, it } from 'vitest';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Auth, sessionKey } from '../server/auth';
import { AuditLog } from '../server/security/audit';
import { Passkeys } from '../server/security/passkeys';
import { totp, unbase32 } from '../shared/security/core';

const dir = () => mkdtempSync(path.join(tmpdir(), 'tp-sec-'));
const sha1 = (k: Uint8Array, m: Uint8Array) => new Uint8Array(createHmac('sha1', k).update(m).digest());
const PW = 'correct horse battery';

// ── A minimal software authenticator (ES256, "none" attestation) ─────────────
const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();
function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) => n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: unsupported');
}
class SoftKey {
  priv: KeyObject; credId = randomBytes(16); counter = 0;
  constructor() { this.priv = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey; }
  private cose() {
    const j = this.priv.export({ format: 'jwk' }) as { x: string; y: string };
    return cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(j.x, 'base64url')], [-3, Buffer.from(j.y, 'base64url')]]));
  }
  register(o: { challenge: string; rp: { id?: string } }, origin: string, flags = 0x45) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: o.challenge, origin, crossOrigin: false }));
    const authData = Buffer.concat([sha256(o.rp.id!), Buffer.from([flags]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, this.credId.length]), this.credId, this.cose()]);
    const att = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: b64u(this.credId), rawId: b64u(this.credId), type: 'public-key', response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ['internal'] }, clientExtensionResults: {} };
  }
  assert(o: { challenge: string; rpId?: string }, origin: string, flags = 0x05) {
    this.counter++;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: o.challenge, origin, crossOrigin: false }));
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(this.counter);
    const authData = Buffer.concat([sha256(o.rpId!), Buffer.from([flags]), cnt]);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.priv);
    return { id: b64u(this.credId), rawId: b64u(this.credId), type: 'public-key', response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature) }, clientExtensionResults: {} };
  }
}
const SITE = { rpID: 'trade.example.org', origin: 'https://trade.example.org' };
async function enrolled() {
  const a = new Auth(dir(), { locked: true, minLength: 12 }); a.reset(PW);
  const pk = new Passkeys(a), key = new SoftKey();
  const r = await pk.registerOptions(SITE);
  const v = await pk.registerVerify(r.challengeId, key.register(r.options, SITE.origin), 'Test key');
  return { a, pk, key, v };
}

describe('passkeys (WebAuthn, software authenticator)', () => {
  it('registers and signs in; the counter and last-used time are kept', async () => {
    const { a, pk, key, v } = await enrolled();
    expect(v).toMatchObject({ ok: true });
    expect(a.passkeys).toHaveLength(1);
    expect(a.passkeys[0]).toMatchObject({ name: 'Test key', lastUsed: null });
    const o = await pk.loginOptions(SITE);
    expect(o.options.allowCredentials ?? []).toEqual([]); // discoverable: nothing about the key is revealed
    const r = await pk.loginVerify(o.challengeId, key.assert(o.options, SITE.origin), 1000);
    expect(r).toMatchObject({ ok: true, credentialId: a.passkeys[0].id });
    expect(a.passkeys[0]).toMatchObject({ counter: 1, lastUsed: 1000 });
  });
  it('rejects another site, a replayed challenge, no user verification and unknown keys', async () => {
    const { pk, key } = await enrolled();
    let o = await pk.loginOptions(SITE);
    expect((await pk.loginVerify(o.challengeId, key.assert(o.options, 'https://evil.example'))).ok).toBe(false);
    o = await pk.loginOptions(SITE);
    const good = key.assert(o.options, SITE.origin);
    expect((await pk.loginVerify(o.challengeId, good)).ok).toBe(true);
    expect((await pk.loginVerify(o.challengeId, good)).reason).toMatch(/expired/); // challenge is single-use
    o = await pk.loginOptions(SITE);
    expect((await pk.loginVerify(o.challengeId, key.assert(o.options, SITE.origin, 0x01))).ok).toBe(false); // presence only, no fingerprint/PIN
    o = await pk.loginOptions(SITE);
    expect((await pk.loginVerify(o.challengeId, new SoftKey().assert(o.options, SITE.origin))).reason).toMatch(/not registered/);
  });
  it('rejects a challenge after 5 minutes and a registration without user verification', async () => {
    const { pk, key } = await enrolled();
    const o = await pk.loginOptions(SITE, 0);
    expect((await pk.loginVerify(o.challengeId, key.assert(o.options, SITE.origin), 6 * 60_000)).reason).toMatch(/expired/);
    const a2 = new Auth(dir()); a2.reset('password12345');
    const p2 = new Passkeys(a2), r = await p2.registerOptions(SITE);
    expect((await p2.registerVerify(r.challengeId, new SoftKey().register(r.options, SITE.origin, 0x41), 'x')).ok).toBe(false);
    expect(a2.passkeys).toHaveLength(0);
  });
  it('a passkey made for one address cannot be registered from another origin', async () => {
    const a = new Auth(dir()); a.reset('password12345');
    const pk = new Passkeys(a), r = await pk.registerOptions(SITE);
    expect((await pk.registerVerify(r.challengeId, new SoftKey().register(r.options, 'https://evil.example'), 'x')).ok).toBe(false);
  });
});

describe('two-factor and recovery codes', () => {
  it('full flow: enable, require a code, refuse replays, recovery codes work once', () => {
    const a = new Auth(dir(), { locked: true, minLength: 12 }); a.reset(PW);
    const t0 = 1_800_000_000_000;
    const { secret } = a.totpBegin(t0);
    expect(a.totpEnable('000000', t0).ok).toBe(false);
    const en = a.totpEnable(totp(unbase32(secret), t0, sha1), t0);
    expect(en.ok).toBe(true);
    expect(en.recovery).toHaveLength(10);
    expect(new Set(en.recovery).size).toBe(10);
    expect(a.recoveryLeft).toBe(10);
    expect(readFileSync(path.join((a as unknown as { file: string }).file), 'utf8')).not.toContain(en.recovery![0]);

    const t1 = t0 + 60_000;
    expect(a.login(PW, 'ip1', { now: t1 })).toMatchObject({ ok: false, need: 'totp' });
    expect(a.login(PW, 'ip1', { code: '123456', now: t1 }).ok).toBe(false);
    const code = totp(unbase32(secret), t1, sha1);
    const ok = a.login(PW, 'ip1', { code, now: t1 });
    expect(ok).toMatchObject({ ok: true, method: 'password+totp' });
    expect(a.login(PW, 'ip2', { code, now: t1 }).reason).toMatch(/already-used/);
    expect(a.login(PW, 'ip3', { code: en.recovery![3].toUpperCase().replace(/-/g, ' '), now: t1 })).toMatchObject({ ok: true, method: 'recovery' });
    expect(a.recoveryLeft).toBe(9);
    expect(a.login(PW, 'ip4', { code: en.recovery![3], now: t1 }).ok).toBe(false);
    expect(a.login('wrong password!', 'ip5', { code, now: t1 }).reason).toBe('Incorrect password');
  });
  it('turning two-factor off needs the password and a code; the password cannot be removed while it is on', () => {
    const a = new Auth(dir()); a.setPassword('', 'password123');
    const t0 = 1_800_000_000_000; const { secret } = a.totpBegin(t0);
    a.totpEnable(totp(unbase32(secret), t0, sha1), t0);
    expect(a.setPassword('password123', '').reason).toMatch(/Remove two-factor/);
    expect(a.totpDisable('password123', '000000', t0 + 60_000).ok).toBe(false);
    expect(a.totpDisable('nope', totp(unbase32(secret), t0 + 60_000, sha1), t0 + 60_000).ok).toBe(false);
    expect(a.totpDisable('password123', totp(unbase32(secret), t0 + 60_000, sha1), t0 + 60_000).ok).toBe(true);
    expect(a.totpEnabled).toBe(false);
  });
  it('setup expires after 10 minutes', () => {
    const a = new Auth(dir()); a.reset('password123');
    const { secret } = a.totpBegin(0);
    expect(a.totpEnable(totp(unbase32(secret), 11 * 60_000, sha1), 11 * 60_000).reason).toMatch(/expired/);
  });
});

describe('sessions', () => {
  it('lists, revokes, signs out and expires sessions; tokens are never listed', () => {
    const a = new Auth(dir()); a.reset('password123');
    const t1 = a.login('password123', '10.0.0.1', { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', now: 1000 }).token!;
    const t2 = a.login('password123', '10.0.0.2', { ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537.36', now: 2000 }).token!;
    const list = a.listSessions();
    expect(list.map((s) => s.device)).toEqual(['Chrome on Windows', 'Safari on iOS']);
    expect(JSON.stringify(list)).not.toContain(t1);
    expect(a.revoke(list[1].id)).toBe(sessionKey(t1));
    expect(a.valid(t1)).toBe(false);
    expect(a.valid(t2, undefined, 3000)).toBe(true);
    a.logout(t2);
    expect(a.valid(t2)).toBe(false);
    const t3 = a.login('password123', 'x', { now: 0 }).token!;
    expect(a.valid(t3, undefined, 12 * 3_600_000 + 1)).toBe(false);
  });
  it('changing the password signs everyone else out', () => {
    const a = new Auth(dir()); a.reset('password123');
    const t = a.login('password123', 'x').token!;
    const r = a.setPassword('password123', 'password456');
    expect(r.ok).toBe(true);
    expect(a.valid(t)).toBe(false);
    expect(a.valid(r.token)).toBe(true);
  });
});

describe('persisted sessions', () => {
  it('survive a restart, are stored only as hashes, and die with a server-side password reset', async () => {
    const d = dir(); const a = new Auth(d); a.reset('password123');
    const t = a.login('password123', 'x').token!;
    await new Promise((r) => setTimeout(r, 120));
    const file = readFileSync(path.join(d, 'sessions.json'), 'utf8');
    expect(file).not.toContain(t);
    expect(file).toContain(sessionKey(t));
    const b = new Auth(d);
    expect(b.valid(t)).toBe(true);
    // `npm run set-password` runs in another process, followed by the service restart the docs require.
    new Auth(d).reset('another-password-1');
    expect(new Auth(d).valid(t)).toBe(false);
  });
});

describe('audit log', () => {
  it('appends a verifiable chain and detects tampering on disk', () => {
    const d = dir(); const log = new AuditLog(d);
    log.add('signin.ok', '1.2.3.4', { method: 'passkey' }, 1);
    log.add('order.place', '1.2.3.4', { symbol: 'NQ', qty: 1, ok: true }, 2);
    log.add('signout', '1.2.3.4', undefined, 3);
    expect(log.verify()).toEqual({ ok: true, count: 3, problem: null });
    expect(log.recent(2).map((e) => e.type)).toEqual(['signout', 'order.place']);
    // Reopening continues the chain.
    const again = new AuditLog(d); again.add('signin.ok', '5.6.7.8', undefined, 4);
    expect(again.verify()).toMatchObject({ ok: true, count: 4 });
    // Someone edits a past line to hide where an order came from.
    const f = path.join(d, 'audit.jsonl');
    const lines = readFileSync(f, 'utf8').trim().split('\n');
    lines[1] = JSON.stringify({ ...JSON.parse(lines[1]), ip: '9.9.9.9' });
    writeFileSync(f, lines.join('\n') + '\n');
    const v = new AuditLog(d).verify();
    expect(v.ok).toBe(false);
    expect(v.problem).toMatch(/line 2/);
  });
});

describe('smoke-test sign-in (deploy pipeline)', () => {
  const KEY = 'k'.repeat(40);
  it('is off without a long key, and read-only when on', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tp-smoke-'));
    const off = new Auth(dir, { smokeKey: 'short' });
    off.setPassword(undefined, 'correct horse battery staple');
    expect(off.smokeLogin('short').ok).toBe(false);
    const on = new Auth(dir, { smokeKey: KEY });
    expect(on.smokeLogin('x'.repeat(40)).ok).toBe(false);
    const r = on.smokeLogin(KEY);
    expect(r.ok).toBe(true);
    expect(on.valid(r.token)).toBe(true);
    expect(on.readOnly(r.token)).toBe(true);
    const p = on.login('correct horse battery staple');
    expect(on.readOnly(p.token)).toBe(false);
  });
});
