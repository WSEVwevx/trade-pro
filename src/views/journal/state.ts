/** Journal UI state: filters, saved views, columns. Per-browser conveniences only; all journal data lives on the gateway. */
import { useMemo } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { JournalTradeV2 } from '../../../shared/journal/schema';
import { facetsOf } from '../../../shared/journal/facets';
import { useFeed } from '../../data/feed';

export type JTab = 'dashboard' | 'trades' | 'insights' | 'daily' | 'setups' | 'coach';
export interface Filters {
  /** facet key → allowed values (empty = all). */
  facets: Record<string, string[]>;
  from: string; to: string; // YYYY-MM-DD trading dates, '' = open
  search: string;
  excludeSimulated: boolean;
}
export const NO_FILTERS: Filters = { facets: {}, from: '', to: '', search: '', excludeSimulated: false };
export const COLUMNS = ['date', 'time', 'contract', 'side', 'qty', 'entry', 'exit', 'net', 'r', 'mae', 'mfe', 'eff', 'hold', 'session', 'setup', 'grade', 'tags', 'account'] as const;
export type Column = (typeof COLUMNS)[number];
export const DEFAULT_COLUMNS: Column[] = ['date', 'time', 'contract', 'side', 'qty', 'entry', 'exit', 'net', 'r', 'mae', 'mfe', 'hold', 'session', 'setup', 'grade', 'tags'];

interface JState {
  tab: JTab; filters: Filters; views: Record<string, Filters>; columns: Column[]; selected: string | null; day: string | null; breakdown: string;
  set: (p: Partial<JState>) => void;
  setFacet: (key: string, values: string[]) => void;
}
export const useJ = create<JState>()(persist((set, get) => ({
  tab: 'dashboard', filters: NO_FILTERS, views: {}, columns: DEFAULT_COLUMNS, selected: null, day: null, breakdown: 'session',
  set: (p) => set(p),
  setFacet: (key, values) => { const f = { ...get().filters.facets }; if (values.length) f[key] = values; else delete f[key]; set({ filters: { ...get().filters, facets: f } }); },
}), { name: 'tradepro.journal.ui', version: 1, partialize: (s) => ({ tab: s.tab, filters: s.filters, views: s.views, columns: s.columns, breakdown: s.breakdown }) as unknown as JState }));

export interface JData {
  all: JournalTradeV2[];
  /** Facets for all trades (index-aligned with `all`). */
  facets: Record<string, string>[]; tags: string[][];
  /** Indices into `all` that pass the filters, newest first. */
  idx: number[];
  trades: JournalTradeV2[];
}

export function applyFilters(all: JournalTradeV2[], facets: Record<string, string>[], tags: string[][], f: Filters): number[] {
  const keys = Object.entries(f.facets).filter(([, v]) => v.length).map(([k, v]) => [k, new Set(v)] as const);
  const q = f.search.trim().toLowerCase();
  const out: number[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const t = all[i];
    if (f.excludeSimulated && t.simulated) continue;
    if (f.from && t.tradingDate < f.from) continue;
    if (f.to && t.tradingDate > f.to) continue;
    let ok = true;
    for (const [k, set] of keys) {
      if (k === 'tag') { if (!tags[i].some((x) => set.has(x))) { ok = false; break; } }
      else if (!set.has(facets[i][k])) { ok = false; break; }
    }
    if (!ok) continue;
    if (q && !(t.annotation.notes.toLowerCase().includes(q) || t.annotation.setup.toLowerCase().includes(q) || t.contract.toLowerCase().includes(q) || t.annotation.tags.some((x) => x.toLowerCase().includes(q)))) continue;
    out.push(i);
  }
  return out;
}

export function useJournalData(): JData & { loaded: boolean; error: string } {
  const f = useFeed();
  const filters = useJ((s) => s.filters);
  const all = useMemo(() => f.journal?.trades ?? [], [f.journal]);
  const fx = useMemo(() => facetsOf(all), [all]);
  const idx = useMemo(() => applyFilters(all, fx.values, fx.tags, filters), [all, fx, filters]);
  const trades = useMemo(() => idx.map((i) => all[i]), [idx, all]);
  return { all, facets: fx.values, tags: fx.tags, idx, trades, loaded: f.journal !== null, error: f.journalError };
}
