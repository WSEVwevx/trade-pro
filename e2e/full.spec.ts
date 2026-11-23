/**
 * Nightly end-to-end suite against a test server with a known test password (never production: it writes notes).
 *   E2E_URL=http://127.0.0.1:8880 E2E_PASSWORD=... npx playwright test -c e2e/playwright.config.ts e2e/full.spec.ts
 */
import { expect, test } from '@playwright/test';

const BASE = (process.env.E2E_URL ?? '').replace(/\/$/, '');
const PASSWORD = process.env.E2E_PASSWORD ?? '';
test.describe.configure({ mode: 'serial' });
test.skip(!BASE || !PASSWORD, 'E2E_URL and E2E_PASSWORD are required');

test('sign in, capture a note, and find it saved on the server', async ({ page }) => {
  await page.goto(BASE + '/');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible({ timeout: 30_000 });
  const token = await page.evaluate(() => localStorage.getItem('tp.token'));
  expect(token).toBeTruthy();
  const stamp = `e2e ${Date.now()}`;
  await page.keyboard.press('n');
  await page.getByLabel('Note').fill(stamp);
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible({ timeout: 10_000 });
  const today = await page.evaluate(async (t) => (await (await fetch('/api/journal', { headers: { authorization: `Bearer ${t}` } })).json()).at, token);
  const date = new Date(today - 5 * 3_600_000).toISOString().slice(0, 10);
  const h = await (await page.request.get(`${BASE}/api/journal/history?subject=day:${date}`, { headers: { authorization: `Bearer ${token}` } })).json();
  expect(JSON.stringify(h.entries)).toContain(stamp);
});
