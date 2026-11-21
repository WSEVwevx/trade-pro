/** UI primitives and formatting helpers. */
import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { tzOffset } from '../../shared/sessions';
import { feed, useFeed } from '../data/feed';
import { useStore, type Prefs } from '../state/store';

const nf2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const px = (v: number | null | undefined) => (v == null || Number.isNaN(v) ? '—' : nf2.format(v));
export const int = (v: number | null | undefined) => (v == null || Number.isNaN(v) ? '—' : nf0.format(v));
export const money = (v: number | null | undefined, sign = false) => (v == null || Number.isNaN(v) ? '—' : `${v < 0 ? '−' : sign && v > 0 ? '+' : ''}$${nf2.format(Math.abs(v))}`);
export const pct = (v: number | null | undefined, d = 2) => (v == null || Number.isNaN(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}%`);
export const signed = (v: number | null | undefined) => (v == null || Number.isNaN(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${nf2.format(Math.abs(v))}`);
export const vol = (v: number) => (Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : Math.abs(v) >= 1e4 ? (v / 1e3).toFixed(1) + 'K' : nf0.format(v));
export const tone = (v: number | null | undefined) => (v == null || v === 0 ? '' : v > 0 ? 'up' : 'down');

export const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const tzOf = (p: Prefs['tz']) => (p === 'exchange' ? 'America/New_York' : p === 'utc' ? 'UTC' : LOCAL_TZ);
export const tzLabel = (p: Prefs['tz']) => (p === 'exchange' ? 'ET' : p === 'utc' ? 'UTC' : 'Local');
const p2 = (n: number) => String(n).padStart(2, '0');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function time(ts: number, tz: string, mode: 'time' | 'date' | 'full' | 'ms' = 'time'): string {
  if (!ts) return '—';
  const d = new Date(ts + tzOffset(ts, tz));
  const hms = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
  const date = `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return mode === 'time' ? hms : mode === 'date' ? date : mode === 'ms' ? `${hms}.${String(d.getUTCMilliseconds()).padStart(3, '0')}` : `${date} ${hms}`;
}
export const duration = (ms: number) => (ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m` : ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${Math.round(ms / 1000)}s`);
export const useTz = () => tzOf(useStore((s) => s.prefs.tz));

export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; label?: string }) {
  return <div className="seg" role="group" aria-label={label}>{options.map(([v, l]) => <button key={v} type="button" className={v === value ? 'on' : ''} aria-pressed={v === value} onClick={() => onChange(v)}>{l}</button>)}</div>;
}

/** Numeric input that only commits finite, in-range values. */
export function Num({ value, onChange, min = -Infinity, max = Infinity, step = 1, width, disabled, label }: { value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; width?: number; disabled?: boolean; label?: string }) {
  const [text, setText] = useState(String(value));
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setText(String(value)); }, [value]);
  const n = Number(text);
  const ok = text.trim() !== '' && Number.isFinite(n) && n >= min && n <= max;
  return (
    <input className={`input mono ${ok ? '' : 'bad'}`} style={{ width: width ?? '100%' }} type="number" value={text} step={step} min={Number.isFinite(min) ? min : undefined} max={Number.isFinite(max) ? max : undefined} disabled={disabled} aria-label={label} aria-invalid={!ok || undefined}
      onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; setText(String(value)); }}
      onChange={(e) => { setText(e.target.value); const v = Number(e.target.value); if (e.target.value.trim() !== '' && Number.isFinite(v) && v >= min && v <= max) onChange(v); }} />
  );
}

export function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return <label className="check"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />{children}</label>;
}
export function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="field"><span>{label}</span>{children}</label>; }

let modalSeq = 0;
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** Dialog: focus moves in on open (first field, else the dialog), Tab stays inside, Escape closes, focus returns on close. */
export function Modal({ title, onClose, children, footer, width = 520 }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [id] = useState(() => `modal-${++modalSeq}`);
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = box.current;
    if (el && !el.contains(document.activeElement)) (el.querySelector<HTMLElement>(FOCUSABLE.split(', ').map((s) => '.modal-b ' + s).join(', ')) ?? el).focus();
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close.current(); return; }
      if (e.key !== 'Tab' || !el) return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', k, true);
    return () => { window.removeEventListener('keydown', k, true); if (prev && document.contains(prev)) prev.focus(); };
  }, []);
  return (
    <div className="modal-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" style={{ width }} role="dialog" aria-modal="true" aria-labelledby={id} ref={box} tabIndex={-1}>
        <div className="modal-h"><span id={id}>{title}</span><span className="sp" /><button className="btn ghost sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="modal-b">{children}</div>
        {footer && <div className="modal-f">{footer}</div>}
      </div>
    </div>
  );
}

export function Splitter({ dir, onDrag }: { dir: 'v' | 'h'; onDrag: (delta: number) => void }) {
  const [drag, setDrag] = useState(false);
  return (
    <div className={`split-${dir} ${drag ? 'drag' : ''}`}
      onPointerDown={(e) => {
        e.preventDefault(); setDrag(true);
        let last = dir === 'v' ? e.clientX : e.clientY;
        const move = (ev: PointerEvent) => { const cur = dir === 'v' ? ev.clientX : ev.clientY; onDrag(cur - last); last = cur; };
        const up = () => { setDrag(false); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
      }} />
  );
}

// ── Confirmation dialog (promise-based) ──────────────────────────────────────
interface Ask { title: string; lines: [string, string][]; note?: string; confirm: string; tone?: 'buy' | 'sell' | 'danger'; resolve: (ok: boolean) => void }
const useAsk = create<{ ask: Ask | null }>(() => ({ ask: null }));
export function confirmDialog(a: Omit<Ask, 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => { useAsk.getState().ask?.resolve(false); useAsk.setState({ ask: { ...a, resolve } }); });
}
export function ConfirmHost() {
  const ask = useAsk((s) => s.ask);
  if (!ask) return null;
  const done = (ok: boolean) => { ask.resolve(ok); useAsk.setState({ ask: null }); };
  return (
    <Modal title={ask.title} onClose={() => done(false)} width={380}
      footer={<><button className="btn" onClick={() => done(false)}>Cancel</button><button autoFocus className={`btn ${ask.tone ?? ''}`} onClick={() => done(true)}>{ask.confirm}</button></>}>
      <div className="col" style={{ gap: 7 }}>
        {ask.lines.map(([k, v]) => <div className="kv" key={k}><span>{k}</span><span>{v}</span></div>)}
        {ask.note && <div className="banner warn" style={{ marginTop: 6 }}>{ask.note}</div>}
      </div>
    </Modal>
  );
}

export function Toasts() {
  const f = useFeed();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const live = f.notices.filter((n) => f.now() - n.t < (n.level === 'error' || n.level === 'alert' ? 12_000 : 6_000) && now).slice(-5);
  return <div className="toasts" role="status" aria-live="polite">{live.map((n) => <div key={n.id} className={`toast ${n.level}`} role={n.level === 'error' || n.level === 'alert' ? 'alert' : undefined} onClick={() => feed.dismiss(n.id)} title="Click to dismiss"><div className="label" style={{ marginBottom: 2 }}>{n.level}</div>{n.text}</div>)}</div>;
}

/** Make a non-button element (e.g. a table row) clickable by mouse and by keyboard (Enter / Space). */
export function activate(fn: () => void) {
  return { onClick: fn, tabIndex: 0, onKeyDown: (e: { key: string; preventDefault: () => void; target: EventTarget; currentTarget: EventTarget }) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); fn(); } } };
}

const paths: Record<string, string> = {
  trade: 'M3 17l5-6 4 3 6-9M3 21h18', tv: 'M4 5h16v11H4zM9 20h6M8 12l3-3 2 2 3-3', journal: 'M5 3h12a2 2 0 012 2v16H7a2 2 0 01-2-2V3zm4 5h6m-6 4h6', intel: 'M12 3a9 9 0 100 18 9 9 0 000-18zm0 0v18M3 12h18', alerts: 'M6 16V11a6 6 0 1112 0v5l2 2H4l2-2zm4 5h4',
  settings: 'M4 7h10m4 0h2M4 17h4m4 0h8M14 5v4M8 15v4', cursor: 'M5 3l14 8-6 2-2 6L5 3z', hline: 'M3 12h18', trend: 'M4 19L20 5', ray: 'M4 18L19 7m0 0h-4m4 0v4', fib: 'M3 5h18M3 10h18M3 14h18M3 19h18', rect: 'M4 6h16v12H4z',
  zone: 'M3 9h18v6H3z', channel: 'M3 16L17 4M7 20L21 8', text: 'M5 6h14M12 6v13', ruler: 'M4 16L16 4l4 4L8 20l-4-4zm5-3l2 2m1-5l2 2', frvp: 'M4 4v16M4 7h8M4 11h13M4 15h6', avwap: 'M3 17c4 0 5-8 9-8s4 5 9 5M5 5v4', alert: 'M12 4v9m0 4v.5',
  trash: 'M5 7h14M9 7V4h6v3m-8 0l1 13h8l1-13', camera: 'M4 8h4l2-3h4l2 3h4v11H4V8zm8 3a3 3 0 100 6 3 3 0 000-6z', reset: 'M4 12a8 8 0 108-8H7m0 0l3-3M7 4l3 3', bell: 'M6 16V11a6 6 0 1112 0v5l2 2H4l2-2z', gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM12 3v3m0 12v3M3 12h3m12 0h3',
};
export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[name] ?? ''} /></svg>;
}

/** A movable, resizable window whose geometry is persisted in the workspace. */
export function FloatWindow({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const r = useStore((s) => s.floating[id]);
  if (!r) return null;
  const put = (p: Partial<typeof r>) => {
    const st = useStore.getState(), cur = st.floating[id];
    if (!cur) return;
    const n = { ...cur, ...p };
    n.w = Math.max(240, Math.min(window.innerWidth - 20, n.w)); n.h = Math.max(160, Math.min(window.innerHeight - 40, n.h));
    n.x = Math.max(0, Math.min(window.innerWidth - 80, n.x)); n.y = Math.max(0, Math.min(window.innerHeight - 40, n.y));
    st.set({ floating: { ...st.floating, [id]: n } });
  };
  const drag = (e: React.PointerEvent, mode: 'move' | 'size') => {
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY, o = { ...r };
    const move = (ev: PointerEvent) => put(mode === 'move' ? { x: o.x + ev.clientX - sx, y: o.y + ev.clientY - sy } : { w: o.w + ev.clientX - sx, h: o.h + ev.clientY - sy });
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const dock = () => { const st = useStore.getState(); const f = { ...st.floating }; delete f[id]; st.set({ floating: f }); };
  return (
    <div className="float" style={{ left: r.x, top: r.y, width: r.w, height: r.h }}>
      <div className="float-h" onPointerDown={(e) => drag(e, 'move')}><span className="label">{title}</span><span className="sp" /><button className="btn ghost sm" onPointerDown={(e) => e.stopPropagation()} onClick={dock} title="Return to the trading column">Dock</button></div>
      <div className="float-b">{children}</div>
      <div className="float-grip" onPointerDown={(e) => drag(e, 'size')} />
    </div>
  );
}
