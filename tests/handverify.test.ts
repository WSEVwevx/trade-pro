/**
 * Hand-verified trades. Every expected number below was worked out by hand from the fills (shown in the
 * comments), not by calling journal code, and is compared with what the journal derives.
 * Point values: NQ $20, ES $50, MNQ $2, MES $5. Default round-turn fees per contract: NQ/ES $4.50, MNQ/MES $1.24,
 * charged half per fill. Breakeven band = 1 tick × qty × tick value.
 */
import { describe, expect, it } from 'vitest';
import { buildTrades, emptyJournal, testify, type JournalDoc } from '../shared/journal/doc';
import { DEFAULT_FEES } from '../shared/journal/model';
import type { JFill } from '../shared/journal/model';
import { summarize } from '../shared/journal/metrics';
import { etTime } from '../shared/journal/spec';
import type { Side, Sym } from '../shared/types';

const MIN = 60_000;
const base = (n: number) => etTime(2026, 10, 16, 10 * 60) + n * 3_600_000; // Mon 16 Nov 2026, 10:00 ET + n hours
const fill = (id: string, account: string, symbol: Sym, side: Side, qty: number, price: number, t: number, commission?: number): JFill =>
  ({ id, account, symbol, contract: `${symbol}Z6`, side, qty, price, t, commission, source: 'imported', simulated: false });

const doc: JournalDoc = emptyJournal();
const F = doc.fills, S = doc.stops;
// 1. NQ long 1: 21000 → 21010 = +10 pt × $20 = $200; fees $4.50 → $195.50. Stop 20990 = 10 pt risk = $200 → R 0.9775.
F.push(fill('c1a', 'H1', 'NQ', 1, 1, 21000, base(1)), fill('c1b', 'H1', 'NQ', -1, 1, 21010, base(1) + 5 * MIN));
S.push({ account: 'H1', contract: 'NQZ6', t: base(1) + 1000, price: 20990 });
// 2. NQ short 1: 21000 → 21012.50 = −12.5 pt × $20 = −$250; −$4.50 → −$254.50. Stop 21010 = $200 risk → R −1.2725.
F.push(fill('c2a', 'H2', 'NQ', -1, 1, 21000, base(2)), fill('c2b', 'H2', 'NQ', 1, 1, 21012.5, base(2) + 5 * MIN));
S.push({ account: 'H2', contract: 'NQZ6', t: base(2), price: 21010 });
// 3. ES long 2: 6000.25 → 6003.75 = 3.5 pt × $50 × 2 = $350; fees 2 × $4.50 = $9 → $341. No stop → R none.
F.push(fill('c3a', 'H3', 'ES', 1, 2, 6000.25, base(3)), fill('c3b', 'H3', 'ES', -1, 2, 6003.75, base(3) + 5 * MIN));
// 4. MNQ short 3: 21050 → 21040.25 = 9.75 pt × $2 × 3 = $58.50; fees 3 × $1.24 = $3.72 → $54.78.
F.push(fill('c4a', 'H4', 'MNQ', -1, 3, 21050, base(4)), fill('c4b', 'H4', 'MNQ', 1, 3, 21040.25, base(4) + 5 * MIN));
// 5. MES long 4: 6010 → 6009.75 = −0.25 × $5 × 4 = −$5; fees $4.96 → −$9.96. Band 1 × 4 × $1.25 = $5 → a loss.
F.push(fill('c5a', 'H5', 'MES', 1, 4, 6010, base(5)), fill('c5b', 'H5', 'MES', -1, 4, 6009.75, base(5) + 5 * MIN));
// 6. NQ long 1: 21000 → 21000.25 = +$5; −$4.50 → +$0.50, inside the $5 band → breakeven.
F.push(fill('c6a', 'H6', 'NQ', 1, 1, 21000, base(6)), fill('c6b', 'H6', 'NQ', -1, 1, 21000.25, base(6) + 5 * MIN));
// 7. NQ scale-in: buy 1 @ 21000, buy 1 @ 20990, sell 2 @ 21005. Avg entry 20995. (42010 − 41990) × $20 = $400;
//    fees $2.25 + $2.25 + $4.50 = $9 → $391. qty 2, max position 2.
F.push(fill('c7a', 'H7', 'NQ', 1, 1, 21000, base(7)), fill('c7b', 'H7', 'NQ', 1, 1, 20990, base(7) + MIN), fill('c7c', 'H7', 'NQ', -1, 2, 21005, base(7) + 5 * MIN));
// 8. NQ scale-out short: sell 2 @ 21100, buy 1 @ 21090, buy 1 @ 21105. Exits sum 42195 vs entries 42200 → +5 × $20 = $100;
//    fees $4.50 + $2.25 + $2.25 = $9 → $91. Avg exit 21097.5 → 2.5 pt per contract.
F.push(fill('c8a', 'H8', 'NQ', -1, 2, 21100, base(8)), fill('c8b', 'H8', 'NQ', 1, 1, 21090, base(8) + MIN), fill('c8c', 'H8', 'NQ', 1, 1, 21105, base(8) + 2 * MIN));
// 9. ES flip: buy 1 @ 6000, sell 2 @ 6004 (closes the long, opens a short), buy 1 @ 6001.
//    Long: +4 × $50 = $200; fees $2.25 + half of the 2-lot sell's $4.50 = $4.50 → $195.50.
//    Short (id "#r"): 6004 → 6001 = +3 × $50 = $150; fees $2.25 + $2.25 → $145.50.
F.push(fill('c9a', 'H9', 'ES', 1, 1, 6000, base(9)), fill('c9b', 'H9', 'ES', -1, 2, 6004, base(9) + MIN), fill('c9c', 'H9', 'ES', 1, 1, 6001, base(9) + 2 * MIN));
// 10. MNQ long 1 with commission from the file ($0.85 a fill): 20 pt × $2 = $40 − $1.70 → $38.30.
F.push(fill('c10a', 'H10', 'MNQ', 1, 1, 21000, base(10), 0.85), fill('c10b', 'H10', 'MNQ', -1, 1, 21020, base(10) + MIN, 0.85));
// 11. NQ long Monday 19:00 ET → belongs to Tuesday's session (2026-11-17). +1 pt = $20 − $4.50 → $15.50.
const t11 = etTime(2026, 10, 16, 19 * 60);
F.push(fill('c11a', 'H11', 'NQ', 1, 1, 21000, t11), fill('c11b', 'H11', 'NQ', -1, 1, 21001, t11 + 30 * MIN));
// 12. NQ long Sunday 22 Nov 18:30 ET → Monday's session (2026-11-23). $15.50.
const t12 = etTime(2026, 10, 22, 18 * 60 + 30);
F.push(fill('c12a', 'H12', 'NQ', 1, 1, 21000, t12), fill('c12b', 'H12', 'NQ', -1, 1, 21001, t12 + 30 * MIN));
// 13. MES long Fri 30 Oct 2026 13:30 UTC = 09:30 EDT (before the clocks change) → 2026-10-30. +1 pt × $5 − $1.24 → $3.76 (band $1.25 → win).
F.push(fill('c13a', 'H13', 'MES', 1, 1, 6000, Date.UTC(2026, 9, 30, 13, 30)), fill('c13b', 'H13', 'MES', -1, 1, 6001, Date.UTC(2026, 9, 30, 13, 45)));
// 14. MES long Mon 2 Nov 2026 23:30 UTC = 18:30 EST (after the change) → Tuesday's session 2026-11-03. $3.76.
F.push(fill('c14a', 'H14', 'MES', 1, 1, 6000, Date.UTC(2026, 10, 2, 23, 30)), fill('c14b', 'H14', 'MES', -1, 1, 6001, Date.UTC(2026, 10, 2, 23, 45)));
// 15. NQ long, initial stop 20980 (20 pt = $400), later moved to 21000; exit 21000 → −$4.50 (breakeven band).
//     1R stays $400 → R −0.01125; one stop change recorded.
F.push(fill('c15a', 'H15', 'NQ', 1, 1, 21000, base(15)), fill('c15b', 'H15', 'NQ', -1, 1, 21000, base(15) + 5 * MIN));
S.push({ account: 'H15', contract: 'NQZ6', t: base(15) + 2000, price: 20980 }, { account: 'H15', contract: 'NQZ6', t: base(15) + MIN, price: 21000 });
// 16. NQ long with a "stop" above entry (21005) → not a protective stop: R none, flagged stop-wrong-side. $195.50.
F.push(fill('c16a', 'H16', 'NQ', 1, 1, 21000, base(16)), fill('c16b', 'H16', 'NQ', -1, 1, 21010, base(16) + 5 * MIN));
S.push({ account: 'H16', contract: 'NQZ6', t: base(16), price: 21005 });
// 17. NQ long, stop placed 15 s after entry (outside the 10 s window) → no initial stop: R none, no-stop. $195.50.
F.push(fill('c17a', 'H17', 'NQ', 1, 1, 21000, base(17)), fill('c17b', 'H17', 'NQ', -1, 1, 21010, base(17) + 5 * MIN));
S.push({ account: 'H17', contract: 'NQZ6', t: base(17) + 15_000, price: 20990 });
// 18. NQ long 2 tagged ORB with assumed risk 8 pt: 12 pt × $20 × 2 = $480 − $9 = $471; 1R = 8 × $20 × 2 = $320 → R 1.471875 (assumed).
F.push(fill('c18a', 'H18', 'NQ', 1, 2, 21000, base(18)), fill('c18b', 'H18', 'NQ', -1, 2, 21012, base(18) + 5 * MIN));
// 19. Two accounts on the same contract, interleaved, never mix:
//     A: buy 21000 → sell 21004 = $80 − $4.50 = $75.50.  B: sell 21002 → buy 21001 = $20 − $4.50 = $15.50.
F.push(fill('c19a', 'A', 'NQ', 1, 1, 21000, base(19)), fill('c19b', 'B', 'NQ', -1, 1, 21002, base(19) + MIN), fill('c19c', 'A', 'NQ', -1, 1, 21004, base(19) + 2 * MIN), fill('c19d', 'B', 'NQ', 1, 1, 21001, base(19) + 3 * MIN));
// 20. Account-specific fee ($3.00 round turn for NQ on account FEE): 3 pt × $20 = $60 − $3 → $57.
F.push(fill('c20a', 'FEE', 'NQ', 1, 1, 21000, base(20)), fill('c20b', 'FEE', 'NQ', -1, 1, 21003, base(20) + MIN));
const said = testify(doc, [{ subject: 'T:c18a', field: 'setup', value: 'ORB' }, { subject: 'settings', field: 'assumedRiskPoints', value: { ORB: 8 } }, { subject: 'settings', field: 'fees', value: { default: DEFAULT_FEES.default, byAccount: { FEE: { NQ: 3 } } } }], 1);

const { trades } = buildTrades(said);
const by = (id: string) => { const t = trades.find((x) => x.id === id); if (!t) throw new Error(`no trade ${id}`); return t; };

describe('20 hand-verified trades', () => {
  it('forms exactly the expected trades', () => expect(trades).toHaveLength(22));
  it.each([
    // id, side, qty, gross, costs, net, outcome
    ['T:c1a', 1, 1, 200, 4.5, 195.5, 'win'], ['T:c2a', -1, 1, -250, 4.5, -254.5, 'loss'], ['T:c3a', 1, 2, 350, 9, 341, 'win'],
    ['T:c4a', -1, 3, 58.5, 3.72, 54.78, 'win'], ['T:c5a', 1, 4, -5, 4.96, -9.96, 'loss'], ['T:c6a', 1, 1, 5, 4.5, 0.5, 'breakeven'],
    ['T:c7a', 1, 2, 400, 9, 391, 'win'], ['T:c8a', -1, 2, 100, 9, 91, 'win'], ['T:c9a', 1, 1, 200, 4.5, 195.5, 'win'], ['T:c9b#r', -1, 1, 150, 4.5, 145.5, 'win'],
    ['T:c10a', 1, 1, 40, 1.7, 38.3, 'win'], ['T:c11a', 1, 1, 20, 4.5, 15.5, 'win'], ['T:c12a', 1, 1, 20, 4.5, 15.5, 'win'],
    ['T:c13a', 1, 1, 5, 1.24, 3.76, 'win'], ['T:c14a', 1, 1, 5, 1.24, 3.76, 'win'], ['T:c15a', 1, 1, 0, 4.5, -4.5, 'breakeven'],
    ['T:c16a', 1, 1, 200, 4.5, 195.5, 'win'], ['T:c17a', 1, 1, 200, 4.5, 195.5, 'win'], ['T:c18a', 1, 2, 480, 9, 471, 'win'],
    ['T:c19a', 1, 1, 80, 4.5, 75.5, 'win'], ['T:c19b', -1, 1, 20, 4.5, 15.5, 'win'], ['T:c20a', 1, 1, 60, 3, 57, 'win'],
  ] as const)('%s', (id, side, qty, gross, costs, net, outcome) => {
    expect(by(id)).toMatchObject({ side, qty, gross, costs, net, outcome });
  });
  it('averages, points and position size', () => {
    expect(by('T:c7a')).toMatchObject({ entryAvg: 20995, exitAvg: 21005, maxPos: 2, points: 10 });
    expect(by('T:c8a')).toMatchObject({ entryAvg: 21100, exitAvg: 21097.5, maxPos: 2, points: 2.5, ticks: 10 });
    expect(by('T:c9b#r')).toMatchObject({ entryAvg: 6004, exitAvg: 6001, account: 'H9' });
    expect(by('T:c19b')).toMatchObject({ account: 'B', fillIds: ['c19b', 'c19d'] });
  });
  it('initial risk and R', () => {
    expect(by('T:c1a').risk).toMatchObject({ stop: 20990, riskPoints: 10, riskDollars: 200, source: 'stop' });
    expect(by('T:c1a').risk.r).toBeCloseTo(0.9775, 10);
    expect(by('T:c2a').risk.r).toBeCloseTo(-1.2725, 10);
    expect(by('T:c3a').risk).toMatchObject({ r: null, missing: 'no-stop' });
    expect(by('T:c15a').risk).toMatchObject({ stop: 20980, riskDollars: 400, stopChanges: [{ price: 21000 }] });
    expect(by('T:c15a').risk.r).toBeCloseTo(-0.01125, 10);
    expect(by('T:c16a').risk).toMatchObject({ r: null, missing: 'stop-wrong-side' });
    expect(by('T:c17a').risk).toMatchObject({ r: null, missing: 'no-stop' });
    expect(by('T:c18a').risk).toMatchObject({ source: 'assumed', riskDollars: 320 });
    expect(by('T:c18a').risk.r).toBeCloseTo(1.471875, 10);
  });
  it('trading dates across the evening session, Sunday open and the DST change', () => {
    expect(by('T:c1a').tradingDate).toBe('2026-11-16');
    expect(by('T:c11a').tradingDate).toBe('2026-11-17');
    expect(by('T:c12a').tradingDate).toBe('2026-11-23');
    expect(by('T:c13a').tradingDate).toBe('2026-10-30');
    expect(by('T:c14a').tradingDate).toBe('2026-11-03');
  });
  it('the summary adds up', () => {
    const s = summarize([...trades].sort((a, b) => a.exitTime - b.exitTime).map((t) => ({ net: t.net, r: t.risk.r, outcome: t.outcome, exitTime: t.exitTime, tradingDate: t.tradingDate, costs: t.costs, gross: t.gross })));
    // Σ net, by hand: 195.5 − 254.5 + 341 + 54.78 − 9.96 + 0.5 + 391 + 91 + 195.5 + 145.5 + 38.3 + 15.5 + 15.5
    //                 + 3.76 + 3.76 − 4.5 + 195.5 + 195.5 + 471 + 75.5 + 15.5 + 57 = 2232.64
    expect(s.net).toBeCloseTo(2232.64, 6);
    expect(s).toMatchObject({ n: 22, wins: 18, losses: 2, breakevens: 2 });
    expect(s.winRate!.value).toBeCloseTo(18 / 20, 10); // breakevens excluded
  });
});
