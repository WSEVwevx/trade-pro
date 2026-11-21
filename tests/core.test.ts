import { describe, expect, it } from 'vitest';
import type { Bar, JournalTrade } from '../shared/types';
import { DEFAULT_SESSIONS, HOUR, MIN, bucketStart, computeLevels, isMarketOpen, localDow, localMinutes, sessionAt, tradingDayStart, tradingWeekStart, tzOffset } from '../shared/sessions';
import { addTrade, aggregate, buildProfile, cumulativeDelta, footprint, heikinAshi, newBar } from '../shared/orderflow';
import { adx, anchoredVwap, atr, bollinger, ema, macd, rsi, sessionVwap, sma, stochastic } from '../shared/indicators';
import { DEFAULT_RISK, applyFill, checkOrder, commission, journalStats, maxDrawdown, pnl, positionSize, riskReward, ticksToDollars } from '../shared/risk';

const utc = (s: string) => Date.parse(s + 'Z');
const bar = (t: number, o: number, h: number, l: number, c: number, v = 100): Bar => ({ t, o, h, l, c, v, bv: v / 2, av: v / 2, n: 1, fp: [] });

describe('sessions & time zones', () => {
  it('applies US daylight saving correctly', () => {
    expect(tzOffset(utc('2026-01-15T15:00:00'))).toBe(-5 * HOUR);
    expect(tzOffset(utc('2026-07-15T15:00:00'))).toBe(-4 * HOUR);
    // 2026 transitions: Mar 8 and Nov 1 at 02:00 local
    expect(tzOffset(utc('2026-03-08T06:59:00'))).toBe(-5 * HOUR);
    expect(tzOffset(utc('2026-03-08T07:00:00'))).toBe(-4 * HOUR);
    expect(tzOffset(utc('2026-11-01T05:59:00'))).toBe(-4 * HOUR);
    expect(tzOffset(utc('2026-11-01T06:00:00'))).toBe(-5 * HOUR);
  });
  it('rolls the trading day at 18:00 ET in winter and summer', () => {
    expect(tradingDayStart(utc('2026-01-15T15:00:00'))).toBe(utc('2026-01-14T23:00:00'));
    expect(tradingDayStart(utc('2026-07-15T15:00:00'))).toBe(utc('2026-07-14T22:00:00'));
    expect(tradingDayStart(utc('2026-01-14T23:00:00'))).toBe(utc('2026-01-14T23:00:00'));
    expect(tradingDayStart(utc('2026-01-14T22:59:59'))).toBe(utc('2026-01-13T23:00:00'));
  });
  it('handles the session that spans a DST change', () => {
    // Sunday Mar 8 2026 18:00 EDT = 22:00Z; the prior session started Sat 18:00 EST = 23:00Z
    expect(tradingDayStart(utc('2026-03-09T14:00:00'))).toBe(utc('2026-03-08T22:00:00'));
    expect(tradingDayStart(utc('2026-03-08T12:00:00'))).toBe(utc('2026-03-07T23:00:00'));
    expect(tradingDayStart(utc('2026-11-02T15:00:00'))).toBe(utc('2026-11-01T23:00:00'));
  });
  it('knows CME Globex hours', () => {
    expect(isMarketOpen(utc('2026-01-17T15:00:00'))).toBe(false); // Saturday
    expect(isMarketOpen(utc('2026-01-18T22:59:00'))).toBe(false); // Sunday 17:59 ET
    expect(isMarketOpen(utc('2026-01-18T23:00:00'))).toBe(true); // Sunday 18:00 ET
    expect(isMarketOpen(utc('2026-01-16T21:59:00'))).toBe(true); // Friday 16:59 ET
    expect(isMarketOpen(utc('2026-01-16T22:00:00'))).toBe(false); // Friday 17:00 ET
    expect(isMarketOpen(utc('2026-01-14T22:30:00'))).toBe(false); // Wednesday daily halt
    expect(isMarketOpen(utc('2026-01-14T15:00:00'))).toBe(true);
  });
  it('starts the trading week on Sunday 18:00 ET', () => {
    const w = tradingWeekStart(utc('2026-01-15T15:00:00'));
    expect(w).toBe(utc('2026-01-11T23:00:00'));
    expect(localDow(w)).toBe(0);
    expect(localMinutes(w)).toBe(18 * 60);
    expect(bucketStart(utc('2026-01-15T15:00:00'), '1W')).toBe(w);
    expect(bucketStart(utc('2026-01-15T15:03:20'), '5m')).toBe(utc('2026-01-15T15:00:00'));
  });
  it('classifies sessions by wall-clock time all year', () => {
    expect(sessionAt(utc('2026-01-15T15:00:00'), DEFAULT_SESSIONS)).toBe('New York'); // 10:00 EST
    expect(sessionAt(utc('2026-07-15T14:00:00'), DEFAULT_SESSIONS)).toBe('New York'); // 10:00 EDT
    expect(sessionAt(utc('2026-07-15T13:00:00'), DEFAULT_SESSIONS)).toBe('London'); // 09:00 EDT
    expect(sessionAt(utc('2026-01-15T01:00:00'), DEFAULT_SESSIONS)).toBe('Asia'); // 20:00 EST
    expect(sessionAt(utc('2026-01-15T21:30:00'), DEFAULT_SESSIONS)).toBe('Other'); // 16:30 EST
  });
  it('computes reference levels from 1-minute bars', () => {
    const d1 = utc('2026-01-13T23:00:00'), d2 = utc('2026-01-14T23:00:00');
    const mk = (t: number, lo: number, hi: number, v = 10): Bar => { const b = newBar(t, lo); addTrade(b, lo / 0.25, lo, v, -1); addTrade(b, hi / 0.25, hi, v, 1); return b; };
    const rth2 = d2 + 15.5 * HOUR;
    const bars = [mk(d1, 100, 101), mk(d1 + 16 * HOUR, 90, 110), mk(d1 + 21 * HOUR + 59 * MIN, 104, 105), mk(d1 + 22 * HOUR + 30 * MIN, 103, 103.5),
      mk(d2, 104, 106), mk(d2 + 11 * HOUR, 102, 107), mk(rth2, 105, 108), mk(rth2 + 20 * MIN, 104, 112), mk(rth2 + 90 * MIN, 109, 115, 40)];
    const L = computeLevels(bars, rth2 + 2 * HOUR, DEFAULT_SESSIONS, 0.25);
    expect(L.dayStart).toBe(d2);
    expect([L.pdh, L.pdl, L.prevClose]).toEqual([110, 90, 103.5]);
    expect(L.settleEst).toBe(105); // last print before the prior 16:00 ET
    expect([L.open, L.high, L.low]).toEqual([104, 115, 102]);
    expect([L.onh, L.onl]).toEqual([107, 102]);
    expect([L.pmh, L.pml]).toEqual([107, 102]);
    expect([L.rthOpen, L.rthHigh, L.rthLow]).toEqual([105, 115, 104]);
    expect([L.orh, L.orl]).toEqual([108, 105]); // first 15 minutes
    expect([L.ibh, L.ibl]).toEqual([112, 104]); // first 60 minutes
    expect(L.volume).toBe(160);
    expect(L.cvd).toBe(0);
    expect(L.poc === 109 || L.poc === 115).toBe(true);
    // exact VWAP from volume-at-price
    const pv = 10 * (104 + 106 + 102 + 107 + 105 + 108 + 104 + 112) + 40 * (109 + 115);
    expect(L.vwap).toBeCloseTo(pv / 160, 10);
    expect(L.sessions.map((s) => s.name)).toEqual(['Asia', 'London', 'New York']);
  });
});

describe('indicators', () => {
  const src = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  it('SMA / EMA', () => {
    expect(sma(src, 3).slice(2)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(sma(src, 3)[1]).toBeNaN();
    const e = ema(src, 3); // seed 2, k = 0.5
    expect(e[2]).toBe(2); expect(e[3]).toBe(3); expect(e[4]).toBe(4);
    expect(ema([10, 10, 10, 20], 3)[3]).toBe(15);
  });
  it('RSI (Wilder) reference values', () => {
    expect(rsi(src, 5)[9]).toBe(100);
    // Classic Wilder example data
    const c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64];
    const r = rsi(c, 14);
    expect(r[14]).toBeCloseTo(70.46, 1);
    expect(r[15]).toBeCloseTo(66.25, 1);
    expect(r[19]).toBeCloseTo(57.92, 0);
  });
  it('MACD, Bollinger, ATR, Stochastic, ADX behave on known shapes', () => {
    const flat = new Array(60).fill(100);
    expect(macd(flat).hist[59]).toBeCloseTo(0, 12);
    const bb = bollinger(flat, 20, 2);
    expect([bb.upper[59], bb.lower[59]]).toEqual([100, 100]);
    const b2 = bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8, 2); // population sd = 2
    expect(b2.mid[7]).toBe(5); expect(b2.upper[7]).toBe(9); expect(b2.lower[7]).toBe(1);
    const bars = Array.from({ length: 40 }, (_, i) => bar(i * MIN, 100 + i, 102 + i, 99 + i, 101 + i));
    expect(atr(bars, 14)[39]).toBeCloseTo(3, 10); // constant true range of 3
    const st = stochastic(bars, 14, 1, 3);
    expect(st.k[39]).toBeCloseTo(((140 - 125) / (141 - 125)) * 100, 10);
    const a = adx(bars, 14);
    expect(a.adx[39]).toBeCloseTo(100, 6); // pure uptrend
    expect(a.pdi[39]).toBeGreaterThan(a.mdi[39]);
  });
  it('VWAP resets per trading day and anchors correctly', () => {
    const d = utc('2026-01-14T23:00:00');
    const mk = (t: number, p: number, v: number): Bar => { const b = newBar(t, p); addTrade(b, p / 0.25, p, v, 1); return b; };
    const bars = [mk(d - MIN, 50, 1000), mk(d, 100, 10), mk(d + MIN, 110, 30)];
    const { vwap } = sessionVwap(bars, 0.25);
    expect(vwap[0]).toBe(50); expect(vwap[1]).toBe(100); expect(vwap[2]).toBe(107.5);
    expect(anchoredVwap(bars, 1, 0.25)).toEqual([NaN, 100, 107.5]);
  });
});

describe('order flow', () => {
  const b = newBar(0, 100);
  addTrade(b, 400, 100, 5, 1); addTrade(b, 401, 100.25, 30, 1); addTrade(b, 400, 100, 8, -1); addTrade(b, 399, 99.75, 2, -1); addTrade(b, 402, 100.5, 40, 1); addTrade(b, 403, 100.75, 45, 1); addTrade(b, 401, 100.25, 3, -1);
  it('builds bars with measured bid/ask volume', () => {
    expect([b.o, b.h, b.l, b.c, b.v, b.av, b.bv, b.n]).toEqual([100, 100.75, 99.75, 100.25, 133, 120, 13, 7]);
    const at = (tick: number) => { const i = b.fp.indexOf(tick); return [b.fp[i + 1], b.fp[i + 2]]; };
    expect(at(400)).toEqual([8, 5]); expect(at(401)).toEqual([3, 30]);
  });
  it('aggregates timeframes and merges footprints exactly', () => {
    const b2 = newBar(MIN, 101); addTrade(b2, 404, 101, 7, -1); addTrade(b2, 400, 100, 1, 1);
    const [agg] = aggregate([b, b2], '5m');
    expect([agg.o, agg.h, agg.l, agg.c, agg.v, agg.av, agg.bv]).toEqual([100, 101, 99.75, 100, 141, 121, 20]);
    const i = agg.fp.indexOf(400);
    expect([agg.fp[i + 1], agg.fp[i + 2]]).toEqual([8, 6]);
    expect(agg.fp.filter((_, k) => k % 3 === 0)).toEqual([399, 400, 401, 402, 403, 404]);
    expect(cumulativeDelta([b, b2])).toEqual([107, 101]);
  });
  it('finds diagonal and stacked imbalances', () => {
    const f = footprint(b, 1, 3, 10);
    const cell = (t: number) => f.cells.find((c) => c.tick === t)!;
    expect(cell(401).imb).toBe(1); // 30 ask vs 8 bid one tick below
    expect(cell(402).imb).toBe(1); // 40 vs 3
    expect(cell(403).imb).toBe(1); // 45 vs 0
    expect(cell(403).stacked && cell(402).stacked && cell(401).stacked).toBe(true);
    expect(cell(400).imb).toBe(0);
    expect(f.pocTick).toBe(403); expect(f.delta).toBe(107);
  });
  it('computes POC and a 70% value area', () => {
    const p = newBar(0, 10);
    [[40, 10], [41, 20], [42, 60], [43, 100], [44, 50], [45, 30], [46, 10]].forEach(([t, v]) => addTrade(p, t, t * 0.25, v, 1));
    const prof = buildProfile([p], 0, 1, 1, 0.7);
    expect(prof.total).toBe(280); expect(prof.pocTick).toBe(43);
    // 100 → +80 (44,45) vs +80 (42,41): tie goes up → 180; then (42,41)=80 vs (46)=10 → 260 ≥ 196
    expect([prof.valTick, prof.vahTick]).toEqual([41, 45]);
    expect(buildProfile([p], 0, 1, 2).rows.map((r) => r.vol)).toEqual([30, 160, 80, 10]);
  });
  it('Heikin Ashi', () => {
    const ha = heikinAshi([bar(0, 10, 12, 9, 11), bar(1, 11, 14, 10, 13)]);
    expect(ha[0].c).toBe(10.5); expect(ha[0].o).toBe(10.5);
    expect(ha[1].o).toBe(10.5); expect(ha[1].c).toBe(12); expect(ha[1].h).toBe(14); expect(ha[1].l).toBe(10);
  });
});

describe('risk & P&L', () => {
  it('uses contract-specific multipliers', () => {
    expect(pnl('NQ', 1, 2, 21000, 21010)).toBe(400);
    expect(pnl('ES', -1, 1, 6000, 5990)).toBe(500);
    expect(pnl('MNQ', 1, 3, 21000, 20995.25)).toBe(-28.5);
    expect(pnl('MES', -1, 4, 6000, 6000.25)).toBe(-5);
    expect(ticksToDollars('NQ', 20, 2)).toBe(200);
    expect(ticksToDollars('ES', 8)).toBe(100);
    expect(ticksToDollars('MNQ', 20)).toBe(10);
    expect(ticksToDollars('MES', 8, 10)).toBe(100);
    expect(commission('NQ', 3, DEFAULT_RISK)).toBe(6.75);
    expect(commission('MES', 10, DEFAULT_RISK)).toBe(6.2);
  });
  it('sizes positions inside the risk budget including commission', () => {
    expect(positionSize('NQ', 250, 20, DEFAULT_RISK)).toBe(2); // 100 + 4.50 per contract
    expect(positionSize('ES', 250, 8, DEFAULT_RISK)).toBe(2); // 100 + 4.50
    expect(positionSize('MNQ', 250, 20, DEFAULT_RISK)).toBe(22); // 10 + 1.24
    expect(positionSize('NQ', 50, 20, DEFAULT_RISK)).toBe(0);
    expect(positionSize('NQ', 250, 0, DEFAULT_RISK)).toBe(0);
    expect(riskReward(1, 100, 98, 106)).toBe(3);
    expect(riskReward(-1, 100, 102, 97)).toBe(1.5);
    expect(riskReward(1, 100, 101, 106)).toBeNull();
  });
  it('tracks average price, partial closes and reversals', () => {
    let p = { qty: 0, avg: 0 };
    let r = applyFill(p, 1, 2, 100, 20); p = r; expect([r.qty, r.avg, r.realized]).toEqual([2, 100, 0]);
    r = applyFill(p, 1, 2, 104, 20); p = r; expect([r.qty, r.avg]).toEqual([4, 102]);
    r = applyFill(p, -1, 1, 105, 20); p = r; expect([r.qty, r.avg, r.realized, r.closed]).toEqual([3, 102, 60, 1]);
    r = applyFill(p, -1, 5, 101, 20); p = r; expect([r.qty, r.avg, r.realized, r.closed]).toEqual([-2, 101, -60, 3]);
    r = applyFill(p, 1, 2, 99, 20); expect([r.qty, r.avg, r.realized]).toEqual([0, 0, 80]);
  });
  it('enforces pre-trade limits but never blocks risk reduction', () => {
    const base = { locked: false, lockReason: null, posQty: 0, workingSameSide: 0, tradesToday: 0, side: 1 as const, qty: 1 };
    expect(checkOrder(DEFAULT_RISK, base)).toBeNull();
    expect(checkOrder(DEFAULT_RISK, { ...base, qty: 6 })).toMatch(/max position/i);
    expect(checkOrder(DEFAULT_RISK, { ...base, posQty: 3, workingSameSide: 2, qty: 1 })).toMatch(/max position/i);
    expect(checkOrder(DEFAULT_RISK, { ...base, locked: true, lockReason: 'daily loss' })).toMatch(/locked/i);
    expect(checkOrder(DEFAULT_RISK, { ...base, locked: true, posQty: -2, qty: 2 })).toBeNull(); // closing a short
    expect(checkOrder(DEFAULT_RISK, { ...base, locked: true, posQty: -2, qty: 3 })).toMatch(/locked/i); // would flip
    expect(checkOrder(DEFAULT_RISK, { ...base, tradesToday: 20 })).toMatch(/max trades/i);
    expect(checkOrder(DEFAULT_RISK, { ...base, qty: 1.5 })).toMatch(/whole number/i);
    expect(checkOrder({ ...DEFAULT_RISK, enabled: false }, { ...base, qty: 50 })).toBeNull();
  });
  it('computes journal statistics', () => {
    expect(maxDrawdown([100, 250, 50, 300, 120])).toBe(200);
    const t0 = utc('2026-01-14T15:00:00'); // Wednesday 10:00 ET
    const mk = (i: number, symbol: JournalTrade['symbol'], gross: number, strategy = ''): JournalTrade => ({ id: 'T' + i, account: 'A', symbol, side: 1, qty: 1, entry: 100, exit: 101, entryTime: t0 + i * HOUR, exitTime: t0 + i * HOUR + 10 * MIN, stop: 99, target: 102, pnl: gross, commission: 5, strategy, setup: '', notes: '', tags: [], screenshots: [], source: 'manual', simulated: false });
    const s = journalStats([mk(0, 'NQ', 205, 'ORB'), mk(1, 'NQ', -95), mk(2, 'ES', -45), mk(3, 'ES', 305, 'ORB')], DEFAULT_SESSIONS);
    expect(s.trades).toBe(4); expect(s.wins).toBe(2); expect(s.winRate).toBe(0.5);
    expect(s.gross).toBe(370); expect(s.commissions).toBe(20); expect(s.net).toBe(350);
    expect(s.avgWin).toBe(250); expect(s.avgLoss).toBe(-75); expect(s.profitFactor).toBeCloseTo(500 / 150, 10);
    expect(s.expectancy).toBe(87.5); expect(s.maxDrawdown).toBe(150); expect(s.maxConsecLosses).toBe(2); expect(s.avgRR).toBe(2);
    expect(s.equity.map((e) => e.v)).toEqual([200, 100, 50, 350]);
    expect(s.bySymbol).toEqual([{ key: 'ES', trades: 2, wins: 1, net: 250 }, { key: 'NQ', trades: 2, wins: 1, net: 100 }]);
    expect(s.byStrategy[0]).toEqual({ key: 'ORB', trades: 2, wins: 2, net: 500 });
    expect(s.byWeekday).toEqual([{ key: 'Wed', trades: 4, wins: 2, net: 350 }]);
    expect(s.bySession).toEqual([{ key: 'New York', trades: 4, wins: 2, net: 350 }]);
    expect(s.avgDurationMs).toBe(10 * MIN);
  });
});

import { PriceBars } from '../shared/orderflow';
import { isTf, priceTf, tfLabel, usHoliday } from '../shared/sessions';

describe('price-based bars, holidays, estimates', () => {
  it('builds tick bars of n trades', () => {
    const b = new PriceBars('T', 3, 0.25);
    for (let i = 0; i < 7; i++) b.push(1000 + i, 400 + i, 2, i % 2 ? 1 : -1);
    expect(b.bars.map((x) => x.n)).toEqual([3, 3, 1]);
    expect(b.bars.map((x) => x.v)).toEqual([6, 6, 2]);
    expect([b.bars[0].o, b.bars[0].c, b.bars[1].o]).toEqual([100, 100.5, 100.75]);
  });
  it('builds range bars that never exceed n ticks', () => {
    const b = new PriceBars('R', 4, 0.25);
    [400, 402, 404, 405, 403, 409].forEach((t, i) => b.push(i, t, 1, 1));
    expect(b.bars.map((x) => [x.l / 0.25, x.h / 0.25])).toEqual([[400, 404], [403, 405], [409, 409]]);
  });
  it('builds Renko bricks with a two-brick reversal', () => {
    const b = new PriceBars('K', 2, 0.25);
    [400, 401, 402, 404, 403, 101 * 4 - 3, 400].forEach((t, i) => b.push(i, t, 1, 1));
    const bricks = b.bars.slice(0, -1).map((x) => [x.o / 0.25, x.c / 0.25]);
    expect(bricks).toEqual([[400, 402], [402, 404], [402, 400]]);
    const again = PriceBars.resume('K', 2, 0.25, b.bars);
    again.push(99, 398, 1, -1);
    expect(again.bars.slice(0, -1).map((x) => [x.o / 0.25, x.c / 0.25]).pop()).toEqual([400, 398]);
  });
  it('parses price-based series ids', () => {
    expect(priceTf('T512')).toEqual({ kind: 'T', n: 512 });
    expect(priceTf('K0')).toBeNull(); expect(priceTf('5m')).toBeNull();
    expect(isTf('R16') && isTf('1h') && !isTf('X9')).toBe(true);
    expect([tfLabel('T512'), tfLabel('R16'), tfLabel('K20'), tfLabel('5m')]).toEqual(['512 tick', 'Range 16', 'Renko 20', '5m']);
  });
  it('recognises US market holidays by rule', () => {
    expect(usHoliday(utc('2026-11-26T15:00:00'))).toBe('Thanksgiving');
    expect(usHoliday(utc('2026-07-03T15:00:00'))).toBe('Independence Day'); // July 4 falls on a Saturday
    expect(usHoliday(utc('2026-04-03T15:00:00'))).toBe('Good Friday');
    expect(usHoliday(utc('2026-12-25T15:00:00'))).toBe('Christmas Day');
    expect(usHoliday(utc('2026-01-19T15:00:00'))).toBe('Martin Luther King Jr. Day');
    expect(usHoliday(utc('2026-05-25T15:00:00'))).toBe('Memorial Day');
    expect(usHoliday(utc('2026-11-16T15:00:00'))).toBeNull();
  });
  it('flags volume profiles estimated from OHLCV-only bars', () => {
    const p = buildProfile([{ t: 0, o: 100, h: 100.5, l: 100, c: 100.25, v: 30, bv: 0, av: 0, n: 0, fp: [] }], 0, 1, 1, 0.7, 0.25);
    expect(p.estimated).toBe(true);
    expect(p.rows.map((r) => [r.tick, r.vol])).toEqual([[400, 10], [401, 10], [402, 10]]);
    const m = newBar(0, 100); addTrade(m, 400, 100, 5, 1);
    expect(buildProfile([m], 0, 1).estimated).toBe(false);
  });
});
