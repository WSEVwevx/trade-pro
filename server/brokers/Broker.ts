import type { AccountSnapshot, OrderRequest, ProviderInfo, Sym } from '../../shared/types';
import { DEFAULT_RISK } from '../../shared/risk';

export interface OrderResult { ok: boolean; reason?: string; orderId?: string; /** Rule warnings (order still accepted). */ warnings?: string[] }

/** Broker-independent execution contract. Paper and live adapters implement the same surface. */
export interface Broker {
  readonly id: string;
  readonly accountId: string;
  info(): ProviderInfo;
  snapshot(): AccountSnapshot;
  // Paper fills synchronously; real brokers answer asynchronously.
  place(req: OrderRequest): OrderResult | Promise<OrderResult>;
  cancel(orderId: string): OrderResult | Promise<OrderResult>;
  cancelAll(symbol?: Sym): OrderResult | Promise<OrderResult>;
  modify(orderId: string, patch: { limit?: number; stop?: number; qty?: number }): OrderResult | Promise<OrderResult>;
  closePosition(symbol: Sym): OrderResult | Promise<OrderResult>;
  reversePosition(symbol: Sym): OrderResult | Promise<OrderResult>;
}

/**
 * Live-broker slot. No adapter is configured, so every order is refused — the platform never
 * reports a live order as accepted without a real, authenticated broker session.
 * Implement this interface against your broker's API (Rithmic, Tradovate, IBKR, CQG …) to enable it.
 */
export class UnconfiguredLiveBroker implements Broker {
  readonly id = 'live';
  readonly accountId = 'LIVE';
  private refuse(): OrderResult { return { ok: false, reason: 'No live broker connected. Live trading requires a configured, authenticated broker adapter.' }; }
  info(): ProviderInfo { return { id: 'live', name: 'Live broker', simulated: false, status: 'unconfigured', detail: 'No broker adapter or credentials configured (see README → Going live).' }; }
  snapshot(): AccountSnapshot {
    return { id: this.accountId, name: 'Live account', simulated: false, connected: false, broker: 'Not connected', balance: 0, orders: [], positions: [], fills: [],
      risk: { dayStart: 0, realized: 0, commissions: 0, trades: 0, consecLosses: 0, locked: false, lockReason: null, peakNet: 0, maxDrawdown: 0 }, riskSettings: DEFAULT_RISK };
  }
  place(): OrderResult { return this.refuse(); }
  cancel(): OrderResult { return this.refuse(); }
  cancelAll(): OrderResult { return this.refuse(); }
  modify(): OrderResult { return this.refuse(); }
  closePosition(): OrderResult { return this.refuse(); }
  reversePosition(): OrderResult { return this.refuse(); }
}
