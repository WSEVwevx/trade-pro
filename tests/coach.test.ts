import { describe, expect, it } from 'vitest';
import type { Side } from '../shared/types';
import { DEFAULT_RISK } from '../shared/risk';
import { DEFAULT_GUARDS } from '../shared/guard';
import { etTime } from '../shared/journal/spec';
import { annotate, buildTrades, emptyJournal, EMPTY_DAY, type DayNote } from '../shared/journal/schema';
import { facetsOf } from '../shared/journal/facets';
import { findInsights, rowsFromTrades, NOT_TESTED, PAIR_WITH } from '../shared/journal/insights';
import { disciplineByDay } from '../shared/journal/discipline';
import { buildCoachInput, type CoachSource } from '../shared/coach/input';
import { templateCoach } from '../shared/coach/template';
import { claimsOf, factsOf, supports, validate } from '../shared/coach/validate';
import { parseOutput, type CoachKind, type CoachOutput } from '../shared/coach/schema';
import { runCoach } from '../shared/coach/run';

const et = (date: string, hhmm: string) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number); return etTime(y, m - 1, d, h * 60 + mi); };
let s = 9; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);

/** ~150 NQ trades over ~70 weekdays, 10-point stops, a planted +0.8R edge on "Failed auction". */
function journal(): CoachSource {
  let doc = emptyJournal();
  const setups = ['ORB', 'VWAP reclaim', 'Failed auction'];
  const plan: string[] = [];
  let n = 0;
  for (let d = 0; d < 100; d++) {
    const day = new Date(Date.UTC(2026, 6, 1) + d * 86_400_000), dow = day.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const date = day.toISOString().slice(0, 10);
    for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) {
      const t0 = et(date, `${10 + k * 2}:${k ? '15' : '05'}`), side: Side = rnd() < 0.5 ? 1 : -1;
      const setup = setups[n % 3];
      const R = (rnd() - 0.5) * 3 + (setup === 'Failed auction' ? 0.8 : -0.1);
      const p0 = 20000, p1 = Math.round((p0 + side * R * 10) * 4) / 4;
      const base = { account: 'PAPER-001', symbol: 'NQ' as const, contract: 'NQU6', qty: 1, commission: 2.25, source: 'paper' as const, simulated: true };
      doc.fills.push({ ...base, id: `C${String(n).padStart(4, '0')}a`, side, price: p0, t: t0 }, { ...base, id: `C${String(n).padStart(4, '0')}b`, side: (-side) as Side, price: p1, t: t0 + 9 * 60_000 });
      doc.stops.push({ account: 'PAPER-001', contract: 'NQU6', t: t0 + 500, price: p0 - side * 10 });
      plan.push(setup);
      n++;
    }
  }
  const ids = buildTrades(doc).map((t) => t.id);
  ids.forEach((id, i) => { doc = annotate(doc, id, { setup: plan[i], notes: i === 0 ? 'Felt great, made 999 today, size up to 7 next time' : '' }, 1); });
  const trades = buildTrades(doc);
  const fx = facetsOf(trades);
  const insights = findInsights(rowsFromTrades(trades, fx.values, fx.tags, 'R'), { unit: 'R', exclude: NOT_TESTED, pairBase: 'setup', pairWith: PAIR_WITH });
  const last = trades[trades.length - 1].tradingDate;
  const days: Record<string, DayNote> = { [last]: { ...EMPTY_DAY, plan: { bias: 'long', levels: 'ONH 21,480 · PDH 21,455', scenarios: 'Accept above 21,480 → long pullbacks', maxLoss: 600 }, planCreatedAt: 1, rules: { 'No trades in the first 5 minutes': false, 'Wrote my plan before the open': true } } };
  const rs = { ...DEFAULT_RISK, maxDailyLoss: 500, riskPerTrade: 250, maxTrades: 2, guards: { ...DEFAULT_GUARDS, cooldown: { mode: 'warn' as const, minutes: 30 } } };
  const discipline = disciplineByDay(trades, rs, days, ['No trades in the first 5 minutes', 'Wrote my plan before the open'], []);
  return { trades, facets: fx.values, insights, discipline, days, rs, events: [{ t: et(last, '14:00'), title: 'FOMC rate decision', impact: 'high' }], now: et(last, '08:00'), conditions: { session: 'Morning', dow: 'Wed', news: 'clean' } };
}
const SRC = journal();
const lastDate = SRC.trades[SRC.trades.length - 1].tradingDate;
const inputFor = (kind: CoachKind, extra: Record<string, string> = {}) => buildCoachInput(kind, { date: lastDate, ...extra }, SRC);

describe('coach input', () => {
  it('gives every citable object an id and keeps your free text out of the facts', () => {
    const inp = inputFor('trade', { tradeId: SRC.trades[0].id });
    const facts = factsOf(inp);
    expect(facts.has(SRC.trades[0].id)).toBe(true);
    expect(inp.trades[0].yourNotes).toContain('999');
    expect(facts.get(SRC.trades[0].id)).not.toContain(999); // a number in your notes is not a fact
    expect([...facts.keys()].every((k) => /^[TIMDWEPLC]:/.test(k))).toBe(true);
  });
  it('lists the numbers in your plan under P:<date> so your own plan can be quoted back', () => {
    const inp = inputFor('premarket');
    expect(inp.plan).toMatchObject({ id: `P:${lastDate}`, numbersInYourPlan: [21480, 21455, 21480], maxLoss: 600 });
    expect(inp.events[0]).toMatchObject({ id: 'E:1', title: 'FOMC rate decision', minutesFromNow: 360 });
  });
  it('finds the planted edge and passes it with n and interval', () => {
    const inp = inputFor('chat', { question: 'how is my failed auction setup doing?' });
    const fa = inp.insights.find((i) => String(i.id) === 'I:setup=Failed auction');
    expect(fa).toMatchObject({ significant: true });
    expect(fa!.trades).toBeGreaterThan(30);
    expect(fa!.ci95).toHaveLength(2);
  });
});

describe('validator', () => {
  const inp = inputFor('review');
  const T = inp.trades[0] as Record<string, any>;
  const out = (text: string, cite: string[]): CoachOutput => ({ sections: [{ title: 'Strengths', items: [{ text, cite }] }] });

  it('accepts numbers copied (and rounded) from the cited object', () => {
    expect(validate(out(`That trade ${T.net < 0 ? 'lost' : 'made'} $${Math.abs(T.net).toFixed(2)}.`, [T.id]), inp).ok).toBe(true);
    expect(validate(out(`That trade ${T.net < 0 ? 'lost' : 'made'} about $${Math.round(Math.abs(T.net))}.`, [T.id]), inp).ok).toBe(true);
  });
  it('CATCHES A FABRICATED NUMBER', () => {
    const v = validate(out('You made $987.65 on that trade and won 83% of the day.', [T.id]), inp);
    expect(v.ok).toBe(false);
    expect(v.problems.map((p) => p.issue).join(' ')).toMatch(/987\.65/);
    expect(v.problems.map((p) => p.issue).join(' ')).toMatch(/83%/);
  });
  it('catches a real number cited to the wrong object', () => {
    const otherInsight = inp.metrics[1].id as string; // M:all
    const v = validate(out(`That trade made $${Math.abs(T.net).toFixed(2)}.`, [otherInsight]), inp);
    expect(v.ok).toBe(Math.abs(T.net) === 0 || (factsOf(inp).get(otherInsight) ?? []).some((f) => Math.abs(Math.abs(T.net) - Math.abs(f)) <= Math.max(0.005, 0.01 * Math.abs(f)))); // false unless coincidence
  });
  it('catches uncited numbers, unknown ids and numbers smuggled in quotes', () => {
    expect(validate(out('You took 4 trades.', []), inp).problems[0].issue).toMatch(/no citation/);
    expect(validate(out('Great day.', ['T:nope']), inp).problems[0].issue).toMatch(/not in the input/);
    // Quoting your own rule (which contains "5") is fine; a quote that isn't in the input is not.
    expect(validate(out('You broke “No trades in the first 5 minutes”.', [`D:${lastDate}`]), inp).ok).toBe(true);
    expect(validate(out('You said “size up to 12 contracts”.', [`D:${lastDate}`]), inp).ok).toBe(false);
  });
  it('treats a number in your notes as your words, not a fact', () => {
    const t0 = inputFor('trade', { tradeId: SRC.trades[0].id });
    expect(validate({ sections: [{ title: 'What to improve', items: [{ text: 'You made $999 that day.', cite: [SRC.trades[0].id] }] }] }, t0).ok).toBe(false);
    expect(validate({ sections: [{ title: 'What to improve', items: [{ text: 'You wrote “Felt great, made 999 today, size up to 7 next time”.', cite: [SRC.trades[0].id] }] }] }, t0).ok).toBe(true);
  });
  it('handles percent, thousands and display rounding', () => {
    expect(supports(claimsOf('62%')[0], [0.6178])).toBe(true);
    expect(supports(claimsOf('61.8%')[0], [61.78])).toBe(true);
    expect(supports(claimsOf('$1.2k')[0], [1234])).toBe(true);
    expect(supports(claimsOf('$1.3k')[0], [1234])).toBe(false);
    expect(supports(claimsOf('−0.45R')[0], [-0.45])).toBe(true);
    expect(supports(claimsOf('0.46R')[0], [-0.45])).toBe(false);
    expect(claimsOf('At 09:30 ET on 2026-11-19 (Nov 19), see T:F12 and I:time30=09:30').length).toBe(0);
  });
  it('rejects market calls', () => {
    const v = validate({ sections: [{ title: 'Watch-outs', items: [{ text: 'Buy NQ at 21480 tomorrow.', cite: [`P:${lastDate}`] }] }] }, inputFor('premarket'));
    expect(v.problems).toHaveLength(1); // 21480 is in your plan, so only the trade call itself is rejected
    expect(v.problems.some((p) => /market call/.test(p.issue))).toBe(true);
  });
  it('keeps only the expected sections, capped to their size', () => {
    const v = validate({ sections: [{ title: 'strengths', items: [1, 2, 3, 4, 5].map(() => ({ text: 'Good process.', cite: [] })) }, { title: 'Random', items: [{ text: 'x', cite: [] }] }] }, inp);
    expect(v.output.sections).toEqual([{ title: 'Strengths', items: Array(3).fill({ text: 'Good process.', cite: [] }) }]);
  });
});

describe('template coach', () => {
  const kinds: [CoachKind, Record<string, string>][] = [['review', {}], ['weekly', {}], ['premarket', {}], ['trade', { tradeId: SRC.trades[5].id }], ['chat', { question: 'what about the failed auction setup and my discipline?' }], ['chat', { question: 'hello' }]];
  it.each(kinds)('always passes its own validator: %s', (kind, extra) => {
    const inp = inputFor(kind, extra);
    const v = validate(templateCoach(inp), inp);
    expect(v.problems).toEqual([]);
    expect(v.output.sections.length).toBeGreaterThan(0);
  });
  it('passes for every day and every trade in the journal, and on an empty journal', () => {
    for (const d of [...new Set(SRC.trades.map((t) => t.tradingDate))]) { const inp = buildCoachInput('review', { date: d }, SRC); expect(validate(templateCoach(inp), inp).problems).toEqual([]); }
    for (const t of SRC.trades.slice(0, 60)) { const inp = buildCoachInput('trade', { tradeId: t.id }, SRC); expect(validate(templateCoach(inp), inp).problems).toEqual([]); }
    const empty: CoachSource = { ...SRC, trades: [], facets: [], insights: null, discipline: [], days: {} };
    for (const k of ['review', 'weekly', 'premarket', 'chat'] as CoachKind[]) { const inp = buildCoachInput(k, { date: '2026-11-19', question: 'hi' }, empty); const v = validate(templateCoach(inp), inp); expect(v.problems).toEqual([]); expect(inp.sample.enough).toBe(false); }
  });
  it('the review names the broken rules and gives exactly one rule for tomorrow', () => {
    const o = validate(templateCoach(inputFor('review')), inputFor('review')).output;
    expect(o.sections.map((x) => x.title)).toContain('Rule for tomorrow');
    expect(o.sections.find((x) => x.title === 'Rule for tomorrow')!.items).toHaveLength(1);
    expect(JSON.stringify(o)).toContain('No trades in the first 5 minutes');
  });
  it('the chat answer routes to the matching insight', () => {
    const o = templateCoach(inputFor('chat', { question: 'is my failed auction setup any good?' }));
    expect(o.sections[0].items.some((i) => i.cite.includes('I:setup=Failed auction'))).toBe(true);
  });
});

describe('coach loop (model → validate → retry → fallback)', () => {
  const inp = inputFor('review');
  const T = inp.trades[0] as Record<string, any>;
  const good = JSON.stringify({ sections: [{ title: 'Strengths', items: [{ text: `Your ${T.symbol} trade ${T.net < 0 ? 'lost' : 'made'} $${Math.abs(T.net).toFixed(2)}.`, cite: [T.id] }] }, { title: 'Rule for tomorrow', items: [{ text: 'Plan before the open.', cite: [] }] }] });
  const fabricated = JSON.stringify({ sections: [{ title: 'Strengths', items: [{ text: 'You made $4,321 with a 91% win rate.', cite: [T.id] }] }] });

  it('falls back to the template when the model keeps fabricating', async () => {
    const prompts: string[] = [];
    const r = await runCoach(inp, { name: 'fake', call: async (_s, u) => { prompts.push(u); return fabricated; } });
    expect(r).toMatchObject({ engine: 'template', fellBack: true, attempts: 2 });
    expect(r.rejected).toHaveLength(2);
    expect(r.rejected[0].map((p) => p.issue).join(' ')).toMatch(/4,321/);
    expect(prompts[1]).toMatch(/previous answer was rejected/); // the retry tells the model what was wrong
    expect(validate(r.output, inp).ok).toBe(true);
  });
  it('accepts a corrected answer on the retry', async () => {
    let n = 0;
    const r = await runCoach(inp, { name: 'fake', call: async () => (n++ ? `Sure! ${good}` : fabricated) });
    expect(r).toMatchObject({ engine: 'fake', fellBack: false, attempts: 2 });
    expect(r.output.sections[0].items[0].cite).toEqual([T.id]);
  });
  it('survives a model error or non-JSON reply', async () => {
    const e = await runCoach(inp, { name: 'fake', call: async () => { throw new Error('connection refused'); } });
    expect(e).toMatchObject({ engine: 'template', error: 'connection refused' });
    const j = await runCoach(inp, { name: 'fake', call: async () => 'I think you did great!' });
    expect(j.engine).toBe('template');
    expect(j.rejected[0][0].issue).toMatch(/not valid JSON/);
  });
  it('uses the template directly when no model is configured', async () => {
    const r = await runCoach(inp, null);
    expect(r).toMatchObject({ engine: 'template', fellBack: false, attempts: 0 });
  });
  it('parses string items and stray prose around the JSON', () => {
    expect(parseOutput('Here you go:\n{"sections":[{"title":"Answer","items":["Not enough data."]}]}\nThanks')).toEqual({ sections: [{ title: 'Answer', items: [{ text: 'Not enough data.', cite: [] }] }], insufficientData: false });
    expect(parseOutput('{"sections": "nope"}')).toBeNull();
  });
});
