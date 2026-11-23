/** COMPARE · Any two trades side by side: what was known at each entry, what each became, and where they differ. */
import { useEffect, useMemo } from 'react';
import { note, solidR, type Trade } from '../../shared/journal/doc';
import { FACET_BY_KEY } from '../../shared/journal/facets';
import { gradeOf, replayAt } from '../../shared/journal/story';
import { href } from '../router';
import { useApp } from '../state';
import { Head, Problem, Skeleton } from '../ui/chrome';
import { dateShort, dur, Money, R, time } from '../ui/num';
import { FrameChart } from '../ui/replay';
import { useDetail, useEntryFacts } from './trade';

const label = (k: string) => FACET_BY_KEY[k]?.label ?? (k === 'planned' ? 'Stop known at entry' : k === 'setup' ? 'Setup (written before entry)' : k);

export function Compare({ a, b }: { a: string; b: string }) {
  const snap = useApp((s) => s.snap)!, facts = useEntryFacts();
  const ia = snap.trades.findIndex((t) => t.id === a), ib = snap.trades.findIndex((t) => t.id === b);
  const A = snap.trades[ia], B = snap.trades[ib];
  useEffect(() => { window.scrollTo(0, 0); }, [a, b]);
  if (!A || !B) return <Problem title="One of these trades is not in the journal" action={<a className="btn" href={href('trades')}>All trades</a>}>It may have been withdrawn with its import.</Problem>;
  if (A.id === B.id) return <Problem title="These are the same trade" action={<a className="btn" href={href(`trade/${encodeURIComponent(A.id)}`)}>Back to the trade</a>}>Pick a second trade from “Most like it at entry” to compare.</Problem>;
  const keys = [...new Set([...Object.keys(facts[ia]), ...Object.keys(facts[ib])])];
  const both = keys.filter((k) => facts[ia][k] !== undefined && facts[ib][k] !== undefined), differ = both.filter((k) => facts[ia][k] !== facts[ib][k]);
  return (
    <div className="page compare">
      <Head q="What did I really do?" title="Two trades, side by side" sub={<>{differ.length} of the {both.length} facts known at both entries differ{keys.length > both.length ? `, ${keys.length - both.length} known for only one` : ''} · <a href={href(`trade/${encodeURIComponent(A.id)}`)}>back to the first trade</a></>} />
      <section className="sec" aria-label="The two trades">
        <div className="cmp-cols">
          <Side t={A} n="First" />
          <Side t={B} n="Second" />
        </div>
      </section>
      <section className="sec" aria-labelledby="cf-h">
        <h2 id="cf-h" className="label">Known at entry</h2>
        <table className="tbl-s cmp-facts">
          <thead><tr><th scope="col">Fact</th><th scope="col">First</th><th scope="col">Second</th></tr></thead>
          <tbody>{keys.map((k) => { const d = differ.includes(k); return <tr key={k} className={d ? 'differs' : undefined}><th scope="row">{label(k)}{d ? <span className="sr-only"> (differs)</span> : null}</th><td>{facts[ia][k] ?? <span className="muted">unknown</span>}</td><td>{facts[ib][k] ?? <span className="muted">unknown</span>}</td></tr>; })}</tbody>
        </table>
      </section>
    </div>
  );
}

function Side({ t, n }: { t: Trade; n: string }) {
  const snap = useApp((s) => s.snap)!, det = useDetail(t), g = gradeOf(snap.notes, t.id);
  const f = useMemo(() => (det && det.bars.length ? replayAt({ t, bars: det.bars, fills: det.fills, history: det.history }, t.exitTime + 15 * 60_000) : null), [det, t]);
  const words = (x: string) => { const v = note<unknown>(snap.notes, t.id, x, ''); return Array.isArray(v) ? v.join(', ') : String(v ?? ''); };
  return (
    <article className="cmp-side" aria-label={`${n} trade`}>
      <h3 className="cmp-h"><a href={href(`trade/${encodeURIComponent(t.id)}`)}>{t.symbol} {t.side > 0 ? 'long' : 'short'} <span className="num">{t.qty}</span></a> <span className="muted">{dateShort(t.tradingDate)} <span className="num">{time(t.entryTime)}</span></span></h3>
      <dl className="kv">
        <div><dt>Net</dt><dd><Money v={t.net} digits={2} /></dd></div>
        <div><dt>R</dt><dd><R v={solidR(t)} /></dd></div>
        <div><dt>Held</dt><dd className="num">{dur(t.exitTime - t.entryTime)}</dd></div>
        <div><dt>Setup</dt><dd>{words('setup') || <span className="muted">none</span>}</dd></div>
        <div><dt>Mistake</dt><dd>{words('mistake') || <span className="muted">none</span>}</dd></div>
        <div><dt>Feeling</dt><dd>{words('emotion') || <span className="muted">none</span>}</dd></div>
        <div><dt>Blind grade</dt><dd>{g ? <span className="num">{g.grade}/5</span> : <span className="muted">none</span>}</dd></div>
      </dl>
      {!det ? <Skeleton lines={3} /> : f ? <FrameChart f={f} label={`${n} trade`} /> : <p className="quiet">No bars for this day.</p>}
    </article>
  );
}
