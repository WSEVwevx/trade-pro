/**
 * TradingView's official embeddable Advanced Chart widget. It is their product running in their own
 * iframe: Trade Pro cannot read its data, feed it to indicators, or sign in on your behalf. Which symbols
 * and how much delay you get is decided by TradingView's licensing for embedded widgets.
 */
import { useEffect, useRef, useState } from 'react';
import type { Sym } from '../../shared/types';
import { useStore } from '../state/store';
import { Seg } from '../ui/bits';

const TV_SYMBOL: Record<Sym, string> = { NQ: 'CME_MINI:NQ1!', ES: 'CME_MINI:ES1!', MNQ: 'CME_MINI:MNQ1!', MES: 'CME_MINI:MES1!' };
/** Proxies TradingView does license for widgets: an index CFD (near 24-hour) and the tracking ETF (US cash hours). Neither is the futures contract. */
const CFD: Record<Sym, string> = { NQ: 'FOREXCOM:NSXUSD', MNQ: 'FOREXCOM:NSXUSD', ES: 'FOREXCOM:SPXUSD', MES: 'FOREXCOM:SPXUSD' };
const ETF: Record<Sym, string> = { NQ: 'NASDAQ:QQQ', MNQ: 'NASDAQ:QQQ', ES: 'AMEX:SPY', MES: 'AMEX:SPY' };
const INTERVALS = [['1', '1m'], ['5', '5m'], ['15', '15m'], ['60', '1h'], ['D', '1D']] as const;

export function TradingViewView() {
  const symbol = useStore((s) => s.symbol);
  const host = useRef<HTMLDivElement>(null);
  const [interval, setIntervalId] = useState<(typeof INTERVALS)[number][0]>('5');
  const [src, setSrc] = useState<'cfd' | 'etf' | 'fut'>('cfd'); // CME futures and cash indices are not licensed for embedded widgets
  const tv = src === 'cfd' ? CFD[symbol] : src === 'etf' ? ETF[symbol] : TV_SYMBOL[symbol];

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    el.innerHTML = '<div class="tradingview-widget-container__widget" style="height:100%;width:100%"></div>';
    const script = document.createElement('script');
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.async = true;
    script.text = JSON.stringify({ autosize: true, symbol: tv, interval, timezone: 'America/New_York', theme: 'dark', style: '1', locale: 'en', backgroundColor: '#08090b', gridColor: 'rgba(255,255,255,0.04)', hide_side_toolbar: false, allow_symbol_change: true, withdateranges: true, calendar: false, support_host: 'https://www.tradingview.com' });
    el.appendChild(script);
    return () => { el.innerHTML = ''; };
  }, [tv, interval]);

  return (
    <div className="col" style={{ height: '100%' }}>
      <div className="chart-bar" style={{ height: 34, gap: 10 }}>
        <span className="label">TradingView · {tv}</span>
        <Seg value={interval} onChange={setIntervalId} options={INTERVALS} />
        <Seg value={src} onChange={setSrc} options={[['cfd', 'Index CFD proxy'], ['etf', 'ETF proxy'], ['fut', 'Futures (TradingView-only)']] as const} />
        <span className="sp" />
        <span className="src">Official TradingView widget — its data and terms are TradingView’s. Not connected to Trade Pro’s orders, alerts or analytics.</span>
      </div>
      <div ref={host} className="tradingview-widget-container grow" style={{ minHeight: 0 }} />
      <div className="statusbar" style={{ borderTop: '1px solid var(--border)' }}>
        <span>If the futures symbol shows “only available on TradingView”, the exchange does not license it for embedded widgets — use the CFD or ETF proxy here (related instruments, not the futures contract), or open the contract on tradingview.com with your own account.</span>
      </div>
    </div>
  );
}
