/**
 * SYNTHETIC traders with known flaws, for the Truth Bench. Seeded and deterministic. Nothing here is real, and
 * nothing here may be mixed with real records. The truth about each trader is returned next to their trades.
 */
import { rng } from '../journal/metrics';
import { INSTRUMENTS, type Sym } from '../types';
import type { DayStatement, MInput, MTrade } from '../evidence/trade';
import type { DetectorKey } from '../mirror/detectors';

export type Archetype = 'no-edge' | 'real-edge' | 'revenge' | 'size-creep' | 'fatigue' | 'early-exit' | 'decay' | 'lucky-bad' | 'unlucky-good' | 'missing-logs';
export const ARCHETYPES: Archetype[] = ['no-edge', 'real-edge', 'revenge', 'size-creep', 'fatigue', 'early-exit', 'decay', 'lucky-bad', 'unlucky-good', 'missing-logs'];
/** Traders without a behaviour flaw: any behaviour alarm on them is false. */
export const CLEAN: Archetype[] = ['no-edge', 'real-edge', 'lucky-bad', 'unlucky-good'];

export interface SynthTrader { archetype: Archetype; seed: number; input: MInput; /** Findings that are true of this trader. */ truth: DetectorKey[] }

const DAY = 86_400_000, MIN = 60_000;
const SETUPS = ['Opening drive', 'VWAP pullback', 'Prior-day level'];

interface Params { edge: number; fatigue: number; revengeP: number; revengeEdge: number; creep: number; early: number; earlyGain: number; decayPer100: number; dropLoss: number }
const BASE: Params = { edge: 0, fatigue: 0, revengeP: 0, revengeEdge: 0, creep: 0, early: 0.2, earlyGain: 0, decayPer100: 0, dropLoss: 0 };
const SPEC: Record<Archetype, { p: Partial<Params>; truth: DetectorKey[] }> = {
  'no-edge': { p: {}, truth: [] },
  'real-edge': { p: { edge: 0.2 }, truth: ['edge'] },
  revenge: { p: { revengeP: 0.45, revengeEdge: -0.35 }, truth: ['revenge', 'harm'] },
  'size-creep': { p: { creep: 0.35 }, truth: ['sizecreep'] },
  fatigue: { p: { fatigue: -0.5, edge: 0.12 }, truth: ['fatigue'] },
  'early-exit': { p: { early: 0.5, earlyGain: 0.18, edge: 0 }, truth: ['earlyexit'] },
  decay: { p: { edge: 0.35, decayPer100: -0.12 }, truth: ['decay', 'edge'] },
  'lucky-bad': { p: { edge: -0.1 }, truth: ['harm'] },
  'unlucky-good': { p: { edge: 0.15 }, truth: ['edge'] },
  'missing-logs': { p: { dropLoss: 0.1 }, truth: ['missing'] },
};

/** Weekdays from a start date. */
function dayIso(i: number): { iso: string; t: number } {
  const start = Date.UTC(2023, 0, 2), week = Math.floor(i / 5), dow = i % 5, t = start + (week * 7 + dow) * DAY;
  return { iso: new Date(t).toISOString().slice(0, 10), t: t + 14.5 * 3_600_000 };
}

function generate(p: Params, seed: number, n: number): { input: MInput } {
  const r = rng(seed * 7919 + 13);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const sym: Sym = r() < 0.5 ? 'MNQ' : r() < 0.5 ? 'NQ' : r() < 0.5 ? 'MES' : 'ES';
  const inst = INSTRUMENTS[sym], baseQty = 1 + Math.floor(r() * 3), perDay = 4 + r() * 3;
  const trades: MTrade[] = [], statements: DayStatement[] = [];
  let count = 0, topCount = 0;
  for (let d = 0; count < n; d++) {
    const { iso, t: open } = dayIso(d);
    const k = Math.max(1, Math.round(perDay + gauss() * 2));
    const mood = gauss() * 0.15;
    let t = open + r() * 20 * MIN, prevNet = 0, dayNet = 0, contracts = 0;
    for (let i = 0; i < k && count < n; i++) {
      const quick = i > 0 && prevNet < 0 && r() < p.revengeP;
      t += i === 0 ? 0 : quick ? (0.5 + r() * 4) * MIN : (1 + -Math.log(1 - r()) * 24) * MIN;
      const setup = SETUPS[r() < 0.55 ? 0 : r() < 0.6 ? 1 : 2];
      let edge = p.edge + mood;
      if (p.decayPer100 && setup === SETUPS[0]) edge += (p.decayPer100 * topCount) / 100;
      if (setup === SETUPS[0]) topCount++;
      if (quick) edge += p.revengeEdge;
      if (i + 1 >= 6) edge += p.fatigue;
      const target = 1.5 + r(), cost = 0.04;
      // Win probability that gives the wanted mean after costs.
      const pw = Math.max(0.02, Math.min(0.95, (1 + edge + cost) / (target + 1)));
      let gross: number, held: number | null = null;
      if (r() < p.early) {
        // Closed by hand at u R. From there a fair market reaches the target with probability (u+1)/(target+1).
        const u = Math.min(target * 0.9, 0.25 + r() * 0.9);
        // Price first has to reach u: chance matches the wanted mean.
        const reach = Math.max(0.02, Math.min(0.97, (1 + edge + cost) / (u + 1)));
        if (r() < reach) { gross = u; held = r() < Math.min(0.97, (u + 1) / (target + 1) + p.earlyGain) ? target : -1; }
        else { gross = -1; held = null; }
      } else gross = r() < pw ? target : -1 - Math.max(0, gauss() * 0.04);
      const rr = gross - cost;
      let qty = baseQty;
      if (p.creep) for (let j = 1; j <= i; j++) if (r() < p.creep) qty++;
      if (r() < 0.15) qty = Math.max(1, qty + (r() < 0.5 ? -1 : 1));
      const stopPts = Math.round((sym.includes('NQ') ? 12 + r() * 14 : 3 + r() * 3) * 4) / 4;
      const risk = stopPts * inst.pointValue * qty, net = Math.round(rr * risk * 100) / 100;
      const hold = (2 + r() * 25) * MIN, exit = t + hold;
      const known = r() > 0.12;
      const keep = !(net < 0 && r() < p.dropLoss);
      dayNet += net; contracts += qty;
      count++;
      if (keep) trades.push({ id: `S${seed}-${count}`, account: 'SYNTH', sym, date: iso, entry: t, exit, qty, net, r: known ? net / risk : null, risk: known ? risk : null, setup: r() < 0.9 ? setup : '', heldR: known && held !== null ? held - cost : null });
      prevNet = net; t = exit;
    }
    statements.push({ date: iso, net: Math.round((dayNet + (r() - 0.5) * 0.6 * contracts) * 100) / 100, contracts });
  }
  return { input: { trades, statements } };
}

const first200 = (i: MInput) => { const xs = i.trades.slice(0, 200).filter((t) => t.r !== null).map((t) => t.r!); return xs.reduce((a, b) => a + b, 0) / xs.length; };

export function makeTrader(archetype: Archetype, seed: number, n = 1000): SynthTrader {
  const spec = SPEC[archetype], p = { ...BASE, ...spec.p };
  let input = generate(p, seed, n).input;
  // Luck is made by selection: draw until the first 200 trades look the opposite of the truth.
  if (archetype === 'lucky-bad' || archetype === 'unlucky-good')
    for (let k = 1; k < 400 && !(archetype === 'lucky-bad' ? first200(input) > 0.05 : first200(input) < 0.02); k++) input = generate(p, seed + k * 1_000_003, n).input;
  return { archetype, seed, input, truth: spec.truth };
}
