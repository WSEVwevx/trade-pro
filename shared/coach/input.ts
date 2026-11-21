/**
 * Builds the coach's input: a compact, citable JSON summary of the journal for one task. Pure — the
 * gateway calls it with its own data, so nothing the browser sends can become a "fact".
 */
import type { RiskSettings } from '../types';
import { ET, localMinutes } from '../sessions';
import { guardsOf } from '../guard';
import { EARLY_SIGNAL_N, summarize } from '../journal/metrics';
import { FACET_BY_KEY } from '../journal/facets';
import type { InsightReport, InsightResult } from '../journal/insights';
import { compareDiscipline, type DayDiscipline } from '../journal/discipline';
import type { DayNote, JournalTradeV2 } from '../journal/schema';
import type { CoachInput, CoachKind } from './schema';

export interface CoachSource {
  trades: JournalTradeV2[];
  /** Facet values index-aligned with `trades`. */
  facets: Record<string, string>[];
  insights: InsightReport | null;
  discipline: DayDiscipline[];
  days: Record<string, DayNote>;
  rs: RiskSettings | null;
  events: { t: number; title: string; impact: string }[];
  now: number;
  /** Facet values describing the market right now (pre-market brief), or null. */
  conditions: Record<string, string> | null;
}
export interface CoachScope { date?: string; tradeId?: string; question?: string }

const r2 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const hhmm = (ts: number) => { const m = localMinutes(ts, ET); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
/** Context facets that describe market conditions (not your own behaviour). */
export const CONDITION_KEYS = ['session', 'time30', 'dow', 'rollWeek', 'gap', 'gapFilled', 'onInventory', 'or30', 'ib', 'dayType', 'vwap', 'priorValue', 'nearLevel', 'intermarket', 'volRegime', 'news'];

function metrics(id: string, label: string, ts: JournalTradeV2[]) {
  const s = summarize(ts.map((t) => ({ net: t.net, r: t.risk.r, outcome: t.outcome, exitTime: t.exitTime, tradingDate: t.tradingDate, costs: t.costs, gross: t.gross })), { resamples: 500 });
  const days = new Set(ts.map((t) => t.tradingDate)).size;
  return {
    id, label, trades: s.n, tradingDays: days, wins: s.wins, losses: s.losses, breakevens: s.breakevens,
    net: r2(s.net), netPerDay: days ? r2(s.net / days) : null, costs: r2(s.costs),
    winRatePct: s.winRate ? r2(s.winRate.value * 100) : null,
    expectancyPerTrade: s.expectancy ? r2(s.expectancy.value) : null,
    expectancyR: s.expectancyR ? r2(s.expectancyR.value) : null, tradesWithR: s.expectancyR?.n ?? 0,
    profitFactor: typeof s.profitFactor === 'number' ? r2(s.profitFactor) : s.profitFactor,
    avgWin: r2(s.avgWin), avgLoss: r2(s.avgLoss), maxDrawdown: r2(s.maxDrawdown),
    bestDay: s.bestDay ? { date: s.bestDay.date, net: r2(s.bestDay.net) } : null, worstDay: s.worstDay ? { date: s.worstDay.date, net: r2(s.worstDay.net) } : null,
    earlySignal: s.earlySignal,
  };
}

function trade(t: JournalTradeV2, no?: number) {
  const ex = t.excursion;
  const eff = ex && ex.mfePoints > 0 ? Math.max(0, t.points) / ex.mfePoints : null;
  return {
    id: 'T:' + t.id.replace(/^T:/, ''), date: t.tradingDate, timeET: hhmm(t.entryTime), tradeOfDay: no ?? null,
    symbol: t.symbol, side: t.side > 0 ? 'long' : 'short', qty: t.qty, entry: r2(t.entryAvg), exit: r2(t.exitAvg),
    net: r2(t.net), r: r2(t.risk.r), rSource: t.risk.source, stop: t.risk.stop, riskDollars: r2(t.risk.riskDollars),
    holdMinutes: r2((t.exitTime - t.entryTime) / 60_000), outcome: t.outcome,
    maePoints: ex ? r2(ex.maePoints) : null, mfePoints: ex ? r2(ex.mfePoints) : null, exitEfficiencyPct: eff == null ? null : r2(eff * 100),
    setup: t.annotation.setup || null, grade: t.annotation.grade, tags: t.annotation.tags,
    yourNotes: t.annotation.notes ? t.annotation.notes.slice(0, 300) : null,
  };
}

function insight(i: InsightResult, unit: 'R' | '$') {
  return {
    id: 'I:' + i.id, situation: `${i.within ? i.within.value + ' · ' : ''}${FACET_BY_KEY[i.facet]?.label ?? i.facet}: ${i.value}`,
    statement: i.sentence, significant: i.discovery, unit,
    trades: i.n, mean: r2(i.mean), others: r2(i.baseline.mean), difference: r2(i.effect),
    ci95: i.ci && i.ci.lo != null ? [r2(i.ci.lo), r2(i.ci.hi)] : null, q: r2(i.q), stability: i.stability.status,
    fadingRecently: i.recency.decaying, perMonth: r2(i.impact),
  };
}

function day(d: DayDiscipline | undefined, date: string, ts: JournalTradeV2[]) {
  const wins = ts.filter((t) => t.outcome === 'win').length, losses = ts.filter((t) => t.outcome === 'loss').length;
  return {
    id: 'D:' + date, date, trades: ts.length, wins, losses, net: r2(ts.reduce((s, t) => s + t.net, 0)),
    disciplineScorePct: d?.score ?? null, rulesChecked: d?.checks.length ?? 0, rulesKept: d?.checks.filter((c) => c.ok).length ?? 0,
    tradesWithStop: ts.filter((t) => t.risk.source === 'stop').length,
    rules: (d?.checks ?? []).map((c) => ({ rule: c.label, kept: c.ok, detail: c.detail, automatic: c.auto })),
  };
}

function plan(date: string, n: DayNote | undefined) {
  if (!n || (!n.plan.bias && !n.plan.levels && !n.plan.scenarios && n.plan.maxLoss == null)) return null;
  const text = `${n.plan.levels} ${n.plan.scenarios}`;
  const numbers = [...text.matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ''))).filter(Number.isFinite).slice(0, 40);
  return { id: 'P:' + date, note: 'Your own words, not verified data.', bias: n.plan.bias || null, maxLoss: n.plan.maxLoss, levels: n.plan.levels.slice(0, 400), scenarios: n.plan.scenarios.slice(0, 600), numbersInYourPlan: numbers, writtenBeforeOpen: !n.planEditedAfterOpen && !!n.planCreatedAt };
}

function limits(rs: RiskSettings | null) {
  if (!rs || !rs.enabled) return null;
  const g = guardsOf(rs);
  return {
    id: 'L:limits', maxDailyLoss: rs.maxDailyLoss, riskPerTrade: rs.riskPerTrade, maxTrades: rs.maxTrades, maxPosition: rs.maxPosition, maxConsecLosses: rs.maxConsecLosses,
    newsWindowMinutes: g.news.mode !== 'off' ? g.news.minutes : null, cooldownMinutes: g.cooldown.mode !== 'off' ? g.cooldown.minutes : null,
    openingMinutes: g.openingMinutes.mode !== 'off' ? g.openingMinutes.minutes : null,
  };
}

/** Insights whose situation matches a set of facet values (a trade, or the market right now). */
function matching(rep: InsightReport | null, f: Record<string, string>, keys?: string[]): InsightResult[] {
  if (!rep) return [];
  const all = [...rep.discoveries, ...rep.explore.filter((x) => x.p < 0.1)];
  return all.filter((i) => (!keys || keys.includes(i.facet)) && f[i.facet] === i.value && (!i.within || f[i.within.facet] === i.within.value));
}

export function buildCoachInput(kind: CoachKind, scope: CoachScope, src: CoachSource): CoachInput {
  const unit = src.insights?.unit ?? 'R';
  const byDate = (d: string) => src.trades.filter((t) => t.tradingDate === d).sort((a, b) => a.entryTime - b.entryTime);
  const dates = [...new Set(src.trades.map((t) => t.tradingDate))].sort();
  const disc = (d: string) => src.discipline.find((x) => x.date === d);
  const idx = new Map(src.trades.map((t, i) => [t.id, i]));
  const base: CoachInput = {
    kind, asOf: new Date(src.now).toISOString(), scope: { ...scope }, unit,
    sample: { trades: src.trades.length, days: dates.length, enough: src.trades.length >= EARLY_SIGNAL_N, note: '' },
    metrics: [], insights: [], trades: [], days: [], events: [], plan: null, limits: limits(src.rs), conditions: null,
  };
  const topDisc = (n: number) => (src.insights?.discoveries ?? []).slice(0, n).map((i) => insight(i, unit));
  const allM = () => metrics('M:all', 'All trades in the journal', src.trades);
  const discM = () => {
    const c = compareDiscipline(src.discipline);
    return { id: 'M:discipline', label: 'Days keeping every rule vs days breaking one', cleanDays: c.clean.days, cleanNetPerDay: r2(c.clean.netPerDay), brokenDays: c.broken.days, brokenNetPerDay: r2(c.broken.netPerDay), difference: r2(c.diff), p: r2(c.p), earlySignal: c.earlySignal, mostBroken: c.costliest.slice(0, 3).map((x) => ({ rule: x.label, days: x.days, netPerDay: r2(x.netPerDay) })) };
  };

  if (kind === 'review') {
    const date = scope.date ?? dates[dates.length - 1] ?? '';
    const ts = byDate(date);
    base.scope.date = date;
    base.trades = ts.map((t, i) => trade(t, i + 1));
    base.days = [day(disc(date), date, ts)];
    base.metrics = [metrics('M:day', `Trades on ${date}`, ts), allM()];
    const rel = new Map<string, InsightResult>();
    for (const t of ts) { const i = idx.get(t.id); if (i != null) for (const m of matching(src.insights, src.facets[i])) rel.set(m.id, m); }
    base.insights = [...rel.values()].slice(0, 6).map((i) => insight(i, unit));
    base.plan = plan(date, src.days[date]);
    base.sample = { trades: ts.length, days: 1, enough: ts.length > 0, note: ts.length ? `${ts.length} trade(s) on this day; one day is a small sample — judge process, not results.` : 'No trades on this day.' };
  } else if (kind === 'weekly') {
    const end = scope.date ?? dates[dates.length - 1] ?? '';
    const from = new Date(Date.parse(end + 'T12:00:00Z') - 6 * 86_400_000).toISOString().slice(0, 10);
    const ts = src.trades.filter((t) => t.tradingDate >= from && t.tradingDate <= end);
    const wd = [...new Set(ts.map((t) => t.tradingDate))].sort();
    base.scope = { from, to: end };
    base.days = wd.map((d) => day(disc(d), d, byDate(d)));
    const scored = base.days.map((d) => d.disciplineScorePct).filter((x): x is number => x != null);
    base.metrics = [{ ...metrics('M:week', `Trades ${from} to ${end}`, ts), avgDisciplinePct: scored.length ? r2(scored.reduce((a, b) => a + b, 0) / scored.length) : null }, allM(), discM()];
    const sorted = [...ts].sort((a, b) => b.net - a.net);
    base.trades = [...sorted.slice(0, 3), ...sorted.slice(-3).reverse()].filter((t, i, a) => a.indexOf(t) === i).map((t) => trade(t));
    base.insights = topDisc(5);
    base.sample = { trades: ts.length, days: wd.length, enough: ts.length >= EARLY_SIGNAL_N, note: ts.length < EARLY_SIGNAL_N ? `Only ${ts.length} trades this week — treat any pattern as an early signal.` : `${ts.length} trades over ${wd.length} days.` };
  } else if (kind === 'premarket') {
    const date = scope.date ?? '';
    base.plan = plan(date, src.days[date]);
    const dayStart = Date.parse(date + 'T00:00:00Z') - 6 * 3_600_000, dayEnd = dayStart + 30 * 3_600_000;
    base.events = src.events.filter((e) => e.t >= dayStart && e.t <= dayEnd && e.impact !== 'low').slice(0, 6)
      .map((e, i) => ({ id: `E:${i + 1}`, title: e.title, timeET: hhmm(e.t), impact: e.impact, minutesFromNow: Math.round((e.t - src.now) / 60_000) }));
    const prev = dates.filter((d) => d < date).pop();
    if (prev) base.days = [day(disc(prev), prev, byDate(prev))];
    if (src.conditions) {
      const cond = Object.fromEntries(Object.entries(src.conditions).filter(([k, v]) => CONDITION_KEYS.includes(k) && v !== 'n/a'));
      base.conditions = { id: 'C:now', note: 'Market conditions at the time of this brief (as-of now, no look-ahead).', ...cond };
      base.insights = matching(src.insights, cond, CONDITION_KEYS).slice(0, 6).map((i) => insight(i, unit));
    }
    base.metrics = [allM(), discM()];
    base.sample.note = src.trades.length < EARLY_SIGNAL_N ? `Only ${src.trades.length} trades in the journal — history in similar conditions is not yet meaningful.` : '';
  } else if (kind === 'trade') {
    const t = src.trades.find((x) => x.id === scope.tradeId || 'T:' + x.id === scope.tradeId);
    if (t) {
      const ts = byDate(t.tradingDate);
      base.trades = [trade(t, ts.indexOf(t) + 1)];
      base.days = [day(disc(t.tradingDate), t.tradingDate, ts)];
      const setupTs = t.annotation.setup ? src.trades.filter((x) => x.annotation.setup === t.annotation.setup) : [];
      base.metrics = [allM(), ...(setupTs.length ? [metrics('M:setup', `All “${t.annotation.setup}” trades`, setupTs)] : [])];
      const i = idx.get(t.id);
      base.insights = i == null ? [] : matching(src.insights, src.facets[i]).slice(0, 5).map((x) => insight(x, unit));
      base.sample = { trades: 1, days: 1, enough: true, note: 'One trade: feedback is about execution and process, not whether the idea works.' };
    } else base.sample = { trades: 0, days: 0, enough: false, note: 'Trade not found.' };
  } else {
    base.metrics = [allM(), discM()];
    base.insights = [...topDisc(8), ...(src.insights?.explore ?? []).slice(0, 5).map((i) => insight(i, unit))];
    const last = dates.slice(-5);
    base.days = last.map((d) => day(disc(d), d, byDate(d)));
    base.trades = [...src.trades].sort((a, b) => b.exitTime - a.exitTime).slice(0, 10).map((t) => trade(t));
    base.sample.note = src.trades.length < EARLY_SIGNAL_N ? `Only ${src.trades.length} trades — say "not enough data" for anything statistical.` : '';
  }
  return base;
}
