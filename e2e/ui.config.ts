import { defineConfig, devices } from '@playwright/test';

/** Interface tests on the synthetic journal: accessibility, keyboard, privacy and visual regression. No server needed. */
export default defineConfig({
  testDir: '.',
  testMatch: 'ui.spec.ts',
  timeout: 60_000,
  workers: 1,
  reporter: [['list']],
  outputDir: '../e2e-results',
  snapshotPathTemplate: '{testDir}/__screens__/{arg}{ext}',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' } },
  use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, baseURL: 'http://localhost:8872', reducedMotion: 'reduce' },
  webServer: { command: 'node node_modules/vite/bin/vite.js --port 8872 --strictPort', cwd: '..', port: 8872, reuseExistingServer: false, timeout: 60_000 },
});
