// Builds the public demo website into dist-site/: synthetic data only, no server, no service worker.
// Used by .github/workflows/pages.yml. Your journal never goes into this build: it has no way to read data/.
import { spawnSync } from 'node:child_process';

const r = spawnSync('npx', ['vite', 'build', '--outDir', 'dist-site', '--emptyOutDir'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, VITE_SITE: '1' },
});
process.exit(r.status ?? 1);
