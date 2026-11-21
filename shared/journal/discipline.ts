/**
 * Daily discipline score: which of your rules each trading day kept, computed from the trades
 * themselves (automatic checks) plus your own checklist answers in the daily journal (manual checks).
 * Score = kept ÷ applicable × 100. A rule only counts on a day it could apply (e.g. "every trade has
 * a stop" needs at least one trade). Automatic checks use your *current* limits.
 *
 * `compareDiscipline` answers the question that matters: do your rule-following days actually pay
 * better than the rule-breaking ones — with a sample size and an interval, never a bare number.
 */
import type { RiskSettings } from '../types';
import { ET, localMinutes } from '../sessions';
import { guardsOf } from '../guard';
import { daySchedule } from './spec';
import { bootstrapMean, EARLY_SIGNAL_N, type Interval } from './metrics';
import { moments, welch } from './stats';
import type { DayNote, JournalTradeV2 } from './schema';

export interface DisciplineCheck { id: string; label: string; ok: boolean; detail: string; auto: boolean }
export interface DayDiscipline { date: string; trades: number; net: number; score: number | null; checks: DisciplineCheck[] }

export function disciplineByDay(
  trades: JournalTradeV2[], rs: RiskSettings, days: Record<string, DayNote>, manualRules: string[],
  events: { t: number; impact: string }[] = [],
): DayDiscipline[] {
  const g = guardsOf(rs);
  const byDate = new Map<string, JournalTradeV2[]>();
  for (const t of trades) { const a = byDate.get(t.tradingDate); if (a) a.push(t); else byDate.set(t.tradingDate, [t]); }
  const dates = new Set([...byDate.keys(), ...Object.keys(days).filter((d) => Object.keys(days[d].rules ?? {}).length)]);
  const high = events.filter((e) => e.impact === 'high').map((e) => e.t).sort((a, b) => a - b);
  const out: DayDiscipline[] = [];
  for (const date of [...dates].sort()) {
    const ts = (byDate.get(date) ?? []).slice().sort((a, b) => a.entryTime - b.entryTime);
    const checks: DisciplineCheck[] = [];
    const add = (id: string, label: string, bad: JournalTradeV2[], detail: (n: number) => string) =>
      checks.push({ id, label, ok: bad.length === 0, detail: bad.length ? detail(bad.length) : 'kept', auto: true });
    if (ts.length && rs.enabled) {
      if (rs.maxTrades > 0) checks.push({ id: 'maxTrades', label: `At most ${rs.maxTrades} trades`, ok: ts.length <= rs.maxTrades, detail: `${ts.length} trades`, auto: true });
      if (rs.maxPosition > 0) add('maxPosition', `At most ${rs.maxPosition} contracts`, ts.filter((t) => t.maxPos > rs.maxPosition), (n) => `${n} trade(s) over size`);
      // Entries taken after a limit had already been reached that day.
      let cum = 0, streak = 0;
      const afterLoss: JournalTradeV2[] = [], afterStreak: JournalTradeV2[] = [], cooldown: JournalTradeV2[] = [];
      const closed: JournalTradeV2[] = [];
      for (const t of ts) {
        // Only trades that had *closed* before this entry count toward the day's state.
        for (const c of ts) if (c.exitTime <= t.entryTime && !closed.includes(c)) { closed.push(c); cum += c.net; streak = c.net < 0 ? streak + 1 : 0; }
        if (rs.maxDailyLoss > 0 && cum <= -rs.maxDailyLoss) afterLoss.push(t);
        if (rs.maxConsecLosses > 0 && streak >= rs.maxConsecLosses) afterStreak.push(t);
        const lastLoss = closed.filter((c) => c.net < 0).reduce((m, c) => Math.max(m, c.exitTime), -Infinity);
        if (g.cooldown.mode !== 'off' && t.entryTime - lastLoss < g.cooldown.minutes * 60_000) cooldown.push(t);
      }
      if (rs.maxDailyLoss > 0) add('dailyLoss', `Stopped at the $${rs.maxDailyLoss} daily loss limit`, afterLoss, (n) => `${n} entr${n > 1 ? 'ies' : 'y'} after the limit was hit`);
      if (rs.maxConsecLosses > 0) add('consecLosses', `Stopped after ${rs.maxConsecLosses} losses in a row`, afterStreak, (n) => `${n} entr${n > 1 ? 'ies' : 'y'} after the streak`);
      if (g.cooldown.mode !== 'off') add('cooldown', `${g.cooldown.minutes} min cool-down after a loss`, cooldown, (n) => `${n} entr${n > 1 ? 'ies' : 'y'} during cool-down`);
      if (g.requireStop !== 'off') add('requireStop', 'Every trade had a stop', ts.filter((t) => t.risk.source !== 'stop'), (n) => `${n} without a stop`);
      if (g.riskPerTrade !== 'off' && rs.riskPerTrade > 0) {
        const withStop = ts.filter((t) => t.risk.riskDollars != null);
        if (withStop.length) add('riskPerTrade', `Risk ≤ $${rs.riskPerTrade} per trade`, withStop.filter((t) => t.risk.riskDollars! > rs.riskPerTrade * 1.02 + 0.01), (n) => `${n} trade(s) risked more`);
      }
      if (g.news.mode !== 'off') {
        const w = g.news.minutes * 60_000;
        const near = (t: JournalTradeV2) => high.some((e) => Math.abs(e - t.entryTime) <= w) || (!high.length && g.news.minutes >= 15 && !!t.context?.calendar.within15);
        add('news', `No entries within ${g.news.minutes} min of high-impact news`, ts.filter(near), (n) => `${n} near news`);
      }
      const sched = daySchedule(date);
      if (g.openingMinutes.mode !== 'off' && sched.rth) {
        const end = sched.rth.open + g.openingMinutes.minutes * 60_000;
        add('openingMinutes', `Waited ${g.openingMinutes.minutes} min after the open`, ts.filter((t) => t.entryTime >= sched.rth!.open && t.entryTime < end), (n) => `${n} in the opening minutes`);
      }
      if (g.cutoff.mode !== 'off') {
        const at = g.cutoff.at;
        add('cutoff', `No entries after ${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')} ET`, ts.filter((t) => { const m = localMinutes(t.entryTime, ET); return m >= at && m < 18 * 60; }), (n) => `${n} after the cutoff`);
      }
    }
    const note = days[date];
    for (const r of manualRules) {
      const v = note?.rules?.[r];
      if (v === true || v === false) checks.push({ id: 'manual:' + r, label: r, ok: v, detail: v ? 'kept' : 'broken', auto: false });
    }
    const net = ts.reduce((s, t) => s + t.net, 0);
    out.push({ date, trades: ts.length, net: Math.round(net * 100) / 100, score: checks.length ? Math.round((checks.filter((c) => c.ok).length / checks.length) * 100) : null, checks });
  }
  return out;
}

export interface GroupStats { days: number; trades: number; netPerDay: number | null; perTrade: number | null; ci: Interval | null }
export interface DisciplineComparison {
  clean: GroupStats; broken: GroupStats;
  /** Difference in mean day net (clean − broken), with Welch p-value. */
  diff: number | null; p: number | null;
  earlySignal: boolean;
  /** Which rules are broken most, with the mean day net on days each was broken. */
  costliest: { id: string; label: string; days: number; netPerDay: number }[];
}

export function compareDiscipline(days: DayDiscipline[], seed = 3): DisciplineComparison {
  const scored = days.filter((d) => d.score != null && d.trades > 0);
  const grp = (ds: DayDiscipline[]): GroupStats => {
    const n = ds.reduce((s, d) => s + d.trades, 0), net = ds.reduce((s, d) => s + d.net, 0);
    return { days: ds.length, trades: n, netPerDay: ds.length ? net / ds.length : null, perTrade: n ? net / n : null, ci: ds.length >= 2 ? bootstrapMean(ds.map((d) => d.net), 2000, seed) : null };
  };
  const clean = scored.filter((d) => d.score === 100), broken = scored.filter((d) => d.score! < 100);
  const a = moments(clean.map((d) => d.net)), b = moments(broken.map((d) => d.net));
  const w = clean.length >= 2 && broken.length >= 2 ? welch(a, b) : null;
  const by = new Map<string, { label: string; nets: number[] }>();
  for (const d of broken) for (const c of d.checks) if (!c.ok) { const e = by.get(c.id) ?? { label: c.label, nets: [] }; e.nets.push(d.net); by.set(c.id, e); }
  return {
    clean: grp(clean), broken: grp(broken),
    diff: w ? w.diff : null, p: w && Number.isFinite(w.p) ? w.p : null,
    earlySignal: Math.min(clean.length, broken.length) < EARLY_SIGNAL_N,
    costliest: [...by.entries()].map(([id, e]) => ({ id, label: e.label, days: e.nets.length, netPerDay: e.nets.reduce((s, x) => s + x, 0) / e.nets.length })).sort((x, y) => y.days - x.days),
  };
}
