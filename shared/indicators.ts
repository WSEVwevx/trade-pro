/** Technical indicators. Pure functions over number arrays; warm-up values are NaN. */
import type { Bar } from './types';
import { barPV, tradingDayStart } from './sessions';

const nan = (n: number) => new Array<number>(n).fill(NaN);

export function sma(src: number[], len: number): number[] {
  const out = nan(src.length);
  let sum = 0;
  for (let i = 0; i < src.length; i++) {
    sum += src[i];
    if (i >= len) sum -= src[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
}

/** EMA seeded with the SMA of the first `len` values. */
export function ema(src: number[], len: number): number[] {
  const out = nan(src.length);
  const k = 2 / (len + 1);
  let sum = 0, prev = NaN, seen = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (Number.isNaN(x)) continue;
    seen++;
    if (seen <= len) { sum += x; if (seen === len) { prev = sum / len; out[i] = prev; } }
    else { prev = x * k + prev * (1 - k); out[i] = prev; }
  }
  return out;
}

/** Wilder's smoothing (RMA). */
export function rma(src: number[], len: number): number[] {
  const out = nan(src.length);
  let sum = 0, prev = NaN, seen = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (Number.isNaN(x)) continue;
    seen++;
    if (seen <= len) { sum += x; if (seen === len) { prev = sum / len; out[i] = prev; } }
    else { prev = (prev * (len - 1) + x) / len; out[i] = prev; }
  }
  return out;
}

export function stdev(src: number[], len: number): number[] {
  const out = nan(src.length);
  for (let i = len - 1; i < src.length; i++) {
    let m = 0; for (let k = i - len + 1; k <= i; k++) m += src[k]; m /= len;
    let v = 0; for (let k = i - len + 1; k <= i; k++) v += (src[k] - m) ** 2;
    out[i] = Math.sqrt(v / len);
  }
  return out;
}

export function rsi(close: number[], len = 14): number[] {
  const up = nan(close.length), dn = nan(close.length);
  for (let i = 1; i < close.length; i++) { const d = close[i] - close[i - 1]; up[i] = Math.max(d, 0); dn[i] = Math.max(-d, 0); }
  const au = rma(up, len), ad = rma(dn, len);
  return au.map((u, i) => (Number.isNaN(u) ? NaN : ad[i] === 0 ? 100 : 100 - 100 / (1 + u / ad[i])));
}

export function macd(close: number[], fast = 12, slow = 26, signal = 9) {
  const f = ema(close, fast), s = ema(close, slow);
  const line = f.map((x, i) => x - s[i]);
  const sig = ema(line, signal);
  return { line, signal: sig, hist: line.map((x, i) => x - sig[i]) };
}

export function trueRange(bars: Bar[]): number[] {
  return bars.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
}
export const atr = (bars: Bar[], len = 14) => rma(trueRange(bars), len);

export function bollinger(close: number[], len = 20, mult = 2) {
  const mid = sma(close, len), sd = stdev(close, len);
  return { mid, upper: mid.map((m, i) => m + mult * sd[i]), lower: mid.map((m, i) => m - mult * sd[i]) };
}

export function keltner(bars: Bar[], len = 20, mult = 1.5, atrLen = 10) {
  const mid = ema(bars.map((b) => b.c), len), a = atr(bars, atrLen);
  return { mid, upper: mid.map((m, i) => m + mult * a[i]), lower: mid.map((m, i) => m - mult * a[i]) };
}

export function stochastic(bars: Bar[], kLen = 14, kSmooth = 3, dLen = 3) {
  const raw = nan(bars.length);
  for (let i = kLen - 1; i < bars.length; i++) {
    let hi = -Infinity, lo = Infinity;
    for (let k = i - kLen + 1; k <= i; k++) { if (bars[k].h > hi) hi = bars[k].h; if (bars[k].l < lo) lo = bars[k].l; }
    raw[i] = hi === lo ? 50 : ((bars[i].c - lo) / (hi - lo)) * 100;
  }
  const smooth = (a: number[], len: number) => { const o = nan(a.length); for (let i = 0; i < a.length; i++) { let s = 0, ok = i >= len - 1; for (let k = 0; k < len && ok; k++) { if (Number.isNaN(a[i - k])) ok = false; else s += a[i - k]; } if (ok) o[i] = s / len; } return o; };
  const k = smooth(raw, kSmooth);
  return { k, d: smooth(k, dLen) };
}

export function adx(bars: Bar[], len = 14) {
  const n = bars.length, pdm = nan(n), mdm = nan(n);
  for (let i = 1; i < n; i++) {
    const up = bars[i].h - bars[i - 1].h, dn = bars[i - 1].l - bars[i].l;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  const tr = trueRange(bars); tr[0] = NaN;
  const a = rma(tr, len), p = rma(pdm, len), m = rma(mdm, len);
  const pdi = p.map((x, i) => (a[i] ? (100 * x) / a[i] : NaN));
  const mdi = m.map((x, i) => (a[i] ? (100 * x) / a[i] : NaN));
  const dx = pdi.map((x, i) => (Number.isNaN(x) ? NaN : x + mdi[i] === 0 ? 0 : (100 * Math.abs(x - mdi[i])) / (x + mdi[i])));
  return { adx: rma(dx, len), pdi, mdi };
}

/** Session VWAP (resets each CME trading day) with volume-weighted standard deviation. */
export function sessionVwap(bars: Bar[], tickSize: number) {
  const vwap = nan(bars.length), sd = nan(bars.length);
  let day = -1, pv = 0, v = 0, pv2 = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], d = tradingDayStart(b.t);
    if (d !== day) { day = d; pv = 0; v = 0; pv2 = 0; }
    const bpv = barPV(b, tickSize);
    pv += bpv; v += b.v;
    const px = b.v > 0 ? bpv / b.v : b.c;
    pv2 += px * px * b.v;
    if (v > 0) { vwap[i] = pv / v; sd[i] = Math.sqrt(Math.max(0, pv2 / v - vwap[i] * vwap[i])); }
  }
  return { vwap, sd };
}

export function anchoredVwap(bars: Bar[], anchorIdx: number, tickSize: number): number[] {
  const out = nan(bars.length);
  let pv = 0, v = 0;
  for (let i = Math.max(0, anchorIdx); i < bars.length; i++) {
    pv += barPV(bars[i], tickSize); v += bars[i].v;
    if (v > 0) out[i] = pv / v;
  }
  return out;
}
