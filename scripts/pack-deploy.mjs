// Packs what the cloud server needs into deploy-out/tradepro-deploy.tar.gz (run via `npm run deploy:pack`).
// The client is built here, so the 1 GB server never has to run the build. Your data/ folder is NOT included:
// move the journal with Journal → Backup on this computer, then Backup → Restore on the website.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const items = ['dist', 'server', 'shared', 'scripts', 'deploy', 'package.json', 'package-lock.json', 'tsconfig.json'];
for (const i of items) if (!existsSync(path.join(root, i))) { console.error(`Missing ${i} — run "npm run build" first.`); process.exit(1); }
mkdirSync(path.join(root, 'deploy-out'), { recursive: true });
const out = path.join('deploy-out', 'tradepro-deploy.tar.gz');
const r = spawnSync('tar', ['-czf', out, ...items], { cwd: root, stdio: 'inherit' });
if (r.status !== 0) { console.error('tar failed'); process.exit(1); }
const mb = (statSync(path.join(root, out)).size / 1e6).toFixed(1);
console.log(`\nCreated ${out} (${mb} MB). Upload it to the server and follow docs/DEPLOY.md.`);
