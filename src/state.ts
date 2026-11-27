/** App state: the snapshot, what is derived from it once, and the reader's preferences (remembered on this device). */
import { create } from 'zustand';
import { claimsOf, completenessOf, daysBetween, gateClaims, type Claim, type Completeness, type DayCell, type Verdict } from '../shared/journal/review';
import { inboxOf, statementsOf, type InboxItem } from '../shared/journal/capture';
import { settingsOf, type JournalSettings, type NewEntry } from '../shared/journal/doc';
import { AuthError, demo, live, type Snapshot, type Source } from './data/source';

export type Theme = 'light' | 'dark';
export type Density = 'focus' | 'standard' | 'dense';
export interface Derived { claims: Claim[]; verdict: Verdict; suggest: boolean; days: DayCell[]; complete: Completeness; settings: JournalSettings; setups: string[]; inbox: InboxItem[] }

const read = <T,>(k: string, fallback: T): T => { try { const v = localStorage.getItem(k); return v === null ? fallback : (JSON.parse(v) as T); } catch { return fallback; } };
const keep = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };
const systemTheme = (): Theme => (typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

export type Save = { state: 'idle' } | { state: 'saving' } | { state: 'saved'; at: number } | { state: 'failed'; reason: string; retry: () => void };
export interface Undo { id: number; text: string; undo: () => void }

interface S {
  source: Source; snap: Snapshot | null; d: Derived | null; error: string | null; signIn: boolean;
  theme: Theme; cb: boolean; privacy: boolean; density: Record<string, Density>;
  palette: boolean; help: boolean; capture: boolean; captureKind: 'note' | 'intent' | 'missed'; save: Save; undo: Undo | null;
  load(): Promise<void>;
  useDemo(on: boolean): void;
  set<K extends 'theme' | 'cb' | 'privacy'>(k: K, v: S[K]): void;
  setDensity(view: string, d: Density): void;
  /** Show an undo for eight seconds. */
  offerUndo(text: string, run: () => void): void;
  open(which: 'palette' | 'help' | 'capture', on?: boolean): void;
  /** Write words to the journal; shows saving → saved, offers undo by writing the previous value as a new version. */
  testify(list: NewEntry[], undo?: { text: string; back: NewEntry[] }): Promise<boolean>;
}

function derive(s: Snapshot): Derived {
  const settings = settingsOf(s.notes), { claims, verdict } = claimsOf(s.trades, s.notes, statementsOf(s.notes).map((x) => ({ date: x.date, net: x.net, contracts: x.contracts })));
  const first = s.trades.length ? s.trades.reduce((a, t) => (t.tradingDate < a ? t.tradingDate : a), s.today) : s.today;
  const from = `${Number(s.today.slice(0, 4)) - 1}${s.today.slice(4)}` > first ? `${Number(s.today.slice(0, 4)) - 1}${s.today.slice(4)}` : first;
  const days = daysBetween(s.trades, s.notes, from, s.today, s.today);
  const count = new Map<string, number>();
  for (const t of s.trades) { const k = String(s.notes[t.id]?.setup?.v ?? ''); if (k) count.set(k, (count.get(k) ?? 0) + 1); }
  const barDates = new Set(Object.values(s.bars).flat());
  const complete = completenessOf(s.trades, s.notes, days), g = gateClaims(claims, verdict, complete);
  return { claims: g.claims, verdict: g.verdict, suggest: g.suggest, days, complete, settings, setups: [...count.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]), inbox: inboxOf({ trades: s.trades, notes: s.notes, open: s.open, days, today: s.today, now: s.now, barDates }) };
}

const params = () => new URLSearchParams(typeof location === 'undefined' ? '' : location.hash.split('?')[1] ?? '');
/** The public website (`npm run build:site`) has no server: it only ever shows synthetic data. */
const SITE = (import.meta as unknown as { env: Record<string, string | undefined> }).env.VITE_SITE === '1';
const startDemo = () => SITE || params().has('demo') || read('tp.demo', false);
let undoSeq = 0;

export const useApp = create<S>((set, get) => ({
  source: startDemo() ? demo(7, params().get('demo') === 'big' ? 5500 : undefined) : live, snap: null, d: null, error: null, signIn: false,
  theme: (params().get('theme') as Theme) || read<Theme | null>('tp.theme', null) || systemTheme(),
  cb: read('tp.cb', false), privacy: read('tp.privacy', false), density: read('tp.density', {}),
  palette: false, help: false, capture: false, captureKind: 'note', save: { state: 'idle' }, undo: null,
  async load() {
    try {
      const snap = await get().source.load();
      set({ snap, d: derive(snap), error: null, signIn: false });
    } catch (e) {
      if (e instanceof AuthError) set({ signIn: true, error: null });
      else set({ error: (e as Error).message || 'The journal could not be read.' });
    }
  },
  useDemo(on) { if (SITE) on = true; keep('tp.demo', on); set({ source: on ? demo() : live, snap: null, d: null }); void get().load(); },
  set(k, v) { keep(`tp.${k}`, v); set({ [k]: v } as Partial<S>); },
  setDensity(view, d) { const density = { ...get().density, [view]: d }; keep('tp.density', density); set({ density }); },
  offerUndo(text, run) { const id = ++undoSeq; set({ undo: { id, text, undo: () => { set({ undo: null }); run(); } } }); setTimeout(() => { if (get().undo?.id === id) set({ undo: null }); }, 8000); },
  open(which, on) { set({ [which]: on ?? !get()[which] } as Partial<S>); },
  async testify(list, undo) {
    set({ save: { state: 'saving' } });
    const r = await get().source.testify(list);
    if (!r.ok) { set({ save: { state: 'failed', reason: r.reason, retry: () => void get().testify(list, undo) } }); return false; }
    set({ save: { state: 'saved', at: Date.now() } });
    if (undo) get().offerUndo(undo.text, () => void get().testify(undo.back));
    await get().load();
    return true;
  },
}));

/** Apply preferences to the document root (tokens read them). */
export function applyRoot(s: Pick<S, 'theme' | 'cb' | 'privacy'>) {
  const r = document.documentElement;
  r.dataset.theme = s.theme; r.dataset.cb = s.cb ? '1' : '0'; r.dataset.private = s.privacy ? '1' : '0';
}
