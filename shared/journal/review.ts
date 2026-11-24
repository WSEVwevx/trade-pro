/**
 * What the screens show, computed from trades and testimony. Pure. Every claim carries n, the effect, its uncertainty,
 * the strongest evidence against it, its trades and its level.
 */
import { fit, interval95, tradesNeeded, type Interval95 } from '../evidence/stats';
import type { MTrade } from '../evidence/trade';
import { DETECTORS, runAll, type DetectorKey, type Finding } from '../mirror/detectors';
import { DISABLED } from '../mirror/disabled';
import { powerAt, silenceMeans } from '../mirror/silence';
import { daySchedule, tradingDate } from './spec';
import { isReal, note, solidR, type Notes, type Provenance, type Trade } from './doc';

export type Level = 'EXPLORATORY' | 'PRE-REGISTERED' | 'REPLICATED';
export interface Claim {
  key: string; title: string; question: string;
  /** What it says, in one plain sentence. */
  says: string;
  n: number; effect: number | null; unit: string; interval: Interval95 | null;
  level: Level;
  /** The strongest evidence for and against, in words. */
  for: string; against: string;
  ids: string[];
  /** held: the check found something, but the record is too incomplete for the app to say it. */
  state: 'found' | 'nothing' | 'too-early' | 'held';
  /** For silence: how often this check finds a typical case with this many trades. */
  power: number | null;
}

export const toM = (trades: Trade[], notes: Notes): MTrade[] => trades.map((t) => ({
  id: t.id, account: t.account, sym: t.symbol, date: t.tradingDate, entry: t.entryTime, exit: t.exitTime, qty: t.qty, net: t.net,
  r: solidR(t), risk: solidR(t) !== null ? t.risk.riskDollars : null, setup: note(notes, t.id, 'setup', ''),
  heldR: t.held && !t.held.ambiguous ? t.held.lo : null,
}));

const r2 = (x: number) => Math.round(x * 100) / 100;
const fmtR = (x: number) => `${x < 0 ? '−' : x > 0 ? '+' : ''}${Math.abs(x).toFixed(2)} R`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** The answer to "skill, luck, or too early to tell?", from trades with a known stop only. */
export interface Verdict {
  state: 'skill' | 'harm' | 'too-early' | 'no-data';
  n: number; days: number; meanR: number | null; interval: Interval95 | null;
  /** More trades needed before an edge this size would be visible, if any. */
  more: number | null;
  /** Mean R without the three best trades. */
  withoutBest3: number | null;
  sentence: string;
}
/** How long `more` trades take at my own pace (trades with a known stop per trading day, about 21 trading days a month). */
export const pace = (more: number, n: number, days: number): string => {
  if (!days || !n) return '';
  const months = more / (n / days) / 21;
  return months < 1.5 ? ', within about a month at my pace' : months < 24 ? `, about ${Math.round(months)} months at my pace` : `, about ${Math.round(months / 12)} years at my pace`;
};
export function verdictOf(trades: Trade[], fired: Set<DetectorKey>): Verdict {
  const rs = trades.map((t) => [solidR(t), t.tradingDate] as const).filter((x): x is [number, string] => x[0] !== null);
  if (rs.length < 3) return { state: 'no-data', n: rs.length, days: 0, meanR: null, interval: null, more: null, withoutBest3: null, sentence: 'Not enough trades with a known stop to say anything.' };
  const f = fit(rs.map((x) => x[0]), null, rs.map((x) => x[1]));
  const days = new Set(rs.map((x) => x[1])).size;
  const sorted = rs.map((x) => x[0]).sort((a, b) => b - a), rest = sorted.slice(3);
  const withoutBest3 = rest.length ? rest.reduce((a, b) => a + b, 0) / rest.length : null;
  if (!f) return { state: 'too-early', n: rs.length, days, meanR: null, interval: null, more: null, withoutBest3, sentence: 'Too few trading days to separate skill from luck.' };
  const state = fired.has('edge') ? 'skill' : fired.has('harm') ? 'harm' : 'too-early';
  const more = state === 'too-early' ? tradesNeeded(f.est, f.sd, rs.length) : null;
  const iv = interval95(f);
  const sentence = state === 'skill' ? `An edge, beyond what luck explains: ${fmtR(f.est)} a trade.`
    : state === 'harm' ? `A loss per unit of risk, beyond what luck explains: ${fmtR(f.est)} a trade.`
    : more === Infinity || more === null ? `Too early to tell. ${fmtR(f.est)} a trade so far; the range still includes zero.`
    : `Too early to tell. If the true average were ${fmtR(f.est)}, about ${more.toLocaleString('en-US')} more trades would show it${pace(more, rs.length, days)}.`;
  return { state, n: rs.length, days, meanR: f.est, interval: iv, more: more === Infinity ? null : more, withoutBest3, sentence };
}

const SAYS: Record<DetectorKey, (f: Finding) => string> = {
  edge: (f) => `Positive expectancy: ${fmtR(f.effect)} a trade.`,
  harm: (f) => `Negative expectancy: ${fmtR(f.effect)} a trade.`,
  revenge: (f) => `After a loss, ${pct((f.base ?? 0) + f.effect)} of next trades start within 5 minutes; after a win, ${pct(f.base ?? 0)}.`,
  sizecreep: (f) => `Size rises through the day: about ${pct(Math.exp(f.effect) - 1)} more contracts a trade.`,
  fatigue: (f) => `From the 6th trade of a day: ${fmtR(f.effect)} a trade against the earlier ones.`,
  earlyexit: (f) => `Leaving the planned bracket alone would have added ${fmtR(f.effect)} a trade (COUNTERFACTUAL).`,
  decay: (f) => `The most-traded setup loses ${fmtR(-f.effect)} per 100 trades.`,
  missing: (f) => `${f.effect} statement day${f.effect === 1 ? '' : 's'} differ from the journal.`,
};

/** Behaviour checks as claims. Rules were fixed and scored on the Truth Bench before any of my trades were seen. */
export function claimsOf(trades: Trade[], notes: Notes, statements: { date: string; net: number; contracts: number }[] = []): { claims: Claim[]; fired: Set<DetectorKey>; verdict: Verdict } {
  const m = toM(trades, notes), keys = DETECTORS.map((d) => d.key).filter((k) => !DISABLED.includes(k));
  const { findings, fired } = runAll({ trades: m, statements }, keys);
  const dateOf = new Map(m.map((t) => [t.id, t.date])), daysOf = (ids: string[]) => new Set(ids.map((id) => dateOf.get(id))).size;
  const claims = findings.map((f): Claim => {
    const d = DETECTORS.find((x) => x.key === f.key)!, found = fired.has(f.key), power = powerAt(f.key, f.n);
    const crosses = f.interval ? f.interval.lo <= 0 && f.interval.hi >= 0 : true;
    return {
      key: f.key, title: d.title, question: d.question,
      says: f.why ? f.why : found ? SAYS[f.key](f) : silenceMeans(f.key, f.n),
      n: f.n, effect: f.why ? null : r2(f.effect), unit: f.unit, interval: f.interval, level: 'PRE-REGISTERED',
      for: f.why ? '—' : `e-value ${f.e >= 1000 ? '>1000' : f.e.toFixed(1)} (needs ${found ? 'and passes' : 'to pass'} the correction across ${DETECTORS.length} checks)`,
      against: f.why ? '—' : found ? (crosses ? 'The fixed 95% interval still touches zero.' : `${f.n} trades on ${daysOf(f.ids) || '?'} days; one regime could explain it.`) : power !== null && power < 0.5 ? `This check is weak at ${f.n} trades (finds a typical case ${pct(power)} of the time).` : 'Nothing found by a check that usually would.',
      ids: f.ids, state: f.why ? 'too-early' : found ? 'found' : 'nothing', power,
    };
  });
  return { claims, fired, verdict: verdictOf(trades, fired) };
}

// ── Days ───────────────────────────────────────────────────────────────────
export interface DayCell { date: string; state: 'traded' | 'no-trade' | 'unknown' | 'closed' | 'future'; n: number; net: number; r: number | null; rTrades: number }
/** Every weekday from `from` to `to`. A day with a regular session, no trades and no word from me is unknown, not flat; a day without one (holiday) is closed. */
export function daysBetween(trades: Trade[], notes: Notes, from: string, to: string, today: string): DayCell[] {
  const by = new Map<string, Trade[]>();
  for (const t of trades) { const l = by.get(t.tradingDate); if (l) l.push(t); else by.set(t.tradingDate, [t]); }
  const out: DayCell[] = [];
  for (let t = Date.parse(from + 'T12:00:00Z'); t <= Date.parse(to + 'T12:00:00Z'); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10), dow = new Date(t).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const l = by.get(date) ?? [], rs = l.map(solidR).filter((x): x is number => x !== null);
    const state: DayCell['state'] = date > today ? 'future' : l.length ? 'traded' : daySchedule(date).rth === null ? 'closed' : note(notes, `day:${date}`, 'noTrade', '') ? 'no-trade' : 'unknown';
    out.push({ date, state, n: l.length, net: r2(l.reduce((a, x) => a + x.net, 0)), r: rs.length ? r2(rs.reduce((a, b) => a + b, 0)) : null, rTrades: rs.length });
  }
  return out;
}

/** How complete the record is, and so how much the app may claim. */
export interface Completeness { score: number; parts: { label: string; have: number; of: number }[]; limit: 'full' | 'cautious' | 'none' }
export function completenessOf(trades: Trade[], notes: Notes, days: DayCell[]): Completeness {
  const n = trades.length || 1;
  const parts = [
    { label: 'Trades with a known stop', have: trades.filter((t) => solidR(t) !== null).length, of: trades.length },
    { label: 'Trades reviewed', have: trades.filter((t) => note(notes, t.id, 'reviewed', false)).length, of: trades.length },
    { label: 'Trades with a setup', have: trades.filter((t) => note(notes, t.id, 'setup', '')).length, of: trades.length },
    { label: 'Session days accounted for', have: days.filter((d) => d.state === 'traded' || d.state === 'no-trade').length, of: days.filter((d) => d.state !== 'closed' && d.state !== 'future').length },
  ];
  const score = Math.round((parts.reduce((a, p) => a + (p.of ? p.have / p.of : 1), 0) / parts.length) * 100);
  return { score: trades.length ? score : 0, parts, limit: !trades.length || n < 1 || score < 50 ? 'none' : score < 80 ? 'cautious' : 'full' };
}

/** Trades of a source, real only unless asked. Never mixed silently: the caller shows which sources are in. */
export function bySource(trades: Trade[], show: Provenance[] | 'real'): Trade[] {
  return show === 'real' ? trades.filter((t) => isReal(t.prov)) : trades.filter((t) => show.includes(t.prov));
}
export const dayOf = (t: number) => tradingDate(t);

/**
 * The record's completeness limits what may be claimed. Below 50% nothing found is said (it is shown as held back,
 * with why), and the verdict cannot be more than "too early". From 50% to 80% findings are said with the gap named as
 * the first piece of evidence against them, and no experiment is suggested from them.
 */
export function gateClaims(claims: Claim[], verdict: Verdict, c: Completeness): { claims: Claim[]; verdict: Verdict; suggest: boolean } {
  if (c.limit === 'full') return { claims, verdict, suggest: true };
  const gap = `The record is ${c.score}% complete; what is missing could change this.`;
  if (c.limit === 'cautious') return { claims: claims.map((x) => (x.state === 'found' ? { ...x, against: `${gap} ${x.against}` } : x)), verdict, suggest: false };
  const held = claims.map((x): Claim => (x.state === 'found' ? { ...x, state: 'held', says: `Held back. ${x.says} But the record is only ${c.score}% complete, and a finding on an incomplete record can come from what is missing.`, against: gap } : x));
  const v: Verdict = verdict.state === 'skill' || verdict.state === 'harm' ? { ...verdict, state: 'too-early', sentence: `Too early to tell. The record is ${c.score}% complete, below the 50% needed before anything is judged. ${verdict.sentence}` } : verdict;
  return { claims: held, verdict: v, suggest: false };
}
