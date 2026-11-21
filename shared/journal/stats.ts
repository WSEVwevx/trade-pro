/**
 * Hypothesis-testing primitives for the insight engine: Welch's t-test (with an exact Student-t
 * p-value via the regularized incomplete beta function) and Benjamini–Hochberg FDR control.
 */

/** log Γ(x), Lanczos approximation (|error| < 1e-14 for x > 0). */
export function lnGamma(x: number): number {
  const g = 7, c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the incomplete beta (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const MAXIT = 300, EPS = 3e-16, FPMIN = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
export function betaInc(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Two-sided p-value of Student's t with `df` degrees of freedom. */
export const tPValue = (t: number, df: number) => (Number.isFinite(t) && df > 0 ? betaInc(df / (df + t * t), df / 2, 0.5) : NaN);

export interface Moments { n: number; mean: number; var: number }
export function moments(xs: number[]): Moments {
  const n = xs.length;
  if (!n) return { n: 0, mean: NaN, var: NaN };
  let s = 0; for (const x of xs) s += x;
  const mean = s / n;
  let v = 0; for (const x of xs) v += (x - mean) ** 2;
  return { n, mean, var: n > 1 ? v / (n - 1) : NaN };
}

/** Welch's unequal-variance t-test of mean(a) vs mean(b). */
export function welch(a: Moments, b: Moments): { t: number; df: number; p: number; diff: number } {
  const diff = a.mean - b.mean;
  const sa = a.var / a.n, sb = b.var / b.n, se2 = sa + sb;
  if (!(a.n > 1 && b.n > 1) || !(se2 > 0)) return { t: NaN, df: NaN, p: NaN, diff };
  const t = diff / Math.sqrt(se2);
  const df = (se2 * se2) / ((sa * sa) / (a.n - 1) + (sb * sb) / (b.n - 1));
  return { t, df, p: tPValue(t, df), diff };
}

/**
 * Benjamini–Hochberg adjusted p-values (q-values). A hypothesis is a discovery at FDR level α when q ≤ α.
 * NaN p-values are treated as untested and get q = NaN.
 */
export function bhAdjust(ps: number[]): number[] {
  const idx = ps.map((p, i) => [p, i] as const).filter(([p]) => Number.isFinite(p)).sort((a, b) => a[0] - b[0]);
  const m = idx.length, q = ps.map(() => NaN);
  let min = 1;
  for (let k = m - 1; k >= 0; k--) { min = Math.min(min, (idx[k][0] * m) / (k + 1)); q[idx[k][1]] = min; }
  return q;
}
