import { useEffect, useState } from 'react';
import { SYMBOLS, type RiskSettings, type SessionConfig, type Sym, type TfId } from '../../shared/types';
import { TIMEFRAMES, validSessionConfig } from '../../shared/sessions';
import { GUARD_LABEL, guardsOf, type GuardMode, type Guards } from '../../shared/guard';
import { feed, useFeed } from '../data/feed';
import { comboOf } from '../App';
import { DEFAULT_HOTKEYS, DEFAULT_PREFS, useStore, type HotkeyAction, type Prefs } from '../state/store';
import { uid } from '../chart/registry';
import { Check, Field, LOCAL_TZ, Num, Seg, confirmDialog, money } from '../ui/bits';

const TABS = [['look', 'Appearance'], ['trade', 'Trading & hotkeys'], ['risk', 'Risk'], ['sessions', 'Sessions'], ['data', 'Data & brokers'], ['sec', 'Security'], ['ws', 'Workspaces']] as const;
const HK: [HotkeyAction, string, boolean][] = [['buyMarket', 'Buy at market', true], ['sellMarket', 'Sell at market', true], ['flatten', 'Flatten position', true], ['cancelAll', 'Cancel all orders', true], ['qtyUp', 'Quantity +1', true], ['qtyDown', 'Quantity −1', true],
  ['toolCursor', 'Crosshair tool', false], ['toolHline', 'Horizontal line', false], ['toolTrend', 'Trend line', false], ['toolFib', 'Fibonacci', false], ['toolRect', 'Rectangle', false], ['toolRuler', 'Ruler', false]];
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const mins = (s: string) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const Color = ({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) => <Field label={label}><div className="row"><input type="color" value={value} onChange={(e) => onChange(e.target.value)} style={{ width: 34, height: 24, padding: 0, border: '1px solid var(--border-strong)', background: 'none' }} /><span className="mono muted">{value}</span></div></Field>;
const Time = ({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) => <Field label={label}><input className="input mono" type="time" value={hhmm(value)} onChange={(e) => { if (e.target.value) onChange(mins(e.target.value)); }} /></Field>;

function RiskForm() {
  const f = useFeed();
  const acct = f.account('PAPER-001');
  const [r, setR] = useState<RiskSettings | null>(acct?.riskSettings ?? null);
  useEffect(() => { if (!r && acct) setR(acct.riskSettings); }, [acct, r]);
  if (!r || !acct) return <div className="empty">Waiting for account…</div>;
  const dirty = JSON.stringify(r) !== JSON.stringify(acct.riskSettings);
  const N = ({ k, label, step = 1, max = 1e7 }: { k: keyof RiskSettings; label: string; step?: number; max?: number }) => <Field label={label}><Num value={r[k] as number} min={0} max={max} step={step} onChange={(v) => setR({ ...r, [k]: v })} /></Field>;
  return (
    <div className="col" style={{ gap: 14, maxWidth: 720 }}>
      <div className="banner info">Limits are enforced by the gateway before an order reaches the broker, and re-checked every second against live P&L. They apply to the paper account; a live adapter would share the same checks. Orders that only reduce exposure are always allowed.</div>
      <Check checked={r.enabled} onChange={(enabled) => setR({ ...r, enabled })}>Enforce risk limits</Check>
      <div className="g4"><N k="maxDailyLoss" label="Max daily loss ($)" step={50} /><N k="dailyProfitTarget" label="Daily profit target ($)" step={50} /><N k="riskPerTrade" label="Risk per trade ($)" step={25} /><N k="warnAtPct" label="Warn at % of loss limit" max={100} /></div>
      <div className="g4"><N k="maxPosition" label="Max position / instrument" max={500} /><N k="maxTrades" label="Max trades per day (0 = off)" max={1000} /><N k="maxConsecLosses" label="Lock after N losses (0 = off)" max={50} /></div>
      <Check checked={r.lockoutOnMaxLoss} onChange={(v) => setR({ ...r, lockoutOnMaxLoss: v })}>Lock trading when the daily loss limit is reached</Check>
      <Check checked={r.lockoutOnTarget} onChange={(v) => setR({ ...r, lockoutOnTarget: v })}>Lock trading when the daily profit target is reached</Check>
      <Check checked={r.flattenOnLockout} onChange={(v) => setR({ ...r, flattenOnLockout: v })}>Flatten all positions at market on lockout</Check>
      <GuardsForm g={guardsOf(r)} rs={r} onChange={(guards) => setR({ ...r, guards })} />
      <h2>Commissions (per contract, per side)</h2>
      <div className="g4"><N k="commissionMini" label="E-mini (NQ, ES) $" step={0.01} max={50} /><N k="commissionMicro" label="Micro (MNQ, MES) $" step={0.01} max={50} /></div>
      <div className="src">Commission defaults are placeholders — enter your broker’s all-in rate (commission + exchange + NFA fees) for accurate net P&L.</div>
      <div className="row"><button className="btn on" disabled={!dirty} onClick={() => { if (!feed.send({ type: 'risk.set', settings: r })) feed.notify('error', 'Gateway offline — not saved'); else feed.notify('info', 'Risk settings saved'); }}>Save risk settings</button>{dirty && <button className="btn" onClick={() => setR(acct.riskSettings)}>Discard</button>}</div>
    </div>
  );
}

const MODE_OPTS = [['off', 'Off'], ['warn', 'Warn'], ['block', 'Block']] as const;
/** Pre-trade rules: each one off, a warning in the ticket, or a hard block at the gateway. */
function GuardsForm({ g, rs, onChange }: { g: Guards; rs: RiskSettings; onChange: (g: Guards) => void }) {
  const row = (id: keyof Guards, hint: string, extra?: React.ReactNode) => {
    const v = g[id], mode = typeof v === 'string' ? v : v.mode;
    const set = (m: GuardMode) => onChange({ ...g, [id]: typeof v === 'string' ? m : { ...v, mode: m } });
    return (
      <div className="guard-row" key={id}>
        <div className="col" style={{ gap: 2 }}><b>{GUARD_LABEL[id]}</b><span className="faint">{hint}</span></div>
        <div className="row" style={{ gap: 8 }}>{extra}<Seg value={mode} onChange={set} options={MODE_OPTS} /></div>
      </div>
    );
  };
  const minutes = (k: 'news' | 'openingMinutes' | 'cooldown', max: number) => <label className="row" style={{ gap: 4 }}><Num value={g[k].minutes} min={1} max={max} onChange={(m) => onChange({ ...g, [k]: { ...g[k], minutes: Math.round(m) } })} /><span className="faint">min</span></label>;
  return (
    <div className="col" style={{ gap: 6 }}>
      <h2>Pre-trade rules</h2>
      <div className="src">Checked live in the order ticket and again by the gateway before an order is sent. <b>Warn</b> asks you to confirm; <b>Block</b> refuses the order. Orders that only reduce a position are never blocked. The same rules score each day in Journal → Daily.</div>
      {row('requireStop', 'Use a bracket, or have a resting stop on the position before adding.')}
      {row('riskPerTrade', `Loss at the stop incl. commission above $${rs.riskPerTrade} (risk per trade above).`)}
      {row('dailyLossRoom', `If this stop is hit, the day would end below −$${rs.maxDailyLoss} (max daily loss above).`)}
      {row('news', 'High-impact scheduled events from the macro calendar (FOMC).', minutes('news', 120))}
      {row('openingMinutes', 'Minutes after the 09:30 ET open (exchange calendar; skipped on days without RTH).', minutes('openingMinutes', 120))}
      {row('cutoff', 'No new entries from this ET time until the 18:00 ET roll.', <input className="input mono" type="time" value={hhmm(g.cutoff.at)} onChange={(e) => { if (e.target.value) onChange({ ...g, cutoff: { ...g.cutoff, at: mins(e.target.value) } }); }} />)}
      {row('cooldown', 'After a losing trade closes.', minutes('cooldown', 240))}
    </div>
  );
}

function SessionsForm() {
  const f = useFeed();
  const [c, setC] = useState<SessionConfig>(f.sessions);
  const dirty = JSON.stringify(c) !== JSON.stringify(f.sessions);
  const ok = validSessionConfig(c);
  return (
    <div className="col" style={{ gap: 14, maxWidth: 720 }}>
      <div className="banner info">Times are wall-clock times in the selected zone; daylight-saving shifts are handled by the IANA time-zone database, so 09:30 New York stays 09:30 all year. The CME trading day itself always rolls at 18:00 ET.</div>
      <div className="g3">
        <Field label="Session time zone (IANA)"><input className={`input ${ok ? '' : 'bad'}`} value={c.tz} onChange={(e) => setC({ ...c, tz: e.target.value.trim() })} list="tzs" /><datalist id="tzs">{['America/New_York', 'America/Chicago', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'UTC', LOCAL_TZ].map((z) => <option key={z} value={z} />)}</datalist></Field>
      </div>
      <h2>Sessions</h2>
      {c.sessions.map((s, i) => (
        <div className="row" key={s.id} style={{ alignItems: 'flex-end' }}>
          <div style={{ width: 200 }}><Field label="Name"><input className="input" value={s.name} maxLength={20} onChange={(e) => setC({ ...c, sessions: c.sessions.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)) })} /></Field></div>
          <Time label="Start" value={s.start} onChange={(v) => setC({ ...c, sessions: c.sessions.map((x, k) => (k === i ? { ...x, start: v } : x)) })} />
          <Time label="End" value={s.end} onChange={(v) => setC({ ...c, sessions: c.sessions.map((x, k) => (k === i ? { ...x, end: v } : x)) })} />
          <button className="btn ghost danger" onClick={() => setC({ ...c, sessions: c.sessions.filter((_, k) => k !== i) })}>Remove</button>
        </div>
      ))}
      <div><button className="btn sm" disabled={c.sessions.length >= 8} onClick={() => setC({ ...c, sessions: [...c.sessions, { id: uid('s'), name: 'Custom', start: 600, end: 720 }] })}>Add session</button></div>
      <h2>Regular trading hours & reference ranges</h2>
      <div className="g4">
        <Time label="RTH open" value={c.rthStart} onChange={(v) => setC({ ...c, rthStart: v })} /><Time label="RTH close" value={c.rthEnd} onChange={(v) => setC({ ...c, rthEnd: v })} /><Time label="Premarket starts" value={c.premarketStart} onChange={(v) => setC({ ...c, premarketStart: v })} />
      </div>
      <div className="g4">
        <Field label="Opening range (minutes)"><Num value={c.orMinutes} min={1} max={240} onChange={(v) => setC({ ...c, orMinutes: Math.round(v) })} /></Field>
        <Field label="Initial balance (minutes)"><Num value={c.ibMinutes} min={1} max={390} onChange={(v) => setC({ ...c, ibMinutes: Math.round(v) })} /></Field>
      </div>
      <div className="row"><button className="btn on" disabled={!dirty || !ok} onClick={() => { if (!feed.send({ type: 'sessions.set', config: c })) feed.notify('error', 'Gateway offline — not saved'); }}>Save sessions</button>{dirty && <button className="btn" onClick={() => setC(f.sessions)}>Discard</button>}{!ok && <span className="down">Invalid time zone or values</span>}</div>
    </div>
  );
}

function Hotkeys() {
  const prefs = useStore((s) => s.prefs);
  const [capture, setCapture] = useState<HotkeyAction | null>(null);
  useEffect(() => {
    if (!capture) return;
    const k = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation();
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      const combo = comboOf(e);
      const order = HK.find((h) => h[0] === capture)![2];
      if (order && !e.shiftKey && !e.ctrlKey && !e.altKey) { feed.notify('warn', 'Order hotkeys must include a modifier key (Shift, Ctrl or Alt) to prevent accidental execution'); return; }
      const clash = HK.find((h) => h[0] !== capture && prefs.hotkeys[h[0]] === combo);
      if (clash) { feed.notify('warn', `${combo} is already assigned to “${clash[1]}”`); return; }
      useStore.getState().setPrefs({ hotkeys: { ...prefs.hotkeys, [capture]: combo } });
      setCapture(null);
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [capture, prefs.hotkeys]);
  return (
    <div className="col" style={{ gap: 8, maxWidth: 520 }}>
      <div className="banner warn">Order hotkeys only work while armed in the order ticket, never while typing in a field, must include a modifier key, and still show the order confirmation unless you turn confirmations off. Arming resets every time the app loads.</div>
      {HK.map(([a, label, order]) => (
        <div key={a} className="row" style={{ borderTop: '1px solid var(--border)', paddingTop: 7 }}>
          <span className="grow">{label}{order && <span className="src" style={{ marginLeft: 8 }}>requires arming</span>}</span>
          <kbd>{capture === a ? 'press keys…' : prefs.hotkeys[a]}</kbd>
          <button className={`btn sm ${capture === a ? 'on' : ''}`} onClick={() => setCapture(capture === a ? null : a)}>{capture === a ? 'Cancel' : 'Rebind'}</button>
        </div>
      ))}
      <div><button className="btn sm" onClick={() => useStore.getState().setPrefs({ hotkeys: DEFAULT_HOTKEYS })}>Restore default hotkeys</button></div>
    </div>
  );
}

interface TvState { status: string; error: string; env: string; user: string; accounts: string[]; saved: { env: 'demo' | 'live'; username: string } | null; sync: string }
/**
 * Tradovate sign-in. The password goes from this form straight to the local gateway, which uses it once
 * to request a Tradovate access token and then discards it. Nothing secret is stored.
 */
function TradovateCard() {
  const f = useFeed();
  const [st, setSt] = useState<TvState | null>(null);
  const [env, setEnv] = useState<'demo' | 'live'>('demo');
  const [user, setUser] = useState('');
  const [pw, setPw] = useState('');
  const [cid, setCid] = useState('');
  const [sec, setSec] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const load = async () => {
    try {
      const j = await feed.api<TvState & { ok?: boolean; reason?: string }>('/api/tradovate');
      if (j.status === undefined) return setMsg({ bad: true, text: j.reason ?? 'Could not read Tradovate status' });
      setSt(j);
      if (j.saved && !user) { setEnv(j.saved.env); setUser(j.saved.username); }
    } catch { setSt(null); }
  };
  // Refresh when the gateway reports account changes (connect / disconnect / session loss).
  useEffect(() => { void load(); }, [f.accounts.length, f.status]);
  const connect = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await feed.api<{ ok: boolean; reason?: string; accounts?: string[] }>('/api/tradovate/connect', { env, username: user.trim(), password: pw, cid: cid.trim() || undefined, sec: sec.trim() || undefined });
      setMsg(r.ok ? { bad: false, text: `Connected: ${r.accounts?.join(', ') || 'no active accounts on this login'}. Choose the account in the top bar.` } : { bad: true, text: r.reason ?? 'Sign-in failed' });
    } catch (e) { setMsg({ bad: true, text: (e as Error).message }); }
    setPw(''); setSec(''); setBusy(false); void load();
  };
  const disconnect = async () => { await feed.api('/api/tradovate/disconnect', {}); setMsg({ bad: false, text: 'Disconnected from Tradovate' }); void load(); };
  const on = st?.status === 'connected';
  return (
    <div className="card">
      <div className="card-h"><h2>Tradovate</h2><span className="sp" /><span className={`chip ${on ? 'ok' : st?.status === 'error' ? 'bad' : ''}`}>{on ? `CONNECTED · ${st!.env.toUpperCase()}` : st?.status === 'connecting' ? 'SIGNING IN…' : 'NOT CONNECTED'}</span></div>
      <div className="card-b col" style={{ gap: 10 }}>
        {on ? <>
          <div className="kv"><span>Signed in as</span><span>{st!.user}</span></div>
          <div className="kv"><span>Accounts</span><span>{st!.accounts.join(', ') || 'none active'}</span></div>
          <div className="kv"><span>Sync</span><span>{st!.sync === 'socket' ? 'live events' : 'polling every 3 s'}</span></div>
          <div className="src" style={{ whiteSpace: 'normal' }}>Each account appears in the top-bar account menu. {st!.env === 'live' ? 'Live orders always ask for confirmation.' : 'Demo accounts are Tradovate simulation.'} Trade Pro’s risk limits (Settings → Risk) are checked before an order is sent; Tradovate and your prop firm still enforce their own rules.</div>
          <div className="row"><button className="btn danger" onClick={disconnect}>Disconnect</button></div>
        </> : <>
          {st?.status === 'error' && st.error && <div className="banner bad">{st.error}</div>}
          <Field label="Environment"><Seg value={env} onChange={setEnv} options={[['demo', 'Demo (simulation)'], ['live', 'Live — real money or prop firm']] as const} /></Field>
          <div className="g2">
            <Field label="Tradovate username"><input className="input" autoComplete="username" value={user} maxLength={100} onChange={(e) => setUser(e.target.value)} style={{ userSelect: 'text' }} /></Field>
            <Field label="Password"><input className="input" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} style={{ userSelect: 'text' }} /></Field>
          </div>
          <div className="g2">
            <Field label="API key — cid (if you have one)"><input className="input" value={cid} maxLength={40} onChange={(e) => setCid(e.target.value)} style={{ userSelect: 'text' }} /></Field>
            <Field label="API key — secret"><input className="input" type="password" autoComplete="off" value={sec} onChange={(e) => setSec(e.target.value)} style={{ userSelect: 'text' }} /></Field>
          </div>
          {msg && !(msg.bad && st?.status === 'error' && st.error === msg.text) && <div className={`banner ${msg.bad ? 'bad' : 'info'}`} style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>}
          <div className="row"><button className="btn on" disabled={busy || !user.trim() || !pw} onClick={connect}>{busy ? 'Signing in…' : 'Sign in to Tradovate'}</button><span className="src">Can take up to a minute if Tradovate imposes a wait.</span></div>
          <div className="banner info" style={{ whiteSpace: 'normal' }}>
            Uses Tradovate’s official API. Your password is sent only to the Trade Pro gateway on this computer, used once to get a session token from Tradovate, and never saved; tokens are kept in memory. Tradovate normally requires API access on the account (an API key from your Tradovate settings, which may be a paid add-on).
            <br /><b>Prop-firm accounts:</b> your firm decides whether outside software may trade the account. Many block API access or prohibit third-party platforms — check your firm’s rules before trading here, since a violation can cost you the account.
          </div>
        </>}
      </div>
    </div>
  );
}

function Security() {
  const f = useFeed();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [has, setHas] = useState<boolean | null>(null);
  const [pub, setPub] = useState(false);
  const [min, setMin] = useState(8);
  useEffect(() => { fetch('/api/auth').then((r) => r.json()).then((j: { required: boolean; public?: boolean; minLength?: number }) => { setHas(j.required); setPub(j.public === true); setMin(j.minLength ?? 8); }).catch(() => setHas(null)); }, [f.status]);
  const submit = async (remove: boolean) => {
    if (!remove && next !== again) return setMsg('New passwords do not match');
    const err = await feed.setPassword(cur, remove ? '' : next);
    setMsg(err ?? (remove ? 'Password removed' : 'Password saved — this browser stays signed in'));
    if (!err) { setCur(''); setNext(''); setAgain(''); setHas(!remove); }
  };
  const pw = (v: string, set: (x: string) => void, ph: string, ac: string) => <input className="input" type="password" autoComplete={ac} placeholder={ph} value={v} onChange={(e) => set(e.target.value)} style={{ userSelect: 'text' }} />;
  return (
    <div className="col" style={{ gap: 12, maxWidth: 420 }}>
      {pub ? <div className="banner info">This Trade Pro is reachable on the internet over HTTPS, so a password is always required and cannot be removed here. Forgot it? Reset it on the server with <span className="mono">npm run set-password</span>. Sessions expire after 12 hours; repeated wrong passwords are slowed down.</div>
      : <div className="banner info">The gateway only listens on this computer (127.0.0.1). A password adds a sign-in screen and is required before any data or order command is accepted. It is stored as a salted scrypt hash in <span className="mono">data/auth.json</span>; sessions expire after 12 hours.</div>}
      <div className="kv"><span>Status</span><span>{has == null ? '—' : has ? 'Password required' : 'No password set'}</span></div>
      {has && <Field label="Current password">{pw(cur, setCur, '', 'current-password')}</Field>}
      <Field label={`New password (${min}+ characters)`}>{pw(next, setNext, '', 'new-password')}</Field>
      <Field label="Repeat new password">{pw(again, setAgain, '', 'new-password')}</Field>
      {msg && <div className="banner warn">{msg}</div>}
      <div className="row">
        <button className="btn on" disabled={next.length < min || (has === true && !cur)} onClick={() => submit(false)}>{has ? 'Change password' : 'Set password'}</button>
        {has && !pub && <button className="btn danger" disabled={!cur} onClick={() => submit(true)}>Remove password</button>}
        {has && <button className="btn" onClick={() => feed.signOut()}>Sign out</button>}
      </div>
    </div>
  );
}

export function SettingsView() {
  const f = useFeed();
  const s = useStore();
  const p = s.prefs;
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('look');
  const [name, setName] = useState('');
  const set = (x: Partial<Prefs>) => s.setPrefs(x);
  const move = (i: number, d: number) => { const m = [...s.modules]; const j = i + d; if (j < 0 || j >= m.length) return; [m[i], m[j]] = [m[j], m[i]]; s.set({ modules: m }); };
  const MOD: Record<string, string> = { dom: 'Depth ladder', tape: 'Time & sales', entry: 'Order ticket' };
  return (
    <div className="page">
      <div className="row" style={{ marginBottom: 14 }}><h1>Settings</h1><span className="sp" /><span className="src">Interface preferences are stored in this browser · risk, sessions and journal are stored by the gateway</span></div>
      <div style={{ marginBottom: 16 }}><Seg value={tab} onChange={setTab} options={TABS} /></div>
      {tab === 'look' && (
        <div className="col" style={{ gap: 14, maxWidth: 720 }}>
          <div className="g4"><Color label="Accent" value={p.accent} onChange={(accent) => set({ accent })} /><Color label="Up / bid-lift" value={p.up} onChange={(up) => set({ up })} /><Color label="Down / offer-hit" value={p.down} onChange={(down) => set({ down })} /></div>
          <div className="g4">
            <Field label="Interface scale"><Seg value={String(p.scale)} onChange={(v) => set({ scale: Number(v) })} options={[['0.92', 'Compact'], ['1', 'Default'], ['1.1', 'Large'], ['1.2', 'XL']] as const} /></Field>
            <Field label="Chart grid intensity %"><Num value={Math.round(p.gridAlpha * 100)} min={0} max={200} step={10} onChange={(v) => set({ gridAlpha: v / 100 })} /></Field>
          </div>
          <Field label="Display time zone"><Seg value={p.tz} onChange={(tz) => set({ tz })} options={[['exchange', 'Exchange (New York)'], ['local', `Local (${LOCAL_TZ})`], ['utc', 'UTC']] as const} /></Field>
          <h2>Layout</h2>
          <Field label="Trading column position"><Seg value={s.rightSide} onChange={(rightSide) => s.set({ rightSide })} options={[['left', 'Left of charts'], ['right', 'Right of charts']] as const} /></Field>
          <div className="col" style={{ gap: 6, maxWidth: 360 }}>
            <span className="label">Trading column order</span>
            {s.modules.map((m, i) => <div className="row" key={m}><span className="grow">{MOD[m]}</span><button className="btn sm" disabled={i === 0} onClick={() => move(i, -1)}>↑</button><button className="btn sm" disabled={i === s.modules.length - 1} onClick={() => move(i, 1)}>↓</button><button className="btn sm" onClick={() => { const fl = { ...s.floating }; if (fl[m]) delete fl[m]; else fl[m] = { x: 120 + i * 40, y: 110 + i * 40, w: 340, h: m === 'entry' ? 520 : 420 }; s.set({ floating: fl }); }}>{s.floating[m] ? 'Dock' : 'Float'}</button><button className="btn sm" onClick={() => s.set({ modules: s.modules.filter((x) => x !== m) })}>Hide</button></div>)}
            <span className="src">Floated panels become movable, resizable windows over the trading workspace.</span>
            {Object.keys(MOD).filter((m) => !s.modules.includes(m)).map((m) => <div className="row" key={m}><span className="grow muted">{MOD[m]} (hidden)</span><button className="btn sm" onClick={() => s.set({ modules: [...s.modules, m] })}>Show</button></div>)}
          </div>
          <div><button className="btn sm" onClick={() => set({ accent: DEFAULT_PREFS.accent, up: DEFAULT_PREFS.up, down: DEFAULT_PREFS.down, gridAlpha: DEFAULT_PREFS.gridAlpha, scale: 1 })}>Restore default appearance</button></div>
        </div>
      )}
      {tab === 'trade' && (
        <div className="col" style={{ gap: 14 }}>
          <div className="col" style={{ gap: 10, maxWidth: 720 }}>
            <Check checked={p.confirmOrders} onChange={async (v) => { if (!v && !(await confirmDialog({ title: 'Disable order confirmation', lines: [['Effect', 'Paper orders are sent immediately']], note: 'Live orders always require confirmation regardless of this setting.', confirm: 'Disable confirmations', tone: 'danger' }))) return; set({ confirmOrders: v }); }}>Confirm every order before it is sent</Check>
            <div className="g4">
              <Field label="Default instrument"><select className="input" value={p.defaultSymbol} onChange={(e) => set({ defaultSymbol: e.target.value as Sym })}>{SYMBOLS.map((x) => <option key={x}>{x}</option>)}</select></Field>
              <Field label="Default timeframe"><select className="input" value={p.defaultTf} onChange={(e) => set({ defaultTf: e.target.value as TfId })}>{TIMEFRAMES.map((x) => <option key={x}>{x}</option>)}</select></Field>
              <Field label="Default quantity"><Num value={p.defaultQty} min={1} max={500} onChange={(v) => { set({ defaultQty: Math.round(v) }); s.set({ qty: Math.round(v) }); }} /></Field>
            </div>
          </div>
          <h2>Hotkeys</h2>
          <Hotkeys />
        </div>
      )}
      {tab === 'risk' && <RiskForm />}
      {tab === 'sessions' && <SessionsForm />}
      {tab === 'data' && (
        <div className="cards" style={{ maxWidth: 860 }}>
          <TradovateCard />
          {[['Market data providers', f.providers], ['Broker connections', f.brokers]].map(([title, list]) => (
            <div className="card" key={title as string}>
              <div className="card-h"><h2>{title as string}</h2></div>
              <div className="card-b col" style={{ gap: 10 }}>
                {(list as typeof f.providers).map((x) => (
                  <div className="row" key={x.id} style={{ alignItems: 'flex-start' }}>
                    <span className={`dot ${x.status === 'connected' ? 'ok' : x.status === 'connecting' ? 'warn' : ''}`} style={{ marginTop: 5 }} />
                    <div className="grow"><div>{x.name} {x.simulated && <span className="chip sim" style={{ marginLeft: 6 }}>SIMULATED</span>}</div><div className="muted">{x.detail}</div>{x.caps && <div className="src" style={{ whiteSpace: 'normal' }}>Order flow & footprint: {x.caps.orderFlow ? 'yes' : 'no'} · Depth: {x.caps.depth ? 'yes' : 'no'} · Sub-minute bars: {x.caps.subMinute ? 'yes' : 'no'} · Delay: {x.caps.delayMs ? `~${Math.round(x.caps.delayMs / 60000)} min` : 'none'}</div>}</div>
                    {x.caps && !x.active && x.status !== 'unconfigured' && <button className="btn sm" onClick={() => feed.send({ type: 'feed.set', id: x.id })}>Use this source</button>}
                    <span className={`chip ${x.status === 'connected' ? 'ok' : ''}`}>{x.active && x.status !== 'connected' ? x.status.toUpperCase() : x.active ? 'ACTIVE' : x.status === 'unconfigured' ? 'UNCONFIGURED' : x.caps ? 'AVAILABLE' : x.status.toUpperCase()}</span>
                  </div>
                ))}
                {!(list as typeof f.providers).length && <div className="empty">Gateway offline</div>}
              </div>
            </div>
          ))}
          <div className="banner info">
            Broker credentials are never stored. Tradovate sign-in passes your password to the gateway on this computer for a single token request. Other brokers and licensed feeds plug in through the <span className="mono">Broker</span> and <span className="mono">MarketDataProvider</span> interfaces — see README → “Going live”. Without a connected broker the live account refuses every order, and no price is presented as exchange data unless it is.
          </div>
          <div className="kv" style={{ maxWidth: 420 }}><span>Gateway</span><span>{f.status} · {f.latency == null ? '—' : Math.round(f.latency) + ' ms'} · {f.reconnects} reconnects</span></div>
          <div className="kv" style={{ maxWidth: 420 }}><span>Paper balance</span><span>{money(f.account('PAPER-001')?.balance)}</span></div>
        </div>
      )}
      {tab === 'sec' && <Security />}
      {tab === 'ws' && (
        <div className="col" style={{ gap: 12, maxWidth: 620 }}>
          <div className="src">A workspace stores the chart layout, every chart’s instrument, timeframe, indicators and profile settings, and panel sizes. Drawings are kept per instrument and shared across workspaces.</div>
          <div className="row"><input className="input grow" placeholder="Workspace name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} /><button className="btn on" disabled={!name.trim()} onClick={() => { s.saveWorkspace(name.trim()); setName(''); }}>Save current workspace</button></div>
          {!Object.keys(s.workspaces).length && <div className="empty">No saved workspaces</div>}
          {Object.entries(s.workspaces).map(([n, w]) => (
            <div className="row" key={n} style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
              <span className="grow">{n}<span className="src" style={{ marginLeft: 8 }}>{w.charts.map((c) => `${c.symbol} ${c.tf}`).join(' · ')}</span></span>
              <button className="btn sm" onClick={() => { s.loadWorkspace(n); s.set({ view: 'trade' }); }}>Load</button><button className="btn sm" onClick={() => s.saveWorkspace(n)}>Overwrite</button><button className="btn ghost sm danger" onClick={() => s.deleteWorkspace(n)}>Delete</button>
            </div>
          ))}
          <div style={{ marginTop: 10 }}><button className="btn danger" onClick={async () => { if (await confirmDialog({ title: 'Reset interface', lines: [['Resets', 'Layout, charts, appearance, hotkeys'], ['Keeps', 'Drawings, alerts, saved workspaces, journal']], confirm: 'Reset', tone: 'danger' })) s.reset(); }}>Reset layout and preferences to defaults</button></div>
        </div>
      )}
    </div>
  );
}
