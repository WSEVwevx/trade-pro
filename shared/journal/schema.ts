/**
 * Versioned journal document: raw fills are the source of truth; trades are derived from them.
 * Annotations (setup, notes, tags…) are keyed by the stable trade id and survive regrouping.
 * Every annotation edit is logged.
 */
import { INSTRUMENTS, type Bar, type JournalTrade, type Side, type Sym } from '../types';
import { round2 } from '../risk';
import { rollInfo } from './spec';
import type { MarketContext } from './context';
import { DEFAULT_FEES, excursion, groupFills, outcomeOf, riskOf, type Excursion, type FeeSchedule, type JFill, type Outcome, type PriceEvent, type RiskInfo, type TradeCore } from './model';

export const SCHEMA_VERSION = 2;

export interface Annotation {
  setup: string; strategy: string; notes: string; tags: string[]; screenshots: string[];
  /** 1–5 execution grade. */
  grade: number | null;
}
export const EMPTY_ANNOTATION: Annotation = { setup: '', strategy: '', notes: '', tags: [], screenshots: [], grade: null };

/** tradeId is a trade id, `day:YYYY-MM-DD` or `setup:<name>`. */
export interface EditLog { t: number; tradeId: string; field: string; old: unknown; new: unknown }

export interface DayPlan { bias: 'long' | 'short' | 'neutral' | ''; levels: string; scenarios: string; maxLoss: number | null }
export interface DayNote {
  plan: DayPlan;
  /** First time the plan was saved, and the first edit made after the RTH open (null = never). */
  planCreatedAt: number | null; planEditedAfterOpen: number | null;
  sessionNotes: string; review: string;
  /** Rule text → followed? (undefined = not answered). */
  rules: Record<string, boolean>;
  sleep: number | null; stress: number | null; focus: number | null;
}
export const EMPTY_DAY: DayNote = { plan: { bias: '', levels: '', scenarios: '', maxLoss: null }, planCreatedAt: null, planEditedAfterOpen: null, sessionNotes: '', review: '', rules: {}, sleep: null, stress: null, focus: null };

export interface SetupDef { name: string; definition: string; criteria: string[]; createdAt: number }

export interface JournalSettings {
  fees: FeeSchedule;
  /** Breakeven band in ticks per contract. */
  beTicks: number;
  /** Default risk in points per setup, used only for clearly labelled "assumed R". */
  assumedRiskPoints: Record<string, number>;
  /** Starting balance per account, for drawdown %. */
  startBalance: Record<string, number>;
  /** Personal rules shown in the daily checklist. */
  rules: string[];
}
export const DEFAULT_JOURNAL_SETTINGS: JournalSettings = {
  fees: DEFAULT_FEES, beTicks: 1, assumedRiskPoints: {}, startBalance: {},
  rules: ['Wrote my plan before the open', 'Only took setups from my plan', 'Respected my stop on every trade', 'Stopped after my max daily loss', 'No trades in the first 5 minutes'],
};

export interface JournalDoc {
  schemaVersion: typeof SCHEMA_VERSION;
  fills: JFill[];
  stops: PriceEvent[];
  targets: PriceEvent[];
  annotations: Record<string, Annotation>;
  edits: EditLog[];
  settings: JournalSettings;
  /** Ids of legacy (v1) trades already migrated, so migration is idempotent. */
  migrated: string[];
  /**
   * Facts frozen once per trade from market data (stored bars are pruned after ~2 weeks).
   * 'at-close' = computed when the trade closed; 'backfill' = computed later from stored bars (still as-of entry).
   */
  derived: Record<string, Derived>;
  days: Record<string, DayNote>;
  setups: Record<string, SetupDef>;
  /** CSV imports, newest last, so an import can be undone. Fill keys are `account|fillId`. */
  imports: ImportBatch[];
}
export interface ImportBatch { id: string; at: number; file: string; preset: string; fills: string[]; trades: number }
export interface Derived { excursion: Excursion | null; context: MarketContext | null; frozen: 'at-close' | 'backfill'; at: number }

export const emptyJournal = (): JournalDoc => ({ schemaVersion: SCHEMA_VERSION, fills: [], stops: [], targets: [], annotations: {}, edits: [], settings: structuredClone(DEFAULT_JOURNAL_SETTINGS), migrated: [], derived: {}, days: {}, setups: {}, imports: [] });

/**
 * Migrate legacy v1 trades (one record per round trip, no fills) into the v2 document.
 * Each becomes an entry fill and an exit fill at its recorded average prices; its recorded commission is
 * split across them; its stop/target become events at entry; its notes/tags become the annotation.
 * Idempotent: already-migrated ids are skipped. Nothing in the input is modified.
 */
export function migrateV1(doc: JournalDoc, legacy: JournalTrade[]): JournalDoc {
  const out: JournalDoc = { ...doc, fills: [...doc.fills], stops: [...doc.stops], targets: [...doc.targets], annotations: { ...doc.annotations }, migrated: [...doc.migrated] };
  const done = new Set(out.migrated);
  for (const t of legacy) {
    if (done.has(t.id)) continue;
    const contract = rollInfo(t.symbol, t.entryTime).contract;
    const half = round2(t.commission / 2);
    const base = { account: t.account || 'MANUAL', symbol: t.symbol, contract, qty: t.qty, source: 'migrated' as const, simulated: t.simulated };
    const inId = `${t.id}:in`;
    out.fills.push({ ...base, id: inId, side: t.side, price: t.entry, t: t.entryTime, commission: half });
    out.fills.push({ ...base, id: `${t.id}:out`, side: (-t.side) as Side, price: t.exit, t: t.exitTime, commission: round2(t.commission - half) });
    if (t.stop != null) out.stops.push({ account: base.account, contract, t: t.entryTime, price: t.stop });
    if (t.target != null) out.targets.push({ account: base.account, contract, t: t.entryTime, price: t.target });
    out.annotations['T:' + inId] = { setup: t.setup, strategy: t.strategy, notes: t.notes, tags: [...t.tags], screenshots: [...t.screenshots], grade: null };
    out.migrated.push(t.id);
  }
  return out;
}

/** Load any persisted shape into a current document. Unknown/missing fields get defaults. */
export function loadJournal(raw: unknown): JournalDoc {
  const d = emptyJournal();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Partial<JournalDoc>;
  if (r.schemaVersion !== SCHEMA_VERSION) return d; // only v2 exists; v1 lived inside state.json and goes through migrateV1
  return {
    ...d, ...r,
    fills: Array.isArray(r.fills) ? r.fills : [], stops: Array.isArray(r.stops) ? r.stops : [], targets: Array.isArray(r.targets) ? r.targets : [],
    annotations: r.annotations && typeof r.annotations === 'object' ? r.annotations : {}, edits: Array.isArray(r.edits) ? r.edits : [],
    settings: { ...d.settings, ...r.settings, fees: { ...d.settings.fees, ...r.settings?.fees, default: { ...d.settings.fees.default, ...r.settings?.fees?.default } } },
    migrated: Array.isArray(r.migrated) ? r.migrated : [],
    derived: r.derived && typeof r.derived === 'object' ? r.derived : {},
    days: r.days && typeof r.days === 'object' ? r.days : {},
    setups: r.setups && typeof r.setups === 'object' ? r.setups : {},
    imports: Array.isArray(r.imports) ? r.imports : [],
  };
}

/** Apply an annotation patch, logging each changed field. Returns a new document. */
export function annotate(doc: JournalDoc, tradeId: string, patch: Partial<Annotation>, now: number): JournalDoc {
  const prev = doc.annotations[tradeId] ?? EMPTY_ANNOTATION;
  const next = { ...prev };
  const edits: EditLog[] = [];
  for (const k of Object.keys(patch) as (keyof Annotation)[]) {
    const v = patch[k];
    if (v === undefined || JSON.stringify(v) === JSON.stringify(prev[k])) continue;
    edits.push({ t: now, tradeId, field: k, old: prev[k], new: v });
    (next as Record<string, unknown>)[k] = v;
  }
  if (!edits.length) return doc;
  return { ...doc, annotations: { ...doc.annotations, [tradeId]: next }, edits: [...doc.edits, ...edits] };
}

export interface JournalTradeV2 extends TradeCore {
  outcome: Outcome;
  risk: RiskInfo;
  target: number | null;
  excursion: Excursion | null;
  context: MarketContext | null;
  frozen: Derived['frozen'] | null;
  annotation: Annotation;
}

export interface BarSource { bars1s(sym: Sym, from: number, to: number): Bar[]; bars1m(sym: Sym, from: number, to: number): Bar[] }

/** Derive full trade records from the document. Excursions need a bar source (server side); without one they are null. */
export function buildTrades(doc: JournalDoc, bars?: BarSource): JournalTradeV2[] {
  const { trades } = groupFills(doc.fills, doc.settings.fees);
  const stops = indexEvents(doc.stops), targets = indexEvents(doc.targets);
  return trades.map((t) => {
    const ann = doc.annotations[t.id] ?? EMPTY_ANNOTATION;
    const key = t.account + '|' + t.contract;
    const risk = riskOf(t, window(stops.get(key), t.entryTime, t.exitTime), { assumedRiskPoints: ann.setup ? doc.settings.assumedRiskPoints[ann.setup] ?? null : null });
    const tgt = window(targets.get(key), t.entryTime, t.entryTime + 10_000)[0];
    const target = tgt ? tgt.price : null;
    const d = doc.derived[t.id];
    const exc = d?.excursion ?? (bars ? excursion(t, bars.bars1s(t.symbol, t.entryTime, t.exitTime), bars.bars1m(t.symbol, t.entryTime - 60_000, t.exitTime + 60_000), { stop: risk.stop, target }) : null);
    return { ...t, outcome: outcomeOf(t, doc.settings.beTicks), risk, target, excursion: exc, context: d?.context ?? null, frozen: d?.frozen ?? null, annotation: ann };
  });
}

/** Events grouped by account|contract, each list sorted by time. */
function indexEvents(evs: PriceEvent[]): Map<string, PriceEvent[]> {
  const m = new Map<string, PriceEvent[]>();
  for (const e of evs) { const k = e.account + '|' + e.contract; const l = m.get(k); if (l) l.push(e); else m.set(k, [e]); }
  for (const l of m.values()) l.sort((a, b) => a.t - b.t);
  return m;
}
/** Events with from ≤ t ≤ to (binary search on a sorted list). */
function window(list: PriceEvent[] | undefined, from: number, to: number): PriceEvent[] {
  if (!list) return [];
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t < from) lo = mid + 1; else hi = mid; }
  const out: PriceEvent[] = [];
  for (let i = lo; i < list.length && list[i].t <= to; i++) out.push(list[i]);
  return out;
}

/** Quick integrity check used after migration: legacy P&L vs recomputed (differs only by price rounding). */
export function legacyDiff(t: JournalTrade): number {
  return round2((t.exit - t.entry) * t.side * t.qty * INSTRUMENTS[t.symbol].pointValue - t.pnl);
}

/**
 * Update a day's note. The pre-market plan locks at that date's RTH open (or session close on days
 * without RTH): later plan edits are still saved, but stamped `planEditedAfterOpen` and logged.
 */
export function updateDay(doc: JournalDoc, date: string, patch: Partial<Omit<DayNote, 'planCreatedAt' | 'planEditedAfterOpen'>>, now: number, lockAt: number): JournalDoc {
  const prev = doc.days[date] ?? EMPTY_DAY;
  const next: DayNote = { ...prev, ...patch, plan: patch.plan ? { ...prev.plan, ...patch.plan } : prev.plan, rules: patch.rules ? { ...prev.rules, ...patch.rules } : prev.rules };
  const edits: EditLog[] = [];
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) {
    const a = JSON.stringify(prev[k]), b = JSON.stringify(next[k]);
    if (a !== b) edits.push({ t: now, tradeId: `day:${date}`, field: k, old: prev[k], new: next[k] });
  }
  if (!edits.length) return doc;
  if (edits.some((e) => e.field === 'plan')) {
    if (next.planCreatedAt == null) next.planCreatedAt = now;
    if (now >= lockAt && next.planEditedAfterOpen == null) next.planEditedAfterOpen = now;
  }
  return { ...doc, days: { ...doc.days, [date]: next }, edits: [...doc.edits, ...edits] };
}

/** Create, update (def) or delete (null) a setup definition. */
export function upsertSetup(doc: JournalDoc, name: string, def: Omit<SetupDef, 'name' | 'createdAt'> | null, now: number): JournalDoc {
  const prev = doc.setups[name] ?? null;
  const setups = { ...doc.setups };
  if (def) setups[name] = { name, definition: def.definition, criteria: def.criteria, createdAt: prev?.createdAt ?? now };
  else delete setups[name];
  return { ...doc, setups, edits: [...doc.edits, { t: now, tradeId: `setup:${name}`, field: 'definition', old: prev, new: setups[name] ?? null }] };
}
