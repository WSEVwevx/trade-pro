/** Mirror: known answers for calibration, luck, grades against outcomes, say-vs-do, lessons, costs and the ledger. */
import { describe, expect, it } from 'vitest';
import { notesOf, testify, emptyJournal, type Notes, type Trade } from '../shared/journal/doc';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { buildTrades } from '../shared/journal/doc';
import { journalNotes } from '../shared/journal/intent';
import { facetsOf } from '../shared/journal/facets';
import { synthJournal } from '../shared/synth/journal';
import { calibration, costOf, decisionOutcome, fees, lessons, luckSplit, mirrorCompare, sayVsDo } from '../shared/mirror/mirror';

const H = 3_600_000, D0 = Date.parse('2026-10-05T14:00:00Z');
/** A minimal trade: day k, hour h, R r. */
const tr = (id: string, k: number, h: number, r: number, o: Partial<Trade> = {}): Trade => {
  const day = new Date(D0 + k * 86_400_000).toISOString().slice(0, 10), entryTime = D0 + k * 86_400_000 + h * H;
  return { id, account: 'A', symbol: 'NQ', tradingDate: day, entryTime, exitTime: entryTime + 600_000, outcome: r > 0 ? 'win' : r < 0 ? 'loss' : 'breakeven', net: r * 100, gross: r * 100 + 4.5, costs: 4.5, qty: 1, maxPos: 1, risk: { source: 'stop', r, riskDollars: 100, stop: 1, stopChanges: [], riskPoints: 5, missing: null }, ...o } as unknown as Trade;
};
const said = (list: { subject: string; field: string; value: unknown; at: number }[]): Notes => {
  let d = emptyJournal();
  for (const e of [...list].sort((a, b) => a.at - b.at)) d = testify(d, [{ subject: e.subject, field: e.field, value: e.value }], e.at);
  return notesOf(d.testimony);
};

describe('calibration', () => {
  it('Brier score and over-confidence from confidence written before the entry; later ones are counted as late', () => {
    const ts = Array.from({ length: 20 }, (_, i) => tr(`t${i}`, i, 1, i < 10 ? 1 : -1));
    const n = said(ts.map((t, i) => ({ subject: t.id, field: 'confidence', value: 80, at: i === 19 ? t.exitTime + 1 : t.entryTime - 60_000 })));
    const c = calibration(ts, n);
    expect(c.n).toBe(19); expect(c.late).toBe(1);
    expect(c.winRate).toBeCloseTo(10 / 19);
    expect(c.brier).toBeCloseTo((10 * 0.04 + 9 * 0.64) / 19, 3);
    expect(c.overMean).toBeCloseTo(0.8 - 10 / 19, 6);
    expect(c.bins.map((b) => b.label)).toEqual(['80% or more']);
  });
});

describe('luck split and costs', () => {
  it('luck band is 1.96·sd·√n and the total is the sum', () => {
    const ts = Array.from({ length: 30 }, (_, i) => tr(`t${i}`, i, 1, i % 2 ? 1.5 : -1));
    const l = luckSplit(ts)!;
    expect(l.total).toBeCloseTo(15 * 1.5 - 15, 6);
    expect(l.luck).toBeCloseTo(1.96 * l.sd * Math.sqrt(30), 1);
    expect(l.edge!.lo).toBeLessThan(l.total); expect(l.edge!.hi).toBeGreaterThan(l.total);
  });
  it('a group that lost 1 R against a rest that made 1 R cost about 2 R a trade', () => {
    const ts = Array.from({ length: 40 }, (_, i) => tr(`t${i}`, i % 10, i, i < 10 ? -1 + (i % 3) * 0.01 : 1 + (i % 4) * 0.01));
    const c = costOf(ts.slice(0, 10).map((t) => t.id), ts)!;
    expect(c.n).toBe(10); expect(c.est).toBeCloseTo(-20.2, 0);
    expect(c.total.hi).toBeLessThan(0);
    expect(fees(ts)).toMatchObject({ total: 180, inR: 1.8 });
  });
});

describe('blind grades against outcomes', () => {
  it('splits good and poor decisions by outcome and lists the luck', () => {
    const ts = Array.from({ length: 12 }, (_, i) => tr(`t${i}`, i, 1, i % 3 ? 1 : -1));
    const n = said(ts.map((t, i) => ({ subject: `grade:${t.id}`, field: 'blind', value: { grade: i < 6 ? 5 : 1, stage: 'entry', ms: 1, why: '', seen: 'entry' }, at: t.entryTime + 1 })));
    const x = decisionOutcome(ts, n);
    expect(x.n).toBe(12);
    expect(x.cells).toEqual({ goodWin: 4, goodLoss: 2, poorWin: 4, poorLoss: 2 });
    expect(x.ids.goodLoss).toEqual(['t0', 't3']);
    expect(x.rows.find((r) => r.grade === 5)).toMatchObject({ n: 6, won: 4 });
  });
});

describe('say vs do', () => {
  it('counts days past my trade limit, trades after the loss limit, and days I ticked every rule anyway', () => {
    const ts = [tr('a', 0, 1, -1), tr('b', 0, 2, -1), tr('c', 0, 3, 1), tr('d', 1, 1, 1)];
    const n = said([
      { subject: 'settings', field: 'limits', value: { maxTrades: 2, maxLossDay: 150, maxContracts: 4, maxRisk: 0, cooldownMin: 0, lossesInRow: 2 }, at: D0 - H },
      { subject: `day:${ts[0].tradingDate}`, field: 'rules', value: { 'Stopped after two losses': true }, at: D0 + 8 * H },
    ]);
    const s = sayVsDo(ts, n), by = Object.fromEntries(s.limits.map((l) => [l.key, l]));
    expect(by.maxTrades).toMatchObject({ broke: 1, of: 2, ids: ['c'] });
    expect(by.maxLossDay).toMatchObject({ broke: 1, ids: ['c'] });
    expect(by.lossesInRow).toMatchObject({ broke: 1, ids: ['c'] });
    expect(by.maxContracts.broke).toBe(0);
    expect(s.ticked).toEqual({ days: 1, contradicted: [ts[0].tradingDate] });
  });
});

describe('lessons', () => {
  it('a mistake before and after the first lesson about it', () => {
    const ts = Array.from({ length: 20 }, (_, i) => tr(`t${i}`, i, 1, -1));
    const n = said([
      ...[0, 2, 4, 6, 8, 12].map((i) => ({ subject: ts[i].id, field: 'mistake', value: ['Moved stop'], at: ts[i].exitTime + 1 })),
      { subject: ts[8].id, field: 'lesson', value: 'Leave the stop where it is.', at: ts[9].entryTime - 1 },
    ]);
    const [l] = lessons(ts, n);
    expect(l).toMatchObject({ mistake: 'moved stop', nBefore: 9, nAfter: 11, idsAfter: ['t12'] });
    expect(l.before!.value).toBeCloseTo(5 / 9); expect(l.after!.value).toBeCloseTo(1 / 11);
  });
});

describe('comparisons through the ledger', () => {
  const s = synthJournal({ seed: 7 }), notes = journalNotes(s.doc), { trades } = buildTrades(s.doc, evidenceFrom(new BarStore(s.bars)), notes), rows = facetsOf(trades, notes);
  it('compares NQ/ES, micros, RTH/ETH, sessions, half hours and news, and counts every comparison ever made', () => {
    const a = mirrorCompare(trades, rows, []);
    const facets = new Set(a.compared.map((c) => c.facet));
    for (const f of ['root', 'kind', 'hours', 'session']) expect(facets).toContain(f);
    expect(a.ledger).toBe(a.keys.length);
    const b = mirrorCompare(trades, rows, ['R|old|one', 'R|old|two', ...a.keys]);
    expect(b.ledger).toBe(a.keys.length + 2);
    for (const c of b.compared) expect(c.e).toBe(a.compared.find((x) => x.key === c.key)!.e);
  });
  it('every comparison carries n, effect, interval, and the evidence against it', () => {
    for (const c of mirrorCompare(trades, rows, []).compared) { expect(c.n).toBeGreaterThanOrEqual(15); expect(c.interval.lo).toBeLessThanOrEqual(c.interval.hi); expect(c.against.length).toBeGreaterThan(10); }
  });
});

describe('the ledger correction alone', () => {
  it('redoing only e-BH for a longer ledger gives the same comparisons as computing them again', async () => {
    const { withLedger } = await import('../shared/mirror/mirror');
    const s = synthJournal({ seed: 7 }), notes = journalNotes(s.doc), { trades } = buildTrades(s.doc, evidenceFrom(new BarStore(s.bars)), notes), rows = facetsOf(trades, notes);
    const led = ['R|a|1', 'R|b|2', 'R|c|3', ...Array.from({ length: 300 }, (_, i) => `R|x|${i}`)];
    const a = withLedger(mirrorCompare(trades, rows, []), led), b = mirrorCompare(trades, rows, led);
    expect(a.ledger).toBe(b.ledger);
    expect(a.compared.map((c) => [c.key, c.finding])).toEqual(b.compared.map((c) => [c.key, c.finding]));
  });
});
