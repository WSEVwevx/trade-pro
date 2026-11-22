/**
 * Nightly end-to-end suite against a server running the SIMULATED feed with a known test password
 * (the CI job starts one; never point this at production: it places paper trades and restores backups).
 *   E2E_URL=http://127.0.0.1:8880 E2E_PASSWORD=... npx playwright test -c e2e/playwright.config.ts e2e/full.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';

const BASE = (process.env.E2E_URL ?? '').replace(/\/$/, '');
const PASSWORD = process.env.E2E_PASSWORD ?? '';
test.describe.configure({ mode: 'serial' });
test.skip(!BASE || !PASSWORD, 'E2E_URL and E2E_PASSWORD are required');

let token = '';
const api = async (page: Page, p: string, data?: unknown) => {
  const h = { authorization: `Bearer ${token}`, origin: BASE };
  const r = data === undefined ? await page.request.get(BASE + p, { headers: h }) : await page.request.post(BASE + p, { headers: h, data });
  return r.json();
};
const fills = async (page: Page) => ((await api(page, '/api/journal/backup')).journal?.fills ?? (await api(page, '/api/journal/backup')).fills ?? []).length as number;

test('sign in with the password through the sign-in screen', async ({ page }) => {
  await page.goto(BASE + '/');
  await page.getByLabel('Gateway password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Journal & performance' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('SIMULATED DATA').first()).toBeVisible();
  token = (await page.evaluate(() => sessionStorage.getItem('kestrel.token'))) ?? '';
  expect(token).not.toBe('');
});

test('paper trade: order → fill → journal', async ({ page }) => {
  const before = await fills(page);
  await page.addInitScript((t) => sessionStorage.setItem('kestrel.token', t), token);
  await page.goto(BASE + '/');
  await expect(page.getByRole('button', { name: 'Journal & performance' })).toBeVisible({ timeout: 30_000 });
  const results = await page.evaluate(async (base) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
    const out: string[] = [];
    await new Promise((r) => { ws.onopen = r; });
    ws.send(JSON.stringify({ type: 'auth', token: sessionStorage.getItem('kestrel.token') }));
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === 'order.result') out.push(m.ok ? 'ok' : m.reason); };
    await new Promise((r) => setTimeout(r, 800));
    for (const side of [1, -1]) { ws.send(JSON.stringify({ type: 'order.place', reqId: side + 5, order: { account: 'PAPER-001', symbol: 'MNQ', side, qty: 1, type: 'market', tif: 'DAY' } })); await new Promise((r) => setTimeout(r, 2500)); }
    ws.close();
    return out;
  }, BASE);
  expect(results).toEqual(['ok', 'ok']);
  await expect.poll(() => fills(page), { timeout: 15_000 }).toBe(before + 2);
  await page.getByRole('button', { name: 'Journal & performance' }).click();
  await page.getByRole('button', { name: 'Trades', exact: true }).click();
  await expect(page.getByRole('cell', { name: /MNQ/ }).first()).toBeVisible({ timeout: 15_000 });
});

test('import a broker CSV', async ({ page }) => {
  const n = Date.now() % 1_000_000; // unique order numbers: re-imports of the same fills are skipped by design
  const csv = `Account,Status,Remarks,Buy/Sell,Qty To Fill,Symbol,Exchange,Qty Filled,Avg Fill Price,Limit Price,Order Number,Create Time,Update Time,Commission\n`
    + `E2E-1,Complete,,B,1,ESZ5,CME,1,6000.25,,${n},2025-11-05 09:30:00,2025-11-05 09:30:01,2.10\n`
    + `E2E-1,Complete,,S,1,ESZ5,CME,1,6003.25,,${n + 1},2025-11-05 09:45:00,2025-11-05 09:45:02,2.10\n`;
  const preview = await api(page, '/api/journal/import', { text: csv, file: 'e2e.csv', commit: false });
  expect(preview.ok, preview.reason).toBe(true);
  const before = await fills(page);
  const done = await api(page, '/api/journal/import', { text: csv, file: 'e2e.csv', commit: true });
  expect(done.ok, done.reason).toBe(true);
  expect(await fills(page)).toBe(before + 2);
});

test('backup, then restore it, and nothing changes', async ({ page }) => {
  const backup = await api(page, '/api/journal/backup');
  const n = await fills(page);
  const dry = await api(page, '/api/journal/restore', { backup, mode: 'replace', commit: false });
  expect(dry.ok, dry.reason).toBe(true);
  const r = await api(page, '/api/journal/restore', { backup, mode: 'replace', commit: true });
  expect(r.ok, r.reason).toBe(true);
  expect(await fills(page)).toBe(n);
});

test('coach review runs (rules engine when no model is configured)', async ({ page }) => {
  const s = await api(page, '/api/coach/status');
  expect(s.ok ?? true).toBeTruthy();
  const r = await api(page, '/api/coach/run', { kind: 'review' });
  expect(r.ok, r.reason).toBe(true);
  expect(typeof r.result?.engine).toBe('string');
  expect(r.result.output.sections.length).toBeGreaterThan(0);
});
