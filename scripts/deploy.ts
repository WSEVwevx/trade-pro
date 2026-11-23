/**
 * Zero-downtime deploy to the two servers (the same steps GitHub Actions runs on every push to main).
 *
 *   npm run deploy                      checks, build, release, blue-green deploy, smoke tests, changelog
 *   npm run deploy -- --only a          one server (e.g. after `npm run infra -- recreate a`)
 *   npm run deploy -- --keygen          create the deploy-only SSH key (~/.ssh/tradepro_deploy)
 *   npm run deploy -- --plan            show what would happen, change nothing
 *   flags: --skip-checks (CI already ran them) · --wait-boot (new VM) · --release <file.tar.gz>
 *
 * Settings: deploy/infra/infra.json (public name, server names), or in CI the environment variables
 * TRADEPRO_PUBLIC_NAME, TRADEPRO_NODE_A, TRADEPRO_NODE_B.
 * System secrets (generated here and synced to both servers when they differ, never printed):
 *   ~/.tradepro/repl.key       replication key between the servers        (CI: TRADEPRO_REPL_KEY)
 *   ~/.tradepro/smoke.key      read-only sign-in for the smoke tests         (CI: TRADEPRO_SMOKE_KEY)
 *   ~/.tradepro/ntfy-topic     phone alert topic (subscribe to it in ntfy)  (CI: TRADEPRO_NTFY_TOPIC)
 *   ~/.tradepro/backup-par.url backup upload link (npm run infra -- backup-link) (CI: TRADEPRO_BACKUP_PAR)
 *   ~/.tradepro/backup-recipient.txt  public backup key                     (CI: TRADEPRO_BACKUP_RECIPIENT)
 *   ~/.tradepro-duckdns-token  your DuckDNS token (you create this file)     (CI: TRADEPRO_DUCKDNS_TOKEN)
 * Deploy key: ~/.ssh/tradepro_deploy (CI: TRADEPRO_DEPLOY_KEY). It can only run deploy/receiver.sh.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { Fail, KEY, ROOT, TP, die, health, log, notify, secretFile, secrets, secs, settings, sleep, ssh, type Health } from './remote';
import { budgetCheck, changelogEntry, deployPlan, describeDStep, rollbackPlan, type DStep, type DeployRole, type NodeId, type NodeView } from '../shared/ops/deploy';

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

// ── Local checks and the release package ───────────────────────────────────
function run(cmd: string, a: string[], what: string) {
  log(what);
  const r = spawnSync(cmd, a, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) die(`${what} failed`);
}
function assetSizes(): Record<string, number> {
  const dir = path.join(ROOT, 'dist/assets'), out: Record<string, number> = {};
  for (const f of readdirSync(dir)) if (/\.(js|css)$/.test(f)) out[f.replace(/-[A-Za-z0-9_-]{8}\./, '.')] = (out[f.replace(/-[A-Za-z0-9_-]{8}\./, '.')] ?? 0) + statSync(path.join(dir, f)).size;
  return out;
}
function checkBudget(update = false) {
  const file = path.join(ROOT, 'deploy/bundle-baseline.json');
  const now = assetSizes();
  if (update || !existsSync(file)) { writeFileSync(file, JSON.stringify(now, null, 2) + '\n'); log(`bundle baseline ${update ? 'updated' : 'recorded'}: ${Object.values(now).reduce((a, b) => a + b, 0)} bytes`); return; }
  const r = budgetCheck(JSON.parse(readFileSync(file, 'utf8')), now, 10);
  log(`bundle size ${r.total} bytes vs baseline ${r.base} (${r.growthPct >= 0 ? '+' : ''}${r.growthPct}%, budget +10%)`);
  if (!r.ok) die(`bundle grew ${r.growthPct}% (more than 10%). If intended, run: npm run deploy -- --update-budget  and commit deploy/bundle-baseline.json\n${r.lines.join('\n')}`);
}
function checks() {
  run('npm', ['run', 'typecheck'], 'typecheck');
  run('npm', ['test', '--', '--reporter=dot'], 'unit tests');
  run('npm', ['run', 'build'], 'build');
  run('npm', ['audit', '--omit=dev', '--audit-level=high'], 'security audit (production dependencies, high and critical)');
  checkBudget();
}
function pack(): { file: string; id: string } {
  const given = opt('--release');
  if (!given) run('node', ['scripts/pack-deploy.mjs'], 'pack the release');
  const file = given ? path.resolve(given) : path.join(ROOT, 'deploy-out/tradepro-deploy.tar.gz');
  const id = createHash('sha256').update(readFileSync(file)).digest('hex');
  log(`release ${id.slice(0, 12)} (sha256 of ${path.relative(ROOT, file)}, ${(statSync(file).size / 1e6).toFixed(1)} MB)`);
  return { file, id };
}

// ── Smoke test: the real HTTPS site, signed in read-only ────────────────────
async function smoke(base: string, key: string | null): Promise<void> {
  const get = (p: string, h: Record<string, string> = {}) => fetch(base + p, { headers: h, signal: AbortSignal.timeout(20_000) });
  const page = await get('/');
  if (page.status !== 200 || !(await page.text()).includes('<div id="root"')) die(`smoke ${base}: the app page did not load (HTTP ${page.status})`);
  const h = await get('/api/health'); if (h.status !== 200) die(`smoke ${base}: /api/health HTTP ${h.status}`);
  if (!key) { log(`smoke ${base}: page and health OK (no smoke key, sign-in not tested)`); return; }
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ smoke: key }), signal: AbortSignal.timeout(20_000) });
  const j = await login.json().catch(() => ({})) as { ok?: boolean; token?: string; reason?: string };
  if (!j.ok || !j.token) die(`smoke ${base}: read-only sign-in failed (${j.reason ?? login.status})`);
  const auth = { authorization: `Bearer ${j.token}`, origin: base };
  const jr = await get('/api/journal', auth); if (jr.status !== 200) die(`smoke ${base}: journal HTTP ${jr.status}`);
  const st = await get('/api/status'); if (st.status !== 200) die(`smoke ${base}: status HTTP ${st.status}`);
  // It must NOT be able to change anything.
  const w = await fetch(base + '/api/journal/entries', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"entries":[]}', signal: AbortSignal.timeout(20_000) });
  if (w.status !== 403 && w.status !== 503) die(`smoke ${base}: a read-only session was able to write (HTTP ${w.status})`);
  await fetch(base + '/api/logout', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
  // Browser check (Playwright) when available: the app renders, shows the journal and refuses a write.
  if (existsSync(path.join(ROOT, 'node_modules/@playwright/test')) && !flag('--no-browser')) {
    const r = spawnSync('npx', ['playwright', 'test', '--config', 'e2e/playwright.config.ts', 'e2e/smoke.spec.ts'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, SMOKE_URL: base, TRADEPRO_SMOKE_KEY: key } });
    if (r.status !== 0) die(`smoke ${base}: browser test failed`);
  }
  log(`smoke ${base}: app, health, read-only sign-in, journal read OK; writes refused`);
}

// ── Steps ───────────────────────────────────────────────────────────────────
async function waitRole(host: string, role: DeployRole, release: string | null, ms = 180_000) {
  const end = Date.now() + ms; let last: Health | null = null;
  while (Date.now() < end) {
    last = health(host);
    if (last && (last.role === role || (role === 'single' && last.role === 'primary')) && (!release || last.release === release)) return;
    await sleep(3000);
  }
  die(`${host} did not come back as ${role}${release ? ` on ${release.slice(0, 12)}` : ''} (last seen: ${last ? `${last.role} on ${last.release?.slice(0, 12) ?? last.version}` : 'no answer'})`);
}
async function exec(step: DStep, ctx: { hosts: Record<NodeId, string>; publicName: string; file: string; id: string; smokeKey: string | null; rollingBack: boolean }) {
  const host = (n: NodeId) => ctx.hosts[n];
  switch (step.kind) {
    case 'upload': log(ssh(host(step.node), `put ${ctx.id}`, readFileSync(ctx.file), 600_000)); return;
    case 'activate': ssh(host(step.node), `activate ${ctx.id}`, undefined, 900_000); return;
    case 'rollback': ssh(host(step.node), 'rollback', undefined, 900_000); return;
    case 'check': return waitRole(host(step.node), step.role, ctx.rollingBack ? null : ctx.id);
    case 'smoke': return smoke(`${process.env.TRADEPRO_URL_SCHEME || 'https'}://${step.target === 'public' ? ctx.publicName : host(step.target)}`, ctx.smokeKey);
    case 'switch': {
      if (health(host(step.to))?.role === 'primary') { log(`server ${step.to} is already primary`); return; }
      ssh(host(step.from), 'role standby', undefined, 60_000);
      return waitRole(host(step.to), 'primary', null, 60_000);
    }
  }
}

/** Send the settings that differ, then restart each changed server once: the standby first, then the primary (which hands over). */
async function syncSettings(hosts: Record<NodeId, string>, sec: Record<string, string | null>) {
  const changed: NodeId[] = [];
  for (const n of Object.keys(hosts) as NodeId[]) {
    try { ssh(hosts[n], 'current', undefined, 30_000); } catch { log(`server ${n}: no SSH answer, settings not checked`); continue; }
    for (const [k, v] of Object.entries(sec)) {
      if (!v) continue;
      const want = createHash('sha256').update(v).digest('hex');
      if (ssh(hosts[n], `secret-hash ${k}`, undefined, 30_000) === want) continue;
      ssh(hosts[n], `secret ${k}`, v + '\n', 60_000); log(`server ${n}: ${k} updated`);
      if (!changed.includes(n)) changed.push(n);
    }
  }
  const role = (n: NodeId) => health(hosts[n])?.role ?? null;
  const order = changed.map((n) => ({ n, r: role(n) })).sort((x, y) => Number(x.r === 'primary') - Number(y.r === 'primary'));
  for (const { n, r } of order) {
    ssh(hosts[n], 'apply', undefined, 120_000);
    if (r === null) continue; // not installed yet
    await waitAnswer(hosts[n]); log(`server ${n}: restarted with the new settings`);
  }
}
async function waitAnswer(host: string, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (health(host)) return; await sleep(3000); }
  die(`${host} did not answer again after a restart`);
}
/** A server with no release yet (its first deploy): install it before planning, so the plan sees a normal server. */
async function installNew(hosts: Record<NodeId, string>, rel: { file: string; id: string }, publicName: string) {
  const isNew = (n: NodeId) => { if (health(hosts[n])) return false; try { return ssh(hosts[n], 'current', undefined, 30_000) === 'none'; } catch { return false; } };
  const fresh = (Object.keys(hosts) as NodeId[]).filter(isNew);
  for (const n of fresh) {
    log(`server ${n} is new: installing ${rel.id.slice(0, 12)}`);
    ssh(hosts[n], `put ${rel.id}`, readFileSync(rel.file), 600_000);
    ssh(hosts[n], `activate ${rel.id}`, undefined, 900_000);
    await waitAnswer(hosts[n], 180_000);
  }
  if (!fresh.length) return;
  // Give the pair time to settle: with a password on one of them, that one becomes primary.
  for (let i = 0; i < 10; i++) { if ((Object.keys(hosts) as NodeId[]).some((n) => ['primary', 'single'].includes(health(hosts[n])?.role ?? ''))) return; await sleep(6000); }
  die(`The release is installed, but there is no password yet. Set it once on server a (you choose it, typing is hidden), then open https://${publicName}:\n`
    + `  ssh -t -i ~/.ssh/tradepro_admin ubuntu@${hosts.a ?? Object.values(hosts)[0]} "cd /opt/tradepro && sudo -u tradepro env TRADEPRO_DATA=/opt/tradepro/data node node_modules/tsx/dist/cli.mjs scripts/set-password.ts && sudo systemctl restart tradepro"`);
}

async function main() {
  if (flag('--keygen')) {
    if (existsSync(KEY)) { console.log(`${KEY} already exists (not replaced).`); }
    else { mkdirSync(path.dirname(KEY), { recursive: true }); execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'tradepro-deploy', '-f', KEY], { stdio: 'ignore' }); try { chmodSync(KEY, 0o600); } catch { /* windows */ } }
    console.log(`Deploy key: private ${KEY} (stays on this PC, never printed), public ${KEY}.pub.`);
    console.log('Servers built by "npm run infra" trust it automatically (forced command: deploy/receiver.sh only).');
    console.log('For GitHub Actions, run this yourself (GitHub CLI):');
    console.log(`  Get-Content "${KEY}" -Raw | gh secret set TRADEPRO_DEPLOY_KEY`);
    return;
  }
  if (flag('--update-budget')) { checkBudget(true); return; }
  if (flag('--budget')) { checkBudget(false); return; }
  if (opt('--smoke')) { await smoke(opt('--smoke')!.replace(/\/$/, ''), process.env.TRADEPRO_SMOKE_KEY || secretFile(path.join(TP, 'smoke.key'), false)); return; }
  if (!existsSync(KEY)) die(`No deploy key at ${KEY}. Run: npm run deploy -- --keygen`);
  const S = settings();
  const only = opt('--only') as NodeId | undefined;
  if (only && only !== 'a' && only !== 'b') die('--only takes a or b');
  const hosts = Object.fromEntries((['a', 'b'] as NodeId[]).filter((n) => S.nodes[n]).map((n) => [n, S.nodes[n]!])) as Record<NodeId, string>;
  if (!Object.keys(hosts).length) die('No server names: fill in nodeNames in deploy/infra/infra.json.');

  if (flag('--wait-boot') && only) {
    log(`waiting for ${hosts[only]} to finish its first boot (cloud-init)…`);
    const end = Date.now() + 15 * 60_000;
    for (;;) { try { ssh(hosts[only], 'wait-boot', undefined, 600_000); break; } catch (e) { if (Date.now() > end) throw e; await sleep(15_000); } }
  }
  if (!flag('--skip-checks') && !flag('--plan')) checks();
  const rel = flag('--plan') && !opt('--release') && existsSync(path.join(ROOT, 'deploy-out/tradepro-deploy.tar.gz')) ? (() => { const file = path.join(ROOT, 'deploy-out/tradepro-deploy.tar.gz'); return { file, id: createHash('sha256').update(readFileSync(file)).digest('hex') }; })() : pack();

  const look = (): NodeView[] => (Object.keys(hosts) as NodeId[]).map((n) => { const h = health(hosts[n]); return { node: n, reachable: !!h, role: h?.role ?? null, release: h?.release ?? null }; });
  const sec = secrets();
  if (!flag('--plan')) { await syncSettings(hosts, sec); if (!only) await installNew(hosts, rel, S.publicName); }
  // Settings may have restarted servers and swapped roles: plan from what is true now.
  let views = look();
  for (let i = 0; i < 20 && !flag('--plan') && (views.some((v) => v.role === 'fenced') || !views.some((v) => v.role === 'primary' || v.role === 'single')) && views.some((v) => v.reachable); i++) { await sleep(6000); views = look(); }
  for (const v of views) log(`server ${v.node} (${hosts[v.node]}): ${v.reachable ? `${v.role}, release ${v.release?.slice(0, 12) ?? 'none'}` : 'NOT ANSWERING'}`);
  // A brand-new server: no Trade Pro yet, but SSH works. Treat it as a standby to install.
  if (only) { const v = views.find((x) => x.node === only)!; if (!v.reachable) { try { ssh(hosts[only], 'current', undefined, 30_000); v.reachable = true; v.role = 'standby'; } catch { /* really down */ } } }
  const plan = deployPlan(views, rel.id, only);
  for (const w of plan.warnings) log(`note: ${w}`);
  if (plan.problems.length) die(plan.problems.join(' '));
  if (!plan.steps.length) { log('nothing to do'); return; }
  log(`plan (${plan.mode}):\n${plan.steps.map((s, i) => `   ${i + 1}. ${describeDStep(s)}`).join('\n')}`);
  if (flag('--plan')) return;

  const ctx = { hosts, publicName: S.publicName, file: rel.file, id: rel.id, smokeKey: sec.TRADEPRO_SMOKE_KEY, rollingBack: false };
  const done: DStep[] = [];
  for (const step of plan.steps) {
    log(`→ ${describeDStep(step)}`);
    try { await exec(step, ctx); done.push(step); }
    catch (e) {
      const why = (e as Error).message;
      log(`FAILED: ${why}`);
      const back = rollbackPlan(done, step);
      ctx.rollingBack = true;
      let rolled = true;
      for (const r of back) {
        log(`↩ ${describeDStep(r)}`);
        try { await exec(r, ctx); } catch (e2) { rolled = false; log(`rollback step failed: ${(e2 as Error).message}`); }
      }
      const users = done.some((s) => s.kind === 'switch') ? 'Users were switched back to the previous release.' : 'Users were never on the new release.';
      await notify('Trade Pro deploy failed', `Release ${rel.id.slice(0, 12)} failed at "${describeDStep(step)}": ${why.slice(0, 300)}. ${rolled ? `Rolled back. ${users}` : 'ROLLBACK INCOMPLETE: see docs/OPERATIONS.md "Deploy failed".'}`, true);
      die(`deploy failed at "${describeDStep(step)}": ${why}${rolled ? ' (rolled back)' : ' (ROLLBACK INCOMPLETE)'}`);
    }
  }
  // Changelog entry from the commits since the release the public site ran before.
  let commits: { hash: string; subject: string }[] = [];
  try {
    const lastFile = path.join(TP, 'last-deployed-commit');
    const since = process.env.TRADEPRO_PREV_COMMIT || (existsSync(lastFile) ? readFileSync(lastFile, 'utf8').trim() : '');
    const range = since ? [`${since}..HEAD`] : ['-n', '20'];
    commits = execFileSync('git', ['log', '--format=%H %s', ...range], { cwd: ROOT }).toString().trim().split('\n').filter(Boolean).map((l) => ({ hash: l.slice(0, 40), subject: l.slice(41) }));
    mkdirSync(TP, { recursive: true }); writeFileSync(lastFile, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim());
  } catch { /* not a git checkout */ }
  if (flag('--no-changelog')) { log(`DONE in ${secs()} s: release ${rel.id.slice(0, 12)}`); return; }
  const entry = changelogEntry(rel.id, new Date().toISOString().slice(0, 10), commits);
  const cl = path.join(ROOT, 'docs/CHANGELOG.md');
  const old = existsSync(cl) ? readFileSync(cl, 'utf8').replace(/^# Changelog\n+/, '') : '';
  writeFileSync(cl, `# Changelog\n\n${entry}\n${old}`);
  writeFileSync(path.join(ROOT, 'deploy-out/CHANGES.md'), entry);
  const took = Number(secs());
  log(`DONE in ${took} s: release ${rel.id.slice(0, 12)} live at https://${S.publicName}`);
  await notify('Trade Pro deployed', `Release ${rel.id.slice(0, 12)} is live (${took} s, ${plan.mode}).`, false);
}

main().catch((e) => { console.error(`[deploy] ${e instanceof Fail ? e.message : (e as Error).stack}`); process.exit(1); });
