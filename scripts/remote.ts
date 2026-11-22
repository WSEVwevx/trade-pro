/** SSH to the servers' deploy receiver, settings and system secrets: shared by deploy.ts and chaos.ts. */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeployRole, NodeId } from '../shared/ops/deploy';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = os.homedir();
export const TP = path.join(HOME, '.tradepro');
export const KEY = process.env.TRADEPRO_DEPLOY_KEY_FILE || path.join(HOME, '.ssh/tradepro_deploy');
export class Fail extends Error {}
export const die = (s: string): never => { throw new Fail(s); };
const T0 = Date.now();
export const secs = () => ((Date.now() - T0) / 1000).toFixed(0);
export const log = (s: string) => console.log(`[${path.basename(process.argv[1] ?? 'tp', '.ts')} ${secs().padStart(4)}s] ${s}`);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Settings ────────────────────────────────────────────────────────────────
export function settings() {
  const f = path.join(ROOT, 'deploy/infra/infra.json');
  const j = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as { publicName: string; nodeNames: Record<NodeId, string> } : null;
  const publicName = process.env.TRADEPRO_PUBLIC_NAME || j?.publicName;
  const nodes: Record<NodeId, string | undefined> = { a: process.env.TRADEPRO_NODE_A || j?.nodeNames.a, b: process.env.TRADEPRO_NODE_B || j?.nodeNames.b };
  if (!publicName) die('No public name: fill in deploy/infra/infra.json (copy infra.example.json) or set TRADEPRO_PUBLIC_NAME.');
  return { publicName: publicName!, nodes };
}
export function secretFile(file: string, generate: boolean): string | null {
  if (existsSync(file)) return readFileSync(file, 'utf8').trim().split(/\r?\n/).pop()!.trim() || null;
  if (!generate) return null;
  mkdirSync(path.dirname(file), { recursive: true });
  const v = randomBytes(32).toString('base64url');
  writeFileSync(file, v + '\n', { mode: 0o600 });
  log(`created ${file} (not printed)`);
  return v;
}
export function secrets(): Record<string, string | null> {
  const e = process.env;
  return {
    TRADEPRO_REPL_KEY: e.TRADEPRO_REPL_KEY || secretFile(path.join(TP, 'repl.key'), !process.env.CI),
    TRADEPRO_SMOKE_KEY: e.TRADEPRO_SMOKE_KEY || secretFile(path.join(TP, 'smoke.key'), !process.env.CI),
    TRADEPRO_NTFY_TOPIC: e.TRADEPRO_NTFY_TOPIC || secretFile(path.join(TP, 'ntfy-topic'), false),
    TRADEPRO_BACKUP_PAR: e.TRADEPRO_BACKUP_PAR || secretFile(path.join(TP, 'backup-par.url'), false),
    TRADEPRO_BACKUP_RECIPIENT: e.TRADEPRO_BACKUP_RECIPIENT || secretFile(path.join(TP, 'backup-recipient.txt'), false),
    TRADEPRO_DUCKDNS_TOKEN: e.TRADEPRO_DUCKDNS_TOKEN || secretFile(path.join(HOME, '.tradepro-duckdns-token'), false),
  };
}

// ── Alerts (ntfy) ───────────────────────────────────────────────────────────
export async function notify(title: string, message: string, urgent: boolean) {
  const topic = process.env.TRADEPRO_NTFY_TOPIC || secretFile(path.join(TP, 'ntfy-topic'), false);
  if (!topic) return;
  await fetch(`${process.env.TRADEPRO_NTFY_SERVER || 'https://ntfy.sh'}/${topic}`, { method: 'POST', body: message, headers: { Title: title, Priority: urgent ? 'urgent' : 'default', Tags: urgent ? 'rotating_light' : 'rocket' }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
}

// ── SSH to the receiver (forced command: the "command" below is only a request it validates) ─────
export function ssh(host: string, command: string, input?: Buffer | string, timeoutMs = 120_000): string {
  mkdirSync(TP, { recursive: true });
  // CI passes the servers' host keys (TRADEPRO_KNOWN_HOSTS, copied from ~/.tradepro/known_hosts): then any
  // other key is refused. Locally, the first contact is trusted and remembered.
  const pinned = !!process.env.TRADEPRO_KNOWN_HOSTS;
  if (pinned && !existsSync(path.join(TP, 'known_hosts.pinned'))) { writeFileSync(path.join(TP, 'known_hosts'), process.env.TRADEPRO_KNOWN_HOSTS!.trim() + '\n'); writeFileSync(path.join(TP, 'known_hosts.pinned'), ''); }
  // TRADEPRO_SSH: a stand-in for ssh (the local two-server harness, scripts/fake-ssh.mjs). Never set in production.
  const fake = process.env.TRADEPRO_SSH;
  const r = spawnSync(fake ? process.execPath : 'ssh', [...(fake ? [fake] : []), '-i', KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', `StrictHostKeyChecking=${pinned ? 'yes' : 'accept-new'}`, '-o', `UserKnownHostsFile=${path.join(TP, 'known_hosts')}`, '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', `tpdeploy@${host}`, command],
    { input, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) die(`ssh ${host} ${command.split(' ')[0]}: ${r.error.message}`);
  const out = String(r.stdout ?? '').trim(), err = String(r.stderr ?? '').trim();
  if (r.status !== 0) die(`ssh ${host} ${command.split(' ')[0]} failed (exit ${r.status}): ${(err || out).split('\n').slice(-6).join(' | ')}`);
  return out;
}
export interface Health { role: DeployRole | null; release: string | null; version: string }
export function health(host: string): Health | null {
  try {
    const s = JSON.parse(ssh(host, 'health', undefined, 30_000)) as { server?: { role?: string }; deploy?: { release?: string; version?: string } };
    const r = String(s.server?.role ?? '');
    const role: DeployRole | null = r.startsWith('primary') ? 'primary' : r.startsWith('standby') ? 'standby' : r.startsWith('fenced') ? 'fenced' : r.startsWith('single') ? 'single' : null;
    return { role, release: s.deploy?.release ?? null, version: s.deploy?.version ?? '?' };
  } catch { return null; }
}

