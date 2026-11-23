/**
 * A SYNTHETIC journal: one made-up NQ/ES trader with fills, stops, bars and everything a person writes. Used for the
 * design work, empty states and the demo. Every fill has source "synthetic"; it is never stored with real records.
 * Seeded and deterministic.
 */
import { rng } from '../journal/metrics';
import { daySchedule, etTime, rollInfo, tradingDate } from '../journal/spec';
import { emptyJournal, testify, type JournalDoc, type NewEntry } from '../journal/doc';
import { emptyBars, packDay, dateStart, priorDate, type BarsDoc } from '../journal/bars';
import type { JFill } from '../journal/model';
import { arms, drawOf, tradingDaysAfter } from '../lab/lab';
import { sha256 } from '../evidence/sha256';
import { INSTRUMENTS, type Bar, type Side, type Sym } from '../types';

const MIN = 60_000, HOUR = 3_600_000;
const SETUPS = ['Opening drive', 'VWAP pullback', 'Prior-day level', 'Failed breakout'];
const REASONS: Record<string, string[]> = {
  'Opening drive': ['Strong open above the overnight high, first pullback held.', 'Gap and go; volume on the first 5 minutes.', 'Drive off the open, ES confirming.'],
  'VWAP pullback': ['Trend day, first touch of VWAP after the open.', 'Pulled back to VWAP into the 15-minute low.', 'Held VWAP twice, entered on the second test.'],
  'Prior-day level': ['Prior-day high tested from below, rejected.', 'Took the reclaim of the prior close.', 'Overnight low swept and reclaimed.'],
  'Failed breakout': ['Break of the opening range failed back inside.', 'New high on falling volume, back under the range.', 'Trapped longs above the IB high.'],
};
const NOTES_GOOD = ['Waited for the level. Sized as planned.', 'Patient entry, took the target.', 'Did what the plan said.', 'Clean. Nothing to change.'];
const NOTES_BAD = ['Entered before the candle closed.', 'Moved the stop once. Should not have.', 'Took it because I was flat all morning.', 'Chased the second leg.', 'Exited on the first wiggle against me.'];
const LESSONS = ['Wait for the close of the signal bar.', 'The stop is the stop.', 'No trades between 11:30 and 13:30 unless the plan names one.', 'First loss of the day: stand up for five minutes.'];
const EMOTIONS = ['Calm', 'Confident', 'Anxious', 'Impatient', 'Tired'];
const MISTAKES = ['Chased entry', 'Moved stop', 'Exited early', 'Too big', 'No plan'];

export interface SynthJournal { doc: JournalDoc; bars: BarsDoc; end: string; label: 'SYNTHETIC' }

/** Trading dates (with a regular session) ending at `end`, oldest first. */
export function sessionsBefore(end: string, n: number): string[] {
  const out: string[] = [];
  for (let t = Date.parse(end + 'T12:00:00Z'); out.length < n; t -= 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10), dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6 && daySchedule(d).rth) out.push(d);
  }
  return out.reverse();
}
const grid = (x: number) => Math.round(x * 4) / 4;

/** One day's minute path, 18:00 ET the evening before to 17:00 ET. */
function dayPath(date: string, start: number, r: () => number, vol: number): Bar[] {
  const s = daySchedule(date), from = dateStart(date), out: Bar[] = [];
  let p = start, drift = (r() - 0.5) * vol * 0.06;
  for (let t = from; t < s.close; t += MIN) {
    const et = (t - from) / HOUR, rth = s.rth && t >= s.rth.open && t < s.rth.close;
    const v = vol * (rth ? (t - s.rth!.open < 60 * MIN ? 1.6 : 1) : 0.45) * (et > 5 && et < 9 ? 0.6 : 1);
    if (r() < 0.004) drift = (r() - 0.5) * vol * 0.08;
    const o = p, c = grid(o + drift + (r() + r() + r() - 1.5) * v);
    const h = grid(Math.max(o, c) + r() * v * 0.7), l = grid(Math.min(o, c) - r() * v * 0.7);
    out.push({ t, o, h, l, c, v: Math.round((rth ? 900 : 180) * (0.5 + r())) });
    p = c;
  }
  return out;
}

export function synthJournal(o: { seed?: number; sessions?: number; end?: string; barDays?: number } = {}): SynthJournal {
  const r = rng(o.seed ?? 7), end = o.end ?? '2026-11-20', dates = sessionsBefore(end, o.sessions ?? 200), barDays = new Set(dates.slice(-(o.barDays ?? 15)));
  const fills: JFill[] = [], stops: JournalDoc['stops'] = [], targets: JournalDoc['targets'] = [];
  const said: { t: number; e: NewEntry }[] = [];
  const say = (t: number, subject: string, field: string, value: unknown) => said.push({ t, e: { subject, field, value } });
  const bars = emptyBars();
  const keep = (sym: Sym, date: string, b: Bar[]) => { (bars.days[sym] ??= {})[date] = { src: 'synthetic', b: packDay(b, sym, dateStart(date)) }; };
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  let px: Record<'NQ' | 'ES', number> = { NQ: 20480, ES: 5910 }, n = 0, skill = 0.12;

  say(Date.parse(dates[0] + 'T12:00:00Z') - 20 * 86_400_000, 'settings', 'rules', ['Wrote my plan before the open', 'Only took setups from my plan', 'Respected my stop on every trade', 'Stopped after two losses', 'No trades 11:30 to 13:30']);
  say(Date.parse(dates[0] + 'T12:00:00Z') - 20 * 86_400_000, 'settings', 'limits', { maxTrades: 5, maxLossDay: 900, maxContracts: 4, maxRisk: 400, cooldownMin: 5, lossesInRow: 2 });

  for (const [di, date] of dates.entries()) {
    const sch = daySchedule(date), open = sch.rth!.open;
    const paths = { NQ: dayPath(date, px.NQ, r, 4.2), ES: dayPath(date, px.ES, r, 1.15) };
    px = { NQ: paths.NQ.at(-1)!.c, ES: paths.ES.at(-1)!.c };
    if (barDays.has(date)) for (const s of ['NQ', 'ES'] as const) { keep(s, date, paths[s]); const pd = priorDate(date); if (!bars.days[s]?.[pd]) keep(s, pd, dayPath(pd, paths[s][0].o, rng(di + 99), s === 'NQ' ? 4.2 : 1.15)); }
    const skip = r() < 0.12, missingLog = r() < 0.04;
    const [y, m, d] = date.split('-').map(Number);
    const at = (h: number, mi = 0) => etTime(y, m - 1, d, h * 60 + mi);
    // The plan, before the open on most days.
    if (!missingLog && r() < 0.86) {
      const lv = grid(px.NQ + (r() - 0.5) * 80);
      say(at(8, 20 + Math.floor(r() * 50)), `day:${date}`, 'plan', {
        bias: pick(['long', 'short', 'neutral']), maxRisk: 900,
        levels: [{ name: 'Overnight high', price: grid(lv + 22) }, { name: 'Prior close', price: lv }, { name: 'Overnight low', price: grid(lv - 31) }],
        scenarios: [{ if: 'Open above the overnight high and hold 5 minutes', then: 'Opening drive long, stop under the 5-minute low', setup: 'Opening drive' }, { if: 'Rejected at the prior-day high', then: 'Fade to VWAP', setup: 'Prior-day level' }],
        experiment: di > 70 ? 'Wait for the signal bar to close before entering.' : '', notes: '',
      });
      say(at(8, 10), `day:${date}`, 'checkin', { mood: 2 + Math.floor(r() * 3), energy: 2 + Math.floor(r() * 3), note: '' });
    }
    if (skip) { if (r() < 0.5) say(at(16, 30), `day:${date}`, 'noTrade', 'Nothing in my plan set up.'); continue; }
    const count = 1 + Math.floor(r() * r() * 6);
    let tEnd = open + Math.floor(r() * 20) * MIN, losses = 0;
    for (let k = 0; k < count; k++) {
      const late = k >= 3, revenge = losses > 0 && r() < 0.35;
      const sym: Sym = r() < 0.5 ? 'NQ' : r() < 0.55 ? 'MNQ' : r() < 0.7 ? 'ES' : 'MES';
      const root = INSTRUMENTS[sym].root as 'NQ' | 'ES', path = paths[root];
      let entryT = tEnd + (revenge ? 1 + Math.floor(r() * 3) : 4 + Math.floor(r() * 50)) * MIN;
      if (k === 0 && r() < 0.12) entryT = at(3, 5 + Math.floor(r() * 90)); // a London trade
      const i0 = Math.floor((entryT - path[0].t) / MIN);
      if (i0 < 1 || i0 >= path.length - 30) break;
      const setup = pick(SETUPS), b0 = path[i0], side: Side = path[i0 - 1].c > path[Math.max(0, i0 - 30)].c ? 1 : -1;
      const entry = grid(b0.o + (r() - 0.5) * (root === 'NQ' ? 2 : 0.5)), riskPts = grid((root === 'NQ' ? 12 : 3.5) * (0.7 + r() * 0.8));
      const qty = (INSTRUMENTS[sym].micro ? 2 + Math.floor(r() * 4) : 1 + (r() < 0.25 ? 1 : 0)) * (late && r() < 0.3 ? 2 : 1);
      const stop = grid(entry - side * riskPts), target = grid(entry + side * riskPts * (1.6 + r()));
      // Walk forward: stop, target, an early exit, or time.
      const edge = skill - (late ? 0.25 : 0) - (revenge ? 0.35 : 0) - (di / dates.length) * 0.05;
      let exitP = 0, exitT = 0;
      const earlyAt = r() < 0.3 ? 0.4 + r() * 0.5 : null;
      for (let i = i0; i < Math.min(path.length, i0 + 90); i++) {
        const b = path[i], fav = side > 0 ? b.h - entry : entry - b.l, adv = side > 0 ? entry - b.l : b.h - entry;
        const nudge = r() < 0.5 + edge * 0.5;
        if (adv >= riskPts && !(nudge && fav >= riskPts * 1.6)) { exitP = stop; exitT = b.t + 30_000; break; }
        if (fav >= Math.abs(target - entry)) { exitP = target; exitT = b.t + 30_000; break; }
        if (earlyAt !== null && fav >= riskPts * earlyAt) { exitP = grid(entry + side * riskPts * earlyAt); exitT = b.t + 45_000; break; }
        if (i === Math.min(path.length, i0 + 90) - 1) { exitP = grid(b.c); exitT = b.t + 59_000; }
      }
      if (!exitT) break;
      const id = `S${(++n).toString().padStart(4, '0')}`, contract = rollInfo(sym, entryT).contract, half = Math.round((INSTRUMENTS[sym].micro ? 0.62 : 2.25) * qty * 100) / 100;
      const base = { account: 'SIM-1', symbol: sym, contract, source: 'synthetic' as const, simulated: false, rec: exitT + HOUR };
      const scale = qty >= 2 && r() < 0.25 && exitP === target;
      fills.push({ ...base, id: `${id}a`, side, qty, price: entry, t: entryT + 7_000, commission: half });
      if (scale) {
        const mid = grid(entry + side * riskPts);
        fills.push({ ...base, id: `${id}b`, side: (-side) as Side, qty: 1, price: mid, t: exitT - 4 * MIN, commission: Math.round((half / qty) * 100) / 100 }, { ...base, id: `${id}c`, side: (-side) as Side, qty: qty - 1, price: exitP, t: exitT, commission: Math.round((half - half / qty) * 100) / 100 });
      } else fills.push({ ...base, id: `${id}b`, side: (-side) as Side, qty, price: exitP, t: exitT, commission: half });
      const stopKnown = r() < 0.78;
      if (stopKnown) stops.push({ account: 'SIM-1', contract, t: entryT + 8_000, price: stop });
      if (stopKnown && r() < 0.6) targets.push({ account: 'SIM-1', contract, t: entryT + 8_500, price: target });
      const tid = `T:${id}a`, won = side * (exitP - entry) > 0;
      if (won) losses = 0; else losses++;
      tEnd = exitT;
      if (missingLog) continue;
      // Intent ticket: sometimes before the entry, usually after.
      const ticketAt = r() < 0.3 ? entryT - Math.floor(r() * 3) * MIN : exitT + (5 + Math.floor(r() * 300)) * MIN;
      say(ticketAt, tid, 'setup', setup);
      say(ticketAt, tid, 'reason', pick(REASONS[setup]));
      say(ticketAt, tid, 'confidence', 40 + Math.floor(r() * 11) * 5);
      if (!stopKnown && r() < 0.6) say(ticketAt, tid, 'stop', stop);
      if (r() < 0.45) say(entryT + 20_000, `grade:${tid}`, 'blind', { grade: Math.max(1, Math.min(5, Math.round(3 + edge * 4 + (r() - 0.5) * 2))), stage: 'entry', ms: 4000 + Math.floor(r() * 9000), why: '', seen: 'bars' });
      const reviewAt = date === end ? null : exitT + (60 + Math.floor(r() * 600)) * MIN;
      if (reviewAt) {
        const bad = revenge || late || !won && r() < 0.4;
        say(reviewAt, tid, 'emotion', revenge ? 'Impatient' : late ? 'Tired' : pick(EMOTIONS.slice(0, 3)));
        if (bad) say(reviewAt, tid, 'mistake', [revenge ? 'Chased entry' : pick(MISTAKES)]);
        say(reviewAt, tid, 'notes', bad ? pick(NOTES_BAD) : pick(NOTES_GOOD));
        if (bad && r() < 0.4) say(reviewAt, tid, 'lesson', pick(LESSONS));
        say(reviewAt, tid, 'reviewed', true);
      }
    }
    if (!missingLog && date !== end) {
      say(at(16, 20 + Math.floor(r() * 60)), `day:${date}`, 'debrief', { well: pick(['Waited for my levels.', 'Sized right all day.', 'Stopped when I said I would.']), change: pick(['Fewer trades after 11:00.', 'Let the first trade work.', 'Stand up after a loss.']), score: 2 + Math.floor(r() * 4) });
      say(at(16, 40), `day:${date}`, 'rules', { 'Wrote my plan before the open': r() < 0.85, 'Only took setups from my plan': r() < 0.7, 'Respected my stop on every trade': r() < 0.8, 'Stopped after two losses': r() < 0.75, 'No trades 11:30 to 13:30': r() < 0.8 });
    }
    skill += (r() - 0.5) * 0.004;
  }
  // One experiment, sealed 40 sessions before the end and still running: arms from the seed, shown each
  // morning, and whether I followed the day written after the close (no draws from r, so trades are unchanged).
  if (dates.length > 45) {
    const k0 = dates.length - 41, sealDay = dates[k0 - 1], [sy, sm, sd] = sealDay.split('-').map(Number);
    const protocol = { title: 'Wait for the close', behaviour: 'Wait for the signal bar to close before entering.', control: 'Enter as usual.', outcome: 'R' as const, rule: 'No order until the bar that triggers it has closed', unit: 'day' as const, days: 50, power: 0.42, effect: 0.75, seed: 'synth-wait-close-7' };
    say(etTime(sy, sm - 1, sd, 16 * 60 + 45), 'exp:synthwait', 'protocol', protocol);
    const A = arms(protocol.seed, protocol.days), ds = tradingDaysAfter(sealDay, protocol.days);
    ds.forEach((date, k) => {
      if (date > end) return;
      const [y, m, d] = date.split('-').map(Number), h = parseInt(sha256(`${protocol.seed}:follow:${date}`).slice(0, 4), 16) / 65536;
      say(etTime(y, m - 1, d, 8 * 60 + 5), `exp:synthwait:${date}`, 'assign', { key: date, arm: A[k], draw: drawOf(protocol.seed, k) });
      if (date !== end && h < 0.9) say(etTime(y, m - 1, d, 16 * 60 + 50), `exp:synthwait:${date}`, 'comply', { key: date, followed: h < (A[k] === 'do' ? 0.72 : 0.84), note: '' });
    });
  }
  // The testimony chain is written in time order.
  let doc: JournalDoc = { ...emptyJournal(), fills, stops, targets };
  said.sort((a, b) => a.t - b.t);
  for (let i = 0; i < said.length;) { let j = i; while (j < said.length && said[j].t === said[i].t) j++; doc = testify(doc, said.slice(i, j).map((x) => x.e), said[i].t); i = j; }
  return { doc, bars, end, label: 'SYNTHETIC' };
}
export const synthDate = (s: SynthJournal) => tradingDate(Date.parse(s.end + 'T15:00:00Z'));
