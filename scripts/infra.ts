/**
 * Trade Pro infrastructure on Oracle Cloud (Always Free).   npm run infra -- <command>
 *
 *   plan               Show what would change. Reads only.
 *   apply              Create or repair everything (network, ports 22/80/443, two VMs, backup bucket + expiry).
 *                      Idempotent: a second run reports "Nothing to change".
 *   status             List the servers with their public addresses.
 *   recreate <a|b> --yes   Terminate one server and build it again from scratch (cloud-init), then `apply`.
 *   backup-link        Create the backup upload link (read/write/list, no delete) and save it to
 *                      ~/.tradepro/backup-par.url (never printed). Prints the command that installs it.
 *
 * Needs the OCI CLI, set up once by you with `oci setup config` (it reads ~/.oci/config).
 * Settings: deploy/infra/infra.json (copy infra.example.json). Admin SSH key: ~/.ssh/tradepro_admin(.pub),
 * created here if missing; the private key is never printed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, converge, describeStep, instanceName, planInfra, type Actual, type Config, type NodeId, type Step } from '../shared/infra/plan';
import { health, secretFile, sleep, ssh } from './remote';
import { argsFor, ingressFrom, instancesFrom, lifecycleFrom, routeRulesFrom } from '../shared/infra/oci';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = os.homedir();
const [cmd = 'plan', ...rest] = process.argv.slice(2);
const log = (s: string) => console.log(s);
const die = (s: string): never => { console.error(`XX ${s}`); process.exit(1); };

// ── Settings ───────────────────────────────────────────────────────────────
interface Settings { compartment?: string; profile?: string; publicName: string; nodeNames: Record<NodeId, string>; sshPublicKey?: string }
const settingsFile = path.join(ROOT, 'deploy/infra/infra.json');
if (!existsSync(settingsFile)) die(`Missing ${path.relative(ROOT, settingsFile)}. Copy deploy/infra/infra.example.json to infra.json and fill in your DuckDNS names.`);
const S = JSON.parse(readFileSync(settingsFile, 'utf8')) as Settings;
const profile = S.profile || process.env.OCI_CLI_PROFILE || 'DEFAULT';
const ociCfg = readIni(path.join(HOME, '.oci/config'))[profile] ?? die(`~/.oci/config has no [${profile}] profile. Run: oci setup config`);
const tenancy = ociCfg.tenancy ?? die('~/.oci/config has no tenancy');
const region = ociCfg.region ?? die('~/.oci/config has no region');
const compartment = S.compartment || tenancy;
const cfg: Config = { region, compartment, compartmentIsTenancy: compartment === tenancy, nodes: ['a', 'b'] };

function readIni(file: string): Record<string, Record<string, string>> {
  if (!existsSync(file)) return {};
  const out: Record<string, Record<string, string>> = {}; let sec = '';
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*\[(.+)\]\s*$/); if (m) { sec = m[1]; out[sec] = {}; continue; }
    const kv = line.match(/^\s*([^#;=]+?)\s*=\s*(.*)$/); if (kv && sec) out[sec][kv[1]] = kv[2].trim();
  }
  return out;
}

// ── OCI CLI ────────────────────────────────────────────────────────────────
function oci(args: string[], { allow404 = false } = {}): Record<string, unknown> | null {
  const r = spawnSync('oci', [...args, '--profile', profile], { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 32 << 20 });
  if (r.error) die(`The OCI CLI is not installed or not on PATH (${r.error.message}). Install it: winget install Oracle.OCI-CLI`);
  if (r.status !== 0) {
    if (allow404 && /"status":\s*404|NotFound|NotAuthorizedOrNotFound/.test(r.stderr)) return null;
    die(`oci ${args.slice(0, 3).join(' ')} failed:\n${r.stderr.trim().split('\n').slice(-8).join('\n')}`);
  }
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}
const data = (x: Record<string, unknown> | null) => (x?.data ?? null) as never;
const C = ['--compartment-id', compartment];
let namespace = '';

async function read(): Promise<Actual> {
  namespace ||= String(data(oci(['os', 'ns', 'get'])));
  const vcn = (data(oci(['network', 'vcn', 'list', ...C, '--display-name', NAMES.vcn, '--all'])) as Record<string, string>[] ?? []).find((v) => v['lifecycle-state'] === 'AVAILABLE');
  const a: Actual = { vcn: null, igw: null, routeRules: [], ingress: [], subnet: null, instances: [], bucket: false, lifecycle: [], policyStatements: null, groupRule: null };
  if (vcn) {
    a.vcn = { id: vcn.id, defaultRouteTableId: vcn['default-route-table-id'], defaultSecurityListId: vcn['default-security-list-id'] };
    const igw = (data(oci(['network', 'internet-gateway', 'list', ...C, '--vcn-id', vcn.id, '--display-name', NAMES.igw])) as Record<string, string>[] ?? []).find((g) => g['lifecycle-state'] === 'AVAILABLE');
    if (igw) a.igw = { id: igw.id };
    a.routeRules = routeRulesFrom(data(oci(['network', 'route-table', 'get', '--rt-id', a.vcn.defaultRouteTableId])));
    a.ingress = ingressFrom(data(oci(['network', 'security-list', 'get', '--security-list-id', a.vcn.defaultSecurityListId])));
    const sub = (data(oci(['network', 'subnet', 'list', ...C, '--vcn-id', vcn.id, '--display-name', NAMES.subnet])) as Record<string, string>[] ?? []).find((x) => x['lifecycle-state'] === 'AVAILABLE');
    if (sub) a.subnet = { id: sub.id };
  }
  const list = (data(oci(['compute', 'instance', 'list', ...C, '--all'])) ?? []) as Record<string, unknown>[];
  const ips: Record<string, string | null> = {};
  for (const i of list) if (String(i['display-name']).startsWith('tradepro-') && i['lifecycle-state'] === 'RUNNING') {
    const v = (data(oci(['compute', 'instance', 'list-vnics', '--instance-id', String(i.id)])) ?? []) as Record<string, string>[];
    ips[String(i.id)] = v[0]?.['public-ip'] ?? null;
  }
  a.instances = instancesFrom(list, ips);
  a.bucket = oci(['os', 'bucket', 'get', '--namespace-name', namespace, '--bucket-name', NAMES.bucket], { allow404: true }) !== null;
  if (a.bucket) a.lifecycle = lifecycleFrom(data(oci(['os', 'object-lifecycle-policy', 'get', '--namespace-name', namespace, '--bucket-name', NAMES.bucket], { allow404: true })));
  const pol = (data(oci(['iam', 'policy', 'list', '--compartment-id', tenancy, '--name', NAMES.policy])) ?? []) as Record<string, unknown>[];
  a.policyStatements = pol[0] ? (pol[0].statements as string[]) : null;
  const grp = (data(oci(['iam', 'dynamic-group', 'list', '--compartment-id', tenancy, '--name', NAMES.group])) ?? []) as Record<string, unknown>[];
  a.groupRule = grp[0] ? String(grp[0]['matching-rule']) : null;
  return a;
}

// ── Keys and cloud-init ────────────────────────────────────────────────────
function adminKey(): string {
  const pub = S.sshPublicKey ? S.sshPublicKey.replace(/^~/, HOME) : path.join(HOME, '.ssh/tradepro_admin.pub');
  if (!existsSync(pub)) {
    if (S.sshPublicKey) die(`SSH public key ${pub} not found`);
    mkdirSync(path.dirname(pub), { recursive: true });
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'tradepro-admin', '-f', pub.replace(/\.pub$/, '')], { stdio: 'ignore' });
    log(`Created admin SSH key: private ${pub.replace(/\.pub$/, '')} (stays on this PC, never printed), public ${pub}`);
  }
  return pub;
}

function userData(node: NodeId): string {
  const deployPub = path.join(HOME, '.ssh/tradepro_deploy.pub');
  const tpl = readFileSync(path.join(ROOT, 'deploy/infra/cloud-init.yaml'), 'utf8')
    .replaceAll('{{NODE}}', node)
    .replaceAll('{{NODE_NAME}}', S.nodeNames[node])
    .replaceAll('{{PEER_NAME}}', S.nodeNames[node === 'a' ? 'b' : 'a'])
    .replaceAll('{{PUBLIC_NAME}}', S.publicName)
    .replaceAll('{{DEPLOY_KEY}}', existsSync(deployPub) ? readFileSync(deployPub, 'utf8').trim() : die(`Missing ${deployPub}. Create the deploy key first: npm run deploy -- --keygen`))
    .replaceAll('{{RECEIVER_B64}}', readFileSync(path.join(ROOT, 'deploy/receiver.sh')).toString('base64'));
  const out = path.join(os.tmpdir(), `tradepro-cloud-init-${node}.yaml`);
  writeFileSync(out, tpl);
  return out;
}

async function exec(step: Step) {
  let launch;
  if (step.kind === 'launch') {
    const ads = (data(oci(['iam', 'availability-domain', 'list', '--compartment-id', tenancy])) as Record<string, string>[]).map((d) => d.name);
    const img = (data(oci(['compute', 'image', 'list', ...C, '--operating-system', 'Canonical Ubuntu', '--operating-system-version', '24.04', '--shape', 'VM.Standard.E2.1.Micro', '--sort-by', 'TIMECREATED', '--sort-order', 'DESC', '--all'])) as Record<string, string>[])[0];
    if (!img) die('No Ubuntu 24.04 image for VM.Standard.E2.1.Micro in this region.');
    // The free micro shape exists in only some availability domains; try each until one has capacity.
    for (const ad of ads) {
      launch = { availabilityDomain: ad, imageId: img.id, sshKeyFile: adminKey(), userDataFile: userData(step.node) };
      const r = spawnSync('oci', [...argsFor(step, { compartment, tenancy, namespace }, launch)[0], '--profile', profile], { encoding: 'utf8', shell: process.platform === 'win32' });
      if (r.status === 0) return;
      log(`   ${ad}: ${/capacity|LimitExceeded|shape/i.test(r.stderr) ? 'no free capacity or shape not offered here' : r.stderr.trim().split('\n').pop()}`);
    }
    die(`Could not launch ${instanceName(step.node)} in any availability domain. Oracle often runs out of free capacity; run "npm run infra -- apply" again later.`);
  }
  if (step.kind === 'set-group' && step.exists) {
    const grp = (data(oci(['iam', 'dynamic-group', 'list', '--compartment-id', tenancy, '--name', NAMES.group])) ?? []) as Record<string, string>[];
    oci(['iam', 'dynamic-group', 'update', '--dynamic-group-id', grp[0].id, '--matching-rule', step.rule, '--force']); return;
  }
  if (step.kind === 'create-policy') {
    const pol = (data(oci(['iam', 'policy', 'list', '--compartment-id', tenancy, '--name', NAMES.policy])) ?? []) as Record<string, string>[];
    if (pol[0]) { oci(['iam', 'policy', 'update', '--policy-id', pol[0].id, '--statements', JSON.stringify(step.statements), '--version-date', '', '--force']); return; }
  }
  for (const a of argsFor(step, { compartment, tenancy, namespace }, launch)) oci(a);
}

// ── Commands ───────────────────────────────────────────────────────────────
async function main() {
  if (cmd === 'plan') {
    const p = planInfra(cfg, await read());
    if (p.problems.length) die(p.problems.join('\n'));
    log(p.steps.length ? `Next steps (apply runs them one at a time, re-reading after each):\n${p.steps.map((s) => `  - ${describeStep(s)}`).join('\n')}` : 'Nothing to change.');
  } else if (cmd === 'apply') {
    log(`Region ${region}, compartment ${compartment === tenancy ? 'root (tenancy)' : compartment}. Always Free shapes only.`);
    const r = await converge(cfg, { read, exec, log });
    if (r.problems.length) die(r.problems.join('\n'));
    log(r.ran.length ? `Done: ${r.ran.length} change${r.ran.length === 1 ? '' : 's'}.` : 'Nothing to change.');
    await status();
  } else if (cmd === 'status') await status();
  else if (cmd === 'recreate') {
    const node = rest[0] as NodeId;
    if (node !== 'a' && node !== 'b') die('Usage: npm run infra -- recreate <a|b> --yes');
    if (!rest.includes('--yes')) die(`This terminates ${instanceName(node)} and its boot disk. Its journal is copied on the other server (and in the backups). Add --yes to go ahead.`);
    const inst = (await read()).instances.find((i) => i.name === instanceName(node) && i.state !== 'TERMINATED');
    // Never destroy the only copy of the journal: the other server must hold it, and be the one writing it.
    if (inst) {
      const other: NodeId = node === 'a' ? 'b' : 'a';
      const mine = health(S.nodeNames[node]), theirs = health(S.nodeNames[other]);
      if (rest.includes('--no-data')) log('--no-data: assuming this server holds nothing worth keeping.');
      else if (theirs?.role === 'primary') log(`Server ${other} is primary and has the journal.`);
      else if (theirs?.role === 'standby' && mine?.role === 'primary') {
        log(`Server ${node} is primary: handing over to server ${other} first…`);
        ssh(S.nodeNames[node], 'role standby', undefined, 60_000);
        for (let i = 0; health(S.nodeNames[other])?.role !== 'primary'; i++) { if (i > 20) die(`Server ${other} did not become primary. Nothing was terminated.`); await sleep(3000); }
      } else die(`Server ${other} is ${theirs?.role ?? 'not answering'}, so server ${node} may hold the only copy of the journal. Nothing was terminated. Bring server ${other} back first (docs/OPERATIONS.md "Server down"), or add --no-data if there is nothing to keep.`);
    }
    if (inst) { log(`Terminating ${inst.name}…`); oci(['compute', 'instance', 'terminate', '--instance-id', inst.id, '--preserve-boot-volume', 'false', '--force', '--wait-for-state', 'TERMINATED']); }
    const r = await converge(cfg, { read, exec, log });
    if (r.problems.length) die(r.problems.join('\n'));
    await status();
    // The new VM has a new SSH host key: forget the old one (the deploy accepts the new one on first contact).
    try { execFileSync('ssh-keygen', ['-R', S.nodeNames[node], '-f', path.join(HOME, '.tradepro/known_hosts')], { stdio: 'ignore' }); } catch { /* none */ }
    log(`Installing Trade Pro on ${S.nodeNames[node]} (waits for the new VM to finish booting)…`);
    const r2 = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'scripts/deploy.ts'), '--only', node, '--wait-boot', '--skip-checks'], { stdio: 'inherit' });
    if (r2.status !== 0) die(`The deploy to ${node} failed (above). Fix it and run: npm run deploy -- --only ${node}`);
    log(`${instanceName(node)} rebuilt from scratch and serving: https://${S.nodeNames[node]}`);
  } else if (cmd === 'backup-link') {
    namespace ||= String(data(oci(['os', 'ns', 'get'])));
    const expires = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const r = data(oci(['os', 'preauth-request', 'create', '--namespace-name', namespace, '--bucket-name', NAMES.bucket, '--name', `${NAMES.par}-${Date.now()}`, '--access-type', 'AnyObjectReadWrite', '--bucket-listing-action', 'ListObjects', '--time-expires', expires])) as Record<string, string>;
    const url = r['full-path'] || `https://objectstorage.${region}.oraclecloud.com${r['access-uri']}`;
    const file = path.join(HOME, '.tradepro/backup-par.url');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, url + '\n', { mode: 0o600 });
    log(`Saved the backup upload link to ${file} (not printed: it is a credential). It expires ${expires.slice(0, 10)}.`);
    log('The next "npm run deploy" installs it on both servers (it is synced like the other system settings).');
  } else die(`Unknown command "${cmd}". Commands: plan, apply, status, recreate <a|b> --yes, backup-link`);
}

async function status() {
  const a = await read();
  const rows = a.instances.filter((i) => i.state !== 'TERMINATED');
  log(rows.length ? rows.map((i) => `  ${i.name}  ${i.state.padEnd(10)} ${i.publicIp ?? '-'}  → ${S.nodeNames[i.name.slice(-1) as NodeId] ?? ''}`).join('\n') : '  No Trade Pro servers.');
  const tok = path.join(HOME, '.tradepro-duckdns-token');
  const token = secretFile(tok, false);
  if (token) {
    for (const i of rows) if (i.publicIp) {
      const sub = S.nodeNames[i.name.slice(-1) as NodeId]?.replace(/\.duckdns\.org$/, '');
      if (!sub) continue;
      const res = await fetch(`https://www.duckdns.org/update?domains=${encodeURIComponent(sub)}&token=${encodeURIComponent(token)}&ip=${i.publicIp}`).then((r) => r.text()).catch((e) => String(e));
      log(`  DuckDNS ${sub} → ${i.publicIp}: ${res.trim() === 'OK' ? 'OK' : `failed (${res.trim().slice(0, 40)})`}`);
    }
  } else log(`  (Save your DuckDNS token in ${tok} and the server names are pointed at these addresses automatically.)`);
}

main().catch((e) => die((e as Error).message));
