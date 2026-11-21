/**
 * Gateway client: WebSocket lifecycle (auto-reconnect with backoff), clock sync, latency,
 * live bar building and server-state mirrors. High-frequency data is kept outside React.
 */
import { useEffect, useReducer, useSyncExternalStore } from 'react';
import { INSTRUMENTS, SYMBOLS, type AccountSnapshot, type Bar, type ClientMsg, type Depth, type FeedCaps, type Macro, type OrderRequest, type ProviderInfo, type Quote, type ServerMsg, type SessionConfig, type Sym, type TfId, type Trade } from '../../shared/types';
import { PriceBars, addTrade, newBar } from '../../shared/orderflow';
import type { JournalView } from '../../shared/journal/view';
import { EMPTY_DAY } from '../../shared/journal/schema';
import { currentValue, enqueue, overlay, planSync, requestFor, resolve, type Conflict, type NoteOp, type NoteTarget, type NoteValue, type Resolution } from '../../shared/journal/offline';
import { idbDel, idbGet, idbSet } from './localdb';

/** Per-device opt-in: keep a copy of the journal in this browser so it can be read offline. */
export const OFFLINE_KEY = 'tradepro.offlineJournal';
export const offlineEnabled = () => { try { return localStorage.getItem(OFFLINE_KEY) === '1'; } catch { return false; } };
interface SavedJournal { view: JournalView; at: number }
import { DEFAULT_SESSIONS, bucketStart, isTimeTf, priceTf } from '../../shared/sessions';

export interface Series {
  key: string; symbol: Sym; tf: TfId; bars: Bar[];
  /** Bumps on every mutation. */
  version: number;
  /** Net number of bars inserted at the front (lets views keep their scroll position). */
  origin: number;
  loaded: boolean; more: boolean; loadingMore: boolean; refs: number; reqId: number;
  builder?: PriceBars;
}
export type ConnStatus = 'connecting' | 'open' | 'closed' | 'locked';
const NO_CAPS: FeedCaps = { orderFlow: false, depth: false, subMinute: false, delayMs: 0 };
export interface Notice { id: number; level: 'info' | 'warn' | 'error' | 'alert'; text: string; t: number }

const MAX_BARS = 9000;

class Feed {
  status: ConnStatus = 'connecting';
  latency: number | null = null;
  clockOffset = 0;
  lastMsgAt = 0;
  reconnects = 0;
  quotes: Partial<Record<Sym, Quote>> = {};
  depth: Partial<Record<Sym, Depth>> = {};
  tape: Record<Sym, Trade[]> = { NQ: [], ES: [], MNQ: [], MES: [] };
  last: Partial<Record<Sym, { p: number; t: number; dir: number }>> = {};
  providers: ProviderInfo[] = [];
  brokers: ProviderInfo[] = [];
  accounts: AccountSnapshot[] = [];
  /** Fill-level journal (GET /api/journal) with any notes written offline shown on top; null until loaded. */
  journal: JournalView | null = null;
  journalError = '';
  /** When the journal shown is the copy saved on this device (offline), the time it was saved; else null. */
  journalSavedAt: number | null = null;
  /** Notes written offline, waiting to be sent, and notes that changed elsewhere meanwhile (need a decision). */
  outbox: NoteOp[] = [];
  conflicts: Conflict[] = [];
  /** The journal as the gateway (or the saved copy) has it, without offline edits. */
  private baseJournal: JournalView | null = null;
  private syncing = false;
  sessions: SessionConfig = DEFAULT_SESSIONS;
  notices: Notice[] = [];
  macro: Macro = { fetchedAt: 0, yields: null, news: [], events: [], errors: [] };
  authRequired = false;
  version = 0;

  private ws: WebSocket | null = null;
  private series = new Map<string, Series>();
  private subs = new Set<Sym>();
  private listeners = new Set<() => void>();
  private quoteListeners = new Set<(q: Quote[]) => void>();
  private alertListeners = new Set<(m: Extract<ServerMsg, { type: 'alerts' }>) => void>();
  private welcomeListeners = new Set<() => void>();
  private pending = new Map<number, (r: { ok: boolean; reason?: string; warnings?: string[] }) => void>();
  private seq = 1;
  private backoff = 500;
  private started = false;

  /** Server-synchronised clock. */
  now = () => Date.now() + this.clockOffset;

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getVersion = () => this.version;
  onQuotes(fn: (q: Quote[]) => void) { this.quoteListeners.add(fn); return () => { this.quoteListeners.delete(fn); }; }
  /** Alert rules changed on the gateway (edited elsewhere, or a rule fired). */
  onAlerts(fn: (m: Extract<ServerMsg, { type: 'alerts' }>) => void) { this.alertListeners.add(fn); return () => { this.alertListeners.delete(fn); }; }
  /** Called after each (re)connection is accepted by the gateway. */
  onWelcome(fn: () => void) { this.welcomeListeners.add(fn); return () => { this.welcomeListeners.delete(fn); }; }
  private emit() { this.version++; for (const l of this.listeners) l(); }

  notify(level: Notice['level'], text: string) {
    this.notices = [...this.notices.slice(-49), { id: this.seq++, level, text, t: this.now() }];
    this.emit();
  }
  dismiss(id: number) { this.notices = this.notices.filter((n) => n.id !== id); this.emit(); }

  /** The feed currently driving the workstation, and what it can measure. */
  get provider() { return this.providers.find((p) => p.active); }
  get caps(): FeedCaps { return this.provider?.caps ?? NO_CAPS; }
  private get token() { try { return sessionStorage.getItem('kestrel.token'); } catch { return null; } }

  /** Password sign-in. When two-factor is on, the first call answers need: 'totp' and the caller asks for a code. */
  async login(password: string, code?: string): Promise<{ error: string | null; need?: 'totp' }> {
    try {
      const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password, code }) });
      const j = (await r.json()) as { ok: boolean; token?: string; reason?: string; need?: 'totp' };
      if (!j.ok || !j.token) return { error: code || !j.need ? j.reason ?? 'Sign-in failed' : null, need: j.need };
      this.signedIn(j.token);
      return { error: null };
    } catch { return { error: 'Gateway unreachable' }; }
  }
  /** Passkey sign-in (Face ID, Windows Hello, fingerprint, phone or security key). */
  async passkeyLogin(): Promise<string | null> {
    try {
      const { startAuthentication } = await import('@simplewebauthn/browser');
      const o = await this.api<{ ok: boolean; reason?: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON']; challengeId: string }>('/api/passkey/login/options', {});
      if (!o.ok) return o.reason ?? 'Passkeys unavailable';
      const response = await startAuthentication({ optionsJSON: o.options });
      const v = await this.api<{ ok: boolean; token?: string; reason?: string }>('/api/passkey/login/verify', { challengeId: o.challengeId, response });
      if (!v.ok || !v.token) return v.reason ?? 'Passkey sign-in failed';
      this.signedIn(v.token);
      return null;
    } catch (e) { const m = (e as Error).message ?? ''; return /NotAllowed|cancel|timed out/i.test(m) ? 'Passkey sign-in was cancelled' : `Passkey sign-in failed: ${m}`; }
  }
  // ── Offline journal ─────────────────────────────────────────────────────
  private async bootOffline() {
    this.outbox = (await idbGet<NoteOp[]>('outbox')) ?? [];
    this.conflicts = (await idbGet<Conflict[]>('conflicts')) ?? [];
    if (!this.baseJournal) await this.loadSavedJournal();
    this.emit();
  }
  private async loadSavedJournal(): Promise<boolean> {
    if (!offlineEnabled()) return false;
    const saved = await idbGet<SavedJournal>('journal');
    if (!saved?.view || this.baseJournal) return false;
    this.baseJournal = saved.view; this.journal = overlay(saved.view, this.outbox); this.journalSavedAt = saved.at; this.journalError = '';
    this.emit();
    return true;
  }
  /** Turns the per-device offline copy on or off (off deletes the copy; unsent notes are kept). */
  setOfflineJournal(on: boolean) {
    try { if (on) localStorage.setItem(OFFLINE_KEY, '1'); else localStorage.removeItem(OFFLINE_KEY); } catch { /* storage blocked */ }
    if (on && this.baseJournal && this.journalSavedAt === null) void idbSet('journal', { view: this.baseJournal, at: Date.now() } satisfies SavedJournal);
    if (!on) void idbDel('journal');
    this.emit();
  }
  get online() { return this.status === 'open' && (typeof navigator === 'undefined' || navigator.onLine !== false); }
  private async persistQueue() { await idbSet('outbox', this.outbox); await idbSet('conflicts', this.conflicts); }

  /**
   * Saves a free-text note (day plan, session notes, review, or a trade's notes). Online it goes straight to the
   * gateway; offline (or if the request cannot reach the gateway) it is kept on this device and sent later.
   */
  async writeNote(target: NoteTarget, value: NoteValue): Promise<boolean> {
    if (this.online) {
      const { path, body } = requestFor(target, value);
      try {
        const r = await this.api<{ ok: boolean; reason?: string }>(path, body);
        if (!r.ok) this.notify('error', r.reason ?? 'Could not save');
        return r.ok;
      } catch { /* the gateway went away mid-request: queue it below */ }
    }
    const base = (this.baseJournal && currentValue(this.baseJournal, target)) ?? (target.kind === 'day' && target.field === 'plan' ? EMPTY_DAY.plan : '');
    const first = this.outbox.length === 0;
    this.outbox = enqueue(this.outbox, { target, base, value, at: Date.now() });
    if (this.baseJournal) this.journal = overlay(this.baseJournal, this.outbox);
    await this.persistQueue();
    if (first && this.outbox.length) this.notify('info', 'Offline: the note is saved on this device and will be sent when Trade Pro reconnects.');
    this.emit();
    return true;
  }

  /** Sends queued notes against the gateway's current journal; anything changed elsewhere becomes a conflict. */
  private async syncOutbox() {
    if (this.syncing || !this.online || !this.baseJournal || !this.outbox.length) return;
    this.syncing = true;
    try {
      const plan = planSync(this.outbox, this.baseJournal);
      let sent = 0;
      const remaining = new Set(this.outbox);
      for (const op of plan.done) remaining.delete(op);
      for (const op of plan.send) {
        const { path, body } = requestFor(op.target, op.value);
        try { const r = await this.api<{ ok: boolean; reason?: string }>(path, body); if (r.ok) { remaining.delete(op); sent++; } else this.notify('error', `A note written offline was refused: ${r.reason ?? 'error'}`); }
        catch { break; /* offline again: keep the rest */ }
      }
      for (const c of plan.conflicts) { remaining.delete(c.op); this.conflicts = [...this.conflicts, c]; }
      this.outbox = this.outbox.filter((o) => remaining.has(o));
      await this.persistQueue();
      if (sent) this.notify('info', `Sent ${sent} note${sent === 1 ? '' : 's'} written offline.`);
      if (plan.conflicts.length) this.notify('warn', `${plan.conflicts.length} note${plan.conflicts.length === 1 ? ' was' : 's were'} also changed elsewhere while you were offline — choose which to keep in the Journal.`);
      this.emit();
    } finally { this.syncing = false; }
  }

  /** Applies your choice for one conflict. 'theirs' keeps the gateway's text; nothing is lost silently. */
  async resolveConflict(index: number, how: Resolution): Promise<string | null> {
    const c = this.conflicts[index];
    if (!c) return null;
    const value = resolve(c, how);
    if (value !== null) {
      if (!this.online) return 'Reconnect to Trade Pro first.';
      const { path, body } = requestFor(c.op.target, value);
      try { const r = await this.api<{ ok: boolean; reason?: string }>(path, body); if (!r.ok) return r.reason ?? 'Could not save'; }
      catch { return 'Gateway unreachable'; }
    }
    this.conflicts = this.conflicts.filter((_, i) => i !== index);
    await this.persistQueue();
    this.emit();
    return null;
  }

  private signedIn(token: string) { sessionStorage.setItem('kestrel.token', token); this.connect(); }
  async setPassword(current: string, next: string): Promise<string | null> {
    try {
      const r = await fetch('/api/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ current, next }) });
      const j = (await r.json()) as { ok: boolean; token?: string; reason?: string };
      if (!j.ok) return j.reason ?? 'Could not change password';
      if (j.token) sessionStorage.setItem('kestrel.token', j.token); else sessionStorage.removeItem('kestrel.token');
      this.authRequired = !!j.token;
      this.ws?.close();
      return null;
    } catch { return 'Gateway unreachable'; }
  }
  private journalLoading: Promise<void> | null = null;
  private journalAgain = false;
  /** Refetch the journal; coalesces bursts of change notifications. */
  loadJournal(): Promise<void> {
    if (this.journalLoading) { this.journalAgain = true; return this.journalLoading; }
    this.journalLoading = (async () => {
      try {
        const v = await this.api<JournalView & { reason?: string }>('/api/journal');
        if (!Array.isArray(v?.trades)) throw new Error(v?.reason ?? 'Journal unavailable');
        this.baseJournal = v; this.journal = overlay(v, this.outbox); this.journalError = ''; this.journalSavedAt = null;
        if (offlineEnabled()) void idbSet('journal', { view: v, at: Date.now() } satisfies SavedJournal);
        if (this.outbox.length) void this.syncOutbox();
      } catch (e) {
        // Offline: fall back to the copy saved on this device, clearly marked with its time.
        if (!this.baseJournal && !(await this.loadSavedJournal())) this.journalError = (e as Error).message;
      }
      this.journalLoading = null;
      this.emit();
      if (this.journalAgain) { this.journalAgain = false; void this.loadJournal(); }
    })();
    return this.journalLoading;
  }

  /** JSON call to the gateway's HTTP API, carrying the session token when one exists. */
  async api<T = Record<string, unknown>>(path: string, body?: unknown): Promise<T> {
    const r = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    let j: unknown = null;
    try { j = await r.json(); } catch { /* non-JSON */ }
    if (!r.ok && !(j && typeof j === 'object')) throw new Error(`Gateway returned HTTP ${r.status}`);
    return j as T;
  }

  /** Ends the session on the gateway too, so the token is useless even if it was copied. */
  signOut() {
    const t = this.token;
    if (t) void fetch('/api/logout', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: '{}' }).catch(() => undefined);
    void idbDel('journal'); this.journalSavedAt = null;
    sessionStorage.removeItem('kestrel.token'); this.status = 'locked'; const w = this.ws; this.ws = null; w?.close(); this.emit();
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.bootOffline();
    window.addEventListener('online', () => { this.emit(); if (this.ws?.readyState !== WebSocket.OPEN) this.ws?.close(); });
    window.addEventListener('offline', () => this.emit());
    this.connect();
    setInterval(() => {
      if (this.status === 'open') this.send({ type: 'ping', t: performance.now() });
      // Watchdog: a silent socket is treated as dead and recycled.
      if (this.status === 'open' && Date.now() - this.lastMsgAt > 8000) this.ws?.close();
    }, 2000);
  }

  private connect() {
    this.status = 'connecting'; this.emit();
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.status = 'open'; this.backoff = 500; this.lastMsgAt = Date.now();
      if (this.token) this.send({ type: 'auth', token: this.token });
      this.send({ type: 'sub', symbols: [...this.subs] });
      for (const s of this.series.values()) this.request(s); // resync every open series after a gap
      this.emit();
    };
    ws.onmessage = (e) => {
      this.lastMsgAt = Date.now();
      try { this.handle(JSON.parse(e.data as string) as ServerMsg); } catch (err) { console.error('bad gateway message', err); }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      for (const [, res] of this.pending) res({ ok: false, reason: 'Gateway connection lost' });
      this.pending.clear();
      if (ev.code === 4401) { // gateway wants a sign-in: stop retrying until the user authenticates
        try { sessionStorage.removeItem('kestrel.token'); } catch { /* ignore */ }
        this.status = 'locked'; this.authRequired = true; this.latency = null; this.ws = null;
        return this.emit();
      }
      this.status = 'closed'; this.latency = null; this.reconnects++;
      for (const [, res] of this.pending) res({ ok: false, reason: 'Gateway connection lost' });
      this.pending.clear();
      this.emit();
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 1.7, 8000);
    };
    ws.onerror = () => ws.close();
  }

  send(m: ClientMsg): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  private handle(m: ServerMsg) {
    switch (m.type) {
      case 'welcome': this.providers = m.providers; this.brokers = m.brokers; this.sessions = m.sessionConfig; this.clockOffset = m.serverTime - Date.now(); void this.loadJournal(); for (const l of this.welcomeListeners) l(); return this.emit();
      case 'pong': {
        const rtt = performance.now() - m.t;
        this.latency = this.latency === null ? rtt : this.latency * 0.7 + rtt * 0.3;
        this.clockOffset = m.serverTime + rtt / 2 - Date.now();
        return;
      }
      case 'trades': return this.onTrades(m.symbol, m.trades);
      case 'bars': for (const x of this.series.values()) if (m.symbols.includes(x.symbol) && !x.loadingMore) this.request(x, undefined, true); return;
      case 'macro': this.macro = m.macro; return this.emit();
      case 'depth': this.depth[m.symbol] = m.depth; return;
      case 'quotes':
        for (const q of m.quotes) this.quotes[q.symbol] = q;
        this.providers = m.providers;
        if (!this.caps.orderFlow) for (const q of m.quotes) { // bar feeds have no trade stream: the quote is the price source
          const p = q.est?.price ?? q.last, prev = this.last[q.symbol];
          if (p != null) this.last[q.symbol] = { p, t: q.est?.t ?? q.t, dir: prev ? (p > prev.p ? 1 : p < prev.p ? -1 : prev.dir) : 0 };
        }
        for (const l of this.quoteListeners) l(m.quotes);
        return this.emit();
      case 'history': return this.onHistory(m);
      case 'accounts': this.accounts = m.accounts; return this.emit();
      case 'journal.changed': void this.loadJournal(); return;
      case 'sessions': this.sessions = m.config; return this.emit();
      case 'order.result': { const r = this.pending.get(m.reqId); if (r) { this.pending.delete(m.reqId); r({ ok: m.ok, reason: m.reason, warnings: m.warnings }); } return; }
      case 'notice': return this.notify(m.level, m.text);
      case 'alerts': for (const l of this.alertListeners) l(m); return;
    }
  }

  private onTrades(symbol: Sym, trades: Trade[]) {
    const tick = INSTRUMENTS[symbol].tickSize;
    const tape = this.tape[symbol];
    for (const t of trades) tape.push(t);
    if (tape.length > 400) tape.splice(0, tape.length - 300);
    const lt = trades[trades.length - 1];
    const prev = this.last[symbol];
    this.last[symbol] = { p: lt.p, t: lt.t, dir: prev ? (lt.p > prev.p ? 1 : lt.p < prev.p ? -1 : prev.dir) : 0 };
    for (const s of this.series.values()) {
      if (s.symbol !== symbol || !s.loaded) continue;
      if (isTimeTf(s.tf)) {
        for (const t of trades) {
          const bt = bucketStart(t.t, s.tf);
          let b = s.bars[s.bars.length - 1];
          if (!b || bt > b.t) { b = newBar(bt, t.p); s.bars.push(b); }
          else if (bt < b.t) continue;
          addTrade(b, Math.round(t.p / tick), t.p, t.s, t.a);
        }
      } else {
        const p = priceTf(s.tf);
        if (!p) continue;
        s.builder ??= PriceBars.resume(p.kind, p.n, tick, s.bars);
        for (const t of trades) s.builder.push(t.t, Math.round(t.p / tick), t.s, t.a);
      }
      if (s.bars.length > MAX_BARS) { const cut = s.bars.length - MAX_BARS + 500; s.bars.splice(0, cut); s.origin -= cut; }
      s.version++;
    }
  }

  private onHistory(m: Extract<ServerMsg, { type: 'history' }>) {
    const s = this.series.get(`${m.symbol}|${m.tf}`);
    if (!s || m.id !== s.reqId) return;
    if (s.loadingMore) {
      const first = s.bars[0]?.t ?? Infinity;
      const older = m.bars.filter((b) => b.t < first);
      s.bars.unshift(...older); s.origin += older.length; s.loadingMore = false;
    } else {
      s.bars.length = 0;
      for (const b of m.bars) s.bars.push(b);
      s.loaded = true; s.builder = undefined;
    }
    s.more = m.more;
    s.version++;
    this.emit();
  }

  private request(s: Series, before?: number, silent = false) {
    s.reqId = this.seq++;
    if (before === undefined && !silent) { s.loaded = false; s.loadingMore = false; }
    this.send({ type: 'history', id: s.reqId, symbol: s.symbol, tf: s.tf, count: 1500, before });
  }

  acquire(symbol: Sym, tf: TfId): Series {
    const key = `${symbol}|${tf}`;
    let s = this.series.get(key);
    if (!s) {
      s = { key, symbol, tf, bars: [], version: 0, origin: 0, loaded: false, more: false, loadingMore: false, refs: 0, reqId: 0 };
      this.series.set(key, s);
      this.request(s);
    }
    s.refs++;
    this.syncSubs();
    return s;
  }
  release(s: Series) {
    s.refs--;
    if (s.refs <= 0) setTimeout(() => { if (s.refs <= 0) { this.series.delete(s.key); this.syncSubs(); } }, 3000);
  }
  loadMore(s: Series) {
    if (!s.loaded || !s.more || s.loadingMore || !s.bars.length) return;
    s.loadingMore = true;
    this.request(s, s.bars[0].t);
  }

  private extra = new Set<Sym>();
  /** Symbols needed for depth/tape beyond open chart series. */
  watch(symbols: Sym[]) { this.extra = new Set(symbols); this.syncSubs(); }
  private syncSubs() {
    const want = new Set<Sym>(this.extra);
    for (const s of this.series.values()) want.add(s.symbol);
    if (want.size === this.subs.size && [...want].every((x) => this.subs.has(x))) return;
    this.subs = want;
    this.send({ type: 'sub', symbols: [...want] });
  }

  placeOrder(order: OrderRequest): Promise<{ ok: boolean; reason?: string; warnings?: string[] }> {
    return new Promise((resolve) => {
      const reqId = this.seq++;
      if (!this.send({ type: 'order.place', reqId, order })) return resolve({ ok: false, reason: 'Gateway offline — order was not sent' });
      this.pending.set(reqId, resolve);
      setTimeout(() => { if (this.pending.delete(reqId)) resolve({ ok: false, reason: 'No response from gateway — check order status before retrying' }); }, 5000);
    });
  }

  account(id: string) { return this.accounts.find((a) => a.id === id); }
  /** Age of the newest trade for a symbol in ms (data freshness). */
  staleness(symbol: Sym) { const l = this.last[symbol]?.t ?? this.quotes[symbol]?.t ?? 0; return l ? this.now() - l : Infinity; }
}

export const feed = new Feed();
export { SYMBOLS };

/** Re-render when low-frequency gateway state changes (≈1 Hz). */
export function useFeed(): Feed {
  useSyncExternalStore(feed.subscribe, feed.getVersion);
  return feed;
}
/** Re-render on a fixed cadence for high-frequency views (DOM, tape, prices). */
export function useTick(ms: number) {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => { const id = setInterval(force, ms); return () => clearInterval(id); }, [ms]);
}
