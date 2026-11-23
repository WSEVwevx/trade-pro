/**
 * Imports as pure steps on a journal: preview first, then the same plan applied. The server and the synthetic demo
 * share it, so what the preview says is what the import does. Undo withdraws fills (void rows); nothing is deleted.
 */
import { addBars, parseBars, type BarsDoc } from './bars';
import { buildTrades, fillKey, liveFills, notesOf, settingsOf, testify, type JournalDoc } from './doc';
import { detectPreset, fnv, parseCsv, parseImport, planImport, type ImportOptions, type ImportPlan, type Mapping } from './importer';
import { fillCost, groupFills, type JFill } from './model';
import { reconcileFills, type FillRecon } from './capture';
import type { Sym } from '../types';

export type ImportSummary = Omit<ImportPlan, 'fills' | 'add'> & { savedMapping: boolean; newFills: number; newTrades: number; net: number; sample: { contract: string; side: number; qty: number; price: number; t: number }[] };
export interface ImportStep { plan: ImportSummary; next: JournalDoc | null; batchId?: string; tradeIds?: string[] }

/** A file layout I mapped by hand once is read the same way next time: keyed by its column names. */
export const headerSig = (h: string[]) => fnv(JSON.stringify(h.map((v) => v.trim().toLowerCase())));
function savedMapping(doc: JournalDoc, header: string[]): { mapping: Mapping; tz: string; dateOrder: 'auto' | 'mdy' | 'dmy' } | null {
  const m = settingsOf(notesOf(doc.testimony)).mappings[headerSig(header)];
  return m && Object.keys(m.mapping).length ? { mapping: m.mapping as Mapping, tz: m.tz, dateOrder: m.dateOrder === 'mdy' || m.dateOrder === 'dmy' ? m.dateOrder : 'auto' } : null;
}

export function importStep(doc: JournalDoc, text: string, given: ImportOptions & { keepLikelyRecorded?: boolean; file?: string }, now: number): ImportStep {
  const header = parseCsv(text).header, saved = (given.preset ?? 'auto') === 'auto' && !given.mapping && !detectPreset(header) ? savedMapping(doc, header) : null;
  const opts = saved ? { ...given, preset: 'custom', mapping: saved.mapping, dateOrder: given.dateOrder ?? saved.dateOrder } : given;
  const parsed = parseImport(text, opts);
  const live = liveFills(doc), plan = planImport(parsed, live, { keepLikelyRecorded: opts.keepLikelyRecorded });
  const before = new Set(buildTrades(doc).trades.map((t) => t.id)), fees = settingsOf(notesOf(doc.testimony)).fees;
  // Fills imported before and since undone come back as the same fills.
  const known = new Set(doc.fills.map(fillKey));
  const fresh = plan.add.filter((f) => !known.has(fillKey(f))).map((f) => ({ ...f, rec: now })), back = plan.add.filter((f) => known.has(fillKey(f)));
  const g = groupFills([...live, ...plan.add], fees), after = g.trades.filter((t) => !before.has(t.id));
  const touched = new Set(plan.add.map((f) => f.account + '|' + f.contract)), dangling = g.open.filter((o) => touched.has(o.account + '|' + o.contract));
  if (dangling.length) plan.warnings.push(`After this import ${dangling.map((o) => `${o.account} ${o.contract} is ${o.qty > 0 ? 'long' : 'short'} ${Math.abs(o.qty)}`).join('; ')} with no closing fill. If the file starts or ends mid-position, export a wider date range.`);
  const { fills: _f, add, ...rest } = plan;
  const summary: ImportSummary = { ...rest, savedMapping: !!saved, newFills: add.length, newTrades: after.length, net: Math.round(after.reduce((a, t) => a + t.net, 0) * 100) / 100, sample: add.slice(0, 8).map((f) => ({ contract: f.contract, side: f.side, qty: f.qty, price: f.price, t: f.t })) };
  if (!add.length) return { plan: summary, next: null };
  const batchId = `I${now.toString(36)}`;
  const next: JournalDoc = { ...doc, fills: [...doc.fills, ...fresh], voids: [...doc.voids, ...back.map((f) => ({ key: fillKey(f), at: now, reason: 'imported again', back: true as const }))], imports: [...doc.imports, { id: batchId, at: now, file: (opts.file ?? 'import.csv').slice(0, 120), preset: plan.preset?.id ?? 'custom', fills: add.map(fillKey), trades: after.length }] };
  // A hand mapping that read the file is kept for the next file with the same columns.
  const keep = opts.preset === 'custom' && opts.mapping && !saved ? testify(next, [{ subject: 'settings', field: 'mappings', value: { ...settingsOf(notesOf(doc.testimony)).mappings, [headerSig(header)]: { name: (opts.file ?? 'my file').slice(0, 60), preset: 'custom', mapping: opts.mapping, tz: opts.tz, dateOrder: opts.dateOrder ?? 'auto' } } }], now) : next;
  return { plan: summary, next: keep, batchId, tradeIds: after.map((t) => t.id) };
}

export function undoStep(doc: JournalDoc, batchId: string, now: number): { ok: false; reason: string } | { ok: true; removed: number; next: JournalDoc } {
  const b = doc.imports.find((x) => x.id === batchId);
  if (!b) return { ok: false, reason: 'Import not found' };
  const live = new Set(liveFills(doc).map(fillKey)), keys = b.fills.filter((k) => live.has(k));
  return { ok: true, removed: keys.length, next: { ...doc, voids: [...doc.voids, ...keys.map((key) => ({ key, at: now, reason: `undid import ${b.file}`.slice(0, 200) }))] } };
}

export interface BarsStep { symbol: Sym | null; rows: number; bars: number; errors: { row: number; issue: string }[]; warnings: string[]; kept: number; days: number; ignored: number; conflicts: string[]; next: BarsDoc | null }
/** Bars are kept only for traded days and the session before (decision 119). */
export function barsStep(doc: JournalDoc, bars: BarsDoc, text: string, o: { tz: string; symbol?: Sym; file: string }, now: number): BarsStep {
  const p = parseBars(text, o);
  const root = (s: string) => s.replace(/^M/, '');
  const traded = new Set(buildTrades(doc).trades.filter((t) => p.symbol && root(t.symbol) === root(p.symbol)).map((t) => t.tradingDate));
  const r = p.symbol ? addBars(bars, { symbol: p.symbol, bars: p.bars, id: `B${now.toString(36)}`, at: now, file: o.file.slice(0, 120) }, traded) : null;
  return { symbol: p.symbol, rows: p.rows, bars: p.bars.length, errors: p.errors, warnings: p.warnings, kept: r?.kept ?? 0, days: r?.days ?? 0, ignored: r?.ignored ?? 0, conflicts: r?.conflicts ?? [], next: r && r.days ? r.doc : null };
}

export interface ReconStep { preset: string | null; rows: number; fills: number; errors: { row: number; issue: string }[]; warnings: string[]; missingFields: string[]; recon: FillRecon }
/** The broker's fills file read with the same importer, compared with the journal fill by fill. Writes nothing. */
export function reconStep(doc: JournalDoc, text: string, opts: ImportOptions): ReconStep {
  const p = parseImport(text, opts), fees = settingsOf(notesOf(doc.testimony)).fees;
  return { preset: p.preset?.name ?? null, rows: p.rows, fills: p.fills.length, errors: p.errors.slice(0, 50), warnings: p.warnings, missingFields: p.missing, recon: reconcileFills(liveFills(doc), p.fills, (f) => fillCost(f as JFill, fees)) };
}
