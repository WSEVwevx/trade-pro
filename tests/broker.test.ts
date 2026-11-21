import { describe, expect, it } from 'vitest';
import type { Depth, JournalTrade, Side, Sym } from '../shared/types';
import { PaperBroker, newPaperState } from '../server/brokers/PaperBroker';
import type { MarketHub } from '../server/MarketHub';

/** Minimal stand-in for the market hub: a fixed book that tests move by hand. */
function rig(withDepth = true) {
  const listeners: ((s: Sym, p: number, size: number, a: Side | 0) => void)[] = [];
  let last = 100;
  let depth: Depth | undefined = withDepth ? { t: 0, bids: [[99.75, 5], [99.5, 8], [99.25, 20]], asks: [[100, 3], [100.25, 4], [100.5, 10]] } : undefined;
  const hub = {
    priceListeners: listeners,
    depthOf: () => depth,
    bidAsk: () => (depth ? { bid: depth.bids[0][0], ask: depth.asks[0][0], last, quoted: true } : { bid: last, ask: last, last, quoted: false }),
  } as unknown as MarketHub;
  const journal: JournalTrade[] = [];
  const state = newPaperState();
  state.riskSettings.maxPosition = 50;
  const broker = new PaperBroker(hub, state, { changed: () => undefined, journal: (t) => journal.push(t), notice: () => undefined });
  const print = (p: number, size: number, a: Side | 0) => { last = p; for (const l of listeners) l('NQ', p, size, a); };
  return { broker, state, journal, print, setDepth: (d: Depth | undefined) => { depth = d; } };
}
const base = { account: 'PAPER-001', symbol: 'NQ' as Sym, tif: 'DAY' as const };

describe('paper broker fills', () => {
  it('walks the book for market orders larger than the top level', () => {
    const { broker, state } = rig();
    expect(broker.place({ ...base, side: 1, qty: 9, type: 'market' }).ok).toBe(true);
    expect(state.fills.map((f) => [f.price, f.qty])).toEqual([[100, 3], [100.25, 4], [100.5, 2]]);
    const pos = state.positions[0];
    expect(pos.qty).toBe(9);
    expect(pos.avg).toBeCloseTo((300 + 401 + 201) / 9, 10);
    expect(state.orders[0].status).toBe('filled');
    expect(state.orders[0].avgFill).toBeCloseTo(pos.avg, 10);
  });
  it('respects queue position and fills resting limits partially', () => {
    const { broker, state, print } = rig();
    broker.place({ ...base, side: 1, qty: 4, type: 'limit', limit: 99.75 });
    const o = state.orders[0];
    expect(o.queueAhead).toBe(5);
    print(99.75, 3, -1); // 3 trade: all belong to orders ahead
    expect([o.filled, o.queueAhead]).toEqual([0, 2]);
    print(99.75, 3, 1); // buyer-initiated print at our price does not fill a resting bid
    expect(o.filled).toBe(0);
    print(99.75, 3, -1); // 2 ahead, then 1 for us
    expect([o.filled, o.status]).toEqual([1, 'working']);
    print(99.75, 2, -1);
    expect([o.filled, o.status]).toEqual([3, 'working']);
    print(99.5, 1, -1); // traded through: the rest is done
    expect([o.filled, o.status, o.avgFill]).toEqual([4, 'filled', 99.75]);
    expect(state.positions[0].qty).toBe(4);
  });
  it('fills marketable limits up to the limit and rests the remainder', () => {
    const { broker, state } = rig();
    broker.place({ ...base, side: 1, qty: 10, type: 'limit', limit: 100.25 });
    const o = state.orders[0];
    expect(state.fills.map((f) => [f.price, f.qty])).toEqual([[100, 3], [100.25, 4]]);
    expect([o.filled, o.status]).toEqual([7, 'working']);
  });
  it('attaches an OCO bracket and journals the round trip with correct P&L', () => {
    const { broker, state, journal, print } = rig();
    broker.place({ ...base, side: 1, qty: 2, type: 'market', bracket: { stopTicks: 8, targetTicks: 12 } });
    const kids = state.orders.filter((o) => o.role !== 'entry');
    expect(kids.map((o) => [o.role, o.type, o.stop ?? o.limit, o.qty, o.status])).toEqual([['stop', 'stop', 98, 2, 'working'], ['target', 'limit', 103, 2, 'working']]);
    print(103.25, 5, 1); // through the target
    expect(state.orders.map((o) => o.status)).toEqual(['filled', 'cancelled', 'filled']);
    expect(state.positions[0].qty).toBe(0);
    expect(journal).toHaveLength(1);
    expect(journal[0].pnl).toBe(120); // 3 points × $20 × 2
    expect(journal[0].commission).toBe(9); // 4 sides × $2.25
    expect([journal[0].stop, journal[0].target]).toEqual([98, 103]);
    expect(state.risk.realized).toBe(120);
  });
  it('triggers stops, rejects bad orders and never blocks risk reduction when locked', () => {
    const { broker, state, print } = rig();
    expect(broker.place({ ...base, side: 1, qty: 1, type: 'stop', stop: 99 }).reason).toMatch(/above the market/);
    expect(broker.place({ ...base, side: 1, qty: 0, type: 'market' }).ok).toBe(false);
    expect(broker.place({ ...base, side: 1, qty: 1, type: 'limit', limit: 100.1 }).reason).toMatch(/tick/);
    expect(broker.place({ ...base, side: 1, qty: 60, type: 'market' }).reason).toMatch(/max position/i);
    broker.place({ ...base, side: -1, qty: 1, type: 'market' });
    broker.place({ ...base, side: 1, qty: 1, type: 'stop', stop: 100.5 });
    print(100.25, 1, 1);
    expect(state.positions[0].qty).toBe(-1);
    print(100.5, 1, 1);
    expect(state.positions[0].qty).toBe(0);
    state.risk.locked = true; state.risk.lockReason = 'test';
    expect(broker.place({ ...base, side: 1, qty: 1, type: 'market' }).reason).toMatch(/locked/i);
  });
  it('fills at the last price on feeds without a book', () => {
    const { broker, state, print } = rig(false);
    broker.place({ ...base, side: 1, qty: 3, type: 'market' });
    expect(state.fills.map((f) => [f.price, f.qty])).toEqual([[100, 3]]);
    broker.place({ ...base, side: -1, qty: 3, type: 'limit', limit: 101 });
    print(101, 0, 0); // touch with unknown aggressor: not filled
    expect(state.positions[0].qty).toBe(3);
    print(101.25, 0, 0); // through
    expect(state.positions[0].qty).toBe(0);
  });
});
