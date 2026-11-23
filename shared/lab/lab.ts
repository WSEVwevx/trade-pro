/**
 * LAB · What one thing do I try next? One behaviour against a control, on days the seed chooses, with a result
 * that says how sure it is at any look. Pure logic; the UI and the server only read and write testimony.
 *
 * Design (DECISIONS 167–175):
 *  - The unit is the trading day. Days come in pairs; within each pair the sealed seed decides which day is
 *    "do" and which is "as usual" (permuted blocks of two), so the arms stay balanced and nothing I feel
 *    on the morning can choose the arm.
 *  - The first day is the trading day after the protocol is sealed, never the same day.
 *  - The answer is the per-pair difference, do minus as usual, with a 95% confidence sequence that stays
 *    valid however often I look and whenever I stop (normal-mixture boundary tuned to the planned length).
 *  - Intention to treat: every assigned day counts by its arm, whether or not I followed it. How often I
 *    followed is shown beside the answer, never mixed into it.
 *  - Causal words are allowed here and only here (rule 7), and only once the sequence excludes zero.
 */
import { settingsOf, solidR, type Notes, type Trade } from '../journal/doc';
import { daySchedule, tradingDate } from '../journal/spec';
import { addDays } from '../journal/capture';
import { sha256 } from '../evidence/sha256';
import { phi } from '../evidence/stats';

export type Outcome = 'R' | 'quick' | 'late' | 'rule';
export type Arm = 'do' | 'control';
export interface Protocol { title: string; behaviour: string; control: string; outcome: Outcome; rule: string; unit: 'day' | 'trade'; days: number; power: number; effect: number; seed: string }
export interface Experiment { id: string; p: Protocol; sealedAt: number; start: string; dates: string[]; stop: { why: string; at: number } | null }

export const ALPHA = 0.05;
export const MIN_DAYS = 6, MAX_DAYS = 250;

/** What each outcome measures, per trading day; for every outcome except R, fewer is better. */
export const OUTCOMES: Record<Outcome, { label: string; noun: string; unit: string; better: 1 | -1; what: string }> = {
  R: { label: 'R for the day', noun: 'my R for the day', unit: 'R', better: 1, what: 'the day’s total R, from trades with a known stop' },
  quick: { label: 'Quick re-entries', noun: 'quick re-entries', unit: 'trades', better: -1, what: 'trades entered within 5 minutes of a losing exit' },
  late: { label: 'Trades after two losses', noun: 'trades after two losses', unit: 'trades', better: -1, what: 'trades taken after two losses in a row that day' },
  rule: { label: 'Limits broken', noun: 'limits broken', unit: 'trades', better: -1, what: 'trades that broke one of my written limits' },
};

// ── Calendar and assignment ────────────────────────────────────────────────────────────────────────────────────
export const isTradingDay = (date: string) => daySchedule(date).rth !== null;
/** The next `n` trading days strictly after `date`. */
export function tradingDaysAfter(date: string, n: number): string[] {
  const out: string[] = [];
  for (let d = addDays(date, 1), guard = 0; out.length < n && guard < n * 3 + 30; d = addDays(d, 1), guard++) if (isTradingDay(d)) out.push(d);
  return out;
}
/** Arms for each planned day: pair k is [do, control] or [control, do], from the sealed seed alone. */
export function arms(seed: string, days: number): Arm[] {
  const out: Arm[] = [];
  for (let k = 0; out.length < days; k++) {
    const first: Arm = parseInt(sha256(`${seed}:pair:${k}`).slice(0, 8), 16) % 2 ? 'do' : 'control';
    out.push(first, first === 'do' ? 'control' : 'do');
  }
  return out.slice(0, days);
}
/** The draw that proves an assignment: anyone with the seed can recompute it. */
export const drawOf = (seed: string, k: number) => sha256(`${seed}:pair:${Math.floor(k / 2)}`).slice(0, 8);

/** Every experiment in the journal, newest first. */
export function experiments(notes: Notes): Experiment[] {
  const out: Experiment[] = [];
  for (const [subject, f] of Object.entries(notes)) {
    const m = /^exp:([a-z0-9]{4,30})$/.exec(subject);
    if (!m || !f.protocol || !f.protocol.v) continue;
    const p = f.protocol.v as Protocol, sealedAt = f.protocol.first ?? f.protocol.at;
    const dates = tradingDaysAfter(tradingDate(sealedAt), p.days);
    const stop = f.stop && typeof f.stop.v === 'string' && f.stop.v ? { why: f.stop.v, at: f.stop.at } : null;
    out.push({ id: m[1], p, sealedAt, start: dates[0], dates, stop });
  }
  return out.sort((a, b) => b.sealedAt - a.sealedAt);
}
/** The arm on a date, or null when the date is not one of the experiment's days, or lies after a stop. */
export function armOn(x: Experiment, date: string): Arm | null {
  const k = x.dates.indexOf(date);
  if (k < 0 || (x.stop && date > tradingDate(x.stop.at))) return null;
  return arms(x.p.seed, x.p.days)[k];
}
export const isOver = (x: Experiment, today: string) => !!x.stop || x.dates[x.dates.length - 1] < today;
/** The one experiment running on `today`, if any; only one runs at a time. */
export const running = (notes: Notes, today: string): Experiment | null => experiments(notes).find((x) => !isOver(x, today)) ?? null;

// ── Outcomes ───────────────────────────────────────────────────────────────────────────────────────────────────
/** One day's outcome, or null when it cannot be measured honestly (an R day with a trade whose stop is unknown). */
export function outcomeOf(o: Outcome, day: Trade[], notes: Notes): number | null {
  const ts = [...day].sort((a, b) => a.entryTime - b.entryTime);
  if (o === 'R') { let s = 0; for (const t of ts) { const r = solidR(t); if (r === null) return null; s += r; } return s; }
  if (o === 'quick') return ts.filter((t, i) => ts.slice(0, i).some((p) => p.outcome === 'loss' && p.exitTime <= t.entryTime && t.entryTime - p.exitTime < 5 * 60_000)).length;
  if (o === 'late') { let run = 0, n = 0; for (const t of ts) { if (run >= 2) n++; run = t.outcome === 'loss' ? run + 1 : 0; } return n; }
  const L = settingsOf(notes).limits; let pnl = 0, run = 0, n = 0;
  ts.forEach((t, i) => {
    const prev = ts[i - 1];
    const bad = (L.maxTrades > 0 && i >= L.maxTrades) || (L.maxLossDay > 0 && pnl <= -L.maxLossDay) || (L.lossesInRow > 0 && run >= L.lossesInRow) || (L.maxContracts > 0 && t.maxPos > L.maxContracts)
      || (L.cooldownMin > 0 && !!prev && prev.outcome === 'loss' && prev.exitTime <= t.entryTime && t.entryTime - prev.exitTime < L.cooldownMin * 60_000);
    if (bad) n++;
    pnl += t.net; run = t.outcome === 'loss' ? run + 1 : 0;
  });
  return n;
}

// ── Always-valid interval ──────────────────────────────────────────────────────────────────────────────────────
/** Tuning so the boundary is tightest near the planned number of pairs. */
export const rhoFor = (planned: number) => Math.sqrt((-2 * Math.log(ALPHA) + Math.log(-2 * Math.log(ALPHA) + 1)) / Math.max(1, planned));
/** Half-width of a 95% normal-mixture confidence sequence for a mean of n values with standard deviation sd. */
export function csHalf(n: number, sd: number, planned: number): number {
  const r2 = rhoFor(planned) ** 2;
  return sd * Math.sqrt(((2 * (n * r2 + 1)) / (n * n * r2)) * Math.log(Math.sqrt(n * r2 + 1) / ALPHA));
}
/** Pairs needed before the interval is drawn, and the weight (in pairs) of the spread known before the start. */
export const MIN_PAIRS = 5, PRIOR_PAIRS = 4;
/**
 * The 95% always-valid interval for the mean of the pair differences. The spread is shrunk toward the spread
 * known before the first day (PRIOR_PAIRS pseudo-pairs) and inflated by 1 + 1/n, because a spread guessed from
 * a handful of days is too often too small; counts with many zeros made that matter (DECISIONS 170).
 */
export function cs(diffs: number[], planned: number, priorSd: number): { lo: number; hi: number; mean: number; sd: number } | null {
  const n = diffs.length;
  if (n < MIN_PAIRS) return null;
  const m = diffs.reduce((s, x) => s + x, 0) / n, ss = diffs.reduce((s, x) => s + (x - m) ** 2, 0);
  const sd = Math.sqrt((ss + PRIOR_PAIRS * priorSd * priorSd) / (n - 1 + PRIOR_PAIRS)) * (1 + 1 / n), h = csHalf(n, sd, planned);
  return { lo: m - h, hi: m + h, mean: m, sd };
}
const meanSd = (xs: number[]) => { const n = xs.length, m = xs.reduce((s, x) => s + x, 0) / n; return { m, sd: n > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) : 0 }; };

// ── Design ─────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Design { sdDay: number | null; history: number; effect: number; days: number; power: number; reachable: boolean }
/** Daily outcomes over past trading days (days without trades count as zero). */
export function pastDays(o: Outcome, trades: Trade[], notes: Notes, today: string, back = 120): number[] {
  const byDay = new Map<string, Trade[]>();
  for (const t of trades) byDay.set(t.tradingDate, [...(byDay.get(t.tradingDate) ?? []), t]);
  const out: number[] = [];
  for (let d = addDays(today, -1), k = 0; k < back * 2 && out.length < back; d = addDays(d, -1), k++) {
    if (!isTradingDay(d)) continue;
    const y = outcomeOf(o, byDay.get(d) ?? [], notes);
    if (y !== null) out.push(y);
  }
  return out;
}
/** Chance that the sequence excludes zero by the last pair, for a true effect `effect` and a day-to-day sd. */
export function powerAt(days: number, effect: number, sdDay: number): number {
  const pairs = Math.floor(days / 2);
  if (pairs < 2 || sdDay <= 0) return 0;
  const sdPair = Math.SQRT2 * sdDay, se = sdPair / Math.sqrt(pairs);
  return phi((Math.abs(effect) - csHalf(pairs, sdPair, pairs)) / se);
}
/** The shortest even run of days that reaches 80% power, or the most power reachable in 250 days. */
export function design(o: Outcome, trades: Trade[], notes: Notes, today: string, effect?: number): Design {
  const xs = pastDays(o, trades, notes, today), sdDay = xs.length >= 10 ? meanSd(xs).sd : null;
  // Default change worth finding: half the day-to-day spread in R; for counts, the whole daily average,
  // since a behaviour aimed at a count usually means to remove it (DECISIONS 171).
  const mean = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  const eff = effect ?? (!sdDay ? (o === 'R' ? 0.5 : 1) : o === 'R' ? Math.round(sdDay * 50) / 100 : Math.max(0.1, Math.round(Math.max(mean, sdDay * 0.5) * 10) / 10));
  if (!sdDay) return { sdDay: null, history: xs.length, effect: eff, days: 40, power: 0, reachable: false };
  for (let d = MIN_DAYS; d <= MAX_DAYS; d += 2) { const p = powerAt(d, eff, sdDay); if (p >= 0.8) return { sdDay, history: xs.length, effect: eff, days: d, power: p, reachable: true }; }
  return { sdDay, history: xs.length, effect: eff, days: MAX_DAYS, power: powerAt(MAX_DAYS, eff, sdDay), reachable: false };
}

// ── Result ─────────────────────────────────────────────────────────────────────────────────────────────────────
export interface LabDay { date: string; arm: Arm; y: number | null; trades: string[]; followed: boolean | null; revealedAt: number | null; firstTrade: number | null; done: boolean }
export interface Result {
  x: Experiment; days: LabDay[]; pairs: number; missingPairs: number; planned: number; priorSd: number;
  est: number | null; interval: { lo: number; hi: number } | null;
  state: 'not-started' | 'running' | 'done' | 'stopped';
  answer: 'better' | 'worse' | 'unclear' | 'too-few';
  follow: { do: { yes: number; of: number }; control: { yes: number; of: number }; unanswered: string[] };
  /** Days whose arm was first shown after the day's first trade. */
  lateReveal: string[];
  sentence: string;
}
const daySubject = (id: string, date: string) => `exp:${id}:${date}`;

export function resultOf(x: Experiment, trades: Trade[], notes: Notes, today: string): Result {
  const byDay = new Map<string, Trade[]>();
  for (const t of trades) byDay.set(t.tradingDate, [...(byDay.get(t.tradingDate) ?? []), t]);
  const A = arms(x.p.seed, x.p.days), stopDay = x.stop ? tradingDate(x.stop.at) : null;
  const days: LabDay[] = x.dates.map((date, k) => {
    const ts = byDay.get(date) ?? [], c = notes[daySubject(x.id, date)];
    const done = date < today && (!stopDay || date <= stopDay);
    const f = c?.comply?.v as { followed?: boolean } | undefined;
    return { date, arm: A[k], y: done ? outcomeOf(x.p.outcome, ts, notes) : null, trades: ts.map((t) => t.id), followed: typeof f?.followed === 'boolean' ? f.followed : null, revealedAt: c?.assign ? c.assign.first : null, firstTrade: ts.length ? Math.min(...ts.map((t) => t.entryTime)) : null, done };
  });
  const diffs: number[] = []; let missingPairs = 0;
  for (let k = 0; k + 1 < days.length; k += 2) {
    const a = days[k], b = days[k + 1];
    if (!a.done || !b.done) continue;
    if (a.y === null || b.y === null) { missingPairs++; continue; }
    diffs.push(a.arm === 'do' ? a.y - b.y : b.y - a.y);
  }
  const planned = Math.floor(x.p.days / 2), O = OUTCOMES[x.p.outcome];
  let est: number | null = null, interval: Result['interval'] = null;
  const hist = pastDays(x.p.outcome, trades.filter((t) => t.tradingDate < x.start), notes, x.start), priorSd = Math.SQRT2 * (hist.length >= 10 ? meanSd(hist).sd || 1 : 1);
  if (diffs.length) est = meanSd(diffs).m;
  const c = cs(diffs, planned, priorSd);
  if (c) interval = { lo: c.lo, hi: c.hi };
  const state: Result['state'] = x.stop ? 'stopped' : today <= x.start ? 'not-started' : days.every((d) => d.done) ? 'done' : 'running';
  const answer: Result['answer'] = !interval ? 'too-few' : interval.lo > 0 ? (O.better > 0 ? 'better' : 'worse') : interval.hi < 0 ? (O.better > 0 ? 'worse' : 'better') : 'unclear';
  const past = days.filter((d) => d.done);
  const tally = (arm: Arm) => { const ds = past.filter((d) => d.arm === arm && d.followed !== null); return { yes: ds.filter((d) => d.followed).length, of: ds.length }; };
  const follow = { do: tally('do'), control: tally('control'), unanswered: past.filter((d) => d.followed === null).map((d) => d.date) };
  const lateReveal = past.filter((d) => d.firstTrade !== null && (d.revealedAt === null || d.revealedAt > d.firstTrade)).map((d) => d.date);
  return { x, days, pairs: diffs.length, missingPairs, planned, priorSd, est, interval, state, answer, follow, lateReveal, sentence: sentenceOf(x, state, answer, est, interval, diffs.length, planned) };
}

const num = (v: number, unit: string) => unit === 'R' ? `${v < 0 ? '−' : v > 0 ? '+' : ''}${Math.abs(v).toFixed(2)} R` : `${v < 0 ? '−' : v > 0 ? '+' : ''}${Math.abs(v).toFixed(1)} ${unit}`;
function sentenceOf(x: Experiment, state: Result['state'], answer: Result['answer'], est: number | null, iv: Result['interval'], pairs: number, planned: number): string {
  const O = OUTCOMES[x.p.outcome], b = x.p.behaviour.replace(/\.$/, '');
  if (state === 'not-started') return `Starts ${x.start}. The first day’s arm is shown that morning.`;
  if (answer === 'too-few') return `${pairs} of ${planned} pairs of days measured. ${MIN_PAIRS} are needed before anything can be said.`;
  const range = `${num(iv!.lo, O.unit)} to ${num(iv!.hi, O.unit)}`;
  if (answer === 'unclear') return `Not sure yet. After ${pairs} of ${planned} pairs, doing it changes ${O.noun} by somewhere from ${range}, and that range includes no change at all.`;
  // Randomised, so causal words are allowed (rule 7).
  const moved = (est ?? 0) > 0 ? 'raised' : 'lowered';
  return `${b} ${moved} ${O.noun} by about ${num(est!, O.unit)} a day (95% sure at any look: ${range}), over ${pairs} pairs of days chosen at random. That makes it ${answer === 'better' ? 'better' : 'worse'} for me.`;
}

// ── Starting points from Review's findings ─────────────────────────────────────────────────────────────────────
export const TEMPLATES: Record<string, Pick<Protocol, 'title' | 'behaviour' | 'control' | 'outcome' | 'rule'>> = {
  revenge: { title: 'A pause after a loss', behaviour: 'Wait 10 minutes after a losing trade before the next entry.', control: 'Trade as usual after a loss.', outcome: 'quick', rule: 'Ten minutes on a clock after every losing exit' },
  sizecreep: { title: 'Steady size', behaviour: 'Keep every trade at my usual size, whatever the last trade did.', control: 'Size as usual.', outcome: 'R', rule: 'Same contracts on every trade' },
  fatigue: { title: 'Stop after three', behaviour: 'Stop trading after three trades.', control: 'Trade as many as usual.', outcome: 'R', rule: 'Platform closed after the third exit' },
  earlyexit: { title: 'Leave the target', behaviour: 'Leave the target in place until it fills or the stop does.', control: 'Manage exits as usual.', outcome: 'R', rule: 'No exit by hand before stop or target' },
  decay: { title: 'Only the plan', behaviour: 'Take only setups written in the morning plan.', control: 'Trade as usual.', outcome: 'R', rule: 'Each entry names a scenario from the plan' },
  late: { title: 'Two losses and done', behaviour: 'Stop for the day after two losses in a row.', control: 'Trade as usual after losses.', outcome: 'late', rule: 'Platform closed after the second loss in a row' },
};
export const blankProtocol = (from?: string | null): Pick<Protocol, 'title' | 'behaviour' | 'control' | 'outcome' | 'rule'> =>
  (from && TEMPLATES[from]) || { title: '', behaviour: '', control: 'Trade as usual.', outcome: 'R', rule: '' };

/** The assignment testimony to write when today's arm is first shown (once per day). */
export function revealEntry(x: Experiment, date: string, notes: Notes) {
  const k = x.dates.indexOf(date), arm = armOn(x, date);
  if (k < 0 || !arm || notes[daySubject(x.id, date)]?.assign) return null;
  return { subject: daySubject(x.id, date), field: 'assign', value: { key: date, arm, draw: drawOf(x.p.seed, k) } };
}
export const complyEntry = (x: Experiment, date: string, followed: boolean, why = '') => ({ subject: daySubject(x.id, date), field: 'comply', value: { key: date, followed, note: why } });
export { daySubject };
