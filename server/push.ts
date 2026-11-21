/**
 * Web Push: notifications that reach a phone or desktop while Trade Pro is closed.
 *
 * Keys: the gateway generates its own VAPID key pair on first use and keeps it in data/push.json (file mode 600).
 * The private key never leaves the server; browsers only get the public key. Subscriptions (one per device) are
 * in data/push-subs.json. A subscription that the push service reports as gone (404/410) is removed.
 *
 * Only well-known push services are accepted as endpoints, so a signed-in user cannot make the server send
 * requests to arbitrary addresses (SSRF). Payloads are encrypted end to end by the Web Push protocol (RFC 8291):
 * the push service can see that a message was sent, not what it says.
 */
import { mkdirSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';

export interface PushSub { endpoint: string; keys: { p256dh: string; auth: string }; device: string; createdAt: number; lastOk: number | null; lastError: string | null }
export interface PushPayload { title: string; body: string; tag?: string; kind: 'alert' | 'guardrail' | 'test'; url?: string }

/** Push services used by Chrome/Edge/Android (FCM), Firefox (Mozilla autopush), Safari/iOS (Apple) and Windows (WNS). */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
export function allowedEndpoint(u: string): boolean {
  try { const x = new URL(u); return x.protocol === 'https:' && !x.port && PUSH_HOSTS.some((r) => r.test(x.hostname)); } catch { return false; }
}

const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
export function sanitizeSub(x: unknown, device: string, now: number): PushSub | string {
  if (!x || typeof x !== 'object') return 'Invalid subscription';
  const s = x as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof s.endpoint !== 'string' || s.endpoint.length > 1000 || !allowedEndpoint(s.endpoint)) return 'Unsupported push service';
  const p256dh = s.keys?.p256dh, auth = s.keys?.auth;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || !B64URL.test(p256dh) || !B64URL.test(auth) || p256dh.length > 200 || auth.length > 100) return 'Invalid subscription keys';
  return { endpoint: s.endpoint, keys: { p256dh, auth }, device: device.slice(0, 80), createdAt: now, lastOk: null, lastError: null };
}

/** At most this many push messages per rolling hour, whatever fires (a repeating alert cannot flood a phone). */
export const PUSH_PER_HOUR = 60;
const MAX_SUBS = 20;

export class PushService {
  readonly publicKey: string;
  private privateKey: string;
  private subs: PushSub[] = [];
  private sent: number[] = [];
  private keyFile: string; private subFile: string;

  constructor(dataDir: string, private subject: string, private sender: typeof webpush.sendNotification = webpush.sendNotification.bind(webpush)) {
    this.keyFile = path.join(dataDir, 'push.json');
    this.subFile = path.join(dataDir, 'push-subs.json');
    let k: { publicKey: string; privateKey: string } | null = null;
    try { k = JSON.parse(readFileSync(this.keyFile, 'utf8')); } catch { /* first run */ }
    if (!k?.publicKey || !k.privateKey) {
      k = webpush.generateVAPIDKeys();
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(this.keyFile, JSON.stringify({ ...k, createdAt: new Date().toISOString() }), { mode: 0o600 });
    }
    this.publicKey = k.publicKey; this.privateKey = k.privateKey;
    try { const s = JSON.parse(readFileSync(this.subFile, 'utf8')); if (Array.isArray(s)) this.subs = s.filter((x) => typeof x?.endpoint === 'string' && allowedEndpoint(x.endpoint)); } catch { /* none yet */ }
  }

  list() { return this.subs.map((s) => ({ id: idOf(s.endpoint), device: s.device, createdAt: s.createdAt, lastOk: s.lastOk, lastError: s.lastError, service: new URL(s.endpoint).hostname })); }
  has(endpoint: string) { return this.subs.some((s) => s.endpoint === endpoint); }

  async add(sub: PushSub): Promise<void> {
    this.subs = [sub, ...this.subs.filter((s) => s.endpoint !== sub.endpoint)].slice(0, MAX_SUBS);
    await this.save();
  }
  async remove(id: string): Promise<boolean> {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => idOf(s.endpoint) !== id && s.endpoint !== id);
    if (this.subs.length !== before) { await this.save(); return true; }
    return false;
  }

  /** Sends to every device. Returns how many accepted it. Never throws. */
  async send(p: PushPayload, now = Date.now()): Promise<{ sent: number; failed: number; capped: boolean }> {
    if (!this.subs.length) return { sent: 0, failed: 0, capped: false };
    this.sent = this.sent.filter((t) => now - t < 3_600_000);
    if (this.sent.length >= PUSH_PER_HOUR) return { sent: 0, failed: 0, capped: true };
    this.sent.push(now);
    const body = JSON.stringify({ title: p.title.slice(0, 120), body: p.body.slice(0, 400), tag: p.tag, kind: p.kind, url: p.url ?? '/', t: now });
    let ok = 0, failed = 0, dirty = false;
    await Promise.all(this.subs.map(async (s) => {
      try {
        await this.sender(s, body, { vapidDetails: { subject: this.subject, publicKey: this.publicKey, privateKey: this.privateKey }, TTL: p.kind === 'alert' ? 600 : 3600, urgency: p.kind === 'test' ? 'normal' : 'high', topic: p.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined, timeout: 10_000 });
        s.lastOk = now; s.lastError = null; ok++;
      } catch (e) {
        failed++;
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) { s.lastError = 'gone'; dirty = true; }
        else s.lastError = code ? `HTTP ${code}` : (e as Error).message.slice(0, 80);
      }
    }));
    if (dirty) this.subs = this.subs.filter((s) => s.lastError !== 'gone');
    await this.save().catch(() => undefined);
    return { sent: ok, failed, capped: false };
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.subFile + '.tmp', JSON.stringify(this.subs), { mode: 0o600 });
    await fs.rename(this.subFile + '.tmp', this.subFile);
  }
}

/** A short, stable id for a subscription (the endpoint itself is a capability and is never sent to the browser). */
export function idOf(endpoint: string): string {
  let h = 2166136261;
  for (let i = 0; i < endpoint.length; i++) { h ^= endpoint.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
