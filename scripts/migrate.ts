/**
 * The proven migration (rule 3): snapshot → restore-proof → migrate → checksum → old backups restore.
 *   npm run migrate             on a fresh copy of data/ only (nothing in data/ is touched)
 *   npm run migrate -- --real   the copy first; only if it passes, the same steps on data/ itself
 * The report holds counts and checksums only, never journal contents.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JournalStore, compareV2 } from '../server/journal';
import { loadJournal, readV2 } from '../shared/journal/migrate';
import { buildTrades, primaryChecksum } from '../shared/journal/doc';
import type { JournalTrade } from '../shared/types';

const ROOT = process.cwd(), DATA = path.join(ROOT, 'data'), real = process.argv.includes('--real');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const files = (dir: string, base = dir): string[] => readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return statSync(p).isDirectory() ? files(p, base) : [path.relative(base, p)]; });
const manifest = (dir: string) => Object.fromEntries(files(dir).sort().map((f) => [f.replace(/\\/g, '/'), sha(readFileSync(path.join(dir, f)))]));
/** OneDrive can hold a file for a moment: retry a few times. */
const retry = <T>(f: () => T): T => { for (let i = 0; ; i++) { try { return f(); } catch (e) { if (i >= 5) throw e; const until = Date.now() + 400 * (i + 1); while (Date.now() < until) { /* wait */ } } } };
const legacyOf = (dir: string): { trades: JournalTrade[]; positions: { account: string; symbol: string; qty: number; avg: number }[] } => {
  try {
    const s = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { journal?: JournalTrade[]; paper?: { positions?: { account?: string; symbol: string; qty: number; avg: number }[] } };
    return { trades: Array.isArray(s.journal) ? s.journal : [], positions: (s.paper?.positions ?? []).filter((p) => p && typeof p.qty === 'number').map((p) => ({ account: p.account ?? 'PAPER', symbol: p.symbol, qty: p.qty, avg: p.avg })) };
  } catch { return { trades: [], positions: [] }; }
};

async function prove(target: string, label: string) {
  const step: Record<string, unknown> = { target: label };
  const fail = (why: string) => { throw new Error(`${label}: ${why}`); };
  if (!existsSync(path.join(target, 'journal.json'))) fail('no journal.json');
  const now = Date.now(), raw = readFileSync(path.join(target, 'journal.json'), 'utf8'), before = loadJournal(JSON.parse(raw), now);
  step.from = before.from; step.fills = before.doc.fills.length; step.testimony = before.doc.testimony.length;
  step.trades = buildTrades(before.doc).trades.length;

  // 1. Snapshot: every file, byte for byte, checked.
  const snap = path.join(ROOT, 'data-snapshots', `${label}-${new Date(now).toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(path.dirname(snap), { recursive: true });
  const m0 = manifest(target);
  retry(() => cpSync(target, snap, { recursive: true }));
  const m1 = manifest(snap);
  if (JSON.stringify(m0) !== JSON.stringify(m1)) fail('the snapshot does not match the folder byte for byte');
  writeFileSync(path.join(snap, 'MANIFEST.sha256.json'), JSON.stringify(m0, null, 2));
  step.snapshot = { dir: path.relative(ROOT, snap), files: Object.keys(m0).length };

  // 2. Restore-proof: restore the snapshot somewhere else and read it back to the same journal.
  const rest = mkdtempSync(path.join(os.tmpdir(), 'tp-restore-'));
  try {
    cpSync(snap, rest, { recursive: true });
    rmSync(path.join(rest, 'MANIFEST.sha256.json'));
    if (JSON.stringify(manifest(rest)) !== JSON.stringify(m0)) fail('the restored copy differs');
    const back = loadJournal(JSON.parse(readFileSync(path.join(rest, 'journal.json'), 'utf8')), now);
    if (primaryChecksum(back.doc) !== primaryChecksum(before.doc)) fail('the restored journal reads differently');
    step.restoreProof = 'restored copy identical byte for byte and reads to the same journal';
  } finally { rmSync(rest, { recursive: true, force: true }); }

  // 3. Migrate, through the same code the server runs at start.
  const store = new JournalStore(target, legacyOf(target), { writable: true, changed: () => undefined });
  if (store.problem) fail(store.problem);
  await store.flush();
  await new Promise((r) => setTimeout(r, 800));

  // 4. Checksum: what is on disk now reads to exactly what was migrated, and trades, net and R are unchanged.
  const after = loadJournal(JSON.parse(retry(() => readFileSync(path.join(target, 'journal.json'), 'utf8'))), Date.now());
  if (after.from !== 3) fail(`the file on disk is schema ${after.from}`);
  if (primaryChecksum(after.doc) !== primaryChecksum(store.doc)) fail('the file on disk does not match the migrated journal');
  if (before.from === 2) { const diff = compareV2(readV2(JSON.parse(raw)), after.doc); if (diff.length) fail(`results changed: ${diff.join('; ')}`); }
  const t0 = buildTrades(before.doc).trades, t1 = buildTrades(after.doc).trades;
  const sum = (ts: typeof t0) => ts.reduce((a, t) => a + t.net, 0).toFixed(2);
  if (t0.length !== t1.length || sum(t0) !== sum(t1)) fail('trade count or net changed');
  step.checksum = { primary: primaryChecksum(after.doc).slice(0, 16), trades: t1.length, net: 'unchanged', chain: 'verified on load' };

  // 5. Old backups (including the schema 2 copy kept by the migration) still restore.
  const bdir = path.join(target, 'backups'), olds = existsSync(bdir) ? readdirSync(bdir).filter((f) => /^journal-.*\.json$/.test(f)) : [];
  for (const f of olds) { const b = loadJournal(JSON.parse(readFileSync(path.join(bdir, f), 'utf8')), Date.now()); if (!b.doc) fail(`backup ${f} does not restore`); }
  step.backups = { restored: olds.length, keptSchema2: olds.some((f) => f.startsWith('journal-schema2-')) || before.from === 3 };
  step.result = 'passed';
  return step;
}

const report: Record<string, unknown>[] = [];
const copy = mkdtempSync(path.join(os.tmpdir(), 'tp-data-copy-'));
try {
  cpSync(DATA, copy, { recursive: true });
  report.push(await prove(copy, 'copy'));
} finally { rmSync(copy, { recursive: true, force: true }); }
if (real) report.push(await prove(DATA, 'real'));
const out = path.join(ROOT, 'docs', 'evidence', `phase10-migration${real ? '-real' : ''}.json`);
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), steps: report }, null, 2) + '\n');
console.log(JSON.stringify(report, null, 1));
