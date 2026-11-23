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
    for (const p of ['today', 'trades', 'review', trade, 'settings', 'lab', 'gallery']) {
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

for (const p of ['today', 'review', 'trades', 'gallery']) for (const theme of ['light', 'dark'] as const) {
  test(`looks the same: ${p} ${theme}`, async ({ page }) => {
    await open(page, p, theme);
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot(`${p}-${theme}.png`, { fullPage: false });
  });
}
