/**
 * Order-flow primitives. Everything here is derived from trade prints carrying a
 * measured aggressor side. Functions marked "estimated" are heuristics, not exchange data.
 */
import type { Bar, Depth, Side, TimeTf } from './types';
import { bucketStart } from './sessions';

export const newBar = (t: number, p: number): Bar => ({ t, o: p, h: p, l: p, c: p, v: 0, bv: 0, av: 0, n: 0, fp: [] });

export function addTrade(b: Bar, tick: number, price: number, size: number, aggr: Side): void {
  if (b.n === 0) { b.o = b.h = b.l = price; }
  if (price > b.h) b.h = price;
  if (price < b.l) b.l = price;
  b.c = price; b.v += size; b.n++;
  if (aggr > 0) b.av += size; else b.bv += size;
  const fp = b.fp;
  for (let i = 0; i < fp.length; i += 3) {
    if (fp[i] === tick) { if (aggr > 0) fp[i + 2] += size; else fp[i + 1] += size; return; }
  }
  fp.push(tick, aggr > 0 ? 0 : size, aggr > 0 ? size : 0);
}

/** Aggregate ascending bars into a higher timeframe. Footprints are merged exactly. */
export function aggregate(bars: Bar[], tf: TimeTf, withFp = true, volMult = 1): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null;
  let map: Map<number, [number, number]> | null = null;
  const flush = () => {
    if (cur && map) {
      const keys = [...map.keys()].sort((a, b) => a - b);
      const fp: number[] = new Array(keys.length * 3);
      keys.forEach((k, i) => { const e = map!.get(k)!; fp[i * 3] = k; fp[i * 3 + 1] = e[0] * volMult; fp[i * 3 + 2] = e[1] * volMult; });
      cur.fp = fp;
    }
  };
  for (const b of bars) {
    const t = bucketStart(b.t, tf);
    if (!cur || cur.t !== t) {
      flush();
      cur = { t, o: b.o, h: b.h, l: b.l, c: b.c, v: 0, bv: 0, av: 0, n: 0, fp: [] };
      map = withFp ? new Map() : null;
      out.push(cur);
    }
    if (b.h > cur.h) cur.h = b.h;
    if (b.l < cur.l) cur.l = b.l;
    cur.c = b.c; cur.v += b.v * volMult; cur.bv += b.bv * volMult; cur.av += b.av * volMult; cur.n += b.n;
    if (map) for (let i = 0; i < b.fp.length; i += 3) {
      const e = map.get(b.fp[i]);
      if (e) { e[0] += b.fp[i + 1]; e[1] += b.fp[i + 2]; } else map.set(b.fp[i], [b.fp[i + 1], b.fp[i + 2]]);
    }
  }
  flush();
  return out;
}

export function heikinAshi(bars: Bar[]): Bar[] {
  const out: Bar[] = new Array(bars.length);
  let po = 0, pc = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const c = (b.o + b.h + b.l + b.c) / 4;
    const o = i === 0 ? (b.o + b.c) / 2 : (po + pc) / 2;
    out[i] = { ...b, o, c, h: Math.max(b.h, o, c), l: Math.min(b.l, o, c) };
    po = o; pc = c;
  }
  return out;
}

/** Cumulative volume delta; resets whenever `resetAt(i)` is true. */
export function cumulativeDelta(bars: Bar[], resetAt?: (i: number) => boolean): number[] {
  const out = new Array<number>(bars.length);
  let acc = 0;
  for (let i = 0; i < bars.length; i++) { if (resetAt?.(i)) acc = 0; acc += bars[i].av - bars[i].bv; out[i] = acc; }
  return out;
}

// ── Volume profile ─────────────────────────────────────────────────────────
export interface ProfileRow { tick: number; bid: number; ask: number; vol: number }
export interface Profile {
  rows: ProfileRow[]; total: number; maxVol: number; rowTicks: number;
  pocTick: number; vahTick: number; valTick: number;
  /** True when some bars had no volume-at-price and their volume was spread evenly across the bar's range. */
  estimated: boolean;
  /** Calculated from the distribution shape, not exchange data. */
  hvn: number[]; lvn: number[];
}

export function buildProfile(bars: Bar[], from: number, to: number, rowTicks = 1, vaPct = 0.7, tickSize = 0.25): Profile {
  const map = new Map<number, ProfileRow>();
  let lo = Infinity, hi = -Infinity, estimated = false;
  const row = (raw: number) => {
    const tick = Math.floor(raw / rowTicks) * rowTicks;
    let r = map.get(tick);
    if (!r) { r = { tick, bid: 0, ask: 0, vol: 0 }; map.set(tick, r); if (tick < lo) lo = tick; if (tick > hi) hi = tick; }
    return r;
  };
  for (let i = Math.max(0, from); i < Math.min(bars.length, to); i++) {
    const b = bars[i], fp = b.fp;
    if (!fp.length && b.v > 0) {
      // OHLCV-only bar: no measured volume-at-price, so spread volume evenly over the range (an estimate).
      estimated = true;
      const a = Math.round(b.l / tickSize), z = Math.round(b.h / tickSize), per = b.v / (z - a + 1);
      for (let t = a; t <= z; t++) row(t).vol += per;
      continue;
    }
    for (let k = 0; k < fp.length; k += 3) { const r = row(fp[k]); r.bid += fp[k + 1]; r.ask += fp[k + 2]; r.vol += fp[k + 1] + fp[k + 2]; }
  }
  const rows: ProfileRow[] = [];
  if (map.size) for (let t = lo; t <= hi; t += rowTicks) rows.push(map.get(t) ?? { tick: t, bid: 0, ask: 0, vol: 0 });
  const p = finishProfile(rows, rowTicks, vaPct);
  p.estimated = estimated;
  return p;
}

export function finishProfile(rows: ProfileRow[], rowTicks: number, vaPct = 0.7): Profile {
  let total = 0, maxVol = 0, poc = 0;
  rows.forEach((r, i) => { total += r.vol; if (r.vol > maxVol) { maxVol = r.vol; poc = i; } });
  if (!rows.length || total === 0) return { rows, total: 0, maxVol: 0, rowTicks, pocTick: 0, vahTick: 0, valTick: 0, hvn: [], lvn: [], estimated: false };
  // Value area: expand from the POC, each step taking the larger of the next two rows above/below.
  let lo = poc, hi = poc, acc = rows[poc].vol;
  const target = total * vaPct;
  while (acc < target && (lo > 0 || hi < rows.length - 1)) {
    const up = (rows[hi + 1]?.vol ?? 0) + (rows[hi + 2]?.vol ?? 0);
    const dn = (rows[lo - 1]?.vol ?? 0) + (rows[lo - 2]?.vol ?? 0);
    if (hi >= rows.length - 1 || (lo > 0 && dn > up)) { acc += dn; lo = Math.max(0, lo - 2); }
    else { acc += up; hi = Math.min(rows.length - 1, hi + 2); }
  }
  // Nodes: local extrema of a 5-row smoothed distribution.
  const sm = rows.map((_, i) => { let s = 0, n = 0; for (let k = -2; k <= 2; k++) if (rows[i + k]) { s += rows[i + k].vol; n++; } return s / n; });
  const mean = total / rows.length;
  const hvn: number[] = [], lvn: number[] = [];
  const w = Math.max(3, Math.round(rows.length / 24));
  for (let i = w; i < rows.length - w; i++) {
    let isMax = true, isMin = true;
    for (let k = 1; k <= w; k++) { if (sm[i - k] > sm[i] || sm[i + k] > sm[i]) isMax = false; if (sm[i - k] < sm[i] || sm[i + k] < sm[i]) isMin = false; }
    if (isMax && sm[i] > mean * 1.25) hvn.push(rows[i].tick);
    if (isMin && sm[i] < mean * 0.6) lvn.push(rows[i].tick);
  }
  return { rows, total, maxVol, rowTicks, pocTick: rows[poc].tick, vahTick: rows[hi].tick, valTick: rows[lo].tick, hvn, lvn, estimated: false };
}

// ── Footprint ──────────────────────────────────────────────────────────────
export interface FootprintCell { tick: number; bid: number; ask: number; imb: -1 | 0 | 1; stacked: boolean }
export interface Footprint { cells: FootprintCell[]; pocTick: number; maxVol: number; delta: number }

/**
 * Diagonal imbalance: ask volume at a price vs bid volume one row below (and vice versa).
 * A cell is imbalanced when the ratio ≥ `ratio` and its own volume ≥ `minVol`.
 * `stacked` marks runs of ≥ 3 consecutive imbalances on the same side.
 */
export function footprint(bar: Bar, rowTicks = 1, ratio = 3, minVol = 10): Footprint {
  const map = new Map<number, FootprintCell>();
  for (let k = 0; k < bar.fp.length; k += 3) {
    const tick = Math.floor(bar.fp[k] / rowTicks) * rowTicks;
    let c = map.get(tick);
    if (!c) { c = { tick, bid: 0, ask: 0, imb: 0, stacked: false }; map.set(tick, c); }
    c.bid += bar.fp[k + 1]; c.ask += bar.fp[k + 2];
  }
  const cells = [...map.values()].sort((a, b) => a.tick - b.tick);
  let maxVol = 0, pocTick = cells[0]?.tick ?? 0;
  for (const c of cells) {
    const below = map.get(c.tick - rowTicks), above = map.get(c.tick + rowTicks);
    if (below && c.ask >= minVol && c.ask >= ratio * Math.max(below.bid, 1)) c.imb = 1;
    else if (above && c.bid >= minVol && c.bid >= ratio * Math.max(above.ask, 1)) c.imb = -1;
    if (c.bid + c.ask > maxVol) { maxVol = c.bid + c.ask; pocTick = c.tick; }
  }
  for (let i = 0; i < cells.length;) {
    let j = i;
    while (j + 1 < cells.length && cells[j + 1].imb === cells[i].imb && cells[j + 1].tick - cells[j].tick === rowTicks) j++;
    if (cells[i].imb !== 0 && j - i + 1 >= 3) for (let k = i; k <= j; k++) cells[k].stacked = true;
    i = j + 1;
  }
  return { cells, pocTick, maxVol, delta: bar.av - bar.bv };
}

// ── Estimated analytics (heuristics; always label as calculated) ───────────
function avgVol(bars: Bar[], i: number, look: number): number {
  let s = 0, n = 0;
  for (let k = Math.max(0, i - look); k < i; k++) { s += bars[k].v; n++; }
  return n ? s / n : 0;
}

/**
 * Absorption (estimated): heavy one-sided aggression that failed to move price.
 * +1 = selling absorbed (bullish), -1 = buying absorbed (bearish).
 */
export function absorption(bars: Bar[], i: number, look = 20): -1 | 0 | 1 {
  const b = bars[i];
  if (!b || i < 5) return 0;
  const avg = avgVol(bars, i, look);
  if (avg <= 0 || b.v < 1.5 * avg) return 0;
  const delta = b.av - b.bv, rng = b.h - b.l;
  if (Math.abs(delta) < 0.15 * b.v || rng <= 0) return 0;
  const pos = (b.c - b.l) / rng;
  if (delta < 0 && pos >= 0.55) return 1;
  if (delta > 0 && pos <= 0.45) return -1;
  return 0;
}

/**
 * Exhaustion (estimated): a new swing extreme printed on fading volume and fading aggression.
 * -1 = buyers exhausted at a high, +1 = sellers exhausted at a low.
 */
export function exhaustion(bars: Bar[], i: number, look = 10): -1 | 0 | 1 {
  const b = bars[i];
  if (!b || i < look + 1) return 0;
  const avg = avgVol(bars, i, look);
  if (avg <= 0 || b.v > 0.65 * avg) return 0;
  let hi = -Infinity, lo = Infinity;
  for (let k = i - look; k < i; k++) { if (bars[k].h > hi) hi = bars[k].h; if (bars[k].l < lo) lo = bars[k].l; }
  const delta = b.av - b.bv;
  if (b.h > hi && delta <= 0) return -1;
  if (b.l < lo && delta >= 0) return 1;
  return 0;
}

/**
 * Delta divergence (calculated): price makes a higher high while cumulative delta makes a lower high (-1, bearish),
 * or price makes a lower low while cumulative delta makes a higher low (+1, bullish). Compares two halves of the lookback.
 */
export function deltaDivergence(bars: Bar[], end: number, look = 30): -1 | 0 | 1 {
  if (end - look < 0) return 0;
  const half = look >> 1;
  let cvd = 0;
  let h1 = -Infinity, h2 = -Infinity, l1 = Infinity, l2 = Infinity, ch1 = -Infinity, ch2 = -Infinity, cl1 = Infinity, cl2 = Infinity;
  for (let k = end - look + 1; k <= end; k++) {
    const b = bars[k]; cvd += b.av - b.bv;
    if (k <= end - half) { if (b.h > h1) h1 = b.h; if (b.l < l1) l1 = b.l; if (cvd > ch1) ch1 = cvd; if (cvd < cl1) cl1 = cvd; }
    else { if (b.h > h2) h2 = b.h; if (b.l < l2) l2 = b.l; if (cvd > ch2) ch2 = cvd; if (cvd < cl2) cl2 = cvd; }
  }
  if (h2 > h1 && ch2 < ch1) return -1;
  if (l2 < l1 && cl2 > cl1) return 1;
  return 0;
}

/** Order-book imbalance in [-1, 1] over the displayed levels: (bid − ask) / (bid + ask). */
export function bookImbalance(d: Depth | undefined, levels = 10): number | null {
  if (!d) return null;
  let b = 0, a = 0;
  for (let i = 0; i < Math.min(levels, d.bids.length); i++) b += d.bids[i][1];
  for (let i = 0; i < Math.min(levels, d.asks.length); i++) a += d.asks[i][1];
  return a + b > 0 ? (b - a) / (a + b) : null;
}

// ── Price-based bars (tick / range / Renko) ────────────────────────────────
/**
 * Incremental builder for non-time-based bars.
 *  T<n>: a bar closes after n trades.   R<n>: a bar never spans more than n ticks.
 *  K<n>: Renko — a brick prints when price travels n ticks beyond the last brick (2n to reverse).
 * The last element of `bars` is always the bar still forming.
 */
export class PriceBars {
  bars: Bar[] = [];
  private base = NaN; // Renko: close tick of the last completed brick
  private dir = 0;
  constructor(readonly kind: 'T' | 'R' | 'K', readonly n: number, readonly tickSize: number) {}

  /** Rebuild builder state from previously built bars so live trades can continue the series. */
  static resume(kind: 'T' | 'R' | 'K', n: number, tickSize: number, bars: Bar[]): PriceBars {
    const b = new PriceBars(kind, n, tickSize);
    b.bars = bars;
    if (kind === 'K' && bars.length) {
      const prev = bars[bars.length - 2];
      if (prev) { b.base = Math.round(prev.c / tickSize); b.dir = Math.sign(prev.c - prev.o); }
      else b.base = Math.round(bars[0].o / tickSize);
    }
    return b;
  }

  private open(t: number, price: number): Bar {
    const last = this.bars[this.bars.length - 1];
    const bar = newBar(last && t <= last.t ? last.t + 1 : t, price);
    this.bars.push(bar);
    return bar;
  }

  push(t: number, tick: number, size: number, aggr: Side | 0, count = 1): void {
    const ts = this.tickSize, price = tick * ts;
    let bar = this.bars[this.bars.length - 1];
    if (!bar) { bar = this.open(t, price); if (this.kind === 'K') this.base = tick; }
    if (this.kind === 'T' && bar.n >= this.n) bar = this.open(t, price);
    if (this.kind === 'R' && bar.n > 0 && (Math.max(bar.h, price) - Math.min(bar.l, price)) / ts > this.n + 1e-9) bar = this.open(t, price);
    if (this.kind === 'K') {
      const n = this.n;
      for (let guard = 0; guard < 500; guard++) {
        const up = tick >= this.base + (this.dir < 0 ? 2 * n : n), dn = tick <= this.base - (this.dir > 0 ? 2 * n : n);
        if (!up && !dn) break;
        const o = up ? (this.dir < 0 ? this.base + n : this.base) : this.dir > 0 ? this.base - n : this.base;
        const c = up ? o + n : o - n;
        bar.o = o * ts; bar.c = c * ts; bar.h = Math.max(bar.n ? bar.h : bar.o, bar.o, bar.c); bar.l = Math.min(bar.n ? bar.l : bar.o, bar.o, bar.c);
        if (bar.n === 0) bar.n = 1;
        this.base = c; this.dir = up ? 1 : -1;
        bar = this.open(t, c * ts);
      }
    }
    const o = bar.o, fresh = bar.n === 0;
    if (aggr === 0) { // OHLC-derived event without a measured aggressor: price and volume only
      if (fresh) bar.h = bar.l = price;
      if (price > bar.h) bar.h = price;
      if (price < bar.l) bar.l = price;
      bar.c = price; bar.v += size; bar.n += count;
    } else { addTrade(bar, tick, price, size, aggr); bar.n += count - 1; }
    if (this.kind === 'K') bar.o = fresh ? this.base * ts : o;
  }

  /** Feed a time bar as a sequence of pseudo-events (used for history; ordering inside the bar is approximated). */
  pushBar(b: Bar): void {
    const ts = this.tickSize;
    if (b.fp.length) {
      const lv: [number, number, number][] = [];
      for (let i = 0; i < b.fp.length; i += 3) lv.push([b.fp[i], b.fp[i + 1], b.fp[i + 2]]);
      lv.sort((x, y) => (b.c >= b.o ? x[0] - y[0] : y[0] - x[0]));
      const per = Math.max(1, Math.round(b.n / (lv.length * 2)));
      for (const [tick, bid, ask] of lv) { if (bid > 0) this.push(b.t, tick, bid, -1, per); if (ask > 0) this.push(b.t, tick, ask, 1, per); }
    } else if (b.v > 0 || b.h > b.l) {
      const path = b.c >= b.o ? [b.o, b.l, b.h, b.c] : [b.o, b.h, b.l, b.c];
      let prev = Math.round(path[0] / ts);
      const steps: number[] = [prev];
      for (const p of path.slice(1)) { const to = Math.round(p / ts); const d = Math.sign(to - prev); while (prev !== to) { prev += d; steps.push(prev); } }
      const per = b.v / steps.length, cnt = Math.max(1, Math.round(Math.max(b.n, steps.length) / steps.length));
      for (const tick of steps) this.push(b.t, tick, per, 0, cnt);
    }
  }
}
