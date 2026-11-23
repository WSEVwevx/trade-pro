/**
 * Imported minute bars: evidence, kept only for dates I traded and the session before each (for prior-day levels).
 * Stored in ticks, per instrument and trading date. Nothing is fetched from the internet.
 */
import { INSTRUMENTS, SYMBOLS, isSym, type Bar, type Sym } from '../types';
import { DAY, MIN, lowerBound, tradingDayStart } from '../sessions';
import { daySchedule, tradingDate } from './spec';
import { parseCsv, parseNum, parseTime, detectDateOrder } from './importer';
import { buildContext } from './context';
import { EVENTS } from './events';
import { excursion, type TradeCore } from './model';
import { marketFacets } from './facets';
import type { Evidence, EvidenceFn, Held } from './doc';
import type { MarketContext } from './context';

/** One day of bars, flat: [minute offset from 18:00 ET, o, h, l, c (in ticks), v] × n. */
export interface BarDay { src: string; b: number[] }
export interface BarsDoc { schemaVersion: 1; sets: { id: string; at: number; file: string; symbol: Sym; bars: number }[]; days: Partial<Record<Sym, Record<string, BarDay>>> }
export const emptyBars = (): BarsDoc => ({ schemaVersion: 1, sets: [], days: {} });
export function loadBars(raw: unknown): BarsDoc {
  const r = raw as Partial<BarsDoc> | null;
  if (!r || typeof r !== 'object' || r.schemaVersion !== 1 || typeof r.days !== 'object') return emptyBars();
  return { schemaVersion: 1, sets: Array.isArray(r.sets) ? r.sets : [], days: r.days ?? {} };
}

/** The trading date before this one that had a session. */
export function priorDate(date: string): string {
  let t = Date.parse(date + 'T12:00:00Z');
  for (let i = 0; i < 10; i++) { t -= DAY; const d = new Date(t).toISOString().slice(0, 10); if (daySchedule(d).kind !== 'closed') return d; }
  return date;
}
export function packDay(bars: Bar[], sym: Sym, start: number): number[] {
  const k = INSTRUMENTS[sym].tickSize, out: number[] = [];
  for (const b of bars) out.push(Math.round((b.t - start) / MIN), Math.round(b.o / k), Math.round(b.h / k), Math.round(b.l / k), Math.round(b.c / k), b.v);
  return out;
}
/** Start of a trading date (18:00 ET the evening before). */
export const dateStart = (date: string) => tradingDayStart(daySchedule(date).close - 60_000);
export function unpackDay(d: BarDay | undefined, sym: Sym, date: string): Bar[] {
  if (!d) return [];
  const k = INSTRUMENTS[sym].tickSize, start = dateStart(date), out: Bar[] = [];
  for (let i = 0; i + 5 < d.b.length; i += 6) out.push({ t: start + d.b[i] * MIN, o: d.b[i + 1] * k, h: d.b[i + 2] * k, l: d.b[i + 3] * k, c: d.b[i + 4] * k, v: d.b[i + 5] });
  return out;
}

export interface BarsImport { symbol: Sym | null; rows: number; bars: Bar[]; errors: { row: number; issue: string }[]; warnings: string[] }
const pick = (header: string[], names: string[]) => { const n = header.map((h) => h.toLowerCase().replace(/[^a-z]/g, '')); for (const w of names) { const i = n.indexOf(w); if (i >= 0) return i; } return -1; };
/** Minute bars from a CSV export (time,open,high,low,close[,volume]; separate date and time columns are fine). */
export function parseBars(text: string, opts: { tz: string; symbol?: Sym; file?: string }): BarsImport {
  // NinjaTrader's export has no header: "20251105 093000;6000.25;…".
  const nt = /^\d{8} \d{6}[;,]/.test(text.trimStart());
  const { header, rows } = parseCsv(nt ? 'time;open;high;low;close;volume\n' + text.replace(/^(\d{4})(\d{2})(\d{2}) (\d{2})(\d{2})(\d{2})/gm, '$1-$2-$3 $4:$5:$6') : text);
  const guess = (opts.file ?? '').toUpperCase().match(/(?:^|[^A-Z])(MNQ|MES|NQ|ES)(?![A-Z]{3})/)?.[1];
  const symbol = opts.symbol ?? (isSym(guess) ? guess : null);
  const out: BarsImport = { symbol, rows: rows.length, bars: [], errors: [], warnings: [] };
  const ti = pick(header, ['time', 'datetime', 'timestamp', 'date']), di = pick(header, ['date']), tm = pick(header, ['time']);
  const split = di >= 0 && tm >= 0 && di !== tm;
  const o = pick(header, ['open', 'o']), h = pick(header, ['high', 'h']), l = pick(header, ['low', 'l']), c = pick(header, ['close', 'last', 'c']), v = pick(header, ['volume', 'vol', 'v']);
  if (ti < 0 || o < 0 || h < 0 || l < 0 || c < 0) { out.warnings.push('No time, open, high, low and close columns were found.'); return out; }
  if (!symbol) out.warnings.push('The instrument is not in the file name: choose it.');
  const tick = symbol ? INSTRUMENTS[symbol].tickSize : 0.25;
  const when = (r: string[]) => (split ? `${r[di]} ${r[tm]}` : r[ti] ?? '');
  const order = detectDateOrder(rows.slice(0, 5000).map(when)).order;
  const err = (i: number, issue: string) => { if (out.errors.length < 100) out.errors.push({ row: i + 2, issue }); };
  const seen = new Map<number, Bar>();
  rows.forEach((r, i) => {
    const t = parseTime(when(r), opts.tz, order);
    if (t === null) return err(i, `time not understood: "${when(r).slice(0, 40)}"`);
    const p = [o, h, l, c].map((k) => parseNum(r[k] ?? '')) as (number | null)[];
    if (p.some((x) => x === null || x <= 0)) return err(i, 'a price is missing');
    const [po, ph, pl, pc] = p as number[];
    if (ph < Math.max(po, pc) - 1e-9 || pl > Math.min(po, pc) + 1e-9) return err(i, 'high and low do not contain open and close');
    if ([po, ph, pl, pc].some((x) => Math.abs(x / tick - Math.round(x / tick)) > 1e-6)) return err(i, `a price is not on the ${tick} grid`);
    if (t % MIN !== 0) return err(i, 'not a whole minute: export 1-minute bars');
    seen.set(t, { t, o: po, h: ph, l: pl, c: pc, v: Math.max(0, parseNum(r[v] ?? '') ?? 0) });
  });
  out.bars = [...seen.values()].sort((a, b) => a.t - b.t);
  const gaps = out.bars.slice(1, 400).map((b, i) => b.t - out.bars[i].t).sort((a, b) => a - b), med = gaps[Math.floor(gaps.length / 2)];
  if (med && med !== MIN) { out.warnings.push(`These look like ${med / MIN}-minute bars. Only 1-minute bars are used.`); out.bars = []; }
  return out;
}

/** Keep the bars of traded dates and the session before each. First import of a day wins; a different one is reported. */
export function addBars(doc: BarsDoc, imp: { symbol: Sym; bars: Bar[]; id: string; at: number; file: string }, traded: Set<string>): { doc: BarsDoc; kept: number; days: number; ignored: number; conflicts: string[] } {
  const want = new Set(traded);
  for (const d of traded) want.add(priorDate(d));
  const by = new Map<string, Bar[]>();
  let ignored = 0;
  for (const b of imp.bars) { const d = tradingDate(b.t); if (!want.has(d)) { ignored++; continue; } const l = by.get(d); if (l) l.push(b); else by.set(d, [b]); }
  const cur = { ...(doc.days[imp.symbol] ?? {}) };
  const conflicts: string[] = [];
  let kept = 0, days = 0;
  for (const [d, bars] of [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const packed = packDay(bars, imp.symbol, dateStart(d)), old = cur[d];
    if (old) {
      if (old.b.length >= packed.length || !isSubset(old.b, packed)) { if (!isSubset(packed, old.b)) conflicts.push(d); continue; }
    }
    cur[d] = { src: imp.id, b: packed }; kept += bars.length; days++;
  }
  if (!days) return { doc, kept, days, ignored, conflicts };
  return { doc: { ...doc, sets: [...doc.sets, { id: imp.id, at: imp.at, file: imp.file, symbol: imp.symbol, bars: kept }], days: { ...doc.days, [imp.symbol]: cur } }, kept, days, ignored, conflicts };
}
/** Every bar of `a` is in `b`, unchanged. */
function isSubset(a: number[], b: number[]): boolean {
  const m = new Map<number, string>();
  for (let i = 0; i < b.length; i += 6) m.set(b[i], b.slice(i + 1, i + 6).join());
  for (let i = 0; i < a.length; i += 6) if (m.get(a[i]) !== a.slice(i + 1, i + 6).join()) return false;
  return true;
}

// ── Reading bars back ──────────────────────────────────────────────────────
export class BarStore {
  private cache = new Map<string, Bar[]>();
  constructor(readonly doc: BarsDoc) {}
  day(sym: Sym, date: string): Bar[] {
    const k = sym + date, hit = this.cache.get(k);
    if (hit) return hit;
    const b = unpackDay(this.doc.days[sym]?.[date], sym, date);
    if (this.cache.size > 60) this.cache.clear();
    this.cache.set(k, b);
    return b;
  }
  /** The date and its prior session, in order. */
  around(sym: Sym, date: string): Bar[] { return [...this.day(sym, priorDate(date)), ...this.day(sym, date)]; }
  has(sym: Sym, date: string) { return !!this.doc.days[sym]?.[date]; }
  /** Own bars, else the full-size or micro sibling's (same index; used for context and replay only, and labelled). */
  source(sym: Sym, date: string): { sym: Sym; proxy: boolean } | null {
    if (this.has(sym, date)) return { sym, proxy: false };
    const sib = SYMBOLS.find((s) => s !== sym && INSTRUMENTS[s].root === INSTRUMENTS[sym].root && this.has(s, date));
    return sib ? { sym: sib, proxy: true } : null;
  }
  context(t: Pick<TradeCore, 'symbol' | 'tradingDate' | 'entryTime' | 'entryAvg'>): MarketContext | null {
    const s = this.source(t.symbol, t.tradingDate);
    if (!s) return null;
    const m1 = this.around(s.sym, t.tradingDate);
    const day = this.day(s.sym, t.tradingDate);
    if (!day.length || day[0].t > t.entryTime) return null;
    const other = INSTRUMENTS[t.symbol].root === 'NQ' ? (['ES', 'MES'] as Sym[]) : (['NQ', 'MNQ'] as Sym[]), o = other.find((x) => this.has(x, t.tradingDate));
    return buildContext({ symbol: t.symbol, asOf: t.entryTime, price: t.entryAvg, m1, daily: [], other: o ? { symbol: o, m1: this.around(o, t.tradingDate) } : undefined, events: EVENTS.map((e) => ({ t: e.t, title: e.title, impact: e.impact })), source: { feed: s.proxy ? `imported ${s.sym} bars (proxy)` : 'imported bars', simulated: false } });
  }
}

/** Minutes of [from, to] that have a bar. */
function coverage(bars: Bar[], from: number, to: number): number {
  const a = Math.floor(from / MIN) * MIN, n = Math.floor(to / MIN) - Math.floor(from / MIN) + 1;
  let k = 0;
  for (let i = lowerBound(bars, a); i < bars.length && bars[i].t <= to; i++) k++;
  return k / n;
}

/**
 * COUNTERFACTUAL: the planned bracket, left alone from entry until stop, target or the end of the session. A bar that
 * touches both is read both ways. The entry minute is unknown inside, so its touches count as ambiguous. Costs are
 * the trade's own.
 */
export function heldBracket(t: TradeCore, stop: number, target: number, bars: Bar[], sessionEnd: number): Held | null {
  const risk = t.side * (t.entryAvg - stop), gain = t.side * (target - t.entryAvg);
  if (!(risk > 0) || !(gain > 0)) return null;
  const pv = INSTRUMENTS[t.symbol].pointValue, cost = t.costs / (risk * pv * t.qty);
  const win = gain / risk - cost, loss = -1 - cost;
  const start = Math.floor(t.entryTime / MIN) * MIN;
  let last: Bar | null = null, expect = start;
  for (let i = lowerBound(bars, start); i < bars.length && bars[i].t < sessionEnd; i++) {
    const b = bars[i];
    if (b.t - expect > 5 * MIN) return null; // a hole in the data: unknown
    expect = b.t + MIN; last = b;
    const hitS = t.side > 0 ? b.l <= stop : b.h >= stop, hitT = t.side > 0 ? b.h >= target : b.l <= target;
    if (b.t === start && (hitS || hitT)) {
      // Either may have happened before the entry: not decisive, but it may also have ended the trade.
      const rest = heldBracket({ ...t, entryTime: b.t + MIN }, stop, target, bars, sessionEnd);
      const ends = [hitS ? loss : null, hitT ? win : null, rest?.lo ?? null, rest?.hi ?? null].filter((x): x is number => x !== null);
      return { lo: Math.min(...ends), hi: Math.max(...ends), ambiguous: true };
    }
    if (hitS && hitT) return { lo: loss, hi: win, ambiguous: true };
    if (hitS) return { lo: loss, hi: loss, ambiguous: false };
    if (hitT) return { lo: win, hi: win, ambiguous: false };
  }
  if (!last || last.t < sessionEnd - 10 * MIN) return null; // bars end before the session does: unknown
  const r = (t.side * (last.c - t.entryAvg)) / risk - cost;
  return { lo: r, hi: r, ambiguous: false };
}

/** Bar-dependent facts of a trade. Own bars only for prices; a sibling's bars only for context. */
export function evidenceFrom(store: BarStore): EvidenceFn {
  return (t, stop, target): Evidence | null => {
    const ctx = store.context(t);
    const own = store.has(t.symbol, t.tradingDate) ? store.day(t.symbol, t.tradingDate) : null;
    if (!ctx && !own) return null;
    let exc: Evidence['exc'] = null, held: Held | null = null, path: number[] | null = null;
    if (own && coverage(own, t.entryTime, t.exitTime) >= 0.95 && fillsAgree(t, own)) {
      exc = excursion(t, [], own, { stop, target });
      path = pathOf(t, own);
      if (stop !== null && target !== null) held = heldBracket(t, stop, target, own, daySchedule(t.tradingDate).close);
    }
    return { exc, held, cx: ctx ? marketFacets(ctx, t) : null, path };
  };
}
/**
 * The fills must sit inside the bars around them (five minutes either side, for scaled entries, and two ticks of
 * slack). If they do not, the bars belong to another contract month, time zone or market, and nothing measured from
 * them can be trusted. Minutes with no bars prove nothing either way.
 */
export function fillsAgree(t: Pick<TradeCore, 'entryTime' | 'exitTime' | 'entryAvg' | 'exitAvg'>, bars: Bar[], slack = 0.5): boolean {
  for (const [at, px] of [[t.entryTime, t.entryAvg], [t.exitTime, t.exitAvg]] as const) {
    let lo = Infinity, hi = -Infinity;
    for (let i = lowerBound(bars, at - 5 * MIN); i < bars.length && bars[i].t <= at + 5 * MIN; i++) { lo = Math.min(lo, bars[i].l); hi = Math.max(hi, bars[i].h); }
    if (lo <= hi && (px < lo - slack || px > hi + slack)) return false;
  }
  return true;
}
/** Favourable points at 12 even steps, from closes of completed bars; ends at the exit. */
export function pathOf(t: TradeCore, bars: Bar[], steps = 12): number[] {
  const out = [0];
  for (let k = 1; k < steps; k++) {
    const at = t.entryTime + ((t.exitTime - t.entryTime) * k) / steps, i = lowerBound(bars, at - MIN + 1) - 1;
    const b = bars[i];
    out.push(b && b.t >= t.entryTime - MIN ? Math.round(t.side * (b.c - t.entryAvg) * 100) / 100 : out[k - 1]);
  }
  out.push(Math.round(t.side * (t.exitAvg - t.entryAvg) * 100) / 100);
  return out;
}
