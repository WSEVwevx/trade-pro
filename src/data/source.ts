/**
 * Where the journal comes from: my server (live), or synthetic data generated in the browser (demo). The demo is
 * labelled SYNTHETIC everywhere and never written anywhere but memory.
 */
import { BarStore, evidenceFrom } from '../../shared/journal/bars';
import { buildTrades, notesOf, testify, type JournalDoc, type NewEntry, type Notes, type Testimony, type Trade } from '../../shared/journal/doc';
import type { OpenPosition } from '../../shared/journal/model';
import { synthJournal } from '../../shared/synth/journal';
import { tradingDate } from '../../shared/journal/spec';
import type { Bar, Sym } from '../../shared/types';

export interface Snapshot {
  rev: string; trades: Trade[]; notes: Notes; open: OpenPosition[];
  problem: string | null; chain: { ok: boolean; count: number; heads: number };
  /** Dates with bars, per symbol. */
  bars: Partial<Record<Sym, string[]>>;
  /** The trading date "today" means: the real clock live, the last synthetic session in the demo. */
  today: string; now: number;
}
export interface TradeDetail { bars: Bar[]; source: { sym: Sym; proxy: boolean } | null; history: Testimony[] }
export interface Source {
  kind: 'live' | 'demo';
  /** Shown beside every number when not empty. */
  label: '' | 'SYNTHETIC';
  load(): Promise<Snapshot>;
  trade(t: Trade): Promise<TradeDetail>;
  day(sym: Sym, date: string): Promise<Bar[]>;
  testify(list: NewEntry[]): Promise<{ ok: true } | { ok: false; reason: string }>;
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

export const live: Source = {
  kind: 'live', label: '',
  async load() {
    const v = await api<Omit<Snapshot, 'today' | 'now'> & { at: number }>('/api/journal');
    return { ...v, today: tradingDate(v.at), now: v.at };
  },
  async trade(t) { const r = await api<TradeDetail>(`/api/journal/trade?id=${encodeURIComponent(t.id)}`); return { bars: r.bars, source: r.source, history: r.history }; },
  async day(sym, date) { return (await api<{ bars: Bar[] }>(`/api/journal/day?symbol=${sym}&date=${date}`)).bars; },
  async testify(list) {
    try { await api('/api/journal/entries', { method: 'POST', body: JSON.stringify({ entries: list }) }); return { ok: true }; } catch (e) { return { ok: false, reason: (e as Error).message }; }
  },
};

/** Synthetic: the same pure code the server runs, on a generated journal. */
export function demo(seed = 7): Source {
  const s = synthJournal({ seed });
  let doc: JournalDoc = s.doc, rev = 0;
  const store = new BarStore(s.bars), ev = evidenceFrom(store);
  const end = Date.parse(s.end + 'T21:30:00Z');
  const history = (id: string) => doc.testimony.filter((e) => e.subject === id || e.subject === `grade:${id}`);
  return {
    kind: 'demo', label: 'SYNTHETIC',
    async load() {
      const notes = notesOf(doc.testimony), { trades, open } = buildTrades(doc, ev, notes);
      const bars = Object.fromEntries(Object.entries(s.bars.days).map(([k, v]) => [k, Object.keys(v ?? {}).sort()]));
      return { rev: String(rev), trades, notes, open, problem: null, chain: { ok: true, count: doc.testimony.length, heads: 1 }, bars, today: s.end, now: end };
    },
    async trade(t) { const src = store.source(t.symbol, t.tradingDate); return { bars: src ? store.day(src.sym, t.tradingDate) : [], source: src, history: history(t.id) }; },
    async day(sym, date) { const src = store.source(sym, date); return src ? store.day(src.sym, date) : []; },
    async testify(list) { doc = testify(doc, list, Math.max(end, doc.testimony.at(-1)?.at ?? 0) + 1000); rev++; return { ok: true }; },
  };
}
