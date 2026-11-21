/** Core domain types shared by server and client. */

export type Sym = 'NQ' | 'ES' | 'MNQ' | 'MES';
export type Side = 1 | -1;

export interface Instrument {
  symbol: Sym;
  name: string;
  root: 'NQ' | 'ES';
  micro: boolean;
  exchange: 'CME';
  tickSize: number;
  tickValue: number;
  pointValue: number;
  decimals: number;
}

export const INSTRUMENTS: Record<Sym, Instrument> = {
  NQ: { symbol: 'NQ', name: 'E-mini Nasdaq-100', root: 'NQ', micro: false, exchange: 'CME', tickSize: 0.25, tickValue: 5, pointValue: 20, decimals: 2 },
  ES: { symbol: 'ES', name: 'E-mini S&P 500', root: 'ES', micro: false, exchange: 'CME', tickSize: 0.25, tickValue: 12.5, pointValue: 50, decimals: 2 },
  MNQ: { symbol: 'MNQ', name: 'Micro E-mini Nasdaq-100', root: 'NQ', micro: true, exchange: 'CME', tickSize: 0.25, tickValue: 0.5, pointValue: 2, decimals: 2 },
  MES: { symbol: 'MES', name: 'Micro E-mini S&P 500', root: 'ES', micro: true, exchange: 'CME', tickSize: 0.25, tickValue: 1.25, pointValue: 5, decimals: 2 },
};
export const SYMBOLS: Sym[] = ['NQ', 'ES', 'MNQ', 'MES'];
export const isSym = (s: unknown): s is Sym => typeof s === 'string' && s in INSTRUMENTS;
export const toTick = (price: number, tickSize = 0.25) => Math.round(price / tickSize);
export const roundToTick = (price: number, tickSize = 0.25) => Math.round(price / tickSize) * tickSize;

/**
 * OHLCV bar with measured bid/ask volume.
 * bv = volume executed at the bid (sell aggressor), av = volume executed at the ask (buy aggressor).
 * fp = footprint, flat triples [priceTick, bidVol, askVol, ...].
 */
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  bv: number;
  av: number;
  n: number;
  fp: number[];
  /** 1 = estimated bar (projected from a live proxy instrument), not exchange data. */
  e?: 1;
}

/** a: aggressor side, +1 = buyer lifted the ask, -1 = seller hit the bid. */
export interface Trade { t: number; p: number; s: number; a: Side }
export interface Depth { t: number; bids: [number, number][]; asks: [number, number][] }

export type TimeTf = '1s' | '5s' | '15s' | '30s' | '1m' | '2m' | '3m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1D' | '1W';
/** Price-based series: T<n> = n trades per bar, R<n> = range bars of n ticks, K<n> = Renko bricks of n ticks. */
export type TfId = TimeTf | `${'T' | 'R' | 'K'}${number}`;

export interface SessionDef { id: string; name: string; start: number; end: number }
export interface SessionConfig {
  /** IANA zone the minute values below are expressed in. */
  tz: string;
  sessions: SessionDef[];
  rthStart: number;
  rthEnd: number;
  premarketStart: number;
  orMinutes: number;
  ibMinutes: number;
}

export interface SessionStat { id: string; name: string; start: number; end: number; open: number; high: number; low: number; close: number; volume: number; delta: number }
type N = number | null;
export interface Levels {
  dayStart: number;
  open: N; high: N; low: N; volume: number; vwap: N; cvd: number;
  prevClose: N; settleEst: N; pdh: N; pdl: N; pwh: N; pwl: N;
  onh: N; onl: N; pmh: N; pml: N;
  rthOpen: N; rthHigh: N; rthLow: N;
  orh: N; orl: N; ibh: N; ibl: N;
  poc: N; vah: N; val: N;
  sessions: SessionStat[];
}
export interface Analytics {
  atr1m: N;
  /** ATR(5)/ATR(30) on 1m bars; >1 means volatility is expanding. */
  atrRatio: N;
  /** last completed 1m volume / average of prior 20. */
  volRatio: N;
  divergence: -1 | 0 | 1;
  absorption: -1 | 0 | 1;
  exhaustion: -1 | 0 | 1;
  bookImbalance: N;
}
export interface Quote {
  symbol: Sym; t: number;
  bid: N; ask: N; bidSize: number; askSize: number; last: N; lastSize: number;
  levels: Levels; analytics: Analytics;
  /** Live estimate on delayed feeds: price projected from `proxy`; `last` stays the real delayed price. */
  est?: { price: number; t: number; proxy: string; ratio: number } | null;
}

// ── Trading ────────────────────────────────────────────────────────────────
export type OrderType = 'market' | 'limit' | 'stop' | 'stoplimit' | 'trail';
export type Tif = 'DAY' | 'GTC';
export interface Bracket { stopTicks?: number; targetTicks?: number; trailing?: boolean }
export interface OrderRequest {
  account: string; symbol: Sym; side: Side; qty: number; type: OrderType;
  limit?: number; stop?: number; trail?: number; tif: Tif; bracket?: Bracket;
}
export type OrderStatus = 'working' | 'held' | 'filled' | 'cancelled' | 'rejected';
export interface Order extends OrderRequest {
  id: string; status: OrderStatus; filled: number; avgFill: number | null;
  created: number; updated: number; role: 'entry' | 'stop' | 'target' | 'exit';
  ocoGroup?: string; reason?: string; triggered?: boolean;
  /** Paper engine: displayed size resting ahead of this order at its price when it joined the queue. */
  queueAhead?: number;
}
export interface Fill { id: string; orderId: string; account: string; symbol: Sym; side: Side; qty: number; price: number; t: number; commission: number }
export interface Position { account: string; symbol: Sym; qty: number; avg: number; openedAt: number }

export interface RiskSettings {
  enabled: boolean;
  maxDailyLoss: number;
  dailyProfitTarget: number;
  maxPosition: number;
  maxTrades: number;
  maxConsecLosses: number;
  riskPerTrade: number;
  lockoutOnMaxLoss: boolean;
  lockoutOnTarget: boolean;
  flattenOnLockout: boolean;
  warnAtPct: number;
  commissionMini: number;
  commissionMicro: number;
  /** Personal pre-trade guardrails (warn or block per rule). Missing in old settings → defaults. */
  guards?: import('./guard').Guards;
}
export interface RiskState {
  dayStart: number; realized: number; commissions: number; trades: number; consecLosses: number;
  locked: boolean; lockReason: string | null; peakNet: number; maxDrawdown: number;
}
export interface AccountSnapshot {
  id: string; name: string; simulated: boolean; connected: boolean; broker: string;
  balance: number; orders: Order[]; positions: Position[]; fills: Fill[];
  risk: RiskState; riskSettings: RiskSettings;
}
export interface JournalTrade {
  id: string; account: string; symbol: Sym; side: Side; qty: number;
  entry: number; exit: number; entryTime: number; exitTime: number;
  stop: number | null; target: number | null;
  pnl: number; commission: number;
  strategy: string; setup: string; notes: string; tags: string[]; screenshots: string[];
  source: 'auto' | 'manual'; simulated: boolean;
}

/** What a feed actually carries. The UI hides or labels anything the feed cannot measure. */
export interface FeedCaps { orderFlow: boolean; depth: boolean; subMinute: boolean; delayMs: number }
export interface ProviderInfo { id: string; name: string; simulated: boolean; status: 'connected' | 'connecting' | 'disconnected' | 'unconfigured'; detail: string; caps?: FeedCaps; active?: boolean }
export interface Macro {
  fetchedAt: number;
  yields: { date: string; source: string; points: { tenor: string; value: number; change: number | null }[] } | null;
  news: { title: string; link: string; t: number; source: string }[];
  events: { t: number; title: string; source: string; impact: 'high' | 'medium' | 'low' }[];
  errors: string[];
}

// ── Wire protocol ──────────────────────────────────────────────────────────
export type ClientMsg =
  | { type: 'ping'; t: number }
  | { type: 'auth'; token: string }
  | { type: 'feed.set'; id: string }
  | { type: 'sub'; symbols: Sym[] }
  | { type: 'history'; id: number; symbol: Sym; tf: TfId; count: number; before?: number }
  | { type: 'order.place'; reqId: number; order: OrderRequest }
  | { type: 'order.cancel'; id: string }
  | { type: 'order.cancelAll'; account: string; symbol?: Sym }
  | { type: 'order.modify'; id: string; limit?: number; stop?: number; qty?: number }
  | { type: 'position.close'; account: string; symbol: Sym }
  | { type: 'position.reverse'; account: string; symbol: Sym }
  | { type: 'risk.set'; settings: RiskSettings }
  | { type: 'risk.unlock' }
  | { type: 'sessions.set'; config: SessionConfig };

export type ServerMsg =
  | { type: 'alerts'; rules: import('./alerts').AlertRule[]; updatedAt: number; fired?: { text: string; t: number; ruleId: string }[] }
  | { type: 'welcome'; serverTime: number; providers: ProviderInfo[]; brokers: ProviderInfo[]; sessionConfig: SessionConfig }
  | { type: 'pong'; t: number; serverTime: number }
  | { type: 'trades'; symbol: Sym; trades: Trade[] }
  | { type: 'bars'; symbols: Sym[] }
  | { type: 'macro'; macro: Macro }
  | { type: 'depth'; symbol: Sym; depth: Depth }
  | { type: 'quotes'; quotes: Quote[]; providers: ProviderInfo[] }
  | { type: 'history'; id: number; symbol: Sym; tf: TfId; bars: Bar[]; more: boolean }
  | { type: 'accounts'; accounts: AccountSnapshot[] }
  /** The fill-level journal changed; clients refetch GET /api/journal. */
  | { type: 'journal.changed' }
  | { type: 'sessions'; config: SessionConfig }
  | { type: 'order.result'; reqId: number; ok: boolean; reason?: string; orderId?: string; warnings?: string[] }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string };
