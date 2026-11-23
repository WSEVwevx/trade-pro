/** NQ/ES foundation: contract values, the 18:00 ET day, holidays, DST, rollover, micros, levels as of a moment, news, bars, replay. */
import { describe, expect, it } from 'vitest';
import { INSTRUMENTS } from '../shared/types';
import { daySchedule, miniEquivalent, rollInfo, sessionBucket, tradingDate } from '../shared/journal/spec';
import { groupFills } from '../shared/journal/model';
import { EVENTS, eventsOn, newsKnown } from '../shared/journal/events';
import { BarStore, addBars, emptyBars, heldBracket, parseBars, priorDate } from '../shared/journal/bars';
import { barsKnownAt, blindView, planLock } from '../shared/journal/blind';
import { buildTrades, emptyJournal, testify } from '../shared/journal/doc';
import { hoursOf } from '../shared/journal/facets';
import { dueReminders, etParts } from '../shared/reminders';
import { bar, et, fill } from './rig';

describe('contracts', () => {
  it('tick and point values', () => {
    expect(Object.values(INSTRUMENTS).map((i) => [i.symbol, i.tickSize, i.tickValue, i.pointValue])).toEqual([['NQ', 0.25, 5, 20], ['ES', 0.25, 12.5, 50], ['MNQ', 0.25, 0.5, 2], ['MES', 0.25, 1.25, 5]]);
    for (const i of Object.values(INSTRUMENTS)) expect(i.tickValue).toBe(i.tickSize * i.pointValue);
  });
  it('micros are shown as fractions of a full contract; dollars do not change', () => {
    expect(miniEquivalent('MNQ', 3)).toBe(0.3);
    expect(miniEquivalent('NQ', 2)).toBe(2);
    const t = groupFills([fill('a', 1, 3, 21000, 0, { symbol: 'MNQ', contract: 'MNQZ6', commission: 0 }), fill('b', -1, 3, 21010, 1, { symbol: 'MNQ', contract: 'MNQZ6', commission: 0 })]).trades[0];
    expect(t.gross).toBe(60); // 10 pt × $2 × 3
  });
  it('rolls to the next quarter eight days before expiry', () => {
    expect(rollInfo('NQ', et('2026-12-08', '10:00')).contract).toBe('NQZ6');
    expect(rollInfo('NQ', et('2026-12-12', '10:00'))).toMatchObject({ contract: 'NQH7', inRollWeek: true });
    expect(rollInfo('ES', et('2026-12-21', '10:00'))).toMatchObject({ contract: 'ESH7', inRollWeek: false });
    expect(rollInfo('MES', et('2026-06-01', '10:00')).contract).toBe('MESM6');
  });
});

describe('the trading day', () => {
  it('starts at 18:00 ET the evening before, through both DST changes', () => {
    expect(tradingDate(et('2026-03-08', '18:00'))).toBe('2026-03-09');
    expect(tradingDate(et('2026-11-01', '18:00'))).toBe('2026-11-02');
    expect(et('2026-03-09', '09:30') - et('2026-03-08', '18:00')).toBe(15.5 * 3_600_000);
  });
  it('RTH and ETH, holidays and early closes', () => {
    expect(hoursOf({ session: sessionBucket(et('2026-11-17', '09:45')) })).toBe('RTH');
    expect(hoursOf({ session: sessionBucket(et('2026-11-17', '08:00')) })).toBe('ETH');
    expect(hoursOf({ session: sessionBucket(et('2026-11-16', '20:00')) })).toBe('ETH');
    expect(daySchedule('2026-11-26').rth).toBeNull();
    expect(daySchedule('2026-12-25').kind).toBe('closed');
    expect(priorDate('2026-12-28')).toBe('2026-12-24');
    expect(planLock('2026-11-17')).toBe(et('2026-11-17', '09:30'));
  });
});

describe('scheduled news', () => {
  it('CPI and jobs at 08:30 ET, FOMC at 14:00 ET, unknown outside the table', () => {
    expect(eventsOn('2026-11-10').map((e) => [e.title, e.t])).toEqual([['CPI', et('2026-11-10', '08:30')]]);
    expect(eventsOn('2026-10-28').map((e) => [e.title, e.t])).toEqual([['FOMC', et('2026-10-28', '14:00')]]);
    expect(eventsOn('2025-10-15')).toEqual([]); // the October 2025 CPI release was not published
    expect(newsKnown('2023-06-01')).toBe(false);
    expect(new Set(EVENTS.map((e) => e.title))).toEqual(new Set(['CPI', 'NFP', 'FOMC']));
  });
});

describe('imported bars', () => {
  const day = '2026-11-17', csv = (from: string, to: string, p = 21000) => {
    const rows = ['Date,Time,Open,High,Low,Close,Volume'];
    for (let t = et(from.split(' ')[0], from.split(' ')[1]); t < et(to.split(' ')[0], to.split(' ')[1]); t += 60_000) {
      const d = new Date(t - 5 * 3_600_000).toISOString(); rows.push(`${d.slice(0, 10)},${d.slice(11, 19)},${p},${p + 2},${p - 2},${p + 1},5`);
    }
    return rows.join('\n');
  };
  it('reads separate date and time columns, rejects bad rows with reasons, and refuses 5-minute bars', () => {
    const p = parseBars(csv('2026-11-17 09:30', '2026-11-17 09:40') + '\n2026-11-17,14:41:00,1,0.5,2,1,5\n2026-11-17,14:42:30,21000,21001,20999,21000,1', { tz: 'Etc/GMT+5', file: 'NQ 1min.csv' });
    expect(p.symbol).toBe('NQ');
    expect(p.bars).toHaveLength(10);
    expect(p.errors.map((e) => e.issue)).toEqual(['high and low do not contain open and close', 'not a whole minute: export 1-minute bars']);
    const five = 'time,open,high,low,close\n' + [0, 1, 2, 3].map((i) => `2026-11-17 10:${String(i * 5).padStart(2, '0')},1,1,1,1`).join('\n');
    expect(parseBars(five, { tz: 'America/New_York', symbol: 'ES' }).warnings.join(' ')).toMatch(/5-minute/);
  });
  it('keeps only traded dates and the session before; the first import of a day wins', () => {
    const b1 = parseBars(csv('2026-11-15 18:00', '2026-11-17 16:00'), { tz: 'Etc/GMT+5', symbol: 'NQ' }).bars;
    const r = addBars(emptyBars(), { symbol: 'NQ', bars: b1, id: 'B1', at: 1, file: 'x' }, new Set([day]));
    expect(Object.keys(r.doc.days.NQ!).sort()).toEqual(['2026-11-16', day]);
    const again = addBars(r.doc, { symbol: 'NQ', bars: b1.map((x) => ({ ...x, c: x.c + 0.25 })), id: 'B2', at: 2, file: 'y' }, new Set([day]));
    expect(again.conflicts.length).toBeGreaterThan(0);
    expect(new BarStore(again.doc).day('NQ', day)[0].c).toBe(b1.find((x) => tradingDate(x.t) === day)!.c);
  });
  it('a micro uses its full-size sibling for context, labelled as a proxy, never for prices', () => {
    const b = parseBars(csv('2026-11-16 18:00', '2026-11-17 16:00'), { tz: 'Etc/GMT+5', symbol: 'NQ' }).bars;
    const s = new BarStore(addBars(emptyBars(), { symbol: 'NQ', bars: b, id: 'B', at: 1, file: 'x' }, new Set([day])).doc);
    expect(s.source('MNQ', day)).toEqual({ sym: 'NQ', proxy: true });
    expect(s.context({ symbol: 'MNQ', tradingDate: day, entryTime: et(day, '10:00'), entryAvg: 21000 })!.provenance.feed).toMatch(/proxy/);
  });
});

describe('only the past is shown', () => {
  const day = '2026-11-17';
  const bars = Array.from({ length: 120 }, (_, i) => bar(et(day, '09:30') + i * 60_000, 21000 + i, 21002 + i, 20998 + i, 21001 + i));
  it('bars known at a moment end with the last completed minute', () => {
    const k = barsKnownAt(bars, et(day, '10:00') + 30_000);
    expect(k.at(-1)!.t).toBe(et(day, '09:59'));
  });
  it('blind grading shows nothing after the entry', () => {
    let d = { ...emptyJournal(), fills: [fill('a', 1, 1, 21030, et(day, '10:00')), fill('add', 1, 1, 21050, et(day, '10:20')), fill('b', -1, 2, 21090, et(day, '11:00'))] };
    d = testify(d, [{ subject: `day:${day}`, field: 'plan', value: { bias: 'long' } }], et(day, '09:00'));
    d = testify(d, [{ subject: 'T:a', field: 'notes', value: 'SECRET HINDSIGHT' }, { subject: 'T:a', field: 'stop', value: 21020 }], et(day, '12:00'));
    const csv = ['time,open,high,low,close,volume', ...bars.map((b) => `${new Date(b.t).toISOString()},${b.o},${b.h},${b.l},${b.c},${b.v}`)].join('\n');
    const store = new BarStore(addBars(emptyBars(), { symbol: 'NQ', bars: parseBars(csv, { tz: 'UTC', symbol: 'NQ' }).bars, id: 'B', at: 1, file: 'x' }, new Set([day])).doc);
    const t = buildTrades(d).trades[0], v = blindView(t, d, store);
    expect(v).toMatchObject({ qty: 1, entry: 21030, stop: null });
    expect(v.said.map((x) => x.field)).toEqual(['plan']);
    expect(Math.max(...v.bars.map((b) => b.t))).toBeLessThan(et(day, '10:00'));
    const text = JSON.stringify(v);
    for (const leak of ['SECRET', '21090', '21050', 'exit', 'net', 'outcome', String(et(day, '11:00'))]) expect(text, leak).not.toContain(leak);
  });
});

describe('counterfactual exits', () => {
  const day = '2026-11-17', t0 = et(day, '10:00');
  const t = groupFills([fill('a', 1, 1, 21000, t0 + 10_000, { commission: 0 }), fill('b', -1, 1, 21002, t0 + 120_000, { commission: 0 })]).trades[0];
  it('a bar that touches both stop and target is a range, not a guess', () => {
    const r = heldBracket(t, 20990, 21020, [bar(t0, 21000, 21001, 20999, 21000), bar(t0 + 60_000, 21000, 21025, 20985, 21000), bar(et(day, '16:59'), 21000, 21000, 21000, 21000)], et(day, '17:00'));
    expect(r).toEqual({ lo: -1, hi: 2, ambiguous: true });
  });
  it('a hole in the data means unknown', () => {
    expect(heldBracket(t, 20990, 21020, [bar(t0, 21000, 21001, 20999, 21000), bar(t0 + 20 * 60_000, 21000, 21001, 20999, 21000)], et(day, '17:00'))).toBeNull();
  });
});

describe('review reminders', () => {
  it('fire once a day, never on a closed day, never with money', () => {
    const settings = { plan: '08:45', review: '16:15', week: '10:00' };
    const at = (d: string, h: string, sent = {}) => dueReminders({ now: et(d, h), settings, notes: {}, trades: [], sent }).map((r) => r.kind);
    expect(etParts(et('2026-11-17', '08:50'))).toMatchObject({ date: '2026-11-17', min: 530, dow: 'Tue' });
    expect(at('2026-11-17', '08:50')).toEqual(['plan']);
    expect(at('2026-11-17', '08:50', { plan: '2026-11-17' })).toEqual([]);
    expect(at('2026-11-17', '11:00')).toEqual([]); // too late to be useful
    expect(at('2026-12-25', '08:50')).toEqual([]);
    expect(at('2026-11-21', '10:05')).toEqual(['week']);
    const d = { ...emptyJournal(), fills: [fill('a', 1, 1, 21000, et('2026-11-17', '10:00')), fill('b', -1, 1, 20000, et('2026-11-17', '10:05'))] };
    const r = dueReminders({ now: et('2026-11-17', '16:20'), settings, notes: {}, trades: buildTrades(d).trades, sent: {} });
    expect(r).toMatchObject([{ kind: 'review', body: '1 trade from today not reviewed yet.' }]);
    expect(JSON.stringify(r)).not.toMatch(/\$|20000|loss/);
  });
});
