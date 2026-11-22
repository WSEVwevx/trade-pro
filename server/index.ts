/**
 * Trade Pro gateway: one WebSocket endpoint streaming market data and account state and accepting
 * order / settings commands, plus a tiny HTTP API for sign-in. Binds to localhost only, unless public mode
 * (TRADEPRO_PUBLIC_URL, behind an HTTPS proxy) is set — then a password is mandatory. See docs/DEPLOY.md.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fs, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { INSTRUMENTS, SYMBOLS, isSym, type ClientMsg, type JournalTrade, type Macro, type ProviderInfo, type ServerMsg, type SessionConfig, type Sym } from '../shared/types';
import { DEFAULT_SESSIONS, isTf, validSessionConfig } from '../shared/sessions';
import { MarketHub } from './MarketHub';
import { JournalStore } from './journal';
import type { Annotation, DayNote } from '../shared/journal/schema';
import { SimulatedProvider } from './providers/SimulatedProvider';
import { YahooProvider } from './providers/YahooProvider';
import { UnconfiguredLiveProvider, type MarketDataProvider } from './providers/MarketDataProvider';
import { PaperBroker, newPaperState, type PaperState } from './brokers/PaperBroker';
import { UnconfiguredLiveBroker, type Broker } from './brokers/Broker';
import { fetchMacro } from './macro';
import type { GuardEnv } from '../shared/guard';
import { CoachService } from './coach';
import type { CoachKind } from '../shared/coach/schema';
import { tradingDate } from '../shared/journal/spec';
import { Auth, sessionId, sessionKey } from './auth';
import { Replication, replOptionsFromEnv } from './repl';
import { AuditLog } from './security/audit';
import { Passkeys } from './security/passkeys';
import QRCode from 'qrcode';
import { PUBLIC_MIN_PASSWORD, clientIp, exposureFrom } from '../shared/exposure';
import { TradovateSession } from './tradovate/session';
import { TradovateMarketData } from './tradovate/marketData';
import { deviceId, type TvEnv } from './tradovate/client';
import { Metrics } from './ops/metrics';
import { Alerter } from './ops/alerter';
import { notifierFrom } from './ops/notify';
import { STATUS_HEADERS, createOps, statusHtml } from './ops/observe';
import { PushService, idOf, sanitizeSub } from './push';
import { AlertEngine } from './alertEngine';
import { sanitizeRules, type GuardState } from '../shared/alerts';
import { ALERTS } from '../shared/ops/health';

// Settings were renamed from KESTREL_* to TRADEPRO_*; the old names still work.
for (const [k, v] of Object.entries(process.env)) if (k.startsWith('KESTREL_') && process.env[`TRADEPRO_${k.slice(8)}`] === undefined) process.env[`TRADEPRO_${k.slice(8)}`] = v;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** This server's own data folder: market-history cache, metrics, alert state, role and replica. */
const BASE = process.env.TRADEPRO_DATA ? path.resolve(process.env.TRADEPRO_DATA) : path.join(ROOT, 'data');
// Two-server mode (TRADEPRO_PEER_URL + TRADEPRO_REPL_KEY): the primary works on BASE, a standby on a read-only
// copy. Single-server mode (the default) is always primary on BASE. See server/repl.ts.
let journalFlush: () => Promise<void> = async () => undefined;
let socketsClose: () => void = () => undefined;
let lateAlert: (key: string, text: string) => Promise<void> = async (k, t) => console.error(`[alert] ${k}: ${t}`);
const repl = new Replication(replOptionsFromEnv(process.env, BASE, (k, t) => lateAlert(k, t), async () => { socketsClose(); await journalFlush(); }));
/** Replicated state (journal, sign-in, settings, alerts, audit log): the real folder on the primary. */
const DATA = repl.viewDir;
const STATE_FILE = path.join(DATA, 'state.json');
const PORT = Number(process.env.TRADEPRO_PORT) || 8787;
const EXPOSURE = exposureFrom(process.env);
if (EXPOSURE.error) { console.error(`[trade-pro] ${EXPOSURE.error}`); process.exit(1); }

interface Persisted { paper: PaperState; journal: JournalTrade[]; sessions: SessionConfig; feed?: string; tradovate?: { env: TvEnv; username: string } }
function loadState(): Persisted {
  try {
    if (existsSync(STATE_FILE)) {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Persisted;
      if (s.paper && Array.isArray(s.journal)) {
        const fresh = newPaperState();
        return { paper: { ...fresh, ...s.paper, riskSettings: { ...fresh.riskSettings, ...s.paper.riskSettings } }, journal: s.journal, sessions: s.sessions && validSessionConfig(s.sessions) ? s.sessions : DEFAULT_SESSIONS, feed: s.feed, tradovate: s.tradovate };
      }
    }
  } catch (e) { console.error('[state] could not read state.json, starting fresh:', e); }
  return { paper: newPaperState(), journal: [], sessions: DEFAULT_SESSIONS };
}

const state = loadState();
const auth = new Auth(DATA, { ...(EXPOSURE.isPublic ? { locked: true, minLength: PUBLIC_MIN_PASSWORD } : {}), smokeKey: process.env.TRADEPRO_SMOKE_KEY?.trim() || null });
const audit = new AuditLog(DATA);
const passkeys = new Passkeys(auth);
// A freshly built standby has no password file yet: it starts locked (only replication and the health check
// answer) and restarts as soon as the primary's copy, including the password, arrives.
const awaitingCopy = EXPOSURE.isPublic && !auth.required && repl.peerConfigured && repl.role !== 'primary';
if (awaitingCopy) { repl.restartWhenReceived('auth.json'); console.log('[trade-pro] new standby: locked until the first copy of the data arrives from the primary'); }
if (EXPOSURE.isPublic && !auth.required && !awaitingCopy) {
  console.error('[trade-pro] Public mode needs a password before it will start. On the server run:  npm run set-password');
  process.exit(1);
}
const feeds: Record<string, () => MarketDataProvider> = { yahoo: () => new YahooProvider(), sim: () => new SimulatedProvider() };
const liveProvider = new UnconfiguredLiveProvider();
const paperFlat = () => !state.paper.positions.some((p) => p.qty !== 0) && !state.paper.orders.some((o) => o.status === 'working' || o.status === 'held');
// Real (delayed) prices are the default. Open paper exposure keeps whatever feed it was priced on.
let feedId = state.feed && feeds[state.feed] && state.feed !== 'tradovate' ? state.feed : process.env.TRADEPRO_FEED && feeds[process.env.TRADEPRO_FEED] ? process.env.TRADEPRO_FEED : paperFlat() ? 'yahoo' : 'sim';
const hub = new MarketHub(feeds[feedId](), BASE, state.sessions);
const clients = new Map<WebSocket, { subs: Set<Sym>; alive: boolean; authed: boolean; ip: string; token: string | null }>();
/** Close the live connections that belong to a session (sign-out, revoke, password change). */
function dropSession(key: string | null, why: string) {
  for (const [ws, c] of clients) if (key === null ? auth.required : c.token !== null && sessionKey(c.token) === key) { c.authed = false; ws.close(4401, why); }
}
let macro: Macro = { fetchedAt: 0, yields: null, news: [], events: [], errors: [] };
let switching = false;

const send = (ws: WebSocket, m: ServerMsg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
const broadcast = (m: ServerMsg) => { const s = JSON.stringify(m); for (const [ws, c] of clients) if (c.authed && ws.readyState === ws.OPEN) ws.send(s); };
// Web Push identifies this server to the push services with a URL or mailto (RFC 8292); never the user's email.
const PUSH_SUBJECT = process.env.TRADEPRO_PUSH_SUBJECT?.trim() || EXPOSURE.origins.find((o) => o.startsWith('https://')) || 'https://tradepro.invalid';
const push = new PushService(DATA, PUSH_SUBJECT);
const alertEngine = new AlertEngine(DATA, push, broadcast);

let saveTimer: NodeJS.Timeout | null = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try { await fs.mkdir(DATA, { recursive: true }); await fs.writeFile(STATE_FILE + '.tmp', JSON.stringify({ ...state, feed: feedId })); await fs.rename(STATE_FILE + '.tmp', STATE_FILE); }
    catch (e) { console.error('[state] save failed', e); }
  }, 400);
}

let journalPing: NodeJS.Timeout | null = null;
const journal = new JournalStore(DATA, state.journal, {
  hub: () => hub,
  source: () => ({ feed: hub.provider.name, simulated: hub.provider.simulated, delayed: hub.provider.caps.delayMs > 0, orderFlow: hub.provider.caps.orderFlow && !hub.provider.simulated }),
  events: () => macro.events.map((e) => ({ t: e.t, title: e.title, impact: e.impact })),
  changed: () => { if (!journalPing) journalPing = setTimeout(() => { journalPing = null; broadcast({ type: 'journal.changed' }); }, 150); },
});

let accountsDirty = false;
/** Facts the guardrails need that an order doesn't carry: the news calendar and today's last losing exit. */
const coach = new CoachService(DATA, { journal, rs: () => state.paper.riskSettings, events: () => macro.events.map((e) => ({ t: e.t, title: e.title, impact: e.impact })) });
function paperGuard(): GuardState {
  const snap = paper.snapshot(), r = snap.risk, rs = snap.riskSettings;
  return { account: snap.id, dayStart: r.dayStart, net: Math.round((r.realized - r.commissions + paper.unrealized()) * 100) / 100, maxDailyLoss: rs.maxDailyLoss, warnAtPct: rs.warnAtPct, enabled: rs.enabled, locked: r.locked, lockReason: r.lockReason, positions: snap.positions.map((p) => ({ symbol: p.symbol, qty: p.qty })) };
}
function guardEnv(account: string): GuardEnv {
  const day = tradingDate(Date.now());
  const lastLossAt = journal.trades().filter((t) => t.account === account && t.tradingDate === day && t.net < 0).reduce<number | null>((m, t) => (m == null || t.exitTime > m ? t.exitTime : m), null);
  return { events: macro.events.map((e) => ({ t: e.t, title: e.title, impact: e.impact })), lastLossAt };
}
const paper = new PaperBroker(hub, state.paper, {
  guardEnv,
  changed: () => { accountsDirty = true; saveSoon(); },
  journal: () => { /* round trips are derived from fills by the v2 journal; the v1 list in state.json is kept read-only */ },
  fill: (f) => journal.recordFill(f, { source: 'paper', simulated: true }),
  protective: (kind, symbol, t, price) => journal.recordProtective(kind, paper.accountId, symbol, t, price),
  notice: (level, text) => broadcast({ type: 'notice', level, text }),
});
const live = new UnconfiguredLiveBroker();
const tv = new TradovateSession(deviceId(DATA), {
  changed: () => { accountsDirty = true; syncLiveJournal(); },
  notice: (level, text) => broadcast({ type: 'notice', level, text }),
  lastPrice: (s) => hub.bidAsk(s)?.last ?? null,
  risk: () => state.paper.riskSettings,
  guardEnv,
});
feeds.tradovate = () => new TradovateMarketData(tv);
/** Every account the user can trade: paper, each signed-in Tradovate account, or the unconfigured live slot. */
/** Mirror real-account executions (and their protective stops/targets) into the journal. Idempotent. */
function syncLiveJournal(): void {
  if (tv.status !== 'connected') return;
  for (const b of tv.brokerList()) {
    const snap = b.snapshot();
    for (const f of snap.fills) journal.recordFill(f, { source: 'live', simulated: false, feesFromSchedule: true });
    for (const o of snap.orders) {
      if (o.status !== 'working' && o.status !== 'filled') continue;
      if (o.role === 'stop' && o.stop !== undefined) journal.recordProtectiveOnce(`${o.id}@${o.stop}`, 'stop', o.account, o.symbol, o.updated, o.stop);
      if (o.type === 'limit' && o.role !== 'entry' && o.limit !== undefined) journal.recordProtectiveOnce(`${o.id}@${o.limit}`, 'target', o.account, o.symbol, o.updated, o.limit);
    }
  }
}
function allBrokers(): Broker[] {
  const tvBrokers = tv.status === 'connected' ? tv.brokerList() : [];
  return [paper, ...(tvBrokers.length ? tvBrokers : [live])];
}
const brokerOf = (id: unknown): Broker | undefined => allBrokers().find((b) => b.accountId === id);
/** The broker holding a given order id (order ids are unique per broker; paper ids start with "O"). */
const ownerOf = (orderId: string): Broker | undefined => allBrokers().find((b) => b.snapshot().orders.some((o) => o.id === orderId && (o.status === 'working' || o.status === 'held')));
const accountsMsg = (): ServerMsg => ({ type: 'accounts', accounts: allBrokers().map((b) => b.snapshot()) });
function providers(): ProviderInfo[] {
  const cur = hub.provider.info();
  const active: ProviderInfo = { ...cur, active: true, status: switching ? 'connecting' : hub.ready ? cur.status : hub.error ? 'disconnected' : 'connecting', detail: !hub.ready && hub.error ? `Could not load data: ${hub.error}` : cur.detail };
  const others = Object.keys(feeds).filter((id) => id !== cur.id).map((id) => { const p = feeds[id](); const i = p.info(); return { ...i, status: i.status === 'unconfigured' ? 'unconfigured' as const : 'disconnected' as const, detail: id === 'sim' ? 'Generated prices with full simulated order flow and depth — for practising the order-flow tools.' : id === 'yahoo' ? 'Real CME prices delayed ~10 min, OHLCV only (unofficial public endpoint).' : i.detail }; });
  return [active, ...others, liveProvider.info()];
}
const quotesMsg = (now: number): ServerMsg => ({ type: 'quotes', quotes: hub.ready ? SYMBOLS.map((s) => hub.quote(s, now)) : [], providers: providers() });

function flushTrades() {
  for (const sym of SYMBOLS) {
    const trades = hub.takePending(sym);
    if (!trades.length) continue;
    const s = JSON.stringify({ type: 'trades', symbol: sym, trades } satisfies ServerMsg);
    for (const [ws, c] of clients) if (c.authed && c.subs.has(sym) && ws.readyState === ws.OPEN) ws.send(s);
  }
}

async function setFeed(ws: WebSocket | null, id: string, force = false) {
  if (!feeds[id] || id === feedId || switching) return;
  if (!paperFlat() && !force && ws) return send(ws, { type: 'notice', level: 'warn', text: 'Close all paper positions and cancel working orders before changing the data source — they are priced on the current feed.' });
  switching = true;
  const previous = feedId;
  feedId = id;
  broadcast(quotesMsg(Date.now()));
  try { await hub.use(feeds[id]()); broadcast({ type: 'notice', level: 'info', text: `Data source: ${hub.provider.name}` }); }
  catch (e) {
    broadcast({ type: 'notice', level: 'error', text: `Could not start ${id}: ${(e as Error).message}. Reverting to the previous source.` });
    feedId = previous;
    try { await hub.use(feeds[previous]()); } catch { /* reported through provider status */ }
  }
  switching = false;
  saveSoon();
  broadcast(quotesMsg(Date.now()));
  broadcast({ type: 'bars', symbols: SYMBOLS });
}

function sanitizeAnnotation(x: unknown): Partial<Annotation> | null {
  if (!x || typeof x !== 'object') return null;
  const a = x as Record<string, unknown>, out: Partial<Annotation> = {};
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  if (a.setup !== undefined) out.setup = str(a.setup, 60) ?? '';
  if (a.strategy !== undefined) out.strategy = str(a.strategy, 60) ?? '';
  if (a.notes !== undefined) out.notes = str(a.notes, 8000) ?? '';
  if (Array.isArray(a.tags)) out.tags = [...new Set(a.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim().slice(0, 30)).filter(Boolean))].slice(0, 20);
  if (Array.isArray(a.screenshots)) out.screenshots = a.screenshots.filter((s): s is string => typeof s === 'string' && s.startsWith('data:image/') && s.length < 1_500_000).slice(0, 4);
  if (a.grade !== undefined) out.grade = typeof a.grade === 'number' && Number.isInteger(a.grade) && a.grade >= 1 && a.grade <= 5 ? a.grade : null;
  return out;
}
function sanitizeDay(x: unknown): Partial<DayNote> | null {
  if (!x || typeof x !== 'object') return null;
  const a = x as Record<string, unknown>, out: Partial<DayNote> = {};
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const score = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5 ? v : null);
  if (a.plan && typeof a.plan === 'object') {
    const p = a.plan as Record<string, unknown>;
    out.plan = { bias: p.bias === 'long' || p.bias === 'short' || p.bias === 'neutral' ? p.bias : '', levels: str(p.levels, 2000), scenarios: str(p.scenarios, 4000), maxLoss: typeof p.maxLoss === 'number' && p.maxLoss >= 0 && Number.isFinite(p.maxLoss) ? p.maxLoss : null };
  }
  if (a.sessionNotes !== undefined) out.sessionNotes = str(a.sessionNotes, 8000);
  if (a.review !== undefined) out.review = str(a.review, 8000);
  if (a.rules && typeof a.rules === 'object') out.rules = Object.fromEntries(Object.entries(a.rules as Record<string, unknown>).filter(([k, v]) => k.length <= 140 && typeof v === 'boolean').slice(0, 30)) as Record<string, boolean>;
  for (const k of ['sleep', 'stress', 'focus'] as const) if (a[k] !== undefined) out[k] = score(a[k]);
  return out;
}
function sanitizeManual(b: Record<string, unknown>) {
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  if (!isSym(b.symbol)) return 'Unknown instrument';
  if (b.side !== 1 && b.side !== -1) return 'Invalid side';
  if (!num(b.qty) || !Number.isInteger(b.qty) || (b.qty as number) < 1 || (b.qty as number) > 500) return 'Quantity must be 1–500';
  if (![b.entry, b.exit, b.entryTime, b.exitTime].every(num) || (b.exitTime as number) < (b.entryTime as number)) return 'Check prices and times (exit must be after entry)';
  const tick = INSTRUMENTS[b.symbol].tickSize, onGrid = (p: number) => p > 0 && Math.abs(p / tick - Math.round(p / tick)) < 1e-6;
  if (!onGrid(b.entry as number) || !onGrid(b.exit as number)) return `Prices must be on the ${tick} tick grid`;
  const opt = (x: unknown) => (num(x) && onGrid(x as number) ? (x as number) : null);
  return {
    account: typeof b.account === 'string' ? b.account.slice(0, 40) : 'MANUAL', symbol: b.symbol, side: b.side as 1 | -1, qty: b.qty as number,
    entry: b.entry as number, exit: b.exit as number, entryTime: b.entryTime as number, exitTime: b.exitTime as number,
    stop: opt(b.stop), target: opt(b.target), commission: num(b.commission) && (b.commission as number) >= 0 ? (b.commission as number) : null,
  };
}

function greet(ws: WebSocket) {
  send(ws, { type: 'welcome', serverTime: Date.now(), providers: providers(), brokers: [paper.info(), live.info()], sessionConfig: state.sessions });
  send(ws, accountsMsg());
  send(ws, quotesMsg(Date.now()));
  send(ws, { type: 'macro', macro });
}

async function handle(ws: WebSocket, m: ClientMsg) {
  const c = clients.get(ws)!;
  if (!c.authed) {
    if (m.type === 'auth' && auth.valid(m.token, c.ip)) { c.authed = true; c.token = typeof m.token === 'string' ? m.token : null; greet(ws); } else ws.close(4401, 'auth required');
    return;
  }
  // A session can end while its socket is open (expiry, revoke): re-check before acting on anything.
  if (auth.required && !auth.valid(c.token, c.ip)) { c.authed = false; ws.close(4401, 'session ended'); return; }
  const act = (type: string, detail: Record<string, string | number | boolean | null>) => audit.add(type, c.ip, detail);
  const warn = async (p: { ok: boolean; reason?: string } | Promise<{ ok: boolean; reason?: string }>) => { const r = await p; if (!r.ok) send(ws, { type: 'notice', level: 'warn', text: r.reason ?? 'Request refused' }); accountsDirty = true; };
  // Smoke-test sessions (deploy pipeline) read only: anything but subscriptions and history is refused.
  if (auth.readOnly(c.token) && !['auth', 'ping', 'sub', 'history'].includes(m.type)) {
    const reason = 'Read-only smoke-test session: trading and settings are refused.';
    return m.type === 'order.place' ? send(ws, { type: 'order.result', reqId: m.reqId, ok: false, reason }) : send(ws, { type: 'notice', level: 'warn', text: reason });
  }
  if (!repl.writable && /^(order\.|position\.|risk\.|sessions\.set|feed\.set)/.test(m.type)) {
    const reason = 'This server is the standby (read-only): orders and settings are refused here. Reload to reach the primary.';
    return m.type === 'order.place' ? send(ws, { type: 'order.result', reqId: m.reqId, ok: false, reason }) : send(ws, { type: 'notice', level: 'warn', text: reason });
  }
  switch (m.type) {
    case 'auth': return;
    case 'ping': return send(ws, { type: 'pong', t: m.t, serverTime: Date.now() });
    case 'sub': c.subs = new Set((Array.isArray(m.symbols) ? m.symbols : []).filter(isSym)); return;
    case 'feed.set': void setFeed(ws, String(m.id)); return;
    case 'history': {
      if (!isSym(m.symbol) || !isTf(m.tf)) return;
      if (!hub.ready) return send(ws, { type: 'history', id: m.id, symbol: m.symbol, tf: m.tf, bars: [], more: false });
      flushTrades(); // everything up to this instant is in the snapshot; later prints arrive as live trades
      const { bars, more } = hub.history(m.symbol, m.tf, Math.max(10, Math.min(3000, Number(m.count) || 1500)), typeof m.before === 'number' ? m.before : undefined);
      return send(ws, { type: 'history', id: m.id, symbol: m.symbol, tf: m.tf, bars, more });
    }
    case 'order.place': {
      const broker = brokerOf(m.order?.account);
      const real = broker !== undefined && broker !== paper;
      const delayed = hub.provider.caps.delayMs > 0;
      // Never let a real broker account be traded off generated prices, or brackets be priced off a stale quote.
      const guard = !real ? null
        : hub.provider.simulated ? 'This is a real broker account but the chart is showing SIMULATED prices. Switch the data source (Settings → Data & brokers) to Tradovate market data or the delayed real feed before trading it.'
        : delayed && m.order?.bracket && m.order.type === 'market' ? 'Prices on screen are delayed, so a bracket on a market entry would be placed at the wrong prices. Use a limit entry, or switch to Tradovate market data.'
        : null;
      const r = guard ? { ok: false, reason: guard } : !hub.ready ? { ok: false, reason: 'No market data' } : broker ? await broker.place(m.order) : { ok: false, reason: 'Unknown account' };
      act('order.place', { account: String(m.order?.account ?? ''), real, symbol: String(m.order?.symbol ?? ''), side: Number(m.order?.side ?? 0), qty: Number(m.order?.qty ?? 0), type: String(m.order?.type ?? ''), ok: r.ok, reason: r.ok ? null : String((r as { reason?: string }).reason ?? '').slice(0, 120) });
      accountsDirty = true;
      return send(ws, { type: 'order.result', reqId: m.reqId, ...r });
    }
    case 'order.cancel': { act('order.cancel', { id: String(m.id) }); const b = ownerOf(String(m.id)); return warn(b ? b.cancel(String(m.id)) : { ok: false, reason: 'Order is not working' }); }
    case 'order.cancelAll': act('order.cancelAll', { account: String(m.account ?? ''), symbol: String(m.symbol ?? '') }); return warn((brokerOf(m.account) ?? live).cancelAll(m.symbol && isSym(m.symbol) ? m.symbol : undefined));
    case 'order.modify': { act('order.modify', { id: String(m.id) }); const b = ownerOf(String(m.id)); return warn(b ? b.modify(String(m.id), { limit: m.limit, stop: m.stop, qty: m.qty }) : { ok: false, reason: 'Order is not working' }); }
    case 'position.close': act('position.close', { account: String(m.account ?? ''), symbol: String(m.symbol ?? '') }); return warn((brokerOf(m.account) ?? live).closePosition(m.symbol));
    case 'position.reverse': act('position.reverse', { account: String(m.account ?? ''), symbol: String(m.symbol ?? '') }); return warn((brokerOf(m.account) ?? live).reversePosition(m.symbol));
    case 'risk.set': act('risk.set', {}); return warn(paper.setRisk(m.settings));
    case 'risk.unlock': act('risk.unlock', {}); paper.unlock(); for (const a of tv.accounts()) tv.unlock(a.id); return;
    case 'sessions.set':
      if (!validSessionConfig(m.config)) return send(ws, { type: 'notice', level: 'warn', text: 'Invalid session configuration' });
      state.sessions = m.config; hub.sessions = m.config; saveSoon();
      return broadcast({ type: 'sessions', config: m.config });
  }
}

// ── HTTP: packaged client ────────────────────────────────────────────────────
const DIST = path.join(ROOT, 'dist');
const MIME: Record<string, string> = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
/**
 * Security headers for the app page. Everything is served from this origin except the optional TradingView
 * chart, which is TradingView's own page in a cross-origin frame (no third-party script runs in this page). Inline styles are allowed because the printable report (a sandboxed srcdoc
 * frame) uses a <style> block; scripts are never inline. Screenshots are data: images; CSV/backup downloads use blob:.
 */
const PAGE_HEADERS: Record<string, string> = {
  'content-security-policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'",
    "frame-src https://*.tradingview.com https://*.tradingview-widget.com", "child-src https://*.tradingview.com https://*.tradingview-widget.com",
    "worker-src 'self'", "manifest-src 'self'",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '),
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};
async function serveStatic(url: string, res: ServerResponse) {
  if (!existsSync(path.join(DIST, 'index.html'))) return json(res, 200, { ok: true, note: 'Client not built. Run "npm run build", or use "npm run dev" and open http://localhost:5173.' });
  let rel: string;
  try { rel = path.normalize(decodeURIComponent(url)).replace(/^([/\\])+/, ''); } catch { return json(res, 400, { ok: false }); }
  let file = path.join(DIST, rel);
  if (!file.startsWith(DIST + path.sep) || !existsSync(file) || url === '/') file = path.join(DIST, 'index.html'); // SPA fallback; never serve outside dist
  try {
    const data = await fs.readFile(file);
    const html = file.endsWith('index.html');
    // Only content-hashed build files are cached forever; the service worker, manifest and icons must update.
    const hashed = rel.replace(/\\/g, '/').startsWith('assets/');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': html ? 'no-store' : hashed ? 'public, max-age=31536000, immutable' : 'no-cache', 'x-content-type-options': 'nosniff', ...(html ? PAGE_HEADERS : {}), ...(file.endsWith('sw.js') ? { 'service-worker-allowed': '/' } : {}) });
    res.end(data);
  } catch { json(res, 404, { ok: false }); }
}

// ── HTTP: health + sign-in ───────────────────────────────────────────────────
function body(req: IncomingMessage, max = 4096): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > max) { req.destroy(); resolve({ __tooLarge: true }); } });
    req.on('end', () => { try { const j = JSON.parse(raw || '{}'); resolve(j && typeof j === 'object' ? j : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
/**
 * Only Trade Pro's own pages may talk to the gateway. Browsers let any website open a WebSocket or send a
 * request to localhost, so without this check a malicious page could place orders on a connected account.
 * Host is checked too, to defeat DNS-rebinding.
 */
const LOCAL_PORTS = [PORT, 5173];
const okHosts = new Set([...LOCAL_PORTS.flatMap((p) => [`localhost:${p}`, `127.0.0.1:${p}`]), ...EXPOSURE.hosts]);
const okOrigins = new Set([...LOCAL_PORTS.flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`]), ...EXPOSURE.origins]);
function trusted(req: IncomingMessage): boolean {
  const host = String(req.headers.host ?? '').toLowerCase(), origin = req.headers.origin;
  if (!okHosts.has(host)) return false;
  return origin === undefined || okOrigins.has(origin.toLowerCase());
}
const bearer = (req: IncomingMessage) => { const h = String(req.headers.authorization ?? ''); return h.startsWith('Bearer ') ? h.slice(7) : null; };
const json = (res: ServerResponse, code: number, data: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
const metrics = new Metrics(BASE);
const http = createServer((req, res) => {
  const t0 = performance.now();
  res.once('finish', () => metrics.request(performance.now() - t0, res.statusCode));
  // A malformed request must never take the gateway down (an unhandled rejection would end the process).
  route(req, res).catch((e) => { metrics.error(); console.error('[http]', req.method, (req.url ?? '').slice(0, 120), (e as Error).message); if (!res.headersSent) json(res, 400, { ok: false, reason: 'Bad request' }); else res.end(); });
});
metrics.attach(http);
let alerter: Alerter;
try { alerter = new Alerter(BASE, notifierFrom(process.env)); }
catch (e) { console.error(`[alert] ${(e as Error).message} — phone alerts are off`); alerter = new Alerter(BASE, notifierFrom({})); }
lateAlert = (key, text) => {
  const peer = repl.status().node === 'a' ? 'server b' : 'server a', me = `server ${repl.status().node}`;
  const a = key === 'failover' ? { ...ALERTS.failover(peer, me), message: text }
    : key === 'peer-down' ? { ...ALERTS.serverDown(peer, 'no answer to replication checks'), message: text }
    : key === 'split-brain' ? ALERTS.splitBrain(text) : ALERTS.failoverBlocked(text);
  return alerter.raise([a]).then(() => undefined, () => undefined);
};
const ops = createOps({
  dataDir: BASE, rootDir: ROOT, hub, metrics, alerter, role: () => repl.peerConfigured ? `${repl.role} (server ${repl.status().node})` : 'single server', repl: () => ({ ...repl.status(), log: repl.recentLog(12) }),
  feedId: () => feedId, busy: () => switching,
  restartFeed: async () => {
    // Same source, fresh provider instance (new connections, timers and state).
    switching = true;
    try { await hub.use(feeds[feedId]()); } finally { switching = false; broadcast(quotesMsg(Date.now())); broadcast({ type: 'bars', symbols: SYMBOLS }); }
  },
  clients: () => clients.size,
  publicHost: EXPOSURE.hosts[0]?.replace(/:\d+$/, '') ?? null,
  log: (type, detail) => audit.add(type, undefined, detail as Record<string, string | number | boolean | null>),
});
const READONLY_OK = new Set(['/api/login', '/api/logout', '/api/auth']);
async function replRoute(url: string, req: IncomingMessage, res: ServerResponse) {
  // Load balancer health check (Caddy): 200 only on the server that accepts writes. No details.
  if (url === '/api/repl/writable') return json(res, repl.writable ? 200 : 503, { ok: repl.writable });
  if (!repl.authorized(req.headers.authorization)) return json(res, 401, { ok: false, reason: 'replication key required' });
  if (url === '/api/repl/state' && req.method === 'GET') return json(res, 200, repl.status());
  if (url === '/api/repl/log' && req.method === 'GET') return json(res, 200, { ok: true, log: repl.recentLog(200) });
  if (req.method !== 'POST') return json(res, 405, { ok: false });
  if (url === '/api/repl/push') return json(res, 200, await repl.receive(await body(req, 70 * 1024 * 1024) as never));
  if (url === '/api/repl/role') {
    const b = await body(req, 1024);
    if (!['primary', 'standby', 'fence'].includes(String(b.role))) return json(res, 400, { ok: false, reason: 'role must be primary, standby or fence' });
    const r = await repl.setRole(b.role as 'primary' | 'standby' | 'fence');
    audit.add('repl.role', ipOf(req), { role: String(b.role), ok: r.ok });
    return json(res, r.ok ? 200 : 409, r);
  }
  return json(res, 404, { ok: false });
}
async function route(req: IncomingMessage, res: ServerResponse) {
  const url = (req.url ?? '/').split('?')[0];
  // Server-to-server replication: authenticated by the shared replication key, so it is reachable through
  // either server's own name (the browser Host/Origin checks below are for browser requests).
  if (url.startsWith('/api/repl/')) return replRoute(url, req, res);
  if (awaitingCopy && url !== '/api/health' && url !== '/api/status') return json(res, 503, { ok: false, reason: 'This server was just built and is waiting for its first copy of the data from the primary.' });
  if (url.startsWith('/api/')) {
    if (!trusted(req)) return json(res, 403, { ok: false, reason: 'Forbidden origin' });
    // JSON-only POSTs: a plain HTML form on another site cannot send this content type without a CORS preflight, which is never granted.
    if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { ok: false, reason: 'JSON required' });
    if (req.method === 'POST' && url !== '/api/logout' && auth.readOnly(bearer(req))) return json(res, 403, { ok: false, reason: 'Read-only smoke-test session' });
    // Single-writer rule: only the primary accepts anything that changes state. Sign-in is allowed everywhere.
    if (req.method === 'POST' && !repl.writable && !READONLY_OK.has(url) && !url.startsWith('/api/passkey/login')) return json(res, 503, { ok: false, standby: true, reason: 'This server is the standby (read-only). Retry in a few seconds.' });
  }
  if (url.startsWith('/api/tradovate')) {
    if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in to Trade Pro first' });
    if (url === '/api/tradovate' && req.method === 'GET') return json(res, 200, { status: tv.status, error: tv.error, env: tv.env, user: tv.user, accounts: tv.accounts().map((a) => String(a.name)), saved: state.tradovate ?? null, sync: tv.syncMode });
    if (url === '/api/tradovate/connect' && req.method === 'POST') {
      const b = await body(req);
      const env: TvEnv = b.env === 'live' ? 'live' : 'demo';
      const username = typeof b.username === 'string' ? b.username.trim().slice(0, 100) : '';
      const password = typeof b.password === 'string' ? b.password : '';
      if (!username || !password) return json(res, 400, { ok: false, reason: 'Enter your Tradovate username and password' });
      if (feedId === 'tradovate' && !paperFlat()) return json(res, 409, { ok: false, reason: 'Close paper positions first — they are priced on the Tradovate feed.' });
      try {
        await tv.connect(env, { username, password, cid: typeof b.cid === 'string' ? b.cid : undefined, sec: typeof b.sec === 'string' ? b.sec : undefined });
        state.tradovate = { env, username }; saveSoon(); // the password is never saved
        audit.add('broker.connect', ipOf(req), { broker: 'tradovate', env });
        broadcast(accountsMsg()); broadcast(quotesMsg(Date.now()));
        return json(res, 200, { ok: true, accounts: tv.accounts().map((a) => String(a.name)) });
      } catch (e) { broadcast(quotesMsg(Date.now())); return json(res, 400, { ok: false, reason: (e as Error).message }); }
    }
    if (url === '/api/tradovate/disconnect' && req.method === 'POST') {
      tv.disconnect();
      audit.add('broker.disconnect', ipOf(req), { broker: 'tradovate' });
      if (feedId === 'tradovate') void setFeed(null, 'yahoo', true);
      broadcast(accountsMsg()); broadcast(quotesMsg(Date.now()));
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { ok: false });
  }
  if (url.startsWith('/api/journal')) {
    if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in to Trade Pro first' });
    if (url === '/api/journal' && req.method === 'GET') return json(res, 200, journal.view());
    if (url === '/api/journal/bars' && req.method === 'GET') {
      const id = new URL(req.url ?? '', 'http://x').searchParams.get('id') ?? '';
      const r = journal.bars(id);
      return r ? json(res, 200, r) : json(res, 404, { ok: false, reason: 'Trade not found' });
    }
    if (url === '/api/journal/backup' && req.method === 'GET') return json(res, 200, journal.backupDoc());
    if (req.method !== 'POST') return json(res, 404, { ok: false });
    if (url === '/api/journal/import') {
      const b = await body(req, 12_000_000);
      if (typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { ok: false, reason: 'Choose a CSV file' });
      const tz = typeof b.tz === 'string' ? b.tz : 'America/New_York';
      try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return json(res, 400, { ok: false, reason: `Unknown timezone “${tz.slice(0, 60)}”` }); }
      const mapping = b.mapping && typeof b.mapping === 'object' ? Object.fromEntries(Object.entries(b.mapping as Record<string, unknown>).filter(([k, v]) => k.length < 30 && typeof v === 'string').map(([k, v]) => [k, (v as string).slice(0, 120)]).slice(0, 30)) : undefined;
      const r = await journal.importCsv(b.text, {
        preset: typeof b.preset === 'string' ? b.preset.slice(0, 40) : 'auto', mapping, tz,
        dateOrder: b.dateOrder === 'mdy' || b.dateOrder === 'dmy' ? b.dateOrder : 'auto',
        account: typeof b.account === 'string' ? b.account.trim().slice(0, 60) : undefined,
        simulated: b.simulated === true, keepLikelyRecorded: b.keepLikelyRecorded === true,
        file: typeof b.file === 'string' ? b.file.slice(0, 120) : undefined,
      }, b.commit === true);
      if (b.commit === true) audit.add('journal.import', ipOf(req), { file: typeof b.file === 'string' ? b.file.slice(0, 80) : null });
      return json(res, 200, { ok: true, ...r });
    }
    if (url === '/api/journal/restore') {
      const b = await body(req, 200_000_000);
      const mode = b.mode === 'merge' ? 'merge' : 'replace';
      const rr = await journal.restore(b.backup, mode, b.commit === true);
      if (b.commit === true) audit.add('journal.restore', ipOf(req), { mode, ok: rr.ok, snapshot: rr.snapshot ?? null });
      return json(res, 200, rr);
    }
    const b = await body(req, 6_000_000);
    const id = typeof b.id === 'string' ? b.id.slice(0, 80) : '';
    if (url === '/api/journal/import/undo') { audit.add('journal.import.undo', ipOf(req), { id }); return json(res, 200, await journal.undoImport(id)); }
    if (url === '/api/journal/annotate') {
      const p = sanitizeAnnotation(b.patch);
      if (!id || !p) return json(res, 400, { ok: false, reason: 'Invalid annotation' });
      journal.annotate(id, p, Date.now());
      return json(res, 200, { ok: true });
    }
    if (url === '/api/journal/manual') {
      const m = sanitizeManual(b);
      if (typeof m === 'string') return json(res, 400, { ok: false, reason: m });
      return json(res, 200, { ok: true, id: journal.addManual(m, Date.now()) });
    }
    if (url === '/api/journal/delete') return json(res, 200, journal.deleteTrade(id));
    if (url === '/api/journal/day') {
      const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : '';
      const p = sanitizeDay(b.patch);
      if (!date || !p) return json(res, 400, { ok: false, reason: 'Invalid day note' });
      journal.updateDay(date, p, Date.now());
      return json(res, 200, { ok: true });
    }
    if (url === '/api/journal/setup') {
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      if (!name) return json(res, 400, { ok: false, reason: 'Setup needs a name' });
      const d = b.def as Record<string, unknown> | null;
      journal.upsertSetup(name, d && typeof d === 'object' ? { definition: typeof d.definition === 'string' ? d.definition.slice(0, 4000) : '', criteria: Array.isArray(d.criteria) ? d.criteria.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 200)).filter(Boolean).slice(0, 20) : [] } : null, Date.now());
      return json(res, 200, { ok: true });
    }
    if (url === '/api/journal/settings') {
      const s = b.settings as Record<string, unknown> | undefined;
      if (!s || typeof s !== 'object') return json(res, 400, { ok: false, reason: 'Invalid settings' });
      const patch: Parameters<typeof journal.setSettings>[0] = {};
      if (typeof s.beTicks === 'number' && s.beTicks >= 0 && s.beTicks <= 20) patch.beTicks = s.beTicks;
      const nums = (o: unknown) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o as Record<string, unknown>).filter(([k, v]) => k.length <= 60 && typeof v === 'number' && Number.isFinite(v) && v >= 0).slice(0, 100)) as Record<string, number> : undefined);
      const arp = nums(s.assumedRiskPoints); if (arp) patch.assumedRiskPoints = arp;
      const sb = nums(s.startBalance); if (sb) patch.startBalance = sb;
      const fd = nums((s.fees as { default?: unknown } | undefined)?.default);
      if (Array.isArray(s.rules)) patch.rules = s.rules.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, 140)).filter(Boolean).slice(0, 20);
      if (fd) patch.fees = { ...journal.doc.settings.fees, default: { ...journal.doc.settings.fees.default, ...Object.fromEntries(Object.entries(fd).filter(([k]) => isSym(k))) } };
      journal.setSettings(patch);
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { ok: false });
  }
  if (url.startsWith('/api/coach')) {
    if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in to Trade Pro first' });
    if (url === '/api/coach/status' && req.method === 'GET') return json(res, 200, await coach.status(new URL(req.url ?? '', 'http://x').searchParams.has('refresh')));
    if (req.method !== 'POST') return json(res, 404, { ok: false });
    const b = await body(req, 8192);
    if (url === '/api/coach/settings') {
      const why = await coach.configure({
        provider: typeof b.provider === 'string' ? (b.provider as never) : undefined,
        ollamaUrl: typeof b.ollamaUrl === 'string' ? b.ollamaUrl.trim() : undefined,
        ollamaModel: b.ollamaModel === null || typeof b.ollamaModel === 'string' ? (b.ollamaModel as string | null) : undefined,
        claudeEnabled: typeof b.claudeEnabled === 'boolean' ? b.claudeEnabled : undefined,
        claudeModel: typeof b.claudeModel === 'string' ? b.claudeModel.trim() : undefined,
        claudeKey: b.claudeKey === null || typeof b.claudeKey === 'string' ? (typeof b.claudeKey === 'string' ? b.claudeKey.trim() : null) : undefined,
      });
      if (!why) audit.add('coach.settings', ipOf(req), { provider: typeof b.provider === 'string' ? b.provider : null, claudeKeyChanged: b.claudeKey !== undefined });
      return why ? json(res, 400, { ok: false, reason: why }) : json(res, 200, { ok: true, status: await coach.status(true) });
    }
    if (url === '/api/coach/run') {
      const kind = String(b.kind) as CoachKind;
      if (!['review', 'weekly', 'premarket', 'trade', 'chat'].includes(kind)) return json(res, 400, { ok: false, reason: 'Unknown coach task' });
      const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : undefined;
      const tradeId = typeof b.tradeId === 'string' ? b.tradeId.slice(0, 80) : undefined;
      const question = typeof b.question === 'string' ? b.question.trim().slice(0, 500) : undefined;
      if (kind === 'chat' && !question) return json(res, 400, { ok: false, reason: 'Ask a question' });
      if (kind === 'trade' && !tradeId) return json(res, 400, { ok: false, reason: 'Pick a trade' });
      try { return json(res, 200, { ok: true, ...(await coach.run(kind, { date, tradeId, question }, { fresh: b.fresh === true })) }); }
      catch (e) { console.error('[coach]', (e as Error).message); return json(res, 500, { ok: false, reason: 'The coach failed — see the gateway log' }); }
    }
    return json(res, 404, { ok: false });
  }
  if (url.startsWith('/api/security') || url.startsWith('/api/passkey') || url === '/api/login' || url === '/api/logout' || url === '/api/password' || url === '/api/auth') return securityRoute(url, req, res);
  if (url === '/api/alerts' || url.startsWith('/api/push')) {
    if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in first' });
    if (url === '/api/alerts' && req.method === 'GET') return json(res, 200, { ok: true, rules: alertEngine.rules, initialized: alertEngine.initialized, updatedAt: alertEngine.updatedAt });
    if (url === '/api/push' && req.method === 'GET') return json(res, 200, { ok: true, publicKey: push.publicKey, devices: push.list() });
    if (req.method !== 'POST') return json(res, 405, { ok: false });
    const b = await body(req, 64 * 1024);
    if (url === '/api/alerts') {
      const rules = sanitizeRules(b.rules);
      if (!rules) return json(res, 400, { ok: false, reason: 'Invalid alert rules' });
      await alertEngine.setRules(rules);
      return json(res, 200, { ok: true, updatedAt: alertEngine.updatedAt });
    }
    if (url === '/api/push/subscribe') {
      const sub = sanitizeSub(b.subscription, typeof b.device === 'string' ? b.device : 'Unknown device', Date.now());
      if (typeof sub === 'string') return json(res, 400, { ok: false, reason: sub });
      await push.add(sub);
      audit.add('push.subscribe', ipOf(req), { device: sub.device, service: new URL(sub.endpoint).hostname });
      return json(res, 200, { ok: true, id: idOf(sub.endpoint), devices: push.list() });
    }
    if (url === '/api/push/remove') {
      const id = typeof b.id === 'string' ? b.id.slice(0, 1000) : '';
      const removed = await push.remove(id);
      if (removed) audit.add('push.remove', ipOf(req), {});
      return json(res, 200, { ok: true, removed, devices: push.list() });
    }
    if (url === '/api/push/test') {
      const r = await push.send({ kind: 'test', title: 'Trade Pro test notification', body: 'Push notifications reach this device, even with Trade Pro closed.', tag: 'test' });
      return json(res, 200, { ok: r.sent > 0, ...r, devices: push.list(), reason: r.capped ? 'Hourly push limit reached' : r.sent ? undefined : 'No device accepted the message' });
    }
    return json(res, 404, { ok: false });
  }
  if (url === '/status' && req.method === 'GET') { const doc = await ops.status(); res.writeHead(200, STATUS_HEADERS); return void res.end(statusHtml(doc)); }
  if (url === '/api/status' && req.method === 'GET') return json(res, 200, await ops.status());
  if (url === '/api/admin' && req.method === 'GET') { if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in first' }); return json(res, 200, await ops.admin()); }
  if (url === '/api/health') return json(res, 200, (EXPOSURE.isPublic || auth.required) && !auth.valid(bearer(req)) ? { ok: true } : { ok: true, feed: hub.provider.info(), clients: clients.size, rejectedTicks: hub.rejected });
  return serveStatic(url, res);
}
// ── Sign-in, sessions, two-factor, passkeys, audit log ─────────────────────
const ipOf = (req: IncomingMessage) => clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], EXPOSURE.trustProxy);
/** Relying party for passkeys: the trusted host the page came from. WebAuthn needs a domain name (or localhost), not an IP. */
function siteOf(req: IncomingMessage): { rpID: string; origin: string } | string {
  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (!okOrigins.has(origin)) return 'Unknown origin';
  const rpID = new URL(origin).hostname;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rpID) || rpID.includes(':')) return 'Passkeys need a name, not an IP address — open Trade Pro at http://localhost:' + PORT + ' or at its web address';
  return { rpID, origin };
}
async function securityRoute(url: string, req: IncomingMessage, res: ServerResponse) {
  const ip = ipOf(req), ua = String(req.headers['user-agent'] ?? '').slice(0, 300);
  if (url === '/api/auth' && req.method === 'GET') return json(res, 200, { required: auth.required, public: EXPOSURE.isPublic, minLength: auth.minLength, passkeys: auth.passkeys.length > 0 });
  if (req.method !== 'POST' && url !== '/api/security') return json(res, 404, { ok: false });
  if (url === '/api/login') {
    const b = await body(req);
    const r = typeof b.smoke === 'string' ? auth.smokeLogin(b.smoke, ip, ua) : auth.login(b.password, ip, { code: b.code, ua });
    if (r.ok) audit.add('signin.ok', ip, { method: r.method ?? 'password', device: auth.session(r.token)?.device ?? '' });
    else if (r.need && !b.code) audit.add('signin.password-ok-code-needed', ip);
    else audit.add('signin.fail', ip, { reason: r.reason ?? '' });
    return json(res, r.ok ? 200 : 401, r);
  }
  if (url === '/api/passkey/login/options') {
    if (!auth.required || !auth.passkeys.length) return json(res, 400, { ok: false, reason: 'No passkeys are set up' });
    if (auth.limited(ip)) return json(res, 429, { ok: false, reason: 'Too many attempts — wait a minute' });
    const site = siteOf(req); if (typeof site === 'string') return json(res, 400, { ok: false, reason: site });
    return json(res, 200, { ok: true, ...(await passkeys.loginOptions(site)) });
  }
  if (url === '/api/passkey/login/verify') {
    if (auth.limited(ip)) return json(res, 429, { ok: false, reason: 'Too many attempts — wait a minute' });
    const b = await body(req, 64_000);
    const v = await passkeys.loginVerify(b.challengeId, b.response);
    if (!v.ok) { auth.noteFail(ip); audit.add('signin.fail', ip, { method: 'passkey', reason: v.reason ?? '' }); return json(res, 401, v); }
    const token = auth.issue('passkey', ip, ua);
    audit.add('signin.ok', ip, { method: 'passkey', passkey: auth.passkeys.find((p) => p.id === v.credentialId)?.name ?? '', device: auth.session(token)?.device ?? '' });
    return json(res, 200, { ok: true, token });
  }
  // Everything below needs a signed-in session (or no password at all, in local mode).
  const token = bearer(req);
  if (!auth.valid(token, ip)) return json(res, 401, { ok: false, reason: 'Sign in to Trade Pro first' });
  const me = auth.session(token);
  if (url === '/api/logout') { audit.add('signout', ip, { session: me?.id ?? null }); auth.logout(token); dropSession(token ? sessionKey(token) : null, 'signed out'); return json(res, 200, { ok: true }); }
  if (url === '/api/password') {
    const b = await body(req);
    const r = auth.setPassword(b.current, b.next, ip, ua);
    audit.add(r.ok ? (b.next === '' ? 'password.removed' : 'password.changed') : 'password.change-failed', ip);
    if (r.ok) dropSession(null, 'password changed');
    return json(res, r.ok ? 200 : 400, r);
  }
  if (url === '/api/security' && req.method === 'GET') {
    const v = audit.verify();
    return json(res, 200, {
      ok: true, required: auth.required, public: EXPOSURE.isPublic,
      sessions: auth.listSessions().map((s) => ({ ...s, current: s.id === me?.id })),
      totp: auth.totpEnabled, recoveryLeft: auth.recoveryLeft,
      passkeys: auth.passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsed: p.lastUsed, backedUp: p.backedUp })),
      audit: { ok: v.ok, count: v.count, problem: v.problem, recent: audit.recent(60) },
    });
  }
  if (!auth.required) return json(res, 400, { ok: false, reason: 'Set a password first — two-factor and passkeys add to a password, they do not replace having one' });
  const b = await body(req, 64_000);
  if (url === '/api/security/sessions/revoke') {
    const id = typeof b.id === 'string' ? b.id : '';
    const t = auth.revoke(id);
    if (!t) return json(res, 404, { ok: false, reason: 'Session not found' });
    audit.add('session.revoked', ip, { session: id, own: id === me?.id });
    dropSession(t, 'signed out from another device');
    return json(res, 200, { ok: true });
  }
  if (url === '/api/security/totp/begin') {
    const t = auth.totpBegin();
    return json(res, 200, { ok: true, secret: t.secret, uri: t.uri, qr: await QRCode.toString(t.uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } }) });
  }
  if (url === '/api/security/totp/enable') { const r = auth.totpEnable(b.code); if (r.ok) audit.add('2fa.enabled', ip); return json(res, r.ok ? 200 : 400, r); }
  if (url === '/api/security/totp/disable') { const r = auth.totpDisable(b.password, b.code); audit.add(r.ok ? '2fa.disabled' : '2fa.disable-failed', ip); return json(res, r.ok ? 200 : 400, r); }
  if (url === '/api/security/recovery') { const r = auth.regenerateRecovery(b.password); if (r.ok) audit.add('2fa.recovery-regenerated', ip); return json(res, r.ok ? 200 : 400, r); }
  if (url === '/api/passkey/register/options') {
    const site = siteOf(req); if (typeof site === 'string') return json(res, 400, { ok: false, reason: site });
    return json(res, 200, { ok: true, ...(await passkeys.registerOptions(site)) });
  }
  if (url === '/api/passkey/register/verify') {
    const r = await passkeys.registerVerify(b.challengeId, b.response, b.name);
    if (r.ok) audit.add('passkey.added', ip, { name: auth.passkeys.find((p) => p.id === r.id)?.name ?? '' });
    return json(res, r.ok ? 200 : 400, r);
  }
  if (url === '/api/passkey/remove') {
    if (!auth.checkPassword(b.password)) return json(res, 400, { ok: false, reason: 'Password is incorrect' });
    const name = auth.passkeys.find((p) => p.id === b.id)?.name ?? '';
    const ok = typeof b.id === 'string' && auth.removePasskey(b.id);
    if (ok) audit.add('passkey.removed', ip, { name });
    return json(res, ok ? 200 : 404, ok ? { ok } : { ok, reason: 'Passkey not found' });
  }
  return json(res, 404, { ok: false });
}

// Compression cuts the stream several-fold (repetitive JSON) — it matters on metered cloud bandwidth. Small frames are sent as-is.
const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 8 * 1024 * 1024, perMessageDeflate: { threshold: 512, zlibDeflateOptions: { level: 6 }, serverNoContextTakeover: false }, verifyClient: ({ req }: { req: IncomingMessage }) => !awaitingCopy && trusted(req) });
wss.on('connection', (ws, req) => {
  const c = { subs: new Set<Sym>(), alive: true, authed: !auth.required, ip: ipOf(req), token: null as string | null };
  clients.set(ws, c);
  if (c.authed) greet(ws); else setTimeout(() => { if (!c.authed) ws.close(4401, 'auth required'); }, 5000);
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', (raw) => {
    try {
      const m = JSON.parse(String(raw)) as ClientMsg;
      if (m && typeof m.type === 'string') handle(ws, m).catch((e) => send(ws, { type: 'notice', level: 'error', text: `Request failed: ${(e as Error).message}` }));
    } catch (e) { send(ws, { type: 'notice', level: 'error', text: `Request failed: ${(e as Error).message}` }); }
  });
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

async function refreshMacro() {
  try { macro = await fetchMacro(); broadcast({ type: 'macro', macro }); if (macro.errors.length) console.warn('[macro]', macro.errors.join(' | ')); }
  catch (e) { console.error('[macro] failed', e); }
}

async function main() {
  http.listen(PORT, EXPOSURE.host, () => console.log(`[trade-pro] gateway listening on ${EXPOSURE.host}:${PORT}${auth.required ? ' (password protected)' : ''}${EXPOSURE.origins.length ? ` · public at ${EXPOSURE.origins.join(', ')}` : ''}`));
  setInterval(flushTrades, 100);
  ops.start();
  repl.start();
  setInterval(() => {
    for (const sym of SYMBOLS) {
      const d = hub.depthOf(sym);
      if (!d || !hub.provider.caps.depth) continue;
      const s = JSON.stringify({ type: 'depth', symbol: sym, depth: d } satisfies ServerMsg);
      for (const [ws, c] of clients) if (c.authed && c.subs.has(sym) && ws.readyState === ws.OPEN) ws.send(s);
    }
    if (accountsDirty) { accountsDirty = false; broadcast(accountsMsg()); }
    if (hub.barsDirty.size) { const symbols = [...hub.barsDirty]; hub.barsDirty.clear(); broadcast({ type: 'bars', symbols }); }
  }, 250);
  setInterval(() => {
    const now = Date.now();
    const primary = repl.writable;
    if (hub.ready && primary) paper.tick(now);
    if (tv.status === 'connected') for (const b of tv.brokerList()) b.tick();
    if (feedId === 'tradovate' && tv.status !== 'connected' && !switching) void setFeed(null, 'yahoo', true);
    // Alerts and guardrail warnings run here, not in the browser, so they reach phones with the app closed.
    // Only the primary fires alerts, so a phone never gets the same alert twice.
    if (hub.ready && primary) void alertEngine.tick(SYMBOLS.map((sym) => hub.quote(sym, now)), now).catch((e) => console.error('[alerts]', e));
    if (primary) void alertEngine.guard([paperGuard()], macro.events, now).catch((e) => console.error('[guard]', e));
    if (clients.size) { broadcast(quotesMsg(now)); broadcast(accountsMsg()); }
  }, 1000);
  setInterval(() => { for (const [ws, c] of clients) { if (!c.alive) { ws.terminate(); clients.delete(ws); } else { c.alive = false; ws.ping(); } } }, 15_000);
  setInterval(() => { hub.persist().catch((e) => console.error('[history] persist failed', e)); }, 5 * 60_000);
  setInterval(() => void refreshMacro(), 30 * 60_000);
  void refreshMacro();

  console.log(`[trade-pro] loading history from "${hub.provider.name}"${hub.provider.simulated ? ' (SIMULATED DATA)' : ''}…`);
  const t0 = Date.now();
  try { await hub.init(); console.log(`[trade-pro] history ready in ${Date.now() - t0} ms`); const n = journal.freezeClosed('backfill'); if (n) console.log(`[journal] back-filled context for ${n} trades`); }
  catch (e) { console.error(`[trade-pro] data source failed: ${(e as Error).message}. The gateway stays up; pick another source in Settings → Data.`); }
  broadcast(quotesMsg(Date.now()));
  broadcast({ type: 'bars', symbols: SYMBOLS });
}
journalFlush = () => journal.flush();
socketsClose = () => { for (const ws of clients.keys()) ws.close(1012, 'server switching'); };
let stopping = false;
const shutdown = () => {
  if (stopping) return; stopping = true;
  // Save the journal and hand the newest copy to the standby before exiting (bounded: a few seconds).
  // In two-server mode a stopped primary hands over first (planned switchover), so stopping it for maintenance
  // costs users seconds, not the 2-minute failover wait. If the standby cannot take over, the newest copy is
  // still sent before exiting.
  void (async () => {
    try {
      await journal.flush();
      const handed = repl.role === 'primary' && repl.peerConfigured
        ? await Promise.race([repl.switchover(), new Promise<{ ok: boolean }>((r) => setTimeout(() => r({ ok: false }), 25_000))]) : { ok: false };
      if (!handed.ok) await repl.flushBeforeExit();
    } catch { /* exit anyway */ }
    await hub.persist().catch(() => undefined); process.exit(0);
  })();
};
// Windows has no catchable SIGTERM: the supervisor asks for a graceful stop over its IPC channel instead.
process.on('message', (m) => { if (m === 'shutdown') shutdown(); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
main().catch((e) => { console.error(e); process.exit(1); });
