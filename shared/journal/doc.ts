/**
 * The journal document, schema 3. Fills and testimony are primary and append-only; everything else is derived from
 * them (and from imported evidence) and can be rebuilt identically. See docs/DATA-CONTRACT.md.
 */
import { sha256 } from '../evidence/sha256';
import { DEFAULT_FEES, groupFills, outcomeOf, riskOf, type Excursion, type FeeSchedule, type JFill, type OpenPosition, type Outcome, type PriceEvent, type RiskInfo, type TradeCore } from './model';
import { SESSION_LABEL } from './spec';

export const SCHEMA_VERSION = 3;

export type Basis = 'clock' | 'offline' | 'migrated';
/**
 * One thing I said. `at` is when the server received it; `wrote` is the device's own clock when it was written
 * offline (shown, but never trusted for locks). Entries are linked: h = sha256(prev + canonical(rest)).
 */
export interface Testimony { id: string; at: number; subject: string; field: string; value: unknown; basis: Basis; wrote?: number; prev: string; h: string }
/** A fill withdrawn from (or put back into) the calculations. The fill itself stays. Last row per key decides. */
export interface VoidRow { key: string; at: number; reason: string; back?: true }
export interface ImportBatch { id: string; at: number; file: string; preset: string; fills: string[]; trades: number }
/** Bracket prices and open orders seen by the old terminal's broker link. */
export interface JournalDoc {
  schemaVersion: typeof SCHEMA_VERSION;
  fills: JFill[]; stops: PriceEvent[]; targets: PriceEvent[]; voids: VoidRow[];
  testimony: Testimony[];
  imports: ImportBatch[];
  /** Ids of schema 1 trades already migrated. */
  migrated: string[];
  /** Schema 2 parts kept verbatim: values frozen from bars that no longer exist, and the old edit log. */
  legacy: { from: number; at: number; derived: Record<string, unknown>; edits: unknown[] } | null;
}
export const emptyJournal = (): JournalDoc => ({ schemaVersion: SCHEMA_VERSION, fills: [], stops: [], targets: [], voids: [], testimony: [], imports: [], migrated: [], legacy: null });

/** New York times, HH:MM; empty means off. */
export interface ReminderSettings { plan: string; review: string; week: string }
const NO_REMINDERS: ReminderSettings = { plan: '', review: '', week: '' };
export interface JournalSettings {
  fees: FeeSchedule;
  /** Breakeven band in ticks per contract. */
  beTicks: number;
  /** Setup → points; only for R labelled "assumed", never used in claims. */
  assumedRiskPoints: Record<string, number>;
  startBalance: Record<string, number>;
  rules: string[];
  /** Limits checked afterwards. 0 = not set. */
  limits: { maxTrades: number; maxLossDay: number; maxContracts: number; maxRisk: number; cooldownMin: number; lossesInRow: number };
  setupsOrder: string[]; mistakes: string[]; emotions: string[];
  /** Saved column mappings: header fingerprint → mapping. */
  mappings: Record<string, { name: string; preset: string; mapping: Record<string, string>; tz: string; dateOrder: string }>;
  reminders: ReminderSettings;
  prop: { name: string; drawdown: number; trailing: boolean; dailyLoss: number; target: number } | null;
}
export const DEFAULT_SETTINGS: JournalSettings = {
  fees: DEFAULT_FEES, beTicks: 1, assumedRiskPoints: {}, startBalance: {},
  rules: ['Wrote my plan before the open', 'Only took setups from my plan', 'Respected my stop on every trade', 'Stopped after my max daily loss', 'No trades in the first 5 minutes'],
  limits: { maxTrades: 0, maxLossDay: 0, maxContracts: 0, maxRisk: 0, cooldownMin: 0, lossesInRow: 0 },
  setupsOrder: [], mistakes: ['Chased entry', 'Moved stop', 'No plan', 'Too big', 'Exited early', 'Revenge'], emotions: ['Calm', 'Confident', 'Anxious', 'Impatient', 'Angry', 'Tired'],
  mappings: {}, reminders: NO_REMINDERS, prop: null,
};

// ── Canonical form and the chain ───────────────────────────────────────────
/** Deterministic JSON (sorted keys), so a checksum never depends on key order. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}
let hash: (s: string) => string = sha256;
/** The server swaps in node:crypto (same function, faster). */
export const useHash = (f: (s: string) => string) => { hash = f; };
export const GENESIS = '0'.repeat(64);
export const sealOf = (e: Omit<Testimony, 'h'>): string => { const { prev, ...rest } = e; return hash(prev + canonical({ ...rest, h: undefined })); };

export interface NewEntry { subject: string; field: string; value: unknown; basis?: Basis; wrote?: number }
/** Append entries. The time never goes backwards inside the journal, whatever the clock does. */
export function testify(doc: JournalDoc, list: NewEntry[], now: number): JournalDoc {
  if (!list.length) return doc;
  const last = doc.testimony[doc.testimony.length - 1];
  const at = Math.max(now, last?.at ?? 0);
  let prev = last?.h ?? GENESIS, n = doc.testimony.length;
  const add = list.map((x) => {
    const e: Omit<Testimony, 'h'> = { id: `${at.toString(36)}.${(n++).toString(36)}`, at, subject: x.subject, field: x.field, value: x.value, basis: x.basis ?? 'clock', ...(x.wrote !== undefined ? { wrote: x.wrote } : {}), prev };
    const h = sealOf(e); prev = h;
    return { ...e, h };
  });
  return { ...doc, testimony: [...doc.testimony, ...add] };
}
/**
 * Check the chain. A merge of two journals leaves two chains, so every `prev` must be the genesis or a seal in the
 * journal, and every seal must match its entry.
 */
export function verifyChain(list: Testimony[]): { ok: boolean; count: number; broken: string[]; heads: number } {
  const seals = new Set([GENESIS, ...list.map((e) => e.h)]), used = new Set(list.map((e) => e.prev));
  const broken = list.filter((e) => sealOf(e) !== e.h || !seals.has(e.prev)).map((e) => e.id);
  return { ok: broken.length === 0, count: list.length, broken, heads: list.filter((e) => !used.has(e.h)).length };
}

// ── Current state of testimony ─────────────────────────────────────────────
export interface Cell { v: unknown; at: number; basis: Basis; wrote?: number; /** When the first version was written, and how many versions there are. */ first: number; n: number }
export type Notes = Record<string, Record<string, Cell>>;
export function notesOf(list: Testimony[]): Notes {
  const out: Notes = Object.create(null) as Notes;
  for (const e of list) {
    const s = (out[e.subject] ??= {}), p = s[e.field];
    s[e.field] = { v: e.value, at: e.at, basis: e.basis, ...(e.wrote !== undefined ? { wrote: e.wrote } : {}), first: p?.first ?? e.at, n: (p?.n ?? 0) + 1 };
  }
  return out;
}
export const note = <T>(n: Notes, subject: string, field: string, fallback: T): T => { const c = n[subject]?.[field]; return c === undefined || c.v === null || c.v === undefined ? fallback : (c.v as T); };
export function settingsOf(n: Notes): JournalSettings {
  const s = n.settings ?? {}, d = structuredClone(DEFAULT_SETTINGS) as unknown as Record<string, unknown>;
  for (const k of Object.keys(d)) {
    const v = s[k]?.v;
    if (v === undefined || (v === null && k !== 'prop')) continue;
    d[k] = k === 'fees' ? { default: { ...DEFAULT_FEES.default, ...(v as FeeSchedule).default }, byAccount: (v as FeeSchedule).byAccount ?? {} } : k === 'reminders' ? { ...NO_REMINDERS, ...(v as object) } : k === 'limits' ? { ...DEFAULT_SETTINGS.limits, ...(v as object) } : v;
  }
  return d as unknown as JournalSettings;
}

// ── Fills in force, and the past as it was known ──────────────────────────
export const fillKey = (f: { account: string; id: string }) => `${f.account}|${f.id}`;
export function liveFills(doc: Pick<JournalDoc, 'fills' | 'voids'>): JFill[] {
  if (!doc.voids.length) return doc.fills;
  const off = new Set<string>();
  for (const v of doc.voids) if (v.back) off.delete(v.key); else off.add(v.key);
  return off.size ? doc.fills.filter((f) => !off.has(fillKey(f))) : doc.fills;
}
/** The journal as it stood at an instant: nothing that happened, or was written or imported, later. */
export function asKnown(doc: JournalDoc, at: number): JournalDoc {
  return {
    ...doc,
    fills: doc.fills.filter((f) => f.t <= at && (f.rec ?? f.t) <= at),
    stops: doc.stops.filter((e) => e.t <= at), targets: doc.targets.filter((e) => e.t <= at),
    voids: doc.voids.filter((v) => v.at <= at), testimony: doc.testimony.filter((e) => e.at <= at), imports: doc.imports.filter((b) => b.at <= at),
    legacy: doc.legacy && doc.legacy.at <= at ? doc.legacy : null,
  };
}

// ── Trades ─────────────────────────────────────────────────────────────────
export type Provenance = 'recorded' | 'imported' | 'typed' | 'paper' | 'synthetic';
export const PROVENANCE_LABEL: Record<Provenance, string> = { recorded: 'Recorded', imported: 'Imported', typed: 'Typed', paper: 'PAPER', synthetic: 'SYNTHETIC' };
export const provenanceOf = (f: Pick<JFill, 'source' | 'simulated'>): Provenance =>
  f.source === 'synthetic' ? 'synthetic' : f.simulated || f.source === 'paper' ? 'paper' : f.source === 'imported' ? 'imported' : f.source === 'typed' ? 'typed' : 'recorded';
export const isReal = (p: Provenance) => p !== 'paper' && p !== 'synthetic';

export interface Held { /** R of the planned bracket if it had been left alone (COUNTERFACTUAL), worst and best reading of ambiguous bars. */ lo: number; hi: number; ambiguous: boolean }
export interface Trade extends TradeCore {
  prov: Provenance;
  outcome: Outcome; risk: RiskInfo; target: number | null;
  exc: Excursion | null; excFrom: 'bars' | 'legacy' | null;
  held: Held | null;
  /** Market facts at entry as facet values, when bars cover it. */
  cx: Record<string, string> | null;
  /** Compact price path for the fingerprint: favourable points at 12 even steps of the holding time. */
  path: number[] | null;
}
/** Computes the bar-dependent parts; null when bars do not cover the trade. */
export interface Evidence { exc: Excursion | null; held: Held | null; cx: Record<string, string> | null; path: number[] | null }
export type EvidenceFn = (t: TradeCore, stop: number | null, target: number | null) => Evidence | null;

/** Typed prices are per trade; the latest version counts and shows when it was written. */
const typedPrice = (n: Notes, id: string, field: 'stop' | 'target') => { const c = n[id]?.[field]; return c && typeof c.v === 'number' ? { price: c.v, at: c.at } : null; };

/**
 * Testimony that cannot change any trade: day notes, grades, experiments, letters, insights, cards, sealed
 * hypotheses, reconciliation notes, missed trades and the ledger. Anything else (a trade's own fields, settings,
 * intent tickets, positions) may change trades, so they are rebuilt.
 */
const NOT_TRADES = /^(day|grade|exp|letter|insight|card|hyp|recon|missed):|^ledger$/;
export const touchesTrades = (list: Pick<NewEntry, 'subject'>[]): boolean => list.some((e) => !NOT_TRADES.test(e.subject));

export function buildTrades(doc: JournalDoc, evidence?: EvidenceFn, notes: Notes = notesOf(doc.testimony), settings: JournalSettings = settingsOf(notes)): { trades: Trade[]; open: OpenPosition[] } {
  const { trades, open } = groupFills(liveFills(doc), settings.fees);
  const stops = indexEvents(doc.stops), targets = indexEvents(doc.targets);
  const out = trades.map((t): Trade => {
    const key = t.account + '|' + t.contract;
    const setup = note(notes, t.id, 'setup', '');
    const risk = riskOf(t, between(stops.get(key), t.entryTime, t.exitTime), { typed: typedPrice(notes, t.id, 'stop'), assumedRiskPoints: setup ? settings.assumedRiskPoints[setup] ?? null : null });
    const target = between(targets.get(key), t.entryTime, t.entryTime + 10_000)[0]?.price ?? typedPrice(notes, t.id, 'target')?.price ?? null;
    const e = evidence?.(t, risk.source === 'stop' || risk.source === 'typed' ? risk.stop : null, target) ?? null;
    const old = (doc.legacy?.derived[t.id] as { excursion?: Excursion } | undefined)?.excursion ?? null;
    return { ...t, prov: provenanceOf({ source: t.source, simulated: t.simulated }), outcome: outcomeOf(t, settings.beTicks), risk, target, exc: e?.exc ?? old, excFrom: e?.exc ? 'bars' : old ? 'legacy' : null, held: e?.held ?? null, cx: e?.cx ?? null, path: e?.path ?? null };
  });
  return { trades: out, open };
}
function indexEvents(evs: PriceEvent[]): Map<string, PriceEvent[]> {
  const m = new Map<string, PriceEvent[]>();
  for (const e of evs) { const k = e.account + '|' + e.contract, l = m.get(k); if (l) l.push(e); else m.set(k, [e]); }
  for (const l of m.values()) l.sort((a, b) => a.t - b.t || a.price - b.price);
  return m;
}
function between(list: PriceEvent[] | undefined, from: number, to: number): PriceEvent[] {
  if (!list) return [];
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t < from) lo = mid + 1; else hi = mid; }
  const out: PriceEvent[] = [];
  for (let i = lo; i < list.length && list[i].t <= to; i++) out.push(list[i]);
  return out;
}

/** R that claims may use: from a stop a broker reported or I typed. Never an assumed one. */
export const solidR = (t: Trade): number | null => (t.risk.source === 'stop' || t.risk.source === 'typed' ? t.risk.r : null);
/** How late a typed stop was, in ms after the entry (null when a broker reported it). */
export const stopLateness = (t: Trade): number | null => (t.risk.source === 'typed' ? t.risk.typedAt! - t.entryTime : null);
export const sessionLabel = (t: TradeCore) => SESSION_LABEL[t.session];

/** Checksum of the primary records only. Equal checksums mean no fill and no word was lost or changed. */
export function primaryChecksum(doc: JournalDoc): string {
  const by = <T>(xs: T[]) => xs.map(canonical).sort();
  return hash(canonical({ fills: by(doc.fills), stops: by(doc.stops), targets: by(doc.targets), voids: by(doc.voids), testimony: doc.testimony.map((e) => e.h).sort() }));
}
