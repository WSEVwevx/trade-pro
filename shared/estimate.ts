/**
 * Live estimate for a delayed futures feed.
 *
 * The futures bars arrive ~10 minutes late, but the ETF that tracks the same index (QQQ for the
 * Nasdaq-100, SPY for the S&P 500) is quoted live. Over ten minutes the futures/ETF price ratio barely
 * moves, so   estimate(t) = ETF(t) × median(futures / ETF over the latest minutes both have).
 *
 * This is an ESTIMATE, never exchange data: it carries no volume, it only exists while the ETF trades
 * (04:00–20:00 ET on US business days), and every bar it produces is flagged `e`.
 */
import type { Bar } from './types';
import { MIN } from './sessions';

export interface Estimate { bars: Bar[]; ratio: number; lagMs: number; samples: number }

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function estimateFromProxy(fut: Bar[], proxy: Bar[], tickSize: number, now: number, opts = { window: 30, minSamples: 8, maxLagMs: 5 * MIN, maxJump: 0.01 }): Estimate | null {
  if (!fut.length || !proxy.length) return null;
  const lastProxy = proxy[proxy.length - 1], lastFut = fut[fut.length - 1];
  const lagMs = now - (lastProxy.t + MIN);
  // The proxy must itself be current, otherwise there is nothing live to project from.
  if (lagMs > opts.maxLagMs || lastProxy.t <= lastFut.t) return null;
  const futClose = new Map(fut.map((b) => [b.t, b.c]));
  const ratios: number[] = [];
  for (let i = proxy.length - 1; i >= 0 && ratios.length < opts.window; i--) {
    const f = futClose.get(proxy[i].t);
    if (f !== undefined && proxy[i].c > 0) ratios.push(f / proxy[i].c);
  }
  if (ratios.length < opts.minSamples) return null;
  const ratio = median(ratios);
  const q = (p: number) => Math.round((p * ratio) / tickSize) * tickSize;
  const bars: Bar[] = [];
  let prev = lastFut.c;
  for (const b of proxy) {
    if (b.t <= lastFut.t) continue;
    const c = q(b.c);
    // A single bad extended-hours print in the proxy must not become a phantom spike.
    if (Math.abs(c - prev) / prev > opts.maxJump) continue;
    const o = q(b.o), h = Math.max(q(b.h), o, c), l = Math.min(q(b.l), o, c);
    if (Math.abs(h - prev) / prev > opts.maxJump || Math.abs(l - prev) / prev > opts.maxJump) { bars.push({ t: b.t, o: prev, h: Math.max(prev, c), l: Math.min(prev, c), c, v: 0, bv: 0, av: 0, n: 0, fp: [], e: 1 }); prev = c; continue; }
    bars.push({ t: b.t, o, h, l, c, v: 0, bv: 0, av: 0, n: 0, fp: [], e: 1 });
    prev = c;
  }
  return bars.length ? { bars, ratio, lagMs, samples: ratios.length } : null;
}
