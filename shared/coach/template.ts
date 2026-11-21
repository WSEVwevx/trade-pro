/**
 * Template coach: deterministic, rule-based feedback built only from the coach input. It is the
 * fallback when no AI model is available or a model's answer fails validation, so it must always
 * pass the same validator (tests enforce this).
 */
import type { CoachInput, CoachItem, CoachOutput, CoachSection } from './schema';

type O = Record<string, any>;
const usd = (x: number) => `$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: Math.abs(x) % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const signedUsd = (x: number) => `${x < 0 ? '−' : '+'}${usd(x)}`;
const rr = (x: number) => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(2)}R`;
const val = (x: number, unit: string) => (unit === 'R' ? rr(x) : signedUsd(x));
const item = (text: string, ...cite: string[]): CoachItem => ({ text, cite: cite.filter(Boolean) });
const sec = (title: string, items: CoachItem[]): CoachSection => ({ title, items });
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function tradeLine(t: O): string {
  const r = t.r != null ? ` (${rr(t.r)})` : '';
  return `${t.symbol} ${t.side} at ${t.timeET}${t.setup ? `, “${t.setup}”` : ''}: ${t.net >= 0 ? 'made' : 'lost'} ${usd(t.net)}${r}`;
}
const situation = (i: O) => `“${i.situation}”`;
const insightLine = (i: O, unit: string) =>
  `${situation(i)} averages ${val(i.mean, unit)} per trade vs ${val(i.others, unit)} otherwise (${plural(i.trades, 'trade')}${i.significant ? ', passes the false-discovery check' : ', a hypothesis — not yet significant'}).`;

function review(inp: CoachInput): CoachOutput {
  const d = inp.days[0] as O | undefined, ts = inp.trades as O[], unit = inp.unit;
  const plan = inp.plan as O | null;
  if (!d || !ts.length) return { insufficientData: true, sections: [
    sec('Strengths', [item(plan ? 'You wrote a plan for the day.' : 'No trades — a day without forced trades is a valid outcome.', plan?.id ?? '')]),
    sec('Rule for tomorrow', [item(plan ? 'Keep writing the plan before the open.' : 'Write your bias, levels and scenarios before the open.')]),
  ] };
  const strengths: CoachItem[] = [], fixes: CoachItem[] = [];
  const rules = (d.rules as O[]) ?? [];
  const broken = rules.filter((r) => !r.kept), kept = rules.filter((r) => r.kept);
  if (d.rulesChecked && !broken.length) strengths.push(item(`You kept all ${d.rulesKept} rules that applied today.`, d.id));
  else if (kept.length) strengths.push(item(`You kept ${d.rulesKept} of ${d.rulesChecked} rules, including “${kept[0].rule}”.`, d.id));
  if (d.tradesWithStop === d.trades) strengths.push(item(d.trades === 1 ? 'Your trade had a stop at entry.' : `All ${d.trades} of your trades had a stop at entry.`, d.id));
  const best = [...ts].sort((a, b) => (b.r ?? b.net / 1000) - (a.r ?? a.net / 1000))[0];
  if (best && best.net > 0) strengths.push(item(`Best trade: ${tradeLine(best)}.${best.exitEfficiencyPct != null ? ` You kept ${Math.round(best.exitEfficiencyPct)}% of its best open profit.` : ''}`, best.id));
  const good = (inp.insights as O[]).filter((i) => i.difference > 0 && i.significant);
  if (good.length) strengths.push(item(`You traded one of your proven edges: ${insightLine(good[0], unit)}`, good[0].id));
  if (plan?.writtenBeforeOpen) strengths.push(item('Your plan was written before the open.', plan.id));

  for (const r of broken) fixes.push(item(`You broke “${r.rule}” — “${r.detail}”.`, d.id));
  const worst = [...ts].sort((a, b) => (a.r ?? a.net / 1000) - (b.r ?? b.net / 1000))[0];
  if (worst && worst.net < 0 && worst.r != null && worst.r < -1.1) fixes.push(item(`${tradeLine(worst)} — more than its initial risk. Was the stop moved or skipped?`, worst.id));
  else if (worst && worst.net < 0 && worst.rSource == null) fixes.push(item(`${tradeLine(worst)} with no stop at entry.`, worst.id));
  const bad = (inp.insights as O[]).filter((i) => i.difference < 0);
  if (bad.length) fixes.push(item(`You traded a situation that has cost you: ${insightLine(bad[0], unit)}`, bad[0].id));
  if (!plan) fixes.push(item('No pre-market plan was written for this day.'));

  const rule = broken[0] ? item(`Tomorrow, keep “${broken[0].rule}” — decide now what you will do when it is about to break.`, d.id)
    : bad[0] ? item(`Tomorrow, pass on ${situation(bad[0])} unless it is in your plan.`, bad[0].id)
    : item('Tomorrow, repeat today’s process: plan first, stop on every entry, stop at your limit.');
  if (!fixes.length) fixes.push(item('Nothing in this day’s data points to a fix — no rules broken, no outsized loss.', d.id));
  return { sections: [sec('Strengths', strengths.slice(0, 3)), sec('Fixes', fixes.slice(0, 3)), sec('Rule for tomorrow', [rule])].filter((s) => s.items.length) };
}

function weekly(inp: CoachInput): CoachOutput {
  const w = inp.metrics.find((m) => m.id === 'M:week') as O, disc = inp.metrics.find((m) => m.id === 'M:discipline') as O | undefined, unit = inp.unit;
  if (!w || !w.trades) return { insufficientData: true, sections: [sec('The week in numbers', [item('No trades this week.')])] };
  const nums: CoachItem[] = [item(`Net ${signedUsd(w.net)} from ${plural(w.trades, 'trade')} over ${plural(w.tradingDays, 'day')}${w.winRatePct != null ? `, win rate ${Math.round(w.winRatePct)}%` : ''}.`, w.id)];
  if (w.expectancyR != null) nums.push(item(`Average ${rr(w.expectancyR)} per trade across ${plural(w.tradesWithR, 'trade')} with a stop.`, w.id));
  if (w.bestDay && w.worstDay && w.bestDay.date !== w.worstDay.date) nums.push(item(`Best day ${w.bestDay.date} (${signedUsd(w.bestDay.net)}), ${w.worstDay.net < 0 ? 'worst' : 'weakest (still green)'} ${w.worstDay.date} (${signedUsd(w.worstDay.net)}).`, w.id));
  if (w.avgDisciplinePct != null) nums.push(item(`Average discipline score ${Math.round(w.avgDisciplinePct)}%.`, w.id));
  const ins = inp.insights as O[], ts = inp.trades as O[];
  const worked: CoachItem[] = [], cost: CoachItem[] = [];
  const top = ts.filter((t) => t.net > 0)[0]; if (top) worked.push(item(`Best trade: ${tradeLine(top)}.`, top.id));
  const g = ins.find((i) => i.difference > 0); if (g) worked.push(item(`Your strongest edge so far: ${insightLine(g, unit)}`, g.id));
  const b = ins.find((i) => i.difference < 0); if (b) cost.push(item(`Biggest leak: ${insightLine(b, unit)}`, b.id));
  const mb = disc?.mostBroken?.[0]; if (mb) cost.push(item(`Most-broken rule overall: “${mb.rule}”, broken on ${plural(mb.days, 'day')}.`, disc!.id));
  const low = ts.filter((t) => t.net < 0).pop(); if (low) cost.push(item(`Worst trade: ${tradeLine(low)}.`, low.id));
  const focus = mb ? item(`Next week, protect “${mb.rule}” above everything else.`, disc!.id) : b ? item(`Next week, avoid ${situation(b)} unless it is in your plan.`, b.id) : item('Next week, keep the same process and keep logging every trade.');
  if (!inp.sample.enough) nums.push(item('Early signal: too few trades this week to separate skill from luck.'));
  return { insufficientData: !inp.sample.enough, sections: [sec('The week in numbers', nums.slice(0, 4)), sec('What worked', worked), sec('What cost you', cost), sec('Focus next week', [focus])].filter((s) => s.items.length) };
}

function premarket(inp: CoachInput): CoachOutput {
  const p = inp.plan as O | null, unit = inp.unit;
  const plan = p ? [
    item(`Bias: ${p.bias ?? 'not set'}${p.maxLoss != null ? `; your max loss today is ${usd(p.maxLoss)}` : ''}.`, p.id),
    ...(p.levels ? [item(`Your levels: “${p.levels}”.`, p.id)] : []),
    ...(!p.scenarios ? [item('No scenarios written yet — write what you’ll do if price accepts or rejects your levels.')] : []),
  ] : [item('No plan yet. Write your bias, key levels and two scenarios before the open.')];
  const cal = (inp.events as O[]).map((e) => item(`“${e.title}” at ${e.timeET} ET (${e.impact} impact${e.minutesFromNow > 0 ? `, in ${e.minutesFromNow} min` : ''}).`, e.id));
  const ins = inp.insights as O[];
  const hist = ins.length ? ins.slice(0, 4).map((i) => item(insightLine(i, unit), i.id))
    : [item(inp.conditions ? 'No reliable pattern in your history for conditions like now.' : 'Current conditions are unavailable (no live market data).')];
  const watch: CoachItem[] = [];
  const prev = inp.days[0] as O | undefined;
  const pb = (prev?.rules as O[] | undefined)?.find((r) => !r.kept);
  if (pb) watch.push(item(`Last session you broke “${pb.rule}”.`, prev!.id));
  const l = inp.limits as O | null;
  if (l) watch.push(item(`Your limits: max daily loss ${usd(l.maxDailyLoss)}, risk per trade ${usd(l.riskPerTrade)}.`, l.id));
  if (!inp.sample.enough) watch.push(item('Your journal is still small, so history-based notes are early signals only.'));
  return { insufficientData: !inp.sample.enough, sections: [sec('Your plan', plan), sec('Today’s calendar', cal.length ? cal : [item('No medium- or high-impact events on the calendar today.')]), sec('Your history in conditions like now', hist), sec('Watch-outs', watch.slice(0, 2))].filter((s) => s.items.length) };
}

function tradeFeedback(inp: CoachInput): CoachOutput {
  const t = inp.trades[0] as O | undefined, unit = inp.unit;
  if (!t) return { insufficientData: true, sections: [sec('What to improve', [item('Trade not found.')])] };
  const good: CoachItem[] = [], fix: CoachItem[] = [];
  if (t.rSource === 'stop') good.push(item(`You had a stop at entry (${usd(t.riskDollars)} at risk).`, t.id)); else fix.push(item('No stop at entry — R and risk could not be measured.', t.id));
  if (t.r != null && t.r > 0) good.push(item(`Result ${rr(t.r)}.`, t.id));
  if (t.r != null && t.r < -1.1) fix.push(item(`Lost ${rr(t.r)}, more than the initial risk — check slippage or a moved stop.`, t.id));
  if (t.exitEfficiencyPct != null && t.net > 0) (t.exitEfficiencyPct >= 60 ? good : fix).push(item(`You kept ${Math.round(t.exitEfficiencyPct)}% of the best open profit (${t.mfePoints} pts available).`, t.id));
  if (t.maePoints != null && t.net > 0 && t.stop == null) fix.push(item(`It went ${t.maePoints} pts against you first with no stop in place.`, t.id));
  const m = inp.metrics.find((x) => x.id === 'M:setup') as O | undefined;
  if (m && m.trades >= 15 && m.expectancyPerTrade != null) (m.expectancyPerTrade > 0 ? good : fix).push(item(`Your “${t.setup}” setup averages ${signedUsd(m.expectancyPerTrade)} per trade over ${plural(m.trades, 'trade')}.`, m.id));
  else if (m) good.push(item(`Only ${plural(m.trades, 'trade')} tagged “${t.setup}” so far — not enough data to judge the setup.`, m.id));
  for (const i of (inp.insights as O[]).slice(0, 2)) (i.difference > 0 ? good : fix).push(item(insightLine(i, unit), i.id));
  const d = inp.days[0] as O | undefined;
  const br = (d?.rules as O[] | undefined)?.filter((r) => !r.kept) ?? [];
  if (br.length) fix.push(item(`That day you broke “${br[0].rule}”.`, d!.id));
  if (!t.setup) fix.push(item('Tag a setup so this trade counts toward your setup statistics.'));
  return { sections: [sec('What went well', good.slice(0, 3)), sec('What to improve', fix.slice(0, 3))].filter((s) => s.items.length) };
}

function chat(inp: CoachInput): CoachOutput {
  const q = (inp.scope.question ?? '').toLowerCase(), unit = inp.unit;
  const all = inp.metrics.find((m) => m.id === 'M:all') as O, disc = inp.metrics.find((m) => m.id === 'M:discipline') as O | undefined;
  const ins = inp.insights as O[];
  const out: CoachItem[] = [item('Template coach (no AI model running): these answers come straight from your statistics.')];
  if (!all?.trades) return { insufficientData: true, sections: [sec('Answer', [...out, item('Not enough data — your journal has no closed trades yet.')])] };
  const words = q.split(/[^a-z0-9+]+/).filter((w) => w.length > 2);
  const hits = ins.filter((i) => words.some((w) => String(i.situation).toLowerCase().includes(w)));
  if (/discipline|rule|break|broke/.test(q) && disc) {
    if (disc.difference != null) out.push(item(`Days keeping every rule averaged ${signedUsd(disc.cleanNetPerDay)} vs ${signedUsd(disc.brokenNetPerDay)} on days you broke one (${plural(disc.cleanDays, 'day')} vs ${plural(disc.brokenDays, 'day')}${disc.earlySignal ? ', early signal' : ''}).`, disc.id));
    if (disc.mostBroken?.[0]) out.push(item(`Most-broken rule: “${disc.mostBroken[0].rule}” on ${plural(disc.mostBroken[0].days, 'day')}.`, disc.id));
  }
  for (const i of hits.slice(0, 3)) out.push(item(insightLine(i, unit), i.id));
  if (out.length === 1) {
    out.push(item(`Overall: ${plural(all.trades, 'trade')}, net ${signedUsd(all.net)}${all.winRatePct != null ? `, win rate ${Math.round(all.winRatePct)}%` : ''}${all.expectancyR != null ? `, ${rr(all.expectancyR)} per trade` : ''}.`, all.id));
    for (const i of ins.filter((x) => x.significant).slice(0, 2)) out.push(item(insightLine(i, unit), i.id));
    if (!hits.length && words.length) out.push(item('I couldn’t match your question to a specific situation. Try naming a setup, session, weekday or rule.'));
  }
  if (!inp.sample.enough) out.push(item('Not enough data for firm conclusions yet — keep journaling.'));
  return { insufficientData: !inp.sample.enough, sections: [sec('Answer', out.slice(0, 6))] };
}

export function templateCoach(inp: CoachInput): CoachOutput {
  switch (inp.kind) {
    case 'review': return review(inp);
    case 'weekly': return weekly(inp);
    case 'premarket': return premarket(inp);
    case 'trade': return tradeFeedback(inp);
    default: return chat(inp);
  }
}
