/** Journal workspace: dashboard, trades, insights + what-if, daily workflow, setups, AI coach. All numbers come from the gateway's fill-level journal. */
import '../styles/journal.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { summarize, wilson, bootstrapMean, EARLY_SIGNAL_N } from '../../shared/journal/metrics';
import { FACETS, FACET_BY_KEY, facetValues } from '../../shared/journal/facets';
import type { JournalTradeV2 } from '../../shared/journal/schema';
import { Seg, activate, money } from '../ui/bits';
import { useJ, useJournalData, NO_FILTERS, type JTab, type JData } from './journal/state';
import { EquityChart, PnlCalendar } from './journal/charts';
import { Stat, pctf, rf, ci } from './journal/fmt';
import { TradesTab, TradeDrawer } from './journal/Trades';
import { DailyTab, SetupsTab, ManualTradeModal, exportCsv } from './journal/Daily';
import { DisciplineCard } from './journal/Discipline';
import { InsightsTab } from './journal/Insights';
import { CoachTab } from './journal/Coach';
import { BackupModal, ImportModal, ReportModal } from './journal/DataIO';
import { OfflineBar } from './journal/Offline';
import { useFeed } from '../data/feed';

export function JournalView() {
  const data = useJournalData();
  const tab = useJ((s) => s.tab), selected = useJ((s) => s.selected), set = useJ((s) => s.set);
  const [manual, setManual] = useState(false);
  const [io, setIo] = useState<'import' | 'backup' | 'report' | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const sim = data.trades.filter((t) => t.simulated).length;
  const offline = !useFeed().online;
  const sel = selected ? data.all.find((t) => t.id === selected) ?? null : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable]')) { if (e.key === 'Escape') el.blur(); return; }
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); }
      else if (e.key === 'Escape' && useJ.getState().selected) set({ selected: null });
      else if (e.key === 'j' || e.key === 'k') {
        const list = data.trades; if (!list.length) return;
        const i = list.findIndex((t) => t.id === useJ.getState().selected);
        const next = i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + (e.key === 'j' ? 1 : -1)));
        set({ selected: list[next].id, tab: useJ.getState().tab === 'dashboard' ? 'trades' : useJ.getState().tab });
      } else if (e.key >= '1' && e.key <= '6' && !e.ctrlKey && !e.metaKey && !e.altKey && !useJ.getState().selected) {
        set({ tab: (['dashboard', 'trades', 'insights', 'daily', 'setups', 'coach'] as JTab[])[Number(e.key) - 1] });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [data.trades, set]);

  return (
    <div className="page jpage">
      <div className="row jhead">
        <h1>Journal</h1>
        <Seg value={tab} onChange={(v) => set({ tab: v })} label="Journal section" options={[['dashboard', 'Dashboard'], ['trades', 'Trades'], ['insights', 'Insights'], ['daily', 'Daily'], ['setups', 'Setups'], ['coach', 'Coach']] as const} />
        <span className="sp" />
        <span className="faint jkeys">j/k trades · / search · 1–6 tabs · Esc close</span>
        <button className="btn" disabled={offline} onClick={() => setIo('import')}>Import</button>
        <button className="btn" disabled={!data.trades.length} onClick={() => exportCsv(data.trades)}>Export CSV</button>
        <button className="btn" disabled={!data.trades.length || offline} onClick={() => setIo('report')}>PDF report</button>
        <button className="btn" disabled={offline} onClick={() => setIo('backup')}>Backup</button>
        <button className="btn on" disabled={offline} onClick={() => setManual(true)}>Add trade</button>
      </div>
      {(tab === 'dashboard' || tab === 'trades' || tab === 'insights') && <FilterBar data={data} searchRef={searchRef} />}
      <OfflineBar />
      {data.error && <div className="banner bad" style={{ marginBottom: 10 }}>Journal unavailable: {data.error}</div>}
      {sim > 0 && <div className="banner warn" style={{ marginBottom: 10 }}>{sim === data.trades.length ? 'All' : `${sim} of ${data.trades.length}`} trades shown are paper fills{data.trades.some((t) => t.simulated && t.context?.provenance.simulated) ? ' (some priced on simulated data)' : ''}. Results are hypothetical, not real trading performance. Tick “Exclude paper” to hide them.</div>}
      {!data.loaded ? <div className="empty">Loading journal…</div>
        : tab === 'dashboard' ? <Dashboard data={data} />
        : tab === 'trades' ? <TradesTab data={data} />
        : tab === 'insights' ? <InsightsTab data={data} />
        : tab === 'daily' ? <DailyTab data={data} />
        : tab === 'coach' ? <CoachTab data={data} />
        : <SetupsTab data={data} />}
      {io === 'import' && <ImportModal onClose={() => setIo(null)} />}
      {io === 'backup' && <BackupModal onClose={() => setIo(null)} />}
      {io === 'report' && <ReportModal trades={data.trades} filtered={data.trades.length !== data.all.length} onClose={() => setIo(null)} />}
      {sel && <TradeDrawer trade={sel} data={data} onClose={() => set({ selected: null })} />}
      {manual && <ManualTradeModal onClose={() => setManual(false)} />}
    </div>
  );
}

// ── Filters ────────────────────────────────────────────────────────────────
function FilterBar({ data, searchRef }: { data: JData; searchRef: React.RefObject<HTMLInputElement | null> }) {
  const filters = useJ((s) => s.filters), views = useJ((s) => s.views), set = useJ((s) => s.set), setFacet = useJ((s) => s.setFacet);
  const [pick, setPick] = useState('');
  const active = Object.entries(filters.facets).filter(([, v]) => v.length);
  const dirty = active.length || filters.from || filters.to || filters.search || filters.excludeSimulated;
  return (
    <div className="jfilters">
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        <input ref={searchRef} className="input" aria-label="Search trades" style={{ width: 190 }} placeholder="Search notes, tags, setup  ( / )" value={filters.search} onChange={(e) => set({ filters: { ...filters, search: e.target.value } })} />
        <input className="input" type="date" value={filters.from} onChange={(e) => set({ filters: { ...filters, from: e.target.value } })} title="From trading date" />
        <span className="faint">→</span>
        <input className="input" type="date" value={filters.to} onChange={(e) => set({ filters: { ...filters, to: e.target.value } })} title="To trading date" />
        <Seg value={quickRange(filters.from, filters.to)} onChange={(v) => set({ filters: { ...filters, ...rangeOf(v) } })} options={[['all', 'All'], ['90', '90d'], ['30', '30d'], ['7', '7d'], ['custom', '…']] as const} />
        <select className="input" aria-label="Add a filter" value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">+ Filter by…</option>
          {(['trade', 'time', 'context', 'behaviour', 'notes'] as const).map((g) => <optgroup key={g} label={g[0].toUpperCase() + g.slice(1)}>{FACETS.filter((f) => f.group === g).map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</optgroup>)}
        </select>
        <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={filters.excludeSimulated} onChange={(e) => set({ filters: { ...filters, excludeSimulated: e.target.checked } })} />Exclude paper</label>
        <span className="sp" />
        <span className="mono muted">{data.trades.length} / {data.all.length} trades</span>
        <select className="input" aria-label="Saved views" value="" onChange={(e) => { const v = e.target.value; if (v.startsWith('load:')) set({ filters: views[v.slice(5)] }); else if (v.startsWith('del:')) { const w = { ...views }; delete w[v.slice(4)]; set({ views: w }); } else if (v === 'save') { const n = window.prompt('Name this view'); if (n?.trim()) set({ views: { ...views, [n.trim().slice(0, 40)]: filters } }); } }}>
          <option value="">Saved views…</option>
          {Object.keys(views).map((k) => <option key={k} value={`load:${k}`}>{k}</option>)}
          {dirty ? <option value="save">Save current filters…</option> : null}
          {Object.keys(views).map((k) => <option key={'d' + k} value={`del:${k}`}>Delete “{k}”</option>)}
        </select>
        {dirty ? <button className="btn ghost" onClick={() => set({ filters: NO_FILTERS })}>Clear</button> : null}
      </div>
      {(active.length > 0 || pick) && <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
        {active.map(([k, v]) => <span key={k} className="chip jchip">{FACET_BY_KEY[k]?.label ?? k}: <b>{v.join(', ')}</b><button className="x" aria-label={`Remove ${k} filter`} onClick={() => setFacet(k, [])}>×</button></span>)}
        {pick && <FacetPicker k={pick} data={data} onDone={() => setPick('')} />}
      </div>}
    </div>
  );
}
function FacetPicker({ k, data, onDone }: { k: string; data: JData; onDone: () => void }) {
  const cur = useJ((s) => s.filters.facets[k] ?? []), setFacet = useJ((s) => s.setFacet);
  const values = useMemo(() => facetValues(k, data.facets, data.tags), [k, data.facets, data.tags]);
  return (
    <div className="jpicker">
      <span className="label">{FACET_BY_KEY[k].label}</span>
      {values.length === 0 && <span className="faint">No values yet</span>}
      {values.map((v) => <label key={v} className="row" style={{ gap: 4 }}><input type="checkbox" checked={cur.includes(v)} onChange={(e) => setFacet(k, e.target.checked ? [...cur, v] : cur.filter((x) => x !== v))} />{v}</label>)}
      <button className="btn sm" onClick={onDone}>Done</button>
    </div>
  );
}
const iso = (d: Date) => d.toISOString().slice(0, 10);
function rangeOf(v: string): { from: string; to: string } { if (v === 'all' || v === 'custom') return { from: '', to: '' }; const d = new Date(); d.setDate(d.getDate() - Number(v)); return { from: iso(d), to: '' }; }
function quickRange(from: string, to: string): 'all' | '90' | '30' | '7' | 'custom' {
  if (!from && !to) return 'all';
  if (!to) for (const v of ['90', '30', '7'] as const) if (rangeOf(v).from === from) return v;
  return 'custom';
}

// ── Dashboard ──────────────────────────────────────────────────────────────
function Dashboard({ data }: { data: JData }) {
  const set = useJ((s) => s.set), breakdown = useJ((s) => s.breakdown);
  const t = data.trades;
  const s = useMemo(() => summarize(t.map((x) => ({ net: x.net, r: x.risk.r, outcome: x.outcome, exitTime: x.exitTime, tradingDate: x.tradingDate, costs: x.costs, gross: x.gross }))), [t]);
  const days = useMemo(() => { const m = new Map<string, { net: number; n: number }>(); for (const x of t) { const d = m.get(x.tradingDate) ?? { net: 0, n: 0 }; d.net += x.net; d.n++; m.set(x.tradingDate, d); } return m; }, [t]);
  const exec = useMemo(() => execStats(t), [t]);
  if (!data.all.length) return <EmptyJournal />;
  if (!t.length) return <div className="empty">No trades match these filters.</div>;
  const pf = s.profitFactor === 'no-losses' ? 'no losses' : s.profitFactor == null ? '—' : s.profitFactor.toFixed(2);
  return (
    <div className="cards">
      <div className="kpis jkpis">
        <Stat k="Net P&L" value={money(s.net, true)} tone={s.net > 0 ? 'up' : s.net < 0 ? 'down' : ''} sub={`gross ${money(s.gross, true)} · costs ${money(-s.costs)}`} />
        <Stat k="Expectancy / trade" iv={s.expectancy} kind="money" tone={(s.expectancy?.value ?? 0) >= 0 ? 'up' : 'down'} hint="Mean net P&L per trade, all trades incl. breakevens. Bootstrap 95% interval." />
        <Stat k="Expectancy (R)" iv={s.expectancyR} kind="r" tone={(s.expectancyR?.value ?? 0) >= 0 ? 'up' : 'down'} hint="Mean R over trades with a stop at entry (or an assumed R)." />
        <Stat k="Win rate" iv={s.winRate} kind="pct" hint="Wins / (wins + losses). Breakevens excluded. Wilson 95% interval." />
        <Stat k="Profit factor" value={pf} sub={`${s.wins}W · ${s.losses}L · ${s.breakevens} BE`} />
        <Stat k="Avg win / loss" value={`${money(s.avgWin)} / ${money(s.avgLoss)}`} sub={s.avgWin != null && s.avgLoss ? `payoff ${(s.avgWin / -s.avgLoss).toFixed(2)}` : ''} />
        <Stat k="Max drawdown" value={money(-s.maxDrawdown)} tone={s.maxDrawdown ? 'down' : ''} sub="closed-trade equity, peak to trough" />
        <Stat k="Best / worst day" value={`${money(s.bestDay?.net ?? null, true)} / ${money(s.worstDay?.net ?? null, true)}`} sub={`${days.size} trading day${days.size === 1 ? '' : 's'}`} />
        <Stat k="Streaks" value={`${s.longestWinStreak}W / ${s.longestLossStreak}L`} sub={s.currentStreak ? `now: ${s.currentStreak.length} ${s.currentStreak.kind}${s.currentStreak.length === 1 ? '' : s.currentStreak.kind === 'loss' ? 'es' : 's'}` : ''} />
      </div>
      {s.earlySignal && <div className="banner info">Only {s.n} trade{s.n === 1 ? '' : 's'} in this view. Under {EARLY_SIGNAL_N} trades every statistic here is an early signal — the intervals show how wide the uncertainty still is.</div>}
      <div className="jgrid2">
        <div className="card"><div className="card-h"><h2>Equity</h2><span className="src">cumulative net · shaded = drawdown from peak</span></div><div className="card-b"><EquityChart trades={t} /></div></div>
        <div className="card"><div className="card-h"><h2>Calendar</h2><span className="src">click a day to review it</span></div><div className="card-b"><PnlCalendar days={days} onPick={(d) => set({ tab: 'daily', day: d })} /></div></div>
      </div>
      <div className="jgrid2">
        <Breakdown data={data} facet={breakdown} onFacet={(k) => set({ breakdown: k })} />
        <div className="card"><div className="card-h"><h2>Execution</h2><span className="src">from MAE / MFE and stops</span></div><div className="card-b jexec">
          <Row k="Exit efficiency (median)" v={pctf(exec.effMedian)} hint="Share of the best open profit (MFE) you kept. Trades with MFE > 0." n={exec.effN} />
          <Row k="Winners: points left on table (avg)" v={exec.leftPts == null ? '—' : `${exec.leftPts.toFixed(2)} pts`} n={exec.winN} />
          <Row k="Losers that were up ≥1R first" v={exec.gaveBack.n ? `${exec.gaveBack.k} of ${exec.gaveBack.n} (${pctf(exec.gaveBack.k / exec.gaveBack.n)})` : '—'} hint="Losing trades whose MFE reached at least 1R before turning." n={exec.gaveBack.n} />
          <Row k="Losses beyond 1R" v={exec.over1R.n ? `${exec.over1R.k} of ${exec.over1R.n}` : '—'} hint="Losing trades that lost more than their initial risk (slippage or a moved/ignored stop)." n={exec.over1R.n} />
          <Row k="Trades with a stop at entry" v={`${exec.stopped} of ${t.length} (${pctf(exec.stopped / t.length)})`} n={t.length} />
          <Row k="Median heat on winners" v={exec.heat == null ? '—' : `${exec.heat.toFixed(2)} pts`} hint="Median MAE of winning trades: how much they went against you first." n={exec.winN} />
          <Row k="MAE/MFE data" v={`${exec.exN} of ${t.length} trades`} hint="Trades with stored bars. 1-second where available, else 1-minute." n={t.length} />
          {exec.ambig > 0 && <div className="faint" style={{ marginTop: 6 }}>{exec.ambig} trade{exec.ambig === 1 ? '' : 's'} had stop and target inside one 1-minute bar (order unknowable) and are excluded from stop analysis.</div>}
        </div></div>
      </div>
      <DisciplineCard trades={t} />
    </div>
  );
}
const Row = ({ k, v, hint, n }: { k: string; v: string; hint?: string; n: number }) => <div className={`jrow${n < EARLY_SIGNAL_N ? ' early' : ''}`} title={hint}><span>{k}</span><b className="mono">{v}</b></div>;

function median(xs: number[]): number | null { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function execStats(t: JournalTradeV2[]) {
  const ex = t.filter((x) => x.excursion);
  const eff = ex.map((x) => x.excursion!.exitEfficiency).filter((v): v is number => v != null);
  const wins = ex.filter((x) => x.outcome === 'win');
  const losersR = t.filter((x) => x.outcome === 'loss' && x.risk.riskPoints && x.excursion && !x.excursion.stopTargetAmbiguous);
  return {
    exN: ex.length, effN: eff.length, effMedian: median(eff), winN: wins.length,
    leftPts: wins.length ? wins.reduce((s, x) => s + (x.excursion!.mfePoints - x.points), 0) / wins.length : null,
    heat: median(wins.map((x) => x.excursion!.maePoints)),
    gaveBack: { n: losersR.length, k: losersR.filter((x) => x.excursion!.mfePoints >= x.risk.riskPoints!).length },
    over1R: { n: t.filter((x) => x.outcome === 'loss' && x.risk.r != null).length, k: t.filter((x) => x.outcome === 'loss' && x.risk.r != null && x.risk.r < -1.05).length },
    stopped: t.filter((x) => x.risk.source === 'stop').length,
    ambig: t.filter((x) => x.excursion?.stopTargetAmbiguous).length,
  };
}

function Breakdown({ data, facet, onFacet }: { data: JData; facet: string; onFacet: (k: string) => void }) {
  const setFacet = useJ((s) => s.setFacet), set = useJ((s) => s.set);
  const rows = useMemo(() => {
    const groups = new Map<string, JournalTradeV2[]>();
    data.idx.forEach((i) => {
      const keys = facet === 'tag' ? (data.tags[i].length ? data.tags[i] : ['(no tag)']) : [data.facets[i][facet]];
      for (const k of keys) { const g = groups.get(k) ?? []; g.push(data.all[i]); groups.set(k, g); }
    });
    const order = facetValues(facet, data.idx.map((i) => data.facets[i]), data.idx.map((i) => data.tags[i]));
    return [...groups.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).map(([k, g]) => {
      const w = g.filter((x) => x.outcome === 'win').length, l = g.filter((x) => x.outcome === 'loss').length;
      const rs = g.map((x) => x.risk.r).filter((r): r is number => r != null);
      return { k, n: g.length, net: g.reduce((s, x) => s + x.net, 0), win: wilson(w, w + l), exp: bootstrapMean(g.map((x) => x.net), 1000, 3), expR: bootstrapMean(rs, 1000, 4) };
    });
  }, [data, facet]);
  const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r.net)));
  return (
    <div className="card">
      <div className="card-h"><h2>Breakdown</h2><span className="sp" />
        <select className="input" aria-label="Break down by" value={facet} onChange={(e) => onFacet(e.target.value)}>{FACETS.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</select>
      </div>
      <div className="card-b" style={{ padding: 0 }}>
        <table className="grid jbreak"><thead><tr><th className="l">{FACET_BY_KEY[facet]?.label}</th><th>n</th><th>Win rate (95%)</th><th>Exp. $ (95%)</th><th>Exp. R</th><th>Net</th><th className="l" style={{ width: '22%' }} /></tr></thead><tbody>
          {rows.map((r) => <tr key={r.k} className={r.n < EARLY_SIGNAL_N ? 'early' : ''} style={{ cursor: 'pointer' }} title={`Filter to ${r.k}`} {...activate(() => { if (facet !== 'tag' || r.k !== '(no tag)') { setFacet(facet, [r.k]); set({ tab: 'trades' }); } })}>
            <td className="t l">{r.k}</td><td>{r.n}</td>
            <td>{ci(r.win, 'pct').v} <span className="faint">{ci(r.win, 'pct').range}</span></td>
            <td className={tone0(r.exp?.value)}>{ci(r.exp, 'money').v} <span className="faint">{ci(r.exp, 'money').range}</span></td>
            <td className={tone0(r.expR?.value)}>{r.expR ? rf(r.expR.value) : '—'}{r.expR ? <span className="faint"> n={r.expR.n}</span> : null}</td>
            <td className={tone0(r.net)}>{money(r.net, true)}</td>
            <td className="l"><div className="jbar"><i className={r.net >= 0 ? 'pos' : 'neg'} style={{ width: `${(Math.abs(r.net) / maxAbs) * 100}%` }} /></div></td>
          </tr>)}
        </tbody></table>
        <div className="faint" style={{ padding: '6px 10px' }}>Greyed rows have fewer than {EARLY_SIGNAL_N} trades (early signal). Comparing many groups will always show some differences by chance — the Insights engine tests that properly.</div>
      </div>
    </div>
  );
}
const tone0 = (v: number | null | undefined) => (v == null || v === 0 ? '' : v > 0 ? 'up' : 'down');

export function EmptyJournal() {
  return (
    <div className="card"><div className="card-b jempty">
      <h2>Your journal is empty</h2>
      <ol>
        <li><b>Trade</b> on the paper account (or your connected Tradovate account): every fill is recorded automatically and grouped into trades.</li>
        <li><b>Use brackets or a stop</b> within 10 seconds of entry so the journal can measure R.</li>
        <li><b>Or add a trade by hand</b> with “Add trade”.</li>
        <li>Each closed trade gets its market context at entry (gap, opening range, VWAP, value area, NQ/ES strength, news) and MAE/MFE from stored bars.</li>
      </ol>
    </div></div>
  );
}
