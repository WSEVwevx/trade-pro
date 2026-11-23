/** Web Push, with a fake push sender (no network). */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PUSH_PER_HOUR, PushService, allowedEndpoint, idOf, sanitizeSub } from '../server/push';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(path.join(tmpdir(), 'tp-push-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const SUB = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: 'BPx_abc-123', auth: 'q1w2e3' } };
type Sent = { endpoint: string; body: string; opts: { vapidDetails: { privateKey: string; publicKey: string } } };
const fakeSender = (log: Sent[], fail?: (endpoint: string) => number | null) =>
  (async (s: { endpoint: string }, body: string, opts: unknown) => {
    const code = fail?.(s.endpoint) ?? null;
    if (code) throw Object.assign(new Error('push failed'), { statusCode: code });
    log.push({ endpoint: s.endpoint, body, opts: opts as Sent['opts'] });
    return { statusCode: 201, body: '', headers: {} };
  }) as never;

describe('push endpoints', () => {
  it('accepts only well-known push services over https (no SSRF to other hosts)', () => {
    expect(allowedEndpoint('https://fcm.googleapis.com/fcm/send/x')).toBe(true);
    expect(allowedEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true);
    expect(allowedEndpoint('https://web.push.apple.com/x')).toBe(true);
    expect(allowedEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x')).toBe(true);
    for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://evil.com/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.com/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'not a url'])
      expect(allowedEndpoint(bad)).toBe(false);
  });
  it('validates subscription keys and trims the device name', () => {
    expect(sanitizeSub({ endpoint: 'https://evil.com/x', keys: SUB.keys }, 'd', 1)).toBe('Unsupported push service');
    expect(sanitizeSub({ endpoint: SUB.endpoint, keys: { p256dh: '<script>', auth: 'x' } }, 'd', 1)).toBe('Invalid subscription keys');
    const ok = sanitizeSub(SUB, 'x'.repeat(200), 5);
    expect(typeof ok === 'object' && ok.device.length).toBe(80);
  });
});

describe('PushService', () => {
  it('generates VAPID keys once, keeps the private key on disk only, and reuses them', () => {
    const dir = tmp();
    const a = new PushService(dir, 'https://x.example', fakeSender([]));
    const file = JSON.parse(readFileSync(path.join(dir, 'push.json'), 'utf8'));
    expect(file.publicKey).toBe(a.publicKey);
    expect(typeof file.privateKey).toBe('string');
    expect(JSON.stringify(a.list())).not.toContain(file.privateKey);
    expect(new PushService(dir, 'https://x.example', fakeSender([])).publicKey).toBe(a.publicKey);
  });
  it('sends to every device, removes gone subscriptions (410) and caps pushes per hour', async () => {
    const dir = tmp(), log: Sent[] = [];
    const gone = 'https://updates.push.services.mozilla.com/wpush/v2/gone';
    const p = new PushService(dir, 'https://x.example', fakeSender(log, (e) => (e === gone ? 410 : null)));
    await p.add(sanitizeSub(SUB, 'Phone', 1) as never);
    await p.add(sanitizeSub({ ...SUB, endpoint: gone }, 'Old laptop', 1) as never);
    expect(p.list().map((d) => d.device)).toEqual(['Old laptop', 'Phone']);
    const r = await p.send({ kind: 'test', title: 'T', body: 'B' }, 1000);
    expect(r).toEqual({ sent: 1, failed: 1, capped: false });
    expect(p.list().map((d) => d.device)).toEqual(['Phone']);
    expect(JSON.parse(log[0].body)).toMatchObject({ title: 'T', body: 'B', kind: 'test' });
    for (let i = 1; i < PUSH_PER_HOUR; i++) await p.send({ kind: 'reminder', title: 'a', body: 'b' }, 1000 + i);
    expect((await p.send({ kind: 'reminder', title: 'a', body: 'b' }, 2000)).capped).toBe(true);
    expect((await p.send({ kind: 'reminder', title: 'a', body: 'b' }, 1000 + 3_600_001)).sent).toBe(1);
    expect(await p.remove(idOf(SUB.endpoint))).toBe(true);
    expect(p.list()).toEqual([]);
  });
});
