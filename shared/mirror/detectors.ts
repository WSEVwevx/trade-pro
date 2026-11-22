/**
 * Behaviour detectors. Each has a written rule, one directional question, and an always-valid e-value.
 * Behaviour is tested separately from its cost wherever it can be, because behaviour shows long before money does.
 * Bump DETECTOR_VERSION whenever a rule or constant changes: the sealed bench may be run once per version.
 */
import { eBH, eValue, fit, interval95, type Fit, type Interval95 } from '../evidence/stats';
import type { MInput, MTrade } from '../evidence/trade';

export const DETECTOR_VERSION = 'd1';
/** False-discovery rate across all detectors, at any number of looks. */
export const BEHAVIOUR_FDR = 0.1;
export const QUICK_MS = 5 * 60_000;
export const LATE_TRADE = 6;

export type DetectorKey = 'edge' | 'harm' | 'revenge' | 'sizecreep' | 'fatigue' | 'earlyexit' | 'decay' | 'missing';
export interface Finding {
  key: DetectorKey;
  n: number;
  /** Trades in the flagged group (where there is one). */
  group: number;
  effect: number; interval: Interval95 | null;
  unit: 'R' | 'share' | 'size' | 'R/100' | 'days';
  e: number;
  /** The trades behind it. */
  ids: string[];
  base: number | null;
  /** Why it could not be computed, when it could not. */
  why: string | null;
}
export interface DetectorDef { key: DetectorKey; title: string; rule: string; question: string; needs: string }
export const DETECTORS: DetectorDef[] = [
  { key: 'edge', title: 'Positive expectancy', question: 'Do my trades make money per unit of risk, beyond luck?', rule: 'Mean R of all trades with a known stop is above 0.', needs: 'A known stop on at least 20 trades over 5 days.' },
  { key: 'harm', title: 'Negative expectancy', question: 'Do my trades lose money per unit of risk, beyond luck?', rule: 'Mean R of all trades with a known stop is below 0.', needs: 'A known stop on at least 20 trades over 5 days.' },
  { key: 'revenge', title: 'Quick re-entry after a loss', question: 'Do I get back in faster after losing than after winning?', rule: 'Share of next trades (same day) entered within 5 minutes of the exit: after a loss minus after a win is above 0.', needs: '15 trades after a loss and 15 after a win.' },
  { key: 'sizecreep', title: 'Size creeping up in the day', question: 'Do I trade bigger as the day goes on?', rule: 'Within a day, the slope of log contracts against trade number is above 0, averaged over days with 3 or more trades in one instrument.', needs: '8 such days.' },
  { key: 'fatigue', title: 'Worse late in the day', question: `Am I worse from trade ${LATE_TRADE} of the day onward?`, rule: `Mean R of trade ${LATE_TRADE}+ of the day minus trades 1-${LATE_TRADE - 1} is below 0. Quick re-entries after a loss are left out, so they are not counted twice.`, needs: '15 late and 15 early trades with a known stop.' },
  { key: 'earlyexit', title: 'Leaving planned profit', question: 'Would my own stop and target have done better than my exits?', rule: 'COUNTERFACTUAL: R of the planned bracket, held, minus R taken, is above 0 on trades I closed by hand.', needs: '20 hand-closed trades with stop, target and stored bars.' },
  { key: 'decay', title: 'A setup losing its edge', question: 'Is a setup getting worse over time?', rule: 'For the most-traded setup, the slope of R against trade number is below 0.', needs: '40 trades of one setup with a known stop.' },
  { key: 'missing', title: 'Trades missing from the journal', question: 'Does the journal match the statement?', rule: 'A statement day differs from the journal by more than $1.50 per contract traded.', needs: 'At least one statement day.' },
];

const none = (key: DetectorKey, unit: Finding['unit'], why: string, n = 0): Finding => ({ key, n, group: 0, effect: 0, interval: null, unit, e: 0, ids: [], base: null, why });
const done = (key: DetectorKey, unit: Finding['unit'], f: Fit | null, scale: number, dir: 1 | -1, ids: string[], group: number, base: number | null, why = 'Too few days.'): Finding =>
  f ? { key, n: f.n, group, effect: f.est, interval: interval95(f), unit, e: eValue(f, scale, dir), ids, base, why: null } : none(key, unit, why);

/** Trades in entry order, with what happened before each on the same day and account. */
export interface Step { t: MTrade; k: number; prev: MTrade | null; gap: number | null }
export function steps(trades: MTrade[]): Step[] {
  const s = [...trades].sort((a, b) => a.entry - b.entry || (a.id < b.id ? -1 : 1));
  const last = new Map<string, { k: number; t: MTrade }>();
  return s.map((t) => {
    const key = t.account + t.date, p = last.get(key), prev = p && p.t.exit <= t.entry ? p.t : null;
    const k = (p?.k ?? 0) + 1;
    last.set(key, { k, t });
    return { t, k, prev, gap: prev ? t.entry - prev.exit : null };
  });
}
export const isQuickAfterLoss = (s: Step) => s.prev !== null && s.prev.net < 0 && s.gap! <= QUICK_MS;

/** Fit a group against the rest. */
export function compare(rows: { y: number; g: boolean; c: string }[], min: number): Fit | null {
  let a = 0; for (const r of rows) if (r.g) a++;
  if (a < min || rows.length - a < min) return null;
  return fit(rows.map((r) => r.y), rows.map((r) => (r.g ? 1 : 0)), rows.map((r) => r.c));
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function runDetector(key: DetectorKey, inp: MInput, st: Step[] = steps(inp.trades)): Finding {
  switch (key) {
    case 'edge': case 'harm': {
      const rs = st.filter((s) => s.t.r !== null);
      if (rs.length < 20) return none(key, 'R', `${rs.length} trades have a known stop; 20 are needed.`, rs.length);
      const f = fit(rs.map((s) => s.t.r!), null, rs.map((s) => s.t.date));
      if (f && f.clusters < 5) return none(key, 'R', 'Fewer than 5 trading days.', rs.length);
      return done(key, 'R', f, 0.25 * (f?.sd ?? 1), key === 'edge' ? 1 : -1, rs.map((s) => s.t.id), rs.length, 0);
    }
    case 'revenge': {
      const rows = st.filter((s) => s.prev && s.prev.net !== 0).map((s) => ({ y: s.gap! <= QUICK_MS ? 1 : 0, g: s.prev!.net < 0, c: s.t.date, id: s.t.id }));
      const f = compare(rows, 15);
      return done(key, 'share', f, 0.2, 1, rows.filter((r) => r.g && r.y).map((r) => r.id), rows.filter((r) => r.g && r.y).length, mean(rows.filter((r) => !r.g).map((r) => r.y)), 'Needs 15 trades after a loss and 15 after a win.');
    }
    case 'sizecreep': {
      const days = new Map<string, MTrade[]>();
      for (const s of st) { const k = s.t.account + s.t.date + s.t.sym; const l = days.get(k); if (l) l.push(s.t); else days.set(k, [s.t]); }
      const ys: number[] = [], cs: string[] = [], ids: string[] = [];
      for (const l of days.values()) {
        if (l.length < 3) continue;
        const y = l.map((t) => Math.log(t.qty)), my = mean(y), mx = (l.length - 1) / 2;
        let sxy = 0, sxx = 0;
        y.forEach((v, i) => { sxy += (i - mx) * (v - my); sxx += (i - mx) ** 2; });
        ys.push(sxy / sxx); cs.push(l[0].date);
        if (sxy > 0) ids.push(...l.filter((t, i) => i > 0 && t.qty > l[0].qty).map((t) => t.id));
      }
      if (ys.length < 8) return none(key, 'size', `${ys.length} days have 3 or more trades in one instrument; 8 are needed.`, ys.length);
      const f = fit(ys, null, cs);
      return done(key, 'size', f, 0.1, 1, ids, ids.length, 0, 'Size never changes within a day.');
    }
    case 'fatigue': {
      const rows = st.filter((s) => s.t.r !== null && !isQuickAfterLoss(s)).map((s) => ({ y: s.t.r!, g: s.k >= LATE_TRADE, c: s.t.date, id: s.t.id }));
      const f = compare(rows, 15);
      return done(key, 'R', f, 0.4 * (f?.sd ?? 1), -1, rows.filter((r) => r.g).map((r) => r.id), rows.filter((r) => r.g).length, mean(rows.filter((r) => !r.g).map((r) => r.y)), `Needs 15 trades from number ${LATE_TRADE} of the day and 15 before it.`);
    }
    case 'earlyexit': {
      const rows = st.filter((s) => s.t.heldR !== null && s.t.r !== null && Math.abs(s.t.heldR - s.t.r) > 1e-9);
      if (rows.length < 20) return none(key, 'R', `${rows.length} hand-closed trades have stop, target and bars; 20 are needed.`, rows.length);
      const f = fit(rows.map((s) => s.t.heldR! - s.t.r!), null, rows.map((s) => s.t.date));
      return done(key, 'R', f, 0.25 * (f?.sd ?? 1), 1, rows.filter((s) => s.t.heldR! > s.t.r!).map((s) => s.t.id), rows.length, 0);
    }
    case 'decay': {
      const by = new Map<string, Step[]>();
      for (const s of st) if (s.t.r !== null && s.t.setup) { const l = by.get(s.t.setup); if (l) l.push(s); else by.set(s.t.setup, [s]); }
      const top = [...by.values()].sort((a, b) => b.length - a.length || (a[0].t.setup < b[0].t.setup ? -1 : 1))[0] ?? [];
      if (top.length < 40) return none(key, 'R/100', `The most-traded setup has ${top.length} trades with a known stop; 40 are needed.`, top.length);
      const f = fit(top.map((s) => s.t.r!), top.map((_, i) => i / 100), top.map((s) => s.t.date));
      return done(key, 'R/100', f, 0.2 * (f?.sd ?? 1), -1, top.slice(-Math.ceil(top.length / 2)).map((s) => s.t.id), top.length, mean(top.slice(0, Math.ceil(top.length / 2)).map((s) => s.t.r!)));
    }
    case 'missing': {
      if (!inp.statements.length) return none(key, 'days', 'No statement to compare with.');
      const net = new Map<string, number>();
      for (const t of inp.trades) net.set(t.date, (net.get(t.date) ?? 0) + t.net);
      const bad = inp.statements.filter((d) => Math.abs((net.get(d.date) ?? 0) - d.net) > 1.5 * Math.max(1, d.contracts));
      return { key, n: inp.statements.length, group: bad.length, effect: bad.length, interval: null, unit: 'days', e: bad.length ? Infinity : 0, ids: [], base: 0, why: null };
    }
  }
}

/** Run every enabled detector and decide which survive the correction. */
export function runAll(inp: MInput, keys: DetectorKey[] = DETECTORS.map((d) => d.key)): { findings: Finding[]; fired: Set<DetectorKey>; need: number } {
  const st = steps(inp.trades);
  const findings = keys.map((k) => runDetector(k, inp, st));
  const { pass, need } = eBH(findings.map((f) => f.e), BEHAVIOUR_FDR, DETECTORS.length);
  return { findings, fired: new Set(findings.filter((_, i) => pass[i]).map((f) => f.key)), need };
}
