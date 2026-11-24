/**
 * Phase 9 bench: the work each screen does, timed on a synthetic journal of about 10,000 trades.
 * Usage: tsx scripts/perf.ts [sessions=5500] [out=docs/evidence/phase9-bench.json]
 * Every operation runs repeatedly; p50 and p95 are reported against the 200 ms budget for an interaction.
 * Loading (rebuilding trades from fills and testimony) is reported separately: it happens once per change.
 */
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { synthJournal } from '../shared/synth/journal';
import { BarStore, evidenceFrom } from '../shared/journal/bars';
import { buildTrades, notesOf } from '../shared/journal/doc';
import { journalNotes } from '../shared/journal/intent';
import { claimsOf, completenessOf, daysBetween, gateClaims } from '../shared/journal/review';
import { facetsOf } from '../shared/journal/facets';
import { calibration, decisionOutcome, lessons, luckSplit, mirrorCompare, sayVsDo } from '../shared/mirror/mirror';
import { consistency, entryFacts, toGrade, twins } from '../shared/journal/story';
import { answer } from '../shared/coach/ask';
import { letterOf, periods } from '../shared/coach/letter';
import { experiments, resultOf } from '../shared/lab/lab';
import { addDays } from '../shared/journal/capture';

const sessions = Number(process.argv[2] ?? 5500), out = process.argv[3] ?? 'docs/evidence/phase9-bench.json';
const t0 = performance.now();
const s = synthJournal({ seed: 7, sessions }), store = new BarStore(s.bars), ev = evidenceFrom(store);
const made = performance.now() - t0;

const time = (runs: number, f: () => unknown) => {
  const xs: number[] = [];
  for (let i = 0; i < runs; i++) { const a = performance.now(); f(); xs.push(performance.now() - a); }
  xs.sort((a, b) => a - b);
  return { runs, p50: +xs[Math.floor(runs * 0.5)].toFixed(1), p95: +xs[Math.min(runs - 1, Math.ceil(runs * 0.95) - 1)].toFixed(1), max: +xs[runs - 1].toFixed(1) };
};

const load = { notes: time(5, () => notesOf(s.doc.testimony)), journalNotes: time(5, () => journalNotes(s.doc)) };
const notes = journalNotes(s.doc);
const build = time(5, () => buildTrades(s.doc, ev, notes));
const { trades } = buildTrades(s.doc, ev, notes), today = s.end;
const rows = facetsOf(trades, notes), facts = trades.map((t, i) => entryFacts(t, rows[i], notes)), ids = trades.map((t) => t.id);
const x = experiments(notes)[0];
const derive = () => { const { claims, verdict } = claimsOf(trades, notes, []); const days = daysBetween(trades, notes, addDays(today, -365), today, today); const c = completenessOf(trades, notes, days); return gateClaims(claims, verdict, c); };

const ops: Record<string, ReturnType<typeof time>> = {
  'derive (every screen, after a load)': time(20, derive),
  'facets, first time for a snapshot (trades filters, comparisons)': time(20, () => facetsOf([...trades], notes)),
  'review: grades waiting + consistency': time(20, () => { toGrade(trades, notes); consistency(trades, notes); }),
  'mirror: luck, calibration, grades, say-vs-do, lessons': time(20, () => { luckSplit(trades); calibration(trades, notes); decisionOutcome(trades, notes); sayVsDo(trades, notes); lessons(trades, notes); }),
  'comparisons through the ledger': time(10, () => mirrorCompare(trades, rows, [])),
  'trade page: most like it at entry': time(40, () => twins(Math.floor(Math.random() * trades.length), facts, ids)),
  'coach: one question': time(40, () => answer('What is my average R on NQ shorts after a loss last month?', trades, notes, today)),
  'letters: list + one week': time(20, () => { periods(trades, today); letterOf('week', '2026-11-09', '2026-11-15', trades, notes, today); }),
  'lab: the running answer': time(20, () => (x ? resultOf(x, trades, notes, today) : null)),
};
const report = { at: new Date().toISOString().slice(0, 10), trades: trades.length, sessions, testimony: s.doc.testimony.length, fills: s.doc.fills.length, synthMs: Math.round(made), load: { ...load, buildTrades: build }, budgetMs: 200, ops, over: Object.entries(ops).filter(([, v]) => v.p95 > 200).map(([k]) => k) };
writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 1));
