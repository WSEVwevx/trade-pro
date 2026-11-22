/**
 * Truth Bench: runs the detectors on SYNTHETIC traders with known flaws and scores them.
 *   npm run bench                 tuning set (as often as you like)
 *   npm run bench -- --sealed     sealed set: once per detector version, logged; refuses a second run
 * Writes shared/mirror/bench.json (shown in the app), docs/TRUTH-BENCH.md and the evaluation log.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { BEHAVIOUR_FDR, DETECTORS, DETECTOR_VERSION, runAll, type DetectorKey } from '../shared/mirror/detectors';
import { ARCHETYPES, CLEAN, makeTrader, type Archetype } from '../shared/synth/traders';
import { confSeq, fit, interval95 } from '../shared/evidence/stats';
import { wilson, rng } from '../shared/journal/metrics';
import { DISABLED } from '../shared/mirror/disabled';

const sealed = process.argv.includes('--sealed');
const PER = Number(process.env.BENCH_N) || 400;
const LOG = 'docs/evidence/truth-bench-log.jsonl';
const codeHash = createHash('sha256').update(['shared/mirror/detectors.ts', 'shared/evidence/stats.ts', 'shared/synth/traders.ts'].map((f) => readFileSync(f, 'utf8')).join('\0')).digest('hex').slice(0, 16);
const log = existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const sealedRuns = log.filter((l) => l.set === 'sealed');
if (sealed && sealedRuns.some((l) => l.version === DETECTOR_VERSION)) { console.error(`The sealed set was already evaluated for ${DETECTOR_VERSION}. Fix on tuning data and bump the version.`); process.exit(1); }
// Every sealed evaluation uses seeds no earlier evaluation has seen.
const SEED0 = sealed ? 50_000_000 + sealedRuns.length * 5_000_000 : 1000;
// A look every 10 trades up to 200, then every 50: the trader opens the journal all the time.
const LOOKS = [...Array.from({ length: 19 }, (_, i) => 20 + i * 10), ...Array.from({ length: 16 }, (_, i) => 250 + i * 50)];
const HORIZONS = [50, 200, 1000];
const KEYS = DETECTORS.map((d) => d.key);

interface Acc { runs: number; firedEver: Record<string, number>; firedAt: Record<string, number[]>; time: Record<string, number[]> }
const acc = Object.fromEntries(ARCHETYPES.map((a) => [a, { runs: 0, firedEver: {}, firedAt: {}, time: {} } as Acc])) as Record<Archetype, Acc>;
let fdpSum = 0, fdpN = 0, cleanAlarms = 0, cleanN = 0, behaviourAlarms = 0, fdpEnd = 0;
const t0 = Date.now();
for (const a of ARCHETYPES) for (let s = 0; s < PER; s++) {
  const tr = makeTrader(a, SEED0 + ARCHETYPES.indexOf(a) * 100_000 + s);
  const first: Partial<Record<DetectorKey, number>> = {};
  const A = acc[a];
  let last = new Set<DetectorKey>();
  for (const n of LOOKS) {
    const trades = tr.input.trades.slice(0, n), end = trades[trades.length - 1].date;
    // The day in progress has no statement yet.
    const { fired } = runAll({ trades, statements: tr.input.statements.filter((d) => d.date < end) }, KEYS);
    for (const k of fired) if (first[k] === undefined) first[k] = n;
    if (HORIZONS.includes(n)) for (const k of KEYS) (A.firedAt[k] ??= [0, 0, 0])[HORIZONS.indexOf(n)] += first[k] !== undefined ? 1 : 0;
    last = fired;
  }
  A.runs++;
  for (const k of Object.keys(first) as DetectorKey[]) { A.firedEver[k] = (A.firedEver[k] ?? 0) + 1; (A.time[k] ??= []).push(first[k]!); }
  const ever = Object.keys(first) as DetectorKey[];
  const wrong = ever.filter((k) => !tr.truth.includes(k));
  // "Lucky" and "unlucky" traders were selected for misleading data, so they are scored apart.
  if (a !== 'lucky-bad' && a !== 'unlucky-good') {
    fdpSum += ever.length ? wrong.length / ever.length : 0; fdpN++;
    const e = [...last]; fdpEnd += e.length ? e.filter((k) => !tr.truth.includes(k)).length / e.length : 0;
    if (CLEAN.includes(a)) { cleanN++; if (wrong.length) cleanAlarms++; if (wrong.some((k) => k !== 'edge' && k !== 'harm')) behaviourAlarms++; }
  }
}

// Interval coverage on 2,400 runs per sample size, half of them with an edge; skewed R results with day effects.
const coverage = HORIZONS.map((n) => {
  let hit = 0, seqHit = 0; const RUNS = 2400;
  for (let i = 0; i < RUNS; i++) {
    const edge = i % 2 ? 0.2 : 0, r = rng(SEED0 + 9_000_000 + i * 31 + n);
    const g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const y: number[] = [], c: number[] = []; let day = 0, left = 0, mood = 0, seqOk = true;
    for (let k = 0; k < n; k++) {
      if (!left) { day++; left = 2 + Math.floor(r() * 7); mood = g() * 0.15; }
      left--;
      const tgt = 1.5 + r();
      y.push(r() < (1 + edge + mood) / (tgt + 1) ? tgt : -1); c.push(day);
      if (n === 1000 && k >= 29 && k % 10 === 9) { const f = fit(y, null, c); if (f) { const s = confSeq(f, 0.25 * f.sd); if (edge < s.lo || edge > s.hi) seqOk = false; } }
    }
    const f = fit(y, null, c)!, iv = interval95(f);
    if (edge >= iv.lo && edge <= iv.hi) hit++;
    if (seqOk) seqHit++;
  }
  return { n, runs: RUNS, coverage: hit / RUNS, se: Math.sqrt((hit / RUNS) * (1 - hit / RUNS) / RUNS), always: n === 1000 ? seqHit / RUNS : null };
});

const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
const rows = DETECTORS.map((d) => {
  const owners = ARCHETYPES.filter((a) => a !== 'lucky-bad' && a !== 'unlucky-good' && a !== 'revenge' ? makeTrader(a, 1, 30).truth.includes(d.key) : a === 'revenge' && (d.key === 'revenge' || d.key === 'harm'));
  // The trader built for this flaw is the one power is quoted on.
  const own = owners.find((a) => ({ edge: 'real-edge', harm: 'revenge', revenge: 'revenge', sizecreep: 'size-creep', fatigue: 'fatigue', earlyexit: 'early-exit', decay: 'decay', missing: 'missing-logs' } as Record<string, string>)[d.key] === a) ?? owners[0];
  const A = acc[own];
  let tp = 0, fp = 0;
  for (const a of ARCHETYPES) { if (a === 'lucky-bad' || a === 'unlucky-good') continue; const f = acc[a].firedEver[d.key] ?? 0; if (owners.includes(a)) tp += f; else fp += f; }
  const pow = HORIZONS.map((_, i) => wilson((A.firedAt[d.key] ?? [0, 0, 0])[i], A.runs)!);
  return {
    key: d.key, title: d.title, owner: own, enabled: !DISABLED.includes(d.key),
    precision: tp + fp ? tp / (tp + fp) : null, recall: (A.firedEver[d.key] ?? 0) / A.runs,
    power: pow.map((w) => ({ value: w.value, lo: w.lo, hi: w.hi })), medianTrades: med(A.time[d.key] ?? []),
    falsePer100Clean: (100 * ['no-edge', 'real-edge'].reduce((x, a) => x + (makeTrader(a as Archetype, 1, 30).truth.includes(d.key) ? 0 : acc[a as Archetype].firedEver[d.key] ?? 0), 0)) / ['no-edge', 'real-edge'].reduce((x, a) => x + (makeTrader(a as Archetype, 1, 30).truth.includes(d.key) ? 0 : acc[a as Archetype].runs), 0),
  };
});
const fdr = fdpSum / fdpN, cov = coverage.every((c) => c.coverage >= 0.93 && c.coverage <= 0.97);
const luck = { luckyClaimedEdge: (acc['lucky-bad'].firedEver.edge ?? 0) / PER, unluckyClaimedHarm: (acc['unlucky-good'].firedEver.harm ?? 0) / PER, luckyHarmFound: (acc['lucky-bad'].firedEver.harm ?? 0) / PER, unluckyEdgeFound: (acc['unlucky-good'].firedEver.edge ?? 0) / PER };
const result = {
  version: DETECTOR_VERSION, set: sealed ? 'sealed' : 'tuning', codeHash, seed0: SEED0, tradersPerKind: PER, looks: LOOKS.length, at: new Date().toISOString().slice(0, 10),
  fdrTarget: BEHAVIOUR_FDR, fdrEver: fdr, fdrEnd: fdpEnd / fdpN, fdrSe: Math.sqrt(fdr * (1 - fdr) / fdpN),
  falseAlarmsPer100Clean: (100 * cleanAlarms) / cleanN, behaviourAlarmsPer100Clean: (100 * behaviourAlarms) / cleanN, cleanSe: 100 * Math.sqrt((cleanAlarms / cleanN) * (1 - cleanAlarms / cleanN) / cleanN), cleanTraders: cleanN,
  coverage, luck, detectors: rows, pass: { fdr: fdr <= BEHAVIOUR_FDR, coverage: cov },
};
appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), set: result.set, version: DETECTOR_VERSION, codeHash, seed0: SEED0, fdrEver: fdr, coverage: coverage.map((c) => c.coverage), power: Object.fromEntries(rows.map((r) => [r.key, r.power.map((p) => p.value)])), pass: result.pass }) + '\n');
if (sealed) writeFileSync('shared/mirror/bench.json', JSON.stringify(result, null, 1) + '\n');

const pc = (x: number | null) => (x === null ? '–' : (100 * x).toFixed(1) + '%');
const md = `# Truth Bench

**All data on this page is SYNTHETIC.** ${sealed ? 'Sealed' : 'Tuning'} set, detector version ${DETECTOR_VERSION}, code ${codeHash}, ${PER} traders of each of ${ARCHETYPES.length} kinds, 1,000 trades
each, ${LOOKS.length} looks per trader (the journal is checked constantly, and counted as such). Run: \`npm run bench${sealed ? ' -- --sealed' : ''}\` on ${os.cpus()[0].model.trim()}, ${Math.round((Date.now() - t0) / 1000)} s.

| Check | Required | Measured | |
| --- | --- | --- | --- |
| False discoveries, ever claimed at any look | at most ${pc(BEHAVIOUR_FDR)} | ${pc(fdr)} (± ${pc(1.96 * result.fdrSe)}) | ${fdr <= BEHAVIOUR_FDR ? 'pass' : 'FAIL'} |
| False discoveries, claimed at the end | at most ${pc(BEHAVIOUR_FDR)} | ${pc(result.fdrEnd)} | ${result.fdrEnd <= BEHAVIOUR_FDR ? 'pass' : 'FAIL'} |
| Clean traders with any false alarm in 1,000 trades | published | ${result.falseAlarmsPer100Clean.toFixed(1)} per 100 (± ${(1.96 * result.cleanSe).toFixed(1)}), of which behaviour ${result.behaviourAlarmsPer100Clean.toFixed(1)} | |
${coverage.map((c) => `| 95% interval for mean R, n = ${c.n} | 93-97% | ${pc(c.coverage)} (± ${pc(1.96 * c.se)}, ${c.runs} runs) | ${c.coverage >= 0.93 && c.coverage <= 0.97 ? 'pass' : 'FAIL'} |`).join('\n')}
| Always-valid interval, right at every look up to 1,000 | at least 95% | ${pc(coverage[2].always)} | ${coverage[2].always! >= 0.95 ? 'pass' : 'FAIL'} |

## Detectors

Power = share of traders with the flaw that were found by that many trades. Brackets: 95% interval of the score itself.

| Detector | Judged on | 50 trades | 200 trades | 1,000 trades | Median trades to find | Precision | False per 100 clean | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${rows.map((r) => `| ${r.title} | ${r.owner} | ${r.power.map((p) => `${pc(p.value)} [${pc(p.lo)}, ${pc(p.hi)}]`).join(' | ')} | ${r.medianTrades ?? 'not found'} | ${pc(r.precision)} | ${r.falsePer100Clean.toFixed(1)} | ${r.enabled ? 'on' : 'DISABLED'} |`).join('\n')}

## Luck

| Trader | What the journal claimed |
| --- | --- |
| Bad but lucky (true mean -0.1 R, first 200 trades selected to look good) | wrongly "positive expectancy" for ${pc(luck.luckyClaimedEdge)}; found the truth by 1,000 trades for ${pc(luck.luckyHarmFound)} |
| Good but unlucky (true mean +0.15 R, first 200 selected to look flat or bad) | wrongly "negative expectancy" for ${pc(luck.unluckyClaimedHarm)}; found the truth by 1,000 trades for ${pc(luck.unluckyEdgeFound)} |

These two kinds are selected for misleading data, so they are not part of the false-discovery figure.

## How it is kept honest

- Tuning and sealed sets use different seeds. A sealed run is refused twice for one detector version, and each uses fresh seeds.
- Every run is logged: [truth-bench-log.jsonl](evidence/truth-bench-log.jsonl).
- Precision depends on this mix of traders. It is not the chance that a claim about *you* is right.
- The synthetic traders are simple. Real people mix flaws, and real markets change. Passing here is necessary, not sufficient.
`;
writeFileSync(sealed ? 'docs/TRUTH-BENCH.md' : 'docs/evidence/truth-bench-tuning.md', md);
console.log(md);
