import type { Bar, Depth, FeedCaps, ProviderInfo, Sym, Trade } from '../../shared/types';

export interface Backfill { m1: Bar[]; s1: Bar[]; d1?: Bar[] }
export interface ResumePoint { since: number; lastClose: number }

export interface MarketDataSink {
  onTrade(symbol: Sym, trade: Trade): void;
  onDepth(symbol: Sym, depth: Depth): void;
  /** Bar-level update for feeds without a trade stream: replaces/extends 1-minute bars from the first given bar on. */
  onBars(symbol: Sym, m1: Bar[], last: { price: number; t: number }): void;
  /** Estimated 1-minute bars covering the feed's delay (null clears them). Never stored as history. */
  onEstimate(symbol: Sym, bars: Bar[] | null, info: { proxy: string; ratio: number }): void;
  onStatus(): void;
}

/**
 * Provider-independent market-data contract. A provider declares what it can measure (`caps`),
 * supplies history, and pushes either trades + depth or bar updates. Everything downstream —
 * bar building, session levels, analytics, persistence — lives in MarketHub and never talks to a vendor.
 */
export interface MarketDataProvider {
  readonly id: string;
  readonly name: string;
  /** True when prices are generated rather than received from an exchange. */
  readonly simulated: boolean;
  readonly caps: FeedCaps;
  /** Whether stored history may be extended on restart (false = always refetch). */
  readonly resumable: boolean;
  info(): ProviderInfo;
  backfill(now: number, resume: Partial<Record<Sym, ResumePoint>>): Promise<Record<Sym, Backfill>>;
  start(sink: MarketDataSink): void;
  /** Time of the last successful contact with the source (ms), for the watchdog; absent = judged by data received. */
  heartbeat?(): number;
  stop(): void;
}

/**
 * Slot for a licensed real-time CME feed (e.g. Databento GLBX.MDP3, Rithmic, CQG, dxFeed) carrying
 * trades with aggressor side and MBP-10 depth. Inert without credentials: reports `unconfigured`, emits nothing.
 */
export class UnconfiguredLiveProvider implements MarketDataProvider {
  readonly id = 'live';
  readonly name = 'Licensed real-time CME feed';
  readonly simulated = false;
  readonly resumable = false;
  readonly caps: FeedCaps = { orderFlow: true, depth: true, subMinute: true, delayMs: 0 };
  info(): ProviderInfo {
    return { id: this.id, name: this.name, simulated: false, status: 'unconfigured', caps: this.caps, detail: 'Needs a paid CME data licence and an adapter. Real-time order flow, footprint and depth require this — see README → Going live.' };
  }
  async backfill(): Promise<Record<Sym, Backfill>> { throw new Error('Live market-data provider is not configured'); }
  start(): void { /* nothing to connect to */ }
  stop(): void { /* nothing to stop */ }
}
