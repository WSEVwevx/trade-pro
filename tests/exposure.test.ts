import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clientIp, exposureFrom, PUBLIC_MIN_PASSWORD } from '../shared/exposure';
import { Auth } from '../server/auth';

describe('exposure settings', () => {
  it('defaults to local-only', () => {
    const e = exposureFrom({});
    expect(e).toMatchObject({ host: '127.0.0.1', isPublic: false, hosts: [], origins: [], trustProxy: false });
    expect(e.error).toBeUndefined();
  });
  it('public URL behind a local proxy trusts that host and origin', () => {
    const e = exposureFrom({ TRADEPRO_PUBLIC_URL: 'https://Trade-X.duckdns.org/' });
    expect(e).toMatchObject({ host: '127.0.0.1', isPublic: true, hosts: ['trade-x.duckdns.org'], origins: ['https://trade-x.duckdns.org'], trustProxy: true });
    expect(e.error).toBeUndefined();
  });
  it('accepts several addresses and a non-default port', () => {
    const e = exposureFrom({ TRADEPRO_PUBLIC_URL: 'https://a.example.org, https://b.example.org:8443' });
    expect(e.hosts).toEqual(['a.example.org', 'b.example.org:8443']);
    expect(e.origins).toEqual(['https://a.example.org', 'https://b.example.org:8443']);
  });
  it('refuses plain http, paths and garbage', () => {
    expect(exposureFrom({ TRADEPRO_PUBLIC_URL: 'http://a.example.org' }).error).toMatch(/https/);
    expect(exposureFrom({ TRADEPRO_PUBLIC_URL: 'https://a.example.org/app' }).error).toMatch(/just the address/);
    expect(exposureFrom({ TRADEPRO_PUBLIC_URL: 'not a url' }).error).toMatch(/not a web address/);
  });
  it('refuses binding to all interfaces without HTTPS', () => {
    const e = exposureFrom({ TRADEPRO_HOST: '0.0.0.0' });
    expect(e.isPublic).toBe(true);
    expect(e.error).toMatch(/without HTTPS/);
  });
  it('does not trust X-Forwarded-For when bound to all interfaces', () => {
    const e = exposureFrom({ TRADEPRO_HOST: '0.0.0.0', TRADEPRO_PUBLIC_URL: 'https://a.example.org' });
    expect(e.error).toBeUndefined();
    expect(e.trustProxy).toBe(false);
  });
  it('client address comes from the last forwarded entry only when the proxy is trusted', () => {
    expect(clientIp('127.0.0.1', '6.6.6.6, 203.0.113.9', true)).toBe('203.0.113.9');
    expect(clientIp('127.0.0.1', '6.6.6.6, 203.0.113.9', false)).toBe('127.0.0.1');
    expect(clientIp('10.0.0.1', undefined, true)).toBe('10.0.0.1');
  });
});

describe('auth in public mode', () => {
  const dir = () => mkdtempSync(path.join(tmpdir(), 'tp-auth-'));
  it('enforces the minimum length and refuses removal', () => {
    const a = new Auth(dir(), { locked: true, minLength: PUBLIC_MIN_PASSWORD });
    expect(a.setPassword('', 'short-pass').ok).toBe(false);
    const ok = a.setPassword('', 'a-long-enough-password');
    expect(ok.ok).toBe(true);
    expect(a.setPassword('a-long-enough-password', '').reason).toMatch(/cannot be removed/);
    expect(a.required).toBe(true);
  });
  it('local mode can still remove the password', () => {
    const d = dir(); const a = new Auth(d);
    a.setPassword('', 'password1');
    expect(a.setPassword('password1', '').ok).toBe(true);
    expect(new Auth(d).required).toBe(false);
  });
  it('stores only a hash and survives a restart', () => {
    const d = dir(); const a = new Auth(d, { locked: true, minLength: 12 });
    expect(a.reset('correct horse battery').ok).toBe(true);
    const raw = readFileSync(path.join(d, 'auth.json'), 'utf8');
    expect(raw).not.toContain('correct horse');
    const b = new Auth(d, { locked: true, minLength: 12 });
    expect(b.login('wrong', 'x').ok).toBe(false);
    const ok = b.login('correct horse battery', 'x');
    expect(ok.ok).toBe(true);
    expect(b.valid(ok.token)).toBe(true);
    expect(b.valid('forged')).toBe(false);
  });
  it('rate-limits per address so one guesser cannot lock everyone out', () => {
    const a = new Auth(dir(), { locked: true, minLength: 12 });
    a.reset('correct horse battery');
    for (let i = 0; i < 5; i++) expect(a.login('nope', 'attacker').reason).toBe('Incorrect password');
    expect(a.login('correct horse battery', 'attacker').reason).toMatch(/Too many/);
    expect(a.login('correct horse battery', 'owner').ok).toBe(true);
  });
  it('has a global ceiling against distributed guessing', () => {
    const a = new Auth(dir(), { locked: true, minLength: 12 });
    a.reset('correct horse battery');
    for (let i = 0; i < 30; i++) a.login('nope', `bot${i}`);
    expect(a.login('nope', 'bot-new').reason).toMatch(/Too many/);
  });
});
