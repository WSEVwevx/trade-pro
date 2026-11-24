/**
 * Design screenshots: directions × pages × sizes × themes on the synthetic journal, plus one contact sheet per
 * direction and theme. Usage: tsx scripts/shots.ts <base-url> <out-dir> [dirs=a,b,c] [pages=today,review,trade,trades]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { buildTrades } from '../shared/journal/doc';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { synthJournal } from '../shared/synth/journal';

const [base = 'http://localhost:8871', out = 'docs/screenshots/phase3/round0', dirsArg = 'ledger', pagesArg = 'today,review,trade,trades'] = process.argv.slice(2);
const SIZES = [{ k: 'desk', w: 1440, h: 900 }, { k: 'wide', w: 1920, h: 1080 }, { k: 'tab', w: 834, h: 1112 }, { k: 'phone', w: 390, h: 844 }];
const THEMES = ['light', 'dark'] as const;
const s = synthJournal(), { trades } = buildTrades(s.doc, evidenceFrom(new BarStore(s.bars)));
const trade = [...trades].reverse().find((t) => t.path && t.held) ?? trades.at(-1)!;
const PAGES: Record<string, string> = { today: 'today', review: 'review', trade: `trade/${encodeURIComponent(trade.id)}`, trades: 'trades', inbox: 'inbox', plan: 'capture?tab=plan', import: 'capture?tab=import', bars: 'capture?tab=bars', statement: 'capture?tab=statement', queue: 'inbox?review=1', grade: 'review?grade=blind', mirror: 'review?view=mirror', comparisons: 'review?view=compare', lab: 'lab', letters: 'letters', compare: `trade/${encodeURIComponent(trade.id)}?vs=${encodeURIComponent(trades.filter((x) => x.id !== trade.id && x.symbol === trade.symbol && x.path).at(-1)!.id)}` };

mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const shots: { dir: string; theme: string; page: string; size: string; file: string }[] = [];
for (const dir of dirsArg.split(',')) for (const theme of THEMES) for (const size of SIZES) {
  const ctx = await browser.newContext({ viewport: { width: size.w, height: size.h }, colorScheme: theme, reducedMotion: 'reduce', deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  for (const p of pagesArg.split(',')) {
    await page.goto(`${base}/#/${PAGES[p]}${PAGES[p].includes('?') ? '&' : '?'}demo&theme=${theme}`);
    await page.waitForSelector('.phead h1', { timeout: 20_000 });
    await page.waitForTimeout(400);
    const file = path.join(out, `${dir}-${p}-${size.k}-${theme}.png`);
    await page.screenshot({ path: file, fullPage: false });
    shots.push({ dir, theme, page: p, size: size.k, file });
  }
  await ctx.close();
}
// Contact sheets: one per direction and theme, every page at every size.
for (const dir of dirsArg.split(',')) for (const theme of THEMES) {
  const mine = shots.filter((x) => x.dir === dir && x.theme === theme);
  const img = (f: string) => `data:image/png;base64,${readFileSync(f).toString('base64')}`;
  const rows = pagesArg.split(',').map((p) => `<div class="r">${SIZES.map((z) => { const x = mine.find((m) => m.page === p && m.size === z.k)!; return `<img src="${img(x.file)}" style="height:${z.k === 'phone' ? 420 : 330}px">`; }).join('')}</div>`).join('');
  const page = await browser.newPage({ viewport: { width: 2400, height: 1600 } });
  await page.setContent(`<style>body{margin:0;background:#888;font:14px sans-serif}.r{display:flex;gap:8px;padding:8px;align-items:flex-start}img{border:1px solid #333}</style><h3 style="margin:8px">${dir} ${theme}</h3>${rows}`);
  const sheet = path.join(out, `sheet-${dir}-${theme}.png`);
  await page.screenshot({ path: sheet, fullPage: true });
  await page.close();
}
await browser.close();
writeFileSync(path.join(out, 'index.json'), JSON.stringify({ trade: trade.id, shots: shots.map((x) => path.basename(x.file)) }, null, 1));
console.log(`${shots.length} screenshots in ${out}`);
