/**
 * Market data through the user's own Tradovate login and CME data subscription.
 * Quotes, depth (DOM) and minute bars come from Tradovate. Trades are reconstructed from the quote
 * stream (last trade + cumulative volume), so each print's aggressor side is INFERRED by comparing its
 * price to the prevailing bid/offer — labelled as such in the feed description.
 */
import type { Bar, FeedCaps, ProviderInfo, Side, Sym } from '../../shared/types';
import { SYMBOLS } from '../../shared/types';
import { MIN, tradingDayStart, HOUR } from '../../shared/sessions';
import type { Backfill, MarketDataProvider, MarketDataSink } from '../providers/MarketDataProvider';
import { TvSocket } from './client';
import type { TradovateSession } from './session';

interface TvBar { timestamp: string; open: number; high: number; low: number; close: number; upVolume?: number; downVolume?: number; bidVolume?: number; offerVolume?: number; upTicks?: number; downTicks?: number }

export function tvBarToBar(b: TvBar, daily = false): Bar | null {
  const t0 = Date.parse(b.timestamp);
  if (!Number.isFinite(t0) || !(b.high >= b.low) || b.low <= 0) return null;
  const bv = Number(b.bidVolume ?? 0), av = Number(b.offerVolume ?? 0);
  const v = bv + av || Number(b.upVolume ?? 0) + Number(b.downVolume ?? 0);
  return { t: daily ? tradingDayStart(t0 + 12 * HOUR) : Math.floor(t0 / MIN) * MIN, o: b.open, h: b.high, l: b.low, c: b.close, v, bv, av, n: Number(b.upTicks ?? 0) + Number(b.downTicks ?? 0), fp: [] };
}

export class TradovateMarketData implements MarketDataProvider {
  readonly id = 'tradovate';
  readonly name = 'Tradovate market data';
  readonly simulated = false;
  readonly resumable = false;
  readonly caps: FeedCaps = { orderFlow: true, depth: true, subMinute: true, delayMs: 0 };
  private sock: TvSocket | null = null;
  private error = '';
  private bySymbolId = new Map<number, Sym>();

  constructor(private session: TradovateSession) {}

  info(): ProviderInfo {
    const ok = this.session.status === 'connected' && !!this.session.client?.tokens?.mdAccessToken;
    return { id: this.id, name: `${this.name} (${this.session.env})`, simulated: false, caps: this.caps, status: this.sock ? 'connected' : ok ? 'disconnected' : 'unconfigured',
      detail: this.error || (ok ? 'Real-time quotes, depth and bars from your Tradovate login (requires your CME data subscription). Bid/ask volume per bar is measured; per-trade aggressor side is inferred from the quote.' : 'Sign in to Tradovate to use its market data.') };
  }

  private async open(): Promise<TvSocket> {
    if (this.sock) return this.sock;
    const c = this.session.client;
    if (!c?.tokens?.mdAccessToken) throw new Error('This Tradovate login has no market-data access token (no API market-data entitlement).');
    const s = new TvSocket(c.urls.md, () => this.session.client?.tokens?.mdAccessToken ?? null);
    await s.connect();
    this.sock = s;
    return s;
  }

  /** Request bars and collect them until the historical chunk ends. */
  private async chart(s: TvSocket, symbol: string, type: 'MinuteBar' | 'DailyBar', count: number): Promise<Bar[]> {
    const bars = new Map<number, Bar>();
    let done: () => void = () => undefined;
    const finished = new Promise<void>((r) => { done = r; });
    let ids: number[] = [];
    const prev = s.onEvent;
    s.onEvent = (e, d) => {
      if (e !== 'chart') return prev(e, d);
      for (const ch of ((d as { charts?: { id: number; eoh?: boolean; bars?: TvBar[] }[] })?.charts ?? [])) {
        if (ids.length && !ids.includes(ch.id)) continue;
        for (const b of ch.bars ?? []) { const x = tvBarToBar(b, type === 'DailyBar'); if (x) bars.set(x.t, x); }
        if (ch.eoh) done();
      }
    };
    try {
      const r = await s.request<{ historicalId?: number; realtimeId?: number }>('md/getchart', '', { symbol, chartDescription: { underlyingType: type, elementSize: 1, elementSizeUnit: 'UnderlyingUnits', withHistogram: false }, timeRange: { asMuchAsElements: count } });
      ids = [r?.historicalId, r?.realtimeId].filter((x): x is number => typeof x === 'number');
      await Promise.race([finished, new Promise((r2) => setTimeout(r2, 12_000))]);
      if (r?.realtimeId != null) void s.request('md/cancelchart', '', { subscriptionId: r.realtimeId }).catch(() => undefined);
    } finally { s.onEvent = prev; }
    return [...bars.values()].sort((a, b) => a.t - b.t);
  }

  async backfill(): Promise<Record<Sym, Backfill>> {
    const s = await this.open();
    const out = {} as Record<Sym, Backfill>;
    for (const sym of SYMBOLS) {
      const c = this.session.contracts[sym];
      if (!c) throw new Error(`No Tradovate contract for ${sym}`);
      this.bySymbolId.set(c.id, sym);
      const m1 = await this.chart(s, c.name, 'MinuteBar', 7000);
      if (!m1.length) throw new Error(`Tradovate returned no ${c.name} bars — check the account's CME market-data subscription.`);
      out[sym] = { m1, s1: [], d1: await this.chart(s, c.name, 'DailyBar', 500) };
    }
    return out;
  }

  start(sink: MarketDataSink): void {
    const s = this.sock;
    if (!s) return;
    const book = new Map<Sym, { bid: number; ask: number; vol: number; last: number }>();
    s.onEvent = (e, d) => {
      if (e !== 'md') return;
      const md = d as { quotes?: { contractId: number; timestamp: string; entries: Record<string, { price?: number; size?: number }> }[]; doms?: { contractId: number; timestamp: string; bids: { price: number; size: number }[]; offers: { price: number; size: number }[] }[] };
      for (const q of md.quotes ?? []) {
        const sym = this.bySymbolId.get(q.contractId);
        if (!sym) continue;
        const st = book.get(sym) ?? { bid: NaN, ask: NaN, vol: NaN, last: NaN };
        const E = q.entries ?? {};
        if (E.Bid?.price) st.bid = E.Bid.price;
        if (E.Offer?.price) st.ask = E.Offer.price;
        const vol = E.TotalTradeVolume?.size, px = E.Trade?.price;
        if (typeof vol === 'number' && typeof px === 'number') {
          if (Number.isFinite(st.vol) && vol > st.vol) {
            const aggr: Side = px >= st.ask ? 1 : px <= st.bid ? -1 : px > st.last ? 1 : px < st.last ? -1 : 1;
            sink.onTrade(sym, { t: Date.parse(q.timestamp) || Date.now(), p: px, s: vol - st.vol, a: aggr });
          }
          st.vol = vol; st.last = px;
        }
        book.set(sym, st);
      }
      for (const dm of md.doms ?? []) {
        const sym = this.bySymbolId.get(dm.contractId);
        if (!sym || !dm.bids?.length || !dm.offers?.length) continue;
        sink.onDepth(sym, { t: Date.parse(dm.timestamp) || Date.now(), bids: dm.bids.slice(0, 10).map((x) => [x.price, x.size]), asks: dm.offers.slice(0, 10).map((x) => [x.price, x.size]) });
      }
    };
    s.onClose = (reason) => { this.error = `Tradovate market data disconnected: ${reason}`; this.sock = null; sink.onStatus(); };
    for (const sym of SYMBOLS) {
      const c = this.session.contracts[sym];
      if (!c) continue;
      void s.request('md/subscribequote', '', { symbol: c.name }).catch((e) => { this.error = `Quote subscription failed: ${(e as Error).message}`; });
      void s.request('md/subscribedom', '', { symbol: c.name }).catch(() => undefined);
    }
    sink.onStatus();
  }

  stop(): void { this.sock?.close(); this.sock = null; }
}
