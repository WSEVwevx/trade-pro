/**
 * MIRROR · What my own record says about me, each with n, an effect, its uncertainty and the strongest evidence
 * against it. Nothing here says why: these are associations in my trades, not causes (rule 7). Pure.
 */
import { eBH, fit, interval95, type Interval95 } from '../evidence/stats';
import { wilson, type Interval } from '../journal/metrics';
import { solidR, type Notes, type Trade } from '../journal/doc';
import { settingsOf } from '../journal/doc';
import { gradeOf } from '../journal/story';
import { hoursOf, type FacetRow } from '../journal/facets';
import { explore, EXPLORE_FDR, type Comparison, type ERow } from './explore';

const r2 = (x: number) => Math.round(x * 100) / 100;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// ── Luck split ─────────────────────────────────────────────────────────────────────────────────────────────────
export interface LuckSplit { n: number; total: number; edge: Interval95 | null; luck: number; sd: number }
/**
 * Total R, against the spread luck alone gives a trader with no edge at this many trades (±1.96·sd·√n), and the
 * total an edge would explain (the mean's interval × n).
 */
export function luckSplit(trades: Trade[]): LuckSplit | null {
  const rs = trades.map((t) => [solidR(t), t.tradingDate] as const).filter((x): x is [number, string] => x[0] !== null);
  const f = fit(rs.map((x) => x[0]), null, rs.map((x) => x[1]));
  if (!f) return null;
  const iv = interval95(f), n = rs.length;
  return { n, total: r2(rs.reduce((a, x) => a + x[0], 0)), edge: { lo: r2(iv.lo * n), hi: r2(iv.hi * n) }, luck: r2(1.96 * f.sd * Math.sqrt(n)), sd: f.sd };
}

// ── Calibration ────────────────────────────────────────────────────────────────────────────────────────────────
interface CalBin { label: string; n: number; said: number; won: Interval | null }
export interface Calibration { n: number; late: number; brier: number | null; base: number | null; over: Interval95 | null; overMean: number | null; bins: CalBin[]; winRate: number | null }
const BINS: [number, number, string][] = [[0, 50, 'under 50%'], [50, 60, '50–59%'], [60, 70, '60–69%'], [70, 80, '70–79%'], [80, 101, '80% or more']];
/**
 * Confidence written BEFORE the entry against whether the trade won. Brier score (lower is better) beside the score
 * of always saying my own win rate; over-confidence = mean confidence − win rate, with a day-clustered interval.
 * Confidence written after the entry is counted as late and left out: it knew too much.
 */
export function calibration(trades: Trade[], notes: Notes): Calibration {
  const pts: { p: number; o: number; d: string }[] = [];
  let late = 0;
  for (const t of trades) {
    const c = notes[t.id]?.confidence;
    if (!c || typeof c.v !== 'number') continue;
    if (c.at > t.entryTime) { late++; continue; }
    pts.push({ p: c.v / 100, o: t.outcome === 'win' ? 1 : 0, d: t.tradingDate });
  }
  const n = pts.length;
  if (!n) return { n, late, brier: null, base: null, over: null, overMean: null, bins: [], winRate: null };
  const wr = mean(pts.map((x) => x.o)), brier = mean(pts.map((x) => (x.p - x.o) ** 2));
  const f = fit(pts.map((x) => x.p - x.o), null, pts.map((x) => x.d));
  const bins = BINS.map(([lo, hi, label]) => { const b = pts.filter((x) => x.p * 100 >= lo && x.p * 100 < hi); return { label, n: b.length, said: b.length ? mean(b.map((x) => x.p)) : 0, won: wilson(b.reduce((a, x) => a + x.o, 0), b.length) }; }).filter((b) => b.n > 0);
  return { n, late, brier: Math.round(brier * 1000) / 1000, base: Math.round(wr * (1 - wr) * 1000) / 1000, over: f ? interval95(f) : null, overMean: f ? f.est : mean(pts.map((x) => x.p - x.o)), bins, winRate: wr };
}

// ── Decision × outcome ─────────────────────────────────────────────────────────────────────────────────────────
interface GradeRow { grade: number; n: number; meanR: number | null; won: number }
export interface DecisionOutcome { n: number; rows: GradeRow[]; cells: { goodWin: number; goodLoss: number; poorWin: number; poorLoss: number }; gap: Interval95 | null; gapEst: number | null; ids: { goodLoss: string[]; poorWin: string[] } }
/** Blind grades (good = 4–5, poor = 1–2) against outcomes. Good decisions that lost are the bad luck; poor ones that won are the dangerous luck. */
export function decisionOutcome(trades: Trade[], notes: Notes): DecisionOutcome {
  const g = trades.map((t) => ({ t, g: gradeOf(notes, t.id)?.grade ?? null, r: solidR(t) })).filter((x): x is { t: Trade; g: number; r: number | null } => x.g !== null);
  const rows = [1, 2, 3, 4, 5].map((k) => { const xs = g.filter((x) => x.g === k), rs = xs.map((x) => x.r).filter((r): r is number => r !== null); return { grade: k, n: xs.length, meanR: rs.length ? r2(mean(rs)) : null, won: xs.filter((x) => x.t.outcome === 'win').length }; });
  const good = g.filter((x) => x.g >= 4), poor = g.filter((x) => x.g <= 2), win = (x: { t: Trade }) => x.t.outcome === 'win';
  const both = [...good, ...poor].filter((x) => x.r !== null);
  const f = both.length >= 6 ? fit(both.map((x) => x.r!), both.map((x) => (x.g >= 4 ? 1 : 0)), both.map((x) => x.t.tradingDate)) : null;
  return {
    n: g.length, rows, cells: { goodWin: good.filter(win).length, goodLoss: good.filter((x) => !win(x)).length, poorWin: poor.filter(win).length, poorLoss: poor.filter((x) => !win(x)).length },
    gap: f ? interval95(f) : null, gapEst: f ? r2(f.est) : null, ids: { goodLoss: good.filter((x) => !win(x)).map((x) => x.t.id), poorWin: poor.filter(win).map((x) => x.t.id) },
  };
}

// ── Say vs do ──────────────────────────────────────────────────────────────────────────────────────────────────
interface LimitCheck { key: string; said: string; broke: number; of: number; unit: 'days' | 'trades'; ids: string[]; dates: string[] }
export interface SayDo { limits: LimitCheck[]; ticked: { days: number; contradicted: string[] } }
/** The limits I set, against what I did; and days I ticked every rule while breaking a limit that day. */
export function sayVsDo(trades: Trade[], notes: Notes): SayDo {
  const L = settingsOf(notes).limits, byDay = new Map<string, Trade[]>();
  for (const t of [...trades].sort((a, b) => a.entryTime - b.entryTime)) { const k = t.account + '|' + t.tradingDate; byDay.set(k, [...(byDay.get(k) ?? []), t]); }
  const days = [...byDay.values()], out: LimitCheck[] = [];
  const dayRule = (key: string, said: string, bad: (d: Trade[]) => Trade[]) => { const hit = days.map((d) => ({ d, x: bad(d) })).filter((h) => h.x.length); out.push({ key, said, broke: hit.length, of: days.length, unit: 'days', ids: hit.flatMap((h) => h.x.map((t) => t.id)), dates: hit.map((h) => h.d[0].tradingDate) }); };
  if (L.maxTrades > 0) dayRule('maxTrades', `At most ${L.maxTrades} trades a day`, (d) => d.slice(L.maxTrades));
  if (L.maxLossDay > 0) dayRule('maxLossDay', `Stop for the day after losing $${L.maxLossDay}`, (d) => { let pnl = 0; const after: Trade[] = []; for (const t of d) { if (pnl <= -L.maxLossDay) after.push(t); pnl += t.net; } return after; });
  if (L.lossesInRow > 0) dayRule('lossesInRow', `Stop after ${L.lossesInRow} losses in a row`, (d) => { let run = 0; const after: Trade[] = []; for (const t of d) { if (run >= L.lossesInRow) after.push(t); run = t.outcome === 'loss' ? run + 1 : 0; } return after; });
  if (L.maxContracts > 0) { const x = trades.filter((t) => t.maxPos > L.maxContracts); out.push({ key: 'maxContracts', said: `At most ${L.maxContracts} contracts`, broke: x.length, of: trades.length, unit: 'trades', ids: x.map((t) => t.id), dates: [...new Set(x.map((t) => t.tradingDate))] }); }
  if (L.cooldownMin > 0) {
    const x: Trade[] = []; let after = 0;
    for (const d of days) for (let i = 1; i < d.length; i++) { const p = d[i - 1]; if (p.outcome !== 'loss' || p.exitTime > d[i].entryTime) continue; after++; if (d[i].entryTime - p.exitTime < L.cooldownMin * 60_000) x.push(d[i]); }
    out.push({ key: 'cooldownMin', said: `Wait ${L.cooldownMin} minutes after a loss`, broke: x.length, of: after, unit: 'trades', ids: x.map((t) => t.id), dates: [...new Set(x.map((t) => t.tradingDate))] });
  }
  const broken = new Set(out.flatMap((l) => (l.unit === 'days' ? l.dates : l.dates)));
  const ticked = Object.entries(notes).filter(([k, v]) => k.startsWith('day:') && v.rules && typeof v.rules.v === 'object' && v.rules.v && Object.values(v.rules.v as Record<string, boolean>).length && Object.values(v.rules.v as Record<string, boolean>).every(Boolean)).map(([k]) => k.slice(4));
  return { limits: out, ticked: { days: ticked.length, contradicted: ticked.filter((d) => broken.has(d)).sort() } };
}

// ── Lessons ────────────────────────────────────────────────────────────────────────────────────────────────────
export interface LessonRow { mistake: string; lesson: string; at: number; before: Interval | null; after: Interval | null; nBefore: number; nAfter: number; idsAfter: string[] }
/** For each mistake, the first lesson written about it: how often the mistake came before and after that day. */
export function lessons(trades: Trade[], notes: Notes): LessonRow[] {
  const mk = (t: Trade) => { const v = notes[t.id]?.mistake?.v; return Array.isArray(v) ? (v as string[]).map((x) => x.toLowerCase()) : []; };
  const first = new Map<string, { lesson: string; at: number }>();
  for (const t of trades) {
    const l = notes[t.id]?.lesson;
    if (!l || typeof l.v !== 'string' || !l.v.trim()) continue;
    for (const m of mk(t)) { const f = first.get(m); if (!f || l.at < f.at) first.set(m, { lesson: l.v, at: l.at }); }
  }
  return [...first].map(([m, f]) => {
    const before = trades.filter((t) => t.entryTime < f.at), after = trades.filter((t) => t.entryTime >= f.at);
    const hb = before.filter((t) => mk(t).includes(m)).length, ha = after.filter((t) => mk(t).includes(m));
    return { mistake: m, lesson: f.lesson, at: f.at, before: wilson(hb, before.length), after: wilson(ha.length, after.length), nBefore: before.length, nAfter: after.length, idsAfter: ha.map((t) => t.id) };
  }).sort((a, b) => b.nAfter - a.nAfter || a.mistake.localeCompare(b.mistake));
}

// ── Cost ranges ────────────────────────────────────────────────────────────────────────────────────────────────
export interface CostRange { n: number; perTrade: Interval95; total: Interval95; est: number }
/** What a group of trades cost against the rest, in R: (group mean − rest mean) × group size, as a 95% range. */
export function costOf(ids: string[], trades: Trade[]): CostRange | null {
  const set = new Set(ids), rows = trades.map((t) => ({ r: solidR(t), g: set.has(t.id), d: t.tradingDate })).filter((x): x is { r: number; g: boolean; d: string } => x.r !== null);
  const n = rows.filter((x) => x.g).length;
  if (n < 5 || rows.length - n < 5) return null;
  const f = fit(rows.map((x) => x.r), rows.map((x) => (x.g ? 1 : 0)), rows.map((x) => x.d));
  if (!f) return null;
  const iv = interval95(f);
  return { n, est: r2(f.est * n), perTrade: { lo: r2(iv.lo), hi: r2(iv.hi) }, total: { lo: r2(iv.lo * n), hi: r2(iv.hi * n) } };
}
export interface Fees { total: number; inR: number | null; ofGross: number | null; n: number }
/** Commissions and fees: dollars, in R (trades with a known stop), and as a share of what winners made. */
export function fees(trades: Trade[]): Fees {
  const total = trades.reduce((a, t) => a + t.costs, 0), withR = trades.filter((t) => solidR(t) !== null && t.risk.riskDollars);
  const wins = trades.filter((t) => t.gross > 0).reduce((a, t) => a + t.gross, 0);
  return { total: r2(total), inR: withR.length ? r2(withR.reduce((a, t) => a + t.costs / t.risk.riskDollars!, 0)) : null, ofGross: wins > 0 ? total / wins : null, n: trades.length };
}

// ── Comparisons through the ledger ─────────────────────────────────────────────────────────────────────────────
/** The comparisons Phase 6 asks for, and only these: index, contract size, hours, session, half hour, news. */
const MIRROR_FACETS = ['root', 'kind', 'symbol', 'hours', 'session', 'time30', 'newsDay', 'news'];
function mirrorRows(trades: Trade[], rows: FacetRow[]): ERow[] {
  return trades.map((t, i) => ({ t, i, r: solidR(t) })).filter((x) => x.r !== null).map(({ t, i, r }) => ({ id: t.id, date: t.tradingDate, y: r!, facets: { ...Object.fromEntries(MIRROR_FACETS.map((k) => [k, rows[i][k] ?? null])), hours: hoursOf(t) } }));
}
export interface MirrorComparisons { compared: Comparison[]; findings: Comparison[]; ledger: number; tooFew: number; keys: string[] }
/** Group against the rest on each mirror facet, counted in the ledger of every comparison ever made. */
export function mirrorCompare(trades: Trade[], rows: FacetRow[], ledger: Iterable<string>): MirrorComparisons {
  const er = mirrorRows(trades, rows), x = explore(er, 'R', ledger, MIRROR_FACETS);
  return { compared: x.compared, findings: x.findings, ledger: x.ledger, tooFew: x.tooFew.length, keys: x.compared.map((c) => c.key) };
}
/** The same comparisons, corrected for a longer ledger: only the e-BH step is redone (the e-values do not change). */
export function withLedger(x: MirrorComparisons, ledger: Iterable<string>): MirrorComparisons {
  const m = new Set([...ledger, ...x.keys]).size, { pass } = eBH(x.compared.map((c) => c.e), EXPLORE_FDR, Math.max(1, m));
  const compared = x.compared.map((c, i) => ({ ...c, finding: pass[i] }));
  return { ...x, compared, findings: compared.filter((c) => c.finding), ledger: m };
}
