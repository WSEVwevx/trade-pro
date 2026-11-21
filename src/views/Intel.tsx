import { useState } from 'react';
import type { Bar, Quote } from '../../shared/types';
import { adx, ema } from '../../shared/indicators';
import { lowerBound, tradingDayStart } from '../../shared/sessions';
import { feed, useFeed, useTick } from '../data/feed';
import { useSeries } from '../chart/ChartPanel';
import { uid } from '../chart/registry';
import { useStore, type CalEvent } from '../state/store';
import { Field, int, pct, px, signed, time, tone, useTz, vol } from '../ui/bits';

const ROOTS = ['NQ', 'ES'] as const;
const COLORS = { NQ: '#58b0c9', ES: '#d9a15b' };

function Lines({ series, height = 170, zero = true, fmt }: { series: { color: string; pts: [number, number][] }[]; height?: number; zero?: boolean; fmt: (v: number) => string }) {
  const all = series.flatMap((s) => s.pts);
  if (all.length < 2) return <div className="empty" style={{ height }}>Waiting for intraday bars…</div>;
  const x0 = Math.min(...all.map((p) => p[0])), x1 = Math.max(...all.map((p) => p[0]));
  let lo = Math.min(...all.map((p) => p[1])), hi = Math.max(...all.map((p) => p[1]));
  if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  const span = hi - lo || 1;
  const X = (t: number) => ((t - x0) / (x1 - x0 || 1)) * 1000, Y = (v: number) => 6 + ((hi - v) / span) * (height - 12);
  return (
    <div style={{ position: 'relative' }}>
      <svg viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none" style={{ width: '100%', height, display: 'block' }}>
        {zero && <line x1="0" x2="1000" y1={Y(0)} y2={Y(0)} stroke="var(--border-strong)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />}
        {series.map((s) => <path key={s.color} d={s.pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('')} fill="none" stroke={s.color} strokeWidth="1.4" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />)}
      </svg>
      <span className="src mono" style={{ position: 'absolute', right: 0, top: 0 }}>{fmt(hi)}</span>
      <span className="src mono" style={{ position: 'absolute', right: 0, bottom: 0 }}>{fmt(lo)}</span>
    </div>
  );
}

function today(bars: Bar[], dayStart: number | undefined) { return dayStart === undefined ? [] : bars.slice(lowerBound(bars, dayStart)); }

/** Relative volume: today's cumulative volume vs the average of prior days at the same elapsed time. */
function rvol(bars: Bar[], dayStart: number | undefined, now: number): number | null {
  if (dayStart === undefined || !bars.length) return null;
  const elapsed = now - dayStart;
  const days = new Map<number, number>();
  let cur = 0;
  for (const b of bars) { const d = tradingDayStart(b.t); if (d === dayStart) cur += b.v; else if (b.t - d <= elapsed) days.set(d, (days.get(d) ?? 0) + b.v); }
  const first = tradingDayStart(bars[0].t);
  days.delete(first); // first loaded day may be partial
  const vals = [...days.values()];
  return vals.length ? cur / (vals.reduce((a, b) => a + b, 0) / vals.length) : null;
}
function regime(bars: Bar[]): { label: string; adx: number | null; dir: number } {
  if (bars.length < 60) return { label: 'Insufficient data', adx: null, dir: 0 };
  const a = adx(bars, 14).adx[bars.length - 2];
  const e = ema(bars.map((b) => b.c), 20);
  const dir = Math.sign(e[bars.length - 2] - e[bars.length - 6]);
  return { label: a >= 25 ? (dir > 0 ? 'Trending up' : 'Trending down') : a < 18 ? 'Range-bound' : 'Transitional', adx: a, dir };
}
function realizedVol(bars: Bar[]): number | null {
  if (bars.length < 12) return null;
  const r: number[] = [];
  for (let i = 1; i < bars.length; i++) r.push(Math.log(bars[i].c / bars[i - 1].c));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  return sd * Math.sqrt(276 * 252) * 100; // 5-minute bars, 23h session
}

const Src = ({ text }: { text: string }) => <span className="src">{text}</span>;

export function IntelView() {
  useTick(2000);
  const f = useFeed();
  const tz = useTz();
  const calendar = useStore((s) => s.calendar);
  const nq5 = useSeries('NQ', '5m'), es5 = useSeries('ES', '5m'), nq15 = useSeries('NQ', '15m'), es15 = useSeries('ES', '15m'), nqD = useSeries('NQ', '1D'), esD = useSeries('ES', '1D');
  const s5 = { NQ: nq5, ES: es5 }, s15 = { NQ: nq15, ES: es15 }, sD = { NQ: nqD, ES: esD };
  const provider = f.provider;
  const caps = f.caps;
  const M = f.macro;
  const events = [...M.events.map((e) => ({ ...e, id: '' })), ...calendar.map((e) => ({ ...e, source: 'You' }))].sort((a, b) => a.t - b.t);
  const now = f.now();
  const source = `${provider?.name ?? 'no feed'}${provider?.simulated ? ' (simulated)' : caps.delayMs ? ' (real, delayed ~10 min)' : ''}`;
  const fresh = (q?: Quote) => (q ? `${Math.max(0, (now - q.t) / 1000).toFixed(0)}s ago` : 'no data');
  const [ev, setEv] = useState<{ title: string; when: string; impact: CalEvent['impact'] }>({ title: '', when: '', impact: 'high' });

  const day = { NQ: today(nq5.bars, f.quotes.NQ?.levels.dayStart), ES: today(es5.bars, f.quotes.ES?.levels.dayStart) };
  const perf = ROOTS.map((r) => ({ color: COLORS[r], pts: day[r].map((b) => [b.t, (b.c / day[r][0].o - 1) * 100] as [number, number]) }));
  const esMap = new Map(day.ES.map((b) => [b.t, b.c]));
  const ratio = day.NQ.filter((b) => esMap.has(b.t)).map((b) => [b.t, b.c / esMap.get(b.t)!] as [number, number]);
  const chg = (q?: Quote) => (q?.last != null && q.levels.prevClose ? (q.last / q.levels.prevClose - 1) * 100 : null);
  const rs = chg(f.quotes.NQ) != null && chg(f.quotes.ES) != null ? chg(f.quotes.NQ)! - chg(f.quotes.ES)! : null;

  return (
    <div className="page">
      <div className="row" style={{ marginBottom: 14 }}><h1>Market intelligence</h1><span className="sp" /><span className={`chip ${provider?.simulated || caps.delayMs ? 'sim' : provider ? 'ok' : 'bad'}`}>{provider ? (provider.simulated ? 'SIMULATED DATA' : caps.delayMs ? 'REAL DATA · DELAYED' : 'LIVE DATA') : 'NO DATA FEED'}</span></div>
      <div className="cards">
        <div className="card">
          <div className="card-h"><h2>Index futures overview</h2><span className="sp" /><Src text={`Source: ${source} · calculated fields derived locally`} /></div>
          <table className="grid"><thead><tr><th>Contract</th><th>Last</th><th>Net</th><th>%</th><th>Day range</th><th>vs ADR(10)</th><th>Volume</th><th>RVOL</th><th>VWAP dist.</th><th>ATR 1m</th><th>Realized vol</th><th className="l">Regime (15m)</th><th>Updated</th></tr></thead><tbody>
            {ROOTS.map((r) => {
              const q = f.quotes[r], L = q?.levels, c = chg(q);
              const rng = L?.high != null && L.low != null ? L.high - L.low : null;
              const d = sD[r].bars, prior = d.slice(-11, -1);
              const adr = prior.length >= 3 ? prior.reduce((s, b) => s + b.h - b.l, 0) / prior.length : null;
              const rv = rvol(s5[r].bars, L?.dayStart, now), reg = regime(s15[r].bars), vr = realizedVol(day[r]);
              return (
                <tr key={r}><td className="t" style={{ color: COLORS[r], fontWeight: 600 }}>{r}</td><td>{px(q?.last)}</td><td className={tone(c)}>{signed(q?.last != null && L?.prevClose != null ? q.last - L.prevClose : null)}</td><td className={tone(c)}>{pct(c)}</td>
                  <td>{px(rng)}</td><td>{rng != null && adr ? `${((rng / adr) * 100).toFixed(0)}%` : '—'}</td><td>{L ? vol(L.volume) : '—'}</td><td>{rv == null ? '—' : rv.toFixed(2) + '×'}</td>
                  <td className={tone(q?.last != null && L?.vwap != null ? q.last - L.vwap : null)}>{signed(q?.last != null && L?.vwap != null ? q.last - L.vwap : null)}</td><td>{px(q?.analytics.atr1m)}</td><td>{vr == null ? '—' : vr.toFixed(1) + '%'}</td>
                  <td className="t l"><span className={reg.dir > 0 && reg.adx! >= 25 ? 'up' : reg.dir < 0 && reg.adx! >= 25 ? 'down' : 'muted'}>{reg.label}</span>{reg.adx != null && <span className="src"> · ADX {reg.adx.toFixed(0)}</span>}</td><td className="muted">{fresh(q)}</td></tr>
              );
            })}
          </tbody></table>
          <div className="card-b src">RVOL compares today’s cumulative volume with the average of prior loaded sessions at the same elapsed time. Realized vol is annualised from today’s 5-minute log returns. Regime is a rule: ADX(14) ≥ 25 trending, &lt; 18 range-bound. All are calculated, not exchange-published.</div>
        </div>
        <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))' }}>
          <div className="card">
            <div className="card-h"><h2>Relative strength — session % change</h2><span className="sp" /><span style={{ color: COLORS.NQ }}>NQ</span><span style={{ color: COLORS.ES }}>ES</span></div>
            <div className="card-b"><Lines series={perf} fmt={(v) => v.toFixed(2) + '%'} /><div className="kv" style={{ marginTop: 8 }}><span>NQ − ES spread (vs prior close)</span><span className={tone(rs)}>{pct(rs)}</span></div></div>
          </div>
          <div className="card">
            <div className="card-h"><h2>NQ / ES ratio</h2><span className="sp" /><Src text="5m closes · current session" /></div>
            <div className="card-b"><Lines series={[{ color: '#9a86c9', pts: ratio }]} zero={false} fmt={(v) => v.toFixed(4)} /><div className="kv" style={{ marginTop: 8 }}><span>Current ratio</span><span>{f.quotes.NQ?.last != null && f.quotes.ES?.last ? (f.quotes.NQ.last / f.quotes.ES.last).toFixed(4) : '—'}</span></div></div>
          </div>
        </div>
        <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))' }}>
          {ROOTS.map((r) => {
            const q = f.quotes[r], A = q?.analytics;
            return (
              <div className="card" key={r}>
                <div className="card-h"><h2 style={{ color: COLORS[r] }}>{r} sessions & order flow</h2><span className="sp" /><Src text={fresh(q)} /></div>
                <table className="grid"><thead><tr><th>Session</th><th>Open</th><th>High</th><th>Low</th><th>Change</th><th>Range</th><th>Volume</th><th>Delta</th></tr></thead><tbody>
                  {!q?.levels.sessions.length && <tr><td colSpan={8} className="t muted" style={{ textAlign: 'center' }}>No session data yet</td></tr>}
                  {q?.levels.sessions.map((s) => <tr key={s.id}><td className="t">{s.name}</td><td>{px(s.open)}</td><td>{px(s.high)}</td><td>{px(s.low)}</td><td className={tone(s.close - s.open)}>{signed(s.close - s.open)}</td><td>{px(s.high - s.low)}</td><td>{vol(s.volume)}</td><td className={caps.orderFlow ? tone(s.delta) : 'faint'}>{caps.orderFlow ? `${s.delta > 0 ? '+' : ''}${int(s.delta)}` : 'n/a'}</td></tr>)}
                </tbody></table>
                <div className="card-b col" style={{ gap: 6 }}>
                  {caps.depth && <div className="kv"><span>Book imbalance (10 levels, measured)</span><span className={tone(A?.bookImbalance)}>{A?.bookImbalance == null ? '—' : pct(A.bookImbalance * 100, 0)}</span></div>}
                  <div className="kv"><span>1m volume vs 20-bar average</span><span>{A?.volRatio == null ? '—' : A.volRatio.toFixed(2) + '×'}</span></div>
                  <div className="kv"><span>Volatility expansion (ATR5 / ATR30)</span><span>{A?.atrRatio == null ? '—' : A.atrRatio.toFixed(2)}</span></div>
                  {caps.orderFlow ? <>
                  <div className="kv"><span>Delta divergence (calculated)</span><span className={tone(A?.divergence)}>{A?.divergence ? (A.divergence > 0 ? 'Bullish' : 'Bearish') : 'None'}</span></div>
                  <div className="kv"><span>Absorption, last 1m bar (estimated)</span><span className={tone(A?.absorption)}>{A?.absorption ? (A.absorption > 0 ? 'Selling absorbed' : 'Buying absorbed') : 'None'}</span></div>
                  <div className="kv"><span>Exhaustion, last 1m bar (estimated)</span><span className={tone(A?.exhaustion)}>{A?.exhaustion ? (A.exhaustion > 0 ? 'Sellers exhausted' : 'Buyers exhausted') : 'None'}</span></div>
                  </> : <div className="src">Delta, absorption, exhaustion and book imbalance need a feed with trade aggressor and depth — not available from {provider?.name ?? 'this feed'}.</div>}
                </div>
              </div>
            );
          })}
        </div>
        <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))' }}>
          <div className="card">
            <div className="card-h"><h2>Economic calendar</h2><span className="sp" /><Src text={`FOMC: Federal Reserve Board · fetched ${M.fetchedAt ? time(M.fetchedAt, tz) : 'never'}`} /></div>
            <div className="card-b col" style={{ gap: 10 }}>
              <div className="banner info">FOMC decision dates come from the Federal Reserve’s published calendar. CPI, PPI and payrolls dates are published by the BLS, which refuses automated access, so they are not listed automatically — add the ones you track below.</div>
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <div className="grow"><Field label="Event"><input className="input" value={ev.title} maxLength={60} placeholder="e.g. CPI (Oct)" onChange={(e) => setEv({ ...ev, title: e.target.value })} /></Field></div>
                <Field label="When (local)"><input className="input" type="datetime-local" value={ev.when} onChange={(e) => setEv({ ...ev, when: e.target.value })} /></Field>
                <Field label="Impact"><select className="input" value={ev.impact} onChange={(e) => setEv({ ...ev, impact: e.target.value as CalEvent['impact'] })}><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></Field>
                <button className="btn on" disabled={!ev.title.trim() || !ev.when} onClick={() => { const t = new Date(ev.when).getTime(); if (Number.isFinite(t)) { useStore.getState().set({ calendar: [...calendar, { id: uid('e'), t, title: ev.title.trim(), impact: ev.impact }].sort((a, b) => a.t - b.t) }); setEv({ title: '', when: '', impact: 'high' }); } }}>Add</button>
              </div>
              {!events.length && <div className="empty">No upcoming events</div>}
              {events.map((e, i) => { const left = e.t - now; return (
                <div key={e.id || i} className="row" style={{ borderTop: '1px solid var(--border)', paddingTop: 7, opacity: left < 0 ? 0.5 : 1 }}>
                  <span className={`dot ${e.impact === 'high' ? 'bad' : e.impact === 'medium' ? 'warn' : ''}`} /><span className="grow">{e.title}<span className="src" style={{ marginLeft: 8 }}>{e.source}</span></span>
                  <span className="mono muted">{time(e.t, tz, 'full')}</span><span className="mono" style={{ width: 90, textAlign: 'right' }}>{left < 0 ? 'passed' : left > 86_400_000 ? `in ${(left / 86_400_000).toFixed(1)}d` : `in ${Math.floor(left / 3_600_000)}h ${Math.floor((left % 3_600_000) / 60_000)}m`}</span>
                  {e.id ? <button className="btn ghost sm" onClick={() => useStore.getState().set({ calendar: calendar.filter((x) => x.id !== e.id) })}>✕</button> : <span style={{ width: 22 }} />}
                </div>); })}
            </div>
          </div>
          <div className="col" style={{ gap: 12 }}>
            <div className="card">
              <div className="card-h"><h2>Treasury yields</h2><span className="sp" /><Src text={M.yields ? `${M.yields.source} · as of ${M.yields.date} (daily close, not intraday)` : 'Unavailable'} /></div>
              {M.yields ? <div className="kpis" style={{ border: 0, borderRadius: 0 }}>{M.yields.points.map((p) => <div className="kpi" key={p.tenor}><span className="label">{p.tenor}</span><b>{p.value.toFixed(2)}%</b><span className={`mono ${tone(p.change)}`} style={{ fontSize: '.86rem' }}>{p.change == null ? '—' : `${p.change > 0 ? '+' : ''}${Math.round(p.change * 100)} bp`}</span></div>)}</div>
                : <div className="empty">Could not load Treasury yields{M.errors.length ? ` — ${M.errors.join('; ')}` : ''}</div>}
            </div>
            <div className="card">
              <div className="card-h"><h2>Federal Reserve releases</h2><span className="sp" /><Src text={`federalreserve.gov RSS · fetched ${M.fetchedAt ? time(M.fetchedAt, tz) : 'never'}`} /></div>
              <div className="card-b col" style={{ gap: 0, maxHeight: 300, overflow: 'auto', paddingTop: 4 }}>
                {!M.news.length && <div className="empty">No releases loaded</div>}
                {M.news.map((n) => <div key={n.link} style={{ padding: '7px 0', borderBottom: '1px solid var(--border)' }}><a href={n.link} target="_blank" rel="noreferrer">{n.title}</a><div className="src">{n.source} · {n.t ? time(n.t, tz, 'full') : ''}</div></div>)}
              </div>
              <div className="card-b src" style={{ borderTop: '1px solid var(--border)' }}>General market headlines need a licensed news provider and are not included.</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
export { feed };
