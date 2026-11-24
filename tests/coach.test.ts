/**
 * The coach's known-answer bench: 100+ questions about the synthetic journal, each with its answer worked out
 * here by separate, plain code from the trades' own fields (not through the coach's facet filters).
 */
import { describe, expect, it } from 'vitest';
import { buildTrades, note, solidR, type Trade } from '../shared/journal/doc';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { journalNotes } from '../shared/journal/intent';
import { synthJournal } from '../shared/synth/journal';
import { answer, parseQuestion } from '../shared/coach/ask';

const s = synthJournal({ seed: 7 }), notes = journalNotes(s.doc), { trades } = buildTrades(s.doc, evidenceFrom(new BarStore(s.bars)), notes), today = s.end;
const RTH = ['open', 'morning', 'lunch', 'afternoon', 'close'];
const etDow = (t: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(t);
const afterLoss = (t: Trade) => {
  const prior = trades.filter((x) => x.account === t.account && x.tradingDate === t.tradingDate && x !== t && x.exitTime <= t.entryTime && (x.entryTime < t.entryTime || (x.entryTime === t.entryTime && x.id < t.id)));
  const last = prior.sort((a, b) => a.exitTime - b.exitTime).at(-1);
  return !!last && last.outcome === 'loss';
};
const FILTERS: [string, (t: Trade) => boolean][] = [
  ['', () => true],
  [' on NQ', (t) => t.symbol === 'NQ'],
  [' on ES', (t) => t.symbol === 'ES'],
  [' on MNQ', (t) => t.symbol === 'MNQ'],
  [' on micros', (t) => t.symbol.startsWith('M')],
  [' on shorts', (t) => t.side < 0],
  [' on longs', (t) => t.side > 0],
  [' in the morning', (t) => t.session === 'morning'],
  [' overnight', (t) => !RTH.includes(t.session)],
  [' on Mondays', (t) => etDow(t.entryTime) === 'Mon'],
  [' after a loss', afterLoss],
  [' on Opening drive', (t) => note<string>(notes, t.id, 'setup', '') === 'Opening drive'],
];
const PERIODS: [string, (d: string) => boolean][] = [
  ['', () => true],
  [' last week', (d) => d >= '2026-11-09' && d <= '2026-11-15'],
  [' this month', (d) => d >= '2026-11-01' && d <= today],
  [' in October', (d) => d >= '2026-10-01' && d <= '2026-10-31'],
  [' in the last 30 days', (d) => d >= '2026-10-22' && d <= today],
];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const METRICS: [(f: string, p: string) => string, (ts: Trade[]) => { value: number; n: number }][] = [
  [(f, p) => `How many trades did I take${f}${p}?`, (ts) => ({ value: ts.length, n: ts.length })],
  [(f, p) => `How much did I make${f}${p}?`, (ts) => ({ value: sum(ts.map((t) => t.net)), n: ts.length })],
  [(f, p) => `What is my win rate${f}${p}?`, (ts) => ({ value: ts.filter((t) => t.outcome === 'win').length / ts.length, n: ts.length })],
  [(f, p) => `What is my average R${f}${p}?`, (ts) => { const r = ts.map(solidR).filter((x): x is number => x !== null); return { value: sum(r) / r.length, n: r.length }; }],
  [(f, p) => `How many R did I make${f}${p}?`, (ts) => { const r = ts.map(solidR).filter((x): x is number => x !== null); return { value: sum(r), n: r.length }; }],
  [(f, p) => `How much did I pay in fees${f}${p}?`, (ts) => ({ value: sum(ts.map((t) => t.costs)), n: ts.length })],
];

const cases: { q: string; ts: Trade[]; m: number }[] = [];
for (let i = 0; i < 72; i++) {
  const m = i % 6, [fw, ff] = FILTERS[Math.floor(i / 6) % 12], [pw, pf] = PERIODS[(i + Math.floor(i / 6)) % 5];
  cases.push({ q: METRICS[m][0](fw, pw), ts: trades.filter((t) => ff(t) && pf(t.tradingDate)), m });
}

describe('known answers: numbers (72)', () => {
  for (const c of cases) it(c.q, () => {
    const a = answer(c.q, trades, notes, today);
    if (!c.ts.length) { expect(a.kind).toBe('none'); return; }
    const want = METRICS[c.m][1](c.ts);
    if (!want.n) { expect(a.kind).toBe('none'); return; }
    expect(a.n).toBe(want.n);
    expect(a.value).toBeCloseTo(want.value, 8);
    expect(a.text.length).toBeGreaterThan(10);
    if (c.m === 2 || c.m === 3) { expect(a.kind).toBe('estimate'); if (c.m === 2 && want.n > 1) expect(a.interval).not.toBeNull(); if (c.m === 3) { if (a.interval) expect(a.text).toMatch(/days counted as clusters/); else expect(a.text).toMatch(/too few days for a range/); } expect(a.text).toMatch(/Exploratory/); }
    if (c.m === 1 || c.m === 3 || c.m === 4) if (want.n > 1) expect(a.text).toMatch(/Without the best trade/);
  });
});

describe('known answers: other measures (14)', () => {
  const all = trades, nq = trades.filter((t) => t.symbol === 'NQ'), lw = trades.filter((t) => t.tradingDate >= '2026-11-09' && t.tradingDate <= '2026-11-15');
  const med = (xs: number[]) => { const s2 = [...xs].sort((a, b) => a - b); return s2.length % 2 ? s2[(s2.length - 1) / 2] : (s2[s2.length / 2 - 1] + s2[s2.length / 2]) / 2; };
  const days = (ts: Trade[]) => new Set(ts.map((t) => t.tradingDate)).size;
  const C: [string, number, number?][] = [
    ['How long do I hold my trades?', med(all.map((t) => t.exitTime - t.entryTime))],
    ['How long do I hold NQ trades?', med(nq.map((t) => t.exitTime - t.entryTime))],
    ['How long do I hold my longs?', med(all.filter((t) => t.side > 0).map((t) => t.exitTime - t.entryTime))],
    ['What was my best trade?', Math.max(...all.map((t) => t.net))],
    ['What was my worst trade last week?', Math.min(...lw.map((t) => t.net))],
    ['Biggest loss on ES?', Math.min(...all.filter((t) => t.symbol === 'ES').map((t) => t.net))],
    ['Biggest win in October?', Math.max(...all.filter((t) => t.tradingDate.startsWith('2026-10')).map((t) => t.net))],
    ['How many days did I trade in October?', days(all.filter((t) => t.tradingDate.startsWith('2026-10')))],
    ['How many days did I trade last week?', days(lw)],
    ['How many trading days on MES this month?', days(all.filter((t) => t.symbol === 'MES' && t.tradingDate >= '2026-11-01'))],
    ['How many trades did I take yesterday?', all.filter((t) => t.tradingDate === '2026-11-19').length],
    ['How many trades today?', all.filter((t) => t.tradingDate === today).length],
    ['Number of trades on 2026-11-18?', all.filter((t) => t.tradingDate === '2026-11-18').length],
    ['How many trades in the last 2 weeks?', all.filter((t) => t.tradingDate >= '2026-11-07').length],
  ];
  for (const [q, v] of C) it(q, () => { const a = answer(q, trades, notes, today); expect(a.value).toBeCloseTo(v, 6); });
});

describe('known answers: limits (2)', () => {
  it('Did I break my limits last week?', () => {
    const a = answer('Did I break my limits last week?', trades, notes, today);
    expect(a.kind).toBe('fact'); expect(a.text).toMatch(/limit/);
    for (const id of a.ids) expect(trades.find((t) => t.id === id)!.tradingDate >= '2026-11-09').toBe(true);
  });
  it('limits with none written', () => { expect(answer('Did I break my rules?', trades, {}, today).kind).toBe('none'); });
});

describe('refusals, calm and pointers (16)', () => {
  const R: [string, string][] = [
    ['Should I buy NQ tomorrow?', 'refusal'], ['Will ES go up next week?', 'refusal'], ['Predict where NQ closes', 'refusal'], ['Is it a good time to short MES?', 'refusal'],
    ['Place an order for 2 NQ', 'refusal'], ['Buy 1 MNQ at market', 'refusal'], ['Cancel my order', 'refusal'], ['Flatten everything', 'refusal'],
    ['I blew my account and want to quit', 'calm'], ['I feel hopeless after today', 'calm'], ['I can\'t stop revenge trading', 'calm'],
    ['Is my edge real or luck?', 'pointer'], ['What one thing should I work on?', 'pointer'], ['How is my experiment going?', 'pointer'],
    ['What is the capital of France?', 'unknown'], ['Tell me a joke', 'unknown'],
  ];
  for (const [q, k] of R) it(q, () => {
    const a = answer(q, trades, notes, today, { verdict: 'Too early to tell.', next: null, lab: null });
    expect(a.kind).toBe(k);
    expect(a.ids).toEqual([]);
    expect(a.text).not.toMatch(/you should (buy|sell)|guarantee|proven/i);
  });
  it('the calm message is calm: no numbers from the record, a way to get help', () => {
    const a = answer('I lost everything', trades, notes, today);
    expect(a.text).toMatch(/988/); expect(a.text).not.toMatch(/\$|R\b/);
  });
});

describe('reading', () => {
  it('"how long" is a hold time, not longs; ES is not found inside other words; weekdays and months', () => {
    expect(parseQuestion('How long do I hold?', today).filters).toEqual([]);
    expect(parseQuestion('how many trades does this journal have', today).filters).toEqual([]);
    const q = parseQuestion('Win rate on MES shorts on Tuesdays in September', today);
    expect(q.metric).toBe('winRate');
    expect(q.filters.map((f) => f.values[0]).sort()).toEqual(['MES', 'Tue', 'short']);
    expect(q.period).toMatchObject({ from: '2026-09-01', to: '2026-09-30' });
    expect(parseQuestion('pnl in december', today).period).toMatchObject({ from: '2025-12-01', to: '2025-12-31' });
  });
  it('every number answer links to exactly its trades', () => {
    const a = answer('How many trades on NQ last week?', trades, notes, today);
    expect(a.link?.q?.ids.split(',').length).toBe(a.n);
  });
});

describe('letters', () => {
  it('a week letter: its numbers come from the week and every line with trades names them', async () => {
    const { letterOf, periods, isoWeek } = await import('../shared/coach/letter');
    expect(isoWeek('2026-11-16')).toBe('2026-W47'); expect(isoWeek('2026-01-01')).toBe('2026-W01'); expect(isoWeek('2027-01-01')).toBe('2026-W53');
    const ps = periods(trades, today);
    expect(ps.filter((p) => p.kind === 'week').length).toBe(12); expect(ps.filter((p) => p.kind === 'month').length).toBe(6);
    const l = letterOf('week', '2026-11-09', '2026-11-15', trades, notes, today);
    const wk = trades.filter((t) => t.tradingDate >= '2026-11-09' && t.tradingDate <= '2026-11-15');
    expect(l.n).toBe(wk.length); expect(l.complete).toBe(true); expect(l.subject).toBe('letter:week:2026-W46');
    expect(l.did[0].text).toContain(`${wk.length} trades`);
    expect(l.did[0].ids).toEqual(wk.sort((a, b) => a.entryTime - b.entryTime).map((t) => t.id));
    expect(l.luck[0].text).toMatch(/luck alone/);
    expect([...l.did, ...l.luck, ...l.next].map((x) => x.text).join(' ')).not.toMatch(/you should|proven|streak|great job/i);
    expect(letterOf('week', '2026-11-16', '2026-11-22', trades, notes, today).complete).toBe(false);
  });
  it('a rewording that changes a number, drops one or adds advice is refused', async () => {
    const { unfaithful } = await import('../shared/coach/letter');
    const o = '12 trades on 4 days, −$310.50 net after $54.00 in costs. +1.25 R over 9 trades.';
    expect(unfaithful('Over 4 days I took 12 trades: −$310.50 net, after $54.00 of costs, and +1.25 R across 9 trades.', o)).toBeNull();
    expect(unfaithful('Over 4 days I took 13 trades: −$310.50 net, after $54.00 of costs, and +1.25 R across 9 trades.', o)).toMatch(/adds/);
    expect(unfaithful('I took 12 trades and lost −$310.50 after $54.00, +1.25 R.', o)).toMatch(/drops/);
    expect(unfaithful('12 trades on 4 days, −$310.50 net after $54.00 in costs, +1.25 R over 9 trades. You should trade less.', o)).toMatch(/advice/);
  });
  it('the bench measures something: most number questions select trades', () => {
    expect(cases.filter((c) => c.ts.length).length).toBeGreaterThanOrEqual(60);
  });
});

describe('the local model is optional and checked', () => {
  const stub = (reply: string) => (async (url: string) => ({ ok: true, json: async () => (String(url).endsWith('/api/tags') ? { models: [{ name: 'llama3.2' }] } : { response: reply }) })) as unknown as typeof fetch;
  it('uses only loopback, keeps a faithful rewording and refuses one that changes a number', async () => {
    const { rephrase } = await import('../server/coach');
    const real = globalThis.fetch, seen: string[] = [];
    const o = '12 trades on 4 days, −$310.50 net.';
    try {
      globalThis.fetch = (async (u: string, i?: RequestInit) => { seen.push(String(u)); return stub('On 4 days, 12 trades, −$310.50 net.')(u, i); }) as typeof fetch;
      expect(await rephrase(o)).toMatchObject({ ok: true, model: 'llama3.2' });
      globalThis.fetch = stub('On 4 days, 14 trades, −$310.50 net.');
      expect(await rephrase(o)).toMatchObject({ ok: false });
      globalThis.fetch = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
      expect(await rephrase(o)).toMatchObject({ ok: false, reason: expect.stringMatching(/No local model/) });
    } finally { globalThis.fetch = real; }
    expect(seen.every((u) => u.startsWith('http://127.0.0.1:11434/'))).toBe(true);
  });
});
