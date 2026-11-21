import { describe, expect, it } from 'vitest';
import { EMPTY_DAY, type DayPlan } from '../shared/journal/schema';
import type { JournalView } from '../shared/journal/view';
import { enqueue, overlay, planSync, requestFor, resolve, type NoteOp } from '../shared/journal/offline';
import { REARM_MS, guardrailWarnings, runAlerts, sanitizeRules, type AlertRule, type GuardState } from '../shared/alerts';
import type { Quote } from '../shared/types';

const T = Date.UTC(2026, 10, 21, 15, 0, 0);
function view(days: JournalView['days'] = {}, notes: Record<string, string> = {}): JournalView {
  return {
    schemaVersion: 2, open: [], summary: {} as JournalView['summary'], settings: {} as JournalView['settings'], edits: [], setups: {}, days,
    trades: Object.entries(notes).map(([id, n]) => ({ id, annotation: { setup: '', strategy: '', notes: n, tags: [], screenshots: [], grade: null } }) as unknown as JournalView['trades'][number]),
  };
}
const dayOp = (field: 'sessionNotes' | 'review', base: string, value: string, at = T): NoteOp => ({ target: { kind: 'day', date: '2026-11-20', field }, base, value, at });
const noteOp = (base: string, value: string): NoteOp => ({ target: { kind: 'trade', tradeId: 't1', field: 'notes' }, base, value, at: T });

describe('offline notes', () => {
  it('coalesces edits of one field, keeping the first base, and drops edits back to the original', () => {
    let ob = enqueue([], dayOp('review', 'old', 'a'));
    ob = enqueue(ob, dayOp('review', 'a', 'ab', T + 1));
    expect(ob).toHaveLength(1);
    expect(ob[0]).toMatchObject({ base: 'old', value: 'ab', at: T + 1 });
    expect(enqueue(ob, dayOp('review', 'ab', 'old'))).toEqual([]);
    expect(enqueue([], noteOp('x', 'x'))).toEqual([]);
  });
  it('overlay shows queued edits without touching the original view', () => {
    const v = view({ '2026-11-20': { ...EMPTY_DAY, review: 'old' } }, { t1: 'n' });
    const o = overlay(v, [dayOp('review', 'old', 'new'), noteOp('n', 'n2')]);
    expect(o.days['2026-11-20'].review).toBe('new');
    expect(o.trades[0].annotation.notes).toBe('n2');
    expect(v.days['2026-11-20'].review).toBe('old');
    expect(overlay(v, [])).toBe(v);
  });
  it('sends unchanged-on-server edits, skips already-applied ones, and flags real conflicts', () => {
    const server = view({ '2026-11-20': { ...EMPTY_DAY, review: 'old', sessionNotes: 'edited on desktop' } }, { t1: 'mine' });
    const p = planSync([dayOp('review', 'old', 'new'), dayOp('sessionNotes', '', 'phone'), noteOp('', 'mine')], server);
    expect(p.send.map((o) => o.target.field)).toEqual(['review']);
    expect(p.done.map((o) => o.target.kind)).toEqual(['trade']);
    expect(p.conflicts).toHaveLength(1);
    expect(p.conflicts[0].server).toBe('edited on desktop');
  });
  it('a note on a trade that no longer exists is a conflict, never sent', () => {
    const p = planSync([noteOp('a', 'b')], view({}, {}));
    expect(p.conflicts[0].server).toBeNull();
    expect(resolve(p.conflicts[0], 'mine')).toBeNull();
  });
  it('resolves conflicts: mine, theirs, or both (text joined, nothing lost)', () => {
    const c = { op: dayOp('review', 'old', 'phone text'), server: 'desktop text' };
    expect(resolve(c, 'mine')).toBe('phone text');
    expect(resolve(c, 'theirs')).toBeNull();
    const both = resolve(c, 'both') as string;
    expect(both.startsWith('desktop text\n\n— Written offline 2026-11-21 15:00 UTC —\nphone text')).toBe(true);
    const plan = (levels: string, bias: DayPlan['bias']): DayPlan => ({ bias, levels, scenarios: '', maxLoss: null });
    const pc = { op: { target: { kind: 'day' as const, date: '2026-11-20', field: 'plan' as const }, base: plan('', ''), value: plan('21500', 'long'), at: T }, server: plan('21400', 'short') };
    expect(resolve(pc, 'both')).toMatchObject({ bias: 'long', levels: expect.stringContaining('21400') });
    expect((resolve(pc, 'both') as DayPlan).levels).toContain('21500');
  });
  it('builds the same gateway requests the online editor uses', () => {
    expect(requestFor({ kind: 'day', date: '2026-11-20', field: 'review' }, 'x')).toEqual({ path: '/api/journal/day', body: { date: '2026-11-20', patch: { review: 'x' } } });
    expect(requestFor({ kind: 'trade', tradeId: 't1', field: 'notes' }, 'y')).toEqual({ path: '/api/journal/annotate', body: { id: 't1', patch: { notes: 'y' } } });
  });
});

const q = (last: number, extra: Partial<Quote['levels']> = {}): Quote => ({
  symbol: 'NQ', t: T, bid: null, ask: null, bidSize: 0, askSize: 0, last, lastSize: 0,
  levels: { dayStart: 1, high: 100, low: 90, vwap: 95, pdh: 110, pdl: 80, poc: 96, vah: 99, val: 91, ...extra } as Quote['levels'],
  analytics: { atrRatio: 1, volRatio: 1, divergence: 0, bookImbalance: 0 } as unknown as Quote['analytics'],
});
const rule = (p: Partial<AlertRule>): AlertRule => ({ id: 'r1', symbol: 'NQ', kind: 'price', value: 100, once: true, on: true, note: '', lastFired: 0, ...p });

describe('server-side alerts', () => {
  it('a one-shot price alert fires once on a cross and switches off', () => {
    const r1 = runAlerts([rule({ note: 'breakout' })], q(100.25), q(99.75), T);
    expect(r1.fired.map((f) => f.text)).toEqual(['NQ crossed 100.00 (last 100.25) — breakout']);
    expect(r1.rules[0]).toMatchObject({ on: false, lastFired: T });
    expect(runAlerts(r1.rules, q(99), q(101), T + REARM_MS * 2).fired).toEqual([]);
  });
  it('repeating alerts re-arm after 30 s; other symbols and no-cross ticks are ignored', () => {
    const rules = [rule({ once: false })];
    let r = runAlerts(rules, q(101), q(99), T);
    expect(r.fired).toHaveLength(1);
    expect(runAlerts(r.rules, q(99), q(101), T + 10_000).fired).toEqual([]);
    r = runAlerts(r.rules, q(99), q(101), T + REARM_MS + 1);
    expect(r.fired).toHaveLength(1);
    expect(runAlerts([rule({})], q(98), q(97), T).fired).toEqual([]);
    expect(runAlerts([rule({ symbol: 'ES' })], q(101), q(99), T).fired).toEqual([]);
    expect(runAlerts([rule({})], q(101), undefined, T).fired).toEqual([]);
  });
  it('sanitizes rules from the browser', () => {
    const out = sanitizeRules([rule({}), rule({}), { ...rule({ id: 'x' }), kind: 'nope' }, { ...rule({ id: 'y' }), symbol: 'BTC' }, 5, { ...rule({ id: 'z' }), note: 'n'.repeat(500), value: Number.NaN }]);
    expect(out?.map((r) => r.id)).toEqual(['r1', 'z']);
    expect(out?.[1].note).toHaveLength(80);
    expect(out?.[1].value).toBe(0);
    expect(sanitizeRules('x')).toBeNull();
  });
});

describe('guardrail warnings', () => {
  const g = (p: Partial<GuardState>): GuardState => ({ account: 'PAPER-001', dayStart: 1, net: 0, maxDailyLoss: 1000, warnAtPct: 75, enabled: true, locked: false, lockReason: null, positions: [], ...p });
  it('warns once per day at the loss threshold, and reports a lockout instead once locked', () => {
    expect(guardrailWarnings(g({ net: -700 }), [], T, new Set())).toEqual([]);
    const w = guardrailWarnings(g({ net: -760 }), [], T, new Set());
    expect(w.map((x) => x.title)).toEqual(['PAPER-001: 76% of today’s loss limit used']);
    expect(guardrailWarnings(g({ net: -800 }), [], T, new Set([w[0].key]))).toEqual([]);
    const l = guardrailWarnings(g({ net: -1000, locked: true, lockReason: 'daily loss limit of $1000 reached' }), [], T, new Set([w[0].key]));
    expect(l[0].title).toBe('PAPER-001: trading locked');
    expect(guardrailWarnings(g({ net: -760, dayStart: 2 }), [], T, new Set([w[0].key]))).toHaveLength(1); // new day re-arms
  });
  it('warns about high-impact news within 10 minutes only while a position is open', () => {
    const ev = [{ t: T + 8 * 60_000, title: 'CPI', impact: 'high' }, { t: T + 5 * 60_000, title: 'Speech', impact: 'medium' }, { t: T + 30 * 60_000, title: 'FOMC', impact: 'high' }];
    expect(guardrailWarnings(g({}), ev, T, new Set())).toEqual([]);
    const w = guardrailWarnings(g({ positions: [{ symbol: 'NQ', qty: -2 }] }), ev, T, new Set());
    expect(w).toHaveLength(1);
    expect(w[0].body).toBe('CPI — you are short 2 NQ. Volatility and slippage often jump at the release.');
  });
});
