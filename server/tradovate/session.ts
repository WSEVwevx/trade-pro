/**
 * Tradovate session: signs in, mirrors the user's accounts / positions / orders / fills, and exposes
 * one Broker per Tradovate account (including prop-firm accounts the login can see).
 *
 * Sync: the trading WebSocket's user/syncrequest snapshot plus live "props" events. If that is refused,
 * it falls back to polling the REST list endpoints. Trade Pro's own risk limits are checked before any
 * order is sent; Tradovate (and a prop firm's own rules engine) still apply theirs.
 */
import { INSTRUMENTS, isSym, type AccountSnapshot, type Fill, type Order, type OrderRequest, type OrderStatus, type OrderType, type Position, type ProviderInfo, type RiskSettings, type RiskState, type Side, type Sym } from '../../shared/types';
import { checkOrder, commission, round2 } from '../../shared/risk';
import { blockReason, guardOrder, protectiveStopOf, refPriceOf, type GuardEnv } from '../../shared/guard';
import { frontMonth, symFromContract } from '../../shared/contracts';
import { tradingDayStart } from '../../shared/sessions';
import type { Broker, OrderResult } from '../brokers/Broker';
import { TradovateClient, TvError, TvSocket, type TvCredentials, type TvEnv } from './client';

type Ent = Record<string, unknown> & { id: number };
const PLURAL: Record<string, string> = { account: 'accounts', position: 'positions', order: 'orders', orderVersion: 'orderVersions', fill: 'fills', contract: 'contracts', cashBalance: 'cashBalances' };
const LIST: Record<string, string> = { accounts: '/account/list', positions: '/position/list', orders: '/order/list', orderVersions: '/orderVersion/list', fills: '/fill/list', cashBalances: '/cashBalance/list' };
const WORKING = new Set(['Working', 'PendingNew', 'PendingReplace', 'PendingCancel', 'Suspended']);
const TYPE_TO_TV: Partial<Record<OrderType, string>> = { market: 'Market', limit: 'Limit', stop: 'Stop', stoplimit: 'StopLimit' };
const TV_TO_TYPE: Record<string, OrderType> = { Market: 'market', Limit: 'limit', Stop: 'stop', StopLimit: 'stoplimit', TrailingStop: 'trail', TrailingStopLimit: 'trail' };

export interface SessionHooks {
  changed(): void;
  notice(level: 'info' | 'warn' | 'error', text: string): void;
  lastPrice(s: Sym): number | null;
  risk(): RiskSettings;
  /** News calendar and last losing exit for the personal guardrails. */
  guardEnv?(account: string): GuardEnv;
}
export type TvStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export class TradovateSession {
  status: TvStatus = 'disconnected';
  error = '';
  env: TvEnv = 'demo';
  user = '';
  syncMode: 'socket' | 'poll' | '' = '';
  client: TradovateClient | null = null;
  readonly contracts: Partial<Record<Sym, { id: number; name: string }>> = {};
  private store = new Map<string, Map<number, Ent>>();
  private socket: TvSocket | null = null;
  private poller: NodeJS.Timeout | null = null;
  private brokers = new Map<number, TradovateAccountBroker>();
  private locks = new Map<number, string>();

  constructor(private device: string, private hooks: SessionHooks) {}

  info(): ProviderInfo {
    return { id: 'tradovate', name: `Tradovate (${this.env})`, simulated: false, status: this.status === 'connected' ? 'connected' : this.status === 'connecting' ? 'connecting' : this.status === 'error' ? 'disconnected' : 'unconfigured',
      detail: this.status === 'connected' ? `Signed in as ${this.user} · ${this.accounts().length} account(s) · sync via ${this.syncMode === 'socket' ? 'live events' : 'polling'}` : this.error || 'Not signed in.' };
  }

  table(k: string) { let m = this.store.get(k); if (!m) { m = new Map(); this.store.set(k, m); } return m; }
  accounts(): Ent[] { return [...this.table('accounts').values()].filter((a) => a.active !== false); }
  brokerList(): TradovateAccountBroker[] { return this.accounts().map((a) => this.brokerFor(a)); }
  private brokerFor(a: Ent) { let b = this.brokers.get(a.id); if (!b) { b = new TradovateAccountBroker(this, a.id); this.brokers.set(a.id, b); } return b; }
  account(id: number) { return this.table('accounts').get(id); }
  contractName(id: unknown): string | null { const c = this.table('contracts').get(Number(id)); return c ? String(c.name) : null; }

  async connect(env: TvEnv, creds: TvCredentials): Promise<void> {
    this.disconnect();
    this.env = env; this.status = 'connecting'; this.error = ''; this.hooks.changed();
    const client = new TradovateClient(env, this.device);
    this.client = client;
    client.onExpired = (reason) => { if (this.client !== client) return; this.fail(reason); };
    try {
      const t = await client.login(creds);
      if (this.client !== client) return;
      this.user = t.name;
      await this.resolveContracts();
      try { await this.startSocket(t.userId); this.syncMode = 'socket'; }
      catch (e) { this.hooks.notice('warn', `Tradovate live sync unavailable (${(e as Error).message}); polling instead.`); await this.poll(); this.poller = setInterval(() => void this.poll().catch(() => undefined), 3000); this.syncMode = 'poll'; }
      this.status = 'connected';
      this.hooks.notice('info', `Connected to Tradovate ${env} as ${this.user}: ${this.accounts().map((a) => a.name).join(', ') || 'no active accounts'}`);
    } catch (e) {
      this.fail((e as Error).message);
      throw e;
    } finally { this.hooks.changed(); }
  }

  private fail(reason: string) {
    this.stop();
    this.status = 'error'; this.error = reason;
    this.hooks.notice('error', reason);
    this.hooks.changed();
  }

  private stop() {
    this.socket?.close(); this.socket = null;
    if (this.poller) clearInterval(this.poller); this.poller = null;
    this.client?.close(); this.client = null;
  }

  disconnect() {
    const was = this.status !== 'disconnected';
    this.stop();
    this.store.clear(); this.brokers.clear(); this.locks.clear();
    this.status = 'disconnected'; this.error = ''; this.syncMode = '';
    if (was) this.hooks.changed();
  }

  /** Find the front-month contract id for each instrument (needed to place orders and read positions). */
  private async resolveContracts() {
    for (const s of ['NQ', 'ES', 'MNQ', 'MES'] as Sym[]) {
      const fm = frontMonth(s, Date.now());
      for (const name of [fm.name, `${s}${fm.name.slice(-2, -1)}${fm.year % 100}`]) {
        try {
          const c = await this.client!.get<Ent | null>(`/contract/find?name=${encodeURIComponent(name)}`);
          if (c && typeof c.id === 'number') { this.contracts[s] = { id: c.id, name: String(c.name ?? name) }; this.table('contracts').set(c.id, c); break; }
        } catch (e) { if (e instanceof TvError && e.kind === 'auth') throw e; }
      }
    }
  }

  private async startSocket(userId: number) {
    const sock = new TvSocket(this.client!.urls.ws, () => this.client?.tokens?.accessToken ?? null);
    sock.onEvent = (e, d) => this.onEvent(e, d);
    sock.onClose = (reason) => { if (this.socket !== sock) return; this.hooks.notice('warn', `Tradovate connection dropped (${reason}); reconnecting…`); void this.reconnect(userId); };
    await sock.connect();
    this.socket = sock;
    const snap = await sock.request<Record<string, unknown>>('user/syncrequest', '', { users: [userId] });
    this.applySnapshot(snap);
  }

  private async reconnect(userId: number, attempt = 0) {
    if (!this.client || this.status === 'disconnected') return;
    await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** attempt)));
    if (!this.client) return;
    try { await this.startSocket(userId); this.hooks.notice('info', 'Tradovate connection restored'); this.hooks.changed(); }
    catch { if (attempt < 6) void this.reconnect(userId, attempt + 1); else this.fail('Lost the Tradovate connection. Sign in again.'); }
  }

  applySnapshot(snap: Record<string, unknown> | null) {
    if (!snap) return;
    for (const key of Object.values(PLURAL)) {
      const arr = snap[key];
      if (!Array.isArray(arr)) continue;
      const t = this.table(key);
      if (key !== 'contracts') t.clear();
      for (const e of arr as Ent[]) if (typeof e?.id === 'number') t.set(e.id, e);
    }
    void this.fillContracts();
    this.hooks.changed();
  }

  private onEvent(e: string, d: unknown) {
    if (e === 'shutdown') { this.fail('Tradovate closed the session (signed in elsewhere or maintenance)'); return; }
    if (e !== 'props') return;
    const p = d as { entityType?: string; eventType?: string; entity?: Ent };
    const key = p?.entityType ? PLURAL[p.entityType] : undefined;
    if (!key || !p.entity || typeof p.entity.id !== 'number') return;
    if (p.eventType === 'Deleted') this.table(key).delete(p.entity.id); else this.table(key).set(p.entity.id, p.entity);
    if (key === 'fills' && p.eventType === 'Created') {
      const f = p.entity;
      this.hooks.notice('info', `Tradovate fill: ${f.action === 'Buy' ? 'BUY' : 'SELL'} ${f.qty} ${this.contractName(f.contractId) ?? ''} @ ${f.price}`);
    }
    if (key === 'positions' || key === 'orders' || key === 'fills') void this.fillContracts();
    this.hooks.changed();
  }

  async poll() {
    if (!this.client) return;
    const lists = await Promise.all(Object.entries(LIST).map(async ([k, p]) => [k, await this.client!.get<Ent[]>(p)] as const));
    this.applySnapshot(Object.fromEntries(lists));
  }

  private async fillContracts() {
    const known = this.table('contracts');
    const need = new Set<number>();
    for (const k of ['positions', 'orders', 'fills']) for (const e of this.table(k).values()) { const id = Number(e.contractId); if (id && !known.has(id)) need.add(id); }
    if (!need.size || !this.client) return;
    try {
      const items = await this.client.get<Ent[]>(`/contract/items?ids=${[...need].join(',')}`);
      for (const c of items ?? []) if (typeof c?.id === 'number') known.set(c.id, c);
      this.hooks.changed();
    } catch { /* names fill in on a later sync */ }
  }

  // ── Per-account views ──────────────────────────────────────────────────
  lock(accountId: number, reason: string) { if (!this.locks.has(accountId)) { this.locks.set(accountId, reason); this.hooks.notice('error', `${this.account(accountId)?.name}: Trade Pro locked new entries — ${reason}`); this.hooks.changed(); } }
  unlock(accountId: number) { this.locks.delete(accountId); this.hooks.changed(); }
  lockOf(accountId: number) { return this.locks.get(accountId) ?? null; }
  risk() { return this.hooks.risk(); }
  guardEnv(account: string): GuardEnv { return this.hooks.guardEnv?.(account) ?? { events: [], lastLossAt: null }; }
  last(s: Sym) { return this.hooks.lastPrice(s); }
  notice(level: 'info' | 'warn' | 'error', text: string) { this.hooks.notice(level, text); }
  changed() { this.hooks.changed(); }
}

export class TradovateAccountBroker implements Broker {
  readonly id = 'tradovate';
  readonly accountId: string;
  constructor(private s: TradovateSession, readonly tvId: number) { this.accountId = `TV-${s.env.toUpperCase()}-${tvId}`; }

  private get acct() { return this.s.account(this.tvId); }
  info(): ProviderInfo { return this.s.info(); }

  private sym(contractId: unknown): Sym | null { const n = this.s.contractName(contractId); return n ? symFromContract(n) : null; }
  private orderEnts() { return [...this.s.table('orders').values()].filter((o) => o.accountId === this.tvId); }
  private latestVersions() {
    const v = new Map<number, Ent>();
    for (const e of this.s.table('orderVersions').values()) { const cur = v.get(Number(e.orderId)); if (!cur || e.id > cur.id) v.set(Number(e.orderId), e); }
    return v;
  }

  positions(): Position[] {
    const out: Position[] = [];
    for (const p of this.s.table('positions').values()) {
      if (p.accountId !== this.tvId || !Number(p.netPos)) continue;
      const symbol = this.sym(p.contractId);
      if (symbol) out.push({ account: this.accountId, symbol, qty: Number(p.netPos), avg: Number(p.netPrice), openedAt: Date.parse(String(p.timestamp)) || 0 });
    }
    return out;
  }

  fills(): Fill[] {
    const out: Fill[] = [];
    for (const f of this.s.table('fills').values()) {
      const symbol = this.sym(f.contractId);
      const ord = this.s.table('orders').get(Number(f.orderId));
      if (!symbol || (ord && ord.accountId !== this.tvId) || (!ord && f.accountId !== undefined && f.accountId !== this.tvId)) continue;
      if (!ord && f.accountId === undefined) continue;
      out.push({ id: String(f.id), orderId: String(f.orderId), account: this.accountId, symbol, side: f.action === 'Buy' ? 1 : -1, qty: Number(f.qty), price: Number(f.price), t: Date.parse(String(f.timestamp)) || 0, commission: 0 });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  orders(): Order[] {
    const versions = this.latestVersions();
    const fills = this.fills();
    const out: Order[] = [];
    for (const o of this.orderEnts()) {
      const symbol = this.sym(o.contractId);
      if (!symbol) continue;
      const v = versions.get(o.id) ?? {} as Ent;
      const mine = fills.filter((f) => f.orderId === String(o.id));
      const filled = mine.reduce((s, f) => s + f.qty, 0);
      const st = String(o.ordStatus);
      const status: OrderStatus = WORKING.has(st) ? 'working' : st === 'Filled' ? 'filled' : st === 'Rejected' ? 'rejected' : 'cancelled';
      const t = Date.parse(String(o.timestamp)) || 0;
      out.push({
        id: String(o.id), account: this.accountId, symbol, side: o.action === 'Buy' ? 1 : -1, qty: Number(v.orderQty ?? filled) || filled, type: TV_TO_TYPE[String(v.orderType)] ?? 'market',
        limit: v.price != null ? Number(v.price) : undefined, stop: v.stopPrice != null ? Number(v.stopPrice) : undefined, tif: v.timeInForce === 'GTC' ? 'GTC' : 'DAY',
        status, filled, avgFill: filled ? mine.reduce((s, f) => s + f.qty * f.price, 0) / filled : null, created: t, updated: t, role: o.parentId ? 'stop' : 'entry',
        reason: st === 'Rejected' ? String(v.text ?? 'Rejected by Tradovate') : undefined,
      });
    }
    return out.sort((a, b) => a.created - b.created);
  }

  private riskState(): RiskState {
    const day = tradingDayStart(Date.now());
    const cash = [...this.s.table('cashBalances').values()].filter((c) => c.accountId === this.tvId).sort((a, b) => b.id - a.id)[0];
    const realized = Number(cash?.realizedPnL ?? 0) || 0;
    const fillsToday = this.fills().filter((f) => f.t >= day);
    const lock = this.s.lockOf(this.tvId);
    return { dayStart: day, realized: round2(realized), commissions: 0, trades: new Set(fillsToday.map((f) => f.orderId)).size, consecLosses: 0, locked: !!lock, lockReason: lock, peakNet: 0, maxDrawdown: 0 };
  }

  unrealized(): number {
    let u = 0;
    for (const p of this.positions()) { const l = this.s.last(p.symbol); if (l != null) u += (l - p.avg) * p.qty * INSTRUMENTS[p.symbol].pointValue; }
    return round2(u);
  }

  snapshot(): AccountSnapshot {
    const a = this.acct;
    const cash = [...this.s.table('cashBalances').values()].filter((c) => c.accountId === this.tvId).sort((x, y) => y.id - x.id)[0];
    const orders = this.orders();
    const done = orders.filter((o) => o.status !== 'working').slice(-200), working = orders.filter((o) => o.status === 'working');
    return {
      id: this.accountId, name: `${a?.name ?? this.tvId} · Tradovate ${this.s.env}`, simulated: this.s.env === 'demo', connected: this.s.status === 'connected', broker: `Tradovate ${this.s.env}`,
      balance: Number(cash?.amount ?? 0) || 0, orders: [...done, ...working], positions: this.positions(), fills: this.fills().slice(-300), risk: this.riskState(), riskSettings: this.s.risk(),
    };
  }

  /** Trade Pro's daily-loss lockout on top of whatever Tradovate or the prop firm enforce. */
  tick() {
    const rs = this.s.risk();
    if (!rs.enabled || !rs.lockoutOnMaxLoss || rs.maxDailyLoss <= 0 || this.s.lockOf(this.tvId)) return;
    const net = this.riskState().realized + this.unrealized();
    if (net <= -rs.maxDailyLoss) this.s.lock(this.tvId, `daily loss limit of $${rs.maxDailyLoss} reached`);
  }

  private fail(reason: string): OrderResult { return { ok: false, reason }; }
  private async withWarnings(p: Promise<OrderResult>, warnings?: string[]): Promise<OrderResult> { const r = await p; return r.ok && warnings ? { ...r, warnings } : r; }
  private async send(p: string, body: Record<string, unknown>): Promise<OrderResult> {
    const c = this.s.client;
    if (!c || this.s.status !== 'connected') return this.fail('Tradovate is not connected');
    try {
      const r = await c.post<Record<string, unknown>>(p, body);
      if (r?.failureReason || r?.errorText) return this.fail(`Tradovate rejected the order: ${String(r.failureText || r.errorText || r.failureReason)}`);
      if (this.s.syncMode === 'poll') void this.s.poll().catch(() => undefined);
      return { ok: true, orderId: r?.orderId != null ? String(r.orderId) : undefined };
    } catch (e) { return this.fail((e as Error).message); }
  }

  async place(req: OrderRequest): Promise<OrderResult> {
    const a = this.acct;
    if (!a) return this.fail('Unknown Tradovate account');
    if (!isSym(req.symbol)) return this.fail('Unknown instrument');
    if (req.side !== 1 && req.side !== -1) return this.fail('Invalid side');
    if (!Number.isInteger(req.qty) || req.qty < 1 || req.qty > 500) return this.fail('Quantity must be a whole number between 1 and 500');
    const tvType = TYPE_TO_TV[req.type];
    if (!tvType) return this.fail('Trailing stops are not supported on Tradovate through Trade Pro yet');
    const contract = this.s.contracts[req.symbol];
    if (!contract) return this.fail(`Could not find the ${req.symbol} front-month contract on Tradovate`);
    const tick = INSTRUMENTS[req.symbol].tickSize;
    const grid = (p: unknown) => typeof p === 'number' && p > 0 && Math.abs(p / tick - Math.round(p / tick)) < 1e-6;
    if ((req.type === 'limit' || req.type === 'stoplimit') && !grid(req.limit)) return this.fail('Limit price must be a valid tick price');
    if ((req.type === 'stop' || req.type === 'stoplimit') && !grid(req.stop)) return this.fail('Stop price must be a valid tick price');
    const pos = this.positions().find((p) => p.symbol === req.symbol)?.qty ?? 0;
    const same = this.orders().filter((o) => o.status === 'working' && o.symbol === req.symbol && o.role === 'entry' && o.side === req.side).reduce((s, o) => s + o.qty - o.filled, 0);
    const rs = this.riskState();
    const why = checkOrder(this.s.risk(), { locked: rs.locked, lockReason: rs.lockReason, posQty: pos, workingSameSide: same, tradesToday: rs.trades, side: req.side, qty: req.qty });
    if (why) return this.fail(why);
    const rset = this.s.risk(), env = this.s.guardEnv(this.accountId);
    const ref = refPriceOf(req, this.s.last(req.symbol));
    const findings = guardOrder(rset, {
      now: Date.now(), symbol: req.symbol, side: req.side, qty: req.qty, posQty: pos, refPrice: ref,
      stopPrice: protectiveStopOf(req, ref, this.orders(), pos),
      dayNet: round2(rs.realized + this.unrealized()), commissionRT: 2 * commission(req.symbol, 1, rset), events: env.events, lastLossAt: env.lastLossAt,
    });
    const block = blockReason(findings);
    if (block) return this.fail(block);
    const warnings = findings.length ? findings.map((f) => f.text) : undefined;
    const body: Record<string, unknown> = {
      accountSpec: a.name, accountId: a.id, action: req.side > 0 ? 'Buy' : 'Sell', symbol: contract.name, orderQty: req.qty, orderType: tvType,
      timeInForce: req.tif === 'GTC' ? 'GTC' : 'Day', isAutomated: false,
    };
    if (req.limit !== undefined && (req.type === 'limit' || req.type === 'stoplimit')) body.price = req.limit;
    if (req.stop !== undefined && (req.type === 'stop' || req.type === 'stoplimit')) body.stopPrice = req.stop;
    const b = req.bracket;
    if (b && (b.stopTicks || b.targetTicks)) {
      if (b.trailing) return this.fail('Trailing bracket stops are not supported on Tradovate through Trade Pro yet');
      // Bracket prices are fixed from the expected entry: the limit price, the stop price, or the last price for market orders.
      const ref = req.type === 'limit' ? req.limit : req.type === 'market' ? this.s.last(req.symbol) : req.stop;
      if (ref == null) return this.fail('No price available to place the bracket');
      const exit = req.side > 0 ? 'Sell' : 'Buy';
      const r = (x: number) => Math.round(x / tick) * tick;
      if (b.targetTicks) body.bracket1 = { action: exit, orderType: 'Limit', price: r(ref + req.side * b.targetTicks * tick) };
      if (b.stopTicks) body[b.targetTicks ? 'bracket2' : 'bracket1'] = { action: exit, orderType: 'Stop', stopPrice: r(ref - req.side * b.stopTicks * tick) };
      return this.withWarnings(this.send('/order/placeoso', body), warnings);
    }
    return this.withWarnings(this.send('/order/placeorder', body), warnings);
  }

  async cancel(orderId: string) { return this.send('/order/cancelorder', { orderId: Number(orderId) }); }
  async cancelAll(symbol?: Sym) {
    const list = this.orders().filter((o) => o.status === 'working' && (!symbol || o.symbol === symbol));
    const results = await Promise.all(list.map((o) => this.cancel(o.id)));
    const bad = results.find((r) => !r.ok);
    return bad ?? { ok: true };
  }
  async modify(orderId: string, patch: { limit?: number; stop?: number; qty?: number }) {
    const o = this.orders().find((x) => x.id === orderId && x.status === 'working');
    if (!o) return this.fail('Order is not working');
    const body: Record<string, unknown> = { orderId: Number(orderId), orderQty: patch.qty ?? o.qty, orderType: TYPE_TO_TV[o.type] ?? 'Limit', timeInForce: o.tif === 'GTC' ? 'GTC' : 'Day', isAutomated: false };
    const price = patch.limit ?? o.limit, stop = patch.stop ?? o.stop;
    if (price !== undefined) body.price = price;
    if (stop !== undefined) body.stopPrice = stop;
    return this.send('/order/modifyorder', body);
  }
  async closePosition(symbol: Sym) {
    const c = this.s.contracts[symbol];
    const p = [...this.s.table('positions').values()].find((x) => x.accountId === this.tvId && this.sym(x.contractId) === symbol && Number(x.netPos));
    if (!p && !c) return this.fail(`No ${symbol} position`);
    return this.send('/order/liquidateposition', { accountId: this.tvId, contractId: p ? p.contractId : c!.id, admin: false });
  }
  async reversePosition(symbol: Sym) {
    const pos = this.positions().find((p) => p.symbol === symbol);
    if (!pos) return this.fail('No position to reverse');
    const closed = await this.closePosition(symbol);
    if (!closed.ok) return closed;
    return this.place({ account: this.accountId, symbol, side: (pos.qty > 0 ? -1 : 1) as Side, qty: Math.abs(pos.qty), type: 'market', tif: 'DAY' });
  }
}
