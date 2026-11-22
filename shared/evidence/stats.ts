/**
 * Statistics behind every claim: estimates with day-clustered errors, intervals, always-valid e-values and
 * e-BH across everything ever compared. Pure. Method notes: docs/METRICS.md.
 *
 * Why e-values: the journal is looked at every day. A p-value checked daily crosses 5% by luck far more often
 * than 5% of the time; an e-value does not (Ville's inequality: P(ever >= 1/a) <= a, here asymptotically).
 */
import { betaInc, tPValue } from '../journal/stats';

const SQRT2 = Math.SQRT2;
/** Standard normal CDF (Numerical Recipes erfc, relative error < 1.2e-7). */
export function phi(z: number): number {
  const x = Math.abs(z) / SQRT2, t = 1 / (1 + 0.5 * x);
  const r = t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return z >= 0 ? 1 - r / 2 : r / 2;
}
/** Inverse normal CDF (Acklam, relative error < 1.15e-9). */
export function probit(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - 0.02425) return -probit(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
const tCache = new Map<string, number>();
/** Student-t quantile by bisection on the exact CDF. */
export function tInv(p: number, df: number): number {
  if (!(df > 0)) return NaN;
  if (p < 0.5) return -tInv(1 - p, df);
  const key = p + '|' + df, hit = tCache.get(key);
  if (hit !== undefined) return hit;
  let lo = 0, hi = 1000;
  for (let i = 0; i < 70; i++) { const m = (lo + hi) / 2; if (1 - 0.5 * betaInc(df / (df + m * m), df / 2, 0.5) < p) lo = m; else hi = m; }
  if (tCache.size > 5000) tCache.clear();
  tCache.set(key, (lo + hi) / 2);
  return (lo + hi) / 2;
}
/** The z with the same tail probability as t on df degrees of freedom: small samples are not over-trusted. */
export function tToZ(t: number, df: number): number {
  if (!Number.isFinite(t) || !(df > 0)) return 0;
  if (df > 300) return t;
  const p = tPValue(t, df) / 2;
  return Math.sign(t) * (p > 0 ? -probit(p) : 9);
}

export interface Fit {
  /** The estimate: the mean (no x), or the slope on x. */
  est: number;
  /** Conservative error for deciding: the larger of clustered and plain robust. */
  se: number;
  /** Clustered error, for the drawn interval. */
  seI: number;
  df: number;
  n: number; clusters: number;
  /** Spread of the outcome around the fit, for scaling effects. */
  sd: number;
}
/**
 * Mean of y, or slope of y on x (with intercept), with standard errors clustered by day (CR1).
 * Trades of one day share a market and a mood; treating them as independent overstates the evidence.
 */
export function fit(y: ArrayLike<number>, x: ArrayLike<number> | null, cluster: ArrayLike<number | string>): Fit | null {
  const n = y.length;
  if (n < 3) return null;
  let my = 0, mx = 0;
  for (let i = 0; i < n; i++) { my += y[i]; if (x) mx += x[i]; }
  my /= n; mx /= n;
  let sxx = 0, sxy = 0;
  if (x) for (let i = 0; i < n; i++) { sxx += (x[i] - mx) ** 2; sxy += (x[i] - mx) * (y[i] - my); }
  if (x && !(sxx > 0)) return null;
  const est = x ? sxy / sxx : my;
  const a = x ? my - est * mx : my;
  const g = new Map<number | string, number>();
  let rss = 0, hc = 0;
  for (let i = 0; i < n; i++) {
    const e = y[i] - (x ? a + est * x[i] : my);
    rss += e * e;
    const w = x ? (x[i] - mx) * e : e;
    hc += w * w;
    g.set(cluster[i], (g.get(cluster[i]) ?? 0) + w);
  }
  let meat = 0; for (const s of g.values()) meat += s * s;
  const G = g.size, k = x ? 2 : 1;
  if (G < 3 || n <= k) return null;
  const sd = Math.sqrt(rss / (n - k));
  if (!(sd > 1e-12)) return null;
  // For decisions clustering may not shrink the error: the larger of the clustered and the plain robust error is used.
  const bread = x ? sxx : n, cr = meat * (G / (G - 1)), hr = hc * (n / (n - k));
  const se = Math.sqrt(Math.max(cr, hr)) / bread;
  return se > 0 ? { est, se, seI: Math.sqrt(cr) / bread, df: G - 1, n, clusters: G, sd } : null;
}

export interface Interval95 { lo: number; hi: number }
/** Fixed-sample 95% interval: right 95% of the time at one look. Shown next to estimates; never used to decide. */
export const interval95 = (f: Pick<Fit, 'est' | 'seI' | 'df'>): Interval95 => { const t = tInv(0.975, f.df) * f.seI; return { lo: f.est - t, hi: f.est + t }; };

/**
 * Always-valid e-value for "the effect is zero or the other way" (dir = +1 tests for a positive effect, -1 for a
 * negative one, 0 both). Normal mixture over effects of size `scale` (same unit as the estimate), half-normal
 * when one-sided. Under no effect its expectation is at most about 1 at every look.
 */
export function eValue(f: Pick<Fit, 'est' | 'se' | 'df'>, scale: number, dir: 1 | -1 | 0): number {
  const z = tToZ(f.est / f.se, f.df);
  const k = (scale * scale) / (f.se * f.se); // prior variance in units of the estimate's variance
  const bf = Math.exp(Math.min(700, (z * z * k) / (2 * (1 + k)))) / Math.sqrt(1 + k);
  if (dir === 0) return bf;
  return 2 * bf * phi((dir * z * Math.sqrt(k)) / Math.sqrt(1 + k));
}

/** Time-uniform 95% confidence sequence (normal mixture): holds at every look at once. Wider than interval95. */
export function confSeq(f: Pick<Fit, 'est' | 'se' | 'df'>, scale: number, alpha = 0.05): Interval95 {
  const k = (scale * scale) / (f.se * f.se);
  const z = Math.sqrt((2 * (1 + k) / k) * (Math.log(1 / alpha) + 0.5 * Math.log(1 + k)));
  const c = f.df > 300 ? z : z * Math.max(1, tInv(0.975, f.df) / 1.959964);
  return { lo: f.est - c * f.se, hi: f.est + c * f.se };
}

/**
 * e-BH: which hypotheses survive at false-discovery rate alpha among m ever compared, for any dependence between
 * them. Returns, per hypothesis, whether it survives; `need` is the e-value the next one must reach.
 */
export function eBH(es: number[], alpha: number, m = es.length): { pass: boolean[]; need: number } {
  const order = es.map((e, i) => [e === Infinity || Number.isFinite(e) ? e : 0, i] as const).sort((a, b) => b[0] - a[0]);
  let k = 0;
  for (let i = 0; i < order.length; i++) if (order[i][0] >= m / (alpha * (i + 1))) k = i + 1;
  const pass = es.map(() => false);
  for (let i = 0; i < k; i++) pass[order[i][1]] = true;
  return { pass, need: m / (alpha * (k + (k < order.length ? 1 : 0) || 1)) };
}

/** Trades still needed before an effect of this size would be visible (80% power, one-sided 5%), or null if already. */
export function tradesNeeded(effect: number, sd: number, have: number): number | null {
  if (!(Math.abs(effect) > 0) || !(sd > 0)) return Infinity;
  const need = Math.ceil((((1.645 + 0.842) * sd) / Math.abs(effect)) ** 2);
  return need > have ? need - have : null;
}
