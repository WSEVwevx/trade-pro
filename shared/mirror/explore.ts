/**
 * Exploration under a ledger: every group-against-the-rest comparison is counted forever, and only what survives
 * e-BH across ALL comparisons ever made is called a finding. Also the null canary: the same engine on shuffled copies.
 */
import { eBH, eValue, interval95, type Interval95 } from '../evidence/stats';
import { compare } from './detectors';
import { rng } from '../journal/metrics';

export const EXPLORE_FDR = 0.1;
export const MIN_GROUP = 15;
export interface ERow { id: string; date: string; y: number; facets: Record<string, string | string[] | null> }
export interface Comparison {
  /** Stable key in the ledger: unit|facet|value. */
  key: string; facet: string; value: string;
  n: number; rest: number; mean: number; restMean: number;
  effect: number; interval: Interval95; e: number; sd: number;
  finding: boolean;
  ids: string[];
  /** The strongest evidence against it, in words. */
  against: string;
}
export interface Exploration { compared: Comparison[]; findings: Comparison[]; tooFew: { facet: string; value: string; n: number }[]; ledger: number; need: number }

const has = (f: string | string[] | null | undefined, v: string) => (Array.isArray(f) ? f.includes(v) : f === v);

/** Values of every facet, sorted, so results never depend on input order. */
function candidates(rows: ERow[], facets?: string[]): [string, string][] {
  const m = new Map<string, Set<string>>();
  for (const r of rows) for (const [k, v] of Object.entries(r.facets)) {
    if (v == null || (facets && !facets.includes(k))) continue;
    const s = m.get(k) ?? new Set<string>(); m.set(k, s);
    for (const x of Array.isArray(v) ? v : [v]) if (x) s.add(x);
  }
  return [...m.keys()].sort().flatMap((k) => [...m.get(k)!].sort().map((v) => [k, v] as [string, string]));
}

/** Hypothesis keys this data would compare (for the ledger). */
export const keysOf = (rows: ERow[], unit: string, facets?: string[]): string[] =>
  candidates(rows, facets).filter(([k, v]) => { const n = rows.reduce((a, r) => a + (has(r.facets[k], v) ? 1 : 0), 0); return n >= MIN_GROUP && rows.length - n >= MIN_GROUP; }).map(([k, v]) => `${unit}|${k}|${v}`);

export function explore(rowsIn: ERow[], unit: string, everCompared: Iterable<string> = [], facets?: string[]): Exploration {
  const rows = [...rowsIn].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  const compared: Comparison[] = [], tooFew: Exploration['tooFew'] = [];
  for (const [facet, value] of candidates(rows, facets)) {
    const tagged = rows.map((r) => ({ y: r.y, g: has(r.facets[facet], value), c: r.date, id: r.id, known: r.facets[facet] != null })).filter((r) => r.known);
    const n = tagged.filter((r) => r.g).length;
    const f = compare(tagged, MIN_GROUP);
    if (!f) { tooFew.push({ facet, value, n }); continue; }
    const g = tagged.filter((r) => r.g), rest = tagged.filter((r) => !r.g);
    const avg = (xs: { y: number }[]) => xs.reduce((a, b) => a + b.y, 0) / xs.length;
    // Evidence against: does the sign hold in both halves of time, and without the single best or worst trade?
    const cut = tagged[Math.floor(tagged.length / 2)].c;
    const half = (late: boolean) => { const a = g.filter((r) => (r.c >= cut) === late), b = rest.filter((r) => (r.c >= cut) === late); return a.length >= 5 && b.length >= 5 ? avg(a) - avg(b) : null; };
    const h1 = half(false), h2 = half(true), sign = Math.sign(f.est);
    const top = [...g].sort((a, b) => sign * (b.y - a.y))[0], without = avg(g.filter((r) => r !== top)) - avg(rest);
    const against = h1 !== null && h2 !== null && Math.sign(h1) !== Math.sign(h2) ? `It points the other way in the ${Math.sign(h1) !== sign ? 'first' : 'second'} half of the trades.`
      : Math.sign(without) !== sign ? 'One trade carries it: without that trade the sign flips.'
      : `One trade is ${Math.round(Math.min(1, Math.abs((f.est - without) / f.est)) * 100)}% of it; ${h1 === null || h2 === null ? 'too few trades to compare halves' : 'both halves point the same way'}.`;
    compared.push({ key: `${unit}|${facet}|${value}`, facet, value, n: g.length, rest: rest.length, mean: avg(g), restMean: avg(rest), effect: f.est, interval: interval95(f), e: eValue(f, 0.3 * f.sd, 0), sd: f.sd, finding: false, ids: g.map((r) => r.id), against });
  }
  const m = new Set([...everCompared, ...compared.map((c) => c.key)]).size;
  const { pass, need } = eBH(compared.map((c) => c.e), EXPLORE_FDR, Math.max(1, m));
  compared.forEach((c, i) => { c.finding = pass[i]; });
  return { compared, findings: compared.filter((c) => c.finding), tooFew, ledger: m, need };
}

/** Null canary: shuffle the results among the trades, so nothing is true, and count what the engine still claims. */
export function canary(rows: ERow[], unit: string, copies = 200, seed = 1, everCompared: Iterable<string> = []): { copies: number; withClaims: number; share: number; worst: number } {
  const r = rng(seed), led = [...everCompared];
  let withClaims = 0, worst = 0;
  for (let c = 0; c < copies; c++) {
    const ys = rows.map((x) => x.y);
    for (let i = ys.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [ys[i], ys[j]] = [ys[j], ys[i]]; }
    const k = explore(rows.map((x, i) => ({ ...x, y: ys[i] })), unit, led).findings.length;
    if (k) withClaims++;
    worst = Math.max(worst, k);
  }
  return { copies, withClaims, share: copies ? withClaims / copies : 0, worst };
}
