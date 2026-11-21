import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockTradovate } from './mockTradovate';
import { frontMonth, quarterlyExpiry, symFromContract } from '../shared/contracts';
import { DEFAULT_RISK } from '../shared/risk';
import type { Sym } from '../shared/types';
import { TradovateClient } from '../server/tradovate/client';
import { TradovateSession } from '../server/tradovate/session';
import { tvBarToBar } from '../server/tradovate/marketData';

const mock = new MockTradovate();
const notices: string[] = [];
let last: Partial<Record<Sym, number>> = {};
const makeSession = () => new TradovateSession('test-device', { changed: () => undefined, notice: (_l, t) => notices.push(t), lastPrice: (s) => last[s] ?? null, risk: () => ({ ...DEFAULT_RISK, maxPosition: 5 }) });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const snap = () => ({
  accounts: [{ id: 7, name: 'APEX-123-01', active: true }, { id: 8, name: 'CLOSED-1', active: false }],
  contracts: [{ id: 101, name: 'NQZ6' }, { id: 999, name: 'CLZ6' }],
  positions: [{ id: 1, accountId: 7, contractId: 101, netPos: 2, netPrice: 21000.25, timestamp: '2026-11-17T15:00:00Z' }, { id: 2, accountId: 7, contractId: 999, netPos: 1, netPrice: 70, timestamp: '2026-11-17T15:00:00Z' }],
  orders: [], orderVersions: [], fills: [], cashBalances: [{ id: 3, accountId: 7, amount: 50123.5, realizedPnL: -120 }],
});

beforeAll(async () => { await mock.start(); process.env.TRADEPRO_TRADOVATE_BASE = mock.base; });
afterAll(async () => { delete process.env.TRADEPRO_TRADOVATE_BASE; await mock.stop(); });
beforeEach(() => { mock.calls = []; mock.loginReplies = []; mock.snapshot = snap(); mock.orderReply = { orderId: 5001 }; mock.refuseSync = false; notices.length = 0; last = { NQ: 21010 }; });

describe('contract months', () => {
  it('finds the front month and rolls eight days before expiry', () => {
    expect(new Date(quarterlyExpiry(2026, 11)).toISOString()).toBe('2026-12-18T14:30:00.000Z');
    expect(frontMonth('NQ', Date.parse('2026-11-17T12:00:00Z')).name).toBe('NQZ6');
    expect(frontMonth('ES', Date.parse('2026-12-09T12:00:00Z')).name).toBe('ESZ6');
    expect(frontMonth('ES', Date.parse('2026-12-10T15:00:00Z')).name).toBe('ESH7');
    expect(frontMonth('MNQ', Date.parse('2027-02-01T00:00:00Z')).name).toBe('MNQH7');
  });
  it('maps broker contract names to instruments', () => {
    expect(['MNQZ6', 'NQZ26', 'ESH7', 'MESM7', 'CLZ6', 'NQ'].map(symFromContract)).toEqual(['MNQ', 'NQ', 'ES', 'MES', null, null]);
  });
  it('converts Tradovate bars with measured bid/offer volume', () => {
    expect(tvBarToBar({ timestamp: '2026-11-17T15:01:30Z', open: 1, high: 2, low: 0.5, close: 1.5, bidVolume: 40, offerVolume: 60, upTicks: 3, downTicks: 2 })).toEqual({ t: Date.parse('2026-11-17T15:01:00Z'), o: 1, h: 2, l: 0.5, c: 1.5, v: 100, bv: 40, av: 60, n: 5, fp: [] });
  });
});

describe('Tradovate sign-in', () => {
  it('sends credentials once, never stores them, and explains a refusal', async () => {
    mock.loginReplies = [{ errorText: 'Incorrect username or password. Please try again.' }];
    const c = new TradovateClient('demo', 'dev-1');
    await expect(c.login({ username: 'u', password: 'p' })).rejects.toThrow(/no API access/);
    expect(mock.calls[0].body).toMatchObject({ name: 'u', password: 'p', appId: 'TradePro', deviceId: 'dev-1' });
    expect(mock.calls[0].body).not.toHaveProperty('cid');
    expect(c.tokens).toBeNull();
  });
  it('waits out a time penalty and retries with the ticket; sends a numeric cid', async () => {
    mock.loginReplies = [{ 'p-ticket': 'T1', 'p-time': 1 }];
    const c = new TradovateClient('demo', 'dev-1');
    const t = await c.login({ username: 'u', password: 'p', cid: '1234', sec: 's' });
    expect(t.accessToken).toBe('tok-1');
    expect(mock.calls[1].body).toMatchObject({ 'p-ticket': 'T1', cid: 1234, sec: 's' });
    c.close();
  });
  it('explains "app is not registered" as a missing or wrong API key', async () => {
    mock.loginReplies = [{ errorText: 'The app is not registered' }, { errorText: 'The app is not registered' }];
    await expect(new TradovateClient('demo', 'd').login({ username: 'u', password: 'p' })).rejects.toThrow(/API key.*Application Settings/);
    await expect(new TradovateClient('demo', 'd').login({ username: 'u', password: 'p', cid: '1', sec: 's' })).rejects.toThrow(/key you entered was not accepted/);
  });
  it('stops on a CAPTCHA penalty, which third-party apps cannot complete', async () => {
    mock.loginReplies = [{ 'p-ticket': 'T1', 'p-time': 5, 'p-captcha': true }];
    await expect(new TradovateClient('demo', 'd').login({ username: 'u', password: 'p' })).rejects.toMatchObject({ kind: 'captcha' });
  });
});

describe('Tradovate session and account broker', () => {
  it('syncs accounts and positions over the WebSocket and ignores other markets', async () => {
    const s = makeSession();
    await s.connect('demo', { username: 'u', password: 'p' });
    expect([s.status, s.syncMode, s.contracts.NQ]).toEqual(['connected', 'socket', { id: 101, name: 'NQZ6' }]);
    const brokers = s.brokerList();
    expect(brokers.map((b) => b.accountId)).toEqual(['TV-DEMO-7']);
    const a = brokers[0].snapshot();
    expect([a.name, a.simulated, a.connected, a.balance]).toEqual(['APEX-123-01 · Tradovate demo', true, true, 50123.5]);
    expect(a.positions).toEqual([{ account: 'TV-DEMO-7', symbol: 'NQ', qty: 2, avg: 21000.25, openedAt: Date.parse('2026-11-17T15:00:00Z') }]);
    expect(a.risk.realized).toBe(-120);
    // Live updates
    mock.event('order', 'Created', { id: 900, accountId: 7, contractId: 101, action: 'Sell', ordStatus: 'Working', timestamp: '2026-11-17T15:05:00Z' });
    mock.event('orderVersion', 'Created', { id: 901, orderId: 900, orderQty: 2, orderType: 'Limit', price: 21050, timeInForce: 'Day' });
    await wait(50);
    expect(brokers[0].snapshot().orders).toMatchObject([{ id: '900', symbol: 'NQ', side: -1, qty: 2, type: 'limit', limit: 21050, status: 'working' }]);
    mock.event('fill', 'Created', { id: 950, orderId: 900, contractId: 101, action: 'Sell', qty: 2, price: 21050, timestamp: '2026-11-17T15:06:00Z' });
    mock.event('order', 'Updated', { id: 900, accountId: 7, contractId: 101, action: 'Sell', ordStatus: 'Filled', timestamp: '2026-11-17T15:05:00Z' });
    await wait(50);
    expect(brokers[0].snapshot().orders[0]).toMatchObject({ status: 'filled', filled: 2, avgFill: 21050 });
    expect(notices.some((n) => /Tradovate fill: SELL 2 NQZ6 @ 21050/.test(n))).toBe(true);
    s.disconnect();
  });

  it('routes orders with the right fields and applies Trade Pro risk limits first', async () => {
    const s = makeSession();
    await s.connect('live', { username: 'u', password: 'p' });
    const b = s.brokerList()[0];
    expect(b.snapshot().simulated).toBe(false); // live environment is never labelled simulated
    expect(await b.place({ account: b.accountId, symbol: 'NQ', side: 1, qty: 1, type: 'market', tif: 'DAY' })).toEqual({ ok: true, orderId: '5001', warnings: [expect.stringMatching(/No stop/)] }); // personal guardrails apply to live orders too
    const placed = mock.calls.find((c) => c.path === '/order/placeorder')!;
    expect(placed.body).toEqual({ accountSpec: 'APEX-123-01', accountId: 7, action: 'Buy', symbol: 'NQZ6', orderQty: 1, orderType: 'Market', timeInForce: 'Day', isAutomated: false });
    expect(placed.auth).toBe('Bearer tok-1');
    // Already long 2 with max 5: 4 more would breach the limit and is never sent.
    const before = mock.calls.length;
    expect((await b.place({ account: b.accountId, symbol: 'NQ', side: 1, qty: 4, type: 'market', tif: 'DAY' })).reason).toMatch(/max position/i);
    expect(mock.calls.length).toBe(before);
    expect((await b.place({ account: b.accountId, symbol: 'NQ', side: 1, qty: 1, type: 'limit', limit: 21000.1, tif: 'DAY' })).reason).toMatch(/tick/);
    expect((await b.place({ account: b.accountId, symbol: 'NQ', side: 1, qty: 1, type: 'trail', trail: 5, tif: 'DAY' })).reason).toMatch(/not supported/);
    s.disconnect();
  });

  it('places brackets as OSO orders priced from the entry reference', async () => {
    const s = makeSession();
    await s.connect('demo', { username: 'u', password: 'p' });
    const b = s.brokerList()[0];
    await b.place({ account: b.accountId, symbol: 'NQ', side: -1, qty: 1, type: 'limit', limit: 21020, tif: 'GTC', bracket: { stopTicks: 8, targetTicks: 16 } });
    expect(mock.calls.find((c) => c.path === '/order/placeoso')!.body).toMatchObject({ action: 'Sell', orderType: 'Limit', price: 21020, timeInForce: 'GTC', bracket1: { action: 'Buy', orderType: 'Limit', price: 21016 }, bracket2: { action: 'Buy', orderType: 'Stop', stopPrice: 21022 } });
    s.disconnect();
  });

  it('reports a Tradovate rejection and liquidates through the official endpoint', async () => {
    const s = makeSession();
    await s.connect('demo', { username: 'u', password: 'p' });
    const b = s.brokerList()[0];
    mock.orderReply = { failureReason: 'RiskCheck', failureText: 'Exceeds daily loss limit' };
    expect(await b.place({ account: b.accountId, symbol: 'NQ', side: -1, qty: 1, type: 'market', tif: 'DAY' })).toEqual({ ok: false, reason: 'Tradovate rejected the order: Exceeds daily loss limit' });
    mock.orderReply = {};
    expect((await b.closePosition('NQ')).ok).toBe(true);
    expect(mock.calls.find((c) => c.path === '/order/liquidateposition')!.body).toEqual({ accountId: 7, contractId: 101, admin: false });
    s.disconnect();
  });

  it('falls back to REST polling when live sync is refused, and locks on the daily loss limit', async () => {
    mock.refuseSync = true;
    const s = makeSession();
    await s.connect('demo', { username: 'u', password: 'p' });
    expect(s.syncMode).toBe('poll');
    const b = s.brokerList()[0];
    expect(b.snapshot().positions).toHaveLength(1);
    last = { NQ: 20975 }; // -25.25 pts × $20 × 2 = -$1,010 unrealized, plus -$120 realized
    b.tick();
    expect(b.snapshot().risk.locked).toBe(true);
    expect((await b.place({ account: b.accountId, symbol: 'NQ', side: 1, qty: 1, type: 'market', tif: 'DAY' })).reason).toMatch(/locked/i);
    expect((await b.place({ account: b.accountId, symbol: 'NQ', side: -1, qty: 2, type: 'market', tif: 'DAY' })).ok).toBe(true); // reducing is always allowed
    s.disconnect();
  });

  it('drops to an error state when Tradovate rejects the session', async () => {
    const s = makeSession();
    await s.connect('demo', { username: 'u', password: 'p' });
    s.client!.tokens!.accessToken = 'revoked';
    const b = s.brokerList()[0];
    const r = await b.place({ account: b.accountId, symbol: 'NQ', side: -1, qty: 1, type: 'market', tif: 'DAY' });
    expect(r.ok).toBe(false);
    expect(s.status).toBe('error');
    expect(s.brokerList()[0]?.snapshot().connected ?? false).toBe(false);
  });
});
