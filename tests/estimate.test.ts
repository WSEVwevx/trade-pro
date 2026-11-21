import { describe, expect, it } from 'vitest';
import type { Bar } from '../shared/types';
import { estimateFromProxy } from '../shared/estimate';

const MIN = 60_000;
const bar = (t: number, c: number, o = c, h = Math.max(o, c), l = Math.min(o, c)): Bar => ({ t, o, h, l, c, v: 100, bv: 0, av: 0, n: 0, fp: [] });

describe('live estimate from a proxy ETF', () => {
  const t0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN);
  // Futures delayed: real bars stop 10 minutes before the proxy's.
  const fut = Array.from({ length: 30 }, (_, i) => bar(t0 + i * MIN, 20000 + i));
  const proxy = Array.from({ length: 40 }, (_, i) => bar(t0 + i * MIN, (20000 + i) / 40));
  const now = t0 + 40 * MIN + 5_000;

  it('projects the missing minutes using the median futures/ETF ratio', () => {
    const e = estimateFromProxy(fut, proxy, 0.25, now)!;
    expect(e.ratio).toBeCloseTo(40, 10);
    expect(e.bars.map((b) => b.t)).toEqual(Array.from({ length: 10 }, (_, i) => t0 + (30 + i) * MIN));
    expect(e.bars.map((b) => b.c)).toEqual(Array.from({ length: 10 }, (_, i) => 20030 + i));
    expect(e.bars.every((b) => b.e === 1 && b.v === 0)).toBe(true);
  });
  it('rounds to the tick grid', () => {
    const p = proxy.map((b, i) => (i >= 30 ? bar(b.t, b.c + 0.0031) : b));
    const e = estimateFromProxy(fut, p, 0.25, now)!;
    for (const b of e.bars) expect(Math.abs(b.c / 0.25 - Math.round(b.c / 0.25))).toBeLessThan(1e-9);
  });
  it('turns off when the proxy is stale, too short, or not ahead of the futures', () => {
    expect(estimateFromProxy(fut, proxy, 0.25, now + 10 * MIN)).toBeNull();
    expect(estimateFromProxy(fut, proxy.slice(25, 33), 0.25, t0 + 33 * MIN)).toBeNull();
    expect(estimateFromProxy(fut, proxy.slice(0, 30), 0.25, t0 + 30 * MIN)).toBeNull();
  });
  it('drops a bad proxy print instead of drawing a spike', () => {
    const p = proxy.map((b, i) => (i === 35 ? bar(b.t, b.c * 1.2) : b));
    const e = estimateFromProxy(fut, p, 0.25, now)!;
    expect(e.bars.some((b) => b.t === t0 + 35 * MIN)).toBe(false);
    expect(Math.max(...e.bars.map((b) => b.h))).toBeLessThan(20050);
  });
});
