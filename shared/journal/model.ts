/**
 * Journal trade model: fills → flat-to-flat trades, initial risk (R), outcome, MAE/MFE.
 * Pure and deterministic. Definitions are documented in docs/METRICS.md.
 */
import { round2, type Bar, type Side, type Sym } from '../types';
import { INSTRUMENTS, sessionBucket, tradingDate, type SessionBucket } from './spec';

/** recorded = by the old terminal's broker link ('live' in schema 2); typed = entered by hand ('manual' in schema 2). */
export type FillSource = 'recorded' | 'imported' | 'typed' | 'paper' | 'synthetic' | 'migrated';

export interface JFill {
  id: string; account: string; symbol: Sym; contract: string;
  side: Side; qty: number; price: number; t: number;
  /** Commission + exchange fees for this fill in $. Missing → taken from the fee schedule. */
  commission?: number;
  source: FillSource; simulated: boolean;
  /** When the journal learned of it. Missing on old fills: recorded at the time of the fill. */
  rec?: number;
}

/** A protective stop (or target) price observed on an account/contract at time t. */
export interface PriceEvent { account: string; contract: string; t: number; price: number }

/** Round-turn cost per contract in $, by account then symbol. */
export interface FeeSchedule { default: Record<Sym, number>; byAccount: Record<string, Partial<Record<Sym, number>>> }
export const DEFAULT_FEES: FeeSchedule = { default: { NQ: 4.5, ES: 4.5, MNQ: 1.24, MES: 1.24 }, byAccount: {} };
export const roundTurnFee = (f: FeeSchedule, account: string, s: Sym) => f.byAccount[account]?.[s] ?? f.default[s];
export const fillCost = (f: JFill, fees: FeeSchedule) => (Number.isFinite(f.commission) ? f.commission! : round2((roundTurnFee(fees, f.account, f.symbol) / 2) * f.qty));

export type Outcome = 'win' | 'loss' | 'breakeven';

export interface TradeCore {
  /** Stable: derived from the opening fill, so regrouping never changes it. */
  id: string;
  account: string; symbol: Sym; contract: string; side: Side;
  /** Total contracts entered (= total exited). */
  qty: number; maxPos: number;
  entryAvg: number; exitAvg: number; entryTime: number; exitTime: number;
  fillIds: string[];
  gross: number; costs: number; net: number;
  /** Average points per contract, signed for the trade direction. */
  points: number; ticks: number;
  tradingDate: string; session: SessionBucket;
  simulated: boolean; source: FillSource;
}

export interface OpenPosition { account: string; contract: string; symbol: Sym; qty: number; avg: number; since: number; fillIds: string[] }

const EPS = 1e-9;

/**
 * Group fills into flat-to-flat trades per account + contract.
 * - Scale-ins: weighted-average entry. Scale-outs: weighted-average exit; P&L = Σ exit − Σ entry, which equals per-lot realization.
 * - A fill that crosses through zero is split: the closing part ends the trade, the remainder opens a new one
 *   (id suffixed "#r"). Its commission is split pro rata.
 * Returns closed trades (sorted by exit time) and any still-open positions.
 */
export function groupFills(fills: JFill[], fees: FeeSchedule = DEFAULT_FEES): { trades: TradeCore[]; open: OpenPosition[] } {
  const sorted = [...fills].sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  interface Acc { id: string; side: Side; pos: number; maxPos: number; inQty: number; inCost: number; outQty: number; outCost: number; costs: number; t0: number; ids: string[]; sim: boolean; src: FillSource; symbol: Sym }
  const open = new Map<string, Acc>();
  const trades: TradeCore[] = [];
  const start = (f: JFill, qty: number, id: string, cost: number): Acc => ({ id, side: f.side, pos: f.side * qty, maxPos: qty, inQty: qty, inCost: qty * f.price, outQty: 0, outCost: 0, costs: cost, t0: f.t, ids: [f.id], sim: f.simulated, src: f.source, symbol: f.symbol });
  for (const f of sorted) {
    if (!(f.qty > 0) || !Number.isFinite(f.price)) continue;
    const key = f.account + '|' + f.contract;
    const cost = fillCost(f, fees);
    const a = open.get(key);
    if (!a) { open.set(key, start(f, f.qty, 'T:' + f.id, cost)); continue; }
    a.ids.push(f.id); a.sim ||= f.simulated;
    if (f.side === a.side) {
      a.pos += f.side * f.qty; a.inQty += f.qty; a.inCost += f.qty * f.price; a.costs += cost;
      a.maxPos = Math.max(a.maxPos, Math.abs(a.pos));
      continue;
    }
    const closing = Math.min(f.qty, Math.abs(a.pos));
    const rest = f.qty - closing;
    a.outQty += closing; a.outCost += closing * f.price; a.costs += (cost * closing) / f.qty;
    a.pos += f.side * closing;
    if (Math.abs(a.pos) < EPS) {
      trades.push(finish(a, f.t, key.slice(key.indexOf('|') + 1), f.account));
      open.delete(key);
      if (rest > 0) open.set(key, start(f, rest, 'T:' + f.id + '#r', (cost * rest) / f.qty));
    }
  }
  const openPositions: OpenPosition[] = [...open.entries()].map(([k, a]) => ({ account: k.slice(0, k.indexOf('|')), contract: k.slice(k.indexOf('|') + 1), symbol: a.symbol, qty: a.pos, avg: a.inCost / a.inQty, since: a.t0, fillIds: a.ids }));
  return { trades: trades.sort((x, y) => x.exitTime - y.exitTime), open: openPositions };

  function finish(a: Acc, exitTime: number, contract: string, account: string): TradeCore {
    const inst = INSTRUMENTS[a.symbol];
    const entryAvg = a.inCost / a.inQty, exitAvg = a.outCost / a.outQty;
    const gross = round2(a.side * (a.outCost - a.inCost) * inst.pointValue);
    const costs = round2(a.costs);
    const points = a.side * (exitAvg - entryAvg);
    return {
      id: a.id, account, symbol: a.symbol, contract, side: a.side, qty: a.inQty, maxPos: a.maxPos,
      entryAvg, exitAvg, entryTime: a.t0, exitTime, fillIds: a.ids,
      gross, costs, net: round2(gross - costs), points, ticks: points / inst.tickSize,
      tradingDate: tradingDate(a.t0), session: sessionBucket(a.t0), simulated: a.sim, source: a.src,
    };
  }
}

// ── Outcome & risk ─────────────────────────────────────────────────────────

/** Breakeven when |net| ≤ beTicks × qty × tick value. */
export function outcomeOf(t: Pick<TradeCore, 'net' | 'qty' | 'symbol'>, beTicks = 1): Outcome {
  const band = beTicks * t.qty * INSTRUMENTS[t.symbol].tickValue;
  return Math.abs(t.net) <= band + EPS ? 'breakeven' : t.net > 0 ? 'win' : 'loss';
}

export interface RiskInfo {
  /** Initial stop price, or null. */
  stop: number | null;
  stopChanges: { t: number; price: number }[];
  riskPoints: number | null; riskDollars: number | null;
  r: number | null;
  /** stop = reported by a broker; typed = written by hand; assumed = a setup default (never used in claims). */
  source: 'stop' | 'typed' | 'assumed' | null;
  /** Typed stops: when it was written. */
  typedAt?: number;
  /** Why R is missing, when it is. */
  missing: 'no-stop' | 'stop-wrong-side' | null;
}

/**
 * Initial risk: the first protective stop seen on the trade's account + contract within `windowMs` (default 10 s)
 * after entry. Later stop moves are recorded but never change 1R.
 * 1R ($) = |entryAvg − stop| × point value × qty. R = net / 1R.
 * No stop → R is null, unless `assumedRiskPoints` is given (e.g. the setup's default), which is labelled 'assumed'.
 */
export function riskOf(t: TradeCore, stops: PriceEvent[], opts: { windowMs?: number; assumedRiskPoints?: number | null; typed?: { price: number; at: number } | null } = {}): RiskInfo {
  const win = opts.windowMs ?? 10_000;
  const mine = stops.filter((s) => s.account === t.account && s.contract === t.contract && s.t >= t.entryTime && s.t <= t.exitTime).sort((a, b) => a.t - b.t);
  const first = mine.find((s) => s.t <= t.entryTime + win) ?? null;
  const changes = first ? mine.filter((s) => s !== first && s.t > first.t).map((s) => ({ t: s.t, price: s.price })) : [];
  const pv = INSTRUMENTS[t.symbol].pointValue;
  const build = (pts: number, source: 'stop' | 'typed' | 'assumed', stop: number | null): RiskInfo => {
    const dollars = round2(pts * pv * t.qty);
    return { stop, stopChanges: changes, riskPoints: pts, riskDollars: dollars, r: dollars > 0 ? t.net / dollars : null, source, missing: null };
  };
  if (first) {
    const pts = t.side * (t.entryAvg - first.price);
    if (pts > EPS) return build(pts, 'stop', first.price);
    return { stop: first.price, stopChanges: changes, riskPoints: null, riskDollars: null, r: null, source: null, missing: 'stop-wrong-side' };
  }
  if (opts.typed) {
    const pts = t.side * (t.entryAvg - opts.typed.price);
    if (pts > EPS) return { ...build(pts, 'typed', opts.typed.price), typedAt: opts.typed.at };
    return { stop: opts.typed.price, stopChanges: [], riskPoints: null, riskDollars: null, r: null, source: null, missing: 'stop-wrong-side' };
  }
  if (opts.assumedRiskPoints && opts.assumedRiskPoints > 0) return build(opts.assumedRiskPoints, 'assumed', null);
  return { stop: null, stopChanges: [], riskPoints: null, riskDollars: null, r: null, source: null, missing: 'no-stop' };
}

// ── Excursions ─────────────────────────────────────────────────────────────

export interface Excursion {
  /** Points per contract, both ≥ 0. */
  maePoints: number; mfePoints: number;
  maeTime: number; mfeTime: number;
  resolution: '1s' | '1m' | 'fills';
  /** 1-minute data: a boundary bar straddling entry or exit was excluded (it contains prices from outside the trade). */
  boundaryExcluded: boolean;
  /** One bar holds both the worst and best price, so which came first is unknown. */
  orderAmbiguous: boolean;
  /** One 1-minute bar touched both the initial stop and the target: stop-analysis stats must exclude this trade. */
  stopTargetAmbiguous: boolean;
  exitEfficiency: number | null;
}

/** Bars cover [from, to] to within one bar at each end (the bar being built at a fill may not exist yet). */
const covers = (bars: Bar[], from: number, to: number, res: number) => bars.length > 0 && bars[0].t <= from + res && bars[bars.length - 1].t + 2 * res >= to;

/**
 * MAE/MFE from entry to exit relative to the average entry. Uses 1 s bars when they cover the trade
 * (bars overlapping the holding period are used; error ≤ 1 s), otherwise 1 m bars fully inside the
 * holding period (boundary bars are excluded and flagged). Fill prices always count.
 */
export function excursion(t: TradeCore, bars1s: Bar[] = [], bars1m: Bar[] = [], stopTarget?: { stop: number | null; target: number | null }): Excursion {
  const s1 = bars1s.filter((b) => b.t + 1000 > t.entryTime && b.t <= t.exitTime);
  let use: Bar[] = [], resolution: Excursion['resolution'] = 'fills', boundaryExcluded = false;
  if (covers(s1, t.entryTime, t.exitTime, 1000)) { use = s1; resolution = '1s'; }
  else {
    const m = bars1m.filter((b) => b.t + 60_000 > t.entryTime && b.t <= t.exitTime);
    use = m.filter((b) => b.t >= t.entryTime && b.t + 60_000 <= t.exitTime);
    boundaryExcluded = use.length < m.length;
    if (m.length) resolution = '1m';
  }
  const fav = (p: number) => t.side * (p - t.entryAvg);
  let mfe = Math.max(0, fav(t.exitAvg)), mae = Math.max(0, -fav(t.exitAvg)), mfeT = t.exitTime, maeT = t.exitTime;
  if (mfe === 0) mfeT = t.entryTime;
  if (mae === 0) maeT = t.entryTime;
  let mfeBar: Bar | null = null, maeBar: Bar | null = null, stopTargetAmbiguous = false;
  for (const b of use) {
    const best = t.side > 0 ? b.h : b.l, worst = t.side > 0 ? b.l : b.h;
    if (fav(best) > mfe) { mfe = fav(best); mfeT = b.t; mfeBar = b; }
    if (-fav(worst) > mae) { mae = -fav(worst); maeT = b.t; maeBar = b; }
    if (resolution === '1m' && stopTarget?.stop != null && stopTarget.target != null) {
      const hitsStop = t.side > 0 ? b.l <= stopTarget.stop : b.h >= stopTarget.stop;
      const hitsTarget = t.side > 0 ? b.h >= stopTarget.target : b.l <= stopTarget.target;
      if (hitsStop && hitsTarget) stopTargetAmbiguous = true;
    }
  }
  const orderAmbiguous = resolution === '1m' && mfeBar !== null && mfeBar === maeBar;
  return {
    maePoints: mae, mfePoints: mfe, maeTime: maeT, mfeTime: mfeT, resolution, boundaryExcluded, orderAmbiguous, stopTargetAmbiguous,
    exitEfficiency: mfe > EPS ? t.points / mfe : null,
  };
}
