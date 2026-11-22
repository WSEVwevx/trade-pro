/**
 * Trade Pro operations CLI.  npm run ops -- <command> [options]
 *
 *   keygen --out <file>     Create a backup key pair. Writes the private identity to <file> (refuses to overwrite)
 *                           and prints only the public recipient (age1…).
 *   backup                  Encrypt journal.json and upload it (hourly / daily / monthly tiers).
 *   verify                  Download the newest backup, decrypt, validate and compare with the original.
 *   restore --to <dir> [--name <object>]   Rebuild journal.json in <dir> from a backup.
 *   pull                    (your PC) Download and decrypt the newest backup into ./backups-cloud/<time>/.
 *   probe [--restart]       Check this server's gateway (HTTP + WebSocket) and, if TRADEPRO_PEER_URL is set, the other
 *                           server. With --restart (root, from the systemd timer) a gateway that fails twice in a row is
 *                           restarted - at most 3 times in 10 minutes, then it stops and alerts.
 *   alert gave-up <name>    Send the "automatic restarts paused" alert (used by systemd OnFailure).
 *   alert-test [key|all]    Send every alert (or one) marked TEST, to confirm they reach your phone.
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
import { Alerter } from '../server/ops/alerter';
import { ALERTS, decide, freshBudget, healthy, type Alert, type Budget } from '../shared/ops/health';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const DATA = env.TRADEPRO_DATA ? path.resolve(env.TRADEPRO_DATA) : path.join(ROOT, 'data');
const [cmd, ...rest] = process.argv.slice(2);
const opt = (k: string) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : undefined; };
const need = (k: string) => { const v = env[k]?.trim(); if (!v) throw new Error(`${k} is not set`); return v; };
const host = os.hostname().split('.')[0];
const notify = notifierFrom(env);
const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;

/** Two-server mode: backups are taken on the primary only (the standby's copy is the same data, later). */
async function standbySkip(what: string): Promise<boolean> {
  try {
    const r = JSON.parse(await fs.readFile(path.join(DATA, 'role.json'), 'utf8')) as { role?: string };
    if (r.role && r.role !== 'primary') { console.log(`This server is the ${r.role}: ${what} runs on the primary only. Skipped.`); return true; }
  } catch { /* single server: no role file */ }
  return false;
}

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
      if (await standbySkip('the backup')) return;
      const store = storeFrom(env, DATA);
      try {
        const r = await runBackup({ dataDir: DATA, store, recipient: need('TRADEPRO_BACKUP_RECIPIENT'), host });
        console.log(`Backed up ${r.fingerprint.trades} trades (${r.fingerprint.counts.fills} fills, net ${r.fingerprint.net}) → ${r.written.join(', ')} · ${kb(r.bytes)} encrypted · ${store.label}${r.pruned ? ` · ${r.pruned} expired copies removed` : ''}`);
      } catch (e) {
        const a = ALERTS.backupFailed((e as Error).message);
        await notify.send(a.title, a.message, a.level);
        throw e;
      }
      return;
    }
    case 'verify': {
      if (await standbySkip('the restore check')) return;
      const store = storeFrom(env, DATA);
      const v = await verifyLatest({ dataDir: DATA, store, identity: await readIdentity(need('TRADEPRO_BACKUP_IDENTITY_FILE')) });
      if (v.ok) { console.log(`Verified ${v.name}: decrypts, validates and matches the journal it was taken from.`); return; }
      const a = ALERTS.backupCheckFailed(v.problems.join('; '));
      await notify.send(a.title, a.message, a.level);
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
    case 'probe': return probe(rest.includes('--restart'));
    case 'alert': {
      if (rest[0] !== 'gave-up' || !rest[1]) throw new Error('Use: alert gave-up <name>');
      const name = rest[1].replace(/\.service$/, '').replace(/[^\w.@-]/g, '').slice(0, 60);
      const a = ALERTS.gaveUp(name, 'systemd start limit reached');
      const ok = await notify.send(a.title, a.message, a.level);
      console.log(ok ? `Sent: ${a.title}` : `Not sent (ntfy not configured or unreachable): ${a.title}`);
      return;
    }
    case 'alert-test': {
      const which = rest[0] ?? 'all';
      const samples: Alert[] = [
        ALERTS.serverDown(host, 'no answer for 3 minutes'), ALERTS.failover(`${host}-a`, `${host}-b`), ALERTS.deployFailed('abc1234', 'health check failed after deploy'),
        ALERTS.backupFailed('upload refused (HTTP 403)'), ALERTS.backupCheckFailed('decryption failed'), ALERTS.disk(84), ALERTS.cert(9, 'example.duckdns.org'),
        ALERTS.bandwidth(52), ALERTS.gaveUp('market data', 'no data for 95 s'), ALERTS.recovered('market data'),
      ];
      const pick = which === 'all' ? samples : samples.filter((a) => a.key === which);
      if (!pick.length) throw new Error(`Unknown alert. Keys: ${samples.map((a) => a.key).join(', ')}, all`);
      let ok = 0;
      for (const a of pick) {
        const sent = await notify.send(`[TEST] ${a.title}`, `[TEST - nothing is wrong] ${a.message}`, a.level);
        console.log(`${sent ? 'sent    ' : 'NOT SENT'}  ${a.key.padEnd(20)} ${a.title}`);
        if (sent) ok++;
        await new Promise((r) => setTimeout(r, 1200)); // stay polite to the free ntfy server
      }
      console.log(`${ok}/${pick.length} delivered to ntfy.${ok < pick.length ? ' Set TRADEPRO_NTFY_TOPIC (see docs/OPERATIONS.md "Phone alerts").' : ' Check that each one arrived on your phone.'}`);
      if (ok < pick.length) process.exit(1);
      return;
    }
    default:
      console.log('Commands: keygen --out <file> | backup | verify | restore --to <dir> [--name <object>] | pull | probe [--restart] | alert gave-up <name> | alert-test [key|all]');
      process.exit(cmd ? 1 : 0);
  }
}
// -- probe -------------------------------------------------------------------
interface ProbeState { failures: number; budget: Budget; peerFailures: number; peerDown: boolean }
const PORT = Number(env.TRADEPRO_PORT) || 8787;

async function checkHttp(url: string, ms: number): Promise<string | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
    return r.ok ? null : `HTTP ${r.status}`;
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    if (err.name === 'TimeoutError') return `no answer within ${ms / 1000} s`;
    const c = err.cause?.code ?? err.cause?.message;
    return c === 'ECONNREFUSED' ? 'connection refused' : c === 'ENOTFOUND' ? 'address not found' : c ? `${err.message} (${c})` : err.message;
  }
}

/** The WebSocket server must accept a connection (it then closes unauthenticated sockets itself). */
function checkWs(ms: number): Promise<string | null> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { origin: `http://127.0.0.1:${PORT}` } });
    const t = setTimeout(() => { ws.terminate(); resolve(`WebSocket did not open within ${ms / 1000} s`); }, ms);
    ws.once('open', () => { clearTimeout(t); ws.close(); resolve(null); });
    ws.once('error', (e) => { clearTimeout(t); resolve(`WebSocket: ${e.message}`); });
  });
}

async function probe(restart: boolean) {
  const dir = env.TRADEPRO_PROBE_STATE ? path.resolve(env.TRADEPRO_PROBE_STATE) : path.join(DATA, 'ops', 'probe');
  const file = path.join(dir, 'probe.json');
  let st: ProbeState = { failures: 0, budget: freshBudget(), peerFailures: 0, peerDown: false };
  try { st = { ...st, ...JSON.parse(await fs.readFile(file, 'utf8')) }; } catch { /* first run */ }
  const alerter = new Alerter(dir, notify);
  const now = Date.now();

  const problem = (await checkHttp(`http://127.0.0.1:${PORT}/api/health`, 5000)) ?? (await checkWs(5000));
  if (!problem) {
    const was = st.budget.gaveUpAt !== null;
    st.failures = 0; st.budget = healthy(st.budget, now);
    if (was) await alerter.raise([ALERTS.recovered('the gateway')]);
    console.log('gateway ok');
  } else {
    st.failures++;
    console.warn(`gateway problem (${st.failures} in a row): ${problem}`);
    if (st.failures >= 2) {
      const r = decide(st.budget, now); st.budget = r.budget;
      if (r.decision === 'restart' && restart) {
        try { execFileSync('systemctl', ['restart', 'tradepro'], { timeout: 60_000 }); console.warn('restarted tradepro'); st.failures = 0; }
        catch (e) { console.error(`restart failed: ${(e as Error).message}`); }
      } else if (r.decision === 'restart') console.warn('would restart (run with --restart as root)');
      else if (r.decision === 'give-up') await alerter.raise([ALERTS.gaveUp('the gateway', problem)]);
    }
  }

  const peer = env.TRADEPRO_PEER_URL?.trim().replace(/\/$/, '');
  if (peer) {
    const name = env.TRADEPRO_PEER_NAME?.trim() || new URL(peer).hostname.split('.')[0];
    const p = await checkHttp(`${peer}/api/status`, 10_000);
    if (!p) {
      if (st.peerDown) await alerter.raise([ALERTS.recovered(name, 'being down')]);
      st.peerFailures = 0; st.peerDown = false;
      console.log(`peer ${name} ok`);
    } else {
      st.peerFailures++;
      console.warn(`peer ${name} problem (${st.peerFailures} in a row): ${p}`);
      // Three misses a minute apart before alerting: a deploy restart or a blip never pages you.
      if (st.peerFailures >= 3 && !st.peerDown) { st.peerDown = true; await alerter.raise([ALERTS.serverDown(name, `${p}, checked from ${host}`)]); }
    }
  }
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, JSON.stringify(st));
  if (problem) process.exitCode = 1;
}

main().catch((e) => { console.error(`[ops] ${(e as Error).message}`); process.exit(1); });
