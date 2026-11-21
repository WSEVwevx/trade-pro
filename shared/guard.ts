/**
 * Personal pre-trade guardrails. Pure and deterministic: the order ticket runs them live to show
 * warnings before you click, and the gateway runs the same function before an order reaches the
 * broker, refusing anything a rule in "block" mode forbids.
 *
 * Every rule has a mode: off, warn (shown, order still allowed) or block (order refused).
 * Orders that only reduce exposure are never warned about or blocked — you can always get flat.
 * The hard limits that already existed (max position, max trades, lockouts) stay in `checkOrder`.
 */
import { INSTRUMENTS, type Order, type OrderRequest, type RiskSettings, type Side, type Sym } from './types';
import { ET, localMinutes } from './sessions';
import { daySchedule, tradingDate } from './journal/spec';

export type GuardMode = 'off' | 'warn' | 'block';
export interface Guards {
  /** New exposure without a protective stop (bracket or a resting stop on the position). */
  requireStop: GuardMode;
  /** Loss at the stop (incl. round-trip commission) above RiskSettings.riskPerTrade. */
  riskPerTrade: GuardMode;
  /** Being stopped out would take the day's net past RiskSettings.maxDailyLoss. */
  dailyLossRoom: GuardMode;
  /** Within ±minutes of a high-impact scheduled event. */
  news: { mode: GuardMode; minutes: number };
  /** The first N minutes after the 09:30 ET open. */
  openingMinutes: { mode: GuardMode; minutes: number };
  /** No new entries after this ET time (minutes after midnight) until the 18:00 ET roll. */
  cutoff: { mode: GuardMode; at: number };
  /** Wait N minutes after a losing trade before entering again. */
  cooldown: { mode: GuardMode; minutes: number };
}
export const DEFAULT_GUARDS: Guards = {
  requireStop: 'warn',
  riskPerTrade: 'warn',
  dailyLossRoom: 'block',
  news: { mode: 'warn', minutes: 5 },
  openingMinutes: { mode: 'off', minutes: 5 },
  cutoff: { mode: 'off', at: 15 * 60 + 45 },
  cooldown: { mode: 'off', minutes: 5 },
};
export type GuardId = keyof Guards;
export const GUARD_LABEL: Record<GuardId, string> = {
  requireStop: 'Every entry has a stop', riskPerTrade: 'Risk per trade within limit', dailyLossRoom: 'A stop-out stays within the daily loss limit',
  news: 'Stay out around high-impact news', openingMinutes: 'Wait after the RTH open', cutoff: 'No new entries after the cutoff', cooldown: 'Cool down after a loss',
};

const MODES = new Set<GuardMode>(['off', 'warn', 'block']);
const mode = (v: unknown, d: GuardMode): GuardMode => (MODES.has(v as GuardMode) ? (v as GuardMode) : d);
const int = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d);
/** Normalize untrusted input (old settings files, client messages) into a complete, valid Guards. */
export function sanitizeGuards(raw: unknown): Guards {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const D = DEFAULT_GUARDS;
  return {
    requireStop: mode(g.requireStop, D.requireStop), riskPerTrade: mode(g.riskPerTrade, D.riskPerTrade), dailyLossRoom: mode(g.dailyLossRoom, D.dailyLossRoom),
    news: { mode: mode(g.news?.mode, D.news.mode), minutes: int(g.news?.minutes, D.news.minutes, 1, 120) },
    openingMinutes: { mode: mode(g.openingMinutes?.mode, D.openingMinutes.mode), minutes: int(g.openingMinutes?.minutes, D.openingMinutes.minutes, 1, 120) },
    cutoff: { mode: mode(g.cutoff?.mode, D.cutoff.mode), at: int(g.cutoff?.at, D.cutoff.at, 0, 18 * 60 - 1) },
    cooldown: { mode: mode(g.cooldown?.mode, D.cooldown.mode), minutes: int(g.cooldown?.minutes, D.cooldown.minutes, 1, 240) },
  };
}
export const guardsOf = (rs: RiskSettings): Guards => sanitizeGuards(rs.guards);

export interface GuardContext {
  now: number; symbol: Sym; side: Side; qty: number;
  /** Signed open position in this instrument. */
  posQty: number;
  /** Expected entry price: limit/stop price, or last for market orders. */
  refPrice: number | null;
  /** Protective stop price for the new exposure (bracket, or a resting stop on the position), if any. */
  stopPrice: number | null;
  /** Day net so far, including unrealized. */
  dayNet: number;
  /** Round-trip commission per contract. */
  commissionRT: number;
  events: { t: number; title: string; impact: string }[];
  /** Exit time of the most recent losing trade today, if any. */
  lastLossAt: number | null;
}
export interface GuardFinding { id: GuardId | 'lossUsed'; level: 'warn' | 'block'; text: string }

const money = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(Math.round(x)).toLocaleString('en-US')}`;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Loss in $ if the stop is hit, for `qty` contracts, including round-trip commission. */
export function riskAtStop(symbol: Sym, side: Side, qty: number, ref: number, stop: number, commissionRT: number): number | null {
  const pts = (ref - stop) * side;
  if (!(pts > 0)) return null;
  return pts * INSTRUMENTS[symbol].pointValue * qty + commissionRT * qty;
}

export function guardOrder(rs: RiskSettings, c: GuardContext): GuardFinding[] {
  const reducing = c.posQty !== 0 && Math.sign(c.posQty) !== c.side && c.qty <= Math.abs(c.posQty);
  if (!rs.enabled || reducing || !(c.qty > 0)) return [];
  const g = guardsOf(rs), out: GuardFinding[] = [];
  const add = (id: GuardId, m: GuardMode, text: string) => { if (m !== 'off') out.push({ id, level: m, text }); };
  // Only the part of the order that adds exposure is at risk (a flip closes some, opens the rest).
  const opening = c.posQty !== 0 && Math.sign(c.posQty) !== c.side ? c.qty - Math.abs(c.posQty) : c.qty;
  const risk = c.refPrice != null && c.stopPrice != null ? riskAtStop(c.symbol, c.side, opening, c.refPrice, c.stopPrice, c.commissionRT) : null;

  if (c.stopPrice == null) add('requireStop', g.requireStop, 'No stop: this entry has no bracket stop and the position has no resting stop.');
  if (risk != null && rs.riskPerTrade > 0 && risk > rs.riskPerTrade + 0.005)
    add('riskPerTrade', g.riskPerTrade, `Risk at the stop is ${money(risk)}, above your ${money(rs.riskPerTrade)} per-trade limit.`);
  if (risk != null && rs.maxDailyLoss > 0 && c.dayNet - risk < -rs.maxDailyLoss - 0.005)
    add('dailyLossRoom', g.dailyLossRoom, `If stopped out, the day would be at ${money(c.dayNet - risk)}, past your ${money(rs.maxDailyLoss)} daily loss limit (room left ${money(Math.max(0, rs.maxDailyLoss + c.dayNet))}).`);
  if (rs.maxDailyLoss > 0 && rs.warnAtPct > 0 && -c.dayNet >= (rs.maxDailyLoss * rs.warnAtPct) / 100)
    out.push({ id: 'lossUsed', level: 'warn', text: `${Math.round((-c.dayNet / rs.maxDailyLoss) * 100)}% of today’s loss limit is already used.` });

  if (g.news.mode !== 'off') {
    const w = g.news.minutes * 60_000;
    const ev = c.events.filter((e) => e.impact === 'high' && Math.abs(e.t - c.now) <= w).sort((a, b) => Math.abs(a.t - c.now) - Math.abs(b.t - c.now))[0];
    if (ev) { const m = Math.round((ev.t - c.now) / 60_000); add('news', g.news.mode, `${ev.title} ${m > 0 ? `in ${m} min` : m < 0 ? `${-m} min ago` : 'now'} — inside your ±${g.news.minutes} min news window.`); }
  }
  const sched = daySchedule(tradingDate(c.now));
  if (g.openingMinutes.mode !== 'off' && sched.rth) {
    const end = sched.rth.open + g.openingMinutes.minutes * 60_000;
    if (c.now >= sched.rth.open && c.now < end) add('openingMinutes', g.openingMinutes.mode, `Inside the first ${g.openingMinutes.minutes} min after the open (until ${hhmm(localMinutes(end, ET))} ET).`);
  }
  if (g.cutoff.mode !== 'off') {
    const m = localMinutes(c.now, ET);
    if (m >= g.cutoff.at && m < 18 * 60) add('cutoff', g.cutoff.mode, `Past your ${hhmm(g.cutoff.at)} ET cutoff for new entries.`);
  }
  if (g.cooldown.mode !== 'off' && c.lastLossAt != null) {
    const left = c.lastLossAt + g.cooldown.minutes * 60_000 - c.now;
    if (left > 0) add('cooldown', g.cooldown.mode, `Cooling down after a loss: ${Math.ceil(left / 60_000)} min left of ${g.cooldown.minutes}.`);
  }
  return out;
}

/** The refusal reason when any finding blocks, else null. */
export const blockReason = (fs: GuardFinding[]) => { const b = fs.filter((f) => f.level === 'block'); return b.length ? `Blocked by your rules: ${b.map((f) => f.text).join(' ')}` : null; };

/** Expected entry price of an order: its limit (or stop for stop orders), else the last price. */
export function refPriceOf(req: OrderRequest, last: number | null): number | null {
  if (req.type === 'limit' || req.type === 'stoplimit') return req.limit ?? last;
  if (req.type === 'stop') return req.stop ?? last;
  return last;
}
/**
 * The stop that would protect the new exposure: the bracket stop, else the worst (furthest) resting
 * stop on the opposite side of an existing position.
 */
export function protectiveStopOf(req: OrderRequest, ref: number | null, working: Order[], posQty: number): number | null {
  if (req.bracket?.stopTicks && ref != null) return ref - req.side * req.bracket.stopTicks * INSTRUMENTS[req.symbol].tickSize;
  if (req.type === 'trail' && req.trail && ref != null) return null; // a trailing entry is not a protective stop
  const stops = working
    .filter((o) => o.symbol === req.symbol && o.side === -req.side && (o.status === 'working' || o.status === 'held') && o.stop != null && (o.type === 'stop' || o.type === 'stoplimit' || o.type === 'trail'))
    .filter((o) => o.role === 'stop' || (posQty !== 0 && Math.sign(posQty) === req.side))
    .map((o) => o.stop!);
  if (!stops.length) return null;
  return stops.sort((a, b) => (a - b) * req.side)[0];
}
/** What the gateway knows that the order itself doesn't. */
export interface GuardEnv { events: { t: number; title: string; impact: string }[]; lastLossAt: number | null }
