/**
 * What does "nothing found" mean? For each detector: how often the Truth Bench (SYNTHETIC traders who do have the
 * flaw) would have found it by this many trades. Silence at low power is not a clean bill of health.
 */
import bench from './bench.json';
import type { DetectorKey } from './detectors';

const POINTS = [50, 200, 1000];
export function powerAt(key: DetectorKey, n: number): number | null {
  const d = bench.detectors.find((x) => x.key === key);
  if (!d) return null;
  const p = d.power.map((x) => x.value);
  if (n <= 0) return 0;
  if (n <= POINTS[0]) return (p[0] * n) / POINTS[0];
  for (let i = 1; i < POINTS.length; i++) if (n <= POINTS[i]) return p[i - 1] + ((p[i] - p[i - 1]) * Math.log(n / POINTS[i - 1])) / Math.log(POINTS[i] / POINTS[i - 1]);
  return p[2];
}
export function silenceMeans(key: DetectorKey, n: number): string {
  const p = powerAt(key, n);
  if (p === null) return 'Not measured on the bench.';
  const pct = Math.round(p * 100);
  return p < 0.2 ? `Too early to tell: with ${n} trades this check finds a typical case about ${pct}% of the time.`
    : p < 0.8 ? `Weak reassurance: with ${n} trades this check finds a typical case about ${pct}% of the time.`
    : `Real reassurance: with ${n} trades this check finds a typical case about ${pct}% of the time.`;
}
