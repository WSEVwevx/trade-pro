/** Skipping a rebuild is safe only if those notes truly cannot change a trade: checked by rebuilding anyway. */
import { describe, expect, it } from 'vitest';
import { buildTrades, testify, touchesTrades } from '../shared/journal/doc';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { journalNotes } from '../shared/journal/intent';
import { synthJournal } from '../shared/synth/journal';

describe('notes that cannot change a trade', () => {
  const s = synthJournal({ seed: 3, sessions: 60 }), ev = evidenceFrom(new BarStore(s.bars));
  const t0 = buildTrades(s.doc, ev, journalNotes(s.doc)).trades, d = t0[5].tradingDate, id = t0[5].id;
  const quiet = [
    { subject: `day:${d}`, field: 'debrief', value: { well: 'x', change: 'y', score: 3 } },
    { subject: `day:${d}`, field: 'plan', value: { bias: 'long', levels: [], scenarios: [], maxRisk: 1, experiment: '', notes: '' } },
    { subject: `grade:${id}`, field: 'blind', value: { grade: 4, stage: 'entry', ms: 1, why: '', seen: 'entry' } },
    { subject: 'exp:abcd:2026-11-02', field: 'comply', value: { key: '2026-11-02', followed: true, note: '' } },
    { subject: 'letter:week:2026-W45', field: 'read', value: true },
    { subject: 'ledger', field: 'compared', value: ['R|a|b'] },
    { subject: 'missed:abcd', field: 'withdrawn', value: 'no' },
  ];
  it('are recognised, and leave every trade exactly as it was', () => {
    expect(touchesTrades(quiet)).toBe(false);
    const doc = testify(s.doc, quiet, Date.parse('2026-11-21T12:00:00Z'));
    expect(buildTrades(doc, ev, journalNotes(doc)).trades).toEqual(t0);
  });
  it('a trade\'s own stop, a setting or an intent ticket is treated as able to change trades', () => {
    expect(touchesTrades([{ subject: id }])).toBe(true);
    expect(touchesTrades([{ subject: 'settings' }])).toBe(true);
    expect(touchesTrades([{ subject: 'intent:abcd' }])).toBe(true);
    expect(touchesTrades([{ subject: 'position:x' }])).toBe(true);
  });
});
