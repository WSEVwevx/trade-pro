import { describe, expect, it } from 'vitest';
import type { Depth, Order, RiskSettings, Side, Sym } from '../shared/types';
import { DEFAULT_RISK } from '../shared/risk';
import { DEFAULT_GUARDS, blockReason, guardOrder, protectiveStopOf, refPriceOf, riskAtStop, sanitizeGuards, type GuardContext, type Guards } from '../shared/guard';
import { etTime } from '../shared/journal/spec';
import { compareDiscipline, disciplineByDay } from '../shared/journal/discipline';
import { EMPTY_DAY, type JournalTradeV2 } from '../shared/journal/schema';
import { PaperBroker, newPaperState } from '../server/brokers/PaperBroker';
import type { MarketHub } from '../server/MarketHub';

const et = (date: string, hhmm: string) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number); return etTime(y, m - 1, d, h * 60 + mi); };
const NOON = et('2026-11-18', '12:00');
const rs = (g: Partial<Guards> = {}, r: Partial<RiskSettings> = {}): RiskSettings => ({ ...DEFAULT_RISK, maxDailyLoss: 1000, riskPerTrade: 250, warnAtPct: 75, ...r, guards: { ...DEFAULT_GUARDS, ...g } });
// NQ: $20/point. A 10-point stop on 1 contract = $200 + $9 round-trip commission.
const ctx = (o: Partial<GuardContext> = {}): GuardContext => ({ now: NOON, symbol: 'NQ', side: 1, qty: 1, posQty: 0, refPrice: 20000, stopPrice: 19990, dayNet: 0, commissionRT: 9, events: [], lastLossAt: null, ...o });
const ids = (fs: { id: string; level: string }[]) => fs.map((f) => `${f.id}:${f.level}`).sort();

describe('guardrails: order checks', () => {
  it('passes a clean order', () => {
    expect(guardOrder(rs(), ctx())).toEqual([]);
  });
  it('computes risk at the stop including commission, signed for direction', () => {
    expect(riskAtStop('NQ', 1, 2, 20000, 19990, 9)).toBe(418);
    expect(riskAtStop('NQ', -1, 1, 20000, 20010, 9)).toBe(209);
    expect(riskAtStop('NQ', 1, 1, 20000, 20010, 9)).toBeNull(); // stop on the wrong side
    expect(riskAtStop('MES', 1, 3, 6000, 5996, 2.48)).toBeCloseTo(4 * 5 * 3 + 7.44, 10);
  });
  it('flags a missing stop at the configured level', () => {
    expect(ids(guardOrder(rs(), ctx({ stopPrice: null })))).toEqual(['requireStop:warn']);
    expect(ids(guardOrder(rs({ requireStop: 'block' }), ctx({ stopPrice: null })))).toEqual(['requireStop:block']);
    expect(guardOrder(rs({ requireStop: 'off' }), ctx({ stopPrice: null }))).toEqual([]);
  });
  it('flags risk per trade above the limit, and only above it', () => {
    expect(guardOrder(rs({}, { riskPerTrade: 209 }), ctx())).toEqual([]); // exactly at the limit
    const f = guardOrder(rs({}, { riskPerTrade: 208 }), ctx());
    expect(ids(f)).toEqual(['riskPerTrade:warn']);
    expect(f[0].text).toContain('$209');
    expect(ids(guardOrder(rs({}, { riskPerTrade: 250 }), ctx({ qty: 2 })))).toEqual(['riskPerTrade:warn']);
  });
  it('blocks an order whose stop-out would breach the daily loss limit', () => {
    // Day at −$800, stop-out costs $209 → −$1,009 < −$1,000.
    const f = guardOrder(rs(), ctx({ dayNet: -800 }));
    expect(ids(f)).toEqual(['dailyLossRoom:block', 'lossUsed:warn']);
    expect(blockReason(f)).toMatch(/daily loss limit/);
    expect(f.find((x) => x.id === 'dailyLossRoom')!.text).toContain('room left $200');
    // −$790 − $209 = −$999: allowed, but 79% used triggers the usage warning.
    expect(ids(guardOrder(rs(), ctx({ dayNet: -790 })))).toEqual(['lossUsed:warn']);
    expect(ids(guardOrder(rs(), ctx({ dayNet: -700 })))).toEqual([]);
  });
  it('only counts the part of a flip that adds exposure', () => {
    // Long 2, sell 3: closes 2, opens 1 short. Risk is for 1 contract.
    expect(guardOrder(rs({}, { riskPerTrade: 210 }), ctx({ side: -1, qty: 3, posQty: 2, stopPrice: 20010 }))).toEqual([]);
    expect(ids(guardOrder(rs({}, { riskPerTrade: 208 }), ctx({ side: -1, qty: 3, posQty: 2, stopPrice: 20010 })))).toEqual(['riskPerTrade:warn']);
  });
  it('never warns about or blocks an exposure-reducing order', () => {
    const strict = rs({ requireStop: 'block', news: { mode: 'block', minutes: 30 }, cutoff: { mode: 'block', at: 0 } });
    expect(guardOrder(strict, ctx({ side: -1, qty: 1, posQty: 2, stopPrice: null, dayNet: -5000, events: [{ t: NOON, title: 'CPI', impact: 'high' }] }))).toEqual([]);
  });
  it('does nothing when risk limits are disabled', () => {
    expect(guardOrder(rs({ requireStop: 'block' }, { enabled: false }), ctx({ stopPrice: null }))).toEqual([]);
  });
  it('news window: only high-impact events, before or after, inclusive', () => {
    const g = rs({ news: { mode: 'block', minutes: 5 } });
    expect(ids(guardOrder(g, ctx({ events: [{ t: NOON + 5 * 60_000, title: 'CPI', impact: 'high' }] })))).toEqual(['news:block']);
    expect(guardOrder(g, ctx({ events: [{ t: NOON + 5 * 60_000, title: 'CPI', impact: 'high' }] }))[0].text).toMatch(/CPI in 5 min/);
    expect(guardOrder(g, ctx({ events: [{ t: NOON - 3 * 60_000, title: 'FOMC', impact: 'high' }] }))[0].text).toMatch(/3 min ago/);
    expect(guardOrder(g, ctx({ events: [{ t: NOON + 6 * 60_000, title: 'CPI', impact: 'high' }] }))).toEqual([]);
    expect(guardOrder(g, ctx({ events: [{ t: NOON, title: 'Speech', impact: 'medium' }] }))).toEqual([]);
  });
  it('opening minutes use the exchange calendar (none on holidays without RTH)', () => {
    const g = rs({ openingMinutes: { mode: 'warn', minutes: 5 } });
    expect(ids(guardOrder(g, ctx({ now: et('2026-11-18', '09:32') })))).toEqual(['openingMinutes:warn']);
    expect(guardOrder(g, ctx({ now: et('2026-11-18', '09:35') }))).toEqual([]);
    expect(guardOrder(g, ctx({ now: et('2026-11-18', '09:29') }))).toEqual([]);
    expect(guardOrder(g, ctx({ now: et('2026-11-26', '09:31') }))).toEqual([]); // Thanksgiving: no RTH
  });
  it('cutoff applies until the 18:00 roll, then the new day starts clean', () => {
    const g = rs({ cutoff: { mode: 'block', at: 15 * 60 + 45 } });
    expect(guardOrder(g, ctx({ now: et('2026-11-18', '15:44') }))).toEqual([]);
    expect(ids(guardOrder(g, ctx({ now: et('2026-11-18', '15:45') })))).toEqual(['cutoff:block']);
    expect(ids(guardOrder(g, ctx({ now: et('2026-11-18', '16:30') })))).toEqual(['cutoff:block']);
    expect(guardOrder(g, ctx({ now: et('2026-11-18', '18:05') }))).toEqual([]);
  });
  it('cool-down after a loss counts down and then releases', () => {
    const g = rs({ cooldown: { mode: 'block', minutes: 10 } });
    const f = guardOrder(g, ctx({ lastLossAt: NOON - 4 * 60_000 }));
    expect(ids(f)).toEqual(['cooldown:block']);
    expect(f[0].text).toContain('6 min left of 10');
    expect(guardOrder(g, ctx({ lastLossAt: NOON - 10 * 60_000 }))).toEqual([]);
    expect(guardOrder(g, ctx({ lastLossAt: null }))).toEqual([]);
  });
  it('sanitizes untrusted settings into valid guards', () => {
    expect(sanitizeGuards(undefined)).toEqual(DEFAULT_GUARDS);
    expect(sanitizeGuards({ requireStop: 'explode', news: { mode: 'block', minutes: 9999 }, cutoff: { at: -5 } })).toEqual({ ...DEFAULT_GUARDS, news: { mode: 'block', minutes: 120 }, cutoff: { mode: 'off', at: 0 } });
  });
});

describe('guardrails: stop and price discovery', () => {
  const o = (p: Partial<Order>): Order => ({ id: 'x', account: 'A', symbol: 'NQ', side: -1, qty: 1, type: 'stop', tif: 'GTC', status: 'working', filled: 0, avgFill: null, created: 0, updated: 0, role: 'stop', ...p });
  const req = { account: 'A', symbol: 'NQ' as Sym, side: 1 as Side, qty: 1, type: 'market' as const, tif: 'DAY' as const };
  it('uses the limit for limit orders and last for market orders', () => {
    expect(refPriceOf({ ...req, type: 'limit', limit: 19995 }, 20000)).toBe(19995);
    expect(refPriceOf(req, 20000)).toBe(20000);
    expect(refPriceOf({ ...req, type: 'stop', stop: 20010 }, 20000)).toBe(20010);
  });
  it('takes the bracket stop, else the worst resting protective stop', () => {
    expect(protectiveStopOf({ ...req, bracket: { stopTicks: 40 } }, 20000, [], 0)).toBe(19990);
    expect(protectiveStopOf({ ...req, side: -1, bracket: { stopTicks: 40 } }, 20000, [], 0)).toBe(20010);
    const working = [o({ stop: 19980 }), o({ stop: 19970 }), o({ stop: 19960, status: 'cancelled' }), o({ stop: 19950, symbol: 'ES' })];
    expect(protectiveStopOf(req, 20000, working, 1)).toBe(19970);
    expect(protectiveStopOf(req, 20000, [], 1)).toBeNull();
    // A sell-stop *entry* while flat is not a stop for a buy.
    expect(protectiveStopOf(req, 20000, [o({ stop: 19980, role: 'entry' })], 0)).toBeNull();
  });
});

/** Order-ticket path end to end: the paper broker enforces blocks and returns warnings. */
describe('guardrails: paper broker enforcement', () => {
  function rig(g: Partial<Guards>, r: Partial<RiskSettings> = {}, env = { events: [] as { t: number; title: string; impact: string }[], lastLossAt: null as number | null }) {
    let last = 20000;
    const depth: Depth = { t: 0, bids: [[19999.75, 50]], asks: [[20000, 50]] };
    const hub = { priceListeners: [], depthOf: () => depth, bidAsk: () => ({ bid: 19999.75, ask: 20000, last, quoted: true }) } as unknown as MarketHub;
    const state = newPaperState();
    state.riskSettings = rs(g, { maxPosition: 50, maxTrades: 0, ...r });
    const broker = new PaperBroker(hub, state, { changed: () => undefined, journal: () => undefined, notice: () => undefined, guardEnv: () => env });
    return { broker, state, move: (p: number) => { last = p; } };
  }
  const buy = { account: 'PAPER-001', symbol: 'NQ' as Sym, side: 1 as Side, tif: 'DAY' as const, type: 'market' as const };

  it('accepts with a warning when a warn rule fires', () => {
    const { broker, state } = rig({ requireStop: 'warn' });
    const r = broker.place({ ...buy, qty: 1 });
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([expect.stringMatching(/No stop/)]);
    expect(state.fills).toHaveLength(1);
  });
  it('refuses, without sending anything, when a block rule fires', () => {
    const { broker, state } = rig({ requireStop: 'block' });
    const r = broker.place({ ...buy, qty: 1 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Blocked by your rules: No stop/);
    expect(state.orders).toHaveLength(0);
    expect(state.fills).toHaveLength(0);
    // With a bracket stop the same order goes through.
    expect(broker.place({ ...buy, qty: 1, bracket: { stopTicks: 40 } }).ok).toBe(true);
  });
  it('blocks the entry whose bracket stop would breach the daily loss room', () => {
    const { broker, state } = rig({ requireStop: 'off' }, { maxDailyLoss: 500, riskPerTrade: 10_000 });
    state.risk.realized = -400; // −$400 so far; a 40-tick (10-pt) NQ stop risks $200 + costs
    const r = broker.place({ ...buy, qty: 1, bracket: { stopTicks: 40 } });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/daily loss limit/);
    expect(broker.place({ ...buy, qty: 1, bracket: { stopTicks: 16 } }).ok).toBe(true); // 4 pts = $80 + costs fits
  });
  it('lets you flatten even while every rule would block', () => {
    const { broker, state } = rig({ requireStop: 'block' }, {}, { events: [], lastLossAt: null });
    state.riskSettings.guards = { ...DEFAULT_GUARDS, requireStop: 'off' };
    expect(broker.place({ ...buy, qty: 2 }).ok).toBe(true);
    state.riskSettings.guards = { ...DEFAULT_GUARDS, requireStop: 'block', cutoff: { mode: 'block', at: 0 }, news: { mode: 'block', minutes: 120 } };
    expect(broker.closePosition('NQ').ok).toBe(true);
    expect(state.positions[0].qty).toBe(0);
  });
  it('uses the gateway environment for news and cool-down', () => {
    const now = Date.now();
    const news = rig({ requireStop: 'off', news: { mode: 'block', minutes: 10 } }, {}, { events: [{ t: now + 120_000, title: 'CPI', impact: 'high' }], lastLossAt: null });
    expect(news.broker.place({ ...buy, qty: 1 }).reason).toMatch(/CPI in 2 min/);
    const cool = rig({ requireStop: 'off', cooldown: { mode: 'warn', minutes: 5 } }, {}, { events: [], lastLossAt: now - 60_000 });
    const r = cool.broker.place({ ...buy, qty: 1 });
    expect(r.ok).toBe(true);
    expect(r.warnings?.[0]).toMatch(/Cooling down/);
  });
  it('keeps old settings files working (no guards saved → defaults)', () => {
    const { broker, state } = rig({});
    delete state.riskSettings.guards;
    const r = broker.place({ ...buy, qty: 1 });
    expect(r.ok).toBe(true);
    expect(r.warnings?.[0]).toMatch(/No stop/); // default: warn
  });
});

describe('discipline score', () => {
  let n = 0;
  const T = (date: string, entry: string, exit: string, net: number, o: Partial<JournalTradeV2> = {}): JournalTradeV2 => ({
    id: `T${++n}`, account: 'A', symbol: 'NQ', contract: 'NQZ6', side: 1, qty: 1, maxPos: 1, entryAvg: 0, exitAvg: 0, entryTime: et(date, entry), exitTime: et(date, exit),
    fillIds: [], gross: net, costs: 0, net, points: 0, ticks: 0, tradingDate: date, session: '', simulated: false, source: 'paper',
    outcome: net > 0 ? 'win' : net < 0 ? 'loss' : 'breakeven',
    risk: { source: 'stop', stop: 0, riskPoints: 10, riskDollars: 200, r: net / 200, stopChanges: [] } as unknown as JournalTradeV2['risk'],
    target: null, excursion: null, context: null, frozen: null, annotation: { setup: '', strategy: '', notes: '', tags: [], screenshots: [], grade: null }, ...o,
  } as unknown as JournalTradeV2);
  const R = rs({ requireStop: 'warn', riskPerTrade: 'warn' }, { maxTrades: 3, maxDailyLoss: 500, maxConsecLosses: 2, riskPerTrade: 250 });

  it('scores a clean day 100 and names each broken rule', () => {
    const clean = disciplineByDay([T('2026-11-16', '10:00', '10:10', 100), T('2026-11-16', '11:00', '11:10', -50)], R, {}, []);
    expect(clean[0].score).toBe(100);
    const bad = disciplineByDay([
      T('2026-11-17', '10:00', '10:05', -300), T('2026-11-17', '10:10', '10:15', -250), // −$550: limit hit, 2 losses in a row
      T('2026-11-17', '10:20', '10:25', 50, { risk: { source: 'none', riskDollars: null } as unknown as JournalTradeV2['risk'] }), // after both limits, no stop
      T('2026-11-17', '10:30', '10:35', 50, { risk: { source: 'stop', riskDollars: 400 } as unknown as JournalTradeV2['risk'] }), // 4th trade, oversized risk
    ], R, {}, []);
    const failed = bad[0].checks.filter((c) => !c.ok).map((c) => c.id).sort();
    expect(failed).toEqual(['consecLosses', 'dailyLoss', 'maxTrades', 'requireStop', 'riskPerTrade']);
    expect(bad[0].checks.find((c) => c.id === 'dailyLoss')!.detail).toBe('2 entries after the limit was hit');
    // 7 checks apply: maxTrades, maxPosition, dailyLoss, consecLosses, requireStop, riskPerTrade, news — 2 kept.
    expect(bad[0].score).toBe(Math.round((2 / 7) * 100));
  });
  it('an open trade at the time of entry does not count toward the day state', () => {
    // Overlapping trades: the second is entered while the first (a big loser) is still open.
    const d = disciplineByDay([T('2026-11-18', '10:00', '10:30', -600), T('2026-11-18', '10:10', '10:20', 20)], R, {}, []);
    expect(d[0].checks.find((c) => c.id === 'dailyLoss')!.ok).toBe(true);
  });
  it('includes manual checklist answers and ignores unanswered ones', () => {
    const days = { '2026-11-19': { ...EMPTY_DAY, rules: { 'Wrote my plan': true, 'Only A+ setups': false } } };
    const d = disciplineByDay([], R, days, ['Wrote my plan', 'Only A+ setups', 'Unanswered rule']);
    expect(d).toHaveLength(1);
    expect(d[0].checks.map((c) => [c.label, c.ok])).toEqual([['Wrote my plan', true], ['Only A+ setups', false]]);
    expect(d[0].score).toBe(50);
  });
  it('compares rule-following and rule-breaking days with sample sizes', () => {
    const ts: JournalTradeV2[] = [];
    for (let i = 1; i <= 20; i++) {
      const date = `2026-10-${String(i).padStart(2, '0')}`;
      if (i % 2) ts.push(T(date, '10:00', '10:10', 150));
      else ts.push(T(date, '10:00', '10:10', -100, { risk: { source: 'none', riskDollars: null } as unknown as JournalTradeV2['risk'] }));
    }
    const c = compareDiscipline(disciplineByDay(ts, R, {}, []));
    expect(c.clean).toMatchObject({ days: 10, trades: 10, netPerDay: 150, perTrade: 150 });
    expect(c.broken).toMatchObject({ days: 10, netPerDay: -100 });
    expect(c.diff).toBe(250);
    expect(c.earlySignal).toBe(true); // fewer than 15 days in a group
    expect(c.costliest[0]).toMatchObject({ id: 'requireStop', days: 10, netPerDay: -100 });
  });
});
