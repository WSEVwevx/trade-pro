/**
 * Tradovate API client (official REST + WebSocket API, now documented at docs.ninjatrader.com/api).
 *
 * Credentials: the user's username and password are used once to request an access token and are
 * never stored. Tokens live only in memory and are renewed ~15 minutes before they expire (80 min life).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

export type TvEnv = 'demo' | 'live';
export interface TvUrls { rest: string; ws: string; md: string }
const DEFAULT_URLS: Record<TvEnv, TvUrls> = {
  demo: { rest: 'https://demo.tradovateapi.com/v1', ws: 'wss://demo.tradovateapi.com/v1/websocket', md: 'wss://md-demo.tradovateapi.com/v1/websocket' },
  live: { rest: 'https://live.tradovateapi.com/v1', ws: 'wss://live.tradovateapi.com/v1/websocket', md: 'wss://md.tradovateapi.com/v1/websocket' },
};
/** TRADEPRO_TRADOVATE_BASE points both environments at another host (used by the test suite's mock server). */
export function tvUrls(env: TvEnv): TvUrls {
  const base = process.env.TRADEPRO_TRADOVATE_BASE;
  if (!base) return DEFAULT_URLS[env];
  const wsBase = base.replace(/^http/, 'ws');
  return { rest: `${base}/v1`, ws: `${wsBase}/v1/websocket`, md: `${wsBase}/md/v1/websocket` };
}

export interface TvCredentials { username: string; password: string; cid?: string; sec?: string }
export interface TvTokens { accessToken: string; mdAccessToken: string | null; expiresAt: number; userId: number; name: string }

export class TvError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'penalty' | 'captcha' | 'http' | 'network' = 'http') { super(message); }
}

const APP_ID = 'TradePro';
const APP_VERSION = '0.1.0';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stable, non-secret device identifier, as Tradovate asks clients to supply. */
export function deviceId(dataDir: string): string {
  const file = path.join(dataDir, 'device-id.txt');
  try { if (existsSync(file)) { const id = readFileSync(file, 'utf8').trim(); if (id) return id; } } catch { /* regenerate */ }
  const id = randomUUID();
  try { mkdirSync(dataDir, { recursive: true }); writeFileSync(file, id); } catch { /* use for this run only */ }
  return id;
}

export class TradovateClient {
  tokens: TvTokens | null = null;
  readonly urls: TvUrls;
  private renewTimer: NodeJS.Timeout | null = null;
  onTokens: (t: TvTokens) => void = () => undefined;
  onExpired: (reason: string) => void = () => undefined;

  constructor(readonly env: TvEnv, private device: string) { this.urls = tvUrls(env); }

  private async raw(method: 'GET' | 'POST', p: string, body?: unknown, auth = true): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.urls.rest + p, {
        method, signal: AbortSignal.timeout(20_000),
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(auth && this.tokens ? { Authorization: `Bearer ${this.tokens.accessToken}` } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) { throw new TvError(`Could not reach Tradovate (${(e as Error).message})`, 'network'); }
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    if (res.status === 401) { if (auth) this.onExpired('Tradovate session expired or was signed in elsewhere'); throw new TvError('Tradovate rejected the session (401). Sign in again.', 'auth'); }
    if (!res.ok) throw new TvError(`Tradovate ${p} failed: HTTP ${res.status}${text ? ` — ${text.slice(0, 200)}` : ''}`);
    return json;
  }
  get<T = unknown>(p: string) { return this.raw('GET', p) as Promise<T>; }
  post<T = unknown>(p: string, body: unknown) { return this.raw('POST', p, body) as Promise<T>; }

  /** Request an access token. Handles Tradovate's time-penalty tickets; a CAPTCHA penalty cannot be completed by third-party apps. */
  async login(c: TvCredentials, maxWaitMs = 60_000): Promise<TvTokens> {
    const body: Record<string, unknown> = { name: c.username, password: c.password, appId: APP_ID, appVersion: APP_VERSION, deviceId: this.device };
    if (c.cid?.trim()) body.cid = /^\d+$/.test(c.cid.trim()) ? Number(c.cid.trim()) : c.cid.trim();
    if (c.sec?.trim()) body.sec = c.sec.trim();
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = (await this.raw('POST', '/auth/accesstokenrequest', body, false)) as Record<string, unknown> | null;
      if (!r) throw new TvError('Empty response from Tradovate');
      if (r['p-ticket']) {
        if (r['p-captcha']) throw new TvError('Tradovate requires a CAPTCHA after too many sign-in attempts. Third-party apps cannot complete it: sign in once on tradovate.com, then try again here in about an hour.', 'captcha');
        const wait = Number(r['p-time'] ?? 0) * 1000;
        if (!(wait > 0) || wait > maxWaitMs) throw new TvError(`Tradovate asked to wait ${Math.round(wait / 1000)} seconds before another attempt.`, 'penalty');
        await sleep(wait);
        body['p-ticket'] = r['p-ticket'];
        continue;
      }
      if (typeof r.errorText === 'string' && r.errorText) throw new TvError(explain(r.errorText, !!c.cid), 'auth');
      if (typeof r.accessToken !== 'string') throw new TvError('Tradovate did not return an access token');
      const t: TvTokens = {
        accessToken: r.accessToken, mdAccessToken: typeof r.mdAccessToken === 'string' ? r.mdAccessToken : null,
        expiresAt: Date.parse(String(r.expirationTime)) || Date.now() + 75 * 60_000, userId: Number(r.userId), name: String(r.name ?? c.username),
      };
      this.setTokens(t);
      return t;
    }
    throw new TvError('Tradovate kept issuing time penalties. Try again later.', 'penalty');
  }

  private setTokens(t: TvTokens) {
    this.tokens = t;
    this.onTokens(t);
    if (this.renewTimer) clearTimeout(this.renewTimer);
    const delay = Math.max(30_000, t.expiresAt - Date.now() - 15 * 60_000);
    this.renewTimer = setTimeout(() => void this.renew(), Math.min(delay, 2 ** 31 - 1));
  }

  async renew(): Promise<void> {
    if (!this.tokens) return;
    try {
      const r = await this.get<Record<string, unknown>>('/auth/renewaccesstoken');
      if (typeof r?.accessToken !== 'string') throw new TvError(String(r?.errorText ?? 'renewal refused'));
      this.setTokens({ ...this.tokens, accessToken: r.accessToken, mdAccessToken: typeof r.mdAccessToken === 'string' ? r.mdAccessToken : this.tokens.mdAccessToken, expiresAt: Date.parse(String(r.expirationTime)) || Date.now() + 75 * 60_000 });
    } catch (e) { this.onExpired(`Could not renew the Tradovate session: ${(e as Error).message}`); }
  }

  close() { if (this.renewTimer) clearTimeout(this.renewTimer); this.renewTimer = null; this.tokens = null; }
}

function explain(errorText: string, hadKey: boolean): string {
  const t = errorText.trim();
  if (/not registered/i.test(t)) return `Tradovate: "${t}". Tradovate only accepts sign-ins from apps it has registered — for you, that means signing in with your own API key (the cid and secret fields below). ${hadKey ? 'The key you entered was not accepted: check both values, and that the key belongs to this login and environment (Demo vs Live).' : 'Without an API key Tradovate refuses every third-party app. You get one from Tradovate (Application Settings → API Access), which requires their paid API add-on.'}`;
  if (/incorrect username or password/i.test(t)) return `Tradovate: "${t}". If your username and password are right, this account most likely has no API access${hadKey ? ' or the API key (cid/sec) does not belong to it' : ' — Tradovate usually requires an API key (cid + secret) issued to the account'}. Prop-firm accounts are often blocked from the API by the firm.`;
  return `Tradovate: ${t}`;
}

/**
 * Tradovate WebSocket protocol: server frames are 'o' (open), 'h' (heartbeat), 'a[...]' (JSON array of
 * responses {i,s,d} and events {e,d}) and 'c[code,reason]' (close). Requests are
 * "endpoint\nid\nquery\nbody". The client must send "[]" at least every 2.5 seconds.
 */
export class TvSocket {
  private ws: WebSocket | null = null;
  private seq = 1;
  private pending = new Map<number, { resolve: (d: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private hb: NodeJS.Timeout | null = null;
  private lastSent = 0;
  closedByUs = false;
  onEvent: (e: string, d: unknown) => void = () => undefined;
  onClose: (reason: string) => void = () => undefined;

  constructor(private url: string, private token: () => string | null) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.closedByUs = false;
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let authorized = false;
      const fail = (msg: string) => { if (!authorized) reject(new TvError(msg, 'network')); };
      const timer = setTimeout(() => { fail('Timed out connecting to the Tradovate WebSocket'); ws.terminate(); }, 15_000);
      ws.on('message', (raw) => {
        const data = String(raw);
        const kind = data[0];
        if (kind === 'o') {
          const tok = this.token();
          if (!tok) return fail('No access token');
          this.request('authorize', '', tok).then(() => {
            authorized = true; clearTimeout(timer);
            this.hb = setInterval(() => { if (Date.now() - this.lastSent >= 2000) this.raw('[]'); }, 500);
            resolve();
          }, (e) => { clearTimeout(timer); fail(`Tradovate refused the WebSocket authorization: ${(e as Error).message}`); ws.close(); });
          return;
        }
        if (kind === 'h') return;
        if (kind === 'c') { ws.close(); return; }
        if (kind !== 'a') return;
        let items: unknown[];
        try { items = JSON.parse(data.slice(1)) as unknown[]; } catch { return; }
        for (const it of items as Record<string, unknown>[]) {
          if (typeof it?.i === 'number' && this.pending.has(it.i)) {
            const p = this.pending.get(it.i)!; this.pending.delete(it.i); clearTimeout(p.timer);
            const s = Number(it.s);
            if (s >= 200 && s < 300) p.resolve(it.d); else p.reject(new TvError(typeof it.d === 'string' ? it.d : `status ${s}`));
          } else if (typeof it?.e === 'string') this.onEvent(it.e, it.d);
        }
      });
      ws.on('error', (e) => fail(`Tradovate WebSocket error: ${e.message}`));
      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        if (this.hb) clearInterval(this.hb); this.hb = null;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new TvError('Tradovate connection closed', 'network')); }
        this.pending.clear();
        fail(`Tradovate WebSocket closed (${code})`);
        if (authorized && !this.closedByUs) this.onClose(String(reason) || `code ${code}`);
      });
    });
  }

  private raw(s: string) { if (this.ws?.readyState === WebSocket.OPEN) { this.ws.send(s); this.lastSent = Date.now(); } }

  request<T = unknown>(endpoint: string, query = '', body?: unknown, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return reject(new TvError('Tradovate WebSocket is not connected', 'network'));
      const id = this.seq++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new TvError(`Tradovate did not answer ${endpoint}`, 'network')); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (d: unknown) => void, reject, timer });
      this.raw(`${endpoint}\n${id}\n${query}\n${body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)}`);
    });
  }

  close() { this.closedByUs = true; this.ws?.close(); this.ws = null; }
}
