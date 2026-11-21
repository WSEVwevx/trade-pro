/**
 * Facets: every trade described as categorical dimensions. The same facets drive the journal's filters,
 * breakdowns and the insight engine, so "what you can filter by" and "what gets tested" never drift apart.
 * Context facets come only from the frozen as-of-entry context; a trade without context gets "n/a".
 */
import { INSTRUMENTS } from '../types';
import { SESSION_LABEL } from './spec';
import type { JournalTradeV2 } from './schema';

export const NA = 'n/a';

export interface FacetDef { key: string; label: string; group: 'trade' | 'time' | 'context' | 'behaviour' | 'notes'; order?: string[] }

export const FACETS: FacetDef[] = [
  { key: 'symbol', label: 'Instrument', group: 'trade' },
  { key: 'root', label: 'Index (NQ/ES)', group: 'trade' },
  { key: 'contract', label: 'Contract', group: 'trade' },
  { key: 'account', label: 'Account', group: 'trade' },
  { key: 'side', label: 'Direction', group: 'trade', order: ['long', 'short'] },
  { key: 'size', label: 'Size (contracts)', group: 'trade', order: ['1', '2–3', '4–9', '10+'] },
  { key: 'hold', label: 'Holding time', group: 'trade', order: ['<1m', '1–5m', '5–15m', '15–60m', '>1h'] },
  { key: 'outcome', label: 'Outcome', group: 'trade', order: ['win', 'loss', 'breakeven'] },
  { key: 'hasStop', label: 'Stop at entry', group: 'trade', order: ['yes', 'no'] },
  { key: 'source', label: 'Source', group: 'trade' },
  { key: 'session', label: 'Session', group: 'time', order: Object.values(SESSION_LABEL) },
  { key: 'time30', label: 'Time of day (30m)', group: 'time' },
  { key: 'dow', label: 'Weekday', group: 'time', order: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] },
  { key: 'rollWeek', label: 'Roll week', group: 'time', order: ['yes', 'no'] },
  { key: 'gap', label: 'Opening gap', group: 'context', order: ['gap up', 'gap down', 'flat open', 'before open'] },
  { key: 'gapFilled', label: 'Gap filled at entry', group: 'context', order: ['yes', 'no'] },
  { key: 'onInventory', label: 'Overnight inventory', group: 'context', order: ['long', 'short', 'neutral'] },
  { key: 'or30', label: 'vs 30m opening range', group: 'context', order: ['above', 'inside', 'below', 'not formed'] },
  { key: 'ib', label: 'vs initial balance', group: 'context', order: ['above', 'inside', 'below', 'not formed'] },
  { key: 'dayType', label: 'Day type (provisional)', group: 'context' },
  { key: 'vwap', label: 'vs session VWAP', group: 'context', order: ['> +2σ', '+1σ…+2σ', '0…+1σ', '−1σ…0', '−2σ…−1σ', '< −2σ'] },
  { key: 'withVwap', label: 'Trade vs VWAP', group: 'context', order: ['with VWAP', 'against VWAP'] },
  { key: 'priorValue', label: 'vs prior-day value', group: 'context', order: ['above', 'inside', 'below'] },
  { key: 'nearLevel', label: 'Near key level (≤8 ticks)', group: 'context', order: ['yes', 'no'] },
  { key: 'intermarket', label: 'NQ/ES 15m', group: 'context', order: ['confirming', 'diverging'] },
  { key: 'withRS', label: 'Trade vs relative strength', group: 'context', order: ['with strength', 'against strength'] },
  { key: 'volRegime', label: 'Range so far vs ATR', group: 'context', order: ['quiet (<50%)', 'normal (50–100%)', 'expanded (>100%)'] },
  { key: 'news', label: 'High-impact news ±15m', group: 'context', order: ['near news', 'clean'] },
  { key: 'tradeNo', label: 'Trade # of the day', group: 'behaviour', order: ['1st', '2nd', '3rd', '4th–5th', '6th+'] },
  { key: 'after', label: 'Previous trade', group: 'behaviour', order: ['first of day', 'after win', 'after loss', 'after 2+ losses', 'after breakeven'] },
  { key: 'dayState', label: 'Day P&L before trade', group: 'behaviour', order: ['flat', 'up', 'down'] },
  { key: 'setup', label: 'Setup', group: 'notes' },
  { key: 'grade', label: 'Execution grade', group: 'notes', order: ['1', '2', '3', '4', '5', 'ungraded'] },
  { key: 'tag', label: 'Tag', group: 'notes' },
];
export const FACET_BY_KEY = Object.fromEntries(FACETS.map((f) => [f.key, f])) as Record<string, FacetDef>;

const bucket = <T>(x: number, edges: [number, T][], last: T) => { for (const [e, v] of edges) if (x < e) return v; return last; };

/**
 * Facet values for every trade (same order as input, which must be all trades so that the sequence facets
 * — trade number, previous trade, day state — are computed per account and trading day correctly).
 * 'tag' is multi-valued and returned separately.
 */
export function facetsOf(trades: JournalTradeV2[]): { values: Record<string, string>[]; tags: string[][] } {
  const order = trades.map((t, i) => i).sort((a, b) => trades[a].entryTime - trades[b].entryTime);
  const seq = new Map<number, { no: number; after: string; day: string }>();
  const runs = new Map<string, { n: number; pnl: number; losses: number; last: string | null }>();
  for (const i of order) {
    const t = trades[i], k = t.account + '|' + t.tradingDate;
    const r = runs.get(k) ?? { n: 0, pnl: 0, losses: 0, last: null };
    const after = r.last == null ? 'first of day' : r.last === 'win' ? 'after win' : r.last === 'breakeven' ? 'after breakeven' : r.losses >= 2 ? 'after 2+ losses' : 'after loss';
    const band = INSTRUMENTS[t.symbol].tickValue * 2;
    seq.set(i, { no: r.n + 1, after, day: Math.abs(r.pnl) <= band ? 'flat' : r.pnl > 0 ? 'up' : 'down' });
    r.n++; r.pnl += t.net; r.last = t.outcome; r.losses = t.outcome === 'loss' ? r.losses + 1 : t.outcome === 'win' ? 0 : r.losses;
    runs.set(k, r);
  }
  const values = trades.map((t, i) => {
    const c = t.context, s = seq.get(i)!;
    const v: Record<string, string> = {
      symbol: t.symbol, root: INSTRUMENTS[t.symbol].root, contract: t.contract, account: t.account,
      side: t.side > 0 ? 'long' : 'short',
      size: bucket(t.qty, [[2, '1'], [4, '2–3'], [10, '4–9']], '10+'),
      hold: bucket((t.exitTime - t.entryTime) / 60_000, [[1, '<1m'], [5, '1–5m'], [15, '5–15m'], [60, '15–60m']], '>1h'),
      outcome: t.outcome, hasStop: t.risk.source === 'stop' ? 'yes' : 'no', source: t.source,
      session: SESSION_LABEL[t.session], time30: c ? c.timeBucket.replace(/:(15|45)$/, (m) => (m === ':15' ? ':00' : ':30')) : NA,
      dow: c?.dow ?? NA, rollWeek: c ? (c.rollWeek ? 'yes' : 'no') : NA,
      tradeNo: bucket(s.no, [[2, '1st'], [3, '2nd'], [4, '3rd'], [6, '4th–5th']], '6th+'), after: s.after, dayState: s.day,
      setup: t.annotation.setup || 'no setup', grade: t.annotation.grade ? String(t.annotation.grade) : 'ungraded',
      gap: NA, gapFilled: NA, onInventory: NA, or30: NA, ib: NA, dayType: NA, vwap: NA, withVwap: NA, priorValue: NA, nearLevel: NA, intermarket: NA, withRS: NA, volRegime: NA, news: NA,
    };
    if (c) {
      const atr = c.volatility.atr20;
      if (c.gap) { const thr = atr ? 0.1 * atr : 8 * INSTRUMENTS[t.symbol].tickSize; v.gap = c.gap.vsClose > thr ? 'gap up' : c.gap.vsClose < -thr ? 'gap down' : 'flat open'; v.gapFilled = c.gap.filled ? 'yes' : 'no'; }
      else if (c.session === 'asia' || c.session === 'london' || c.session === 'preRth') v.gap = 'before open';
      if (c.overnight?.inventory) v.onInventory = c.overnight.inventory;
      const rthStarted = c.gap !== null || ['open', 'morning', 'lunch', 'afternoon', 'close', 'postClose'].includes(c.session);
      if (rthStarted) { v.or30 = c.ranges.or30?.position ?? 'not formed'; v.ib = c.ranges.ib?.position ?? 'not formed'; }
      if (c.dayType) v.dayType = c.dayType.label;
      if (c.vwap?.distSd != null) {
        const z = c.vwap.distSd;
        v.vwap = bucket(z, [[-2, '< −2σ'], [-1, '−2σ…−1σ'], [0, '−1σ…0'], [1, '0…+1σ'], [2, '+1σ…+2σ']], '> +2σ');
        v.withVwap = (t.side > 0) === (c.vwap.distPts >= 0) ? 'with VWAP' : 'against VWAP';
      }
      if (c.profile.vsPriorValue) v.priorValue = c.profile.vsPriorValue;
      const lv = c.levels.all.filter((l) => l.name !== 'Round number');
      if (lv.length) v.nearLevel = lv.some((l) => Math.abs(l.distTicks) <= 8) ? 'yes' : 'no';
      if (c.intermarket) { v.intermarket = c.intermarket.confirm15 ? 'confirming' : 'diverging'; v.withRS = (t.side > 0) === (c.intermarket.rs15 >= 0) ? 'with strength' : 'against strength'; }
      if (c.volatility.rangeVsAtr != null) v.volRegime = bucket(c.volatility.rangeVsAtr, [[0.5, 'quiet (<50%)'], [1, 'normal (50–100%)']], 'expanded (>100%)');
      v.news = c.calendar.within15 ? 'near news' : 'clean';
    }
    return v;
  });
  return { values, tags: trades.map((t) => t.annotation.tags) };
}

/** Distinct values of a facet in display order (known order first, then by frequency). */
export function facetValues(key: string, values: Record<string, string>[], tags?: string[][]): string[] {
  const counts = new Map<string, number>();
  if (key === 'tag') for (const ts of tags ?? []) for (const x of ts) counts.set(x, (counts.get(x) ?? 0) + 1);
  else for (const v of values) counts.set(v[key], (counts.get(v[key]) ?? 0) + 1);
  const order = FACET_BY_KEY[key]?.order ?? [];
  return [...counts.keys()].sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    if (a === NA) return 1; if (b === NA) return -1;
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return key === 'time30' ? a.localeCompare(b) : counts.get(b)! - counts.get(a)!;
  });
}
