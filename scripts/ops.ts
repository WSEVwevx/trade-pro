/**
 * Trade Pro operations CLI.  npm run ops -- <command> [options]
 *
 *   keygen --out <file>     Create a backup key pair. Writes the private identity to <file> (refuses to overwrite)
 *                           and prints only the public recipient (age1…).
 *   backup                  Encrypt journal.json and upload it (hourly / daily / monthly tiers).
 *   verify                  Download the newest backup, decrypt, validate and compare with the original.
 *   restore --to <dir> [--name <object>]   Rebuild journal.json in <dir> from a backup.
 *   pull                    (your PC) Download and decrypt the newest backup into ./backups-cloud/<time>/.
 *
 * Settings (environment or /etc/tradepro.env): TRADEPRO_DATA, TRADEPRO_BACKUP_RECIPIENT,
 * TRADEPRO_BACKUP_IDENTITY_FILE, TRADEPRO_BACKUP_PAR (Oracle) or TRADEPRO_BACKUP_DIR (a folder), TRADEPRO_NTFY_TOPIC.
 * Exit code 0 = success, 1 = failure (an alert has been sent if ntfy is configured).
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newKeyPair, readIdentity, restoreTo, runBackup, verifyLatest } from '../server/ops/backup';
import { storeFrom } from '../server/ops/store';
import { notifierFrom } from '../server/ops/notify';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const DATA = env.TRADEPRO_DATA ? path.resolve(env.TRADEPRO_DATA) : path.join(ROOT, 'data');
const [cmd, ...rest] = process.argv.slice(2);
const opt = (k: string) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : undefined; };
const need = (k: string) => { const v = env[k]?.trim(); if (!v) throw new Error(`${k} is not set`); return v; };
const host = os.hostname().split('.')[0];
const notify = notifierFrom(env);
const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;

async function main() {
  switch (cmd) {
    case 'keygen': {
      const out = opt('out');
      if (!out) throw new Error('Use: keygen --out <file>');
      try { await fs.access(out); throw new Error(`${out} already exists — refusing to overwrite a key`); } catch (e) { if (!(e as NodeJS.ErrnoException).code) throw e; }
      const k = await newKeyPair();
      await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true });
      await fs.writeFile(out, `# Trade Pro backup key — keep an offline copy; without it backups cannot be read.\n# public key: ${k.recipient}\n${k.identity}\n`, { mode: 0o600 });
      console.log(`Private key written to ${path.resolve(out)} (not shown).`);
      console.log(`Public key (safe to share): ${k.recipient}`);
      return;
    }
    case 'backup': {
      const store = storeFrom(env, DATA);
      try {
        const r = await runBackup({ dataDir: DATA, store, recipient: need('TRADEPRO_BACKUP_RECIPIENT'), host });
        console.log(`Backed up ${r.fingerprint.trades} trades (${r.fingerprint.counts.fills} fills, net ${r.fingerprint.net}) → ${r.written.join(', ')} · ${kb(r.bytes)} encrypted · ${store.label}${r.pruned ? ` · ${r.pruned} expired copies removed` : ''}`);
      } catch (e) {
        await notify.send('Trade Pro backup failed', `${(e as Error).message}. Run on the server: journalctl -u tradepro-backup -n 30`, 'urgent');
        throw e;
      }
      return;
    }
    case 'verify': {
      const store = storeFrom(env, DATA);
      const v = await verifyLatest({ dataDir: DATA, store, identity: await readIdentity(need('TRADEPRO_BACKUP_IDENTITY_FILE')) });
      if (v.ok) { console.log(`Verified ${v.name}: decrypts, validates and matches the journal it was taken from.`); return; }
      await notify.send('Trade Pro backup check FAILED', `${v.problems.join('; ')}. Backups may not be restorable — see docs/OPERATIONS.md "Backup check failed".`, 'urgent');
      throw new Error(v.problems.join('; '));
    }
    case 'restore': {
      const to = opt('to');
      if (!to) throw new Error('Use: restore --to <dir> [--name <object>]');
      const r = await restoreTo({ store: storeFrom(env, DATA), identity: await readIdentity(need('TRADEPRO_BACKUP_IDENTITY_FILE')), targetDir: path.resolve(to), name: opt('name') });
      console.log(`Restored ${r.name} → ${r.file}${r.keptAside ? ` (previous journal kept as ${path.basename(r.keptAside)})` : ''}`);
      console.log(`${r.fingerprint.trades} trades, ${r.fingerprint.counts.fills} fills, net ${r.fingerprint.net}, sha256 ${r.sha256.slice(0, 16)}…`);
      return;
    }
    case 'pull': {
      const dir = path.join(ROOT, 'backups-cloud', new Date().toISOString().replace(/[:.]/g, '-'));
      const r = await restoreTo({ store: storeFrom(env, DATA), identity: await readIdentity(need('TRADEPRO_BACKUP_IDENTITY_FILE')), targetDir: dir });
      console.log(`Downloaded ${r.name}: ${r.fingerprint.trades} trades, net ${r.fingerprint.net} → ${r.file}`);
      console.log('To use it: Journal → Backup → Restore, and choose this journal.json.');
      return;
    }
    default:
      console.log('Commands: keygen --out <file> | backup | verify | restore --to <dir> [--name <object>] | pull');
      process.exit(cmd ? 1 : 0);
  }
}
main().catch((e) => { console.error(`[ops] ${(e as Error).message}`); process.exit(1); });
