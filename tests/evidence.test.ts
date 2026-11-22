import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../shared/evidence/sha256';
import { confSeq, eBH, eValue, fit, interval95, phi, probit, tInv } from '../shared/evidence/stats';
import { rng } from '../shared/journal/metrics';
import { makeTrader, ARCHETYPES } from '../shared/synth/traders';
import { DETECTOR_VERSION, DETECTORS, runAll, steps } from '../shared/mirror/detectors';
import { canary, explore, keysOf, type ERow } from '../shared/mirror/explore';
import { powerAt, silenceMeans } from '../shared/mirror/silence';
import bench from '../shared/mirror/bench.json';

const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

describe('sha256', () => {
  it('matches node for many lengths and unicode', () => {
    for (const s of ['', 'abc', 'é—日本', ...Array.from({ length: 140 }, (_, i) => 'x'.repeat(i))]) expect(sha256(s)).toBe(createHash('sha256').update(s).digest('hex'));
  });
});

describe('evidence statistics', () => {
  it('quantiles match known values', () => {
    expect(tInv(0.975, 9)).toBeCloseTo(2.262157, 5);
    expect(tInv(0.975, 1000)).toBeCloseTo(1.962339, 5);
    expect(probit(0.975)).toBeCloseTo(1.959964, 5);
    expect(phi(1.959964)).toBeCloseTo(0.975, 6);
  });
  it('fit: hand-worked mean, slope and clustered error', () => {
    // y = 1,2,3,4 in two... four clusters: mean 2.5, residuals -1.5,-.5,.5,1.5; CR1 = sqrt(5 * 4/3) / 4.
    const f = fit([1, 2, 3, 4], null, ['a', 'b', 'c', 'd'])!;
    expect(f.est).toBe(2.5);
    expect(f.seI).toBeCloseTo(Math.sqrt(5 * 4 / 3) / 4, 10);
    const g = fit([1, 3, 5, 7.5], [0, 1, 2, 3], ['a', 'b', 'c', 'd'])!;
    expect(g.est).toBeCloseTo(2.15, 10);
  });
  it('identical outcomes and tiny samples give no claim', () => {
    expect(fit([1, 1, 1, 1], null, [1, 2, 3, 4])).toBeNull();
    expect(fit([1, 2], null, [1, 2])).toBeNull();
  });
  it('false alarms under continuous looking stay under alpha', () => {
    let ever = 0, seq = 0; const RUNS = 600;
    for (let i = 0; i < RUNS; i++) {
      const r = rng(i + 1), y: number[] = []; let hit = false, out = false;
      for (let k = 0; k < 500; k++) {
        y.push(r() < 0.36 ? 1.8 : -1 + 0.0125); // skewed, mean ~0
        if (k >= 19 && k % 10 === 9) { const m = 0.36 * 1.8 + 0.64 * -0.9875, f = fit(y.map((v) => v - m), null, y.map((_, j) => j >> 2))!; if (eValue(f, 0.25 * f.sd, 1) >= 20) hit = true; const s = confSeq(f, 0.25 * f.sd); if (s.lo > 0 || s.hi < 0) out = true; }
      }
      if (hit) ever++; if (out) seq++;
    }
    expect(ever / RUNS).toBeLessThanOrEqual(0.05);
    expect(seq / RUNS).toBeLessThanOrEqual(0.05);
  });
  it('95% intervals cover 93-97% with day effects', () => {
    let hit = 0; const RUNS = 2000;
    for (let i = 0; i < RUNS; i++) {
      const r = rng(i * 17 + 5), y: number[] = [], c: number[] = []; let mood = 0;
      for (let k = 0; k < 100; k++) { if (k % 5 === 0) mood = gauss(r) * 0.2; y.push(mood + gauss(r) * 1.3); c.push(Math.floor(k / 5)); }
      const iv = interval95(fit(y, null, c)!); if (iv.lo <= 0 && iv.hi >= 0) hit++;
    }
    expect(hit / RUNS).toBeGreaterThanOrEqual(0.93); expect(hit / RUNS).toBeLessThanOrEqual(0.97);
  });
  it('e-BH: more comparisons demand more evidence', () => {
    expect(eBH([25, 1], 0.1).pass).toEqual([true, false]);
    expect(eBH([25, 1], 0.1, 3).pass).toEqual([false, false]);
    expect(eBH([Infinity, NaN], 0.1, 100).pass).toEqual([true, false]);
    expect(eBH([40, 30, 1], 0.1, 5).pass).toEqual([true, true, false]); // 2nd needs 25
  });
});

describe('synthetic traders and detectors', () => {
  it('are deterministic and labelled', () => {
    expect(JSON.stringify(makeTrader('revenge', 5, 100))).toBe(JSON.stringify(makeTrader('revenge', 5, 100)));
    for (const a of ARCHETYPES) expect(makeTrader(a, 3, 60).input.trades.every((t) => t.account === 'SYNTH')).toBe(true);
  });
  it('order of input does not matter', () => {
    const t = makeTrader('fatigue', 8, 300).input;
    const a = runAll(t), b = runAll({ ...t, trades: [...t.trades].reverse() });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
  it('find a strong habit and stay quiet on 40 clean traders', () => {
    expect(runAll(makeTrader('revenge', 11, 400).input).fired.has('revenge')).toBe(true);
    let alarms = 0;
    for (let s = 0; s < 40; s++) if ([...runAll(makeTrader('no-edge', 900 + s, 300).input).fired].length) alarms++;
    expect(alarms).toBeLessThanOrEqual(4);
  });
  it('previous trade only counts on the same day and account, and when it was closed', () => {
    const st = steps([{ id: 'a', account: 'x', sym: 'NQ', date: 'd1', entry: 0, exit: 10, qty: 1, net: -1, r: null, risk: null, setup: '', heldR: null }, { id: 'b', account: 'x', sym: 'NQ', date: 'd1', entry: 5, exit: 20, qty: 1, net: 1, r: null, risk: null, setup: '', heldR: null }]);
    expect(st[1].prev).toBeNull(); expect(st[1].k).toBe(2);
  });
});

describe('explore under the ledger', () => {
  const rows = (n: number, effect: number, seed: number): ERow[] => { const r = rng(seed); return Array.from({ length: n }, (_, i) => { const g = r() < 0.4; return { id: 't' + i, date: 'd' + String(Math.floor(i / 5)).padStart(4, '0'), y: gauss(r) * 1.3 + (g ? effect : 0), facets: { session: g ? 'lunch' : 'open', side: r() < 0.5 ? 'long' : 'short', dow: ['mon', 'tue', 'wed'][Math.floor(r() * 3)] } }; }); };
  it('finds a real effect, never on shuffled copies at more than the stated rate', () => {
    const d = rows(500, -0.9, 3);
    expect(explore(d, 'R').findings.map((f) => f.key)).toContain('R|session|lunch');
    const c = canary(d, 'R', 100, 7);
    expect(c.share).toBeLessThanOrEqual(0.1);
  });
  it('the ledger raises the bar and keeps counting', () => {
    const d = rows(300, -0.5, 4), a = explore(d, 'R');
    const b = explore(d, 'R', Array.from({ length: 500 }, (_, i) => 'R|old|' + i));
    expect(b.ledger).toBe(a.ledger + 500);
    expect(b.need).toBeGreaterThan(a.need);
    expect(keysOf(d, 'R').length).toBe(a.compared.length);
  });
});

describe('Truth Bench record', () => {
  it('the shipped scores are from the sealed set for this detector version and passed', () => {
    expect(bench.version).toBe(DETECTOR_VERSION); expect(bench.set).toBe('sealed');
    expect(bench.pass).toEqual({ fdr: true, coverage: true });
    expect(bench.detectors.map((d) => d.key).sort()).toEqual(DETECTORS.map((d) => d.key).sort());
  });
  it('the shipped code is the code that was scored', () => {
    const h = createHash('sha256').update(['shared/mirror/detectors.ts', 'shared/evidence/stats.ts', 'shared/synth/traders.ts'].map((f) => readFileSync(f, 'utf8')).join('\0')).digest('hex').slice(0, 16);
    expect(h).toBe(bench.codeHash);
  });
  it('each detector version saw the sealed set at most once', () => {
    const log = readFileSync('docs/evidence/truth-bench-log.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.set === 'sealed');
    expect(new Set(log.map((l) => l.version)).size).toBe(log.length);
    expect(new Set(log.map((l) => l.seed0)).size).toBe(log.length);
  });
  it('silence is described by measured power', () => {
    expect(powerAt('revenge', 200)).toBeCloseTo(bench.detectors.find((d) => d.key === 'revenge')!.power[1].value, 10);
    expect(powerAt('decay', 100)!).toBeLessThan(powerAt('decay', 900)!);
    expect(silenceMeans('decay', 60)).toMatch(/Too early/);
  });
});
