import { defineConfig, devices } from '@playwright/test';

/** Phase 9: screen changes on the built app with about 10,000 synthetic trades (?demo=big). */
export default defineConfig({
  testDir: '.',
  testMatch: 'perf.spec.ts',
  timeout: 600_000,
  workers: 1,
  reporter: [['list']],
  outputDir: '../e2e-results',
  use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, baseURL: 'http://localhost:8873', reducedMotion: 'reduce' },
  webServer: { command: 'node node_modules/vite/bin/vite.js build && node node_modules/vite/bin/vite.js preview --port 8873 --strictPort', cwd: '..', port: 8873, reuseExistingServer: false, timeout: 180_000 },
});
