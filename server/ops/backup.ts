/**
 * Encrypted off-server journal backups: run, verify by restoring, restore.
 *
 * The journal file is written atomically by the gateway (tmp + rename), so reading it directly always sees a
 * complete document, even while the gateway runs or when it is down. The backup embeds the journal (and imported
 * bars, images and audio) exactly as stored, so a restore reproduces journal.json byte for byte (checked by SHA-256).
 * Encryption: age (X25519), via the author's TypeScript implementation; files open with the standard `age` CLI.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { makeBackup, readBackup } from '../../shared/journal/backup';
import type { JournalDoc } from '../../shared/journal/doc';
import { advance, compareFingerprints, fingerprint, latest, objectName, tiersFor, type Fingerprint, type PlanState, type Tier } from '../../shared/ops/backupPlan';
import type { BackupStore } from './store';

export interface OpsState { plan: PlanState; last?: { name: string; at: number; bytes: number; sha256: string }; history: { name: string; fp: Fingerprint; sha256: string }[]; lastVerify?: { at: number; ok: boolean; name: string | null; problems: string[] } }
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const stateFile = (dataDir: string) => path.join(dataDir, 'ops', 'backup-state.json');

export async function readState(dataDir: string): Promise<OpsState> {
  try { return JSON.parse(await fs.readFile(stateFile(dataDir), 'utf8')) as OpsState; } catch { return { plan: {}, history: [] }; }
}
async function writeState(dataDir: string, s: OpsState) {
  const f = stateFile(dataDir);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f + '.tmp', JSON.stringify(s, null, 1));
  await fs.rename(f + '.tmp', f);
}

export async function newKeyPair(): Promise<{ identity: string; recipient: string }> {
  const identity = await generateX25519Identity();
  return { identity, recipient: await identityToRecipient(identity) };
}
export async function readIdentity(file: string): Promise<string> {
  const line = (await fs.readFile(file, 'utf8')).split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('AGE-SECRET-KEY-'));
  if (!line) throw new Error(`No age identity found in ${file}`);
  return line;
}

export interface RunResult { written: string[]; bytes: number; fingerprint: Fingerprint; pruned: number }
export async function runBackup(o: { dataDir: string; store: BackupStore; recipient: string; host: string; now?: number }): Promise<RunResult> {
  const now = o.now ?? Date.now();
  if (!/^age1[0-9a-z]{50,}$/.test(o.recipient)) throw new Error('TRADEPRO_BACKUP_RECIPIENT is not an age public key (age1…)');
  const rawText = await fs.readFile(path.join(o.dataDir, 'journal.json'), 'utf8');
  const raw = JSON.parse(rawText) as JournalDoc;
  const checked = readBackup(raw, now);
  if ('error' in checked) throw new Error(`Journal failed validation, not backed up: ${checked.error}`);
  const extra = async (n: string) => { try { return JSON.parse(await fs.readFile(path.join(o.dataDir, n), 'utf8')) as unknown; } catch (e) { if ((e as { code?: string }).code === 'ENOENT') return undefined; throw new Error(`${n} could not be read, not backed up`); } };
  const extras = { bars: await extra('bars.json'), media: await extra('media.json') };
  const backup = makeBackup(raw, now, extras);
  const e = new Encrypter(); e.addRecipient(o.recipient);
  const data = await e.encrypt(JSON.stringify(backup));
  const s = await readState(o.dataDir);
  const tiers: Tier[] = tiersFor(now, s.plan);
  const written: string[] = [];
  for (const t of tiers) { const n = objectName(t, now, o.host); await o.store.put(n, data); written.push(n); }
  const fp = fingerprint(checked.doc, extras);
  const fileSha = sha(rawText);
  s.plan = advance(now, s.plan, tiers);
  s.last = { name: written[0], at: now, bytes: data.length, sha256: fileSha };
  s.history = [...written.map((name) => ({ name, fp, sha256: fileSha })), ...s.history].slice(0, 400);
  await writeState(o.dataDir, s);
  return { written, bytes: data.length, fingerprint: fp, pruned: await o.store.prune(now) };
}

async function openBackup(store: BackupStore, identity: string, name: string) {
  const d = new Decrypter(); d.addIdentity(identity);
  const text = await d.decrypt(await store.get(name), 'text');
  const parsed = JSON.parse(text) as { journal?: unknown };
  const r = readBackup(parsed, Date.now());
  if ('error' in r) throw new Error(`${name}: ${r.error}`);
  if (r.warnings.length) throw new Error(`${name}: ${r.warnings.join(' ')}`);
  return { doc: r.doc, extras: r.extras, journalText: JSON.stringify(parsed.journal) };
}

/** Download the newest backup, decrypt it, validate it and compare it with what was recorded when it was taken. */
export async function verifyLatest(o: { dataDir: string; store: BackupStore; identity: string; now?: number; maxAgeMs?: number }) {
  const now = o.now ?? Date.now();
  const s = await readState(o.dataDir);
  const names = await o.store.list();
  const name = latest(names);
  const problems: string[] = [];
  if (!name) problems.push('No backups found in the store');
  else {
    try {
      const { doc, extras, journalText } = await openBackup(o.store, o.identity, name);
      const rec = s.history.find((h) => h.name === name);
      if (!rec) problems.push(`${name} was not written by this server (no record to compare with)`);
      else {
        problems.push(...compareFingerprints(rec.fp, fingerprint(doc, extras)));
        if (sha(journalText) !== rec.sha256) problems.push('restored journal is not byte-identical to the original');
      }
    } catch (e) { problems.push((e as Error).message); }
    const age = s.last ? now - s.last.at : Infinity;
    if (age > (o.maxAgeMs ?? 2.5 * 3_600_000)) problems.push(`newest backup is ${Number.isFinite(age) ? Math.round(age / 60_000) + ' min' : 'of unknown age'} old`);
  }
  s.lastVerify = { at: now, ok: problems.length === 0, name, problems };
  await writeState(o.dataDir, s);
  return s.lastVerify;
}

/** Restore a backup (default: newest) as journal.json in targetDir. An existing journal is kept aside first. */
export async function restoreTo(o: { store: BackupStore; identity: string; targetDir: string; name?: string; now?: number }) {
  const name = o.name ?? latest(await o.store.list());
  if (!name) throw new Error('No backups found in the store');
  const { doc, extras, journalText } = await openBackup(o.store, o.identity, name);
  await fs.mkdir(o.targetDir, { recursive: true });
  const file = path.join(o.targetDir, 'journal.json');
  let keptAside: string | null = null;
  try { await fs.access(file); keptAside = `${file}.before-restore-${o.now ?? Date.now()}`; await fs.rename(file, keptAside); } catch { /* nothing to keep */ }
  await fs.writeFile(file + '.tmp', journalText);
  await fs.rename(file + '.tmp', file);
  for (const [n, v] of [['bars.json', extras.bars], ['media.json', extras.media]] as const) if (v !== undefined) {
    const x = path.join(o.targetDir, n);
    try { await fs.rename(x, `${x}.before-restore-${o.now ?? Date.now()}`); } catch { /* nothing to keep */ }
    await fs.writeFile(x, JSON.stringify(v));
  }
  return { name, file, keptAside, fingerprint: fingerprint(doc, extras), sha256: sha(journalText) };
}
