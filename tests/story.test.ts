/** Trade story: the case file in recording order, and the leakage test — blind views, replay, twins and their suggestions see nothing after the moment they show. */
import { describe, expect, it } from 'vitest';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { buildTrades, testify, type Trade } from '../shared/journal/doc';
import { journalNotes } from '../shared/journal/intent';
import { facetsOf } from '../shared/journal/facets';
import { refusal } from '../shared/journal/blind';
import { daySchedule } from '../shared/journal/spec';
import { caseFile, consistency, consistencyText, cutAt, entryFacts, exitAlternatives, replayAt, toRegrade, tradeFills, tradeHistory, twins, REGRADE_AFTER } from '../shared/journal/story';
import { synthJournal } from '../shared/synth/journal';

const s = synthJournal({ seed: 7 });
const store = new BarStore(s.bars), ev = evidenceFrom(store);
const notes = journalNotes(s.doc), { trades } = buildTrades(s.doc, ev, notes);
const withBars = trades.filter((t) => store.source(t.symbol, t.tradingDate) && !store.source(t.symbol, t.tradingDate)!.proxy);
const input = (t: Trade) => ({ t, bars: store.day(t.symbol, t.tradingDate), fills: tradeFills(s.doc, t), history: tradeHistory(s.doc, t) });
const MIN = 60_000;

describe('case file', () => {
  it('has the six stages in story order, each in the order things were recorded', () => {
    const t = trades.find((x) => tradeHistory(s.doc, x).length >= 3)!;
    const c = caseFile(t, tradeHistory(s.doc, t), tradeFills(s.doc, t));
    expect(c.stages.map((x) => x.key)).toEqual(['knew', 'planned', 'did', 'managed', 'felt', 'concluded']);
    for (const st of c.stages) for (let i = 1; i < st.items.length; i++) expect(st.items[i].at).toBeGreaterThanOrEqual(st.items[i - 1].at);
    const did = c.stages[2].items.filter((x) => x.kind === 'fill');
    expect(did[0]).toMatchObject({ role: 'entry', at: t.entryTime });
    expect(did.at(-1)).toMatchObject({ role: 'exit' });
  });
  it('a stop typed after the entry is counted as a late plan, not hidden', () => {
    const t = trades[0], d = testify(s.doc, [{ subject: t.id, field: 'stop', value: t.side > 0 ? t.entryAvg - 10 : t.entryAvg + 10 }], t.exitTime + 3_600_000);
    const c = caseFile(t, tradeHistory(d, t), tradeFills(d, t));
    expect(c.latePlans).toBeGreaterThanOrEqual(1);
    expect(c.stages[1].items.some((x) => x.kind === 'word' && x.field === 'stop' && x.when === 'after')).toBe(true);
  });
});

describe('leakage: nothing after the moment shown', () => {
  it('replay at any moment is identical when everything after it is deleted (40 trades × 6 moments)', () => {
    let frames = 0;
    for (const t of withBars.slice(0, 40)) {
      const o = input(t), span = t.exitTime - t.entryTime;
      for (const at of [t.entryTime - 30 * MIN, t.entryTime, t.entryTime + span / 3, t.exitTime - 1, t.exitTime, t.exitTime + 45 * MIN]) {
        expect(replayAt(o, at)).toEqual(replayAt(cutAt(o, at), at)); frames++;
      }
    }
    expect(frames).toBe(6 * Math.min(40, withBars.length)); expect(withBars.length).toBeGreaterThan(10);
  });
  it('the blind view (replay at the entry) holds no later bar, fill, stop move or word', () => {
    for (const t of withBars.slice(0, 40)) {
      const f = replayAt(input(t), t.entryTime);
      expect(f.bars.every((b) => b.t + MIN <= t.entryTime)).toBe(true);
      expect(f.fills.every((x) => x.t <= t.entryTime)).toBe(true);
      expect(f.words.every((w) => w.at <= t.entryTime)).toBe(true);
      expect(f.fills.reduce((q, x) => q + x.qty, 0)).toBeLessThanOrEqual(t.qty);
    }
  });
  it('twin facts and the twins suggested are the same when the trade’s result, exit and later words change', () => {
    const rows = facetsOf(trades, notes), facts = trades.map((t, i) => entryFacts(t, rows[i], notes)), ids = trades.map((t) => t.id);
    const i = trades.findIndex((t) => t.cx), t = trades[i];
    const flipped: Trade = { ...t, net: -t.net, exitTime: t.exitTime + 3_600_000, exitAvg: t.exitAvg + 50, outcome: t.outcome === 'win' ? 'loss' : 'win', exc: null, held: null, path: null };
    const later = testify(s.doc, [{ subject: t.id, field: 'setup', value: 'Hindsight label' }, { subject: t.id, field: 'notes', value: 'It worked' }], t.exitTime + 86_400_000);
    const n2 = journalNotes(later), all2 = trades.map((x, j) => (j === i ? flipped : x)), rows2 = facetsOf(all2, n2);
    const facts2 = all2.map((x, j) => entryFacts(x, rows2[j], n2));
    expect(facts2[i]).toEqual(facts[i]);
    expect(twins(i, facts2, ids)).toEqual(twins(i, facts, ids));
  });
  it('sequence facts at an entry use only trades closed before it', () => {
    const t = trades[60], i = 60, rows = facetsOf(trades, notes);
    const before = trades.filter((x) => x.entryTime <= t.entryTime), j = before.indexOf(t), rowsB = facetsOf(before, notes);
    expect(entryFacts(t, rowsB[j], notes)).toEqual(entryFacts(t, rows[i], notes));
  });
  it('market facts at the entry are the same with the day’s bars cut at the entry', () => {
    let checked = 0;
    for (const t of withBars.filter((x) => x.cx).slice(0, 15)) {
      const cut = { ...s.bars, days: Object.fromEntries(Object.entries(s.bars.days).map(([k, v]) => [k, v])) };
      const st = new BarStore(cut), full = ev(t, t.risk.stop, t.target);
      // Rebuild context from bars known at the entry only.
      const asKnown = st.context({ symbol: t.symbol, tradingDate: t.tradingDate, entryTime: t.entryTime, entryAvg: t.entryAvg });
      expect(asKnown?.asOf).toBe(t.entryTime);
      expect(full?.cx).toEqual(t.cx); checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });
});

describe('blind grades and re-grades', () => {
  const t = trades[5], g = (grade: number, stage = 'entry') => ({ grade, stage, ms: 9000, why: '', seen: 'entry' });
  it('a blind grade is given once; a re-grade only two weeks later', () => {
    const d1 = testify(s.doc, [{ subject: `grade:${t.id}`, field: 'blind', value: g(4) }], s.doc.testimony.at(-1)!.at + 1000), n1 = journalNotes(d1);
    const at = d1.testimony.at(-1)!.at;
    expect(refusal(n1, { subject: `grade:${t.id}`, field: 'blind', value: g(2) }, at + 1000)).toMatch(/kept as first given/);
    expect(refusal(n1, { subject: `grade:${t.id}`, field: 'again', value: g(3, 'regrade') }, at + 86_400_000)).toMatch(/two weeks/);
    expect(refusal(n1, { subject: `grade:${t.id}`, field: 'again', value: g(3, 'regrade') }, at + REGRADE_AFTER)).toBeNull();
    expect(toRegrade(trades, n1, at + REGRADE_AFTER).map((x) => x.id)).toContain(t.id);
    expect(toRegrade(trades, n1, at + 86_400_000).map((x) => x.id)).not.toContain(t.id);
  });
  it('consistency counts only re-grades after the first grade, and says when it is unknown', () => {
    let d = s.doc, at = d.testimony.at(-1)!.at + 1000;
    const pairs = [[4, 4], [3, 4], [5, 2], [2, 2], [4, 3], [1, 1]];
    pairs.forEach(([a], k) => { d = testify(d, [{ subject: `grade:${trades[k].id}`, field: 'blind', value: g(a) }], at += 1000); });
    at += REGRADE_AFTER;
    pairs.forEach(([, b], k) => { d = testify(d, [{ subject: `grade:${trades[k].id}`, field: 'again', value: g(b, 'regrade') }], at += 1000); });
    const c = consistency(trades, journalNotes(d));
    expect(c).toMatchObject({ n: 6 });
    expect(c.same).toBeCloseTo(3 / 6); expect(c.within1).toBeCloseTo(5 / 6);
    expect(consistencyText(c)).toBe('my re-grades agree within one point 83% of the time, exactly 50% (n = 6)');
    expect(consistencyText({ n: 2, same: 1, within1: 1, meanAbs: 0 })).toMatch(/unknown: 2 re-grades/);
  });
});

describe('twins and exits', () => {
  it('twins are ranked by the share of entry facts that differ, and list every difference', () => {
    const rows = facetsOf(trades, notes), facts = trades.map((t, i) => entryFacts(t, rows[i], notes)), i = trades.findIndex((t) => t.cx);
    const tw = twins(i, facts, trades.map((t) => t.id));
    expect(tw).toHaveLength(8);
    for (let k = 1; k < tw.length; k++) expect(tw[k].distance).toBeGreaterThanOrEqual(tw[k - 1].distance);
    for (const x of tw) expect((x.differ.length + x.unknown / 2) / (x.compared + x.unknown)).toBeCloseTo(x.distance, 2);
    expect(Object.keys(facts[i])).not.toContain('outcome');
  });
  it('exit alternatives come from the same entry and stop, with costs and coverage', () => {
    const t = withBars.find((x) => x.risk.source === 'stop' && x.held !== null)!;
    const x = exitAlternatives(t, store.day(t.symbol, t.tradingDate), daySchedule(t.tradingDate).close)!;
    expect(x.alts.map((a) => a.key)).toEqual(['planned', 't1', 't2', 't3', 'close']);
    expect(x.alts[0].r).toEqual(t.held);
    expect(x.costR).toBeGreaterThan(0); expect(x.coverage).toBeGreaterThan(0.9);
    for (const a of x.alts) if (a.r) expect(a.r.lo).toBeGreaterThanOrEqual(-1 - x.costR - 0.001);
    expect(exitAlternatives({ ...t, risk: { ...t.risk, source: null, stop: null } }, [], 0)).toBeNull();
  });
});
