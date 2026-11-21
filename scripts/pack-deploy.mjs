// Packs what the cloud server needs into deploy-out/tradepro-deploy.tar.gz (run via `npm run deploy:pack`).
// The client is built here, so the 1 GB server never has to run the build. Your data/ folder is NOT included:
// move the journal with Journal → Backup on this computer, then Backup → Restore on the website.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const items = ['dist', 'server', 'shared', 'scripts', 'deploy', 'package.json', 'package-lock.json', 'tsconfig.json'];
for (const i of items) if (!existsSync(path.join(root, i))) { console.error(`Missing ${i} — run "npm run build" first.`); process.exit(1); }
// Which code is in this package, for the /status page ("Running version"). Uncommitted changes are flagged.
const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
const commit = git('rev-parse', 'HEAD').stdout?.trim() || 'unknown';
const dirty = (git('status', '--porcelain').stdout ?? '').trim().length > 0;
writeFileSync(path.join(root, 'release.json'), JSON.stringify({ commit: dirty ? `${commit.slice(0, 7)}+local` : commit, builtAt: new Date().toISOString() }) + '\n');
items.push('release.json');
mkdirSync(path.join(root, 'deploy-out'), { recursive: true });
const out = path.join('deploy-out', 'tradepro-deploy.tar.gz');
const r = spawnSync('tar', ['-czf', out, ...items], { cwd: root, stdio: 'inherit' });
rmSync(path.join(root, 'release.json'), { force: true });
if (r.status !== 0) { console.error('tar failed'); process.exit(1); }
const mb = (statSync(path.join(root, out)).size / 1e6).toFixed(1);
console.log(`\nCreated ${out} (${mb} MB). Upload it to the server and follow docs/DEPLOY.md.`);
