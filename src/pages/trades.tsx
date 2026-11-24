/** TRADES · Every trade, as it was. Filters live in the URL; the R landscape selects a stretch of time. */
import { useCallback, useMemo } from 'react';
import { fit, interval95 } from '../../shared/evidence/stats';
import { note, solidR, PROVENANCE_LABEL, type Trade } from '../../shared/journal/doc';
import { SYMBOLS } from '../../shared/types';
import { go, useRoute } from '../router';
import { useApp } from '../state';
import { DensityPick, Head } from '../ui/chrome';
import { dateShort, money, Money, R, signed, time } from '../ui/num';
import { Table, type Col } from '../ui/table';
import { EvidenceBar, Fingerprint, fingerprintText, RLandscape } from '../ui/viz';

const FILTERS = ['sym', 'side', 'outcome', 'setup', 'r', 'reviewed', 'date', 'from', 'to', 'claim', 'session', 'src', 'ids'] as const;

export function Trades() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, density = useApp((s) => s.density.trades ?? 'standard'), privacy = useApp((s) => s.privacy);
  const { q } = useRoute();
  const f = Object.fromEntries(FILTERS.map((k) => [k, q.get(k) ?? ''])) as Record<(typeof FILTERS)[number], string>;
  const setupOf = useCallback((t: Trade) => note(snap.notes, t.id, 'setup', ''), [snap]);
  const set = (k: string, v: string | null) => go('trades', { ...Object.fromEntries(FILTERS.map((x) => [x, q.get(x)])), [k]: v, sort: q.get('sort') }, true);
  const claimIds = useMemo(() => (f.claim ? new Set(d.claims.find((c) => c.key === f.claim)?.ids ?? []) : f.ids ? new Set(f.ids.split(',')) : null), [d, f.claim, f.ids]);
  const rows = useMemo(() => snap.trades.filter((t) =>
    (!f.sym || t.symbol === f.sym) && (!f.side || (f.side === 'long') === (t.side > 0)) && (!f.outcome || t.outcome === f.outcome) &&
    (!f.setup || setupOf(t) === f.setup) && (!f.r || (f.r === 'none') === (solidR(t) === null)) &&
    (!f.reviewed || (f.reviewed === 'no') !== note(snap.notes, t.id, 'reviewed', false)) && (!f.date || t.tradingDate === f.date) &&
    (!f.from || t.entryTime >= Number(f.from)) && (!f.to || t.entryTime <= Number(f.to)) && (!claimIds || claimIds.has(t.id)) && (!f.session || t.session === f.session)), [snap, f.sym, f.side, f.outcome, f.setup, f.r, f.reviewed, f.date, f.from, f.to, claimIds, f.session, setupOf]); // eslint-disable-line react-hooks/exhaustive-deps
  const { rs, fr, net } = useMemo(() => {
    const rs = rows.map((t) => [solidR(t), t.tradingDate] as const).filter((x): x is [number, string] => x[0] !== null);
    return { rs, fr: fit(rs.map((x) => x[0]), null, rs.map((x) => x[1])), net: rows.reduce((a, t) => a + t.net, 0) };
  }, [rows]);
  const land = useMemo(() => snap.trades.filter((t) => !f.sym || t.symbol === f.sym), [snap, f.sym]);
  const active = FILTERS.filter((k) => f[k]);
  const cols: Col<Trade>[] = [
    { key: 'when', label: 'Date', width: 132, value: (t) => t.entryTime, render: (t) => <span className="cell-when"><Fingerprint t={t} size={20} /><span className="num">{dateShort(t.tradingDate)}</span></span>, text: (t) => t.tradingDate },
    { key: 'time', label: 'Time', width: 64, value: (t) => time(t.entryTime), render: (t) => <span className="num">{time(t.entryTime)}</span> },
    { key: 'sym', label: 'Contract', width: 84, value: (t) => t.symbol, render: (t) => <span>{t.symbol}</span> },
    { key: 'side', label: 'Side', width: 64, value: (t) => t.side, render: (t) => <span>{t.side > 0 ? 'Long' : 'Short'}</span>, text: (t) => (t.side > 0 ? 'Long' : 'Short') },
    { key: 'qty', label: 'Qty', width: 52, align: 'right', value: (t) => t.qty, render: (t) => <span className="num">{t.qty}</span> },
    { key: 'setup', label: 'Setup', width: 150, value: (t) => setupOf(t) || null, render: (t) => setupOf(t) || <span className="muted">—</span> },
    { key: 'r', label: 'R', width: 80, align: 'right', value: (t) => solidR(t), render: (t) => <R v={solidR(t)} />, text: (t) => (solidR(t) === null ? '' : signed(solidR(t)!)) },
    { key: 'net', label: 'Net', width: 92, align: 'right', value: (t) => t.net, render: (t) => <Money v={t.net} />, text: (t) => (privacy ? '' : money(t.net, 2)) },
    { key: 'held', label: 'Held min', width: 76, align: 'right', value: (t) => Math.round((t.exitTime - t.entryTime) / 60_000), render: (t) => <span className="num">{Math.max(1, Math.round((t.exitTime - t.entryTime) / 60_000))}</span> },
    { key: 'mfe', label: 'Ran for', width: 80, align: 'right', value: (t) => (t.exc && t.risk.riskPoints ? t.exc.mfePoints / t.risk.riskPoints : null), render: (t) => (t.exc && t.risk.riskPoints && solidR(t) !== null ? <R v={t.exc.mfePoints / t.risk.riskPoints} digits={1} tone={false} /> : <span className="muted">—</span>) },
    { key: 'rev', label: 'Reviewed', width: 84, value: (t) => (note(snap.notes, t.id, 'reviewed', false) ? 1 : 0), render: (t) => (note(snap.notes, t.id, 'reviewed', false) ? <span className="muted">yes</span> : <span className="due">no</span>) },
    { key: 'src', label: 'Source', width: 96, value: (t) => t.prov, render: (t) => <span className={`src src-${t.prov}`}>{PROVENANCE_LABEL[t.prov]}</span> },
    { key: 'fp', label: 'Shape', width: 220, value: (t) => fingerprintText(t), render: (t) => <span className="muted clip">{fingerprintText(t)}</span> },
  ];
  return (
    <div className="page trades" data-density={density}>
      <Head q="Every trade, as it was." title="Trades" right={<DensityPick view="trades" />}
        sub={<><span className="num">{rows.length}</span> of <span className="num">{snap.trades.length}</span> trades{active.length ? <> · filtered by {active.map((k) => <button key={k} className="chip" onClick={() => set(k, null)} aria-label={`Remove filter ${k}`}>{label(k, f[k])} ×</button>)}</> : null}</>} />
      <section className="sec sec-land" aria-label="R over time">
        <RLandscape trades={land} sel={f.from && f.to ? [Number(f.from), Number(f.to)] : null}
          onSelect={(r) => go('trades', { ...Object.fromEntries(FILTERS.map((x) => [x, q.get(x)])), from: r ? String(Math.round(r[0])) : null, to: r ? String(Math.round(r[1])) : null }, true)} />
      </section>
      <section className="sec sec-sum" aria-label="This selection">
        <div className="sum">
          <span><span className="label">Net</span> <Money v={net} /></span>
          <span className="sum-e"><span className="label">Mean R</span> <EvidenceBar est={fr?.est ?? null} iv={fr ? interval95(fr) : null} n={rs.length} level="EXPLORATORY" /></span>
        </div>
        <div className="filters" role="group" aria-label="Filters">
          <select aria-label="Contract" value={f.sym} onChange={(e) => set('sym', e.target.value || null)}><option value="">All contracts</option>{SYMBOLS.map((s) => <option key={s}>{s}</option>)}</select>
          <select aria-label="Outcome" value={f.outcome} onChange={(e) => set('outcome', e.target.value || null)}><option value="">Any outcome</option><option value="win">Wins</option><option value="loss">Losses</option><option value="breakeven">Breakeven</option></select>
          <select aria-label="Setup" value={f.setup} onChange={(e) => set('setup', e.target.value || null)}><option value="">Any setup</option>{d.setups.map((s) => <option key={s}>{s}</option>)}</select>
          <select aria-label="Stop" value={f.r} onChange={(e) => set('r', e.target.value || null)}><option value="">Any stop</option><option value="known">Known stop</option><option value="none">No known stop</option></select>
        </div>
      </section>
      <section className="sec sec-table" aria-label="Trades table">
        <Table rows={rows} cols={cols} id={(t) => t.id} label="Trades" storeKey="trades" sort={q.get('sort') ?? '-when'} onSort={(s) => go('trades', { ...Object.fromEntries(FILTERS.map((x) => [x, q.get(x)])), sort: s }, true)}
          onOpen={(t) => go(`trade/${encodeURIComponent(t.id)}`, { from: null })} empty={<p className="quiet">No trades match. <button className="link" onClick={() => go('trades')}>Clear the filters</button></p>} />
      </section>
    </div>
  );
}
const label = (k: string, v: string) => k === 'from' ? `from ${dateShort(new Date(Number(v)).toISOString().slice(0, 10))}` : k === 'to' ? `to ${dateShort(new Date(Number(v)).toISOString().slice(0, 10))}` : k === 'r' ? (v === 'none' ? 'no stop' : 'known stop') : k === 'reviewed' ? 'not reviewed' : k === 'claim' ? `check: ${v}` : k === 'ids' ? `${v.split(',').length} chosen trades` : v;
