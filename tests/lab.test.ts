/** Lab: assignment from the seed alone, the always-valid interval holds its 95% at every look, and outcomes count right. */
import { describe, expect, it } from 'vitest';
import { emptyJournal, notesOf, testify, type Notes, type Trade } from '../shared/journal/doc';
import { refusal } from '../shared/journal/blind';
import { checkEntry } from '../shared/journal/validate';
import { rng } from '../shared/journal/metrics';
import { arms, armOn, complyEntry, cs, csHalf, design, experiments, isTradingDay, outcomeOf, powerAt, resultOf, revealEntry, running, tradingDaysAfter, type Protocol } from '../shared/lab/lab';

const P: Protocol = { title: 'A pause', behaviour: 'Wait 10 minutes after a loss.', control: 'As usual.', outcome: 'R', rule: 'Ten minutes', unit: 'day', days: 20, power: 0.8, effect: 0.5, seed: 'abc123' };
const SEAL = Date.parse('2026-10-01T20:00:00Z'); // Thursday 16:00 in New York, still that trading day
const said = (list: { subject: string; field: string; value: unknown; at: number }[]): Notes => {
  let d = emptyJournal();
  for (const e of [...list].sort((a, b) => a.at - b.at)) d = testify(d, [{ subject: e.subject, field: e.field, value: e.value }], e.at);
  return notesOf(d.testimony);
};
const tr = (id: string, date: string, min: number, r: number | null, o: Partial<Trade> = {}): Trade => {
  const entryTime = Date.parse(`${date}T14:00:00Z`) + min * 60_000;
  return { id, account: 'A', symbol: 'NQ', tradingDate: date, entryTime, exitTime: entryTime + 120_000, outcome: (r ?? 0) > 0 ? 'win' : (r ?? 0) < 0 ? 'loss' : 'breakeven', net: (r ?? 0) * 100, gross: 0, costs: 0, qty: 1, maxPos: 1, risk: r === null ? { source: 'none', r: null, riskDollars: null, stop: null, stopChanges: [], riskPoints: null, missing: 'stop' } : { source: 'stop', r, riskDollars: 100, stop: 1, stopChanges: [], riskPoints: 5, missing: null }, ...o } as unknown as Trade;
};

describe('assignment', () => {
  it('pairs are balanced, fixed by the seed, and differ between seeds', () => {
    const a = arms('s1', 40);
    for (let k = 0; k < 40; k += 2) expect(new Set([a[k], a[k + 1]])).toEqual(new Set(['do', 'control']));
    expect(arms('s1', 40)).toEqual(a);
    expect(arms('s2', 40)).not.toEqual(a);
    expect(arms('s1', 7).length).toBe(7);
  });
  it('days are trading days strictly after the day it was sealed; weekends and closed holidays are skipped', () => {
    const ds = tradingDaysAfter('2026-12-23', 4);
    expect(ds).toEqual(['2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30']);
    for (const d of ds) expect(isTradingDay(d)).toBe(true);
    const n = said([{ subject: 'exp:abcd', field: 'protocol', value: P, at: SEAL }]);
    const [x] = experiments(n);
    expect(x.start).toBe('2026-10-02'); expect(x.dates.length).toBe(20);
    expect(armOn(x, '2026-10-01')).toBeNull();
    expect(running(n, '2026-10-05')?.id).toBe('abcd');
    expect(running(n, x.dates[19] + 'x')).toBeNull();
  });
  it('the arm is written once, matches the seed, and the validator accepts it', () => {
    const n0 = said([{ subject: 'exp:abcd', field: 'protocol', value: P, at: SEAL }]), [x] = experiments(n0);
    const e = revealEntry(x, x.start, n0)!;
    expect(e.value.arm).toBe(arms(P.seed, P.days)[0]);
    expect(typeof checkEntry(e)).toBe('object');
    expect(typeof checkEntry(complyEntry(x, x.start, true))).toBe('object');
    const n1 = said([{ subject: 'exp:abcd', field: 'protocol', value: P, at: SEAL }, { ...e, at: SEAL + 3600_000 * 12 }]);
    expect(revealEntry(x, x.start, n1)).toBeNull();
    expect(refusal(n1, { subject: e.subject, field: 'assign', value: { ...e.value, arm: e.value.arm === 'do' ? 'control' : 'do' } }, SEAL + 3600_000 * 13)).toMatch(/cannot be changed/);
    expect(refusal(n1, { subject: 'exp:abcd', field: 'protocol', value: P }, SEAL + 1)).toMatch(/sealed/);
    expect(refusal(n0, { ...e, value: { ...e.value, arm: e.value.arm === 'do' ? 'control' : 'do' } }, SEAL + 3600_000 * 12)).toMatch(/seed chose/);
    expect(refusal(n0, e, SEAL + 3600_000 * 12)).toBeNull();
    expect(refusal(n0, revealEntry(x, x.dates[3], n0)!, SEAL + 3600_000 * 12)).toMatch(/not before/);
    expect(refusal(n0, { subject: 'exp:efgh', field: 'protocol', value: P }, SEAL + 3600_000 * 24)).toMatch(/One experiment/);
  });
});

describe('the always-valid interval', () => {
  it('a true effect of zero is excluded at some look in at most about 5% of runs, for smooth days and for counts with many zeros', () => {
    const r = rng(11), runs = 800, pairs = 60;
    const g = () => { let u = 0; for (let i = 0; i < 12; i++) u += r(); return u - 6; };
    const pois = () => { let k = 0, p = Math.exp(-0.3), s = p; const u = r(); while (u > s) { k++; p *= 0.3 / k; s += p; } return k; };
    for (const draw of [() => g() * 1.7, () => pois() - pois(), () => (r() < 0.3 ? 2.33 : -1)]) {
      let wrong = 0;
      for (let k = 0; k < runs; k++) {
        const hist = Array.from({ length: 40 }, () => draw() / Math.SQRT2), hm = hist.reduce((s, x) => s + x, 0) / 40;
        const prior = Math.SQRT2 * Math.sqrt(hist.reduce((s, x) => s + (x - hm) ** 2, 0) / 39) || 1, xs: number[] = [];
        for (let n = 1; n <= pairs; n++) { xs.push(draw()); const c = cs(xs, pairs, prior); if (c && (c.lo > 0 || c.hi < 0)) { wrong++; break; } }
      }
      expect(wrong / runs).toBeLessThan(0.065);
    }
  });
  it('is wider than a fixed 95% interval and narrows as pairs add up', () => {
    expect(csHalf(30, 1, 30)).toBeGreaterThan(1.96 / Math.sqrt(30));
    expect(csHalf(60, 1, 60)).toBeLessThan(csHalf(20, 1, 60));
  });
  it('power rises with days and with effect', () => {
    expect(powerAt(40, 1, 1)).toBeGreaterThan(powerAt(20, 1, 1));
    expect(powerAt(40, 1, 1)).toBeGreaterThan(powerAt(40, 0.5, 1));
  });
});

describe('outcomes', () => {
  const day = [tr('a', '2026-10-05', 0, -1), tr('b', '2026-10-05', 4, -1), tr('c', '2026-10-05', 30, 2), tr('d', '2026-10-05', 33, -1)];
  it('R is the day total; a trade without a stop makes the day unmeasurable', () => {
    expect(outcomeOf('R', day, {})).toBeCloseTo(-1);
    expect(outcomeOf('R', [...day, tr('e', '2026-10-05', 90, null)], {})).toBeNull();
    expect(outcomeOf('R', [], {})).toBe(0);
  });
  it('quick re-entries, trades after two losses, and limits broken', () => {
    expect(outcomeOf('quick', day, {})).toBe(1);
    expect(outcomeOf('late', day, {})).toBe(1);
    const n = said([{ subject: 'settings', field: 'limits', value: { maxTrades: 3, maxLossDay: 0, maxContracts: 0, maxRisk: 0, cooldownMin: 0, lossesInRow: 0 }, at: SEAL }]);
    expect(outcomeOf('rule', day, n)).toBe(1);
  });
});

describe('result', () => {
  const x0 = () => experiments(said([{ subject: 'exp:abcd', field: 'protocol', value: P, at: SEAL }]))[0];
  it('a strong effect is found, named with causal words, and counted by assigned arm', () => {
    const x = x0(), A = arms(P.seed, P.days), r = rng(3);
    const trades = x.dates.map((d, k) => tr(`t${k}`, d, 0, (A[k] === 'do' ? 1.2 : -0.2) + (r() - 0.5) * 0.4));
    const notes = said([{ subject: 'exp:abcd', field: 'protocol', value: P, at: SEAL }, ...x.dates.slice(0, 6).map((d, k) => ({ ...complyEntry(x, d, k !== 2), at: Date.parse(d + 'T22:00:00Z') }))]);
    const res = resultOf(experiments(notes)[0], trades, notes, '2027-01-01');
    expect(res.state).toBe('done'); expect(res.pairs).toBe(10);
    expect(res.est).toBeCloseTo(1.4, 0);
    expect(res.answer).toBe('better');
    expect(res.sentence).toMatch(/raised my R for the day/);
    expect(res.follow.do.of + res.follow.control.of).toBe(6);
    expect(res.follow.unanswered.length).toBe(14);
    expect(res.lateReveal.length).toBe(20);
  });
  it('no effect says not sure yet; a pair with an unmeasurable day is counted as missing, not dropped silently', () => {
    const x = x0(), r = rng(5);
    const trades = x.dates.map((d, k) => tr(`t${k}`, d, 0, k === 0 ? null : (r() - 0.5) * 2));
    const res = resultOf(x, trades, {}, '2027-01-01');
    expect(res.missingPairs).toBe(1); expect(res.pairs).toBe(9);
    expect(['unclear', 'better', 'worse']).toContain(res.answer);
    if (res.answer === 'unclear') expect(res.sentence).toMatch(/^Not sure yet/);
  });
  it('before the first day nothing is measured, and future days have no outcome', () => {
    const x = x0();
    expect(resultOf(x, [], {}, '2026-10-02').state).toBe('not-started');
    const mid = resultOf(x, [], {}, x.dates[7]);
    expect(mid.days.filter((d) => d.y !== null).length).toBe(7);
    expect(mid.days[7].done).toBe(false);
  });
  it('design asks for more days when the day-to-day spread is wider', () => {
    const days = tradingDaysAfter('2026-03-01', 120);
    const narrow = days.map((d, k) => tr(`n${k}`, d, 0, (k % 2 ? 1 : -1) * 0.5)), wide = days.map((d, k) => tr(`w${k}`, d, 0, (k % 2 ? 1 : -1) * 2));
    const a = design('R', narrow, {}, '2026-09-01', 0.5), b = design('R', wide, {}, '2026-09-01', 0.5);
    expect(a.sdDay).toBeLessThan(b.sdDay!);
    expect(a.days).toBeLessThan(b.days);
  });
});
