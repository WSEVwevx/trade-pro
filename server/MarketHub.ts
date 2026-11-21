/**
 * MarketHub: vendor-neutral market state. Builds 1s/1m bars from trades (or accepts bar updates from
 * feeds without a trade stream), serves time- and price-based history, computes session levels and
 * analytics, validates incoming data and persists history. The provider can be swapped at runtime.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { INSTRUMENTS, SYMBOLS, type Analytics, type Bar, type Depth, type Quote, type SessionConfig, type Side, type Sym, type TfId, type Trade } from '../shared/types';
import { PriceBars, absorption, addTrade, aggregate, bookImbalance, deltaDivergence, exhaustion, newBar } from '../shared/orderflow';
import { atr } from '../shared/indicators';
import { DAY, MIN, TF_MS, computeLevels, isTimeTf, lowerBound, priceTf, tradingDayStart } from '../shared/sessions';
import type { MarketDataProvider, MarketDataSink, ResumePoint } from './providers/MarketDataProvider';

interface Store { m1: Bar[]; s1: Bar[]; d1: Bar[]; est: Bar[]; estInfo: { proxy: string; ratio: number } | null; depth?: Depth; last: number | null; lastSize: number; lastT: number; pending: Trade[] }
const MAX_M1 = 70 * 1440;
const MAX_S1 = 4 * 3600;
const blank = (): Store => ({ m1: [], s1: [], d1: [], est: [], estInfo: null, last: null, lastSize: 0, lastT: 0, pending: [] });

export class MarketHub implements MarketDataSink {
  private stores = {} as Record<Sym, Store>;
  /** Price marks for execution engines: every trade, or the latest delayed price on bar feeds (aggr 0 = unknown). */
  priceListeners: ((symbol: Sym, price: number, size: number, aggr: Side | 0) => void)[] = [];
  statusListeners: (() => void)[] = [];
  barsDirty = new Set<Sym>();
  rejected = 0;
  ready = false;
  error = '';
  /** Watchdog inputs: when the current provider was (re)started and when it last delivered anything. */
  startedAt = Date.now();
  lastData = 0;

  constructor(public provider: MarketDataProvider, private dataDir: string, public sessions: SessionConfig) {
    for (const s of SYMBOLS) this.stores[s] = blank();
  }

  private file(name: string) { return path.join(this.dataDir, `history-${this.provider.id}-${name}.json`); }

  async init(): Promise<void> {
    this.ready = false; this.error = ''; this.startedAt = Date.now(); this.lastData = 0;
    for (const s of SYMBOLS) this.stores[s] = blank();
    const now = Date.now();
    const resume: Partial<Record<Sym, ResumePoint>> = {};
    if (this.provider.resumable) {
      for (const s of SYMBOLS) {
        try {
          const bars = JSON.parse(await fs.readFile(this.file(s), 'utf8')) as Bar[];
          if (Array.isArray(bars) && bars.length && typeof bars[0].t === 'number') { this.stores[s].m1 = bars; resume[s] = { since: bars[bars.length - 1].t + MIN, lastClose: bars[bars.length - 1].c }; }
        } catch { /* no stored history yet */ }
      }
      // Resume only when every symbol has recent stored history; align all symbols to a common end.
      const minEnd = Math.min(...SYMBOLS.map((s) => resume[s]?.since ?? 0));
      if (minEnd === 0 || now - minEnd > 12 * DAY || minEnd > now) {
        for (const s of SYMBOLS) { this.stores[s].m1 = []; delete resume[s]; }
      } else {
        for (const s of SYMBOLS) {
          const st = this.stores[s];
          st.m1 = st.m1.slice(0, lowerBound(st.m1, minEnd));
          const last = st.m1[st.m1.length - 1];
          if (last) resume[s] = { since: minEnd, lastClose: last.c }; else delete resume[s];
        }
        try { const d = JSON.parse(await fs.readFile(this.file('daily'), 'utf8')) as Record<Sym, Bar[]>; for (const s of SYMBOLS) this.stores[s].d1 = d[s] ?? []; } catch { /* none */ }
      }
    }
    try {
      const fill = await this.provider.backfill(now, resume);
      for (const s of SYMBOLS) {
        const st = this.stores[s];
        st.m1 = st.m1.concat(fill[s].m1).slice(-MAX_M1);
        st.s1 = fill[s].s1.slice(-MAX_S1);
        if (fill[s].d1) st.d1 = fill[s].d1!;
        const last = st.m1[st.m1.length - 1];
        if (last) { st.last = last.c; st.lastT = last.t; }
      }
      this.ready = true;
    } catch (e) { this.error = (e as Error).message; throw e; }
    finally { this.onStatus(); }
    this.provider.start(this);
  }

  /** Last sign of life from the provider: its own heartbeat if it has one, else the last data received. */
  alive(): number { return Math.max(this.lastData, this.provider.heartbeat?.() ?? 0); }

  async use(provider: MarketDataProvider): Promise<void> {
    this.provider.stop();
    this.provider = provider;
    await this.init();
  }

  // ── Sink ───────────────────────────────────────────────────────────────
  onTrade(symbol: Sym, t: Trade): void {
    this.lastData = Date.now();
    const st = this.stores[symbol];
    const tick = INSTRUMENTS[symbol].tickSize;
    // Validation: finite positive price on the tick grid, positive size, sane timestamp, no absurd jump.
    if (!st || !Number.isFinite(t.p) || t.p <= 0 || !(t.s > 0) || !Number.isFinite(t.t) || Math.abs(t.p / tick - Math.round(t.p / tick)) > 1e-6
      || (st.last !== null && Math.abs(t.p - st.last) / st.last > 0.1)) { this.rejected++; return; }
    const pt = Math.round(t.p / tick);
    const mt = Math.floor(t.t / MIN) * MIN;
    let m = st.m1[st.m1.length - 1];
    if (!m || m.t < mt) { m = newBar(mt, t.p); st.m1.push(m); if (st.m1.length > MAX_M1 + 500) st.m1.splice(0, 500); }
    if (m.t === mt) addTrade(m, pt, t.p, t.s, t.a);
    const sec = Math.floor(t.t / 1000) * 1000;
    let s = st.s1[st.s1.length - 1];
    if (!s || s.t < sec) { s = newBar(sec, t.p); st.s1.push(s); if (st.s1.length > MAX_S1 + 500) st.s1.splice(0, 500); }
    if (s.t === sec) addTrade(s, pt, t.p, t.s, t.a);
    st.last = t.p; st.lastSize = t.s; st.lastT = t.t;
    st.pending.push(t);
    for (const l of this.priceListeners) l(symbol, t.p, t.s, t.a);
  }
  onDepth(symbol: Sym, depth: Depth): void {
    if (!depth.bids.length || !depth.asks.length || depth.bids[0][0] >= depth.asks[0][0]) { this.rejected++; return; }
    this.stores[symbol].depth = depth;
  }
  onBars(symbol: Sym, bars: Bar[], last: { price: number; t: number }): void {
    this.lastData = Date.now();
    const st = this.stores[symbol];
    const ok = bars.filter((b) => Number.isFinite(b.o) && b.l > 0 && b.h >= b.l && b.v >= 0);
    if (!st || !ok.length || !(last.price > 0)) { this.rejected++; return; }
    if (st.last !== null && Math.abs(last.price - st.last) / st.last > 0.1) { this.rejected++; return; }
    st.m1.splice(lowerBound(st.m1, ok[0].t), st.m1.length, ...ok);
    st.est = st.est.filter((b) => b.t > ok[ok.length - 1].t);
    const changed = st.last !== last.price || st.lastT !== last.t;
    st.last = last.price; st.lastT = last.t; st.lastSize = 0;
    if (changed) { this.barsDirty.add(symbol); for (const l of this.priceListeners) l(symbol, last.price, 0, 0); }
  }
  onEstimate(symbol: Sym, bars: Bar[] | null, info: { proxy: string; ratio: number }): void {
    const st = this.stores[symbol];
    const realEnd = st.m1.length ? st.m1[st.m1.length - 1].t : 0;
    const next = (bars ?? []).filter((b) => b.e === 1 && b.t > realEnd && b.l > 0 && b.h >= b.l);
    const before = st.est.length ? st.est[st.est.length - 1].c : null, after = next.length ? next[next.length - 1].c : null;
    st.est = next; st.estInfo = next.length ? info : null;
    if (before !== after) { this.barsDirty.add(symbol); if (after !== null) for (const l of this.priceListeners) l(symbol, after, 0, 0); }
  }
  onStatus(): void { for (const l of this.statusListeners) l(); }

  // ── Queries ────────────────────────────────────────────────────────────
  takePending(symbol: Sym): Trade[] { const st = this.stores[symbol]; const p = st.pending; st.pending = []; return p; }
  depthOf(symbol: Sym) { return this.stores[symbol].depth; }
  /** Best bid/ask, falling back to the last price on feeds without a book. */
  bidAsk(symbol: Sym): { bid: number; ask: number; last: number; quoted: boolean } | null {
    const st = this.stores[symbol];
    if (st.last === null) return null;
    // On a delayed feed the live estimate is the best available mark for paper execution.
    const mark = st.est.length ? st.est[st.est.length - 1].c : st.last;
    if (!st.depth) return { bid: mark, ask: mark, last: mark, quoted: false };
    return st.depth ? { bid: st.depth.bids[0][0], ask: st.depth.asks[0][0], last: st.last, quoted: true } : { bid: st.last, ask: st.last, last: st.last, quoted: false };
  }

  private daily(st: Store): Bar[] {
    const fromM1 = aggregate(st.m1, '1D', true);
    const first = fromM1.length ? fromM1[0].t : Infinity;
    // The first minute-derived day may be partial; prefer the provider's daily bar for it when one exists.
    const older = st.d1.filter((b) => b.t <= first);
    if (older.length && fromM1.length && older[older.length - 1].t === first) fromM1.shift();
    return older.concat(fromM1);
  }

  /** Stored exchange-data bars (never estimated ones) in [from, to], for journal analytics. */
  rawBars(symbol: Sym, res: '1s' | '1m' | '1d', from: number, to: number): Bar[] {
    const st = this.stores[symbol];
    const src = res === '1s' ? st.s1 : res === '1m' ? st.m1 : this.daily(st);
    const out: Bar[] = [];
    for (let i = lowerBound(src, from); i < src.length && src[i].t <= to; i++) if (!src[i].e) out.push(src[i]);
    return out;
  }

  history(symbol: Sym, tf: TfId, count: number, before?: number): { bars: Bar[]; more: boolean } {
    const st = this.stores[symbol];
    const price = priceTf(tf);
    if (price) {
      // Price-based bars are rebuilt from the finest stored bars: recent 1-second bars where the feed has them, 1-minute otherwise.
      const s1From = st.s1.length ? st.s1[0].t : Infinity;
      const from = tradingDayStart(Date.now() - 3 * DAY);
      const builder = new PriceBars(price.kind, price.n, INSTRUMENTS[symbol].tickSize);
      for (let i = lowerBound(st.m1, from); i < st.m1.length && st.m1[i].t + MIN <= s1From; i++) builder.pushBar(st.m1[i]);
      for (const b of st.s1) builder.pushBar(b);
      return { bars: builder.bars.slice(-count), more: false };
    }
    if (!isTimeTf(tf)) return { bars: [], more: false };
    if (tf === '1D' || tf === '1W') {
      let bars = this.daily(st);
      if (tf === '1W') bars = aggregate(bars, '1W', true);
      const end = before !== undefined ? lowerBound(bars, before) : bars.length;
      return { bars: bars.slice(Math.max(0, end - count), end), more: end - count > 0 };
    }
    const sub = TF_MS[tf] < MIN;
    const base = sub ? st.s1 : st.m1;
    const per = Math.max(1, Math.ceil(TF_MS[tf] / (sub ? 1000 : MIN)));
    const end = before !== undefined ? lowerBound(base, before) : base.length;
    const start = Math.max(0, end - count * per - per);
    const src = base.slice(start, end);
    let bars = tf === '1s' || tf === '1m' ? src.map((b) => ({ ...b, fp: b.fp.slice() })) : aggregate(src, tf, true);
    if (!sub && before === undefined && st.est.length && bars.length) {
      // Append the estimated minutes, merging into the last real bucket where they overlap.
      const est = (tf === '1m' ? st.est.map((b) => ({ ...b })) : aggregate(st.est, tf, false)).map((b) => ({ ...b, e: 1 as const }));
      const tail = bars[bars.length - 1];
      if (est[0].t === tail.t) { const x = est.shift()!; tail.h = Math.max(tail.h, x.h); tail.l = Math.min(tail.l, x.l); tail.c = x.c; tail.e = 1; }
      bars = bars.concat(est.filter((b) => b.t > tail.t));
    }
    if (bars.length > count) bars = bars.slice(bars.length - count);
    return { bars, more: start > 0 };
  }

  private analytics(symbol: Sym): Analytics {
    const st = this.stores[symbol];
    const tail = st.m1.slice(-80);
    const n = tail.length;
    const a: Analytics = { atr1m: null, atrRatio: null, volRatio: null, divergence: 0, absorption: 0, exhaustion: 0, bookImbalance: bookImbalance(st.depth) };
    if (n < 35) return a;
    const done = n - 2; // last completed bar
    const a14 = atr(tail, 14)[done], a5 = atr(tail, 5)[done], a30 = atr(tail, 30)[done];
    a.atr1m = Number.isFinite(a14) ? a14 : null;
    a.atrRatio = Number.isFinite(a5) && a30 > 0 ? a5 / a30 : null;
    let s = 0; for (let i = done - 20; i < done; i++) s += tail[i].v;
    a.volRatio = s > 0 ? tail[done].v / (s / 20) : null;
    if (this.provider.caps.orderFlow) { // these need measured aggressor volume
      a.divergence = deltaDivergence(tail, done, 30);
      a.absorption = absorption(tail, done);
      a.exhaustion = exhaustion(tail, done);
    }
    return a;
  }

  quote(symbol: Sym, now: number): Quote {
    const st = this.stores[symbol];
    const d = st.depth;
    const levels = computeLevels(st.m1, now, this.sessions, INSTRUMENTS[symbol].tickSize);
    // Previous-session references come from the provider's daily bars when minute history does not reach back far enough.
    const prevDaily = st.d1.filter((b) => b.t < levels.dayStart).slice(-1)[0];
    if (prevDaily && levels.prevClose == null) { levels.prevClose = prevDaily.c; levels.pdh = prevDaily.h; levels.pdl = prevDaily.l; }
    return {
      symbol, t: st.lastT, bid: d?.bids[0][0] ?? null, ask: d?.asks[0][0] ?? null, bidSize: d?.bids[0][1] ?? 0, askSize: d?.asks[0][1] ?? 0,
      last: st.last, lastSize: st.lastSize, levels, analytics: this.analytics(symbol),
      est: st.est.length && st.estInfo ? { price: st.est[st.est.length - 1].c, t: st.est[st.est.length - 1].t + MIN, proxy: st.estInfo.proxy, ratio: st.estInfo.ratio } : null,
    };
  }

  async persist(): Promise<void> {
    if (!this.provider.resumable || !this.ready) return;
    await fs.mkdir(this.dataDir, { recursive: true });
    // The in-progress minute is excluded so a restart resumes on a clean bar boundary.
    const cutoff = Math.floor(Date.now() / MIN) * MIN;
    const write = async (name: string, data: unknown) => { const tmp = this.file(name) + '.tmp'; await fs.writeFile(tmp, JSON.stringify(data)); await fs.rename(tmp, this.file(name)); };
    for (const s of SYMBOLS) { const bars = this.stores[s].m1; await write(s, bars.slice(Math.max(0, bars.length - 17 * 1440), lowerBound(bars, cutoff))); }
    await write('daily', Object.fromEntries(SYMBOLS.map((s) => [s, this.stores[s].d1])));
  }
}
