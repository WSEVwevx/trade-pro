/** The frame around every screen: navigation, Ctrl+K, the capture button, shortcuts, save state, undo and errors. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { go, href, SECTIONS, useRoute, type Section } from '../router';
import { useApp, type Density } from '../state';
import { token } from '../data/source';
import { dateShort, money, rText } from './num';
import { solidR } from '../../shared/journal/doc';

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
          <button className="btn primary" onClick={() => useApp.getState().open('capture', true)} aria-keyshortcuts="N">Capture</button>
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
      { label: 'Capture a note', hint: 'N', run: () => st.open('capture', true) },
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
  ['Ctrl K', 'Search and commands'], ['N', 'Capture a note'], ['?', 'This sheet'], ['P', 'Hide or show money'],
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
/** One capture button: a note about today, or about the last trade. Saved as testimony with the time it was written. */
export function Capture() {
  const open = useApp((s) => s.capture), snap = useApp((s) => s.snap), source = useApp((s) => s.source);
  const [text, setText] = useState(''), [about, setAbout] = useState<'day' | 'trade'>('day');
  const last = snap?.trades.at(-1) ?? null;
  useEffect(() => { if (open) setText(''); }, [open]);
  if (!open || !snap) return null;
  const close = () => useApp.getState().open('capture', false);
  const subject = about === 'trade' && last ? last.id : `day:${snap.today}`, field = about === 'trade' && last ? 'notes' : 'sessionNotes';
  const save = async () => {
    if (!text.trim()) return;
    const prev = (snap.notes[subject]?.[field]?.v as string | undefined) ?? null, value = prev ? `${prev}\n${text.trim()}` : text.trim();
    close();
    await useApp.getState().testify([{ subject, field, value }], { text: 'Note saved.', back: [{ subject, field, value: prev ?? '' }] });
  };
  return (
    <div className="scrim" onMouseDown={close}>
      <div className="dialog capture" role="dialog" aria-modal="true" aria-labelledby="cap-h" onMouseDown={(e) => e.stopPropagation()}>
        <h2 id="cap-h">Capture</h2>
        <div className="seg" role="radiogroup" aria-label="About">
          <button role="radio" aria-checked={about === 'day'} className="seg-b" onClick={() => setAbout('day')}>Today</button>
          <button role="radio" aria-checked={about === 'trade'} className="seg-b" disabled={!last} onClick={() => setAbout('trade')}>Last trade{last ? ` · ${last.symbol} ${dateShort(last.tradingDate)}` : ''}</button>
        </div>
        <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} rows={5} aria-label="Note" placeholder="What happened, in your words. It is kept with the time you wrote it."
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save(); if (e.key === 'Escape') close(); }} />
        <div className="row-end">
          {source.kind === 'demo' ? <span className="muted">Synthetic journal: kept in this tab only.</span> : <span className="muted">Ctrl Enter saves.</span>}
          <button className="btn" onClick={close}>Cancel</button><button className="btn primary" onClick={() => void save()} disabled={!text.trim()}>Save note</button>
        </div>
      </div>
    </div>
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
      else if (e.key === 'n') { e.preventDefault(); st.open('capture', true); }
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
