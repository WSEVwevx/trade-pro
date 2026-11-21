/**
 * Full-journal JSON backup: export, validate, and restore by replacing or merging. Pure.
 * A backup is the whole v2 journal document (fills, stops/targets, notes, screenshots, day notes, setups,
 * settings, edit log, frozen market context) wrapped with a format tag and a checksum.
 */
import { loadJournal, SCHEMA_VERSION, type JournalDoc } from './schema';
import { fnv } from './importer';

export const BACKUP_FORMAT = 'tradepro-journal-backup';
export interface Backup { format: typeof BACKUP_FORMAT; version: 1; exportedAt: string; app: 'Trade Pro'; counts: BackupCounts; checksum: string; journal: JournalDoc }
export interface BackupCounts { fills: number; annotations: number; days: number; setups: number; edits: number; screenshots: number }

/** Deterministic JSON (sorted keys) so the checksum doesn't depend on key order. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}
const checksum = (doc: JournalDoc) => { const c = canonical(doc); return fnv(c) + ':' + c.length; };
export const journalChecksum = checksum;

export const countsOf = (d: JournalDoc): BackupCounts => ({
  fills: d.fills.length, annotations: Object.keys(d.annotations).length, days: Object.keys(d.days).length, setups: Object.keys(d.setups).length, edits: d.edits.length,
  screenshots: Object.values(d.annotations).reduce((n, a) => n + (a.screenshots?.length ?? 0), 0),
});

export function makeBackup(doc: JournalDoc, now: number): Backup {
  return { format: BACKUP_FORMAT, version: 1, exportedAt: new Date(now).toISOString(), app: 'Trade Pro', counts: countsOf(doc), checksum: checksum(doc), journal: doc };
}

/** Validate a parsed backup file. A bare journal.json (schemaVersion 2) is accepted too. */
export function readBackup(raw: unknown): { doc: JournalDoc; exportedAt: string | null; warnings: string[] } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'Not a JSON object.' };
  const r = raw as Partial<Backup> & { schemaVersion?: number };
  let body: unknown, exportedAt: string | null = null;
  const warnings: string[] = [];
  if (r.format === BACKUP_FORMAT) {
    if (r.version !== 1) return { error: `Backup version ${String(r.version)} is newer than this app understands.` };
    body = r.journal; exportedAt = typeof r.exportedAt === 'string' ? r.exportedAt : null;
  } else if (r.schemaVersion != null) body = raw;
  else return { error: 'This is not a Trade Pro journal backup.' };
  const b = body as { schemaVersion?: number; fills?: unknown };
  if (!b || typeof b !== 'object' || b.schemaVersion !== SCHEMA_VERSION) return { error: `Unsupported journal schema version ${String(b?.schemaVersion)}.` };
  if (!Array.isArray(b.fills)) return { error: 'The backup has no fills list.' };
  const bad = (b.fills as unknown[]).filter((f) => { const x = f as Record<string, unknown>; return !x || typeof x.id !== 'string' || typeof x.account !== 'string' || typeof x.price !== 'number' || typeof x.qty !== 'number' || typeof x.t !== 'number' || (x.side !== 1 && x.side !== -1); }).length;
  if (bad) return { error: `${bad} fill${bad > 1 ? 's are' : ' is'} malformed — the file may be damaged. Nothing was changed.` };
  const doc = loadJournal(body);
  if (r.format === BACKUP_FORMAT && r.checksum && r.checksum !== checksum(body as JournalDoc)) warnings.push('Checksum does not match: the file was edited after export. It still passed validation.');
  return { doc, exportedAt, warnings };
}

/**
 * Merge a backup into the current journal without losing anything from either side:
 * fills/stops/targets are unioned (same key = same record); notes, days and setups from the backup fill in
 * only what the current journal lacks (current wins on conflict, reported); the edit log is unioned.
 */
export function mergeJournals(cur: JournalDoc, inc: JournalDoc): { doc: JournalDoc; added: Record<string, number>; conflicts: number } {
  const added: Record<string, number> = { fills: 0, stops: 0, targets: 0, annotations: 0, days: 0, setups: 0, edits: 0, imports_: 0 };
  let conflicts = 0;
  const union = <T>(a: T[], b: T[], key: (x: T) => string, name: string) => {
    const seen = new Set(a.map(key)), out = [...a];
    for (const x of b) if (!seen.has(key(x))) { seen.add(key(x)); out.push(x); added[name]++; }
    return out;
  };
  const fill = (f: JournalDoc['fills'][number]) => f.account + '|' + f.id;
  const ev = (e: JournalDoc['stops'][number]) => `${e.account}|${e.contract}|${e.t}|${e.price}`;
  const fill_in = <T>(a: Record<string, T>, b: Record<string, T>, name: string) => {
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) { if (!(k in out)) { out[k] = v; added[name]++; } else if (canonical(out[k]) !== canonical(v)) conflicts++; }
    return out;
  };
  const doc: JournalDoc = {
    ...cur,
    fills: union(cur.fills, inc.fills, fill, 'fills'),
    stops: union(cur.stops, inc.stops, ev, 'stops'),
    targets: union(cur.targets, inc.targets, ev, 'targets'),
    annotations: fill_in(cur.annotations, inc.annotations, 'annotations'),
    days: fill_in(cur.days, inc.days, 'days'),
    setups: fill_in(cur.setups, inc.setups, 'setups'),
    derived: { ...inc.derived, ...cur.derived },
    edits: union(cur.edits, inc.edits, (e) => `${e.t}|${e.tradeId}|${e.field}|${canonical(e.new)}`, 'edits').sort((a, b) => a.t - b.t),
    migrated: [...new Set([...cur.migrated, ...inc.migrated])],
    imports: union(cur.imports, inc.imports, (i) => i.id, 'imports_'),
  };
  delete added.imports_;
  return { doc, added, conflicts };
}
