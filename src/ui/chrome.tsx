/** The frame around every screen: navigation, Ctrl+K, the capture button, shortcuts, save state, undo and errors. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { go, href, SECTIONS, useRoute, type Section } from '../router';
import { useApp, type Density } from '../state';
import { token } from '../data/source';
import { dateShort, money, rText } from './num';
import { solidR } from '../../shared/journal/doc';
import { SYMBOLS, type Sym } from '../../shared/types';
import { PriceInput } from './price';
import { zonedTime } from '../../shared/journal/importer';

export function Mark() {
  return <svg className="mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17 L9 11 L13 14 L21 6" /><line x1="3" x2="21" y1="21" y2="21" /></svg>;
}

export function Shell({ children }: { children: ReactNode }) {
  const route = useRoute(), source = useApp((s) => s.source), snap = useApp((s) => s.snap);
  const nav = (
    <nav className="nav" aria-label="Sections">
      {SECTIONS.map((s, i) => (
        <a key={s.key} href={href(s.key)} className="nav-a" aria-current={route.section === s.key ? 'page' : undefined}>
          <span className="nav-i num" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span><span className="nav-l">{s.label}</span>
        </a>
      ))}
    </nav>
  );
  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <header className="bar">
        <a className="brand" href={href('today')}><Mark /><span>Trade Pro</span></a>
        {nav}
        <div className="bar-end">
          {source.label ? <span className="src-tag" title="Generated data. Nothing here is a real trade.">{source.label}</span> : null}
          {snap?.problem ? <span className="src-tag warn">Read-only</span> : null}
          <SaveState />
          <button className="btn ghost k" onClick={() => useApp.getState().open('palette', true)} aria-keyshortcuts="Control+K">Search<kbd>Ctrl K</kbd></button>
          <button className="btn primary" onClick={() => useApp.setState({ capture: true, captureKind: 'note' })} aria-keyshortcuts="N">Capture</button>
          <a className="btn ghost" href={href('settings')} aria-label="Settings" aria-current={route.section === 'settings' ? 'page' : undefined}>Settings</a>
        </div>
      </header>
      <main id="main" tabIndex={-1}>{children}</main>
      <Palette /><Help /><Capture /><UndoToast />
    </div>
  );
}

export function SaveState() {
  const s = useApp((x) => x.save);
  if (s.state === 'idle') return null;
  if (s.state === 'failed') return <span className="save failed" role="alert">Not saved: {s.reason} <button className="link" onClick={s.retry}>Try again</button></span>;
  return <span className="save" role="status">{s.state === 'saving' ? 'Saving…' : 'Saved'}</span>;
}

export function UndoToast() {
  const u = useApp((s) => s.undo);
  if (!u) return null;
  return <div className="toast" role="status">{u.text}<button className="link" onClick={u.undo}>Undo</button></div>;
}

/** A page header: the question it answers, then an optional line of context. */
export function Head({ q, title, sub, right }: { q: string; title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <header className="phead">
      <div><p className="kicker">{q}</p><h1>{title}</h1>{sub ? <p className="sub">{sub}</p> : null}</div>
      {right ? <div className="phead-r">{right}</div> : null}
    </header>
  );
}
export function DensityPick({ view }: { view: string }) {
  const d = useApp((s) => s.density[view] ?? 'standard'), set = useApp((s) => s.setDensity);
  return (
    <div className="seg" role="radiogroup" aria-label="Density">
      {(['focus', 'standard', 'dense'] as Density[]).map((x) => <button key={x} role="radio" aria-checked={d === x} className="seg-b" onClick={() => set(view, x)}>{x[0].toUpperCase() + x.slice(1)}</button>)}
    </div>
  );
}
export const Skeleton = ({ lines = 6 }: { lines?: number }) => <div className="skel" aria-busy="true" aria-label="Loading">{Array.from({ length: lines }, (_, i) => <span key={i} className="skel-l" style={{ width: `${60 + ((i * 37) % 40)}%` }} />)}</div>;
export function Problem({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <div className="problem" role="alert"><h2>{title}</h2><p>{children}</p>{action}</div>;
}

// ── Ctrl+K ──────────────────────────────────────────────────────────────
interface Cmd { label: string; hint?: string; run: () => void }
export function Palette() {
  const open = useApp((s) => s.palette), snap = useApp((s) => s.snap), [q, setQ] = useState(''), [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) { setQ(''); setI(0); } }, [open]);
  const cmds = useMemo<Cmd[]>(() => {
    const st = useApp.getState(), base: Cmd[] = [
      ...SECTIONS.map((s) => ({ label: `Go to ${s.label}`, hint: s.question, run: () => go(s.key) })),
      { label: 'Capture a note', hint: 'N', run: () => useApp.setState({ capture: true, captureKind: 'note' }) },
      { label: 'Intent ticket', hint: 'I', run: () => useApp.setState({ capture: true, captureKind: 'intent' }) },
      { label: 'Missed trade', hint: 'M', run: () => useApp.setState({ capture: true, captureKind: 'missed' }) },
      { label: 'Review trades one at a time', run: () => go('inbox', { review: '1' }) },
      { label: 'Write the plan', run: () => go('capture', { tab: 'plan' }) },
      { label: 'Import fills', run: () => go('capture', { tab: 'import' }) },
      { label: 'Import minute bars', run: () => go('capture', { tab: 'bars' }) },
      { label: 'Check a statement', run: () => go('capture', { tab: 'statement' }) },
      { label: 'Inbox', hint: 'what is missing', run: () => go('inbox') },
      { label: `Theme: ${st.theme === 'dark' ? 'light' : 'dark'}`, run: () => st.set('theme', st.theme === 'dark' ? 'light' : 'dark') },
      { label: `Privacy: ${st.privacy ? 'show' : 'hide'} money`, hint: 'P', run: () => st.set('privacy', !st.privacy) },
      { label: `Colour-blind safe colours ${st.cb ? 'off' : 'on'}`, run: () => st.set('cb', !st.cb) },
      { label: 'Keyboard shortcuts', hint: '?', run: () => st.open('help', true) },
      { label: 'Settings', run: () => go('settings') },
      { label: 'Trades: losses only', run: () => go('trades', { outcome: 'loss' }) },
      { label: 'Trades: no known stop', run: () => go('trades', { r: 'none' }) },
      { label: 'Trades: not reviewed', run: () => go('trades', { reviewed: 'no' }) },
    ];
    const trades = (snap?.trades ?? []).slice(-400).reverse().map((t) => ({ label: `${t.symbol} ${t.side > 0 ? 'long' : 'short'} · ${dateShort(t.tradingDate)}`, hint: `${rText(solidR(t), 1)} · ${st.privacy ? '•••' : money(t.net)}`, run: () => go(`trade/${encodeURIComponent(t.id)}`) }));
    return [...base, ...trades];
  }, [snap]);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = cmds.filter((c) => words.every((w) => `${c.label} ${c.hint ?? ''}`.toLowerCase().includes(w))).slice(0, 12);
  if (!open) return null;
  const close = () => useApp.getState().open('palette', false);
  return (
    <div className="scrim" onMouseDown={close}>
      <div className="dialog palette" role="dialog" aria-modal="true" aria-label="Search and commands" onMouseDown={(e) => e.stopPropagation()}>
        <input ref={input} autoFocus className="pal-in" value={q} placeholder="Search trades, sections and commands" aria-label="Search" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-activedescendant={hits[i] ? `pal-${i}` : undefined}
          onChange={(e) => { setQ(e.target.value); setI(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setI(Math.min(hits.length - 1, i + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setI(Math.max(0, i - 1)); }
            else if (e.key === 'Enter' && hits[i]) { close(); hits[i].run(); }
            else if (e.key === 'Escape') close();
          }} />
        <ul id="pal-list" role="listbox" className="pal-list">
          {hits.map((c, k) => <li key={c.label + k} id={`pal-${k}`} role="option" aria-selected={k === i} className="pal-o" onMouseEnter={() => setI(k)} onClick={() => { close(); c.run(); }}><span>{c.label}</span>{c.hint ? <span className="pal-h num">{c.hint}</span> : null}</li>)}
          {!hits.length ? <li className="pal-none">Nothing matches.</li> : null}
        </ul>
      </div>
    </div>
  );
}

// ── ? ───────────────────────────────────────────────────────────────────
export const SHORTCUTS: [string, string][] = [
  ['Ctrl K', 'Search and commands'], ['N', 'Capture a note'], ['I', 'Intent ticket, before a trade'], ['M', 'A trade I saw and did not take'], ['?', 'This sheet'], ['P', 'Hide or show money'],
  ['G then T / R / V / L / E', 'Today, Trades, Review, Lab, Letters'], ['J K or arrows', 'Move in a table'], ['Enter', 'Open the row'], ['C', 'Copy the row'],
  ['[ and ]', 'Previous and next trade'], ['Esc', 'Close'],
];
export function Help() {
  const open = useApp((s) => s.help);
  if (!open) return null;
  const close = () => useApp.getState().open('help', false);
  return (
    <div className="scrim" onMouseDown={close}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="help-h" onMouseDown={(e) => e.stopPropagation()}>
        <h2 id="help-h">Keyboard</h2>
        <dl className="keys">{SHORTCUTS.map(([k, v]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></div>)}</dl>
        <button className="btn" onClick={close} autoFocus>Close</button>
      </div>
    </div>
  );
}

// ── Capture ─────────────────────────────────────────────────────────────
/**
 * One capture button. A note (about today or the last trade), or an intent ticket: what I am about to do, written
 * before the fill exists. When the fills are imported the ticket joins its trade and counts as said before the entry.
 */
export function Capture() {
  const open = useApp((s) => s.capture), kind = useApp((s) => s.captureKind), snap = useApp((s) => s.snap), source = useApp((s) => s.source);
  if (!open || !snap) return null;
  const close = () => useApp.getState().open('capture', false);
  const setKind = (k: 'note' | 'intent' | 'missed') => useApp.setState({ captureKind: k });
  return (
    <div className="scrim" onMouseDown={close}>
      <div className="dialog capture" role="dialog" aria-modal="true" aria-labelledby="cap-h" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') close(); }}>
        <div className="cap-top">
          <h2 id="cap-h">Capture</h2>
          <div className="seg" role="radiogroup" aria-label="What">
            <button type="button" role="radio" aria-checked={kind === 'note'} className="seg-b" onClick={() => setKind('note')}>Note</button>
            <button type="button" role="radio" aria-checked={kind === 'intent'} className="seg-b" onClick={() => setKind('intent')}>Intent ticket</button>
            <button type="button" role="radio" aria-checked={kind === 'missed'} className="seg-b" onClick={() => setKind('missed')}>Missed trade</button>
          </div>
        </div>
        {kind === 'note' ? <NoteForm close={close} /> : kind === 'intent' ? <IntentForm close={close} /> : <MissedForm close={close} />}
        <p className="cap-more muted">{source.kind === 'demo' ? 'Synthetic journal: kept in this tab only. ' : ''}Also: <a href={href('capture', { tab: 'plan' })} onClick={close}>write the plan</a> · <a href={href('capture', { tab: 'import' })} onClick={close}>import fills</a> · <a href={href('capture', { tab: 'statement' })} onClick={close}>check a statement</a></p>
      </div>
    </div>
  );
}
function NoteForm({ close }: { close: () => void }) {
  const snap = useApp((s) => s.snap)!;
  const [text, setText] = useState(''), [about, setAbout] = useState<'day' | 'trade'>('day');
  const last = snap.trades.at(-1) ?? null;
  const subject = about === 'trade' && last ? last.id : `day:${snap.today}`, field = about === 'trade' && last ? 'notes' : 'sessionNotes';
  const save = async () => {
    if (!text.trim()) return;
    const prev = (snap.notes[subject]?.[field]?.v as string | undefined) ?? null, value = prev ? `${prev}\n${text.trim()}` : text.trim();
    close();
    await useApp.getState().testify([{ subject, field, value }], { text: 'Note saved.', back: [{ subject, field, value: prev ?? '' }] });
  };
  return (
    <>
      <div className="seg" role="radiogroup" aria-label="About">
        <button type="button" role="radio" aria-checked={about === 'day'} className="seg-b" onClick={() => setAbout('day')}>Today</button>
        <button type="button" role="radio" aria-checked={about === 'trade'} className="seg-b" disabled={!last} onClick={() => setAbout('trade')}>Last trade{last ? ` · ${last.symbol} ${dateShort(last.tradingDate)}` : ''}</button>
      </div>
      <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} rows={5} aria-label="Note" placeholder="What happened, in your words. It is kept with the time you wrote it."
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save(); }} />
      <div className="row-end"><span className="muted">Ctrl Enter saves.</span><button type="button" className="btn" onClick={close}>Cancel</button><button type="button" className="btn primary" onClick={() => void save()} disabled={!text.trim()}>Save note</button></div>
    </>
  );
}
/** A trade I saw and did not take. Its time is today's, in New York; written now, so the record shows how late. */
function MissedForm({ close }: { close: () => void }) {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d);
  const nowEt = new Date(snap.now).toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
  const [sym, setSym] = useState<Sym>('NQ'), [side, setSide] = useState<1 | -1>(1), [at, setAt] = useState(nowEt), [setup, setSetup] = useState(''), [why, setWhy] = useState('');
  const [entry, setEntry] = useState<number | null>(null), [stop, setStop] = useState<number | null>(null), [target, setTarget] = useState<number | null>(null);
  const [y, mo, dd] = snap.today.split('-').map(Number), [h, mi] = at.split(':').map(Number);
  const t = Number.isFinite(h) && Number.isFinite(mi) ? zonedTime(y, mo - 1, dd, h, mi, 0, 0, 'America/New_York') : NaN;
  const ok = Number.isFinite(t) && t <= snap.now + 60_000;
  const save = async () => {
    const id = `missed:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    close();
    await useApp.getState().testify([{ subject: id, field: 'record', value: { date: snap.today, symbol: sym, t, side, setup: setup.trim(), entry, stop, target, why: why.trim() } }],
      { text: 'Missed trade kept.', back: [{ subject: id, field: 'withdrawn', value: 'undone' }] });
  };
  return (
    <form className="intent" onSubmit={(e) => { e.preventDefault(); if (ok) void save(); }}>
      <div className="row-start">
        <div className="seg" role="radiogroup" aria-label="Contract">{SYMBOLS.map((x) => <button type="button" key={x} role="radio" aria-checked={sym === x} className="seg-b" onClick={() => setSym(x)}>{x}</button>)}</div>
        <div className="seg" role="radiogroup" aria-label="Side"><button type="button" role="radio" aria-checked={side === 1} className="seg-b" onClick={() => setSide(1)}>Long</button><button type="button" role="radio" aria-checked={side === -1} className="seg-b" onClick={() => setSide(-1)}>Short</button></div>
        <label className="fld">Time (ET)<input type="time" value={at} onChange={(e) => setAt(e.target.value)} autoFocus /></label>
      </div>
      <div className="row-start intent-n">
        <label className="fld">Entry<PriceInput label="Entry" value={entry} onChange={setEntry} /></label>
        <label className="fld">Stop<PriceInput label="Stop" value={stop} onChange={setStop} /></label>
        <label className="fld">Target<PriceInput label="Target" value={target} onChange={setTarget} /></label>
      </div>
      <label className="fld">Setup<input list="cap-setups" value={setup} onChange={(e) => setSetup(e.target.value)} /></label>
      <datalist id="cap-setups">{(d?.setups ?? []).map((x) => <option key={x} value={x} />)}</datalist>
      <label className="fld">Why I did not take it<textarea rows={2} value={why} onChange={(e) => setWhy(e.target.value)} /></label>
      {!ok ? <p className="warn-t" role="alert">The time is later than now.</p> : null}
      <div className="row-end"><span className="muted">Kept for {snap.today}; never counted as a trade.</span><button type="button" className="btn" onClick={close}>Cancel</button><button className="btn primary" disabled={!ok}>Keep it</button></div>
    </form>
  );
}
function IntentForm({ close }: { close: () => void }) {
  const d = useApp((s) => s.d);
  const [sym, setSym] = useState<Sym>('NQ'), [side, setSide] = useState<1 | -1>(1), [setup, setSetup] = useState(''), [reason, setReason] = useState('');
  const [stop, setStop] = useState<number | null>(null), [target, setTarget] = useState<number | null>(null), [conf, setConf] = useState(60);
  const wrongSide = stop !== null && target !== null && (side > 0 ? stop >= target : stop <= target);
  const save = async () => {
    const id = `intent:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    close();
    await useApp.getState().testify([{ subject: id, field: 'ticket', value: { symbol: sym, side, setup: setup.trim(), reason: reason.trim(), stop, target, confidence: conf } }],
      { text: 'Intent ticket saved. It joins its trade when the fills arrive.', back: [{ subject: id, field: 'withdrawn', value: 'undone' }] });
  };
  return (
    <form className="intent" onSubmit={(e) => { e.preventDefault(); if (!wrongSide) void save(); }}>
      <div className="row-start">
        <div className="seg" role="radiogroup" aria-label="Contract">{SYMBOLS.map((s) => <button type="button" key={s} role="radio" aria-checked={sym === s} className="seg-b" onClick={() => setSym(s)}>{s}</button>)}</div>
        <div className="seg" role="radiogroup" aria-label="Side"><button type="button" role="radio" aria-checked={side === 1} className="seg-b" onClick={() => setSide(1)}>Long</button><button type="button" role="radio" aria-checked={side === -1} className="seg-b" onClick={() => setSide(-1)}>Short</button></div>
      </div>
      <label className="fld">Setup<input autoFocus list="cap-setups" value={setup} onChange={(e) => setSetup(e.target.value)} /></label>
      <datalist id="cap-setups">{(d?.setups ?? []).map((s) => <option key={s} value={s} />)}</datalist>
      <label className="fld">Why this trade, now<textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <div className="row-start intent-n">
        <label className="fld">Stop<PriceInput label="Stop" value={stop} onChange={setStop} /></label>
        <label className="fld">Target<PriceInput label="Target" value={target} onChange={setTarget} /></label>
        <label className="fld"><span>Confidence <span className="num">{conf}%</span></span><input type="range" min={0} max={100} step={5} value={conf} onChange={(e) => setConf(Number(e.target.value))} /></label>
      </div>
      {wrongSide ? <p className="warn-t" role="alert">For a {side > 0 ? 'long' : 'short'} the stop is {side > 0 ? 'below' : 'above'} the target.</p> : null}
      <div className="row-end"><span className="muted">It joins an {sym} {side > 0 ? 'long' : 'short'} entered in the next 30 minutes.</span><button type="button" className="btn" onClick={close}>Cancel</button><button className="btn primary" disabled={wrongSide}>Save ticket</button></div>
    </form>
  );
}

/** Global keys. Ignored while typing. */
export function useKeys() {
  useEffect(() => {
    let g = 0;
    const f = (e: KeyboardEvent) => {
      const st = useApp.getState(), el = e.target as HTMLElement;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); st.open('palette'); return; }
      if (e.key === 'Escape') { st.open('palette', false); st.open('help', false); st.open('capture', false); return; }
      if (el.closest('input, textarea, select, [contenteditable="true"]') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '?') { e.preventDefault(); st.open('help'); }
      else if (e.key === 'n') { e.preventDefault(); useApp.setState({ capture: true, captureKind: 'note' }); }
      else if (e.key === 'i') { e.preventDefault(); useApp.setState({ capture: true, captureKind: 'intent' }); }
      else if (e.key === 'm') { e.preventDefault(); useApp.setState({ capture: true, captureKind: 'missed' }); }
      else if (e.key === 'p') st.set('privacy', !st.privacy);
      else if (e.key === 'g') g = Date.now();
      else if (Date.now() - g < 1200) {
        const to: Record<string, Section> = { t: 'today', r: 'trades', v: 'review', l: 'lab', e: 'letters' };
        if (to[e.key]) { go(to[e.key]); g = 0; }
      }
    };
    window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f);
  }, []);
}

// ── Sign in ─────────────────────────────────────────────────────────────
export function SignIn() {
  const [pw, setPw] = useState(''), [code, setCode] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true); setErr('');
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw, ...(code ? { code } : {}) }) }).then((x) => x.json()).catch(() => ({ ok: false, reason: 'The server did not answer.' }));
    setBusy(false);
    if (r.ok) { token.set(r.token); setPw(''); void useApp.getState().load(); } else setErr(r.reason ?? 'That did not work.');
  };
  return (
    <div className="signin">
      <form className="signin-f" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Mark /><h1>Trade Pro</h1><p className="muted">A private trading journal.</p>
        <label>Password<input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></label>
        <label>Code, if two-factor is on<input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} /></label>
        {err ? <p className="err" role="alert">{err}</p> : null}
        <button className="btn primary" disabled={busy || !pw}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <button type="button" className="link" onClick={() => useApp.getState().useDemo(true)}>Look around with synthetic data instead</button>
      </form>
    </div>
  );
}
