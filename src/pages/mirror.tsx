/**
 * REVIEW · MIRROR and COMPARISONS. Still the question "skill, luck, or too early to tell?", asked of my own habits:
 * how much is luck, whether my confidence means anything, whether my grades match my results, whether I do what I
 * say, whether a lesson changed anything, and how the same trader does on NQ and ES, in and out of hours. Each answer
 * shows its n, its uncertainty and the case against it. None of it says why.
 */
import { useEffect, useMemo, useState } from 'react';
import { facetsOf, FACET_BY_KEY } from '../../shared/journal/facets';
import { consistency, consistencyText } from '../../shared/journal/story';
import { calibration, costOf, decisionOutcome, fees, lessons, luckSplit, mirrorCompare, sayVsDo, withLedger, type MirrorComparisons } from '../../shared/mirror/mirror';
import type { Notes, Trade } from '../../shared/journal/doc';

/** One computation per snapshot: going back to Comparisons is instant. */
const compared = new WeakMap<Trade[], { notes: Notes; x: MirrorComparisons }>();
const compareOnce = (trades: Trade[], notes: Notes) => { const h = compared.get(trades); if (h && h.notes === notes) return h.x; const x = mirrorCompare(trades, facetsOf(trades, notes), []); compared.set(trades, { notes, x }); return x; };
import type { Interval } from '../../shared/journal/metrics';
import { href, useRoute } from '../router';
import { useApp } from '../state';
import { Head, Skeleton } from '../ui/chrome';
import { dateShort, Money, pct, R, rText, signed } from '../ui/num';
import { EvidenceBar } from '../ui/viz';

const VIEWS: [string, string][] = [['', 'Verdict'], ['mirror', 'Mirror'], ['compare', 'Comparisons']];
export function ReviewNav() {
  const { q } = useRoute(), v = q.get('view') ?? '';
  return <nav className="subnav" aria-label="Review">{VIEWS.map(([k, l]) => <a key={k} href={href('review', { view: k || null })} aria-current={v === k ? 'page' : undefined}>{l}</a>)}</nav>;
}
const trades = (ids: string[]) => href('trades', { ids: ids.slice(0, 200).join(',') });
const rate = (i: Interval | null) => (i ? <span className="num">{pct(i.value)} <small className="muted">({i.lo !== null ? pct(i.lo) : '?'}–{i.hi !== null ? pct(i.hi) : '?'})</small></span> : <span className="muted">—</span>);

export function Mirror() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!;
  const m = useMemo(() => ({
    luck: luckSplit(snap.trades), cal: calibration(snap.trades, snap.notes), dec: decisionOutcome(snap.trades, snap.notes), cons: consistency(snap.trades, snap.notes),
    say: sayVsDo(snap.trades, snap.notes), les: lessons(snap.trades, snap.notes), fee: fees(snap.trades),
    costs: d.claims.filter((c) => c.state === 'found' && !['edge', 'harm', 'missing'].includes(c.key)).map((c) => ({ c, x: costOf(c.ids, snap.trades) })),
  }), [snap, d]);
  const { luck, cal, dec, say, les, fee } = m;
  return (
    <div className="page review mirror">
      <Head q="Skill, luck, or too early to tell?" title="The mirror" sub={<>What my own record says about my habits · associations in my trades, not causes · record {d.complete.score}% complete</>} right={<ReviewNav />} />

      <section className="sec" aria-labelledby="lk-h">
        <h2 id="lk-h" className="label">Luck and skill, in R</h2>
        {luck ? <>
          <p className="lede">Total <R v={luck.total} digits={1} /> over <span className="num">{luck.n}</span> trades with a known stop. With no edge at all, luck alone spreads totals over <span className="num">±{luck.luck.toFixed(1)} R</span> at this many trades.{luck.edge ? <> An edge would account for <span className="num">{rText(luck.edge.lo, 1)}</span> to <span className="num">{rText(luck.edge.hi, 1)}</span>.</> : null}</p>
          <LuckBar total={luck.total} luck={luck.luck} edge={luck.edge} />
          <p className="muted small">{Math.abs(luck.total) <= luck.luck ? 'The total sits inside what luck alone produces: it cannot yet be told apart from luck.' : 'The total is outside what luck alone usually produces. The verdict on the first page says whether that survives the corrections.'}</p>
        </> : <p className="quiet">Too few trades with a known stop, on too few days.</p>}
      </section>

      <section className="sec" aria-labelledby="cb-h">
        <h2 id="cb-h" className="label">How sure I said I was</h2>
        {cal.n >= 20 ? <>
          <p className="lede">When I wrote a confidence before the entry, I said <span className="num">{pct(cal.winRate! + (cal.overMean ?? 0))}</span> on average and won <span className="num">{pct(cal.winRate!)}</span>: {Math.abs(cal.overMean ?? 0) < 0.03 ? 'about right' : (cal.overMean ?? 0) > 0 ? `over-confident by ${Math.round((cal.overMean ?? 0) * 100)} points` : `under-confident by ${Math.round(-(cal.overMean ?? 0) * 100)} points`}{cal.over ? <> <span className="muted">(95% range {signed(cal.over.lo * 100, 0)} to {signed(cal.over.hi * 100, 0)} points)</span></> : null}.</p>
          <table className="tbl-s cal">
            <thead><tr><th scope="col">I said</th><th scope="col" className="n">Trades</th><th scope="col" className="n">Said, on average</th><th scope="col" className="n">Won (95% range)</th></tr></thead>
            <tbody>{cal.bins.map((b) => <tr key={b.label}><th scope="row">{b.label}</th><td className="n num">{b.n}</td><td className="n num">{pct(b.said)}</td><td className="n">{rate(b.won)}</td></tr>)}</tbody>
          </table>
          <p className="muted small">Brier score <span className="num">{cal.brier?.toFixed(3)}</span>; always saying my own win rate would score <span className="num">{cal.base?.toFixed(3)}</span> (lower is better{cal.brier !== null && cal.base !== null ? cal.brier < cal.base ? ': my numbers carry some information' : ': my numbers carry no more than my win rate' : ''}). n <span className="num">{cal.n}</span>; {cal.late} confidence{cal.late === 1 ? ' was' : 's were'} written after the entry and left out.</p>
        </> : <p className="quiet">{cal.n} trade{cal.n === 1 ? ' has' : 's have'} a confidence written before the entry; 20 are needed.{cal.late ? ` ${cal.late} more were written after the entry and do not count.` : ''} The intent ticket (I) asks for one.</p>}
      </section>

      <section className="sec" aria-labelledby="dc-h">
        <h2 id="dc-h" className="label">Decisions against outcomes</h2>
        {dec.n >= 10 ? <>
          <table className="tbl-s dec2">
            <thead><tr><th scope="col">Blind grade</th><th scope="col" className="n">Won</th><th scope="col" className="n">Lost or scratched</th></tr></thead>
            <tbody>
              <tr><th scope="row">Good (4–5)</th><td className="n num">{dec.cells.goodWin}</td><td className="n">{dec.cells.goodLoss ? <a href={trades(dec.ids.goodLoss)}><span className="num">{dec.cells.goodLoss}</span> bad luck</a> : <span className="num">0</span>}</td></tr>
              <tr><th scope="row">Poor (1–2)</th><td className="n">{dec.cells.poorWin ? <a href={trades(dec.ids.poorWin)}><span className="num">{dec.cells.poorWin}</span> lucky</a> : <span className="num">0</span>}</td><td className="n num">{dec.cells.poorLoss}</td></tr>
            </tbody>
          </table>
          <p>{dec.gapEst !== null ? <>Trades graded good averaged <R v={dec.gapEst} /> a trade against those graded poor <span className="muted">(95% range {dec.gap ? `${rText(dec.gap.lo)} to ${rText(dec.gap.hi)}` : 'unknown'})</span>.</> : 'Too few good and poor grades with a known stop to compare.'} By grade: {dec.rows.filter((r) => r.n).map((r) => <span key={r.grade}><span className="num">{r.grade}: {r.meanR !== null ? rText(r.meanR) : 'no R'}</span> (n {r.n}){' '}</span>)}</p>
          <p className="muted small">My grades are only as good as my consistency: {consistencyText(m.cons)}. Lucky wins on poor decisions are the ones most likely to teach the wrong thing.</p>
        </> : <p className="quiet">{dec.n} blind grade{dec.n === 1 ? '' : 's'} so far; 10 are needed. <a href={href('review', { grade: 'blind' })}>Grade entries blind</a>.</p>}
      </section>

      <section className="sec" aria-labelledby="sd-h">
        <h2 id="sd-h" className="label">What I said, against what I did</h2>
        {say.limits.length ? <ul className="saydo">{say.limits.map((l) => <li key={l.key}><span>{l.said}</span><span className={`num ${l.broke ? 'neg' : ''}`}>{l.broke ? <a href={trades(l.ids)}>broken on {l.broke} of {l.of} {l.unit === 'days' ? 'trading days' : l.key === 'cooldownMin' ? 'trades after a loss' : 'trades'}</a> : `kept on all ${l.of}`}</span></li>)}</ul> : <p className="quiet">No limits written. Settings holds them.</p>}
        {say.ticked.days ? <p className="muted">{say.ticked.contradicted.length ? <>On {say.ticked.contradicted.length} of the {say.ticked.days} days I ticked every rule, the record shows a limit broken: {say.ticked.contradicted.slice(0, 8).map(dateShort).join(', ')}{say.ticked.contradicted.length > 8 ? '…' : ''}.</> : <>On all {say.ticked.days} days I ticked every rule, the record agrees.</>}</p> : null}
      </section>

      <section className="sec" aria-labelledby="ls-h">
        <h2 id="ls-h" className="label">Lessons, and whether the mistake came back</h2>
        {les.length ? <>
          <table className="tbl-s">
            <thead><tr><th scope="col">Mistake</th><th scope="col">First lesson about it</th><th scope="col" className="n">Before (95% range)</th><th scope="col" className="n">Since</th></tr></thead>
            <tbody>{les.map((l) => <tr key={l.mistake}><th scope="row">{l.mistake}</th><td>“{l.lesson}” <small className="muted">{dateShort(new Date(l.at).toISOString().slice(0, 10))}</small></td><td className="n">{rate(l.before)} <small className="muted">of {l.nBefore}</small></td><td className="n">{l.nAfter ? <>{rate(l.after)} <small className="muted">of {l.nAfter}</small>{l.idsAfter.length ? <> · <a href={trades(l.idsAfter)}>the {l.idsAfter.length}</a></> : null}</> : <span className="muted">no trades since</span>}</td></tr>)}</tbody>
          </table>
          <p className="muted small">Share of trades with that mistake before and since the day the lesson was first written. Overlapping ranges mean no change can be told yet; a change in time is not proof the lesson caused it.</p>
        </> : <p className="quiet">No lesson written on a trade that names a mistake.</p>}
      </section>

      <section className="sec" aria-labelledby="co-h">
        <h2 id="co-h" className="label">What it cost</h2>
        <p>Commissions and fees: <Money v={-fee.total} digits={0} tone={false} />{fee.inR !== null ? <>, <span className="num">{fee.inR.toFixed(1)} R</span> on trades with a known stop</> : null}{fee.ofGross !== null ? <>, <span className="num">{pct(fee.ofGross)}</span> of what the winners made</> : null}.</p>
        {m.costs.length ? <ul className="costs">{m.costs.map(({ c, x }) => <li key={c.key}><span>{c.title}</span>{x ? <span><span className="num">{rText(x.total.lo, 1)} to {rText(x.total.hi, 1)}</span> <small className="muted">over {x.n} trades, against the rest (estimate {rText(x.est, 1)})</small></span> : <span className="muted">too few trades with a known stop to price</span>}</li>)}</ul> : <p className="muted small">No behaviour found on the Verdict page, so nothing to price.</p>}
      </section>
    </div>
  );
}

function LuckBar({ total, luck, edge }: { total: number; luck: number; edge: { lo: number; hi: number } | null }) {
  const m = Math.max(luck, Math.abs(total), edge ? Math.max(Math.abs(edge.lo), Math.abs(edge.hi)) : 0) * 1.1 || 1, X = (v: number) => 50 + (v / m) * 48;
  return (
    <div className="luckbar" role="img" aria-label={`Total ${signed(total, 1)} R; luck alone spans ${signed(-luck, 1)} to ${signed(luck, 1)} R`}>
      <svg viewBox="0 0 100 14" preserveAspectRatio="none" aria-hidden="true">
        <rect x={X(-luck)} width={X(luck) - X(-luck)} y="3" height="8" className="lb-luck" />
        {edge ? <line x1={X(edge.lo)} x2={X(edge.hi)} y1="7" y2="7" className="ebar-iv" /> : null}
        <line x1="50" x2="50" y1="0" y2="14" className="ebar-zero" />
        <line x1={X(total)} x2={X(total)} y1="1" y2="13" className="ebar-est" />
      </svg>
      <div className="legend"><span className="lg lg-luck" />luck alone, no edge <span className="lg lg-path" />my total</div>
    </div>
  );
}

export function Comparisons() {
  const snap = useApp((s) => s.snap)!, source = useApp((s) => s.source);
  const [x, setX] = useState<MirrorComparisons | null>(null);
  // Computed after the first paint (a skeleton shows at once); showing a comparison is making it, so it goes
  // in the ledger before it is shown, and only the correction is redone for the whole ledger.
  useEffect(() => {
    let on = true;
    let t = 0;
    const f = requestAnimationFrame(() => { t = window.setTimeout(() => {
      if (!on) return;
      const first = compareOnce(snap.trades, snap.notes);
      void source.ledger(first.keys).then((l) => on && setX(withLedger(first, l))).catch(() => on && setX(first));
    }, 0); });
    return () => { on = false; cancelAnimationFrame(f); clearTimeout(t); };
  }, [source, snap]);
  const facets = x ? [...new Set(x.compared.map((c) => c.facet))] : [];
  return (
    <div className="page review comparisons">
      <Head q="Skill, luck, or too early to tell?" title="Same trader, different conditions" sub={x ? <>{x.compared.length} comparisons now, {x.ledger} ever made · a difference counts only if it survives all {x.ledger} · R per trade, group against the rest</> : null} right={<ReviewNav />} />
      {!x ? <Skeleton lines={6} /> : <>
        <section className="sec" aria-labelledby="cf-h">
          <h2 id="cf-h" className="label">Differences that hold up</h2>
          {x.findings.length ? <ol className="claims">{x.findings.map((c) => <Cmp key={c.key} c={c} />)}</ol> : <p className="quiet">None. Every group below is within what chance produces across {x.ledger} comparisons. That is an answer, not a gap.</p>}
        </section>
        {facets.map((f) => (
          <section key={f} className="sec" aria-labelledby={`f-${f}`}>
            <h2 id={`f-${f}`} className="label">{FACET_BY_KEY[f]?.label ?? f} <span className="lvl lvl-exploratory">Exploratory</span></h2>
            <ol className="cmp-list">{x.compared.filter((c) => c.facet === f).map((c) => <Cmp key={c.key} c={c} />)}</ol>
          </section>
        ))}
        {x.tooFew ? <p className="muted small sec">{x.tooFew} group{x.tooFew === 1 ? ' has' : 's have'} fewer than 15 trades (or fewer than 15 left for the rest) and {x.tooFew === 1 ? 'is' : 'are'} not compared.</p> : null}
      </>}
    </div>
  );
}
function Cmp({ c }: { c: MirrorComparisons['compared'][number] }) {
  return (
    <li className={`cmp ${c.finding ? 'found' : ''}`}>
      <div className="cmp-row">
        <a href={trades(c.ids)} className="cmp-v">{c.value}</a>
        <span className="num cmp-n">n {c.n} vs {c.rest}</span>
        <span className="cmp-m"><R v={c.mean} /> <small className="muted">vs <R v={c.restMean} tone={false} /></small></span>
        <EvidenceBar est={c.effect} iv={c.interval} n={c.n} level="EXPLORATORY" />
      </div>
      <p className="muted small">{c.finding ? 'Holds up across every comparison ever made. ' : ''}Against: {c.against}</p>
    </li>
  );
}
