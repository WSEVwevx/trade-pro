/**
 * Post-deploy smoke test on the real HTTPS site, signed in with the READ-ONLY smoke key: the app loads,
 * connects, shows (labelled) market data and the journal, and an order is refused.
 *   SMOKE_URL=https://mytrades.duckdns.org TRADEPRO_SMOKE_KEY=... npx playwright test -c e2e/playwright.config.ts e2e/smoke.spec.ts
 */
import { expect, test } from '@playwright/test';

const BASE = (process.env.SMOKE_URL ?? '').replace(/\/$/, '');
const KEY = process.env.TRADEPRO_SMOKE_KEY ?? '';

test('read-only smoke: app, live data, journal; trading refused', async ({ page }) => {
  test.skip(!BASE || !KEY, 'SMOKE_URL and TRADEPRO_SMOKE_KEY are required');
  const r = await page.request.post(`${BASE}/api/login`, { data: { smoke: KEY }, headers: { origin: BASE } });
  const j = await r.json();
  expect(j.ok, j.reason).toBe(true);
  await page.addInitScript((t) => sessionStorage.setItem('kestrel.token', t), j.token as string);
  await page.goto(BASE + '/');
  await expect(page.getByRole('button', { name: 'Journal & performance' })).toBeVisible({ timeout: 30_000 });
  // The data-source chip is always shown and labelled (simulated, delayed or live).
  await expect(page.getByText(/SIMULATED DATA|DELAYED|LIVE/).first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Journal & performance' }).click();
  await expect(page.locator('body')).not.toContainText('Could not load');
  // A write through the WebSocket is refused for this session.
  const refused = await page.evaluate(async (base) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
    return new Promise<string>((resolve) => {
      ws.onopen = () => { ws.send(JSON.stringify({ type: 'auth', token: sessionStorage.getItem('kestrel.token') })); setTimeout(() => ws.send(JSON.stringify({ type: 'order.place', reqId: 1, order: { account: 'PAPER-001', symbol: 'MNQ', side: 1, qty: 1, type: 'market', tif: 'DAY' } })), 500); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === 'order.result') resolve(m.ok ? 'ACCEPTED' : String(m.reason)); };
      setTimeout(() => resolve('timeout'), 15_000);
    });
  }, BASE);
  expect(refused).toMatch(/Read-only/);
  await page.request.post(`${BASE}/api/logout`, { headers: { authorization: `Bearer ${j.token}`, origin: BASE }, data: {} });
});
