/** What the screens claim: every claim with n, effect, uncertainty, evidence against, its trades and a level; silence that says how strong it is. */
import { describe, expect, it } from 'vitest';
import { buildTrades, emptyJournal, notesOf, testify } from '../shared/journal/doc';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { bySource, claimsOf, completenessOf, daysBetween, toM, verdictOf } from '../shared/journal/review';
import { synthJournal } from '../shared/synth/journal';
import { et, fill } from './rig';

describe('synthetic journal', () => {
  it('is deterministic, labelled, and never real', () => {
    const a = synthJournal({ sessions: 20 }), b = synthJournal({ sessions: 20 });
    expect(JSON.stringify(a.doc)).toBe(JSON.stringify(b.doc));
    expect(a.label).toBe('SYNTHETIC');
    const { trades } = buildTrades(a.doc);
    expect(trades.length).toBeGreaterThan(10);
    expect(trades.every((t) => t.prov === 'synthetic')).toBe(true);
    expect(bySource(trades, 'real')).toEqual([]);
  });
});

describe('claims', () => {
  const s = synthJournal(), notes = notesOf(s.doc.testimony);
  const { trades } = buildTrades(s.doc, evidenceFrom(new BarStore(s.bars)), notes);
  const c = claimsOf(trades, notes);
  it('every claim carries n, a level, evidence against and its trades; never the word proven', () => {
    for (const x of c.claims) {
      expect(x.n).toBeGreaterThanOrEqual(0);
      expect(['EXPLORATORY', 'PRE-REGISTERED', 'REPLICATED']).toContain(x.level);
      expect(x.against.length).toBeGreaterThan(0);
      if (x.state === 'found') { expect(x.ids.length).toBeGreaterThan(0); expect(x.interval).not.toBeNull(); }
    }
    expect(JSON.stringify(c)).not.toMatch(/proven|guarantee/i);
  });
  it('silence says how often the check would have found something', () => {
    for (const x of c.claims.filter((y) => y.state === 'nothing')) expect(x.says).toMatch(/\d+%/);
  });
  it('the verdict uses only trades with a known stop and says how many more are needed', () => {
    expect(c.verdict.n).toBe(trades.filter((t) => t.risk.source === 'stop' || t.risk.source === 'typed').length);
    expect(c.verdict.sentence).toMatch(/R/);
    expect(c.verdict.withoutBest3!).toBeLessThan(c.verdict.meanR!);
  });
  it('with too few trades it says so', () => {
    expect(verdictOf([], new Set()).state).toBe('no-data');
  });
  it('maps setup from testimony and R only from a known stop', () => {
    let d = { ...emptyJournal(), fills: [fill('a', 1, 1, 21000, et('2026-11-17', '10:00')), fill('b', -1, 1, 21010, et('2026-11-17', '10:05'))] };
    d = testify(d, [{ subject: 'T:a', field: 'setup', value: 'ORB' }], et('2026-11-17', '11:00'));
    const n = notesOf(d.testimony), m = toM(buildTrades(d, undefined, n).trades, n);
    expect(m[0]).toMatchObject({ setup: 'ORB', r: null, risk: null, date: '2026-11-17' });
  });
});

describe('days and completeness', () => {
  it('a weekday with no trades and no word is unknown, not flat; closed days are closed', () => {
    let d = { ...emptyJournal(), fills: [fill('a', 1, 1, 21000, et('2026-11-23', '10:00')), fill('b', -1, 1, 21010, et('2026-11-23', '10:05'))] };
    d = testify(d, [{ subject: 'day:2026-11-24', field: 'noTrade', value: 'stood aside' }], et('2026-11-24', '17:00'));
    const n = notesOf(d.testimony), t = buildTrades(d, undefined, n).trades;
    const days = daysBetween(t, n, '2026-11-23', '2026-11-30', '2026-11-27');
    expect(days.map((x) => [x.date, x.state])).toEqual([['2026-11-23', 'traded'], ['2026-11-24', 'no-trade'], ['2026-11-25', 'unknown'], ['2026-11-26', 'closed'], ['2026-11-27', 'unknown'], ['2026-11-30', 'future']]);
    const c = completenessOf(t, n, days);
    expect(c.parts.find((p) => p.label.startsWith('Session days'))).toMatchObject({ have: 2, of: 4 });
    expect(c.limit).toBe('none');
  });
});
