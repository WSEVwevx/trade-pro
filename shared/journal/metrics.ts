/**
 * Journal statistics with sample sizes and 95% intervals. Pure and deterministic
 * (the bootstrap uses a seeded generator). Definitions: docs/METRICS.md.
 */
import { round2 } from '../types';
import type { Outcome } from './model';

export const EARLY_SIGNAL_N = 15;
const Z95 = 1.959963984540054;

export interface Interval { value: number; lo: number | null; hi: number | null; n: number }

/** Wilson score interval for a proportion. */
export function wilson(successes: number, n: number, z = Z95): Interval | null {
  if (n <= 0) return null;
  const p = successes / n, z2 = z * z, den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return { value: p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half), n };
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Percentile-bootstrap 95% interval for the mean. n < 2 → no interval. */
export function bootstrapMean(xs: number[], resamples = 2000, seed = 1): Interval | null {
  const n = xs.length;
  if (!n) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  if (n < 2) return { value: mean, lo: null, hi: null, n };
  const r = rng(seed), means = new Float64Array(resamples);
  for (let i = 0; i < resamples; i++) { let s = 0; for (let j = 0; j < n; j++) s += xs[Math.floor(r() * n)]; means[i] = s / n; }
  means.sort();
  const q = (p: number) => means[Math.min(resamples - 1, Math.max(0, Math.round(p * (resamples - 1))))];
  return { value: mean, lo: q(0.025), hi: q(0.975), n };
}

export interface StatTrade { net: number; r: number | null; outcome: Outcome; exitTime: number; tradingDate: string; costs: number; gross: number }

export interface Summary {
  n: number; wins: number; losses: number; breakevens: number;
  /** Excludes breakevens. */
  winRate: Interval | null;
  /** Mean net $ per trade, all trades including breakevens. */
  expectancy: Interval | null;
  /** Mean R over trades that have R (n is reported separately). */
  expectancyR: Interval | null;
  /** gross wins / |gross losses| on net P&L. 'no-losses' when there are wins and no losses. */
  profitFactor: number | 'no-losses' | null;
  avgWin: number | null; avgLoss: number | null;
  gross: number; costs: number; net: number;
  maxDrawdown: number;
  /** Max drawdown as a fraction of peak account equity; needs a starting balance. */
  maxDrawdownPct: number | null;
  bestDay: { date: string; net: number } | null; worstDay: { date: string; net: number } | null;
  longestWinStreak: number; longestLossStreak: number; currentStreak: { kind: 'win' | 'loss'; length: number } | null;
  earlySignal: boolean;
}

/**
 * Summary over trades in exit-time order. Breakevens are excluded from win rate and do not break or
 * extend win/loss streaks; they are included in expectancy and equity.
 */
export function summarize(input: StatTrade[], opts: { startBalance?: number; seed?: number; resamples?: number } = {}): Summary {
  const trades = [...input].sort((a, b) => a.exitTime - b.exitTime);
  let wins = 0, losses = 0, be = 0, gw = 0, gl = 0, gross = 0, costs = 0;
  let eq = 0, peak = 0, dd = 0, ddPct = 0;
  const start = opts.startBalance;
  let ws = 0, ls = 0, maxW = 0, maxL = 0, cur: Summary['currentStreak'] = null;
  const days = new Map<string, number>();
  for (const t of trades) {
    gross += t.gross; costs += t.costs;
    eq += t.net;
    if (eq > peak) peak = eq;
    dd = Math.max(dd, peak - eq);
    if (start != null && start + peak > 0) ddPct = Math.max(ddPct, (peak - eq) / (start + peak));
    days.set(t.tradingDate, round2((days.get(t.tradingDate) ?? 0) + t.net));
    if (t.outcome === 'win') { wins++; gw += t.net; ws++; ls = 0; maxW = Math.max(maxW, ws); cur = { kind: 'win', length: ws }; }
    else if (t.outcome === 'loss') { losses++; gl += -t.net; ls++; ws = 0; maxL = Math.max(maxL, ls); cur = { kind: 'loss', length: ls }; }
    else be++;
  }
  const n = trades.length;
  const dayList = [...days.entries()].map(([date, net]) => ({ date, net }));
  const rs = trades.map((t) => t.r).filter((r): r is number => r != null && Number.isFinite(r));
  const seed = opts.seed ?? 1, resamples = opts.resamples ?? 2000;
  return {
    n, wins, losses, breakevens: be,
    winRate: wilson(wins, wins + losses),
    expectancy: bootstrapMean(trades.map((t) => t.net), resamples, seed),
    expectancyR: bootstrapMean(rs, resamples, seed + 1),
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? 'no-losses' : null,
    avgWin: wins ? round2(gw / wins) : null, avgLoss: losses ? round2(-gl / losses) : null,
    gross: round2(gross), costs: round2(costs), net: round2(gross - costs),
    maxDrawdown: round2(dd), maxDrawdownPct: start != null ? ddPct : null,
    bestDay: dayList.length ? dayList.reduce((a, b) => (b.net > a.net ? b : a)) : null,
    worstDay: dayList.length ? dayList.reduce((a, b) => (b.net < a.net ? b : a)) : null,
    longestWinStreak: maxW, longestLossStreak: maxL, currentStreak: cur,
    earlySignal: n < EARLY_SIGNAL_N,
  };
}
