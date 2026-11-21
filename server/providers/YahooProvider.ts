/**
 * Delayed real market data from Yahoo Finance's public chart endpoint.
 *
 * What it is: genuine CME front-month OHLCV bars for NQ / ES / MNQ / MES, delayed by roughly 10 minutes.
 * What it is not: an official or licensed API (it is undocumented and may change or rate-limit without
 * notice), and it carries no trade prints, aggressor side or order book. Order-flow features are therefore
 * reported as unavailable rather than approximated. Intended for personal, non-commercial evaluation.
 */
import type { Bar, FeedCaps, ProviderInfo, Sym } from '../../shared/types';
import { SYMBOLS } from '../../shared/types';
import { HOUR, MIN, tradingDayStart } from '../../shared/sessions';
import { estimateFromProxy } from '../../shared/estimate';
import type { Backfill, MarketDataProvider, MarketDataSink } from './MarketDataProvider';

const TICKER: Record<Sym, string> = { NQ: 'NQ=F', ES: 'ES=F', MNQ: 'MNQ=F', MES: 'MES=F' };
/** Live-quoted ETFs tracking the same index, used only to estimate across the futures delay. */
const PROXY: Record<Sym, string> = { NQ: 'QQQ', MNQ: 'QQQ', ES: 'SPY', MES: 'SPY' };
const BASE = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const POLL_MS = 20_000;

interface Chart { meta: { regularMarketPrice?: number; regularMarketTime?: number; shortName?: string }; timestamp?: number[]; indicators: { quote: { open: (number | null)[]; high: (number | null)[]; low: (number | null)[]; close: (number | null)[]; volume: (number | null)[] }[] } }

async function fetchChart(symbol: Sym | string, interval: string, range: string): Promise<Chart> {
  const res = await fetch(`${BASE}${encodeURIComponent(TICKER[symbol as Sym] ?? symbol)}?interval=${interval}&range=${range}&includePrePost=true`, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Yahoo ${symbol} ${interval}: HTTP ${res.status}`);
  const body = (await res.json()) as { chart?: { result?: Chart[]; error?: { description?: string } } };
  const r = body.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo ${symbol}: ${body.chart?.error?.description ?? 'empty response'}`);
  return r;
}

/** Convert a chart payload to bars. Rows with missing fields and the unaligned "current" row are dropped. */
function toBars(c: Chart, stepMs: number, daily = false): Bar[] {
  const ts = c.timestamp ?? [], q = c.indicators.quote[0];
  const out: Bar[] = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open[i], h = q.high[i], l = q.low[i], cl = q.close[i];
    if (o == null || h == null || l == null || cl == null || !(h >= l) || l <= 0) continue;
    let t = ts[i] * 1000;
    if (daily) t = tradingDayStart(t + 12 * HOUR); // Yahoo stamps daily bars at 00:00 ET of the session date
    else if (t % stepMs !== 0) continue;
    if (out.length && t <= out[out.length - 1].t) continue;
    // bv / av / fp stay empty: this feed does not report aggressor side or volume-at-price.
    out.push({ t, o, h, l, c: cl, v: q.volume[i] ?? 0, bv: 0, av: 0, n: 0, fp: [] });
  }
  return out;
}

export class YahooProvider implements MarketDataProvider {
  readonly id = 'yahoo';
  readonly name = 'Yahoo Finance (delayed)';
  readonly simulated = false;
  readonly resumable = false;
  readonly caps: FeedCaps = { orderFlow: false, depth: false, subMinute: false, delayMs: 10 * MIN };
  private timer: NodeJS.Timeout | null = null;
  private lastOk = 0;
  private error = '';
  private contract = '';
  private estimating = '';

  info(): ProviderInfo {
    const live = this.timer !== null && Date.now() - this.lastOk < 3 * POLL_MS;
    return {
      id: this.id, name: this.name, simulated: false, caps: this.caps,
      status: live ? 'connected' : this.timer ? (this.error ? 'disconnected' : 'connecting') : 'disconnected',
      detail: this.error && !live ? `Fetch failing: ${this.error}` : `Real CME prices${this.contract ? ` (${this.contract})` : ''}, delayed ~10 min, polled every ${POLL_MS / 1000}s. Unofficial public endpoint; OHLCV only — no trades, bid/ask volume or depth. ${this.estimating || 'Live estimate inactive (the proxy ETFs trade 04:00–20:00 ET on business days).'}`,
    };
  }

  async backfill(): Promise<Record<Sym, Backfill>> {
    const out = {} as Record<Sym, Backfill>;
    for (const s of SYMBOLS) {
      const [m1, m5, d1] = await Promise.all([fetchChart(s, '1m', '7d'), fetchChart(s, '5m', '60d'), fetchChart(s, '1d', '2y')]);
      const fine = toBars(m1, MIN);
      // Older history only exists at 5-minute resolution; it is kept at that resolution rather than interpolated.
      const coarse = toBars(m5, 5 * MIN).filter((b) => !fine.length || b.t + 5 * MIN <= fine[0].t);
      out[s] = { m1: coarse.concat(fine), s1: [], d1: toBars(d1, 0, true) };
      if (s === 'NQ') this.contract = (m1.meta.shortName ?? '').replace(/^Nasdaq 100 /, 'front month ');
    }
    this.lastOk = Date.now();
    return out;
  }

  start(sink: MarketDataSink): void {
    const poll = async () => {
      const proxies = new Map<string, Bar[]>();
      for (const p of new Set(Object.values(PROXY))) {
        try { proxies.set(p, toBars(await fetchChart(p, '1m', '1d'), MIN).slice(-90)); } catch { /* estimate simply stays off */ }
      }
      let active = '';
      for (const s of SYMBOLS) {
        try {
          const c = await fetchChart(s, '1m', '1d');
          const bars = toBars(c, MIN).slice(-45);
          if (bars.length && c.meta.regularMarketPrice && c.meta.regularMarketTime) sink.onBars(s, bars, { price: c.meta.regularMarketPrice, t: c.meta.regularMarketTime * 1000 });
          const est = estimateFromProxy(bars, proxies.get(PROXY[s]) ?? [], 0.25, Date.now());
          sink.onEstimate(s, est?.bars ?? null, { proxy: PROXY[s], ratio: est?.ratio ?? 0 });
          if (est && s === 'NQ') active = `Live estimate ON: the last ${est.bars.length} min are projected from QQQ / SPY (proxy ${Math.max(0, Math.round(est.lagMs / 1000))}s old).`;
          this.lastOk = Date.now(); this.error = '';
        } catch (e) { this.error = (e as Error).message; }
      }
      this.estimating = active;
      sink.onStatus();
    };
    this.timer = setInterval(() => void poll(), POLL_MS);
    void poll();
  }

  heartbeat(): number { return this.lastOk; }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
