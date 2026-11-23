/**
 * One trade as a case file, and the views of it that may only show the past: replay, blind grading, near twins and
 * exit counterfactuals. Every function here takes a moment and must give the same answer when everything after that
 * moment is deleted (tests/story.test.ts checks this). Pure.
 */
import { INSTRUMENTS, type Bar } from '../types';
import { buildContext } from './context';
import { fillsAgree, heldBracket } from './bars';
import { journalNotes } from './intent';
import { liveFills, type Basis, type Held, type JournalDoc, type Notes, type Testimony, type Trade } from './doc';
import type { JFill } from './model';
import { FACET_BY_KEY, type FacetRow } from './facets';

const MIN = 60_000, DAY = 86_400_000;

/** Everything written about a trade: its own words, its blind grades, its intent ticket and the day's plan. */
export function tradeHistory(doc: JournalDoc, t: Trade): Testimony[] {
  const intent = journalNotes(doc)[t.id]?.intent?.v;
  return doc.testimony.filter((e) => e.subject === t.id || e.subject === `grade:${t.id}` || (typeof intent === 'string' && e.subject === intent) || (e.subject === `day:${t.tradingDate}` && e.field === 'plan'));
}
export function tradeFills(doc: Pick<JournalDoc, 'fills' | 'voids'>, t: Pick<Trade, 'account' | 'fillIds'>): JFill[] {
  const ids = new Set(t.fillIds);
  return liveFills(doc).filter((f) => f.account === t.account && ids.has(f.id)).sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1));
}

// ── Case file ──────────────────────────────────────────────────────────────────────────────────────────────────
type Stage = 'knew' | 'planned' | 'did' | 'managed' | 'felt' | 'concluded';
const STAGES: { key: Stage; label: string }[] = [
  { key: 'knew', label: 'What I knew' }, { key: 'planned', label: 'What I planned' }, { key: 'did', label: 'What I did' },
  { key: 'managed', label: 'How I managed it' }, { key: 'felt', label: 'What I felt' }, { key: 'concluded', label: 'What I concluded' },
];
const STAGE_OF: Record<string, Stage> = {
  plan: 'knew', ticket: 'planned', withdrawn: 'planned', setup: 'planned', reason: 'planned', stop: 'planned', target: 'planned', confidence: 'planned', plannedR: 'planned', strategy: 'planned',
  emotion: 'felt', mistake: 'felt',
  notes: 'concluded', lesson: 'concluded', next: 'concluded', reviewed: 'concluded', blind: 'concluded', again: 'concluded', transcript: 'concluded', images: 'concluded', audio: 'concluded', tags: 'concluded', grade: 'concluded',
};
type When = 'before' | 'during' | 'after';
export type StoryItem =
  | { kind: 'word'; stage: Stage; at: number; when: When; field: string; value: unknown; version: number; basis: Basis; subject: string }
  | { kind: 'fill'; stage: Stage; at: number; when: When; role: 'entry' | 'add' | 'reduce' | 'exit'; side: 1 | -1; qty: number; price: number }
  | { kind: 'stop'; stage: Stage; at: number; when: When; price: number; first: boolean }
  | { kind: 'market'; stage: Stage; at: number; when: When; facts: Record<string, string> };
export interface CaseFile { stages: { key: Stage; label: string; items: StoryItem[] }[]; /** Words about planning written after the entry: hindsight, shown as such. */ latePlans: number }

export function caseFile(t: Trade, history: Testimony[], fills: JFill[]): CaseFile {
  const when = (at: number): When => (at < t.entryTime ? 'before' : at <= t.exitTime ? 'during' : 'after');
  const items: StoryItem[] = [];
  if (t.cx) items.push({ kind: 'market', stage: 'knew', at: t.entryTime - 1, when: 'before', facts: t.cx });
  const seen = new Map<string, number>();
  for (const e of history) {
    const stage = STAGE_OF[e.field];
    if (!stage) continue;
    const k = e.subject + '|' + e.field, v = (seen.get(k) ?? 0) + 1; seen.set(k, v);
    items.push({ kind: 'word', stage, at: e.at, when: when(e.at), field: e.field, value: e.value, version: v, basis: e.basis, subject: e.subject });
  }
  let pos = 0;
  fills.forEach((f, i) => {
    const before = pos; pos += f.side * f.qty;
    const role = i === 0 ? 'entry' : pos === 0 ? 'exit' : Math.sign(before) === f.side ? 'add' : 'reduce';
    items.push({ kind: 'fill', stage: role === 'entry' || role === 'exit' ? 'did' : 'managed', at: f.t, when: when(f.t), role, side: f.side, qty: f.qty, price: f.price });
  });
  // The broker's first stop came within seconds of the entry (its exact time is not kept); later ones are moves.
  if (t.risk.source === 'stop' && t.risk.stop !== null) items.push({ kind: 'stop', stage: 'planned', at: t.entryTime, when: 'during', price: t.risk.stop, first: true });
  t.risk.stopChanges.forEach((s) => items.push({ kind: 'stop', stage: 'managed', at: s.t, when: when(s.t), price: s.price, first: false }));
  items.sort((a, b) => a.at - b.at);
  const latePlans = items.filter((x) => x.kind === 'word' && x.stage === 'planned' && x.at > t.entryTime).length;
  return { stages: STAGES.map((s) => ({ ...s, items: items.filter((x) => x.stage === s.key) })), latePlans };
}

// ── Replay ─────────────────────────────────────────────────────────────────────────────────────────────────────
interface KnownLevel { name: string; price: number; from: 'plan' | 'market' }
export interface Frame {
  at: number; bars: Bar[]; fills: { t: number; price: number; side: 1 | -1; qty: number }[]; position: number;
  stop: number | null; target: number | null; levels: KnownLevel[];
  /** Words about the trade written by this moment (the plan is in levels). */
  words: Testimony[];
}
export interface ReplayInput { t: Pick<Trade, 'id' | 'symbol' | 'risk' | 'entryTime'>; bars: Bar[]; fills: JFill[]; history: Testimony[] }

const latest = (h: Testimony[], at: number, f: (e: Testimony) => boolean) => { let v: Testimony | null = null; for (const e of h) if (e.at <= at && f(e)) v = e; return v; };
/** What could be seen at `at`: complete bars, fills done, the stop and levels as known then, and words written by then. */
export function replayAt(o: ReplayInput, at: number): Frame {
  const bars = o.bars.filter((b) => b.t + MIN <= at);
  const fills = o.fills.filter((f) => f.t <= at).map((f) => ({ t: f.t, price: f.price, side: f.side, qty: f.qty }));
  const position = fills.reduce((p, f) => p + f.side * f.qty, 0);
  const own = (e: Testimony) => e.subject === o.t.id;
  const ticket = latest(o.history, at, (e) => e.field === 'ticket')?.value as { stop?: number | null; target?: number | null } | undefined;
  const typed = (f: 'stop' | 'target') => { const e = latest(o.history, at, (x) => own(x) && x.field === f); return typeof e?.value === 'number' ? e.value : null; };
  const broker = o.t.risk.stopChanges.filter((s) => s.t <= at).at(-1)?.price ?? (o.t.risk.source === 'stop' && at >= o.t.entryTime ? o.t.risk.stop : null);
  const stop = broker ?? typed('stop') ?? ticket?.stop ?? null, target = typed('target') ?? ticket?.target ?? null;
  const plan = latest(o.history, at, (e) => e.subject.startsWith('day:') && e.field === 'plan')?.value as { levels?: { name: string; price: number | null }[] } | undefined;
  // A day's plan may hold levels for the other index; keep those within 3% of the price known now.
  const ref = bars.at(-1)?.c ?? fills[0]?.price ?? null;
  const levels: KnownLevel[] = (plan?.levels ?? []).filter((l): l is { name: string; price: number } => typeof l.price === 'number' && (ref === null || Math.abs(l.price - ref) / ref < 0.03)).map((l) => ({ name: l.name || 'Plan level', price: l.price, from: 'plan' }));
  if (bars.length >= 2) {
    try {
      const c = buildContext({ symbol: o.t.symbol, asOf: at, price: bars[bars.length - 1].c, m1: bars, daily: [], source: { feed: 'imported bars', simulated: false } });
      // A market level that repeats one of my plan's (within a tick) is shown once, under my name for it.
      for (const l of c.levels.all) if (l.name !== 'Round number' && !levels.some((p) => p.from === 'plan' && Math.abs(p.price - l.price) <= INSTRUMENTS[o.t.symbol].tickSize)) levels.push({ name: l.name, price: l.price, from: 'market' });
    } catch { /* not enough bars for context */ }
  }
  const words = o.history.filter((e) => e.at <= at && !(e.subject.startsWith('day:')));
  return { at, bars, fills, position, stop, target, levels, words };
}
/** The same input with everything after `at` removed; replayAt must not tell them apart. */
export const cutAt = (o: ReplayInput, at: number): ReplayInput => ({
  t: { ...o.t, risk: { ...o.t.risk, stopChanges: o.t.risk.stopChanges.filter((s) => s.t <= at) } },
  bars: o.bars.filter((b) => b.t + MIN <= at), fills: o.fills.filter((f) => f.t <= at), history: o.history.filter((e) => e.at <= at),
});

// ── Blind grades ───────────────────────────────────────────────────────────────────────────────────────────────
interface Grade { grade: number; stage: 'entry' | 'regrade'; ms: number; why: string; seen: string }
/** A re-grade is only honest once memory has faded: at least this long after the first grade. */
export const REGRADE_AFTER = 14 * DAY;
export const gradeOf = (n: Notes, id: string) => { const c = n[`grade:${id}`]?.blind; return c ? { ...(c.v as Grade), at: c.at } : null; };
export const regradeOf = (n: Notes, id: string) => { const c = n[`grade:${id}`]?.again; return c ? { ...(c.v as Grade), at: c.at } : null; };

/** Trades to grade blind, newest first (bars, which the grade needs, are kept for recent days): trades never graded. */
export const toGrade = (trades: Trade[], n: Notes): Trade[] => trades.filter((t) => !gradeOf(n, t.id)).sort((a, b) => b.entryTime - a.entryTime);
/** Trades to re-grade: graded at least two weeks ago and not re-graded since; shown without date or earlier grade. */
export const toRegrade = (trades: Trade[], n: Notes, now: number): Trade[] => trades.filter((t) => { const g = gradeOf(n, t.id), r = regradeOf(n, t.id); return g && now - g.at >= REGRADE_AFTER && !(r && r.at > g.at); }).sort((a, b) => gradeOf(n, a.id)!.at - gradeOf(n, b.id)!.at);

export interface Consistency { n: number; same: number; within1: number; meanAbs: number | null }
/** How well my own re-grades agree with my first grades. Shown beside every use of a grade. */
export function consistency(trades: Pick<Trade, 'id'>[], n: Notes): Consistency {
  let k = 0, same = 0, w1 = 0, abs = 0;
  for (const t of trades) {
    const g = gradeOf(n, t.id), r = regradeOf(n, t.id);
    if (!g || !r || r.at <= g.at) continue;
    const d = Math.abs(g.grade - r.grade); k++; abs += d; if (d === 0) same++; if (d <= 1) w1++;
  }
  return { n: k, same: k ? same / k : 0, within1: k ? w1 / k : 0, meanAbs: k ? abs / k : null };
}
export const consistencyText = (c: Consistency): string =>
  c.n < 5 ? `my consistency is unknown: ${c.n} re-grade${c.n === 1 ? '' : 's'} so far, 5 needed` : `my re-grades agree within one point ${Math.round(c.within1 * 100)}% of the time, exactly ${Math.round(c.same * 100)}% (n = ${c.n})`;

// ── Near twins ─────────────────────────────────────────────────────────────────────────────────────────────────
/** Facts known at the entry, and only those. Words count only if every version was written before the entry. */
const TWIN_KEYS = ['root', 'kind', 'side', 'size', 'hours', 'session', 'time30', 'dow', 'roll', 'news', 'gap', 'onInventory', 'or30', 'ib', 'withVwap', 'priorValue', 'nearLevel', 'intermarket', 'volRegime', 'tradeNo', 'after', 'dayState'] as const;
export function entryFacts(t: Trade, row: FacetRow, n: Notes): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of TWIN_KEYS) { const v = row[k]; if (typeof v === 'string') out[k] = v; }
  const setup = n[t.id]?.setup;
  if (setup && typeof setup.v === 'string' && setup.v && setup.at <= t.entryTime) out.setup = setup.v;
  const typedLate = t.risk.source === 'typed' && (t.risk.typedAt ?? Infinity) > t.entryTime;
  out.planned = t.risk.source === 'stop' || (t.risk.source === 'typed' && !typedLate) ? 'yes' : 'no';
  return out;
}
export interface Twin { id: string; distance: number; compared: number; unknown: number; differ: { key: string; label: string; mine: string; theirs: string }[] }
const label = (k: string) => FACET_BY_KEY[k]?.label ?? (k === 'planned' ? 'Stop known at entry' : k);
/**
 * The nearest trades by entry facts. Distance = (facts that differ + half of my facts unknown for the other trade) /
 * my facts, so a trade is not "close" merely because little is known about it. 0 = the same in every fact.
 */
export function twins(i: number, facts: Record<string, string>[], ids: string[], k = 8, minCompared = 8): Twin[] {
  const me = facts[i], keys = Object.keys(me), out: Twin[] = [];
  facts.forEach((f, j) => {
    if (j === i) return;
    let compared = 0, unknown = 0; const differ: Twin['differ'] = [];
    for (const key of keys) { const a = me[key], b = f[key]; if (b === undefined) { unknown++; continue; } compared++; if (a !== b) differ.push({ key, label: label(key), mine: a, theirs: b }); }
    if (compared >= minCompared) out.push({ id: ids[j], distance: Math.round(((differ.length + unknown / 2) / keys.length) * 1000) / 1000, compared, unknown, differ });
  });
  return out.sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1)).slice(0, k);
}

// ── Exit counterfactuals ───────────────────────────────────────────────────────────────────────────────────────
interface ExitAlt { key: string; label: string; r: Held | null }
export interface Exits { stop: number; alts: ExitAlt[]; costR: number; coverage: number; taken: number | null }
/** COUNTERFACTUAL exits from the same entry and initial stop, on the trade's own bars (null when they do not hold the fills). A bar touching both is a range. */
export function exitAlternatives(t: Trade, bars: Bar[], sessionEnd: number): Exits | null {
  const stop = t.risk.stop;
  if (stop === null || !(t.risk.source === 'stop' || t.risk.source === 'typed')) return null;
  const risk = t.side * (t.entryAvg - stop);
  if (!(risk > 0) || !fillsAgree(t, bars)) return null;
  const pv = INSTRUMENTS[t.symbol].pointValue, at = (r: number) => Math.round((t.entryAvg + t.side * r * risk) * 4) / 4;
  const alts: ExitAlt[] = [];
  if (t.target !== null) alts.push({ key: 'planned', label: `Planned target ${t.target}`, r: heldBracket(t, stop, t.target, bars, sessionEnd) });
  for (const m of [1, 2, 3]) alts.push({ key: `t${m}`, label: `Target at ${m}R`, r: heldBracket(t, stop, at(m), bars, sessionEnd) });
  alts.push({ key: 'close', label: 'Stop only, out at the session end', r: heldBracket(t, stop, t.entryAvg + t.side * 1e6, bars, sessionEnd) });
  const from = Math.floor(t.entryTime / MIN) * MIN, want = Math.max(1, Math.round((sessionEnd - from) / MIN));
  const have = bars.filter((b) => b.t >= from && b.t < sessionEnd).length;
  return { stop, alts, costR: Math.round((t.costs / (risk * pv * t.qty)) * 1000) / 1000, coverage: Math.min(1, have / want), taken: t.risk.r };
}
