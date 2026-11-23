/**
 * Where the journal comes from: my server (live), or synthetic data generated in the browser (demo). The demo is
 * labelled SYNTHETIC everywhere and never written anywhere but memory. Both run the same pure import steps.
 */
import { BarStore, evidenceFrom, type BarsDoc } from '../../shared/journal/bars';
import { buildTrades, liveFills, fillKey, testify, type JournalDoc, type NewEntry, type Notes, type Testimony, type Trade } from '../../shared/journal/doc';
import { journalNotes } from '../../shared/journal/intent';
import { refusal } from '../../shared/journal/blind';
import { barsStep, importStep, undoStep, type BarsStep, type ImportSummary } from '../../shared/journal/apply';
import type { Mapping } from '../../shared/journal/importer';
import type { OpenPosition } from '../../shared/journal/model';
import { tradingDate } from '../../shared/journal/spec';
import { synthJournal } from '../../shared/synth/journal';
import type { Bar, Sym } from '../../shared/types';

export interface ImportRow { id: string; at: number; file: string; preset: string; fills: number; trades: number; undone: boolean }
export interface Snapshot {
  rev: string; trades: Trade[]; notes: Notes; open: OpenPosition[];
  problem: string | null; chain: { ok: boolean; count: number; heads: number };
  /** Dates with bars, per symbol. */
  bars: Partial<Record<Sym, string[]>>;
  imports: ImportRow[];
  /** The trading date "today" means: the real clock live, the last synthetic session in the demo. */
  today: string; now: number;
}
export interface TradeDetail { bars: Bar[]; source: { sym: Sym; proxy: boolean } | null; history: Testimony[] }
export interface ImportOpts { text: string; file: string; preset: string; tz: string; account?: string; simulated?: boolean; mapping?: Mapping; dateOrder?: 'auto' | 'mdy' | 'dmy' }
export type ImportResult = { ok: true; plan: ImportSummary; batchId?: string } | { ok: false; reason: string };
export type BarsResult = ({ ok: true } & Omit<BarsStep, 'next'>) | { ok: false; reason: string };
type Result = { ok: true } | { ok: false; reason: string };
export interface Source {
  kind: 'live' | 'demo';
  /** Shown beside every number when not empty. */
  label: '' | 'SYNTHETIC';
  load(): Promise<Snapshot>;
  trade(t: Trade): Promise<TradeDetail>;
  day(sym: Sym, date: string): Promise<Bar[]>;
  testify(list: NewEntry[]): Promise<Result>;
  importCsv(o: ImportOpts, commit: boolean): Promise<ImportResult>;
  undoImport(id: string): Promise<Result>;
  importBars(o: { text: string; file: string; tz: string; symbol?: Sym }, commit: boolean): Promise<BarsResult>;
}

const TOKEN = 'tp.token';
export const token = { get: () => { try { return localStorage.getItem(TOKEN); } catch { return null; } }, set: (t: string | null) => { try { if (t) localStorage.setItem(TOKEN, t); else localStorage.removeItem(TOKEN); } catch { /* private mode */ } } };

export class AuthError extends Error {}
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const t = token.get();
  const r = await fetch(path, { ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}) } });
  if (r.status === 401) throw new AuthError('Sign in first');
  const b = await r.json().catch(() => ({ ok: false, reason: `The server answered ${r.status}` }));
  if (!r.ok && b.ok === false) throw new Error(String(b.reason ?? `The server answered ${r.status}`));
  return b as T;
}
const post = async <T,>(path: string, body: unknown): Promise<T | { ok: false; reason: string }> => { try { return await api<T>(path, { method: 'POST', body: JSON.stringify(body) }); } catch (e) { return { ok: false, reason: (e as Error).message }; } };

export const live: Source = {
  kind: 'live', label: '',
  async load() { const v = await api<Omit<Snapshot, 'today' | 'now'> & { at: number }>('/api/journal'); return { ...v, today: tradingDate(v.at), now: v.at }; },
  async trade(t) { const r = await api<TradeDetail>(`/api/journal/trade?id=${encodeURIComponent(t.id)}`); return { bars: r.bars, source: r.source, history: r.history }; },
  async day(sym, date) { return (await api<{ bars: Bar[] }>(`/api/journal/day?symbol=${sym}&date=${date}`)).bars; },
  async testify(list) {
    const r = await post<{ ok: boolean; refused?: { reason: string }[]; reason?: string }>('/api/journal/entries', { entries: list });
    return r.ok ? { ok: true } : { ok: false, reason: 'refused' in r && r.refused?.length ? r.refused.map((x) => x.reason).join(' ') : r.reason ?? 'Not saved.' };
  },
  importCsv: (o, commit) => post<ImportResult>('/api/journal/import', { ...o, commit }),
  async undoImport(id) { const r = await post<{ ok: boolean; reason?: string }>('/api/journal/import/undo', { id }); return r.ok ? { ok: true } : { ok: false, reason: r.reason ?? 'Not undone.' }; },
  importBars: (o, commit) => post<BarsResult>('/api/journal/bars', { ...o, commit }),
};

/** Synthetic: the same pure code the server runs, on a generated journal. */
export function demo(seed = 7): Source {
  const s = synthJournal({ seed });
  let doc: JournalDoc = s.doc, bars: BarsDoc = s.bars, rev = 0, store = new BarStore(bars), ev = evidenceFrom(store);
  const end = Date.parse(s.end + 'T21:30:00Z');
  let clock = end;
  const now = () => (clock = Math.max(clock + 1000, (doc.testimony.at(-1)?.at ?? 0) + 1000));
  const history = (id: string) => { const intent = journalNotes(doc)[id]?.intent?.v; return doc.testimony.filter((e) => e.subject === id || e.subject === `grade:${id}` || e.subject === intent); };
  return {
    kind: 'demo', label: 'SYNTHETIC',
    async load() {
      const notes = journalNotes(doc), { trades, open } = buildTrades(doc, ev, notes);
      const live = new Set(liveFills(doc).map(fillKey));
      return {
        rev: String(rev), trades, notes, open, problem: null, chain: { ok: true, count: doc.testimony.length, heads: 1 },
        bars: Object.fromEntries(Object.entries(bars.days).map(([k, v]) => [k, Object.keys(v ?? {}).sort()])),
        imports: doc.imports.map((b) => ({ id: b.id, at: b.at, file: b.file, preset: b.preset, fills: b.fills.length, trades: b.trades, undone: !b.fills.some((k) => live.has(k)) })),
        today: s.end, now: end,
      };
    },
    async trade(t) { const src = store.source(t.symbol, t.tradingDate); return { bars: src ? store.day(src.sym, t.tradingDate) : [], source: src, history: history(t.id) }; },
    async day(sym, date) { const src = store.source(sym, date); return src ? store.day(src.sym, date) : []; },
    async testify(list) {
      const at = now(), notes = journalNotes(doc), why = list.map((e) => refusal(notes, e, at)).filter(Boolean);
      if (why.length) return { ok: false, reason: why.join(' ') };
      doc = testify(doc, list, at); rev++; return { ok: true };
    },
    async importCsv(o, commit) {
      try {
        const at = now();
        const step = importStep(doc, o.text, { preset: o.preset, tz: o.tz, account: o.account, simulated: o.simulated, mapping: o.mapping, dateOrder: o.dateOrder, file: o.file }, at);
        // Everything entering the synthetic journal stays synthetic.
        if (commit && step.next) { doc = { ...step.next, fills: step.next.fills.map((f) => (f.rec === at ? { ...f, source: 'synthetic' as const } : f)) }; rev++; }
        return { ok: true, plan: step.plan, batchId: commit ? step.batchId : undefined };
      } catch (e) { return { ok: false, reason: (e as Error).message }; }
    },
    async undoImport(id) { const r = undoStep(doc, id, now()); if (!r.ok) return r; doc = r.next; rev++; return { ok: true }; },
    async importBars(o, commit) {
      const { next, ...r } = barsStep(doc, bars, o.text, o, now());
      if (commit && next) { bars = next; store = new BarStore(bars); ev = evidenceFrom(store); rev++; }
      return { ok: true, ...r };
    },
  };
}
