/**
 * Schema 1 and 2 → schema 3, losslessly. Fills, stops and targets are copied; the edit log becomes testimony with its
 * real times; anything whose writing time is unknown becomes testimony "written" at migration, so it can never leak
 * into an earlier view. Nothing in the input is modified.
 */
import { INSTRUMENTS, round2, type JournalTrade, type Side } from '../types';
import { rollInfo } from './spec';
import { DEFAULT_SETTINGS, SCHEMA_VERSION, canonical, emptyJournal, testify, type JournalDoc, type NewEntry } from './doc';
import type { FillSource, JFill, PriceEvent } from './model';

export interface OldEdit { t: number; tradeId: string; field: string; old: unknown; new: unknown }
interface OldAnnotation { setup: string; strategy: string; notes: string; tags: string[]; screenshots: string[]; grade: number | null }
interface OldDay { plan: { bias: string; levels: string; scenarios: string; maxLoss: number | null }; planCreatedAt: number | null; planEditedAfterOpen: number | null; sessionNotes: string; review: string; rules: Record<string, boolean>; sleep: number | null; stress: number | null; focus: number | null }
export interface DocV2 {
  schemaVersion: 2; fills: (Omit<JFill, 'source'> & { source: string })[]; stops: PriceEvent[]; targets: PriceEvent[];
  annotations: Record<string, OldAnnotation>; edits: OldEdit[]; settings: Record<string, unknown>; migrated: string[];
  derived: Record<string, unknown>; days: Record<string, OldDay>; setups: Record<string, { name: string; definition: string; criteria: string[]; createdAt: number }>;
  imports?: { id: string; at: number; file: string; preset: string; fills: string[]; trades: number }[];
}
const SOURCE: Record<string, FillSource> = { live: 'recorded', manual: 'typed', paper: 'paper', imported: 'imported', migrated: 'migrated' };
const empty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((x) => x === '' || x === null));

/** Tolerant reader for a persisted schema 2 file: missing parts get defaults. */
export function readV2(raw: Record<string, unknown>): DocV2 {
  const arr = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []), obj = <T>(v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as T) : ({} as T));
  if (raw.fills !== undefined && !Array.isArray(raw.fills)) throw new Error('The list of fills is damaged.');
  return { schemaVersion: 2, fills: arr(raw.fills), stops: arr(raw.stops), targets: arr(raw.targets), annotations: obj(raw.annotations), edits: arr(raw.edits), settings: obj(raw.settings), migrated: arr(raw.migrated), derived: obj(raw.derived), days: obj(raw.days), setups: obj(raw.setups), imports: arr(raw.imports) };
}

export function migrateV2(d: DocV2, now: number): JournalDoc {
  const out = emptyJournal();
  const importedAt = new Map((d.imports ?? []).flatMap((b) => b.fills.map((k) => [k, b.at] as const)));
  out.fills = d.fills.map((f) => {
    const rec = importedAt.get(`${f.account}|${f.id}`);
    return { ...f, source: SOURCE[f.source] ?? 'migrated', ...(rec !== undefined ? { rec } : f.source === 'imported' || f.source === 'manual' ? { rec: now } : {}) };
  });
  out.stops = d.stops.map((e) => ({ ...e })); out.targets = d.targets.map((e) => ({ ...e }));
  out.migrated = [...d.migrated];
  out.imports = (d.imports ?? []).map((b) => ({ ...b, fills: [...b.fills] }));
  out.legacy = { from: 2, at: now, derived: d.derived, edits: d.edits };

  // The edit log, in order, with its own times (they all precede now).
  const last = new Map<string, unknown>();
  type Timed = NewEntry & { t: number };
  const list: Timed[] = [];
  const key = (s: string, f: string) => s + '\0' + f;
  for (const e of [...d.edits].sort((a, b) => a.t - b.t)) {
    const [subject, field] = e.tradeId.startsWith('setup:') ? [e.tradeId, 'def'] : [e.tradeId, e.field];
    // The first edit may replace a value whose own writing time was never logged.
    if (!last.has(key(subject, field)) && !empty(e.old)) list.push({ t: now, subject, field: field + '.before', value: e.old, basis: 'migrated' });
    list.push({ t: e.t, subject, field, value: e.new, basis: 'migrated' });
    last.set(key(subject, field), e.new);
  }
  const put = (subject: string, field: string, value: unknown) => {
    const k = key(subject, field);
    if (last.has(k) ? canonical(last.get(k)) === canonical(value) : empty(value)) return;
    list.push({ t: now, subject, field, value, basis: 'migrated' }); last.set(k, value);
  };
  for (const [id, a] of Object.entries(d.annotations)) for (const f of ['setup', 'strategy', 'notes', 'tags', 'screenshots', 'grade'] as const) put(id, f, a[f]);
  for (const [date, x] of Object.entries(d.days)) for (const f of ['plan', 'sessionNotes', 'review', 'rules', 'sleep', 'stress', 'focus'] as const) put(`day:${date}`, f, x[f]);
  for (const [name, s] of Object.entries(d.setups)) put(`setup:${name}`, 'def', s);
  for (const [k, v] of Object.entries(d.settings)) if (k in DEFAULT_SETTINGS && canonical(v) !== canonical((DEFAULT_SETTINGS as unknown as Record<string, unknown>)[k])) put('settings', k, v);

  // Append in time order so the chain's clock never runs backwards.
  let doc: JournalDoc = out, i = 0;
  list.sort((a, b) => a.t - b.t);
  while (i < list.length) {
    let j = i;
    while (j < list.length && list[j].t === list[i].t) j++;
    doc = testify(doc, list.slice(i, j).map(({ t: _t, ...x }) => x), list[i].t);
    i = j;
  }
  return doc;
}

/** Schema 1 trades (one record per round trip, inside state.json). Idempotent. */
export function migrateV1(doc: JournalDoc, legacy: JournalTrade[], now: number): JournalDoc {
  const done = new Set(doc.migrated), todo = legacy.filter((t) => !done.has(t.id));
  if (!todo.length) return doc;
  let out: JournalDoc = { ...doc, fills: [...doc.fills], stops: [...doc.stops], targets: [...doc.targets], migrated: [...doc.migrated] };
  const entries: NewEntry[] = [];
  for (const t of todo) {
    const contract = rollInfo(t.symbol, t.entryTime).contract, half = round2(t.commission / 2), inId = `${t.id}:in`;
    const base = { account: t.account || 'MANUAL', symbol: t.symbol, contract, qty: t.qty, source: 'migrated' as const, simulated: t.simulated };
    out.fills.push({ ...base, id: inId, side: t.side, price: t.entry, t: t.entryTime, commission: half }, { ...base, id: `${t.id}:out`, side: (-t.side) as Side, price: t.exit, t: t.exitTime, commission: round2(t.commission - half) });
    if (t.stop != null) out.stops.push({ account: base.account, contract, t: t.entryTime, price: t.stop });
    if (t.target != null) out.targets.push({ account: base.account, contract, t: t.entryTime, price: t.target });
    for (const f of ['setup', 'strategy', 'notes', 'tags', 'screenshots'] as const) if (!empty(t[f])) entries.push({ subject: 'T:' + inId, field: f, value: t[f], basis: 'migrated' });
    out.migrated.push(t.id);
  }
  out = testify(out, entries, now);
  return out;
}

/** Any persisted journal → schema 3. Throws on a shape it does not know, so nothing is ever silently emptied. */
export function loadJournal(raw: unknown, now: number): { doc: JournalDoc; from: number } {
  if (!raw || typeof raw !== 'object') throw new Error('The journal file is not a JSON object.');
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion === SCHEMA_VERSION) {
    const d = emptyJournal() as unknown as Record<string, unknown>;
    for (const k of ['fills', 'stops', 'targets', 'voids', 'testimony', 'imports', 'migrated']) { if (r[k] !== undefined && !Array.isArray(r[k])) throw new Error(`The journal's "${k}" is damaged.`); if (r[k]) d[k] = r[k]; }
    d.legacy = r.legacy ?? null;
    return { doc: d as unknown as JournalDoc, from: 3 };
  }
  if (r.schemaVersion === 2) return { doc: migrateV2(readV2(r), now), from: 2 };
  throw new Error(`Unsupported journal schema version ${String(r.schemaVersion)}.`);
}
