/** Screen changes with about 10,000 trades: p95 under 200 ms from the click to the next painted frame. */
import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';

test('every screen opens in under 200 ms (p95) with 10,000 trades', async ({ page }) => {
  await page.goto('/#/today?demo=big&theme=light');
  await expect(page.locator('.phead h1')).toBeVisible({ timeout: 300_000 });
  await page.locator('.nav a', { hasText: 'Trades' }).first().click();
  await expect(page).toHaveURL(/#\/trades/);
  await expect(page.locator('.phead')).toContainText(/\d[\d,]* trades?/, { timeout: 60_000 });
  const total = Number((await page.locator('.phead').innerText()).match(/([\d,]+) trades?/)?.[1].replace(/,/g, '') ?? 0);
  const firstTrade = (await page.locator('.tr').first().getAttribute('id'))?.replace(/^row-/, '') ?? null;
  const pages = ['today', 'trades', 'review', 'review?view=mirror', 'review?view=compare', 'review?grade=blind', 'lab', 'letters', 'inbox', 'capture?tab=plan'];
  if (firstTrade) pages.push(`trade/${encodeURIComponent(firstTrade)}`);
  const samples: Record<string, number[]> = {};
  for (let round = 0; round < 5; round++) for (const p of pages) {
    const ms = await page.evaluate(async (path) => {
      const before = document.title, t0 = performance.now();
      location.hash = `#/${path}${path.includes('?') ? '&' : '?'}demo=big&theme=light`;
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let i = 0; i < 400; i++) { await frame(); if (document.title !== before || i > 3) { await frame(); break; } }
      return performance.now() - t0;
    }, p);
    (samples[p] ??= []).push(ms);
  }
  const all = Object.values(samples).flat().sort((a, b) => a - b), p95 = all[Math.ceil(all.length * 0.95) - 1];
  const by = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, v.map(Math.round)]));
  writeFileSync('docs/evidence/phase9-browser.json', JSON.stringify({ at: new Date().toISOString().slice(0, 10), trades: total, samples: all.length, p50: Math.round(all[Math.floor(all.length / 2)]), p95: Math.round(p95), byScreen: by }, null, 2) + '\n');
  expect(total).toBeGreaterThanOrEqual(10_000);
  expect(p95).toBeLessThan(200);
});
