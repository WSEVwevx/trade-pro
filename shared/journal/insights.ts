/**
 * Insight engine. Tests every facet value (and setup × context pairs) for a difference in expectancy
 * against the rest of your trades, then controls the false-discovery rate across *everything tested*
 * with Benjamini–Hochberg. Only survivors are called insights; the rest are "explore" material.
 *
 * Each result also reports: a bootstrap CI for the group's mean, stability (same direction in the older
 * 70% and the most recent 30% of trades), recency (last 60 trading days vs all-time) and impact
 * (effect × how often the situation occurs per month).
 */
import { bootstrapMean, type Interval } from './metrics';
import { bhAdjust, moments, welch } from './stats';
import { FACET_BY_KEY, NA } from './facets';
import type { JournalTradeV2 } from './schema';

export interface InsightRow { id: string; t: number; date: string; y: number; facets: Record<string, string | string[]> }

export interface InsightOpts {
  unit: 'R' | '$';
  /** Minimum trades in the group AND in its comparison group. */
  minN?: number;
  /** FDR level for Benjamini–Hochberg. */
  fdr?: number;
  /** Facet whose values are paired with every context facet (compared within that value). */
  pairBase?: string;
  pairWith?: string[];
  /** Facets never tested (e.g. the outcome itself). */
  exclude?: string[];
  recentDays?: number;
  seed?: number;
}

export type Stability = 'stable' | 'unstable' | 'insufficient';
export interface InsightResult {
  id: string; facet: string; value: string; within?: { facet: string; value: string };
  n: number; mean: number; ci: Interval | null;
  baseline: { n: number; mean: number };
  effect: number; p: number; q: number; discovery: boolean;
  stability: { status: Stability; older: { n: number; effect: number } | null; recent: { n: number; effect: number } | null };
  recency: { n: number; effect: number | null; decaying: boolean };
  perMonth: number; impact: number;
  ids: string[];
  sentence: string;
}
export interface InsightReport {
  unit: 'R' | '$'; fdr: number; minN: number; months: number;
  baseline: { n: number; mean: number };
  tested: number;
  discoveries: InsightResult[];
  explore: InsightResult[];
  /** Groups with too few trades to test. */
  untested: { facet: string; value: string; n: number }[];
}

const DAY = 86_400_000;
const has = (f: string | string[] | undefined, v: string) => (Array.isArray(f) ? f.includes(v) : f === v);
const fmt = (x: number, unit: 'R' | '$') => (unit === 'R' ? `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}R` : `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(0)}`);
const label = (k: string) => FACET_BY_KEY[k]?.label ?? k;

export function findInsights(rows: InsightRow[], opts: InsightOpts): InsightReport {
  const minN = opts.minN ?? 15, fdr = opts.fdr ?? 0.1, unit = opts.unit, recentDays = opts.recentDays ?? 60;
  const exclude = new Set(opts.exclude ?? []);
  const sorted = [...rows].sort((a, b) => a.t - b.t);
  const all = moments(sorted.map((r) => r.y));
  const empty: InsightReport = { unit, fdr, minN, months: 0, baseline: { n: all.n, mean: all.mean }, tested: 0, discoveries: [], explore: [], untested: [] };
  if (sorted.length < 2 * minN) return empty;
  const months = Math.max(1, (sorted[sorted.length - 1].t - sorted[0].t) / (30.44 * DAY));
  const cut = sorted[Math.floor(sorted.length * 0.7)].t;
  const dates = [...new Set(sorted.map((r) => r.date))].sort();
  const recentFrom = dates[Math.max(0, dates.length - recentDays)];

  // Candidate groups: [facet, value, member predicate, comparison universe]
  interface Cand { facet: string; value: string; within?: { facet: string; value: string }; inGroup: (r: InsightRow) => boolean; universe: InsightRow[] }
  const cands: Cand[] = [];
  const keys = new Set<string>(); for (const r of sorted) for (const k of Object.keys(r.facets)) if (!exclude.has(k)) keys.add(k);
  const valuesOf = (k: string, rs: InsightRow[]) => { const s = new Set<string>(); for (const r of rs) { const f = r.facets[k]; if (Array.isArray(f)) f.forEach((x) => s.add(x)); else if (f != null) s.add(f); } s.delete(NA); return [...s]; };
  for (const k of keys) for (const v of valuesOf(k, sorted)) cands.push({ facet: k, value: v, inGroup: (r) => has(r.facets[k], v), universe: sorted });
  if (opts.pairBase) {
    for (const base of valuesOf(opts.pairBase, sorted)) {
      const uni = sorted.filter((r) => has(r.facets[opts.pairBase!], base));
      if (uni.length < 2 * minN) continue;
      for (const k of opts.pairWith ?? []) {
        if (k === opts.pairBase || exclude.has(k)) continue;
        // Compare only among trades of this base value that have a known value for k.
        const known = uni.filter((r) => r.facets[k] != null && r.facets[k] !== NA);
        for (const v of valuesOf(k, known)) cands.push({ facet: k, value: v, within: { facet: opts.pairBase, value: base }, inGroup: (r) => has(r.facets[k], v), universe: known });
      }
    }
  }

  const results: InsightResult[] = [];
  const untested: InsightReport['untested'] = [];
  const ys = new Map<InsightResult, number[]>();
  for (const c of cands) {
    const g: InsightRow[] = [], rest: InsightRow[] = [];
    for (const r of c.universe) (c.inGroup(r) ? g : rest).push(r);
    if (g.length < minN || rest.length < minN) { if (!c.within) untested.push({ facet: c.facet, value: c.value, n: g.length }); continue; }
    const mg = moments(g.map((r) => r.y)), mr = moments(rest.map((r) => r.y));
    const w = welch(mg, mr);
    if (!Number.isFinite(w.p)) continue;
    const split = (pred: (r: InsightRow) => boolean) => {
      const a = g.filter(pred), b = rest.filter(pred);
      return a.length >= 5 && b.length >= 5 ? { n: a.length, effect: moments(a.map((r) => r.y)).mean - moments(b.map((r) => r.y)).mean } : null;
    };
    const older = split((r) => r.t < cut), recent = split((r) => r.t >= cut);
    const status: Stability = !older || !recent ? 'insufficient' : Math.sign(older.effect) === Math.sign(w.diff) && Math.sign(recent.effect) === Math.sign(w.diff) ? 'stable' : 'unstable';
    const rec = split((r) => r.date >= recentFrom);
    const recN = g.filter((r) => r.date >= recentFrom).length;
    const decaying = !!rec && (Math.sign(rec.effect) !== Math.sign(w.diff) || Math.abs(rec.effect) < 0.5 * Math.abs(w.diff));
    const perMonth = g.length / months;
    results.push({
      id: (c.within ? `${c.within.facet}=${c.within.value}|` : '') + `${c.facet}=${c.value}`,
      facet: c.facet, value: c.value, within: c.within,
      n: g.length, mean: mg.mean, ci: null,
      baseline: { n: rest.length, mean: mr.mean }, effect: w.diff, p: w.p, q: NaN, discovery: false,
      stability: { status, older, recent }, recency: { n: recN, effect: rec?.effect ?? null, decaying },
      perMonth, impact: w.diff * perMonth, ids: g.map((r) => r.id), sentence: '',
    });
    ys.set(results[results.length - 1], g.map((r) => r.y));
  }
  const qs = bhAdjust(results.map((r) => r.p));
  results.forEach((r, i) => {
    r.q = qs[i]; r.discovery = r.q <= fdr;
    const who = r.within ? `${r.within.value} trades where ${label(r.facet).toLowerCase()} is “${r.value}”` : `${label(r.facet)}: “${r.value}”`;
    const vs = r.within ? `other ${r.within.value} trades` : 'your other trades';
    const money = Math.abs(r.impact) >= 0.05 ? (r.effect > 0 ? ` Worth about ${fmt(r.impact, unit)} a month at your current frequency.` : ` Costing you about ${fmt(-r.impact, unit).slice(1)} a month.`) : '';
    r.sentence = `${who} — ${fmt(r.mean, unit)} per trade vs ${fmt(r.baseline.mean, unit)} on ${vs} (n=${r.n}).${money}`;
  });
  const byImpact = (a: InsightResult, b: InsightResult) => Math.abs(b.impact) - Math.abs(a.impact);
  const discoveries = results.filter((r) => r.discovery).sort(byImpact);
  const explore = results.filter((r) => !r.discovery).sort((a, b) => a.p - b.p);
  // Bootstrap CIs (deterministic seeds) for what the UI shows first: all discoveries and the top of explore.
  let seed = opts.seed ?? 11;
  for (const r of [...discoveries, ...explore.slice(0, 40)]) r.ci = bootstrapMean(ys.get(r)!, 1000, seed++);
  return {
    unit, fdr, minN, months, baseline: { n: all.n, mean: all.mean }, tested: results.length,
    discoveries, explore,
    untested: untested.sort((a, b) => b.n - a.n),
  };
}

/**
 * Never tested: the result itself (outcome), labels written after the fact (grade, tags), holding time
 * (decided by the outcome: stop-outs are short), and identifiers that are not situations.
 */
export const NOT_TESTED = ['outcome', 'source', 'contract', 'grade', 'tag', 'hold'];
/** Context facets paired with each setup. */
export const PAIR_WITH = ['session', 'gap', 'or30', 'ib', 'vwap', 'withVwap', 'priorValue', 'onInventory', 'intermarket', 'withRS', 'volRegime', 'news', 'dayType', 'side'];

/** Build rows from journal trades. R mode uses only trades with R; $ mode uses net P&L. */
export function rowsFromTrades(trades: JournalTradeV2[], facets: Record<string, string>[], tags: string[][], unit: 'R' | '$'): InsightRow[] {
  const out: InsightRow[] = [];
  trades.forEach((t, i) => {
    const y = unit === 'R' ? t.risk.r : t.net;
    if (y == null || !Number.isFinite(y)) return;
    out.push({ id: t.id, t: t.entryTime, date: t.tradingDate, y, facets: { ...facets[i], tag: tags[i] } });
  });
  return out;
}
