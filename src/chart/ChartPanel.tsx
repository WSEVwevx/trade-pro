import { useEffect, useMemo, useRef, useState } from 'react';
import { SYMBOLS, type Sym, type TfId } from '../../shared/types';
import { TIMEFRAMES, isTimeTf, tfLabel } from '../../shared/sessions';
import { feed, useFeed, type Series } from '../data/feed';
import { moveOrder } from '../data/actions';
import { useStore, type ChartCfg, type ChartTemplate, type ChartType, type LevelKey, type Tool, type VpMode } from '../state/store';
import { Check, Field, Icon, Modal, Num, Seg, tzOf } from '../ui/bits';
import { ChartEngine, type Theme } from './ChartEngine';
import { INDICATORS, IND_BY_KIND, indLabel, makeIndicator } from './registry';

const QUICK_TF: TfId[] = ['1m', '5m', '15m', '1h', '1D'];
const PRICE_TF: TfId[] = ['T233', 'T512', 'T1000', 'R8', 'R16', 'R40', 'K8', 'K20', 'K40'];
const TYPES: [ChartType, string][] = [['candles', 'Candles'], ['hollow', 'Hollow candles'], ['ha', 'Heikin Ashi'], ['bars', 'OHLC bars'], ['line', 'Line'], ['area', 'Area'], ['footprint', 'Footprint']];
const VP: [VpMode, string][] = [['off', 'Profile off'], ['session', 'Session profile'], ['visible', 'Visible range'], ['daily', 'Daily profiles'], ['weekly', 'Weekly profiles'], ['monthly', 'Monthly profiles']];
const LEVELS: [LevelKey, string][] = [['pd', 'Previous day high / low'], ['pw', 'Previous week high / low'], ['on', 'Overnight high / low'], ['pm', 'Premarket high / low'], ['or', 'Opening range'], ['ib', 'Initial balance'], ['rth', 'RTH high / low'], ['open', 'Session & RTH open'], ['settle', 'Prior RTH close (settlement estimate)']];

// Crosshair sync between charts.
const crossListeners = new Set<(src: string, t: number | null) => void>();

export function useSeries(symbol: Sym, tf: TfId): Series {
  const [s, setS] = useState<Series>(() => feed.acquire(symbol, tf));
  const first = useRef(true);
  useEffect(() => {
    let cur = s;
    if (first.current) first.current = false; else { cur = feed.acquire(symbol, tf); setS(cur); }
    return () => feed.release(cur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, tf]);
  return s.symbol === symbol && s.tf === tf ? s : s;
}

export function ChartPanel({ index }: { index: number }) {
  const cfg = useStore((s) => s.charts[index]);
  const active = useStore((s) => s.active === index);
  const multi = useStore((s) => s.charts.length > 1);
  const tool = useStore((s) => s.tool);
  const prefs = useStore((s) => s.prefs);
  const account = useStore((s) => s.account);
  const drawings = useStore((s) => s.drawings[cfg.symbol]);
  const alerts = useStore((s) => s.alerts);
  const f = useFeed();
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<ChartEngine | null>(null);
  const [settings, setSettings] = useState(false);
  const [textAt, setTextAt] = useState<{ x: number; y: number; done: (t: string) => void } | null>(null);
  const [hasSel, setHasSel] = useState(false);
  const series = useSeries(cfg.symbol, cfg.tf);
  const cfgRef = useRef(cfg); cfgRef.current = cfg;
  const acctRef = useRef(account); acctRef.current = account;

  useEffect(() => {
    const st = useStore.getState;
    const e = new ChartEngine(canvas.current!, {
      onDrawings: (d) => st().setDrawings(cfgRef.current.symbol, d),
      onToolDone: () => st().set({ tool: 'cursor' }),
      onOrderMove: (id, price) => { const o = feed.account(acctRef.current)?.orders.find((x) => x.id === id); if (o) void moveOrder(o, price); },
      onAlertAt: (price) => { st().addAlert({ symbol: cfgRef.current.symbol, kind: 'price', value: price, once: true, on: true, note: '' }); feed.notify('info', `Price alert set at ${price.toFixed(2)} on ${cfgRef.current.symbol}`); },
      onCrosshair: (t) => { for (const l of crossListeners) l(cfgRef.current.id, t); },
      onNeedMore: () => feed.loadMore(seriesRef.current),
      onText: (x, y, done) => setTextAt({ x, y, done }),
      onSelect: (id) => setHasSel(!!id),
    });
    engine.current = e;
    const l = (src: string, t: number | null) => { if (src !== cfgRef.current.id) e.setExternalCrosshair(t); };
    crossListeners.add(l);
    return () => { crossListeners.delete(l); e.destroy(); engine.current = null; };
  }, []);
  const seriesRef = useRef(series); seriesRef.current = series;

  const theme = useMemo<Theme>(() => ({
    bg: '#08090b', grid: `rgba(255,255,255,${0.05 * prefs.gridAlpha})`, border: '#1a1e25', text: '#d5d9df', muted: '#7c8491', faint: '#4d5462', up: prefs.up, down: prefs.down, accent: prefs.accent,
    font: "'Inter Variable', Inter, system-ui, sans-serif", mono: "'JetBrains Mono Variable', ui-monospace, Consolas, monospace",
  }), [prefs.up, prefs.down, prefs.accent, prefs.gridAlpha]);

  useEffect(() => { engine.current?.setTheme(theme); }, [theme]);
  useEffect(() => { engine.current?.setConfig(cfg); }, [cfg]);
  useEffect(() => { engine.current?.setSeries(series); }, [series]);
  useEffect(() => { engine.current?.setTool(tool); }, [tool]);
  useEffect(() => { engine.current?.setDrawings(drawings ?? []); }, [drawings, series]);
  const acct = f.account(account);
  const sim = f.provider?.simulated ?? false;
  const caps = f.caps;
  useEffect(() => {
    const e = engine.current;
    if (!e) return;
    const est = f.quotes[cfg.symbol]?.est;
    e.simLabel = sim ? 'SIMULATED DATA' : caps.delayMs ? (est ? 'REAL BARS DELAYED ~10 MIN · LATEST MINUTES ESTIMATED' : 'DELAYED DATA · ~10 MIN') : '';
    e.estLabel = est ? `ESTIMATED FROM ${est.proxy} — NOT EXCHANGE DATA` : '';
    e.setOverlay({
      levels: f.quotes[cfg.symbol]?.levels,
      orders: acct?.orders.filter((o) => o.symbol === cfg.symbol && o.status === 'working') ?? [],
      position: acct?.positions.find((p) => p.symbol === cfg.symbol) ?? null,
      alerts: alerts.filter((a) => a.on && a.kind === 'price' && a.symbol === cfg.symbol).map((a) => ({ id: a.id, price: a.value })),
      sessions: f.sessions, tz: tzOf(prefs.tz), now: feed.now, caps,
    });
  }, [f.version, cfg.symbol, alerts, prefs.tz, acct, sim, f, caps]);

  const set = (p: Partial<ChartCfg>) => useStore.getState().setChart(index, p);
  const shot = () => {
    const url = engine.current?.snapshot();
    if (!url) return;
    const a = document.createElement('a');
    a.href = url; a.download = `tradepro-${cfg.symbol}-${cfg.tf}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`; a.click();
  };

  return (
    <div className={`chart ${active && multi ? 'active' : ''}`} onPointerDownCapture={() => { if (!active) useStore.getState().set({ active: index, symbol: cfg.symbol }); }}>
      <div className="chart-bar">
        <select className="bare" value={cfg.symbol} onChange={(e) => set({ symbol: e.target.value as Sym })} aria-label="Instrument">{SYMBOLS.map((s) => <option key={s}>{s}</option>)}</select>
        <span className="vsep" />
        {QUICK_TF.map((t) => <button key={t} className={`tf ${cfg.tf === t ? 'on' : ''}`} onClick={() => set({ tf: t })}>{t}</button>)}
        <select className="bare mono" value={cfg.tf} onChange={(e) => set({ tf: e.target.value as TfId })} aria-label="Timeframe" style={{ color: QUICK_TF.includes(cfg.tf) ? 'var(--muted)' : 'var(--accent)' }}><optgroup label="Time">{TIMEFRAMES.map((t) => <option key={t} value={t}>{t}</option>)}</optgroup>
          <optgroup label="Price-based">{[...new Set([...PRICE_TF, ...(isTimeTf(cfg.tf) ? [] : [cfg.tf])])].map((t) => <option key={t} value={t}>{tfLabel(t)}</option>)}</optgroup>
        </select>
        <span className="vsep" />
        <select className="bare" value={cfg.type} onChange={(e) => set({ type: e.target.value as ChartType })} aria-label="Chart type">{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <select className="bare" value={cfg.vp.mode} onChange={(e) => set({ vp: { ...cfg.vp, mode: e.target.value as VpMode } })} aria-label="Volume profile">{VP.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <button className="btn ghost sm" onClick={() => setSettings(true)}>Indicators & settings<span className="mono accent">{cfg.indicators.filter((i) => i.on).length}</span></button>
        <span className="sp" />
        {cfg.type === 'footprint' && <span className="src">{caps.orderFlow ? 'zoom in for bid × ask cells' : 'footprint needs a feed with bid/ask trade volume — showing candles'}</span>}
        {!isTimeTf(cfg.tf) && <span className="src">built from {caps.subMinute ? '1s / 1m' : '1m'} bars · approximate</span>}
        {isTimeTf(cfg.tf) && cfg.tf.endsWith('s') && !caps.subMinute && <span className="src">this feed has no sub-minute data</span>}
        {series.loadingMore && <span className="src">loading history…</span>}
        {hasSel && <button className="btn ghost sm danger" title="Delete selected drawing (Del)" onClick={() => engine.current?.deleteSelected()}><Icon name="trash" size={13} /></button>}
        <button className="btn ghost sm" title="Reset view (double-click chart)" onClick={() => engine.current?.resetView()}><Icon name="reset" size={13} /></button>
        <button className="btn ghost sm" title="Save chart image" onClick={shot}><Icon name="camera" size={13} /></button>
      </div>
      <div className="chart-canvas">
        <canvas ref={canvas} tabIndex={0} aria-label={`${cfg.symbol} ${cfg.tf} chart`} />
        {textAt && (
          <form className="text-pop" style={{ left: textAt.x, top: textAt.y - 12 }} onSubmit={(e) => { e.preventDefault(); textAt.done(new FormData(e.currentTarget).get('t') as string); setTextAt(null); }}>
            <input name="t" className="input" autoFocus placeholder="Annotation…" maxLength={120} style={{ width: 200 }} onBlur={() => setTextAt(null)} onKeyDown={(e) => { if (e.key === 'Escape') setTextAt(null); e.stopPropagation(); }} />
          </form>
        )}
      </div>
      {settings && <ChartSettings index={index} onClose={() => setSettings(false)} />}
    </div>
  );
}

const TOOLS: [Tool, string, string][] = [
  ['cursor', 'cursor', 'Crosshair'], ['hline', 'hline', 'Horizontal line'], ['trend', 'trend', 'Trend line'], ['ray', 'ray', 'Ray'], ['channel', 'channel', 'Parallel channel (3 clicks)'],
  ['fib', 'fib', 'Fibonacci retracement'], ['rect', 'rect', 'Rectangle'], ['zone', 'zone', 'Support / resistance zone'], ['text', 'text', 'Text annotation'],
  ['ruler', 'ruler', 'Price & time ruler'], ['frvp', 'frvp', 'Fixed-range volume profile'], ['avwap', 'avwap', 'Anchored VWAP'], ['alert', 'bell', 'Price alert at level'],
];
export function ToolRail() {
  const tool = useStore((s) => s.tool);
  const symbol = useStore((s) => s.charts[s.active]?.symbol ?? s.symbol);
  const count = useStore((s) => s.drawings[symbol]?.length ?? 0);
  return (
    <div className="tools">
      {TOOLS.map(([t, icon, title], i) => (
        <span key={t} style={{ display: 'contents' }}>
          {(i === 1 || i === 9 || i === 12) && <hr />}
          <button className={tool === t ? 'on' : ''} title={title} aria-label={title} onClick={() => useStore.getState().set({ tool: tool === t ? 'cursor' : t })}><Icon name={icon} size={15} /></button>
        </span>
      ))}
      <hr />
      <button title={`Remove all ${symbol} drawings (${count})`} aria-label="Remove all drawings" disabled={!count} style={{ opacity: count ? 1 : 0.3 }}
        onClick={() => { if (window.confirm(`Remove all ${count} drawings on ${symbol}?`)) useStore.getState().setDrawings(symbol, []); }}><Icon name="trash" size={15} /></button>
    </div>
  );
}

function ChartSettings({ index, onClose }: { index: number; onClose: () => void }) {
  const cfg = useStore((s) => s.charts[index]);
  const templates = useStore((s) => s.templates);
  const [tab, setTab] = useState<'ind' | 'vp' | 'lv' | 'tpl'>('ind');
  const [add, setAdd] = useState('ema');
  const [name, setName] = useState('');
  const set = (p: Partial<ChartCfg>) => useStore.getState().setChart(index, p);
  const patch = (id: string, p: Partial<ChartCfg['indicators'][number]>) => set({ indicators: cfg.indicators.map((i) => (i.id === id ? { ...i, ...p } : i)) });
  const vp = (p: Partial<ChartCfg['vp']>) => set({ vp: { ...cfg.vp, ...p } });
  return (
    <Modal title={`${cfg.symbol} ${cfg.tf} — chart settings`} onClose={onClose} width={600}>
      <div className="col" style={{ gap: 14, minHeight: 340 }}>
        <Seg value={tab} onChange={setTab} options={[['ind', 'Indicators'], ['vp', 'Profile & footprint'], ['lv', 'Levels & sessions'], ['tpl', 'Templates']] as const} />
        {tab === 'ind' && <>
          <div className="row">
            <select className="input grow" value={add} onChange={(e) => setAdd(e.target.value)}>{INDICATORS.map((d) => <option key={d.kind} value={d.kind}>{d.name} · {d.basis}</option>)}</select>
            <button className="btn on" onClick={() => set({ indicators: [...cfg.indicators, makeIndicator(add)] })}>Add instance</button>
          </div>
          {!cfg.indicators.length && <div className="empty">No indicators on this chart.</div>}
          {cfg.indicators.map((i) => {
            const d = IND_BY_KIND[i.kind];
            return (
              <div key={i.id} className="row" style={{ alignItems: 'flex-end', borderTop: '1px solid var(--border)', paddingTop: 10, flexWrap: 'wrap' }}>
                <div style={{ width: 150 }}><Check checked={i.on} onChange={(on) => patch(i.id, { on })}><span style={{ color: 'var(--text)' }}>{indLabel(i)}</span></Check><div className="src">{d.pane ? 'pane' : 'overlay'} · {d.basis}</div></div>
                {d.params.map((p) => <div key={p.key} style={{ width: 96 }}><Field label={p.label}><Num value={i.params[p.key]} min={p.min} max={p.max} step={p.step ?? 1} onChange={(v) => patch(i.id, { params: { ...i.params, [p.key]: v } })} /></Field></div>)}
                <span className="sp" />
                <input type="color" value={i.color.slice(0, 7)} onChange={(e) => patch(i.id, { color: e.target.value })} title="Colour" style={{ width: 26, height: 24, padding: 0, border: '1px solid var(--border-strong)', background: 'none' }} />
                <button className="btn ghost sm danger" onClick={() => set({ indicators: cfg.indicators.filter((x) => x.id !== i.id) })}>Remove</button>
              </div>
            );
          })}
        </>}
        {tab === 'vp' && <>
          <div className="g3">
            <Field label="Value area %"><Num value={Math.round(cfg.vp.vaPct * 100)} min={30} max={95} onChange={(v) => vp({ vaPct: v / 100 })} /></Field>
            <Field label="Min row height (px)"><Num value={cfg.vp.rowPx} min={1} max={24} onChange={(v) => vp({ rowPx: v })} /></Field>
            <Field label="Opacity %"><Num value={Math.round(cfg.vp.opacity * 100)} min={10} max={100} step={5} onChange={(v) => vp({ opacity: v / 100 })} /></Field>
          </div>
          <Check checked={cfg.vp.split} onChange={(split) => vp({ split })}>Split rows into bid-side / ask-side volume</Check>
          <Check checked={cfg.vp.dev} onChange={(dev) => vp({ dev })}>Developing POC and value area (session and daily modes)</Check>
          <Check checked={cfg.vp.nodes} onChange={(nodes) => vp({ nodes })}>Mark high / low volume nodes (calculated from distribution shape)</Check>
          <h2 style={{ marginTop: 6 }}>Footprint</h2>
          <div className="g3">
            <Field label="Imbalance ratio"><Num value={cfg.fp.ratio} min={1.5} max={10} step={0.5} onChange={(v) => set({ fp: { ...cfg.fp, ratio: v } })} /></Field>
            <Field label="Min volume"><Num value={cfg.fp.minVol} min={1} max={5000} onChange={(v) => set({ fp: { ...cfg.fp, minVol: v } })} /></Field>
          </div>
          <div className="banner info">Bid/ask volume per price is measured from trade prints. Imbalances compare ask volume against bid volume one row below (diagonal); three or more in a row are marked as stacked. Point of control is outlined.</div>
        </>}
        {tab === 'lv' && <>
          <Check checked={cfg.sessions} onChange={(sessions) => set({ sessions })}>Show session bands and trading-day separators (intraday timeframes)</Check>
          <div className="col" style={{ gap: 7 }}>{LEVELS.map(([k, l]) => <Check key={k} checked={cfg.levels[k]} onChange={(v) => set({ levels: { ...cfg.levels, [k]: v } })}>{l}</Check>)}</div>
          <div className="src">Session times, opening-range and initial-balance length are configured in Settings → Sessions.</div>
        </>}
        {tab === 'tpl' && <>
          <div className="row">
            <input className="input grow" placeholder="Template name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
            <button className="btn on" disabled={!name.trim()} onClick={() => { const t: ChartTemplate = structuredClone({ type: cfg.type, indicators: cfg.indicators, vp: cfg.vp, sessions: cfg.sessions, levels: cfg.levels, fp: cfg.fp }); useStore.getState().set({ templates: { ...templates, [name.trim()]: t } }); setName(''); }}>Save current as template</button>
          </div>
          {!Object.keys(templates).length && <div className="empty">No saved templates. A template stores chart type, indicators, profile, level and session settings.</div>}
          {Object.entries(templates).map(([n, t]) => (
            <div key={n} className="row" style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
              <span className="grow">{n}<span className="src" style={{ marginLeft: 8 }}>{t.type} · {t.indicators.length} indicators</span></span>
              <button className="btn sm" onClick={() => set(structuredClone({ ...t, indicators: t.indicators.map((i) => ({ ...i, id: makeIndicator(i.kind).id })) }))}>Apply</button>
              <button className="btn ghost sm danger" onClick={() => { const next = { ...templates }; delete next[n]; useStore.getState().set({ templates: next }); }}>Delete</button>
            </div>
          ))}
        </>}
      </div>
    </Modal>
  );
}
