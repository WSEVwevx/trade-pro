/**
 * What-if simulator (HYPOTHETICAL). Replays your real trades in entry order under rules you choose and
 * reports what would have remained. It never invents trades: it can only remove ones you took.
 * Day-level rules (stop after N losses, max trades, max daily loss) are evaluated on the *kept* trades,
 * because the rule would have stopped you before the later trades happened.
 *
 * Overfitting check: rules picked by looking at your results always look good on those same results.
 * The holdout compares the improvement on the older 70% of trades with the most recent 30%.
 */
import type { JournalTradeV2 } from './schema';

export interface WhatIfRules {
  /** Keep only these setups (empty/undefined = all). */
  onlySetups?: string[];
  /** Skip trades whose facet value is in the list, e.g. { session: ['Lunch'] }. */
  skip?: Record<string, string[]>;
  skipNearNews?: boolean;
  maxTradesPerDay?: number | null;
  stopAfterLosses?: number | null;
  maxDailyLoss?: number | null;
}

export interface SimStats { n: number; net: number; expectancy: number | null; expectancyR: number | null; rN: number; winRate: number | null; maxDrawdown: number; perMonth: number }
export interface WhatIfResult {
  actual: SimStats; hypothetical: SimStats;
  keptIds: string[];
  removed: { byFilter: number; byDayRule: number };
  equity: { actual: number[]; hypothetical: number[] };
  holdout: { older: { actualExp: number | null; hypoExp: number | null; n: number }; recent: { actualExp: number | null; hypoExp: number | null; n: number }; verdict: 'holds' | 'fails' | 'too-few' };
  warnings: string[];
}

function stats(ts: JournalTradeV2[], months: number): SimStats {
  let net = 0, peak = 0, eq = 0, dd = 0, w = 0, l = 0, rs = 0, rn = 0;
  for (const t of ts) {
    net += t.net; eq += t.net; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
    if (t.outcome === 'win') w++; else if (t.outcome === 'loss') l++;
    if (t.risk.r != null) { rs += t.risk.r; rn++; }
  }
  return { n: ts.length, net: Math.round(net * 100) / 100, expectancy: ts.length ? net / ts.length : null, expectancyR: rn ? rs / rn : null, rN: rn, winRate: w + l ? w / (w + l) : null, maxDrawdown: Math.round(dd * 100) / 100, perMonth: net / months };
}

/**
 * @param trades all trades (any order)
 * @param facets facet values index-aligned with `trades`
 */
export function simulate(trades: JournalTradeV2[], facets: Record<string, string>[], rules: WhatIfRules): WhatIfResult {
  const order = trades.map((_, i) => i).sort((a, b) => trades[a].entryTime - trades[b].entryTime);
  const sorted = order.map((i) => trades[i]);
  const first = sorted[0]?.entryTime ?? 0, last = sorted[sorted.length - 1]?.exitTime ?? 0;
  const months = Math.max(1, (last - first) / (30.44 * 86_400_000));
  const only = rules.onlySetups?.length ? new Set(rules.onlySetups) : null;
  const skip = Object.entries(rules.skip ?? {}).filter(([, v]) => v.length).map(([k, v]) => [k, new Set(v)] as const);
  const day = new Map<string, { n: number; losses: number; net: number; stopped: boolean }>();
  const kept = new Set<string>();
  let byFilter = 0, byDayRule = 0;
  for (const i of order) {
    const t = trades[i], f = facets[i];
    const passes = (!only || only.has(t.annotation.setup)) && skip.every(([k, s]) => !s.has(f[k])) && !(rules.skipNearNews && f.news === 'near news');
    if (!passes) { byFilter++; continue; }
    const key = t.account + '|' + t.tradingDate;
    const d = day.get(key) ?? { n: 0, losses: 0, net: 0, stopped: false };
    if (d.stopped) { byDayRule++; continue; }
    kept.add(t.id);
    d.n++; d.net += t.net; if (t.outcome === 'loss') d.losses++;
    if ((rules.maxTradesPerDay && d.n >= rules.maxTradesPerDay) || (rules.stopAfterLosses && d.losses >= rules.stopAfterLosses) || (rules.maxDailyLoss && d.net <= -rules.maxDailyLoss)) d.stopped = true;
    day.set(key, d);
  }
  const hypo = sorted.filter((t) => kept.has(t.id));
  // Both curves are indexed by your actual trades, so they line up: removed trades leave the hypothetical flat.
  const curve = (keep: (t: JournalTradeV2) => boolean) => { let e = 0; return [0, ...sorted.map((t) => (e += keep(t) ? t.net : 0))]; };
  // Holdout: same rule, evaluated separately on the older 70% and the recent 30%.
  const cut = sorted.length ? sorted[Math.floor(sorted.length * 0.7)]?.entryTime ?? Infinity : Infinity;
  const seg = (pred: (t: JournalTradeV2) => boolean) => {
    const a = sorted.filter(pred), h = a.filter((t) => kept.has(t.id));
    return { actualExp: a.length ? a.reduce((s, t) => s + t.net, 0) / a.length : null, hypoExp: h.length ? h.reduce((s, t) => s + t.net, 0) / h.length : null, n: a.length };
  };
  const older = seg((t) => t.entryTime < cut), recent = seg((t) => t.entryTime >= cut);
  const gain = (s: typeof older) => (s.actualExp == null || s.hypoExp == null ? null : s.hypoExp - s.actualExp);
  const go = gain(older), gr = gain(recent);
  const verdict = older.n < 20 || recent.n < 10 || go == null || gr == null ? 'too-few' : go > 0 && gr <= 0 ? 'fails' : 'holds';
  const warnings = ['Hypothetical: built only by removing trades you actually took. Real behaviour under these rules would differ (you might take other trades instead).'];
  if (only || skip.length) warnings.push('Filters chosen after looking at your own results always look better on those results. Trust the holdout check, not the headline number.');
  if (verdict === 'fails') warnings.push('The rule improved your older trades but not your recent ones — likely overfitting or an edge that has faded.');
  if (hypo.length < 15) warnings.push(`Only ${hypo.length} trades would remain — too few to judge.`);
  return {
    actual: stats(sorted, months), hypothetical: stats(hypo, months), keptIds: [...kept],
    removed: { byFilter, byDayRule }, equity: { actual: curve(() => true), hypothetical: curve((t) => kept.has(t.id)) },
    holdout: { older, recent, verdict }, warnings,
  };
}
