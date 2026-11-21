import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { SYMBOLS, type Sym } from '../shared/types';
import { isMarketOpen, sessionAt, usHoliday } from '../shared/sessions';
import { feed, useFeed, useTick } from './data/feed';
import { cancelAll, flatten, startAlertEngine, submitOrder } from './data/actions';
import { useStore, type HotkeyAction, type Layout, type Tool, type View } from './state/store';
import { ChartPanel, ToolRail } from './chart/ChartPanel';
import { FloatingModules, SidePanel } from './panels/Side';
import { TradingViewView } from './views/TradingView';
import { BottomPanel } from './panels/Bottom';
import { JournalView } from './views/Journal';
import { IntelView } from './views/Intel';
import { AlertsView } from './views/Alerts';
import { SettingsView } from './views/Settings';
import { ConfirmHost, Icon, Splitter, Toasts, int, pct, px, signed, time, tone, tzLabel, useTz, vol } from './ui/bits';

class ErrorBoundary extends Component<{ name: string; children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  componentDidCatch(err: Error) { console.error(`[${this.props.name}]`, err); }
  render() {
    if (!this.state.err) return this.props.children;
    return <div className="empty"><div><div className="down" style={{ marginBottom: 6 }}>{this.props.name} failed to render</div><div className="muted mono" style={{ marginBottom: 10 }}>{this.state.err.message}</div><button className="btn" onClick={() => this.setState({ err: null })}>Retry</button></div></div>;
  }
}

function Logo() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M3 6l9 5 9-5-9 13L3 6z" /><path d="M12 11v8" /></svg>;
}

function Clock() {
  useTick(1000);
  const prefs = useStore((s) => s.prefs);
  const tz = useTz();
  const now = feed.now();
  const open = isMarketOpen(now);
  const holiday = usHoliday(now);
  const f = feed;
  return (
    <>
      <span className={`chip ${open ? 'ok' : ''}`} title="Regular CME Globex hours (Sun 18:00 – Fri 17:00 ET, daily halt 17:00–18:00). Exchange holidays are not modelled."><span className={`dot ${open ? 'ok' : ''}`} />CME {open ? 'OPEN' : 'CLOSED'}</span>
      {holiday && <span className="chip sim" title="US holiday: CME equity-index futures usually run a shortened session or close. Check the CME holiday calendar for exact halt times.">{holiday.toUpperCase()} · HOLIDAY HOURS</span>}
      <span className="muted opt">{sessionAt(now, f.sessions)} session</span>
      <span className="mono" title="Server-synchronised clock">{time(now, tz)} <span className="faint">{tzLabel(prefs.tz)}</span></span>
    </>
  );
}

function TopBar() {
  const f = useFeed();
  const s = useStore();
  const [bell, setBell] = useState(false);
  const provider = f.provider;
  const feedOk = provider?.status === 'connected';
  const names = Object.keys(s.workspaces);
  const conn = f.status === 'open' ? 'ok' : f.status === 'connecting' ? 'warn' : 'bad';
  return (
    <div className="topbar">
      <div className="brand"><Logo /><span>TRADE PRO</span></div>
      <Clock />
      <span className="vsep" />
      <span className="row" style={{ gap: 6 }} title={`Gateway ${f.status}${f.reconnects ? ` · ${f.reconnects} reconnects` : ''}`}><span className={`dot ${conn}`} /><span className="muted">{f.status === 'open' ? `${f.latency == null ? '—' : Math.max(1, Math.round(f.latency))} ms` : f.status === 'connecting' ? 'Connecting…' : 'Offline — retrying'}</span></span>
      {provider && feedOk ? <span className={`chip ${provider.simulated || provider.caps?.delayMs ? 'sim' : 'ok'}`} title={provider.detail}>{provider.simulated ? 'SIMULATED DATA' : provider.caps?.delayMs ? `REAL DATA · DELAYED ~${Math.round(provider.caps.delayMs / 60000)} MIN` : 'LIVE DATA'}</span> : <span className="chip bad" title={provider?.detail}>{provider?.status === 'connecting' ? 'LOADING DATA…' : 'NO DATA FEED'}</span>}
      <span className="sp" />
      <span className="label opt">Instrument</span>
      <select className="bare" value={s.symbol} aria-label="Instrument" onChange={(e) => { const sym = e.target.value as Sym; s.set({ symbol: sym }); s.setChart(s.active, { symbol: sym }); }}>{SYMBOLS.map((x) => <option key={x}>{x}</option>)}</select>
      <span className="vsep opt" />
      <span className="label opt">Account</span>
      <select className="bare" value={s.account} aria-label="Account" onChange={(e) => s.set({ account: e.target.value })}>{f.accounts.map((a) => <option key={a.id} value={a.id}>{a.broker.startsWith('Tradovate') ? a.name : a.id}{a.connected ? '' : ' (not connected)'}</option>)}</select>
      <span className="vsep opt" />
      <span className="label opt">Workspace</span>
      <select className="bare" value="" aria-label="Workspace" onChange={(e) => { if (e.target.value === '+') { const n = window.prompt('Save current workspace as:')?.trim(); if (n) s.saveWorkspace(n.slice(0, 40)); } else if (e.target.value) s.loadWorkspace(e.target.value); }}>
        <option value="">{names.length ? 'Load…' : 'Default'}</option>
        {names.map((n) => <option key={n} value={n}>{n}</option>)}
        <option value="+">Save current as…</option>
      </select>
      <div className="seg opt" title="Chart layout">{(['1', '2h', '2v', '4'] as Layout[]).map((l) => <button key={l} className={s.layout === l ? 'on' : ''} onClick={() => s.setLayout(l)}>{l === '1' ? '▢' : l === '2h' ? '▯▯' : l === '2v' ? '▭' : '▦'}</button>)}</div>
      <div className="seg opt" title="Toggle panels">
        <button className={s.showRight ? 'on' : ''} onClick={() => s.set({ showRight: !s.showRight })}>Side</button>
        <button className={s.showBottom ? 'on' : ''} onClick={() => s.set({ showBottom: !s.showBottom })}>Blotter</button>
      </div>
      <div style={{ position: 'relative' }}>
        <button className={`btn ghost sm ${bell ? 'on' : ''}`} onClick={() => setBell(!bell)} aria-label="Notifications"><Icon name="bell" size={14} />{f.notices.length > 0 && <span className="mono accent">{f.notices.length}</span>}</button>
        {bell && (
          <div className="pop" style={{ right: 0, top: 28, width: 340, maxHeight: 380, overflow: 'auto', padding: 8 }}>
            <div className="row" style={{ marginBottom: 6 }}><span className="label">Notifications</span><span className="sp" /><button className="btn ghost sm" style={{ width: 'auto' }} onClick={() => { feed.notices = []; setBell(false); }}>Clear</button></div>
            {!f.notices.length && <div className="empty">Nothing yet</div>}
            {f.notices.slice().reverse().map((n) => <div key={n.id} style={{ padding: '6px 2px', borderTop: '1px solid var(--border)' }}><span className="src mono">{time(n.t, 'America/New_York')} · {n.level}</span><div>{n.text}</div></div>)}
          </div>
        )}
      </div>
      <button className="btn ghost sm" onClick={() => s.set({ view: 'settings' })} aria-label="Settings"><Icon name="gear" size={14} /></button>
    </div>
  );
}

function LivePrice({ symbol, big }: { symbol: Sym; big?: boolean }) {
  useTick(120);
  const l = feed.last[symbol];
  const p = l?.p ?? feed.quotes[symbol]?.last ?? null;
  return <span className={`${big ? 'px-big' : 'mono'} ${l?.dir ? (l.dir > 0 ? 'up' : 'down') : ''}`}>{px(p)}</span>;
}

function MarketHeader() {
  const f = useFeed();
  const symbol = useStore((s) => s.symbol);
  const q = f.quotes[symbol];
  const L = q?.levels;
  const chg = q?.last != null && L?.prevClose != null ? q.last - L.prevClose : null;
  const caps = f.caps;
  const stale = feed.staleness(symbol) > caps.delayMs + (caps.delayMs ? 180_000 : 5000);
  const Stat = ({ k, v, c = '', opt }: { k: string; v: string; c?: string; opt?: boolean }) => <div className={`stat ${opt ? 'opt' : ''}`}><span className="label">{k}</span><b className={c}>{v}</b></div>;
  return (
    <div className="mh">
      <div className="mh-sym">
        {SYMBOLS.map((s) => {
          const x = f.quotes[s];
          const c = x?.last != null && x.levels.prevClose != null ? ((x.last - x.levels.prevClose) / x.levels.prevClose) * 100 : null;
          return (
            <button key={s} className={s === symbol ? 'on' : ''} onClick={() => { const st = useStore.getState(); st.set({ symbol: s }); st.setChart(st.active, { symbol: s }); }}>
              <div className="row" style={{ justifyContent: 'space-between' }}><span className="s">{s}</span><span className={`mono ${tone(c)}`} style={{ fontSize: '.86rem' }}>{pct(c)}</span></div>
              <LivePrice symbol={s} />
            </button>
          );
        })}
      </div>
      <div className="mh-stats">
        <div className="row" style={{ gap: 10, alignItems: 'baseline' }}>
          <LivePrice symbol={symbol} big />
          <span className={`mono ${tone(chg)}`}>{signed(chg)} <span style={{ opacity: 0.8 }}>{pct(chg != null && L?.prevClose ? (chg / L.prevClose) * 100 : null)}</span></span>
        </div>
        {caps.depth && <Stat k="Bid × Ask" v={q ? `${px(q.bid)} × ${px(q.ask)}` : '—'} />}
        {q?.est && <Stat k="Last real (delayed)" v={px(q.last)} />}
        <Stat k="High" v={px(L?.high)} /><Stat k="Low" v={px(L?.low)} /><Stat k="Open" v={px(L?.open)} /><Stat k="Prev close" v={px(L?.prevClose)} />
        <Stat k="Volume" v={L ? vol(L.volume) : '—'} /><Stat k="VWAP" v={px(L?.vwap)} c="accent" />
        <Stat k={caps.orderFlow ? 'POC' : 'POC est'} v={px(L?.poc)} opt /><Stat k={caps.orderFlow ? 'Value area' : 'Value area est'} v={L?.val != null ? `${px(L.val)} – ${px(L.vah)}` : '—'} opt />
        {caps.orderFlow && <Stat k="Session Δ" v={L ? `${L.cvd > 0 ? '+' : ''}${int(L.cvd)}` : '—'} c={tone(L?.cvd)} opt />}
        <span className="sp" />
        <span className={`chip ${stale ? 'bad' : 'ok'}`}><span className={`dot ${stale ? 'bad' : 'ok'}`} />{f.status !== 'open' ? 'OFFLINE' : stale ? 'STALE' : q?.est ? `LIVE ESTIMATE · ${q.est.proxy}` : caps.delayMs ? 'DELAYED' : 'STREAMING'}</span>
      </div>
    </div>
  );
}

function TradeView() {
  const s = useStore();
  const side = s.showRight && <ErrorBoundary name="Side panel"><SidePanel /></ErrorBoundary>;
  const split = s.showRight && <Splitter dir="v" onDrag={(d) => { const st = useStore.getState(); st.set({ rightW: Math.max(260, Math.min(560, st.rightW + (st.rightSide === 'right' ? -d : d))) }); }} />;
  return (
    <div className="col" style={{ height: '100%', minHeight: 0 }}>
      <MarketHeader />
      <div className="ws grow">
        {s.rightSide === 'left' && <>{side}{split}</>}
        <div className="ws-main">
          <div className="row grow" style={{ gap: 0, alignItems: 'stretch' }}>
            <ToolRail />
            <div className={`charts l${s.layout}`}>{s.charts.map((c, i) => <ErrorBoundary key={c.id} name="Chart"><ChartPanel index={i} /></ErrorBoundary>)}</div>
          </div>
          {s.showBottom && <><Splitter dir="h" onDrag={(d) => { const st = useStore.getState(); st.set({ bottomH: Math.max(120, Math.min(window.innerHeight - 260, st.bottomH - d)) }); }} /><ErrorBoundary name="Blotter"><BottomPanel /></ErrorBoundary></>}
        </div>
        {s.rightSide === 'right' && <>{split}{side}</>}
      </div>
    </div>
  );
}

function StatusBar() {
  useTick(1000);
  const f = useFeed();
  const symbol = useStore((s) => s.symbol);
  const armed = useStore((s) => s.armed);
  const p = f.provider;
  const age = feed.staleness(symbol);
  return (
    <div className="statusbar">
      <span>Feed: <span style={{ color: 'var(--text)' }}>{p?.name ?? 'none'}</span></span>
      <span>{p?.detail}</span>
      <span className="sp" />
      <span>{symbol} last update {Number.isFinite(age) ? (age > 90_000 ? `${Math.round(age / 60_000)} min ago` : `${(Math.max(0, age) / 1000).toFixed(1)}s ago`) : '—'}</span>
      <span>Clock offset {f.clockOffset >= 0 ? '+' : ''}{Math.round(f.clockOffset)} ms</span>
      <span className={armed ? 'accent' : ''}>Hotkeys {armed ? 'ARMED' : 'disarmed'}</span>
      <span>Trade Pro 0.1</span>
    </div>
  );
}

function Login() {
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hasPasskey, setHasPasskey] = useState(false);
  useEffect(() => { fetch('/api/auth').then((r) => r.json()).then((j: { passkeys?: boolean }) => setHasPasskey(j.passkeys === true && !!window.PublicKeyCredential)).catch(() => undefined); }, []);
  const submit = async () => {
    setBusy(true);
    const r = await feed.login(pw, needCode ? code : undefined);
    setBusy(false); setErr(r.error);
    if (r.need === 'totp') { setNeedCode(true); setCode(''); } else if (!r.error) { setPw(''); setCode(''); }
  };
  const passkey = async () => { setBusy(true); setErr(await feed.passkeyLogin()); setBusy(false); };
  return (
    <div className="login">
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }} aria-label="Sign in to Trade Pro">
        <div className="brand" style={{ padding: 0, width: 'auto' }}><Logo /><span>TRADE PRO</span></div>
        <div className="muted">{needCode ? 'Enter the 6-digit code from your authenticator app, or a recovery code.' : 'This gateway is password protected.'}</div>
        {!needCode && <input className="input" type="password" autoFocus autoComplete="current-password" aria-label="Gateway password" placeholder="Gateway password" value={pw} onChange={(e) => setPw(e.target.value)} style={{ height: 30, userSelect: 'text' }} />}
        {needCode && <input className="input mono" autoFocus inputMode="text" autoComplete="one-time-code" aria-label="Authenticator code or recovery code" placeholder="123456 or abcd-efgh-jkmn" value={code} onChange={(e) => setCode(e.target.value)} style={{ height: 30, userSelect: 'text', letterSpacing: 2 }} />}
        {err && <div className="banner bad" role="alert">{err}</div>}
        <button className="btn on" style={{ height: 30, justifyContent: 'center' }} disabled={busy || !pw || (needCode && code.trim().length < 6)}>{busy ? 'Signing in…' : needCode ? 'Verify' : 'Sign in'}</button>
        {needCode && <button type="button" className="btn" style={{ height: 30, justifyContent: 'center' }} onClick={() => { setNeedCode(false); setPw(''); setErr(null); }}>Back</button>}
        {hasPasskey && !needCode && <button type="button" className="btn" style={{ height: 30, justifyContent: 'center' }} disabled={busy} onClick={() => void passkey()}>Sign in with a passkey</button>}
      </form>
    </div>
  );
}

const NAV: [View, string, string][] = [['trade', 'trade', 'Trading workspace'], ['tv', 'tv', 'TradingView chart'], ['journal', 'journal', 'Journal & performance'], ['intel', 'intel', 'Market intelligence'], ['alerts', 'alerts', 'Alerts'], ['settings', 'settings', 'Settings']];
const TOOL_KEYS: Partial<Record<HotkeyAction, Tool>> = { toolCursor: 'cursor', toolHline: 'hline', toolTrend: 'trend', toolFib: 'fib', toolRect: 'rect', toolRuler: 'ruler' };

export function comboOf(e: KeyboardEvent): string {
  const k = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return `${e.ctrlKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${k}`;
}

export default function App() {
  const view = useStore((s) => s.view);
  const prefs = useStore((s) => s.prefs);
  const symbol = useStore((s) => s.symbol);
  const locked = useFeed().status === 'locked';
  const started = useRef(false);
  if (!started.current) { started.current = true; feed.start(); }

  useEffect(() => startAlertEngine(), []);
  useEffect(() => { feed.watch([symbol]); }, [symbol]);
  const accountIds = useFeed().accounts.map((a) => a.id).join('|');
  useEffect(() => {
    const st = useStore.getState();
    if (accountIds && !accountIds.split('|').includes(st.account)) { st.set({ account: 'PAPER-001', armed: false }); feed.notify('warn', 'The selected account is no longer available — switched to the paper account.'); }
  }, [accountIds]);
  useEffect(() => {
    const r = document.documentElement.style;
    r.setProperty('--accent', prefs.accent); r.setProperty('--up', prefs.up); r.setProperty('--down', prefs.down); r.setProperty('--scale', String(prefs.scale));
  }, [prefs.accent, prefs.up, prefs.down, prefs.scale]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable]') || document.querySelector('.modal-bg')) return;
      const st = useStore.getState();
      const combo = comboOf(e);
      const action = (Object.keys(st.prefs.hotkeys) as HotkeyAction[]).find((a) => st.prefs.hotkeys[a] === combo);
      if (!action) return;
      const tool = TOOL_KEYS[action];
      if (tool) { st.set({ tool }); return; }
      e.preventDefault();
      // Order hotkeys do nothing unless explicitly armed, and still pass through order confirmation.
      if (!st.armed) { feed.notify('info', 'Order hotkeys are disarmed. Arm them in the order ticket.'); return; }
      if (action === 'qtyUp') st.set({ qty: Math.min(500, st.qty + 1) });
      else if (action === 'qtyDown') st.set({ qty: Math.max(1, st.qty - 1) });
      else if (action === 'buyMarket' || action === 'sellMarket') void submitOrder({ account: st.account, symbol: st.symbol, side: action === 'buyMarket' ? 1 : -1, qty: st.qty, type: 'market', tif: 'DAY' });
      else if (action === 'flatten') void flatten(st.account, st.symbol);
      else if (action === 'cancelAll') void cancelAll(st.account, st.symbol);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (locked) return <Login />;
  return (
    <div className="app">
      <TopBar />
      <div className="body">
        <nav className="rail">
          {NAV.map(([v, icon, title], i) => <span key={v} style={{ display: 'contents' }}>{i === 5 && <span className="sp" />}<button className={view === v ? 'on' : ''} title={title} aria-label={title} onClick={() => useStore.getState().set({ view: v })}><Icon name={icon} size={17} /></button></span>)}
        </nav>
        <main style={{ minWidth: 0, minHeight: 0, position: 'relative' }}>
          <div style={{ position: 'absolute', inset: 0, visibility: view === 'trade' ? 'visible' : 'hidden' }}><TradeView /></div>
          {view !== 'trade' && <div style={{ position: 'absolute', inset: 0, background: 'var(--bg)' }}>
            <ErrorBoundary name="View">
              {view === 'tv' && <TradingViewView />}{view === 'journal' && <JournalView />}{view === 'intel' && <IntelView />}{view === 'alerts' && <AlertsView />}{view === 'settings' && <SettingsView />}
            </ErrorBoundary>
          </div>}
        </main>
      </div>
      <StatusBar />
      {view === 'trade' && <FloatingModules />}
      <Toasts />
      <ConfirmHost />
    </div>
  );
}
