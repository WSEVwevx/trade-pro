import { describe, expect, it } from 'vitest';
import type { Bar } from '../shared/types';
import { MIN, DAY, tradingDayStart } from '../shared/sessions';
import { etTime, isCmeOpen } from '../shared/journal/spec';
import { buildContext, type CtxInput } from '../shared/journal/context';

const et = (date: string, hhmm: string) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number); return etTime(y, m - 1, d, h * 60 + mi); };
const b = (t: number, o: number, h: number, l: number, c: number, v = 10, av = 5, bv = 5): Bar => ({ t, o, h, l, c, v, bv, av, n: 1, fp: [] });

/** Minute bars over [from, to) while CME is open; price(t) → [o,h,l,c]. */
function series(from: number, to: number, price: (t: number) => [number, number, number, number] | number): Bar[] {
  const out: Bar[] = [];
  for (let t = from; t < to; t += MIN) {
    if (!isCmeOpen(t)) continue;
    const p = price(t);
    out.push(Array.isArray(p) ? b(t, ...p) : b(t, p, p, p, p));
  }
  return out;
}

// Prior day (Mon 2026-11-16): flat 100, a spike to 110 at 11:00 and a dip to 90 at 14:00.
// Today (Tue 2026-11-17): overnight 104 (one bar 103–106 at 02:00), RTH opens 108 with OR5 107–109, then 110.
const NQ = series(et('2026-11-15', '18:00'), et('2026-11-17', '12:00'), (t) => {
  if (t === et('2026-11-16', '11:00')) return [100, 110, 100, 100];
  if (t === et('2026-11-16', '14:00')) return [100, 100, 90, 100];
  if (t < et('2026-11-16', '17:00')) return 100;
  if (t === et('2026-11-17', '02:00')) return [104, 106, 103, 104];
  if (t < et('2026-11-17', '09:30')) return 104;
  if (t === et('2026-11-17', '09:30')) return [108, 109, 107, 108];
  if (t < et('2026-11-17', '09:35')) return [108, 109, 107, 108];
  return 110;
});
const ES = series(et('2026-11-15', '18:00'), et('2026-11-17', '12:00'), (t) => (t < et('2026-11-17', '09:45') ? 5000 : 5010));
const dayStart = tradingDayStart(et('2026-11-17', '10:00'));
const DAILY: Bar[] = Array.from({ length: 6 }, (_, i) => b(dayStart - (7 - i) * DAY, 100, 120, 80, 100)); // TR 40 each

const input = (o: Partial<CtxInput> = {}): CtxInput => ({
  symbol: 'NQ', asOf: et('2026-11-17', '10:00'), price: 110, m1: NQ, daily: DAILY, other: { symbol: 'ES', m1: ES },
  events: [{ t: et('2026-11-17', '08:30'), title: 'CPI', impact: 'high' }, { t: et('2026-11-17', '10:10'), title: 'Fed chair', impact: 'high' }, { t: et('2026-11-17', '09:50'), title: 'Minor', impact: 'low' }],
  orderFlow: false, source: { feed: 'test', simulated: true, delayed: false }, ...o,
});

describe('market context: no look-ahead', () => {
  it('ignores every bar that had not completed by asOf', () => {
    const asOf = et('2026-11-17', '10:00');
    const cut = (bars: Bar[]) => bars.filter((x) => x.t + MIN <= asOf);
    const a = buildContext(input());
    const trimmed = buildContext(input({ m1: cut(NQ), other: { symbol: 'ES', m1: cut(ES) } }));
    // Poison the future: wild prices, huge volume, after asOf.
    const poison = (bars: Bar[]) => bars.map((x) => (x.t + MIN > asOf ? b(x.t, 1, 99999, 1, 50000, 1e9, 1e9, 0) : x));
    const poisoned = buildContext(input({ m1: poison(NQ), other: { symbol: 'ES', m1: poison(ES) }, daily: [...DAILY, b(dayStart, 0, 99999, 0, 0)] }));
    expect(trimmed).toEqual(a);
    expect(poisoned).toEqual(a);
  });
  it('the bar in progress at asOf is excluded too', () => {
    const asOf = et('2026-11-17', '10:00') + 30_000; // mid-bar
    const withBar = [...NQ.filter((x) => x.t < et('2026-11-17', '10:00')), b(et('2026-11-17', '10:00'), 110, 999, 1, 110)];
    expect(buildContext(input({ asOf, m1: withBar })).volatility.rangeSoFar).toBe(buildContext(input({ asOf, m1: NQ.filter((x) => x.t < et('2026-11-17', '10:00')) })).volatility.rangeSoFar);
  });
});

describe('market context: known answers', () => {
  const c = buildContext(input());
  it('labels time, session and provenance', () => {
    expect(c).toMatchObject({ tradingDate: '2026-11-17', session: 'morning', timeBucket: '10:00', dow: 'Tue', contract: 'NQZ6', rollWeek: false });
    expect(c.provenance).toMatchObject({ feed: 'test', simulated: true, resolution: '1m' });
  });
  it('prior day, overnight, inventory', () => {
    expect(c.prior).toMatchObject({ date: '2026-11-16', high: 110, low: 90, close: 100 });
    expect(c.overnight).toMatchObject({ high: 106, low: 103, range: 3, inventory: 'neutral', complete: true }); // +4 vs settle within 0.1×ATR(40)
    expect(c.volatility.atr20).toBe(40);
  });
  it('gap and fill state', () => {
    expect(c.gap).toEqual({ open: 108, vsClose: 8, vsSettle: 8, atrFrac: 0.2, filled: false });
  });
  it('opening ranges only once complete; break and extension', () => {
    expect(c.ranges.or5).toEqual({ high: 109, low: 107, position: 'above', broken: 'up', extension: 0.5 });
    expect(c.ranges.or15).toMatchObject({ high: 110, low: 107, position: 'inside', broken: null });
    expect(c.ranges.or30).not.toBeNull();
    expect(c.ranges.ib).toBeNull(); // completes at 10:30
    expect(c.dayType).toBeNull();
    const later = buildContext(input({ asOf: et('2026-11-17', '11:00') }));
    expect(later.ranges.ib).toMatchObject({ high: 110, low: 107 });
    expect(later.dayType).toEqual({ label: 'inside-ib', provisional: true });
  });
  it('before the open there is no gap or opening range', () => {
    const pre = buildContext(input({ asOf: et('2026-11-17', '09:00'), price: 104 }));
    expect(pre.gap).toBeNull();
    expect(pre.ranges).toEqual({ or5: null, or15: null, or30: null, ib: null });
    expect(pre.overnight?.complete).toBe(false);
    expect(pre.session).toBe('preRth');
  });
  it('levels, profile, VWAP', () => {
    expect(c.levels.nearest).toMatchObject({ name: 'Prior high', distTicks: 0 });
    expect(c.levels.all.find((l) => l.name === 'Round number')?.price).toBe(100);
    expect(c.profile.prior?.poc).toBe(100);
    expect(c.profile.vsPriorValue).toBe('above');
    expect(c.vwap!.rth!.distPts).toBeGreaterThan(0);
    expect(c.vwap!.value).toBeGreaterThan(104);
    expect(c.vwap!.value).toBeLessThan(110);
  });
  it('NQ vs ES relative strength', () => {
    expect(c.intermarket).toMatchObject({ other: 'ES', ret15: 0, otherRet15: 0.2, rs15: -0.2, confirm15: false });
  });
  it('calendar uses high-impact events only', () => {
    expect(c.calendar).toEqual({ next: { title: 'Fed chair', minutes: 10 }, last: { title: 'CPI', minutes: 90 }, within15: true });
  });
  it('order flow only when the feed measured it', () => {
    expect(c.orderFlow).toBe('unavailable');
    const of = buildContext(input({ orderFlow: true, m1: NQ.map((x) => ({ ...x, av: 7, bv: 3 })) }));
    expect(of.orderFlow).toEqual({ delta5: 20, delta15: 60 });
  });
  it('missing data is reported as missing, not invented', () => {
    const empty = buildContext(input({ m1: [], daily: [], other: undefined }));
    expect(empty).toMatchObject({ prior: null, overnight: null, gap: null, vwap: null, intermarket: null, dayType: null });
    expect(empty.volatility).toMatchObject({ atr20: null, rangeVsAtr: null });
  });
});
