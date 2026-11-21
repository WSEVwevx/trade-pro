/** Insights (statistically controlled findings) and the what-if simulator. */
import { useMemo, useState } from 'react';
import { findInsights, rowsFromTrades, NOT_TESTED, PAIR_WITH, type InsightResult } from '../../../shared/journal/insights';
import { simulate, type WhatIfRules } from '../../../shared/journal/whatif';
import { FACET_BY_KEY, facetValues } from '../../../shared/journal/facets';
import { activate, money } from '../../ui/bits';
import { useJ, type JData } from './state';
import { pctf, rf } from './fmt';

const MIN_ROWS = 30;

export function InsightsTab({ data }: { data: JData }) {
  const withR = data.trades.filter((t) => t.risk.r != null).length;
  const [unitPref, setUnit] = useState<'auto' | 'R' | '$'>('auto');
  const unit: 'R' | '$' = unitPref === 'auto' ? (withR >= Math.max(MIN_ROWS, data.trades.length * 0.6) ? 'R' : '$') : unitPref;
  const [showAll, setShowAll] = useState(false);
  const [rules, setRules] = useState<WhatIfRules>({});
  const report = useMemo(() => {
    const f = data.idx.map((i) => data.facets[i]), tg = data.idx.map((i) => data.tags[i]);
    const rows = rowsFromTrades(data.trades, f, tg, unit);
    return rows.length >= MIN_ROWS ? findInsights(rows, { unit, exclude: NOT_TESTED, pairBase: 'setup', pairWith: PAIR_WITH }) : null;
  }, [data, unit]);
  const n = unit === 'R' ? withR : data.trades.length;
  return (
    <div className="cards">
      <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span className="label">Measure</span>
        <div className="seg">{(['auto', 'R', '$'] as const).map((u) => <button key={u} className={unitPref === u ? 'on' : ''} onClick={() => setUnit(u)}>{u === 'auto' ? `Auto (${unit})` : u === 'R' ? 'R multiple' : 'Net $'}</button>)}</div>
        <span className="faint">{unit === 'R' ? `${withR} of ${data.trades.length} trades have R (a stop at entry or an assumed R).` : 'Net P&L per trade — includes trades without a stop, but mixes position sizes.'}</span>
      </div>
      {!report ? (
        <div className="card"><div className="card-b jempty">
          <h2>Not enough trades yet</h2>
          <p className="muted">Insights need at least {MIN_ROWS} trades {unit === 'R' ? 'with R' : ''} in the current filter (you have {n}), and each situation is only tested once it has 15 trades on both sides of the comparison. Until then any pattern is indistinguishable from luck.</p>
          {unit === 'R' && withR < data.trades.length && <p className="muted">Tip: use a bracket or stop within 10 s of entry so trades get an R multiple, or switch the measure to Net $.</p>}
        </div></div>
      ) : <>
        <div className="banner info">
          Tested <b>{report.tested}</b> situations across <b>{report.baseline.n}</b> trades (baseline {fmtU(report.baseline.mean, unit)} per trade). <b>{report.discoveries.length}</b> passed the false-discovery check (Benjamini–Hochberg, {Math.round(report.fdr * 100)}%: on average at most 1 in 10 listed insights is luck). {report.untested.length} situations had fewer than {report.minN} trades and weren’t tested.
        </div>
        <div className="card"><div className="card-h"><h2>Insights</h2><span className="src">ranked by {unit} per month at stake</span></div>
          {!report.discoveries.length ? <div className="empty">No situation differs from your baseline by more than chance would explain. That is a real result: keep journaling — power grows with every trade.</div> :
            <div className="jins">{report.discoveries.map((d) => <InsightCard key={d.id} d={d} unit={unit} onAvoid={() => setRules(addSkip(rules, d))} />)}</div>}
        </div>
        <div className="card"><div className="card-h"><h2>Explore</h2><span className="src">tested but not significant after correction — hypotheses, not findings</span><span className="sp" /><button className="btn sm" onClick={() => setShowAll(!showAll)}>{showAll ? 'Top 15' : `All ${report.explore.length}`}</button></div>
          <div style={{ maxHeight: 420, overflow: 'auto' }}>
            <table className="grid"><thead><tr><th className="l">Situation</th><th>n</th><th>Mean</th><th>Others</th><th>Difference</th><th>p</th><th>q (FDR)</th><th className="l">Stability</th></tr></thead><tbody>
              {report.explore.slice(0, showAll ? undefined : 15).map((d) => <ExploreRow key={d.id} d={d} unit={unit} />)}
            </tbody></table>
          </div>
        </div>
      </>}
      <WhatIf data={data} rules={rules} setRules={setRules} />
    </div>
  );
}

const fmtU = (x: number | null | undefined, unit: 'R' | '$') => (x == null || !Number.isFinite(x) ? '—' : unit === 'R' ? rf(x) : money(x, true));
const situation = (d: InsightResult) => `${d.within ? `${d.within.value} · ` : ''}${FACET_BY_KEY[d.facet]?.label ?? d.facet}: ${d.value}`;
const STAB: Record<string, [string, string]> = { stable: ['ok', 'Stable: same direction in your older 70% and recent 30% of trades'], unstable: ['bad', 'Unstable: the direction changed between older and recent trades'], insufficient: ['', 'Not enough trades in one of the periods to check stability'] };

function addSkip(r: WhatIfRules, d: InsightResult): WhatIfRules {
  if (d.within) return r; // pairs aren't expressible as a single skip
  const cur = r.skip?.[d.facet] ?? [];
  return { ...r, skip: { ...r.skip, [d.facet]: cur.includes(d.value) ? cur : [...cur, d.value] } };
}

function InsightCard({ d, unit, onAvoid }: { d: InsightResult; unit: 'R' | '$'; onAvoid: () => void }) {
  const set = useJ((s) => s.set), setFacet = useJ((s) => s.setFacet);
  const [cls, tip] = STAB[d.stability.status];
  return (
    <div className={`jin ${d.effect >= 0 ? 'pos' : 'neg'}`}>
      <div className="jin-s">{d.sentence}</div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        <span className="chip">n={d.n}</span>
        <span className="chip">diff {fmtU(d.effect, unit)}</span>
        {d.ci && d.ci.lo != null && <span className="chip" title="95% bootstrap interval of this group's mean">mean 95%: {fmtU(d.ci.lo, unit)} … {fmtU(d.ci.hi, unit)}</span>}
        <span className="chip" title="False-discovery-adjusted p-value">q={d.q < 0.001 ? '<0.001' : d.q.toFixed(3)}</span>
        <span className={`chip ${cls}`} title={tip}>{d.stability.status}</span>
        {d.recency.decaying && <span className="chip sim" title={`Last 60 trading days: ${fmtU(d.recency.effect, unit)} difference (n=${d.recency.n})`}>fading recently</span>}
        <span className="sp" />
        <button className="btn sm" onClick={() => { if (d.within) setFacet(d.within.facet, [d.within.value]); setFacet(d.facet, [d.value]); set({ tab: 'trades' }); }}>Show {d.n} trades</button>
        {d.effect < 0 && !d.within && <button className="btn sm" onClick={onAvoid}>Simulate skipping</button>}
      </div>
    </div>
  );
}

function ExploreRow({ d, unit }: { d: InsightResult; unit: 'R' | '$' }) {
  const set = useJ((s) => s.set), setFacet = useJ((s) => s.setFacet);
  return (
    <tr className={d.n < 30 ? 'early' : ''} style={{ cursor: 'pointer' }} title="Show these trades" {...activate(() => { if (d.within) setFacet(d.within.facet, [d.within.value]); setFacet(d.facet, [d.value]); set({ tab: 'trades' }); })}>
      <td className="t l">{situation(d)}</td><td>{d.n}</td><td>{fmtU(d.mean, unit)}</td><td className="faint">{fmtU(d.baseline.mean, unit)}</td>
      <td className={d.effect > 0 ? 'up' : d.effect < 0 ? 'down' : ''}>{fmtU(d.effect, unit)}</td><td>{d.p.toFixed(3)}</td><td>{d.q.toFixed(3)}</td><td className="t l faint">{d.stability.status}</td>
    </tr>
  );
}

// ── What-if ────────────────────────────────────────────────────────────────
function WhatIf({ data, rules, setRules }: { data: JData; rules: WhatIfRules; setRules: (r: WhatIfRules) => void }) {
  const fs = useMemo(() => data.idx.map((i) => data.facets[i]), [data]);
  const r = useMemo(() => (data.trades.length ? simulate(data.trades, fs, rules) : null), [data.trades, fs, rules]);
  const setups = useMemo(() => [...new Set(data.trades.map((t) => t.annotation.setup).filter(Boolean))].sort(), [data.trades]);
  const sessions = useMemo(() => facetValues('session', fs), [fs]);
  const active = !!(rules.onlySetups?.length || Object.values(rules.skip ?? {}).some((v) => v.length) || rules.skipNearNews || rules.maxTradesPerDay || rules.stopAfterLosses || rules.maxDailyLoss);
  const num = (v: string) => (v.trim() === '' ? null : Math.max(0, Number(v)));
  const toggle = (list: string[] | undefined, v: string) => (list ?? []).includes(v) ? (list ?? []).filter((x) => x !== v) : [...(list ?? []), v];
  return (
    <div className="card">
      <div className="card-h"><h2>What-if simulator</h2><span className="chip sim">HYPOTHETICAL</span><span className="src">replays your real trades under rules · only removes trades, never adds</span><span className="sp" />{active && <button className="btn sm ghost" onClick={() => setRules({})}>Reset rules</button>}</div>
      <div className="card-b jwhatif">
        <div className="col" style={{ gap: 10 }}>
          <div><span className="label">Only these setups</span><div className="row" style={{ flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
            {!setups.length && <span className="faint">Tag trades with setups to use this.</span>}
            {setups.map((s) => <button key={s} className={`btn sm${rules.onlySetups?.includes(s) ? ' on' : ''}`} onClick={() => setRules({ ...rules, onlySetups: toggle(rules.onlySetups, s) })}>{s}</button>)}</div></div>
          <div><span className="label">Skip sessions</span><div className="row" style={{ flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
            {sessions.map((s) => <button key={s} className={`btn sm${rules.skip?.session?.includes(s) ? ' on' : ''}`} onClick={() => setRules({ ...rules, skip: { ...rules.skip, session: toggle(rules.skip?.session, s) } })}>{s}</button>)}</div></div>
          {Object.entries(rules.skip ?? {}).filter(([k, v]) => k !== 'session' && v.length).map(([k, v]) => <div key={k} className="row" style={{ gap: 6 }}><span className="label">Skip {FACET_BY_KEY[k]?.label ?? k}</span>{v.map((x) => <span key={x} className="chip jchip">{x}<button className="x" onClick={() => setRules({ ...rules, skip: { ...rules.skip, [k]: v.filter((y) => y !== x) } })}>×</button></span>)}</div>)}
          <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={!!rules.skipNearNews} onChange={(e) => setRules({ ...rules, skipNearNews: e.target.checked })} />Skip trades within 15 min of high-impact news</label>
          <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
            <label className="col" style={{ gap: 3 }}><span className="label">Max trades / day</span><input className="input" style={{ width: 90 }} type="number" min={1} value={rules.maxTradesPerDay ?? ''} onChange={(e) => setRules({ ...rules, maxTradesPerDay: num(e.target.value) })} /></label>
            <label className="col" style={{ gap: 3 }}><span className="label">Stop after N losses</span><input className="input" style={{ width: 90 }} type="number" min={1} value={rules.stopAfterLosses ?? ''} onChange={(e) => setRules({ ...rules, stopAfterLosses: num(e.target.value) })} /></label>
            <label className="col" style={{ gap: 3 }}><span className="label">Max daily loss $</span><input className="input" style={{ width: 100 }} type="number" min={0} step={50} value={rules.maxDailyLoss ?? ''} onChange={(e) => setRules({ ...rules, maxDailyLoss: num(e.target.value) })} /></label>
          </div>
        </div>
        {!r ? <div className="empty">No trades in the current filter.</div> : <div className="col" style={{ gap: 10 }}>
          <table className="grid"><thead><tr><th className="l" /><th>Trades</th><th>Net</th><th>$ / month</th><th>Expectancy</th><th>Exp. R</th><th>Win rate</th><th>Max DD</th></tr></thead><tbody>
            {([['Actual', r.actual], ['With rules', r.hypothetical]] as const).map(([k, s]) => <tr key={k}><td className="t l">{k}</td><td>{s.n}</td><td className={s.net > 0 ? 'up' : s.net < 0 ? 'down' : ''}>{money(s.net, true)}</td><td>{money(s.perMonth, true)}</td><td>{money(s.expectancy, true)}</td><td>{rf(s.expectancyR)}</td><td>{pctf(s.winRate)}</td><td>{money(-s.maxDrawdown)}</td></tr>)}
          </tbody></table>
          <DualEquity a={r.equity.actual} b={r.equity.hypothetical} />
          <div className="faint">Removed {r.removed.byFilter} by filters and {r.removed.byDayRule} by day rules.</div>
          {!active ? <div className="faint">Set a rule on the left to see how your record would have changed, and whether the change also holds on your most recent trades.</div> : <div className={`banner ${r.holdout.verdict === 'fails' ? 'bad' : 'info'}`}>
            <b>Holdout check:</b> older 70% of trades {money(r.holdout.older.actualExp, true)} → {money(r.holdout.older.hypoExp, true)} per trade; recent 30% {money(r.holdout.recent.actualExp, true)} → {money(r.holdout.recent.hypoExp, true)}.{' '}
            {r.holdout.verdict === 'holds' ? 'The improvement also holds on recent trades.' : r.holdout.verdict === 'fails' ? 'It helped in the past but not recently — don’t trust it.' : 'Too few trades in one period to judge.'}
          </div>}
          {r.warnings.map((w) => <div key={w} className="faint">• {w}</div>)}
        </div>}
      </div>
    </div>
  );
}

function DualEquity({ a, b }: { a: number[]; b: number[] }) {
  if (a.length < 2) return null;
  const W = 1000, H = 150, n = a.length - 1;
  const max = Math.max(0, ...a, ...b), min = Math.min(0, ...a, ...b), span = max - min || 1;
  const path = (xs: number[]) => xs.map((v, i) => `${i ? 'L' : 'M'}${((i / n) * W).toFixed(1)},${(6 + ((max - v) / span) * (H - 12)).toFixed(1)}`).join('');
  return (
    <div className="col" style={{ gap: 4 }}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height={H} role="img" aria-label="Actual versus hypothetical equity">
        <line x1={0} x2={W} y1={6 + (max / span) * (H - 12)} y2={6 + (max / span) * (H - 12)} className="jaxis" vectorEffect="non-scaling-stroke" />
        <path d={path(a)} fill="none" className="jline-a" vectorEffect="non-scaling-stroke" />
        <path d={path(b)} fill="none" className="jline" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="row jlegend"><span><i style={{ borderColor: 'var(--muted)' }} />Actual</span><span><i style={{ borderColor: 'var(--accent)' }} />With rules (hypothetical)</span><span className="sp" /><span className="faint">x-axis: your actual trades in order</span></div>
    </div>
  );
}
