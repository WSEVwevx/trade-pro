/** Twelve messy files: each one imports, or says exactly why not and what to do. */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { parseImport } from '../shared/journal/importer';
import { headerSig, importStep } from '../shared/journal/apply';
import { emptyJournal, notesOf } from '../shared/journal/doc';

const DIR = 'tests/fixtures/messy/';
const read = (f: string) => readFileSync(DIR + f, 'latin1').startsWith('PK') ? readFileSync(DIR + f, 'latin1') : readFileSync(DIR + f, 'utf8');
const NY = 'America/New_York';
type Want = { fills: number; first?: { price: number; iso: string }; skipped?: Record<string, number>; errors?: RegExp[]; says?: RegExp };
const WANT: Record<string, Want> = {
  '01-bom-crlf-tradovate-orders.csv': { fills: 2, first: { price: 21000, iso: '2026-11-04T14:35:00.000Z' }, skipped: { 'status “Canceled”': 1 } },
  '02-semicolon-decimal-comma-ninjatrader.csv': { fills: 2, first: { price: 21000.25, iso: '2026-11-05T20:31:00.000Z' }, says: /read as day\/month because the file writes numbers with decimal commas/ },
  '03-day-first-dates-tradingview.csv': { fills: 2, first: { price: 6000.25, iso: '2026-11-13T14:40:00.000Z' } },
  '04-totals-footer-tradovate-perf.csv': { fills: 2, skipped: { 'a totals row': 1 } },
  '05-quoted-commas-rithmic.csv': { fills: 2, first: { price: 6000.25, iso: '2026-11-05T14:30:01.000Z' } },
  '06-other-instruments-only.csv': { fills: 0, says: /No NQ, ES, MNQ or MES fills in this file: 2 rows are other markets/ },
  '07-empty.csv': { fills: 0, says: /^The file is empty\.$/ },
  '08-header-only.csv': { fills: 0, says: /column names but no rows/ },
  '09-web-page-saved-as-csv.csv': { fills: 0, says: /web page or XML saved from the browser/ },
  '10-excel-renamed.csv': { fills: 0, says: /Excel workbook/ },
  '11-unknown-columns.csv': { fills: 0, says: /Could not recognise this file’s columns/ },
  '12-broken-rows-ninjatrader.csv': { fills: 2, errors: [/^can’t read price “n\/a”$/, /^can’t read time “31\/31\/2026 10:05:00”$/] },
};

describe('messy files', () => {
  it('there are exactly the twelve fixtures', () => {
    expect(readdirSync(DIR).sort()).toEqual(Object.keys(WANT).sort());
  });
  for (const [f, w] of Object.entries(WANT)) it(f, () => {
    const p = parseImport(read(f), { tz: NY });
    expect(p.fills).toHaveLength(w.fills);
    if (w.first) { expect(p.fills[0].price).toBe(w.first.price); expect(new Date(p.fills[0].t).toISOString()).toBe(w.first.iso); }
    if (w.skipped) expect(p.skipped).toEqual(w.skipped);
    expect(p.errors.map((e) => e.issue)).toHaveLength(w.errors?.length ?? 0);
    w.errors?.forEach((re, i) => expect(p.errors[i].issue).toMatch(re));
    if (w.says) expect(p.warnings.some((x) => w.says!.test(x))).toBe(true);
    // Nothing imports silently wrong: no fills means a reason is given.
    if (!p.fills.length) expect(p.warnings.length).toBeGreaterThan(0);
  });
  it('errors name the file’s own line numbers', () => {
    expect(parseImport(read('12-broken-rows-ninjatrader.csv'), { tz: NY }).errors.map((e) => e.row)).toEqual([3, 4]);
  });
  it('a totals row is only a cell that says so, not an account named “Total…”', () => {
    const t = 'Account,Status,Remarks,Buy/Sell,Qty To Fill,Symbol,Exchange,Qty Filled,Avg Fill Price,Limit Price,Order Number,Create Time,Update Time,Commission\nTotal Trading LLC,Complete,,B,1,ESZ6,CME,1,6000.25,,77,2026-11-05 09:30:00,2026-11-05 09:30:01,2.10\n';
    expect(parseImport(t, { tz: NY }).fills).toHaveLength(1);
  });
  it('a hand mapping is saved with the import and reads the same columns next time', () => {
    const text = read('11-unknown-columns.csv'), mapping = { time: 'When', symbol: 'Market', side: 'Way', qty: 'Lots', price: 'Fill' };
    const first = importStep(emptyJournal(), text, { tz: NY, preset: 'custom', mapping, file: 'mine.csv' }, Date.parse('2026-11-07T00:00:00Z'));
    expect(first.plan.newFills).toBe(2);
    const n = notesOf(first.next!.testimony);
    expect((n.settings?.mappings?.v as Record<string, unknown>)[headerSig(['When', 'Market', 'Way', 'Lots', 'Fill'])]).toMatchObject({ mapping, preset: 'custom', name: 'mine.csv' });
    // Next time: no preset, no mapping; the saved one is used and said.
    const again = importStep(first.next!, text.replace('21012.25', '21014.25').replace('09:41', '09:42'), { tz: NY, file: 'mine2.csv' }, Date.parse('2026-11-08T00:00:00Z'));
    expect(again.plan.savedMapping).toBe(true);
    expect(again.plan.newFills).toBe(1);
  });
});
