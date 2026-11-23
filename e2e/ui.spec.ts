/** The interface on the synthetic journal: WCAG 2.2 AA (automated), the keyboard, privacy mode, Back, and visual regression. */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const open = async (page: Page, path: string, theme: 'light' | 'dark' = 'light') => {
  await page.goto(`/#/${path}${path.includes('?') ? '&' : '?'}demo&theme=${theme}`);
  await expect(page.locator('.phead h1')).toBeVisible({ timeout: 20_000 });
};
const firstTrade = async (page: Page) => { await open(page, 'trades'); await page.locator('.tr').first().click(); await expect(page).toHaveURL(/#\/trade\//); return page.url().split('#/')[1].split('?')[0]; };

for (const theme of ['light', 'dark'] as const) {
  test(`WCAG 2.2 AA, ${theme}`, async ({ page }) => {
    const trade = await firstTrade(page);
    for (const p of ['today', 'trades', 'review', trade, 'settings', 'lab', 'gallery', 'inbox', 'capture?tab=plan', 'capture?tab=import', 'capture?tab=bars', 'capture?tab=statement']) {
      await open(page, p, theme);
      const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      expect(r.violations.map((v) => `${p}: ${v.id} ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([]);
    }
  });
}

test('keyboard: Ctrl+K, ?, g-keys, table arrows and Enter, [ ] and Back', async ({ page }) => {
  await open(page, 'today');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('go to review');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/review/);
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: 'Keyboard' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('g'); await page.keyboard.press('r');
  await expect(page).toHaveURL(/#\/trades/);
  await page.getByRole('grid', { name: 'Trades' }).focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/trade\//);
  await expect(page.locator('.sec-chart')).toBeVisible();
  const at = page.url();
  await page.keyboard.press('[');
  await expect(page).not.toHaveURL(at);
  await page.goBack();
  await expect(page).toHaveURL(at);
  await page.goBack();
  await expect(page).toHaveURL(/#\/trades/);
});

test('privacy mode hides every dollar figure', async ({ page }) => {
  for (const p of ['today', 'trades', 'review']) {
    await open(page, p);
    if (!(await page.evaluate(() => document.documentElement.dataset.private === '1'))) await page.keyboard.press('p');
    await expect(page.locator('main')).not.toContainText('$');
  }
});

test('filters live in the URL', async ({ page }) => {
  await open(page, 'trades?outcome=loss');
  const n = await page.locator('.tr').count();
  expect(n).toBeGreaterThan(0);
  await expect(page.locator('.chip')).toContainText('loss');
  await page.locator('.chip').click();
  await expect(page).not.toHaveURL(/outcome=/);
});

test('capture saves with undo', async ({ page }) => {
  await open(page, 'today');
  await page.keyboard.press('n');
  await page.getByLabel('Note').fill('A note from the test');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.toast')).toContainText('Note saved');
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.toast')).toHaveCount(0);
});

// ── Phase 4: capture ────────────────────────────────────────────────────
const PERF = (rows: string) => `symbol,_priceFormat,_priceFormatType,_tickSize,buyFillId,sellFillId,qty,buyPrice,sellPrice,pnl,boughtTimestamp,soldTimestamp,duration\n${rows}\n`;
const dropFile = async (page: Page, name: string, text: string) => page.locator('.drop input[type=file]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });

test('import fills: preview, commit, undo, withdraw', async ({ page }) => {
  await open(page, 'capture?tab=import');
  await dropFile(page, 'Performance.csv', PERF('NQZ6,-2,0,0.25,9111,9222,1,21000.25,21010.75,$210.00,11/19/2026 09:31:05,11/19/2026 09:40:00,9min\nNQZ6,-2,0,0.25,9333,9444,2,21020.00,21015.00,$(200.00),11/19/2026 10:05:00,11/19/2026 10:01:30,3min'));
  await expect(page.locator('.drop')).toContainText('2 lines after the header');
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.locator('.pv-head')).toContainText('Tradovate');
  await expect(page.locator('.pv-head')).toContainText('4 new fills · 2 new trades');
  await page.getByRole('button', { name: 'Import 4 fills' }).click();
  await expect(page.locator('.ok')).toContainText('4 fills imported as 2 trades');
  await expect(page.locator('.imports li').first()).toContainText('Performance.csv');
  // The same file again adds nothing.
  await dropFile(page, 'Performance.csv', PERF('NQZ6,-2,0,0.25,9111,9222,1,21000.25,21010.75,$210.00,11/19/2026 09:31:05,11/19/2026 09:40:00,9min'));
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByRole('button', { name: 'Nothing new to import' })).toBeDisabled();
  await page.locator('.imports li').first().getByRole('button', { name: 'Withdraw' }).click();
  await expect(page.locator('.imports li').first()).toContainText('withdrawn');
  await expect(page.locator('.toast')).toHaveCount(0);
});

test('an intent ticket written before the trade joins it and gives it R', async ({ page }) => {
  await open(page, 'capture?tab=import');
  await page.keyboard.press('i');
  const d = page.getByRole('dialog', { name: 'Capture' });
  await d.getByLabel('Setup').fill('Late fade');
  await d.getByLabel('Stop').fill('21050.25');
  await d.getByLabel('Target').fill('21000');
  await expect(d.locator('.warn-t')).toContainText('the stop is below the target');
  await expect(d.getByRole('button', { name: 'Save ticket' })).toBeDisabled();
  await d.getByLabel('Stop').fill('20990.1');
  await expect(d.getByLabel('Stop')).toHaveAttribute('aria-invalid', 'true');
  await d.getByLabel('Stop').fill('20990');
  await d.getByLabel('Target').fill('21040');
  await d.getByRole('button', { name: 'Save ticket' }).click();
  await expect(page.locator('.toast')).toContainText('Intent ticket saved');
  await dropFile(page, 'late.csv', PERF('NQZ6,-2,0,0.25,7111,7222,1,21000.00,21020.00,$400.00,11/20/2026 16:40:00,11/20/2026 16:50:00,10min'));
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.getByRole('button', { name: 'Import 2 fills' }).click();
  await open(page, 'trades');
  await page.locator('.tr').first().click();
  await expect(page.locator('.figures')).toContainText('+1.98');
  await expect(page.locator('.figures')).toContainText('stop typed before entry');
  await expect(page.locator('.sec-words')).toContainText('Intent ticket');
  await expect(page.locator('.sec-words')).toContainText('10 min before entry');
  // The synthetic bars sit at another price: the page says so instead of measuring from them.
  await expect(page.locator('.sec-chart')).toContainText('do not contain these fills');
});

test('plan desk saves a version for the next session; statement check differs until accepted', async ({ page }) => {
  await open(page, 'capture?tab=plan');
  await expect(page.locator('#plan-h')).toContainText('Plan for');
  await page.getByRole('radio', { name: 'Long' }).click();
  await page.getByRole('button', { name: 'Save the plan' }).click();
  await expect(page.locator('.desk')).toContainText('version 1 written');
  await expect(page.getByRole('button', { name: 'Save a new version' })).toBeVisible();
  await open(page, 'capture?tab=statement');
  await page.getByLabel('Net after fees, in dollars').fill('(1,234.50)');
  await page.getByLabel('Contracts traded').fill('4');
  await page.getByRole('button', { name: 'Check this day' }).click();
  const row = page.locator('.recon tbody tr').first();
  await expect(row).toHaveClass(/differs/);
  await row.getByRole('textbox').fill('Platform fee charged that day');
  await row.getByRole('button', { name: 'Accept' }).click();
  await expect(page.locator('.recon tbody tr').first()).toHaveClass(/accepted/);
});

test('inbox: "I did not trade" clears the day, with undo', async ({ page }) => {
  await open(page, 'inbox');
  const first = page.locator('.ib').first();
  await expect(first).toContainText('nothing recorded');
  const n = await page.locator('.ib').count();
  await first.getByRole('button', { name: 'I did not trade' }).click();
  await expect(page.locator('.ib')).toHaveCount(n - 1);
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.ib')).toHaveCount(n);
});

test('no page scrolls sideways on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const p of ['today', 'inbox', 'capture?tab=plan', 'capture?tab=import', 'capture?tab=bars', 'capture?tab=statement', 'trades', 'review', 'lab', 'letters', 'settings']) {
    await open(page, p);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), p).toBeLessThanOrEqual(0);
  }
});

for (const p of ['today', 'review', 'trades', 'gallery', 'inbox', 'capture?tab=plan']) for (const theme of ['light', 'dark'] as const) {
  test(`looks the same: ${p} ${theme}`, async ({ page }) => {
    await open(page, p, theme);
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot(`${p.replace(/\W+/g, '-')}-${theme}.png`, { fullPage: false });
  });
}
