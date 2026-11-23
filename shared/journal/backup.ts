/**
 * Full backup: export, validate, restore by replacing or merging. Pure. Schema 2 backups made by the old terminal are
 * validated with their own checksum and then migrated.
 */
import { canonical, emptyJournal, fillKey, verifyChain, type JournalDoc, SCHEMA_VERSION } from './doc';
import { loadJournal } from './migrate';
import { fnv } from './importer';

export const BACKUP_FORMAT = 'tradepro-journal-backup';
export interface BackupCounts { fills: number; testimony: number; stops: number; imports: number; media: number; barDays: number }
/** Bars and media travel with the journal as opaque documents. */
export interface Extras { bars?: unknown; media?: unknown }
export interface Backup extends Extras { format: typeof BACKUP_FORMAT; version: 2; exportedAt: string; app: 'Trade Pro'; counts: BackupCounts; checksum: string; journal: JournalDoc }

const sum = (v: unknown) => { const c = canonical(v); return fnv(c) + ':' + c.length; };
export const journalChecksum = (doc: JournalDoc) => sum(doc);
export const countsOf = (d: JournalDoc, x: Extras = {}): BackupCounts => ({
  fills: d.fills.length, testimony: d.testimony.length, stops: d.stops.length + d.targets.length, imports: d.imports.length,
  media: Object.keys((x.media as { items?: object } | undefined)?.items ?? {}).length,
  barDays: Object.values((x.bars as { days?: Record<string, object> } | undefined)?.days ?? {}).reduce((n, o) => n + Object.keys(o).length, 0),
});
export function makeBackup(doc: JournalDoc, now: number, extras: Extras = {}): Backup {
  return { format: BACKUP_FORMAT, version: 2, exportedAt: new Date(now).toISOString(), app: 'Trade Pro', counts: countsOf(doc, extras), checksum: sum(doc), journal: doc, ...extras };
}

/** Validate a parsed backup file. A bare journal.json (schema 2 or 3) is accepted too. */
export function readBackup(raw: unknown, now: number): { doc: JournalDoc; from: number; exportedAt: string | null; warnings: string[]; extras: Extras } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'This is not a JSON object.' };
  const r = raw as Partial<Backup> & { schemaVersion?: number; version?: number };
  let body: unknown, exportedAt: string | null = null;
  const warnings: string[] = [];
  if (r.format === BACKUP_FORMAT) {
    if (![1, 2].includes(r.version as number)) return { error: `Backup version ${String(r.version)} is newer than this app understands.` };
    body = r.journal; exportedAt = typeof r.exportedAt === 'string' ? r.exportedAt : null;
  } else if (r.schemaVersion != null) body = raw;
  else return { error: 'This is not a Trade Pro journal backup.' };
  const b = body as { schemaVersion?: number; fills?: unknown };
  if (!b || typeof b !== 'object' || (b.schemaVersion !== 2 && b.schemaVersion !== SCHEMA_VERSION)) return { error: `Unsupported journal schema version ${String(b?.schemaVersion)}.` };
  if (!Array.isArray(b.fills)) return { error: 'The backup has no list of fills.' };
  const bad = (b.fills as unknown[]).filter((f) => { const x = f as Record<string, unknown>; return !x || typeof x.id !== 'string' || typeof x.account !== 'string' || typeof x.price !== 'number' || typeof x.qty !== 'number' || typeof x.t !== 'number' || (x.side !== 1 && x.side !== -1); }).length;
  if (bad) return { error: `${bad} fill${bad > 1 ? 's are' : ' is'} malformed: the file may be damaged. Nothing was changed.` };
  if (r.format === BACKUP_FORMAT && r.checksum && r.checksum !== sum(body)) warnings.push('The checksum does not match: the file was changed after it was exported.');
  try {
    const { doc, from } = loadJournal(body, now);
    const chain = verifyChain(doc.testimony);
    if (!chain.ok) warnings.push(`${chain.broken.length} testimony entr${chain.broken.length === 1 ? 'y does' : 'ies do'} not match ${chain.broken.length === 1 ? 'its' : 'their'} seal: the text was changed outside the app.`);
    return { doc, from, exportedAt, warnings, extras: { bars: r.bars, media: r.media } };
  } catch (e) { return { error: (e as Error).message }; }
}

/** Union of two journals: nothing from either side is lost. Both testimony chains are kept, in time order. */
export function mergeJournals(cur: JournalDoc, inc: JournalDoc): { doc: JournalDoc; added: { fills: number; stops: number; targets: number; voids: number; testimony: number; imports: number }; conflicts: number } {
  const added = { fills: 0, stops: 0, targets: 0, voids: 0, testimony: 0, imports: 0 };
  let conflicts = 0;
  const union = <T>(a: T[], b: T[], key: (x: T) => string, name: keyof typeof added) => {
    const seen = new Map(a.map((x) => [key(x), x])), out = [...a];
    for (const x of b) { const p = seen.get(key(x)); if (p === undefined) { seen.set(key(x), x); out.push(x); added[name]++; } else if (canonical(p) !== canonical(x)) conflicts++; }
    return out;
  };
  const ev = (e: JournalDoc['stops'][number]) => `${e.account}|${e.contract}|${e.t}|${e.price}`;
  const doc: JournalDoc = {
    ...emptyJournal(),
    fills: union(cur.fills, inc.fills, fillKey, 'fills'),
    stops: union(cur.stops, inc.stops, ev, 'stops'), targets: union(cur.targets, inc.targets, ev, 'targets'),
    voids: union(cur.voids, inc.voids, (v) => `${v.key}|${v.at}|${v.back ? 1 : 0}`, 'voids').sort((a, b) => a.at - b.at),
    testimony: union(cur.testimony, inc.testimony, (e) => e.h, 'testimony').sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)),
    imports: union(cur.imports, inc.imports, (b) => b.id, 'imports'),
    migrated: [...new Set([...cur.migrated, ...inc.migrated])],
    legacy: cur.legacy || inc.legacy ? { from: 2, at: Math.max(cur.legacy?.at ?? 0, inc.legacy?.at ?? 0), derived: { ...inc.legacy?.derived, ...cur.legacy?.derived }, edits: [...(cur.legacy?.edits ?? []), ...(inc.legacy?.edits ?? [])] } : null,
  };
  return { doc, added, conflicts };
}
