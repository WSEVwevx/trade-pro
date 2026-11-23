/** Capture: intent tickets join their trades and count as said before the entry; statements reconcile; the inbox lists only what makes the record true. */
import { describe, expect, it } from 'vitest';
import { buildTrades, emptyJournal, note, notesOf, solidR, stopLateness, testify, type JournalDoc } from '../shared/journal/doc';
import { intentsOf, journalNotes, matchIntents } from '../shared/journal/intent';
import { inboxOf, reconcile, statementsOf } from '../shared/journal/capture';
import { daysBetween } from '../shared/journal/review';
import { checkEntry } from '../shared/journal/validate';
import { et, fill } from './rig';

const D = '2026-11-17';
const ticket = (o: Record<string, unknown> = {}) => ({ symbol: 'NQ', side: 1, setup: 'Opening drive', reason: 'Held above the overnight high', stop: 20990, target: 21030, confidence: 70, ...o });
const day = (): JournalDoc => ({ ...emptyJournal(), fills: [fill('a', 1, 1, 21000, et(D, '10:00')), fill('b', -1, 1, 21010, et(D, '10:20'))] });

describe('intent tickets', () => {
  it('a ticket written before the entry joins the trade; its stop gives R known before the entry', () => {
    const d = testify(day(), [{ subject: 'intent:abcd1', field: 'ticket', value: ticket() }], et(D, '09:57'));
    const n = journalNotes(d), t = buildTrades(d, undefined, n).trades[0];
    expect(note(n, t.id, 'setup', '')).toBe('Opening drive');
    expect(n[t.id].setup.first).toBeLessThan(t.entryTime);
    expect(n[t.id].intent.v).toBe('intent:abcd1');
    expect(solidR(t)).toBeCloseTo(0.98, 2); // 10 points against a 10-point stop, less costs
    expect(stopLateness(t)).toBeLessThan(0);
  });
  it('does not join a trade on the other side, the other index, or more than 30 minutes later', () => {
    for (const [o, at] of [[{ side: -1 }, '09:57'], [{ symbol: 'ES' }, '09:57'], [{}, '09:25']] as const) {
      const d = testify(day(), [{ subject: 'intent:abcd1', field: 'ticket', value: ticket(o) }], et(D, at));
      expect(matchIntents(buildTrades(d).trades, intentsOf(notesOf(d.testimony))).unmatched).toHaveLength(1);
    }
  });
  it('a micro ticket can join the full-size trade of the same index; one ticket, one trade', () => {
    let d = day();
    d = { ...d, fills: [...d.fills, fill('c', 1, 1, 21000, et(D, '10:05')), fill('e', -1, 1, 21000, et(D, '10:06'))] };
    d = testify(d, [{ subject: 'intent:abcd1', field: 'ticket', value: ticket({ symbol: 'MNQ' }) }], et(D, '09:58'));
    const m = matchIntents(buildTrades(d).trades, intentsOf(notesOf(d.testimony)));
    expect([...m.byTrade.keys()]).toEqual(['T:a']);
  });
  it('a word written on the trade later wins, but the ticket stays the first version', () => {
    let d = testify(day(), [{ subject: 'intent:abcd1', field: 'ticket', value: ticket() }], et(D, '09:57'));
    d = testify(d, [{ subject: 'T:a', field: 'setup', value: 'Pullback' }], et(D, '15:00'));
    const c = journalNotes(d)['T:a'].setup;
    expect(c).toMatchObject({ v: 'Pullback', n: 2, first: et(D, '09:57') });
  });
  it('a withdrawn ticket joins nothing', () => {
    let d = testify(day(), [{ subject: 'intent:abcd1', field: 'ticket', value: ticket() }], et(D, '09:57'));
    d = testify(d, [{ subject: 'intent:abcd1', field: 'withdrawn', value: 'typed in error' }], et(D, '09:58'));
    expect(journalNotes(d)['T:a']).toBeUndefined();
  });
  it('validation: a ticket must name a known contract, a side and grid prices', () => {
    expect(checkEntry({ subject: 'intent:abcd1', field: 'ticket', value: ticket() })).not.toBeTypeOf('string');
    expect(checkEntry({ subject: 'intent:abcd1', field: 'ticket', value: ticket({ symbol: 'CL' }) })).toBeTypeOf('string');
    expect(checkEntry({ subject: 'intent:abcd1', field: 'ticket', value: ticket({ stop: 20990.1 }) })).toBeTypeOf('string');
    expect(checkEntry({ subject: 'intent:AB', field: 'ticket', value: ticket() })).toBeTypeOf('string');
  });
});

describe('statements', () => {
  it('match within $1.50 a contract, differ otherwise, and can be accepted with a reason', () => {
    let d = day(); // net 10 pt × $20 − 2 × 2.25 = 195.50
    d = testify(d, [{ subject: `day:${D}`, field: 'statement', value: { account: 'A', net: 195, fees: 4.5, contracts: 2, file: 'x' } }], et(D, '18:00'));
    let n = notesOf(d.testimony);
    expect(statementsOf(n)).toHaveLength(1);
    expect(reconcile(buildTrades(d).trades, n)[0]).toMatchObject({ state: 'match', diff: -0.5 });
    d = testify(d, [{ subject: `day:${D}`, field: 'statement', value: { account: 'A', net: 150, fees: 4.5, contracts: 2, file: 'x' } }], et(D, '18:01'));
    n = notesOf(d.testimony);
    expect(reconcile(buildTrades(d).trades, n)[0]).toMatchObject({ state: 'differs', diff: -45.5 });
    d = testify(d, [{ subject: `recon:${D}:A`, field: 'accepted', value: true }, { subject: `recon:${D}:A`, field: 'note', value: 'Data fee charged that day' }], et(D, '18:02'));
    expect(reconcile(buildTrades(d).trades, notesOf(d.testimony))[0]).toMatchObject({ state: 'accepted', why: 'Data fee charged that day' });
  });
  it('keeps one statement per account per day; the per-account form replaces an older per-day one', () => {
    let d = day();
    d = testify(d, [{ subject: `day:${D}`, field: 'statement', value: { account: 'A', net: 100, contracts: 2, file: 'old' } }], et(D, '18:00'));
    d = testify(d, [{ subject: `stmt:${D}:A`, field: 'statement', value: { account: 'A', net: 195, contracts: 2, file: 'typed' } }, { subject: `stmt:${D}:B`, field: 'statement', value: { account: 'B', net: 0, contracts: 0, file: 'typed' } }], et(D, '18:05'));
    const s = statementsOf(notesOf(d.testimony));
    expect(s.map((x) => [x.account, x.net])).toEqual([['A', 195], ['B', 0]]);
    expect(checkEntry({ subject: `stmt:${D}:A`, field: 'statement', value: { account: 'A', net: 'x', file: '' } })).toMatch(/net/);
  });
});

describe('inbox', () => {
  it('lists open positions, unknown days, missing stops, unreviewed trades, missing bars and the plan before the open; never money or trading more', () => {
    const d: JournalDoc = { ...day(), fills: [...day().fills, fill('x', 1, 2, 21000, et('2026-11-18', '10:00'))] };
    const n = notesOf(d.testimony), { trades, open } = buildTrades(d, undefined, n);
    const now = et('2026-11-20', '08:00');
    const items = inboxOf({ trades, notes: n, open, days: daysBetween(trades, n, '2026-11-16', '2026-11-20', '2026-11-20'), today: '2026-11-20', now, barDates: new Set() });
    expect(items.map((i) => i.key)).toEqual(['open:A|NQZ6', 'day:2026-11-20', 'day:2026-11-19', 'day:2026-11-16', 'nostop', 'review', 'bars', 'plan']);
    expect(JSON.stringify(items)).not.toMatch(/\$\d|profit|more trades|streak/i);
  });
});

describe('bars that do not hold the fills are not used', () => {
  const MIN = 60_000, t0 = Date.parse('2026-11-20T15:00:00Z');
  const bars = Array.from({ length: 30 }, (_, i) => ({ t: t0 + i * MIN, o: 20000, h: 20004, l: 19996, c: 20000, v: 10 }));
  it('fills inside the range agree; fills far away (wrong month, wrong market) do not', async () => {
    const { fillsAgree } = await import('../shared/journal/bars');
    expect(fillsAgree({ entryTime: t0 + 5 * MIN, exitTime: t0 + 10 * MIN, entryAvg: 20001, exitAvg: 20003.5 }, bars)).toBe(true);
    expect(fillsAgree({ entryTime: t0 + 5 * MIN, exitTime: t0 + 10 * MIN, entryAvg: 21000, exitAvg: 21020 }, bars)).toBe(false);
    expect(fillsAgree({ entryTime: t0 + 5 * MIN, exitTime: t0 + 10 * MIN, entryAvg: 20004.5, exitAvg: 20000 }, bars)).toBe(true);
    expect(fillsAgree({ entryTime: t0 + 5 * MIN, exitTime: t0 + 10 * MIN, entryAvg: 20005, exitAvg: 20000 }, bars)).toBe(false);
    // No bars near the fill: nothing to contradict it.
    expect(fillsAgree({ entryTime: t0 + 90 * MIN, exitTime: t0 + 95 * MIN, entryAvg: 1, exitAvg: 1 }, bars)).toBe(true);
  });
});
