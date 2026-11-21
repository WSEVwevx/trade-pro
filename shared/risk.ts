/** Risk, P&L and journal statistics. Pure, deterministic and unit-tested. */
import { INSTRUMENTS, type JournalTrade, type RiskSettings, type SessionConfig, type Side, type Sym } from './types';
import { DEFAULT_GUARDS } from './guard';
import { ET, localDow, sessionAt, tradingDayStart, tzOffset } from './sessions';

export const DEFAULT_RISK: RiskSettings = {
  enabled: true, maxDailyLoss: 1000, dailyProfitTarget: 2000, maxPosition: 5, maxTrades: 20, maxConsecLosses: 4,
  riskPerTrade: 250, lockoutOnMaxLoss: true, lockoutOnTarget: false, flattenOnLockout: false, warnAtPct: 75,
  commissionMini: 2.25, commissionMicro: 0.62, guards: DEFAULT_GUARDS,
};

export const round2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Gross P&L in dollars for `qty` contracts. */
export const pnl = (symbol: Sym, side: Side, qty: number, entry: number, exit: number) =>
  round2((exit - entry) * side * qty * INSTRUMENTS[symbol].pointValue);

export const ticksBetween = (symbol: Sym, a: number, b: number) => Math.round((b - a) / INSTRUMENTS[symbol].tickSize);
export const ticksToDollars = (symbol: Sym, ticks: number, qty = 1) => round2(ticks * INSTRUMENTS[symbol].tickValue * qty);

/** Commission for one side of `qty` contracts. */
export const commission = (symbol: Sym, qty: number, s: Pick<RiskSettings, 'commissionMini' | 'commissionMicro'>) =>
  round2(qty * (INSTRUMENTS[symbol].micro ? s.commissionMicro : s.commissionMini));

/** Contracts such that stop-out loss plus round-trip commission stays within riskDollars. */
export function positionSize(symbol: Sym, riskDollars: number, stopTicks: number, s: Pick<RiskSettings, 'commissionMini' | 'commissionMicro'>): number {
  if (!(stopTicks > 0) || !(riskDollars > 0)) return 0;
  const perContract = stopTicks * INSTRUMENTS[symbol].tickValue + 2 * commission(symbol, 1, s);
  return Math.max(0, Math.floor(riskDollars / perContract + 1e-9));
}

export function riskReward(side: Side, entry: number, stop: number, target: number): number | null {
  const risk = (entry - stop) * side, reward = (target - entry) * side;
  return risk > 0 && reward > 0 ? reward / risk : null;
}

export interface PosState { qty: number; avg: number }
/** Average-price position accounting. Returns the new position and realized gross P&L from the closed quantity. */
export function applyFill(pos: PosState, side: Side, qty: number, price: number, pointValue: number): { qty: number; avg: number; realized: number; closed: number } {
  const signed = side * qty;
  if (pos.qty === 0 || Math.sign(pos.qty) === side) {
    const total = Math.abs(pos.qty) + qty;
    return { qty: pos.qty + signed, avg: (Math.abs(pos.qty) * pos.avg + qty * price) / total, realized: 0, closed: 0 };
  }
  const closed = Math.min(qty, Math.abs(pos.qty));
  const realized = round2((price - pos.avg) * Math.sign(pos.qty) * closed * pointValue);
  const newQty = pos.qty + signed;
  return { qty: newQty, avg: newQty === 0 ? 0 : qty > closed ? price : pos.avg, realized, closed };
}

export interface OrderCheck { locked: boolean; lockReason: string | null; posQty: number; workingSameSide: number; tradesToday: number; side: Side; qty: number }
/** Pre-trade risk check. Returns a rejection reason or null. Orders that only reduce exposure always pass. */
export function checkOrder(s: RiskSettings, c: OrderCheck): string | null {
  if (!Number.isInteger(c.qty) || c.qty <= 0) return 'Quantity must be a positive whole number';
  const reducing = c.posQty !== 0 && Math.sign(c.posQty) !== c.side && c.qty <= Math.abs(c.posQty);
  if (reducing || !s.enabled) return null;
  if (c.locked) return `Trading locked: ${c.lockReason ?? 'risk limit reached'}`;
  if (s.maxTrades > 0 && c.tradesToday >= s.maxTrades && c.posQty === 0) return `Max trades per day reached (${s.maxTrades})`;
  const exposure = Math.abs(c.posQty + c.side * (c.qty + c.workingSameSide));
  if (s.maxPosition > 0 && exposure > s.maxPosition) return `Exceeds max position size (${s.maxPosition} contracts)`;
  return null;
}

/** Maximum peak-to-trough decline of a cumulative series (returned as a positive number). */
export function maxDrawdown(equity: number[]): number {
  let peak = 0, dd = 0;
  for (const e of equity) { if (e > peak) peak = e; if (peak - e > dd) dd = peak - e; }
  return round2(dd);
}

// ── Journal statistics ─────────────────────────────────────────────────────
export interface Bucket { key: string; trades: number; wins: number; net: number }
export interface JournalStats {
  trades: number; wins: number; losses: number; winRate: number | null;
  gross: number; commissions: number; net: number;
  avgWin: number | null; avgLoss: number | null; profitFactor: number | null; expectancy: number | null;
  maxDrawdown: number; avgRR: number | null; avgDurationMs: number | null; largestWin: number; largestLoss: number;
  maxConsecLosses: number;
  equity: { t: number; v: number }[];
  daily: { day: number; net: number; trades: number }[];
  weekly: { week: number; net: number; trades: number }[];
  bySymbol: Bucket[]; bySession: Bucket[]; byWeekday: Bucket[]; byStrategy: Bucket[];
}
export const netOf = (t: JournalTrade) => round2(t.pnl - t.commission);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function journalStats(all: JournalTrade[], cfg: SessionConfig): JournalStats {
  const trades = [...all].sort((a, b) => a.exitTime - b.exitTime);
  let wins = 0, losses = 0, gw = 0, gl = 0, gross = 0, comm = 0, rrSum = 0, rrN = 0, dur = 0, lw = 0, ll = 0, streak = 0, maxStreak = 0, acc = 0;
  const equity: { t: number; v: number }[] = [];
  const buckets = { sym: new Map<string, Bucket>(), sess: new Map<string, Bucket>(), wd: new Map<string, Bucket>(), strat: new Map<string, Bucket>() };
  const daily = new Map<number, { day: number; net: number; trades: number }>();
  const weekly = new Map<number, { week: number; net: number; trades: number }>();
  const add = (m: Map<string, Bucket>, key: string, net: number) => { const b = m.get(key) ?? { key, trades: 0, wins: 0, net: 0 }; b.trades++; if (net > 0) b.wins++; b.net = round2(b.net + net); m.set(key, b); };
  for (const t of trades) {
    const net = netOf(t);
    gross += t.pnl; comm += t.commission; acc = round2(acc + net);
    equity.push({ t: t.exitTime, v: acc });
    if (net > 0) { wins++; gw += net; streak = 0; if (net > lw) lw = net; }
    else if (net < 0) { losses++; gl -= net; streak++; if (streak > maxStreak) maxStreak = streak; if (net < ll) ll = net; }
    if (t.stop != null && t.target != null) { const r = riskReward(t.side, t.entry, t.stop, t.target); if (r != null) { rrSum += r; rrN++; } }
    dur += Math.max(0, t.exitTime - t.entryTime);
    add(buckets.sym, t.symbol, net);
    add(buckets.sess, sessionAt(t.entryTime, cfg), net);
    add(buckets.wd, WEEKDAYS[localDow(t.entryTime, ET)], net);
    add(buckets.strat, t.strategy || 'Unassigned', net);
    const day = tradingDayStart(t.exitTime);
    const d = daily.get(day) ?? { day, net: 0, trades: 0 }; d.net = round2(d.net + net); d.trades++; daily.set(day, d);
    const local = new Date(t.exitTime + tzOffset(t.exitTime));
    const week = Math.floor((local.getTime() / 86_400_000 + 4) / 7);
    const w = weekly.get(week) ?? { week, net: 0, trades: 0 }; w.net = round2(w.net + net); w.trades++; weekly.set(week, w);
  }
  const n = trades.length, decided = wins + losses;
  const order = (m: Map<string, Bucket>) => [...m.values()].sort((a, b) => b.net - a.net);
  return {
    trades: n, wins, losses, winRate: decided ? wins / decided : null,
    gross: round2(gross), commissions: round2(comm), net: round2(gross - comm),
    avgWin: wins ? round2(gw / wins) : null, avgLoss: losses ? round2(-gl / losses) : null,
    profitFactor: gl > 0 ? gw / gl : null, expectancy: n ? round2((gross - comm) / n) : null,
    maxDrawdown: maxDrawdown(equity.map((e) => e.v)), avgRR: rrN ? rrSum / rrN : null, avgDurationMs: n ? dur / n : null,
    largestWin: round2(lw), largestLoss: round2(ll), maxConsecLosses: maxStreak,
    equity, daily: [...daily.values()].sort((a, b) => a.day - b.day), weekly: [...weekly.values()].sort((a, b) => a.week - b.week),
    bySymbol: order(buckets.sym), bySession: order(buckets.sess),
    byWeekday: WEEKDAYS.map((k) => buckets.wd.get(k)).filter((b): b is Bucket => !!b), byStrategy: order(buckets.strat),
  };
}
