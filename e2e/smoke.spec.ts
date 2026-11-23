/**
 * Post-deploy smoke test on the real HTTPS site, signed in with the READ-ONLY smoke key: the journal loads and a
 * write is refused.
 *   SMOKE_URL=https://example.duckdns.org TRADEPRO_SMOKE_KEY=... npx playwright test -c e2e/playwright.config.ts e2e/smoke.spec.ts
 */
import { expect, test } from '@playwright/test';

const BASE = (process.env.SMOKE_URL ?? '').replace(/\/$/, '');
const KEY = process.env.TRADEPRO_SMOKE_KEY ?? '';

test('read-only smoke: the journal loads; writing is refused', async ({ page }) => {
  test.skip(!BASE || !KEY, 'SMOKE_URL and TRADEPRO_SMOKE_KEY are required');
  const r = await page.request.post(`${BASE}/api/login`, { data: { smoke: KEY }, headers: { origin: BASE } });
  const j = await r.json();
  expect(j.ok, j.reason).toBe(true);
  await page.addInitScript((t) => localStorage.setItem('tp.token', t), j.token as string);
  await page.goto(BASE + '/#/today');
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('body')).not.toContainText('could not be read');
  const w = await page.request.post(`${BASE}/api/journal/entries`, { data: { entries: [{ subject: 'day:2026-01-05', field: 'sessionNotes', value: 'smoke' }] }, headers: { origin: BASE, authorization: `Bearer ${j.token}` } });
  expect(w.status()).toBe(403);
});
