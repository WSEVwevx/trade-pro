import { defineConfig, devices } from '@playwright/test';

/** Browser tests against a running Trade Pro: SMOKE_URL (deploy smoke) or E2E_URL (nightly suite). */
export default defineConfig({
  testDir: '.',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list'], ['html', { outputFolder: '../e2e-report', open: 'never' }]],
  outputDir: '../e2e-results',
  use: { ...devices['Desktop Chrome'], screenshot: 'only-on-failure', trace: 'retain-on-failure', video: 'off' },
});
