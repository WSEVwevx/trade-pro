import { describe, expect, it } from 'vitest';
import type { Bar, JournalTrade, Side, Sym } from '../shared/types';
import { daySchedule, etTime, isCmeOpen, miniEquivalent, rollInfo, sessionBucket, timeBucket15, tradingDate, dowName } from '../shared/journal/spec';
import { excursion, groupFills, outcomeOf, riskOf, type JFill, type TradeCore } from '../shared/journal/model';
import { bootstrapMean, summarize, wilson, type StatTrade } from '../shared/journal/metrics';
import { buildTrades, emptyJournal, notesOf, testify } from '../shared/journal/doc';
import { loadJournal, migrateV1 } from '../shared/journal/migrate';

const Z = (s: string) => Date.parse(s + 'Z');
/** ET wall clock → UTC ms. */
const et = (date: string, hhmm: string) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number); return etTime(y, m - 1, d, h * 60 + mi); };
let seq = 0;
const fill = (side: Side, qty: number, price: number, t: number, o: Partial<JFill> = {}): JFill => ({ id: `F${String(++seq).padStart(4, '0')}`, account: 'A', symbol: 'NQ', contract: 'NQZ6', side, qty, price, t, commission: 0, source: 'paper', simulated: true, ...o });
const bar = (t: number, o: number, h: number, l: number, c: number): Bar => ({ t, o, h, l, c, v: 1 });

describe('CME calendar', () => {
  it('converts ET wall clock across DST', () => {
    expect(et('2026-01-15', '09:30')).toBe(Z('2026-01-15T14:30:00'));
    expect(et('2026-07-15', '09:30')).toBe(Z('2026-07-15T13:30:00'));
    expect(et('2026-03-08', '18:00')).toBe(Z('2026-03-08T22:00:00')); // first EDT evening
  });
  it('assigns trading dates: 18:00 ET belongs to the next day, Sunday evening to Monday', () => {
    expect(tradingDate(et('2026-11-16', '19:00'))).toBe('2026-11-17');
    expect(tradingDate(et('2026-11-16', '16:59'))).toBe('2026-11-16');
    expect(tradingDate(et('2026-11-15', '18:30'))).toBe('2026-11-16');
    expect(dowName(et('2026-11-15', '18:30'))).toBe('Mon');
    expect(tradingDate(et('2026-03-08', '18:05'))).toBe('2026-03-09'); // DST change day
  });
  it('models the daily halt, weekend and Sunday open', () => {
    expect(isCmeOpen(et('2026-11-16', '17:30'))).toBe(false);
    expect(isCmeOpen(et('2026-11-16', '18:00'))).toBe(true);
    expect(isCmeOpen(et('2026-11-20', '16:59'))).toBe(true);
    expect(isCmeOpen(et('2026-11-20', '17:00'))).toBe(false);
    expect(isCmeOpen(et('2026-11-21', '12:00'))).toBe(false);
    expect(isCmeOpen(et('2026-11-22', '17:59'))).toBe(false);
    expect(isCmeOpen(et('2026-11-22', '18:00'))).toBe(true);
  });
  it('models holidays: halts, early closes and full closures', () => {
    expect(daySchedule('2026-11-26')).toMatchObject({ kind: 'holiday-halt', holiday: 'Thanksgiving', rth: null });
    expect(isCmeOpen(et('2026-11-26', '12:59'))).toBe(true);
    expect(isCmeOpen(et('2026-11-26', '13:00'))).toBe(false);
    expect(isCmeOpen(et('2026-11-26', '18:00'))).toBe(true);
    const fri = daySchedule('2026-11-27');
    expect(fri.kind).toBe('early-close');
    expect(fri.close).toBe(et('2026-11-27', '13:15'));
    expect(isCmeOpen(et('2026-11-27', '13:16'))).toBe(false);
    expect(daySchedule('2026-12-24').kind).toBe('early-close');
    expect(daySchedule('2026-12-25').kind).toBe('closed');
    expect(isCmeOpen(et('2026-12-24', '18:30'))).toBe(false); // Christmas session never opens
    expect(daySchedule('2026-04-03')).toMatchObject({ kind: 'closed', holiday: 'Good Friday' });
    expect(isCmeOpen(et('2026-04-02', '18:30'))).toBe(false);
    expect(isCmeOpen(et('2026-04-02', '16:00'))).toBe(true);
    expect(daySchedule('2026-06-19').kind).toBe('holiday-halt'); // Juneteenth
    expect(daySchedule('2027-01-01').kind).toBe('closed');
    expect(daySchedule('2026-11-17').rth).toEqual({ open: et('2026-11-17', '09:30'), close: et('2026-11-17', '16:00') });
    expect(daySchedule('2026-11-17', { '2026-11-17': { kind: 'closed' } }).kind).toBe('closed'); // one-off override
  });
  it('buckets sessions, with London tracking London time in DST-mismatch weeks', () => {
    expect(sessionBucket(et('2026-01-14', '02:30'))).toBe('london');
    expect(sessionBucket(et('2026-03-10', '02:30'))).toBe('asia'); // US on DST, UK not yet: London opens 03:00 ET
    expect(sessionBucket(et('2026-03-10', '03:05'))).toBe('london');
    expect(sessionBucket(et('2026-03-31', '02:30'))).toBe('london');
    expect(sessionBucket(et('2026-10-27', '02:30'))).toBe('asia'); // UK back on GMT, US still EDT
    expect(sessionBucket(et('2026-11-17', '20:00'))).toBe('asia');
    expect(sessionBucket(et('2026-11-17', '08:45'))).toBe('preRth');
    expect(sessionBucket(et('2026-11-17', '09:45'))).toBe('open');
    expect(sessionBucket(et('2026-11-17', '10:00'))).toBe('morning');
    expect(sessionBucket(et('2026-11-17', '12:00'))).toBe('lunch');
    expect(sessionBucket(et('2026-11-17', '14:00'))).toBe('afternoon');
    expect(sessionBucket(et('2026-11-17', '15:30'))).toBe('close');
    expect(sessionBucket(et('2026-11-17', '16:30'))).toBe('postClose');
    expect(sessionBucket(et('2026-11-17', '17:30'))).toBe('halt');
    expect(timeBucket15(et('2026-11-17', '09:44'))).toBe('09:30');
  });
  it('resolves the contract and roll week', () => {
    // Dec 2026 expiry: Friday Dec 18; roll starts Dec 10
    expect(rollInfo('NQ', et('2026-12-01', '10:00'))).toMatchObject({ contract: 'NQZ6', inRollWeek: false });
    expect(rollInfo('NQ', et('2026-12-12', '10:00'))).toMatchObject({ contract: 'NQH7', inRollWeek: true });
    expect(rollInfo('MES', et('2026-12-21', '10:00'))).toMatchObject({ contract: 'MESH7', inRollWeek: false });
    expect(miniEquivalent('MNQ', 10)).toBe(1);
  });
});

describe('fill grouping', () => {
  const t0 = et('2026-11-17', '10:00');
  it('round trip with costs', () => {
    const { trades, open } = groupFills([fill(1, 2, 100, t0, { commission: 2.25 }), fill(-1, 2, 110, t0 + 60_000, { commission: 2.25 })]);
    expect(open).toHaveLength(0);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ side: 1, qty: 2, entryAvg: 100, exitAvg: 110, gross: 400, costs: 4.5, net: 395.5, points: 10, ticks: 40, tradingDate: '2026-11-17', session: 'morning' });
  });
  it('scale-in and scale-out: weighted averages, per-lot P&L', () => {
    const { trades } = groupFills([fill(1, 1, 100, t0), fill(1, 1, 104, t0 + 1000), fill(-1, 1, 110, t0 + 2000), fill(-1, 1, 106, t0 + 3000)]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ qty: 2, maxPos: 2, entryAvg: 102, exitAvg: 108, gross: 240 });
  });
  it('splits a reversal through zero into two trades, pro-rating commission', () => {
    const f1 = fill(1, 2, 100, t0, { commission: 2 }), f2 = fill(-1, 3, 105, t0 + 1000, { commission: 3 }), f3 = fill(1, 1, 103, t0 + 2000, { commission: 1 });
    const { trades, open } = groupFills([f3, f1, f2]); // input order must not matter
    expect(open).toHaveLength(0);
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ id: 'T:' + f1.id, side: 1, qty: 2, gross: 200, costs: 4 });
    expect(trades[1]).toMatchObject({ id: 'T:' + f2.id + '#r', side: -1, qty: 1, entryAvg: 105, exitAvg: 103, gross: 40, costs: 2 });
  });
  it('keeps accounts and contracts separate and reports open positions', () => {
    const { trades, open } = groupFills([
      fill(1, 1, 100, t0), fill(1, 1, 200, t0, { account: 'B' }), fill(-1, 1, 101, t0 + 1000),
      fill(-1, 1, 5000, t0, { symbol: 'ES', contract: 'ESZ6' }),
    ]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ account: 'A', gross: 20 });
    expect(open.map((o) => `${o.account}:${o.contract}:${o.qty}`).sort()).toEqual(['A:ESZ6:-1', 'B:NQZ6:1']);
  });
  it('uses contract point values and the fee schedule when a fill has no commission', () => {
    const { trades } = groupFills([fill(1, 1, 5000, t0, { symbol: 'MES', contract: 'MESZ6', commission: undefined }), fill(-1, 1, 5004, t0 + 1000, { symbol: 'MES', contract: 'MESZ6', commission: undefined })]);
    expect(trades[0]).toMatchObject({ gross: 20, costs: 1.24, net: 18.76 });
    const es = groupFills([fill(-1, 1, 5000, t0, { symbol: 'ES', contract: 'ESZ6' }), fill(1, 1, 4998.75, t0 + 1000, { symbol: 'ES', contract: 'ESZ6' })]).trades[0];
    expect(es).toMatchObject({ gross: 62.5, ticks: 5 });
  });
  it('assigns trades across the 18:00 boundary to the next trading date', () => {
    const t = et('2026-11-16', '18:30');
    expect(groupFills([fill(1, 1, 100, t), fill(-1, 1, 101, t + 1000)]).trades[0]).toMatchObject({ tradingDate: '2026-11-17', session: 'asia' });
  });
});

describe('outcome and R', () => {
  const t0 = et('2026-11-17', '10:00');
  const trade = (net: number, qty = 2): TradeCore => ({ ...groupFills([fill(1, qty, 100, t0), fill(-1, qty, 110, t0 + 60_000)]).trades[0], net });
  it('breakeven band = 1 tick × qty × tick value', () => {
    expect(outcomeOf(trade(-10))).toBe('breakeven'); // NQ, 2 lots: $10 band
    expect(outcomeOf(trade(10))).toBe('breakeven');
    expect(outcomeOf(trade(10.01))).toBe('win');
    expect(outcomeOf(trade(-10.5))).toBe('loss');
    expect(outcomeOf(trade(-30), 2)).toBe('loss');
    expect(outcomeOf(trade(-20), 2)).toBe('breakeven');
  });
  it('initial risk from the first stop within 10 s; later moves are recorded only', () => {
    const t = trade(400);
    const r = riskOf(t, [{ account: 'A', contract: 'NQZ6', t: t0 + 5000, price: 95 }, { account: 'A', contract: 'NQZ6', t: t0 + 30_000, price: 100 }]);
    expect(r).toMatchObject({ stop: 95, riskPoints: 5, riskDollars: 200, r: 2, source: 'stop', missing: null });
    expect(r.stopChanges).toEqual([{ t: t0 + 30_000, price: 100 }]);
  });
  it('no stop within the window → R is null, or labelled assumed', () => {
    const t = trade(400);
    expect(riskOf(t, [{ account: 'A', contract: 'NQZ6', t: t0 + 11_000, price: 95 }])).toMatchObject({ r: null, missing: 'no-stop' });
    expect(riskOf(t, [{ account: 'B', contract: 'NQZ6', t: t0, price: 95 }])).toMatchObject({ r: null, missing: 'no-stop' });
    expect(riskOf(t, [], { assumedRiskPoints: 10 })).toMatchObject({ riskDollars: 400, r: 1, source: 'assumed' });
    expect(riskOf(t, [{ account: 'A', contract: 'NQZ6', t: t0, price: 101 }])).toMatchObject({ r: null, missing: 'stop-wrong-side' });
  });
});

describe('MAE / MFE', () => {
  const m0 = et('2026-11-17', '10:00');
  const long = groupFills([fill(1, 1, 100, m0 + 30_000), fill(-1, 1, 105, m0 + 5 * 60_000 + 30_000)]).trades[0];
  const bars1m = [
    bar(m0, 100, 101, 90, 100), // straddles entry: excluded
    bar(m0 + 60_000, 100, 104, 97, 103),
    bar(m0 + 120_000, 103, 112, 101, 110),
    bar(m0 + 180_000, 110, 111, 104, 106),
    bar(m0 + 240_000, 106, 107, 103, 105),
    bar(m0 + 300_000, 105, 130, 80, 105), // straddles exit: excluded
  ];
  it('1-minute: excludes boundary bars, measures from average entry', () => {
    const x = excursion(long, [], bars1m);
    expect(x).toMatchObject({ resolution: '1m', boundaryExcluded: true, maePoints: 3, mfePoints: 12, maeTime: m0 + 60_000, mfeTime: m0 + 120_000, orderAmbiguous: false });
    expect(x.exitEfficiency).toBeCloseTo(5 / 12);
  });
  it('flags a bar that holds both extremes as order-ambiguous, and stop+target in one bar', () => {
    const wide = [bar(m0 + 60_000, 100, 120, 90, 105)];
    const x = excursion(long, [], wide, { stop: 95, target: 115 });
    expect(x).toMatchObject({ maePoints: 10, mfePoints: 20, orderAmbiguous: true, stopTargetAmbiguous: true });
  });
  it('prefers 1-second bars when they cover the trade', () => {
    const s: Bar[] = [];
    for (let t = m0 + 30_000; t <= m0 + 330_000; t += 1000) s.push(bar(t, 100, 101, 99.5, 100));
    s[10] = bar(s[10].t, 100, 108, 100, 100);
    const x = excursion(long, s, bars1m);
    expect(x).toMatchObject({ resolution: '1s', mfePoints: 8, maePoints: 0.5, boundaryExcluded: false });
  });
  it('falls back to fill prices with no bars', () => {
    expect(excursion(long)).toMatchObject({ resolution: 'fills', mfePoints: 5, maePoints: 0 });
  });
  it('short trades measure in the short direction', () => {
    const sh = groupFills([fill(-1, 1, 100, m0 + 30_000), fill(1, 1, 98, m0 + 5 * 60_000 + 30_000)]).trades[0];
    expect(excursion(sh, [], bars1m)).toMatchObject({ mfePoints: 3, maePoints: 12 });
  });
});

describe('statistics', () => {
  it('Wilson interval matches the closed form', () => {
    const w = wilson(8, 10)!;
    expect(w.value).toBe(0.8);
    expect(w.lo).toBeCloseTo(0.4902, 3);
    expect(w.hi).toBeCloseTo(0.9433, 3);
    expect(wilson(0, 0)).toBeNull();
  });
  it('bootstrap is deterministic and brackets the mean', () => {
    const xs = [1, -2, 3, 0.5, -1, 2, 4, -3, 1, 2];
    const a = bootstrapMean(xs, 2000, 7)!, b = bootstrapMean(xs, 2000, 7)!;
    expect(a).toEqual(b);
    expect(a.value).toBeCloseTo(0.75);
    expect(a.lo!).toBeLessThan(0.75);
    expect(a.hi!).toBeGreaterThan(0.75);
    expect(bootstrapMean([5, 5, 5])).toMatchObject({ value: 5, lo: 5, hi: 5 });
    expect(bootstrapMean([5])).toMatchObject({ value: 5, lo: null, hi: null });
  });
  const st = (net: number, i: number, outcome: StatTrade['outcome'], r: number | null = null, date = '2026-11-17'): StatTrade => ({ net, r, outcome, exitTime: i, tradingDate: date, costs: 0, gross: net });
  it('summary: known answers', () => {
    const s = summarize([st(100, 1, 'win', 1), st(-50, 2, 'loss', -0.5), st(0, 3, 'breakeven'), st(200, 4, 'win', 2, '2026-11-18'), st(-100, 5, 'loss', -1, '2026-11-18')], { startBalance: 1000 });
    expect(s).toMatchObject({ n: 5, wins: 2, losses: 2, breakevens: 1, profitFactor: 2, avgWin: 150, avgLoss: -75, net: 150, maxDrawdown: 100, longestWinStreak: 1, longestLossStreak: 1, earlySignal: true });
    expect(s.winRate!.value).toBe(0.5);
    expect(s.expectancy!.value).toBe(30);
    expect(s.expectancyR).toMatchObject({ n: 4, value: 0.375 });
    expect(s.maxDrawdownPct).toBeCloseTo(100 / 1250);
    expect(s.bestDay).toEqual({ date: '2026-11-18', net: 100 });
    expect(s.worstDay).toEqual({ date: '2026-11-17', net: 50 });
    expect(s.currentStreak).toEqual({ kind: 'loss', length: 1 });
  });
  it('breakevens neither break nor extend streaks; no losses reported as such', () => {
    const s = summarize([st(10, 1, 'win'), st(0, 2, 'breakeven'), st(10, 3, 'win')]);
    expect(s.longestWinStreak).toBe(2);
    expect(s.profitFactor).toBe('no-losses');
    expect(summarize([]).profitFactor).toBeNull();
    expect(summarize([]).maxDrawdownPct).toBeNull();
  });
});

describe('journal document', () => {
  const legacy = (o: Partial<JournalTrade> = {}): JournalTrade => ({
    id: 'T1', account: 'PAPER-001', symbol: 'NQ' as Sym, side: 1, qty: 2, entry: 21000.25, exit: 21010.5, entryTime: et('2026-11-17', '10:00'), exitTime: et('2026-11-17', '10:07'),
    stop: 20995.25, target: 21020.25, pnl: 410, commission: 9, strategy: 'ORB', setup: 'OR break', notes: 'clean', tags: ['A+'], screenshots: [], source: 'auto', simulated: true, ...o,
  });
  it('migrates v1 trades losslessly and idempotently without touching the input', () => {
    const input = [legacy(), legacy({ id: 'T2', side: -1, entry: 21010, exit: 21012, pnl: -80, commission: 9, stop: null, target: null, entryTime: et('2026-11-17', '11:00'), exitTime: et('2026-11-17', '11:03') })];
    const before = JSON.stringify(input);
    const doc = migrateV1(emptyJournal(), input, 5000);
    expect(JSON.stringify(input)).toBe(before);
    expect(migrateV1(doc, input, 6000).fills).toHaveLength(4);
    const { trades } = buildTrades(doc), n = notesOf(doc.testimony);
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ gross: 410, costs: 9, net: 401, contract: 'NQZ6' });
    expect(['setup', 'notes', 'tags', 'strategy'].map((f) => n[trades[0].id][f].v)).toEqual(['OR break', 'clean', ['A+'], 'ORB']);
    expect(trades[0].risk).toMatchObject({ stop: 20995.25, riskPoints: 5, r: 401 / 200 });
    expect(trades[0].target).toBe(21020.25);
    expect(trades[1]).toMatchObject({ side: -1, gross: -80, net: -89, outcome: 'loss' });
    expect(trades[1].risk.missing).toBe('no-stop');
  });
  it('keeps every version of what was written, with the time of each', () => {
    const doc = migrateV1(emptyJournal(), [legacy()], 500), id = 'T:T1:in';
    const d2 = testify(doc, [{ subject: id, field: 'notes', value: 'late, sloppy' }], 1000);
    expect(d2.testimony.filter((e) => e.subject === id && e.field === 'notes').map((e) => e.value)).toEqual(['clean', 'late, sloppy']);
    expect(notesOf(d2.testimony)[id].notes).toMatchObject({ v: 'late, sloppy', at: 1000, n: 2 });
  });
  it('refuses a journal it does not understand instead of starting empty', () => {
    expect(() => loadJournal(null, 1)).toThrow();
    expect(() => loadJournal({ schemaVersion: 99, fills: [] }, 1)).toThrow();
    expect(() => loadJournal({ schemaVersion: 2, fills: 'x' }, 1)).toThrow();
  });
});
