import { describe, expect, it } from 'vitest';
import type { Side } from '../shared/types';
import { etTime } from '../shared/journal/spec';
import type { JFill } from '../shared/journal/model';
import { buildTrades, emptyJournal, updateDay, upsertSetup, annotate, type JournalDoc } from '../shared/journal/schema';
import { facetsOf, facetValues } from '../shared/journal/facets';
import { summarize } from '../shared/journal/metrics';
import { applyFilters, NO_FILTERS } from '../src/views/journal/state';

const et = (date: string, hhmm: string) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number); return etTime(y, m - 1, d, h * 60 + mi); };

function docWith(trades: [string, string, Side, number, number][]): JournalDoc {
  const doc = emptyJournal();
  trades.forEach(([date, hhmm, side, entry, exit], i) => {
    const t = et(date, hhmm);
    const base = { account: 'A', symbol: 'NQ' as const, contract: 'NQZ6', qty: 1, commission: 0, source: 'paper' as const, simulated: true };
    doc.fills.push({ ...base, id: `F${i}a`, side, price: entry, t } as JFill, { ...base, id: `F${i}b`, side: (-side) as Side, price: exit, t: t + 60_000 } as JFill);
  });
  return doc;
}

describe('daily plan locking', () => {
  const open = et('2026-11-17', '09:30');
  it('a plan written before the open is not flagged', () => {
    const d = updateDay(emptyJournal(), '2026-11-17', { plan: { bias: 'long', levels: 'ONH', scenarios: '', maxLoss: 500 } }, open - 3_600_000, open);
    expect(d.days['2026-11-17']).toMatchObject({ planCreatedAt: open - 3_600_000, planEditedAfterOpen: null });
    expect(d.edits).toHaveLength(1);
    const d2 = updateDay(d, '2026-11-17', { plan: { bias: 'short', levels: 'ONH', scenarios: '', maxLoss: 500 } }, open + 60_000, open);
    expect(d2.days['2026-11-17'].planEditedAfterOpen).toBe(open + 60_000);
    expect(d2.days['2026-11-17'].planCreatedAt).toBe(open - 3_600_000);
    expect(d2.edits.at(-1)).toMatchObject({ tradeId: 'day:2026-11-17', field: 'plan' });
  });
  it('non-plan fields never trigger the lock flag; no-op edits are ignored', () => {
    const d = updateDay(emptyJournal(), '2026-11-17', { review: 'good day', rules: { 'No revenge': true } }, open + 3_600_000, open);
    expect(d.days['2026-11-17']).toMatchObject({ planEditedAfterOpen: null, review: 'good day', rules: { 'No revenge': true } });
    expect(updateDay(d, '2026-11-17', { review: 'good day' }, open + 7_200_000, open)).toBe(d);
  });
  it('setups are created, updated and deleted with history', () => {
    let d = upsertSetup(emptyJournal(), 'VWAP reclaim', { definition: 'x', criteria: ['a'] }, 1);
    d = upsertSetup(d, 'VWAP reclaim', { definition: 'y', criteria: [] }, 2);
    expect(d.setups['VWAP reclaim']).toMatchObject({ definition: 'y', createdAt: 1 });
    d = upsertSetup(d, 'VWAP reclaim', null, 3);
    expect(d.setups['VWAP reclaim']).toBeUndefined();
    expect(d.edits).toHaveLength(3);
  });
});

describe('facets', () => {
  it('sequence facets: trade number, previous outcome and day state per account and day', () => {
    const doc = docWith([
      ['2026-11-17', '10:00', 1, 100, 90],  // loss −200
      ['2026-11-17', '10:10', 1, 100, 95],  // loss −100
      ['2026-11-17', '10:20', 1, 100, 110], // win
      ['2026-11-18', '10:00', -1, 100, 99], // next day: first
    ]);
    const tr = buildTrades(doc);
    const { values } = facetsOf(tr);
    expect(values.map((v) => v.tradeNo)).toEqual(['1st', '2nd', '3rd', '1st']);
    expect(values.map((v) => v.after)).toEqual(['first of day', 'after loss', 'after 2+ losses', 'first of day']);
    expect(values.map((v) => v.dayState)).toEqual(['flat', 'down', 'down', 'flat']);
    expect(values[3]).toMatchObject({ side: 'short', session: 'Morning', setup: 'no setup', gap: 'n/a' }); // no context frozen → n/a, never guessed
  });
  it('filters by facet, tag, date and search', () => {
    let doc = docWith([['2026-11-17', '10:00', 1, 100, 110], ['2026-11-17', '12:00', -1, 100, 110], ['2026-11-18', '10:00', 1, 100, 101]]);
    const ids = buildTrades(doc).map((t) => t.id);
    doc = annotate(doc, ids[1], { tags: ['revenge'], notes: 'Chased the low' }, 1);
    const tr = buildTrades(doc), fx = facetsOf(tr);
    const run = (f: Partial<typeof NO_FILTERS>) => applyFilters(tr, fx.values, fx.tags, { ...NO_FILTERS, ...f }).map((i) => tr[i].id);
    expect(run({})).toEqual([...ids].reverse());
    expect(run({ facets: { side: ['long'] } })).toEqual([ids[2], ids[0]]);
    expect(run({ facets: { tag: ['revenge'] } })).toEqual([ids[1]]);
    expect(run({ from: '2026-11-18' })).toEqual([ids[2]]);
    expect(run({ search: 'chased' })).toEqual([ids[1]]);
    expect(facetValues('session', fx.values)).toEqual(['Morning', 'Lunch']);
  });
});

describe('performance budget (10,000 trades)', () => {
  it('builds, facets, filters and summarizes within budget', () => {
    const doc = emptyJournal();
    let t = et('2025-01-06', '10:00'), seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 10_000; i++) {
      const side: Side = rnd() > 0.5 ? 1 : -1, entry = 20000 + Math.round(rnd() * 400) / 4 * 1, exit = entry + Math.round((rnd() - 0.48) * 80) / 4;
      const base = { account: 'A', symbol: 'NQ' as const, contract: 'NQZ6', qty: 1 + Math.floor(rnd() * 3), commission: 2, source: 'paper' as const, simulated: true };
      doc.fills.push({ ...base, id: `F${i}a`, side, price: entry, t }, { ...base, id: `F${i}b`, side: (-side) as Side, price: exit, t: t + 120_000 });
      doc.stops.push({ account: 'A', contract: 'NQZ6', t: t + 1000, price: entry - side * 5 });
      t += 37 * 60_000;
    }
    const t0 = performance.now();
    const trades = buildTrades(doc);
    const t1 = performance.now();
    const fx = facetsOf(trades);
    const t2 = performance.now();
    const idx = applyFilters(trades, fx.values, fx.tags, { ...NO_FILTERS, facets: { side: ['long'], session: ['Morning', 'Lunch'] } });
    const t3 = performance.now();
    const s = summarize(idx.map((i) => trades[i]).map((x) => ({ net: x.net, r: x.risk.r, outcome: x.outcome, exitTime: x.exitTime, tradingDate: x.tradingDate, costs: x.costs, gross: x.gross })));
    const t4 = performance.now();
    console.log(`[perf] 10k trades: build ${(t1 - t0).toFixed(0)} ms (server, once per change) · facets ${(t2 - t1).toFixed(0)} ms · filter ${(t3 - t2).toFixed(1)} ms · summary+bootstrap ${(t4 - t3).toFixed(0)} ms`);
    expect(trades).toHaveLength(10_000);
    expect(s.n).toBe(idx.length);
    expect(t3 - t2).toBeLessThan(100); // filter budget
    expect(t4 - t3).toBeLessThan(300); // aggregate incl. 2,000-resample bootstrap
  });
});
