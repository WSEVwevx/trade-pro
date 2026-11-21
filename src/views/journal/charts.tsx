/** Journal charts: equity with drawdown, P&L calendar, trade replay. Plain SVG, themed by CSS variables. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bar } from '../../../shared/types';
import type { JournalTradeV2 } from '../../../shared/journal/schema';
import { feed } from '../../data/feed';
import { money, px, time } from '../../ui/bits';

// ── Equity & drawdown ──────────────────────────────────────────────────────
export function EquityChart({ trades, height = 200 }: { trades: JournalTradeV2[]; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const pts = useMemo(() => {
    const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
    let eq = 0, peak = 0;
    const out = [{ eq: 0, dd: 0, t: sorted[0]?.entryTime ?? 0, net: 0 }];
    for (const t of sorted) { eq += t.net; peak = Math.max(peak, eq); out.push({ eq, dd: eq - peak, t: t.exitTime, net: t.net }); }
    return out;
  }, [trades]);
  if (pts.length < 2) return <div className="empty" style={{ height }}>The equity curve starts after your first closed trade.</div>;
  const W = 1000, H = height, n = pts.length - 1;
  const max = Math.max(0, ...pts.map((p) => p.eq)), min = Math.min(0, ...pts.map((p) => p.eq));
  const span = max - min || 1, pad = 8;
  const x = (i: number) => (i / n) * W, y = (v: number) => pad + ((max - v) / span) * (H - 2 * pad);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.eq).toFixed(1)}`).join('');
  // Drawdown band: between running peak and equity.
  let peak = 0;
  const top: string[] = [], bot: string[] = [];
  pts.forEach((p, i) => { peak = Math.max(peak, p.eq); top.push(`${x(i).toFixed(1)},${y(peak).toFixed(1)}`); bot.push(`${x(i).toFixed(1)},${y(p.eq).toFixed(1)}`); });
  const band = `M${top.join('L')}L${bot.reverse().join('L')}Z`;
  const h = hover != null ? pts[hover] : null;
  return (
    <div ref={ref} className="jchart" style={{ height }}
      onMouseMove={(e) => { const r = ref.current!.getBoundingClientRect(); setHover(Math.max(0, Math.min(n, Math.round(((e.clientX - r.left) / r.width) * n)))); }}
      onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height="100%" role="img" aria-label="Equity curve with drawdown shading">
        <line x1={0} x2={W} y1={y(0)} y2={y(0)} className="jaxis" vectorEffect="non-scaling-stroke" />
        <path d={band} className="jdd" />
        <path d={line} className="jline" vectorEffect="non-scaling-stroke" fill="none" />
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} className="jcross" vectorEffect="non-scaling-stroke" />}
      </svg>
      <span className="jtick" style={{ top: 2 }}>{money(max)}</span>
      <span className="jtick" style={{ bottom: 2 }}>{money(min)}</span>
      {h && <div className="jtip" style={{ left: `${(hover! / n) * 100}%` }}>
        <b className="mono">{money(h.eq, true)}</b><span className="muted">trade {hover} · {hover ? money(h.net, true) : 'start'}</span>
        {h.dd < 0 && <span className="down">drawdown {money(h.dd)}</span>}
      </div>}
    </div>
  );
}

// ── P&L calendar ───────────────────────────────────────────────────────────
export function PnlCalendar({ days, onPick, months = 3 }: { days: Map<string, { net: number; n: number }>; onPick?: (date: string) => void; months?: number }) {
  const keys = [...days.keys()].sort();
  const last = keys.length ? new Date(keys[keys.length - 1] + 'T12:00:00Z') : new Date();
  const max = Math.max(1, ...[...days.values()].map((d) => Math.abs(d.net)));
  const list: { y: number; m: number }[] = [];
  for (let k = months - 1; k >= 0; k--) { const d = new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() - k, 1)); list.push({ y: d.getUTCFullYear(), m: d.getUTCMonth() }); }
  return (
    <div className="jcal">
      {list.map(({ y, m }) => {
        const first = new Date(Date.UTC(y, m, 1)).getUTCDay(), dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const cells: (string | null)[] = [];
        for (let i = 0; i < ((first + 6) % 7); i++) cells.push(null);
        for (let d = 1; d <= dim; d++) cells.push(`${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
        let monthNet = 0; for (const c of cells) if (c && days.has(c)) monthNet += days.get(c)!.net;
        return (
          <div key={`${y}-${m}`} className="jcal-m">
            <div className="row"><span className="label">{new Date(Date.UTC(y, m, 1)).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })}</span><span className="sp" /><span className={`mono ${monthNet > 0 ? 'up' : monthNet < 0 ? 'down' : 'faint'}`}>{monthNet ? money(monthNet, true) : '—'}</span></div>
            <div className="jcal-g">
              {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => <span key={i} className="jcal-h">{d}</span>)}
              {cells.map((c, i) => {
                if (!c) return <span key={i} />;
                const d = days.get(c);
                const a = d ? 0.18 + 0.72 * Math.min(1, Math.abs(d.net) / max) : 0;
                const bg = d ? `color-mix(in srgb, var(${d.net >= 0 ? '--up' : '--down'}) ${Math.round(a * 100)}%, transparent)` : undefined;
                return <button key={i} className={`jcal-d${d ? ' has' : ''}`} style={{ background: bg }} disabled={!d}
                  title={d ? `${c}: ${money(d.net, true)} · ${d.n} trade${d.n === 1 ? '' : 's'}` : c} onClick={() => d && onPick?.(c)}>{Number(c.slice(8))}</button>;
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Trade replay ───────────────────────────────────────────────────────────
export function ReplayChart({ trade }: { trade: JournalTradeV2 }) {
  const [data, setData] = useState<{ bars: Bar[]; feed: string; simulated: boolean } | null | 'loading' | 'error'>('loading');
  useEffect(() => {
    let live = true;
    setData('loading');
    feed.api<{ bars?: Bar[]; feed?: string; simulated?: boolean }>(`/api/journal/bars?id=${encodeURIComponent(trade.id)}`)
      .then((r) => { if (live) setData(Array.isArray(r.bars) ? { bars: r.bars, feed: r.feed ?? '', simulated: !!r.simulated } : 'error'); })
      .catch(() => live && setData('error'));
    return () => { live = false; };
  }, [trade.id]);
  if (data === 'loading') return <div className="empty" style={{ height: 220 }}>Loading bars…</div>;
  if (data === 'error' || data === null) return <div className="empty" style={{ height: 220 }}>Could not load bars for this trade.</div>;
  const bars = data.bars;
  if (!bars.length) return <div className="empty" style={{ height: 220 }}>No stored 1-minute bars cover this trade (the gateway keeps about two weeks). Entry and exit are still shown in the numbers.</div>;
  const W = 1000, H = 240, padY = 10;
  const prices = bars.flatMap((b) => [b.h, b.l]).concat([trade.entryAvg, trade.exitAvg], trade.risk.stop != null ? [trade.risk.stop] : [], trade.target != null ? [trade.target] : []);
  const hi = Math.max(...prices), lo = Math.min(...prices), span = hi - lo || 1;
  const t0 = bars[0].t, t1 = bars[bars.length - 1].t + 60_000;
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W, y = (p: number) => padY + ((hi - p) / span) * (H - 2 * padY);
  const cw = Math.max(1, (W / bars.length) * 0.6);
  const ex = trade.excursion;
  const mfeP = ex ? trade.entryAvg + trade.side * ex.mfePoints : null, maeP = ex ? trade.entryAvg - trade.side * ex.maePoints : null;
  const hl = (p: number | null, cls: string, label: string) => p == null ? null : <g key={label}><line x1={0} x2={W} y1={y(p)} y2={y(p)} className={cls} vectorEffect="non-scaling-stroke" /></g>;
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="jchart" style={{ height: H }}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height="100%" role="img" aria-label="Price around the trade with entry, exit, stop and target">
          <rect x={x(trade.entryTime)} width={Math.max(1, x(trade.exitTime) - x(trade.entryTime))} y={0} height={H} className="jhold" />
          {bars.map((b) => {
            const up = b.c >= b.o, cx = x(b.t + 30_000);
            return <g key={b.t} className={up ? 'jc-up' : 'jc-dn'}>
              <line x1={cx} x2={cx} y1={y(b.h)} y2={y(b.l)} vectorEffect="non-scaling-stroke" />
              <rect x={cx - cw / 2} width={cw} y={y(Math.max(b.o, b.c))} height={Math.max(1, Math.abs(y(b.o) - y(b.c)))} />
            </g>;
          })}
          {hl(trade.risk.stop, 'jl-stop', 'stop')}{hl(trade.target, 'jl-target', 'target')}{hl(trade.entryAvg, 'jl-entry', 'entry')}
          {hl(mfeP, 'jl-mfe', 'mfe')}{hl(maeP, 'jl-mae', 'mae')}
          <circle cx={x(trade.entryTime)} cy={y(trade.entryAvg)} r={5} className={trade.side > 0 ? 'jm-buy' : 'jm-sell'} />
          <circle cx={x(trade.exitTime)} cy={y(trade.exitAvg)} r={5} className="jm-exit" />
        </svg>
      </div>
      <div className="row jlegend">
        <span><i className="jl-entry" />Entry {px(trade.entryAvg)}</span><span><i className="jm-exit-i" />Exit {px(trade.exitAvg)}</span>
        {trade.risk.stop != null && <span><i className="jl-stop" />Stop {px(trade.risk.stop)}</span>}
        {trade.target != null && <span><i className="jl-target" />Target {px(trade.target)}</span>}
        {ex && <span><i className="jl-mfe" />MFE / <i className="jl-mae" />MAE</span>}
        <span className="sp" /><span className="faint">1-minute bars · {data.feed}{data.simulated ? ' · SIMULATED' : ''} · {time(t0, 'America/New_York', 'time')}–{time(t1, 'America/New_York', 'time')} ET</span>
      </div>
    </div>
  );
}
