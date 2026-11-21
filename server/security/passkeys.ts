/**
 * Passkeys (WebAuthn): sign in with Face ID, Touch ID, Windows Hello, a phone or a security key.
 * The private key never leaves the device; the gateway stores only the public key and a signature counter.
 * User verification (fingerprint, face or device PIN) is required, so a passkey counts as two factors and
 * signs in without the password or a 6-digit code.
 *
 * The relying-party ID is the host the page was loaded from (e.g. mytrades.duckdns.org, or localhost), and the
 * expected origin must be one the gateway already trusts, so a passkey made for one address can't be replayed
 * against another. Challenges are single-use and expire after 5 minutes.
 */
import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Auth } from '../auth';

const CHALLENGE_TTL = 5 * 60_000;

export interface Site { rpID: string; origin: string }

export class Passkeys {
  private challenges = new Map<string, { challenge: string; exp: number; kind: 'register' | 'login'; rpID: string; origin: string }>();
  constructor(private auth: Auth) {}

  private keep(kind: 'register' | 'login', challenge: string, site: Site, now: number) {
    for (const [k, v] of this.challenges) if (v.exp < now) this.challenges.delete(k);
    if (this.challenges.size > 200) this.challenges.clear();
    const id = randomBytes(16).toString('hex');
    this.challenges.set(id, { challenge, exp: now + CHALLENGE_TTL, kind, ...site });
    return id;
  }
  private take(id: unknown, kind: 'register' | 'login', now: number) {
    if (typeof id !== 'string') return null;
    const c = this.challenges.get(id);
    this.challenges.delete(id); // single use, even on failure
    return c && c.kind === kind && c.exp >= now ? c : null;
  }

  async registerOptions(site: Site, now = Date.now()) {
    const options = await generateRegistrationOptions({
      rpName: 'Trade Pro', rpID: site.rpID, userName: 'owner', userDisplayName: 'Trade Pro owner',
      userID: Buffer.from(this.auth.userHandle, 'base64url'),
      attestationType: 'none',
      excludeCredentials: this.auth.passkeys.map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: [-7, -257],
    });
    return { options, challengeId: this.keep('register', options.challenge, site, now) };
  }

  async registerVerify(challengeId: unknown, response: unknown, name: unknown, now = Date.now()): Promise<{ ok: boolean; reason?: string; id?: string }> {
    const c = this.take(challengeId, 'register', now);
    if (!c) return { ok: false, reason: 'Setup expired — try again' };
    try {
      const v = await verifyRegistrationResponse({ response: response as RegistrationResponseJSON, expectedChallenge: c.challenge, expectedOrigin: c.origin, expectedRPID: c.rpID, requireUserVerification: true });
      if (!v.verified) return { ok: false, reason: 'The passkey could not be verified' };
      const cred = v.registrationInfo.credential;
      const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : 'Passkey';
      this.auth.addPasskey({ id: cred.id, publicKey: Buffer.from(cred.publicKey).toString('base64url'), counter: cred.counter, transports: cred.transports, name: label, createdAt: now, lastUsed: null, backedUp: v.registrationInfo.credentialBackedUp });
      return { ok: true, id: cred.id };
    } catch (e) { return { ok: false, reason: `Passkey rejected: ${(e as Error).message}` }; }
  }

  async loginOptions(site: Site, now = Date.now()) {
    // Discoverable credentials: the browser offers the passkeys it has for this site; nothing about them is revealed here.
    const options = await generateAuthenticationOptions({ rpID: site.rpID, userVerification: 'required' });
    return { options, challengeId: this.keep('login', options.challenge, site, now) };
  }

  async loginVerify(challengeId: unknown, response: unknown, now = Date.now()): Promise<{ ok: boolean; reason?: string; credentialId?: string }> {
    const c = this.take(challengeId, 'login', now);
    if (!c) return { ok: false, reason: 'Sign-in expired — try again' };
    const r = response as AuthenticationResponseJSON;
    const pk = this.auth.passkeys.find((p) => p.id === r?.id);
    if (!pk) return { ok: false, reason: 'This passkey is not registered with this Trade Pro' };
    try {
      const v = await verifyAuthenticationResponse({
        response: r, expectedChallenge: c.challenge, expectedOrigin: c.origin, expectedRPID: c.rpID, requireUserVerification: true,
        credential: { id: pk.id, publicKey: new Uint8Array(Buffer.from(pk.publicKey, 'base64url')), counter: pk.counter, transports: pk.transports },
      });
      if (!v.verified) return { ok: false, reason: 'The passkey could not be verified' };
      this.auth.touchPasskey(pk.id, v.authenticationInfo.newCounter, now);
      return { ok: true, credentialId: pk.id };
    } catch (e) { return { ok: false, reason: `Passkey rejected: ${(e as Error).message}` }; }
  }
}
