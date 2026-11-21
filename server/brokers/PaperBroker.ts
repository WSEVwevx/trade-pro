/**
 * Paper broker: a simulated matching engine. Fills are hypothetical and executed against
 * whatever feed the hub carries. It is always labelled PAPER / simulated — never a live account.
 */
import { INSTRUMENTS, isSym, type AccountSnapshot, type Fill, type JournalTrade, type Order, type OrderRequest, type Position, type ProviderInfo, type RiskSettings, type RiskState, type Side, type Sym } from '../../shared/types';
import { DEFAULT_RISK, applyFill, checkOrder, commission, pnl, round2 } from '../../shared/risk';
import { tradingDayStart } from '../../shared/sessions';
import { blockReason, guardOrder, sanitizeGuards, protectiveStopOf, refPriceOf, type GuardEnv } from '../../shared/guard';
import type { MarketHub } from '../MarketHub';
import type { Broker, OrderResult } from './Broker';

interface OpenTrade { side: Side; entryQty: number; entryCost: number; exitQty: number; exitCost: number; pnl: number; commission: number; entryTime: number; stop: number | null; target: number | null }
export interface PaperState {
  balance: number; seq: number; orders: Order[]; fills: Fill[]; positions: Position[];
  open: Partial<Record<Sym, OpenTrade>>; riskSettings: RiskSettings; risk: RiskState;
}
export const newPaperState = (): PaperState => ({
  balance: 50_000, seq: 1, orders: [], fills: [], positions: [], open: {}, riskSettings: { ...DEFAULT_RISK },
  risk: { dayStart: tradingDayStart(Date.now()), realized: 0, commissions: 0, trades: 0, consecLosses: 0, locked: false, lockReason: null, peakNet: 0, maxDrawdown: 0 },
});

export interface PaperHooks {
  changed(): void; journal(t: JournalTrade): void; notice(level: 'info' | 'warn' | 'error', text: string): void;
  /** Every execution, for the fill-level journal. */
  fill?(f: Fill): void;
  /** A protective stop or target price was set (placed or moved). */
  protective?(kind: 'stop' | 'target', symbol: Sym, t: number, price: number): void;
  /** News calendar and last losing exit, for the personal guardrails. */
  guardEnv?(account: string): GuardEnv;
}

const TYPES = new Set(['market', 'limit', 'stop', 'stoplimit', 'trail']);
const fail = (reason: string): OrderResult => ({ ok: false, reason });

export class PaperBroker implements Broker {
  readonly id = 'paper';
  readonly accountId = 'PAPER-001';

  constructor(private hub: MarketHub, public state: PaperState, private hooks: PaperHooks) {
    hub.priceListeners.push((symbol, price, size, aggr) => this.onPrice(symbol, price, size, aggr));
  }

  info(): ProviderInfo { return { id: 'paper', name: 'Trade Pro paper broker', simulated: true, status: 'connected', detail: 'Simulated fills against the active feed, with queue position and partial fills where the feed has depth. No orders leave this machine.' }; }

  snapshot(): AccountSnapshot {
    const s = this.state;
    const working = s.orders.filter((o) => o.status === 'working' || o.status === 'held');
    const done = s.orders.filter((o) => o.status !== 'working' && o.status !== 'held').slice(-200);
    return { id: this.accountId, name: 'Paper account', simulated: true, connected: true, broker: 'Trade Pro paper', balance: round2(s.balance),
      orders: [...done, ...working], positions: s.positions.filter((p) => p.qty !== 0), fills: s.fills.slice(-300), risk: s.risk, riskSettings: s.riskSettings };
  }

  private pos(symbol: Sym): Position {
    let p = this.state.positions.find((x) => x.symbol === symbol);
    if (!p) { p = { account: this.accountId, symbol, qty: 0, avg: 0, openedAt: 0 }; this.state.positions.push(p); }
    return p;
  }
  private nextId(prefix: string) { return `${prefix}${this.state.seq++}`; }
  private working(symbol?: Sym) { return this.state.orders.filter((o) => (o.status === 'working' || o.status === 'held') && (!symbol || o.symbol === symbol)); }
  private onGrid(symbol: Sym, p: unknown): p is number {
    const tick = INSTRUMENTS[symbol].tickSize;
    return typeof p === 'number' && Number.isFinite(p) && p > 0 && Math.abs(p / tick - Math.round(p / tick)) < 1e-6;
  }

  place(req: OrderRequest, role: Order['role'] = 'entry', skipRisk = false): OrderResult {
    if (!req || !isSym(req.symbol)) return fail('Unknown instrument');
    if (req.side !== 1 && req.side !== -1) return fail('Invalid side');
    if (!Number.isInteger(req.qty) || req.qty < 1 || req.qty > 500) return fail('Quantity must be a whole number between 1 and 500');
    if (!TYPES.has(req.type)) return fail('Unsupported order type');
    const q = this.hub.bidAsk(req.symbol);
    if (!q) return fail('No market data for this instrument');
    const tick = INSTRUMENTS[req.symbol].tickSize;
    const needsLimit = req.type === 'limit' || req.type === 'stoplimit';
    const needsStop = req.type === 'stop' || req.type === 'stoplimit';
    if (needsLimit && !this.onGrid(req.symbol, req.limit)) return fail('Limit price must be a valid tick price');
    if (needsStop && !this.onGrid(req.symbol, req.stop)) return fail('Stop price must be a valid tick price');
    if (needsStop && (req.stop! - q.last) * req.side <= 0) return fail(req.side > 0 ? 'Buy stop must be above the market' : 'Sell stop must be below the market');
    if (req.type === 'trail' && !(typeof req.trail === 'number' && req.trail >= tick && req.trail <= 500)) return fail('Trail distance must be at least one tick');
    const b = req.bracket;
    if (b) for (const v of [b.stopTicks, b.targetTicks]) if (v !== undefined && (!Number.isInteger(v) || v < 1 || v > 4000)) return fail('Bracket distances must be whole ticks');
    const p = this.pos(req.symbol);
    if (!skipRisk) {
      const same = this.working(req.symbol).filter((o) => o.role === 'entry' && o.side === req.side).reduce((s, o) => s + o.qty - o.filled, 0);
      const why = checkOrder(this.state.riskSettings, { locked: this.state.risk.locked, lockReason: this.state.risk.lockReason, posQty: p.qty, workingSameSide: same, tradesToday: this.state.risk.trades, side: req.side, qty: req.qty });
      if (why) return fail(why);
    }
    let warnings: string[] | undefined;
    if (!skipRisk) {
      const env = this.hooks.guardEnv?.(this.accountId) ?? { events: [], lastLossAt: null };
      const ref = refPriceOf(req, q.last);
      const findings = guardOrder(this.state.riskSettings, {
        now: Date.now(), symbol: req.symbol, side: req.side, qty: req.qty, posQty: p.qty, refPrice: ref,
        stopPrice: protectiveStopOf(req, ref, this.working(req.symbol), p.qty),
        dayNet: round2(this.state.risk.realized - this.state.risk.commissions + this.unrealized()),
        commissionRT: 2 * commission(req.symbol, 1, this.state.riskSettings), events: env.events, lastLossAt: env.lastLossAt,
      });
      const block = blockReason(findings);
      if (block) return fail(block);
      if (findings.length) warnings = findings.map((f) => f.text);
    }
    const now = Date.now();
    const o: Order = {
      id: this.nextId('O'), account: this.accountId, symbol: req.symbol, side: req.side, qty: req.qty, type: req.type, tif: req.tif === 'GTC' ? 'GTC' : 'DAY',
      limit: needsLimit ? req.limit : undefined, stop: needsStop ? req.stop : undefined, trail: req.type === 'trail' ? req.trail : undefined,
      bracket: b && (b.stopTicks || b.targetTicks) ? { stopTicks: b.stopTicks, targetTicks: b.targetTicks, trailing: !!b.trailing } : undefined,
      status: 'working', filled: 0, avgFill: null, created: now, updated: now, role,
    };
    if (o.type === 'trail') o.stop = q.last - o.side * o.trail!;
    this.state.orders.push(o);
    // A resting order against an open position is a manual stop/target: record it for the journal's R.
    if (p.qty !== 0 && Math.sign(p.qty) !== o.side) {
      if ((o.type === 'stop' || o.type === 'stoplimit' || o.type === 'trail') && o.stop !== undefined) this.hooks.protective?.('stop', o.symbol, now, o.stop);
      else if (o.type === 'limit' && o.limit !== undefined) this.hooks.protective?.('target', o.symbol, now, o.limit);
    }
    if (this.state.orders.length > 1500) this.state.orders = this.state.orders.filter((x, i, a) => x.status === 'working' || x.status === 'held' || i > a.length - 800);
    if (o.type === 'market') this.sweep(o);
    else if (o.type === 'limit' && q.quoted && (o.side > 0 ? q.ask <= o.limit! : q.bid >= o.limit!)) this.sweep(o, o.limit);
    if (o.status === 'working' && o.type === 'limit') o.queueAhead = this.displayed(o.symbol, o.side, o.limit!);
    this.hooks.changed();
    return { ok: true, orderId: o.id, warnings };
  }

  /** Size displayed at a price on the side an order would rest on (0 when the level is not in the book). */
  private displayed(symbol: Sym, side: Side, price: number): number {
    const d = this.hub.depthOf(symbol);
    const lv = (side > 0 ? d?.bids : d?.asks)?.find((x) => x[0] === price);
    return lv ? lv[1] : 0;
  }

  /**
   * Execute against the book: walks displayed levels on the opposite side, so size larger than the top of
   * book pays slippage. `worst` caps the price for marketable limits (the remainder rests). Feeds without
   * depth fill at the last price.
   */
  private sweep(o: Order, worst?: number): void {
    const d = this.hub.depthOf(o.symbol), q = this.hub.bidAsk(o.symbol);
    if (!q) return;
    const levels = (o.side > 0 ? d?.asks : d?.bids) ?? [];
    if (!levels.length) { this.fill(o, o.side > 0 ? q.ask : q.bid, o.qty - o.filled); return; }
    let lastPx = levels[0][0];
    for (const [px, size] of levels) {
      if (o.filled >= o.qty) break;
      if (worst !== undefined && (o.side > 0 ? px > worst : px < worst)) return;
      lastPx = px;
      this.fill(o, px, Math.min(o.qty - o.filled, size));
    }
    // Beyond the displayed ten levels the remainder is assumed to fill one tick past the last visible level.
    if (o.filled < o.qty && worst === undefined) this.fill(o, lastPx + o.side * INSTRUMENTS[o.symbol].tickSize, o.qty - o.filled);
  }

  private fill(o: Order, price: number, qty: number): void {
    if (qty <= 0) return;
    const s = this.state, now = Date.now();
    const inst = INSTRUMENTS[o.symbol];
    const p = this.pos(o.symbol);
    const before = p.qty;
    const res = applyFill(p, o.side, qty, price, inst.pointValue);
    const comm = commission(o.symbol, qty, s.riskSettings);
    const fill: Fill = { id: this.nextId('F'), orderId: o.id, account: this.accountId, symbol: o.symbol, side: o.side, qty, price, t: now, commission: comm };
    s.fills.push(fill);
    this.hooks.fill?.(fill);
    if (s.fills.length > 3000) s.fills.splice(0, 1000);
    o.avgFill = ((o.avgFill ?? 0) * o.filled + price * qty) / (o.filled + qty);
    o.filled += qty; o.updated = now;
    const done = o.filled >= o.qty;
    if (done) o.status = 'filled';
    p.qty = res.qty; p.avg = res.avg;
    if (before === 0 || Math.sign(before) !== Math.sign(res.qty)) p.openedAt = res.qty !== 0 ? now : 0;
    s.balance += res.realized - comm;
    s.risk.commissions = round2(s.risk.commissions + comm);
    s.risk.realized = round2(s.risk.realized + res.realized);

    // Round-trip accounting for the journal.
    const opening = qty - res.closed;
    if (res.closed > 0) {
      const t = s.open[o.symbol];
      if (t) {
        t.exitQty += res.closed; t.exitCost += res.closed * price; t.pnl = round2(t.pnl + res.realized); t.commission = round2(t.commission + (comm * res.closed) / qty);
        if (res.qty === 0 || Math.sign(res.qty) !== Math.sign(before)) this.closeTrade(o.symbol, t, now);
      }
    }
    if (opening > 0) {
      const t = (s.open[o.symbol] ??= { side: o.side, entryQty: 0, entryCost: 0, exitQty: 0, exitCost: 0, pnl: 0, commission: 0, entryTime: now, stop: null, target: null });
      t.entryQty += opening; t.entryCost += opening * price; t.commission = round2(t.commission + (comm * opening) / qty);
    }

    if (o.ocoGroup && done) for (const x of this.working(o.symbol)) if (x.ocoGroup === o.ocoGroup && x.id !== o.id) this.setCancelled(x, 'OCO');
    if (p.qty === 0) for (const x of this.working(o.symbol)) if (x.role === 'stop' || x.role === 'target') this.setCancelled(x, 'Position closed');
    if (done && o.bracket && o.role === 'entry' && p.qty !== 0 && Math.sign(p.qty) === o.side) this.attachBracket(o, Math.round(o.avgFill / inst.tickSize) * inst.tickSize);
    this.hooks.changed();
  }

  private attachBracket(parent: Order, fillPrice: number): void {
    const tick = INSTRUMENTS[parent.symbol].tickSize, now = Date.now();
    const group = this.nextId('G');
    const base = { account: this.accountId, symbol: parent.symbol, side: (-parent.side) as Side, qty: parent.qty, tif: 'GTC' as const, status: 'working' as const, filled: 0, avgFill: null, created: now, updated: now, ocoGroup: group };
    const t = this.state.open[parent.symbol];
    const b = parent.bracket!;
    if (b.stopTicks) {
      const stop = fillPrice - parent.side * b.stopTicks * tick;
      this.state.orders.push(b.trailing
        ? { ...base, id: this.nextId('O'), type: 'trail', trail: b.stopTicks * tick, stop, role: 'stop' }
        : { ...base, id: this.nextId('O'), type: 'stop', stop, role: 'stop' });
      if (t) t.stop = stop;
      this.hooks.protective?.('stop', parent.symbol, now, stop);
    }
    if (b.targetTicks) {
      const limit = fillPrice + parent.side * b.targetTicks * tick;
      this.state.orders.push({ ...base, id: this.nextId('O'), type: 'limit', limit, role: 'target' });
      if (t) t.target = limit;
      this.hooks.protective?.('target', parent.symbol, now, limit);
    }
  }

  private closeTrade(symbol: Sym, t: OpenTrade, now: number): void {
    const s = this.state;
    delete s.open[symbol];
    const qty = t.exitQty;
    const entry = t.entryCost / t.entryQty, exit = t.exitCost / t.exitQty;
    const trade: JournalTrade = {
      id: this.nextId('T'), account: this.accountId, symbol, side: t.side, qty, entry: round2(entry), exit: round2(exit), entryTime: t.entryTime, exitTime: now,
      stop: t.stop, target: t.target, pnl: t.pnl, commission: t.commission, strategy: '', setup: '', notes: '', tags: [], screenshots: [], source: 'auto', simulated: true,
    };
    // Cross-check: independent recomputation from average prices must agree with fill-level accounting to the cent tolerance of averaging.
    const check = pnl(symbol, t.side, qty, entry, exit);
    if (Math.abs(check - t.pnl) > 0.02 * qty) this.hooks.notice('warn', `P&L reconciliation difference on ${trade.id}: ${t.pnl} vs ${check}`);
    this.hooks.journal(trade);
    const net = t.pnl - t.commission;
    s.risk.trades++;
    s.risk.consecLosses = net < 0 ? s.risk.consecLosses + 1 : 0;
    const rs = s.riskSettings;
    if (rs.enabled && rs.maxConsecLosses > 0 && s.risk.consecLosses >= rs.maxConsecLosses) this.lock(`${s.risk.consecLosses} consecutive losing trades`);
  }

  private setCancelled(o: Order, reason?: string): void { o.status = 'cancelled'; o.updated = Date.now(); if (reason) o.reason = reason; }

  cancel(orderId: string): OrderResult {
    const o = this.working().find((x) => x.id === orderId);
    if (!o) return fail('Order is not working');
    this.setCancelled(o, 'Cancelled by user');
    this.hooks.changed();
    return { ok: true, orderId };
  }
  cancelAll(symbol?: Sym): OrderResult {
    for (const o of this.working(symbol)) this.setCancelled(o, 'Cancel all');
    this.hooks.changed();
    return { ok: true };
  }
  modify(orderId: string, patch: { limit?: number; stop?: number; qty?: number }): OrderResult {
    const o = this.working().find((x) => x.id === orderId);
    if (!o) return fail('Order is not working');
    if (patch.limit !== undefined) { if (o.limit === undefined || !this.onGrid(o.symbol, patch.limit)) return fail('Invalid limit price'); o.limit = patch.limit; }
    if (patch.stop !== undefined) { if (o.stop === undefined || !this.onGrid(o.symbol, patch.stop)) return fail('Invalid stop price'); o.stop = patch.stop; if (o.type === 'trail') { const q = this.hub.bidAsk(o.symbol); if (q) o.trail = Math.max(INSTRUMENTS[o.symbol].tickSize, Math.abs(q.last - patch.stop)); } }
    if (patch.qty !== undefined) { if (!Number.isInteger(patch.qty) || patch.qty < 1 || patch.qty > 500) return fail('Invalid quantity'); o.qty = patch.qty; }
    o.updated = Date.now();
    if (o.role === 'stop' && patch.stop !== undefined) this.hooks.protective?.('stop', o.symbol, o.updated, patch.stop);
    if (o.role === 'target' && patch.limit !== undefined) this.hooks.protective?.('target', o.symbol, o.updated, patch.limit);
    this.hooks.changed();
    return { ok: true, orderId };
  }
  closePosition(symbol: Sym): OrderResult {
    if (!isSym(symbol)) return fail('Unknown instrument');
    for (const o of this.working(symbol)) this.setCancelled(o, 'Position flattened');
    const p = this.pos(symbol);
    if (p.qty === 0) { this.hooks.changed(); return { ok: true }; }
    return this.place({ account: this.accountId, symbol, side: p.qty > 0 ? -1 : 1, qty: Math.abs(p.qty), type: 'market', tif: 'DAY' }, 'exit', true);
  }
  reversePosition(symbol: Sym): OrderResult {
    if (!isSym(symbol)) return fail('Unknown instrument');
    const p = this.pos(symbol);
    if (p.qty === 0) return fail('No position to reverse');
    const qty = Math.abs(p.qty), side: Side = p.qty > 0 ? -1 : 1;
    const closed = this.closePosition(symbol);
    if (!closed.ok) return closed;
    return this.place({ account: this.accountId, symbol, side, qty, type: 'market', tif: 'DAY' });
  }

  /** Evaluate working orders against a price mark. `aggr` is the aggressor of a real print (0 = unknown / bar feed). */
  private onPrice(symbol: Sym, last: number, size: number, aggr: Side | 0): void {
    const list = this.working(symbol);
    if (!list.length) return;
    const q = this.hub.bidAsk(symbol);
    if (!q) return;
    for (const o of list) {
      if (o.status !== 'working') continue;
      const buy = o.side > 0;
      if (o.type === 'trail') {
        const next = last - o.side * o.trail!;
        if (buy ? next < o.stop! : next > o.stop!) o.stop = next;
      }
      if ((o.type === 'stop' || o.type === 'trail') && (buy ? last >= o.stop! : last <= o.stop!)) { this.sweep(o); continue; }
      if (o.type === 'stoplimit' && !o.triggered && (buy ? last >= o.stop! : last <= o.stop!)) { o.triggered = true; o.queueAhead = this.displayed(symbol, o.side, o.limit!); o.updated = Date.now(); this.hooks.changed(); }
      if (o.type === 'limit' || (o.type === 'stoplimit' && o.triggered)) {
        const lim = o.limit!;
        // Traded through our price, or the opposite quote reached it: everything resting there has filled.
        if (buy ? last < lim || (q.quoted && q.ask <= lim) : last > lim || (q.quoted && q.bid >= lim)) { this.fill(o, lim, o.qty - o.filled); continue; }
        // Traded at our price by an aggressor on the other side: orders ahead in the queue fill first, then ours — possibly in part.
        if (last === lim && aggr === -o.side && size > 0) {
          const ahead = Math.min(o.queueAhead ?? 0, size);
          o.queueAhead = (o.queueAhead ?? 0) - ahead;
          this.fill(o, lim, Math.min(o.qty - o.filled, size - ahead));
        }
      }
    }
  }

  unrealized(): number {
    let u = 0;
    for (const p of this.state.positions) {
      if (p.qty === 0) continue;
      const q = this.hub.bidAsk(p.symbol);
      if (q) u += (q.last - p.avg) * p.qty * INSTRUMENTS[p.symbol].pointValue;
    }
    return round2(u);
  }

  private lock(reason: string): void {
    const s = this.state;
    if (s.risk.locked) return;
    s.risk.locked = true; s.risk.lockReason = reason;
    for (const o of this.working()) if (o.role === 'entry') this.setCancelled(o, 'Risk lockout');
    this.hooks.notice('error', `Trading locked — ${reason}`);
    if (s.riskSettings.flattenOnLockout) for (const p of s.positions) if (p.qty !== 0) this.closePosition(p.symbol);
    this.hooks.changed();
  }
  unlock(): void { this.state.risk.locked = false; this.state.risk.lockReason = null; this.state.risk.consecLosses = 0; this.hooks.changed(); }

  setRisk(r: RiskSettings): OrderResult {
    const nums: (keyof RiskSettings)[] = ['maxDailyLoss', 'dailyProfitTarget', 'maxPosition', 'maxTrades', 'maxConsecLosses', 'riskPerTrade', 'warnAtPct', 'commissionMini', 'commissionMicro'];
    for (const k of nums) if (typeof r[k] !== 'number' || !Number.isFinite(r[k] as number) || (r[k] as number) < 0) return fail(`Invalid value for ${k}`);
    this.state.riskSettings = { ...DEFAULT_RISK, ...r, guards: sanitizeGuards(r.guards), enabled: !!r.enabled, lockoutOnMaxLoss: !!r.lockoutOnMaxLoss, lockoutOnTarget: !!r.lockoutOnTarget, flattenOnLockout: !!r.flattenOnLockout };
    this.hooks.changed();
    return { ok: true };
  }

  /** Once per second: day rollover, drawdown tracking, loss / target lockouts. */
  tick(now: number): void {
    const s = this.state, r = s.risk, rs = s.riskSettings;
    const day = tradingDayStart(now);
    if (day !== r.dayStart) {
      s.risk = { dayStart: day, realized: 0, commissions: 0, trades: 0, consecLosses: 0, locked: false, lockReason: null, peakNet: 0, maxDrawdown: 0 };
      for (const o of this.working()) if (o.tif === 'DAY') this.setCancelled(o, 'Day order expired');
      this.hooks.changed();
      return;
    }
    const net = round2(r.realized - r.commissions + this.unrealized());
    if (net > r.peakNet) r.peakNet = net;
    if (r.peakNet - net > r.maxDrawdown) r.maxDrawdown = round2(r.peakNet - net);
    if (!rs.enabled || r.locked) return;
    if (rs.lockoutOnMaxLoss && rs.maxDailyLoss > 0 && net <= -rs.maxDailyLoss) this.lock(`daily loss limit of $${rs.maxDailyLoss} reached`);
    else if (rs.lockoutOnTarget && rs.dailyProfitTarget > 0 && net >= rs.dailyProfitTarget) this.lock(`daily profit target of $${rs.dailyProfitTarget} reached`);
  }
}
