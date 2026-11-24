/** The interface on the synthetic journal: WCAG 2.2 AA (automated), the keyboard, privacy mode, Back, and visual regression. */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const open = async (page: Page, path: string, theme: 'light' | 'dark' = 'light') => {
  await page.goto(`/#/${path}${path.includes('?') ? '&' : '?'}demo&theme=${theme}`);
  await expect(page.locator('.phead h1')).toBeVisible({ timeout: 20_000 });
};
const firstTrade = async (page: Page) => { await open(page, 'trades'); await page.locator('.tr').first().click(); await expect(page).toHaveURL(/#\/trade\//); return page.url().split('#/')[1].split('?')[0]; };

for (const theme of ['light', 'dark'] as const) {
  test(`WCAG 2.2 AA, ${theme}`, async ({ page }) => {
    const trade = await firstTrade(page);
    for (const p of ['today', 'trades', 'review', trade, 'settings', 'lab', 'gallery', 'inbox', 'capture?tab=plan', 'capture?tab=import', 'capture?tab=bars', 'capture?tab=statement', 'inbox?review=1', 'review?grade=blind', 'review?view=mirror', 'review?view=compare', `${trade}?vs=${trade.slice(6)}`]) {
      if (p.includes('vs=')) { await open(page, trade, theme); await page.locator('.tw-cmp').first().click(); await expect(page.locator('.cmp-side')).toHaveCount(2); } else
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
  await expect(page.locator(".sec-story")).toContainText('Intent ticket');
  await expect(page.locator(".sec-story")).toContainText('10 min before entry');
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
  for (const p of ['today', 'inbox', 'capture?tab=plan', 'capture?tab=import', 'capture?tab=bars', 'capture?tab=statement', 'trades', 'review', 'lab', 'letters', 'settings', 'inbox?review=1', 'review?grade=blind', 'review?view=mirror', 'review?view=compare', 'trades/one', 'trades/compare']) {
    if (p === 'trades/one') { const tr = await firstTrade(page); await open(page, tr); }
    else if (p === 'trades/compare') { const tr = await firstTrade(page); await open(page, tr); await page.locator('.tw-cmp').first().click(); await expect(page.locator('.cmp-side')).toHaveCount(2); }
    else await open(page, p);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), p).toBeLessThanOrEqual(0);
  }
});

test('review queue: 20 trades by keyboard, keystrokes and time reported', async ({ page }) => {
  // Twenty sample trades, imported first (the mission's acceptance: imported, then reviewed by keyboard).
  const rows = Array.from({ length: 20 }, (_, i) => { const d = String(2 + (i % 14)).padStart(2, '0'), m = String(31 + i).padStart(2, '0'); return `NQZ6,-2,0,0.25,6${i}1,6${i}2,1,21000.25,2100${i % 9}.75,$1.00,11/${d}/2026 10:${m}:00,11/${d}/2026 10:${m}:30,30sec`; }).join('\n');
  await open(page, 'capture?tab=import');
  await dropFile(page, 'twenty.csv', PERF(rows));
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.getByRole('button', { name: 'Import 40 fills' }).click();
  await expect(page.locator('.ok')).toContainText('40 fills imported as 20 trades');
  await page.goto(page.url().replace(/#\/capture\?tab=import/, '#/inbox?review=1'));
  await expect(page.locator('#q-n')).toContainText('Trade 1 of ');
  const keys: number[] = [], ms: number[] = [];
  const SETUPS = ['Fade', 'Breakout', 'Pullback', 'Range', 'Fade'];
  for (let k = 0; k < 20; k++) {
    await expect(page.locator('#q-n')).toContainText(`Trade ${k + 1} of `);
    const t0 = Date.now(); let n = 0;
    const type = async (s: string) => { await page.keyboard.type(s); n += s.length; };
    const press = async (s: string) => { await page.keyboard.press(s); n += 1; };
    await press('Control+a'); await type(SETUPS[k % 5]);             // Setup (focused on arrival)
    await press('Tab'); await type('Saw it');                         // Why I took it
    await press('Tab'); await press('ArrowRight'); await press('Space'); // mistakes: one Tab stop, arrows inside
    await press('Tab'); await press('Space');                            // feelings: the first one
    await press('Control+Enter');                                     // save and next
    await expect(page.locator('.toast')).toContainText('reviewed');
    keys.push(n); ms.push(Date.now() - t0);
  }
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const report = { what: 'Scripted keyboard review of 20 synthetic trades in the review queue. A script is not a person: the keystroke count is what a person would type for these fields; the time is machine time, not human time.', trades: 20, keystrokes: { total: sum(keys), perTrade: sum(keys) / 20 }, ms: { total: sum(ms), perTradeMedian: [...ms].sort((a, b) => a - b)[10] }, fields: ['setup', 'reason', 'one mistake', 'one feeling', 'reviewed'] };
  writeFileSync('docs/evidence/phase4-keyboard-review.json', JSON.stringify(report, null, 2) + '\n');
  expect(sum(keys) / 20).toBeLessThan(22);
});

test('a missed trade from the M key shows on Today', async ({ page }) => {
  await open(page, 'today');
  await page.keyboard.press('m');
  const d = page.getByRole('dialog', { name: 'Capture' });
  await d.getByLabel('Time (ET)').fill('10:15');
  await d.getByLabel('Entry').fill('22500.25');
  await d.getByLabel('Why I did not take it').fill('Waited for a second push');
  await d.getByRole('button', { name: 'Keep it' }).click();
  await expect(page.locator('.sec-missed')).toContainText('Waited for a second push');
  await expect(page.locator('.sec-missed')).toContainText('22,500.25');
});

test('fills check: a broker file against the journal, fill by fill; a pasted table reads too', async ({ page }) => {
  await open(page, 'capture?tab=import');
  const rows = 'NQZ6,-2,0,0.25,8111,8222,1,21000.25,21010.75,$210.00,11/18/2026 09:31:05,11/18/2026 09:40:00,9min';
  await page.getByText('Or paste a table').click();
  await page.getByLabel('Pasted table').fill(PERF(rows).replace(/,/g, '\t'));
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.locator('.pv-head')).toContainText('Tradovate');
  await page.getByRole('button', { name: 'Import 2 fills' }).click();
  await open(page, 'capture?tab=statement');
  await page.locator('.fills-check .drop input[type=file]').setInputFiles({ name: 'broker.csv', mimeType: 'text/csv', buffer: Buffer.from(PERF(rows.replace('21010.75', '21011.00') + '\nNQZ6,-2,0,0.25,8333,8444,1,21001.00,21002.00,$20.00,11/18/2026 09:50:00,11/18/2026 09:55:00,5min')) });
  await page.getByRole('button', { name: 'Compare fills' }).click();
  await expect(page.locator('.fills-check .pv-head')).toContainText('4 fills · 1 match · 1 differ · 2 missing from the journal · 0 only in the journal');
});

test('a file that is not a table says what it is', async ({ page }) => {
  await open(page, 'capture?tab=import');
  await dropFile(page, 'export.csv', 'PK\u0003\u0004 not really a csv');
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.locator('.preview')).toContainText('Excel workbook');
});

test('a picture on a trade, with a mark', async ({ page }) => {
  const trade = await firstTrade(page);
  await open(page, trade);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAE0lEQVR4nGP8z8Dwn4EIwDiqEAD1/gP9dO3K6QAAAABJRU5ErkJggg==', 'base64');
  await page.locator('input[aria-label=Picture]').setInputFiles({ name: 'chart.png', mimeType: 'image/png', buffer: png });
  const d = page.getByRole('dialog', { name: 'Marks' });
  await d.getByLabel('Text for the next mark').fill('Failed here');
  const box = (await d.locator('.annot-stage svg').boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2); await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6); await page.mouse.up();
  await expect(d.locator('.marks')).toContainText('box: Failed here');
  await d.getByRole('button', { name: 'Save marks' }).click();
  await expect(page.locator('.thumb')).toHaveAttribute('aria-label', /1 mark/);
});

test('leakage: the blind grade page shows nothing from after the entry', async ({ page }) => {
  await open(page, 'review?grade=blind');
  const seen: { id: string; entry: number; text: string; last: number }[] = [];
  for (let k = 0; k < 6; k++) {
    const card = page.locator('.blind');
    await expect(card.locator('.pchart, .quiet').first()).toBeVisible();
    const id = (await card.getAttribute('data-trade'))!, entry = Number(await card.getAttribute('data-entry'));
    const last = Number((await card.locator('.pchart').getAttribute('data-last-bar').catch(() => null)) ?? 0);
    seen.push({ id, entry, last, text: await page.locator('main, .page').first().innerText() });
    await card.getByRole('button', { name: 'Skip' }).click();
  }
  expect(seen.filter((x) => x.last > 0).length).toBeGreaterThan(3);
  for (const x of seen) {
    expect(x.last + 60_000).toBeLessThanOrEqual(x.entry);   // no bar that was not complete at the entry
    expect(x.text).not.toMatch(/\$|\bR\b|Net|Out |exit|after exit|during the trade/);
    await open(page, `trade/${encodeURIComponent(x.id)}`);
    const net = (await page.locator('.fig.hero dd').innerText()).trim();
    const out = (await page.locator('.st-did .word').last().innerText()).match(/at ([\d,]+\.\d\d)/)?.[1];
    expect(x.text).not.toContain(net);
    const entryPx = (await page.locator('.st-did .word').first().innerText()).match(/at ([\d,]+\.\d\d)/)?.[1];
    // An exit at the stop or target known at the entry is not later information.
    if (out && out !== entryPx && !x.text.includes(`stop ${out}`) && !x.text.includes(`target ${out}`)) expect(x.text).not.toContain(out);
  }
});

test('grade blind with the keys, then the grade shows beside my consistency', async ({ page }) => {
  await open(page, 'review?grade=blind');
  const id = (await page.locator('.blind').getAttribute('data-trade'))!;
  await page.keyboard.press('4');
  await expect(page.getByRole('radio', { name: /4 Good/ })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#g-n')).toContainText('2 of');
  await open(page, `trade/${encodeURIComponent(id)}`);
  await expect(page.locator('.rev-form')).toContainText('Blind grade 4/5');
  await expect(page.locator('.rev-form')).toContainText('my consistency is unknown');
});

test('replay: keys and scrubber show only the past', async ({ page }) => {
  const trade = await firstTrade(page);
  await open(page, trade);
  const rp = page.locator('.replay');
  await rp.focus();
  await page.keyboard.press('Home');
  const at0 = await rp.locator('.rp-at').innerText();
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Shift+ArrowRight');
  const at1 = await rp.locator('.rp-at').innerText();
  const mins = (s: string) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  expect(mins(at1) - mins(at0)).toBe(12);
  expect(await rp.locator('.pc-fill').count()).toBe(0);           // an hour before the entry: no fills yet
  await page.keyboard.press('Space');
  await page.waitForTimeout(2000);
  await page.keyboard.press('Space');
  expect(mins(await rp.locator('.rp-at').innerText())).toBeGreaterThan(mins(at1));
  await page.keyboard.press('End');
  expect(await rp.locator('.pc-fill').count()).toBeGreaterThan(1);
});

test('compare two trades from the twins list', async ({ page }) => {
  const trade = await firstTrade(page);
  await open(page, trade);
  await page.locator('.tw-cmp').first().click();
  await expect(page).toHaveURL(/vs=/);
  await expect(page.locator('.phead h1')).toHaveText('Two trades, side by side');
  await expect(page.locator('.cmp-side')).toHaveCount(2);
  await expect(page.locator('.cmp-facts tbody tr').first()).toBeVisible();
});

test('mirror: luck, calibration, grades, say-vs-do, lessons and costs, each with its n', async ({ page }) => {
  await open(page, 'review?view=mirror');
  for (const h of ['Luck and skill, in R', 'How sure I said I was', 'Decisions against outcomes', 'What I said, against what I did', 'Lessons, and whether the mistake came back', 'What it cost']) await expect(page.getByRole('heading', { name: h })).toBeVisible();
  await expect(page.locator('.mirror')).toContainText('written after the entry and left out');
  await expect(page.locator('.mirror')).toContainText('not proof the lesson caused it');
  await page.locator('.saydo a').first().click();
  await expect(page).toHaveURL(/#\/trades\?.*ids=/);
  await expect(page.locator('.tr').first()).toBeVisible();
});

test('comparisons go in the ledger before they are shown', async ({ page }) => {
  await open(page, 'review?view=compare');
  const sub = page.locator('.phead');
  await expect(sub).toContainText(/(\d+) comparisons now, (\d+) ever made/);
  const [, now, ever] = (await sub.innerText()).match(/(\d+) comparisons now, (\d+) ever made/)!;
  expect(Number(ever)).toBeGreaterThanOrEqual(Number(now));
  for (const f of ['Index', 'Contract kind', 'RTH or ETH', 'Session']) await expect(page.getByRole('heading', { name: new RegExp(f) })).toBeVisible();
});

test('lab: the arm for the day, the answer with its interval, stop, then design and seal the next one from Review', async ({ page }) => {
  await open(page, 'lab');
  const arm = await page.locator('.arm').getAttribute('data-arm');
  expect(['do', 'control']).toContain(arm);
  await expect(page.locator('.lab-sentence')).toContainText(/pairs/);
  await expect(page.locator('.sec-answer .ebar')).toBeVisible();
  await expect(page.locator('.ld').first()).toBeVisible();
  // Today shows the same arm.
  await page.locator('.nav a', { hasText: 'Today' }).first().click().catch(() => page.goto(page.url().replace('#/lab', '#/today')));
  await expect(page).toHaveURL(/#\/today/);
  await expect(page.locator(`.trying[data-arm="${arm}"]`)).toBeVisible();
  // Answer a follow-up, then stop.
  await page.goto(page.url().replace(/#\/today[^]*/, '#/lab?demo&theme=light&from=revenge'));
  await expect(page.locator('.phead h1')).toHaveText('Wait for the close');
  const asks = await page.locator('.lab-ask li').count();
  if (asks) { const first = await page.locator('.lab-ask li').first().innerText(); await page.locator('.lab-ask li').first().getByRole('button').first().click(); await expect(page.locator('.lab-ask li').first()).not.toHaveText(first); await expect(page.locator('.sec-follow > p').first()).toContainText(/followed: \d+ of \d+/); }
  await page.getByText('Stop the experiment').click();
  await page.getByLabel('Why I am stopping').fill('Checking the stop');
  await page.getByRole('button', { name: 'Stop it' }).click();
  await expect(page.locator('.phead h1')).toHaveText('Lab');
  await expect(page.locator('.lab-past')).toContainText('Checking the stop');
  await expect(page.locator('.lab-from')).toContainText('From Review');
  await expect(page.getByLabel('Name')).toHaveValue('A pause after a loss');
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
  await page.getByRole('button', { name: 'Seal and start' }).click();
  await expect(page.locator('.phead h1')).toHaveText('A pause after a loss');
  await expect(page.locator('.sec-today-arm')).toContainText(/Not an experiment day\. The next is/);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('letters: ask the record, a refusal, a letter that names its trades, a reply kept', async ({ page }) => {
  await open(page, 'letters');
  await page.getByLabel('A question about my trades').fill('How many trades did I take on NQ last week?');
  await page.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.locator('.ask-text')).toContainText(/\d+ trades? \(NQ, last week/);
  await page.locator('.ask-a a').click();
  await expect(page).toHaveURL(/#\/trades\?.*ids=/);
  await page.goBack();
  await page.getByLabel('A question about my trades').fill('Should I buy NQ tomorrow?');
  await page.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.locator('.ask-refusal')).toContainText('not advice');
  await expect(page.locator('.lt-title')).toContainText('The week of');
  await expect(page.locator('.lt-lines a').first()).toBeVisible();
  await page.locator('.lt-list a', { hasText: 'Oct 26' }).click();
  await expect(page.locator('.lt-title')).toHaveText('The week of Oct 26');
  await page.getByLabel('My reply').fill('Fewer trades after eleven.');
  await page.getByRole('button', { name: 'Keep the reply' }).click();
  await expect(page.getByText('Kept; every version is in the record.')).toBeVisible();
  await expect(page.locator('.lt-list a[aria-current="page"]')).not.toHaveClass(/unread/);
});

for (const p of ['today', 'review', 'trades', 'gallery', 'inbox', 'capture?tab=plan']) for (const theme of ['light', 'dark'] as const) {
  test(`looks the same: ${p} ${theme}`, async ({ page }) => {
    await open(page, p, theme);
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot(`${p.replace(/\W+/g, '-')}-${theme}.png`, { fullPage: false });
  });
}
