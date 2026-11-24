/**
 * Facets: every trade as categorical facts. One list drives filters, breakdowns, twins and the comparison ledger.
 * `entry: true` marks facts known at entry; only those may be used for twins and blind views.
 */
import { INSTRUMENTS } from '../types';
import { ET, localMinutes } from '../sessions';
import { SESSION_LABEL, dowName, rollInfo } from './spec';
import type { MarketContext } from './context';
import { EVENTS, newsKnown } from './events';
import { note, type Notes, type Trade } from './doc';
import type { TradeCore } from './model';

export interface FacetDef { key: string; label: string; group: 'instrument' | 'time' | 'market' | 'sequence' | 'mine'; entry: boolean; tested: boolean; order?: string[] }
export const FACETS: FacetDef[] = [
  { key: 'symbol', label: 'Instrument', group: 'instrument', entry: true, tested: true },
  { key: 'root', label: 'Index', group: 'instrument', entry: true, tested: true },
  { key: 'kind', label: 'Contract kind', group: 'instrument', entry: true, tested: true, order: ['full', 'micro'] },
  { key: 'contract', label: 'Contract', group: 'instrument', entry: true, tested: false },
  { key: 'account', label: 'Account', group: 'instrument', entry: true, tested: false },
  { key: 'prov', label: 'Source', group: 'instrument', entry: true, tested: false },
  { key: 'side', label: 'Direction', group: 'instrument', entry: true, tested: true, order: ['long', 'short'] },
  { key: 'size', label: 'Size', group: 'instrument', entry: true, tested: true, order: ['1', '2–3', '4–9', '10+'] },
  { key: 'hours', label: 'RTH or ETH', group: 'time', entry: true, tested: true, order: ['RTH', 'ETH'] },
  { key: 'session', label: 'Session', group: 'time', entry: true, tested: true, order: Object.values(SESSION_LABEL) },
  { key: 'time30', label: 'Half hour (ET)', group: 'time', entry: true, tested: true },
  { key: 'dow', label: 'Weekday', group: 'time', entry: true, tested: true, order: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] },
  { key: 'roll', label: 'Roll week', group: 'time', entry: true, tested: true, order: ['roll week', 'other'] },
  { key: 'newsDay', label: 'News day', group: 'time', entry: true, tested: true },
  { key: 'news', label: 'Near news (±15 min)', group: 'time', entry: true, tested: true, order: ['near news', 'clear'] },
  { key: 'gap', label: 'Opening gap', group: 'market', entry: true, tested: true, order: ['gap up', 'gap down', 'flat open', 'before open'] },
  { key: 'onInventory', label: 'Overnight inventory', group: 'market', entry: true, tested: true, order: ['long', 'short', 'neutral'] },
  { key: 'or30', label: 'vs opening range (30 min)', group: 'market', entry: true, tested: true, order: ['above', 'inside', 'below', 'not formed'] },
  { key: 'ib', label: 'vs initial balance', group: 'market', entry: true, tested: true, order: ['above', 'inside', 'below', 'not formed'] },
  { key: 'withVwap', label: 'vs session VWAP', group: 'market', entry: true, tested: true, order: ['with VWAP', 'against VWAP'] },
  { key: 'priorValue', label: 'vs prior value (est.)', group: 'market', entry: true, tested: true, order: ['above', 'inside', 'below'] },
  { key: 'nearLevel', label: 'Within 8 ticks of a level', group: 'market', entry: true, tested: true, order: ['yes', 'no'] },
  { key: 'intermarket', label: 'NQ and ES, 15 min', group: 'market', entry: true, tested: true, order: ['agreeing', 'diverging'] },
  { key: 'volRegime', label: 'Range so far vs ATR', group: 'market', entry: true, tested: true, order: ['quiet', 'normal', 'expanded'] },
  { key: 'tradeNo', label: 'Trade of the day', group: 'sequence', entry: true, tested: true, order: ['1st', '2nd', '3rd', '4th–5th', '6th+'] },
  { key: 'after', label: 'After', group: 'sequence', entry: true, tested: true, order: ['first of day', 'a win', 'a loss', '2+ losses', 'a scratch'] },
  { key: 'dayState', label: 'Day so far', group: 'sequence', entry: true, tested: true, order: ['flat', 'up', 'down'] },
  { key: 'setup', label: 'Setup', group: 'mine', entry: true, tested: true },
  { key: 'planned', label: 'Stop known', group: 'mine', entry: true, tested: false, order: ['yes', 'no'] },
  { key: 'mistake', label: 'Mistake', group: 'mine', entry: false, tested: false },
  { key: 'emotion', label: 'Emotion', group: 'mine', entry: false, tested: false },
  { key: 'tag', label: 'Tag', group: 'mine', entry: false, tested: false },
  { key: 'hold', label: 'Holding time', group: 'mine', entry: false, tested: false, order: ['<1 min', '1–5 min', '5–15 min', '15–60 min', '>1 h'] },
  { key: 'outcome', label: 'Outcome', group: 'mine', entry: false, tested: false, order: ['win', 'loss', 'breakeven'] },
];
export const FACET_BY_KEY = Object.fromEntries(FACETS.map((f) => [f.key, f])) as Record<string, FacetDef>;
export const TESTED = FACETS.filter((f) => f.tested).map((f) => f.key);
export type FacetRow = Record<string, string | string[] | null>;

const bucket = (x: number, edges: [number, string][], last: string) => { for (const [e, v] of edges) if (x < e) return v; return last; };
/** Regular trading hours by the clock and the calendar, not by liquidity. */
export const hoursOf = (t: Pick<TradeCore, 'session'>): 'RTH' | 'ETH' => (['open', 'morning', 'lunch', 'afternoon', 'close'].includes(t.session) ? 'RTH' : 'ETH');

/** Market facets from a context built only from bars complete at entry. */
export function marketFacets(c: MarketContext, t: Pick<TradeCore, 'side' | 'symbol'>): Record<string, string> {
  const v: Record<string, string> = {}, atr = c.volatility.atr20;
  if (c.gap) { const thr = atr ? 0.1 * atr : 8 * INSTRUMENTS[t.symbol].tickSize; v.gap = c.gap.vsClose > thr ? 'gap up' : c.gap.vsClose < -thr ? 'gap down' : 'flat open'; }
  else if (['asia', 'london', 'preRth'].includes(c.session)) v.gap = 'before open';
  if (c.overnight?.inventory) v.onInventory = c.overnight.inventory;
  if (['open', 'morning', 'lunch', 'afternoon', 'close', 'postClose'].includes(c.session)) { v.or30 = c.ranges.or30?.position ?? 'not formed'; v.ib = c.ranges.ib?.position ?? 'not formed'; }
  if (c.vwap?.distSd != null) v.withVwap = (t.side > 0) === (c.vwap.distPts >= 0) ? 'with VWAP' : 'against VWAP';
  if (c.profile.vsPriorValue) v.priorValue = c.profile.vsPriorValue;
  const lv = c.levels.all.filter((l) => l.name !== 'Round number');
  if (lv.length) v.nearLevel = lv.some((l) => Math.abs(l.distTicks) <= 8) ? 'yes' : 'no';
  if (c.intermarket) v.intermarket = c.intermarket.confirm15 ? 'agreeing' : 'diverging';
  if (c.volatility.rangeVsAtr != null) v.volRegime = bucket(c.volatility.rangeVsAtr, [[0.5, 'quiet'], [1, 'normal']], 'expanded');
  return v;
}

/** Facet rows aligned with `trades` (must be all trades of the accounts in view, so sequence facts are right). */
/** Snapshots never change in place, so the last answer for the same trades and notes is reused. */
const memo = new WeakMap<Trade[], { notes: Notes; rows: FacetRow[] }>();
export function facetsOf(trades: Trade[], notes: Notes): FacetRow[] {
  const hit = memo.get(trades);
  if (hit && hit.notes === notes) return hit.rows;
  const rows = facetRows(trades, notes);
  memo.set(trades, { notes, rows });
  return rows;
}
function facetRows(trades: Trade[], notes: Notes): FacetRow[] {
  const order = trades.map((_, i) => i).sort((a, b) => trades[a].entryTime - trades[b].entryTime || (trades[a].id < trades[b].id ? -1 : 1));
  const runs = new Map<string, { n: number; closed: Trade[] }>();
  const seq: { no: number; after: string; day: string }[] = new Array(trades.length);
  for (const i of order) {
    const t = trades[i], k = t.account + '|' + t.tradingDate, r = runs.get(k) ?? { n: 0, closed: [] };
    runs.set(k, r);
    // Only trades already closed at this entry were known.
    const done = r.closed.filter((c) => c.exitTime <= t.entryTime).sort((a, b) => a.exitTime - b.exitTime);
    const last = done[done.length - 1];
    let losses = 0; for (let j = done.length - 1; j >= 0 && done[j].outcome === 'loss'; j--) losses++;
    const pnl = done.reduce((a, c) => a + c.net, 0), band = INSTRUMENTS[t.symbol].tickValue * 2;
    seq[i] = { no: r.n + 1, after: !last ? 'first of day' : last.outcome === 'win' ? 'a win' : last.outcome === 'breakeven' ? 'a scratch' : losses >= 2 ? '2+ losses' : 'a loss', day: Math.abs(pnl) <= band ? 'flat' : pnl > 0 ? 'up' : 'down' };
    r.n++; r.closed.push(t);
  }
  let e = 0;
  const near: (string | null)[] = new Array(trades.length), newsDay: (string | null)[] = new Array(trades.length);
  for (const i of order) {
    const t = trades[i];
    if (!newsKnown(t.tradingDate)) { near[i] = null; newsDay[i] = null; continue; }
    while (e < EVENTS.length && EVENTS[e].t < t.entryTime - 900_000) e++;
    near[i] = e < EVENTS.length && Math.abs(EVENTS[e].t - t.entryTime) <= 900_000 ? 'near news' : 'clear';
    newsDay[i] = NEWS_DAYS.get(t.tradingDate) ?? 'no release';
  }
  return trades.map((t, i): FacetRow => {
    const inst = INSTRUMENTS[t.symbol], m = Math.floor(localMinutes(t.entryTime, ET) / 30) * 30, s = seq[i];
    return {
      symbol: t.symbol, root: inst.root, kind: inst.micro ? 'micro' : 'full', contract: t.contract, account: t.account, prov: t.prov,
      side: t.side > 0 ? 'long' : 'short', size: bucket(t.maxPos, [[2, '1'], [4, '2–3'], [10, '4–9']], '10+'),
      hours: hoursOf(t), session: SESSION_LABEL[t.session], time30: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, dow: dowName(t.entryTime),
      roll: rollInfo(t.symbol, t.entryTime).inRollWeek ? 'roll week' : 'other', newsDay: newsDay[i], news: near[i],
      gap: null, onInventory: null, or30: null, ib: null, withVwap: null, priorValue: null, nearLevel: null, intermarket: null, volRegime: null, ...t.cx,
      tradeNo: bucket(s.no, [[2, '1st'], [3, '2nd'], [4, '3rd'], [6, '4th–5th']], '6th+'), after: s.after, dayState: s.day,
      setup: note(notes, t.id, 'setup', '') || null, planned: t.risk.source === 'stop' || t.risk.source === 'typed' ? 'yes' : 'no',
      mistake: note<string[]>(notes, t.id, 'mistake', []), emotion: note(notes, t.id, 'emotion', '') || null, tag: note<string[]>(notes, t.id, 'tags', []),
      hold: bucket((t.exitTime - t.entryTime) / 60_000, [[1, '<1 min'], [5, '1–5 min'], [15, '5–15 min'], [60, '15–60 min']], '>1 h'), outcome: t.outcome,
    };
  });
}
const NEWS_DAYS = new Map<string, string>();
for (const ev of EVENTS) NEWS_DAYS.set(ev.date, NEWS_DAYS.has(ev.date) ? `${NEWS_DAYS.get(ev.date)} + ${ev.title}` : ev.title);

/** Distinct values of a facet in display order. */
export function facetValues(key: string, rows: FacetRow[]): { value: string; n: number }[] {
  const c = new Map<string, number>();
  for (const r of rows) { const v = r[key]; for (const x of Array.isArray(v) ? v : v ? [v] : []) c.set(x, (c.get(x) ?? 0) + 1); }
  const order = FACET_BY_KEY[key]?.order ?? [];
  return [...c].map(([value, n]) => ({ value, n })).sort((a, b) => {
    const ia = order.indexOf(a.value), ib = order.indexOf(b.value);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return key === 'time30' ? a.value.localeCompare(b.value) : b.n - a.n || a.value.localeCompare(b.value);
  });
}
