/** TRADE · One trade's story: what the market did, what I did, and what I said and when I said it. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { note, PROVENANCE_LABEL, solidR, stopLateness, type Testimony, type Trade } from '../../shared/journal/doc';
import { SESSION_LABEL } from '../../shared/journal/spec';
import type { Bar } from '../../shared/types';
import { fillsAgree } from '../../shared/journal/bars';
import type { TradeDetail } from '../data/source';
import { go, href } from '../router';
import { useApp } from '../state';
import { Head, Problem, Skeleton } from '../ui/chrome';
import { dateLong, dur, Money, plain, price, Price, R, rText, signClass, signed, time } from '../ui/num';
import { Fingerprint, fingerprintText } from '../ui/viz';
import { Attachments } from '../ui/media';

export function TradePage({ id }: { id: string }) {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, source = useApp((s) => s.source);
  const i = snap.trades.findIndex((t) => t.id === id), t = snap.trades[i];
  const [det, setDet] = useState<TradeDetail | null>(null);
  useEffect(() => { let on = true; setDet(null); if (t) source.trade(t).then((x) => on && setDet(x)).catch(() => on && setDet({ bars: [], source: null, history: [] })); return () => { on = false; }; }, [source, t?.id, snap.rev]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.target as HTMLElement).closest('input, textarea, select')) return; const to = e.key === '[' ? snap.trades[i - 1] : e.key === ']' ? snap.trades[i + 1] : null; if (to) go(`trade/${encodeURIComponent(to.id)}`); };
    window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f);
  }, [i, snap]);
  if (!t) return <Problem title="This trade is not in the journal" action={<a className="btn" href={href('trades')}>All trades</a>}>It may have been withdrawn with its import. Withdrawn fills are kept and can be restored.</Problem>;
  const r = solidR(t), late = stopLateness(t), unit = r !== null ? t.risk.riskPoints : null;
  const prev = snap.trades[i - 1], next = snap.trades[i + 1];
  const claims = d.claims.filter((c) => c.state === 'found' && c.ids.includes(t.id));

  return (
    <div className="page trade">
      <Head q="What did I really do?" title={<><Fingerprint t={t} size={32} /> {t.symbol} {t.side > 0 ? 'long' : 'short'} <span className="num">{t.qty}</span></>}
        sub={<>{dateLong(t.tradingDate)} · <span className="num">{time(t.entryTime)}–{time(t.exitTime)}</span> ET · {SESSION_LABEL[t.session]} · <span className={`src src-${t.prov}`}>{PROVENANCE_LABEL[t.prov]}</span> · {t.contract}</>}
        right={<nav className="pn" aria-label="Neighbouring trades">{prev ? <a className="btn ghost" href={href(`trade/${encodeURIComponent(prev.id)}`)} aria-keyshortcuts="[">← Previous</a> : null}{next ? <a className="btn ghost" href={href(`trade/${encodeURIComponent(next.id)}`)} aria-keyshortcuts="]">Next →</a> : null}</nav>} />

      <section className="sec sec-figures" aria-label="Result">
        <dl className="figures">
          <div className="fig hero"><dt>Net</dt><dd><Money v={t.net} digits={2} /></dd></div>
          <div className="fig"><dt>R</dt><dd><R v={r} />{t.risk.source === 'typed' ? <small>stop typed {late !== null && late > 0 ? `${dur(late)} after entry` : 'before entry'}</small> : r === null ? <small>no known stop</small> : <small>stop from the broker</small>}</dd></div>
          <div className="fig"><dt>Points</dt><dd><span className={`num ${signClass(t.points)}`}>{signed(t.points)}</span><small className="num">{plain(t.ticks)} ticks</small></dd></div>
          <div className="fig"><dt>Held</dt><dd><span className="num">{dur(t.exitTime - t.entryTime)}</span></dd></div>
        </dl>
      </section>

      <section className="sec sec-chart" aria-labelledby="ch-h">
        <h2 id="ch-h" className="label">What the market did{det?.source?.proxy ? ` (${det.source.sym} bars, proxy)` : ''}</h2>
        {det ? !det.bars.length ? <p className="quiet">No minute bars for this day. Import bars to see the trade against the market.</p> : !fillsAgree(t, det.bars) ? <p className="warn-t">The bars for this day do not contain these fills: they look like another contract month, time zone or market. Nothing on this page is measured from them. Re-export the bars for {t.contract} in the right time zone.</p> : <PriceChart t={t} bars={det.bars} /> : <Skeleton lines={4} />}
        <p className="fp-text muted">{fingerprintText(t)}{t.exc && unit ? ` · went ${rText(-t.exc.maePoints / unit, 1)} against, ${rText(t.exc.mfePoints / unit, 1)} for` : ''}</p>
      </section>

      <section className="sec sec-did" aria-labelledby="did-h">
        <h2 id="did-h" className="label">What I did</h2>
        <dl className="kv">
          <div><dt>Entry</dt><dd><Price v={t.entryAvg} /> <span className="muted num">{time(t.entryTime)}</span></dd></div>
          <div><dt>Exit</dt><dd><Price v={t.exitAvg} /> <span className="muted num">{time(t.exitTime)}</span></dd></div>
          <div><dt>Stop</dt><dd>{t.risk.stop !== null ? <Price v={t.risk.stop} /> : <span className="muted">unknown</span>}{t.risk.stopChanges.length > 1 ? <span className="muted"> · moved {t.risk.stopChanges.length - 1}×</span> : null}</dd></div>
          <div><dt>Target</dt><dd>{t.target !== null ? <Price v={t.target} /> : <span className="muted">none</span>}</dd></div>
          <div><dt>Costs</dt><dd><Money v={-t.costs} digits={2} tone={false} /></dd></div>
          <div><dt>Fills</dt><dd className="num">{t.fillIds.length}</dd></div>
        </dl>
        {t.held ? (
          <p className="cf"><span className="tag cf-tag">COUNTERFACTUAL</span> Left alone, the planned bracket would have made {t.held.ambiguous ? <>between <R v={t.held.lo} /> and <R v={t.held.hi} /> (one bar touched both)</> : <R v={t.held.lo} />}, against <R v={r} /> taken.</p>
        ) : null}
      </section>

      <section className="sec sec-words" aria-labelledby="w-h">
        <h2 id="w-h" className="label">What I said, and when</h2>
        <Words t={t} history={det?.history ?? null} />
      </section>

      <section className="sec sec-edit" aria-labelledby="e-h">
        <h2 id="e-h" className="label">Review</h2>
        <Review t={t} />
        <Attachments t={t} />
        {claims.length ? <p className="muted">Part of: {claims.map((c) => <a key={c.key} href={href('review', { claim: c.key })}>{c.title}</a>)}</p> : null}
      </section>
    </div>
  );
}

/** Every word about this trade in writing order, each placed against the trade's own clock. */
function Words({ t, history }: { t: Trade; history: Testimony[] | null }) {
  if (!history) return <Skeleton lines={3} />;
  if (!history.length) return <p className="quiet">Nothing written about this trade.</p>;
  const rel = (at: number) => at < t.entryTime ? `${dur(t.entryTime - at)} before entry` : at <= t.exitTime ? 'during the trade' : `${dur(at - t.exitTime)} after exit`;
  const show = (e: Testimony) => { const v = e.value as unknown; if (e.field === 'ticket' && v && typeof v === 'object') { const k = v as { symbol: string; side: number; setup?: string; reason?: string; stop?: number | null; target?: number | null; confidence?: number }; return [`${k.symbol} ${k.side > 0 ? 'long' : 'short'}`, k.setup, k.stop != null ? `stop ${price(k.stop)}` : '', k.target != null ? `target ${price(k.target)}` : '', k.confidence != null ? `${k.confidence}% sure` : '', k.reason ? `“${k.reason}”` : ''].filter(Boolean).join(' · '); }
      if (e.subject.startsWith('grade:')) { const g = v as { grade: number; ms: number }; return `Blind grade ${g.grade}/5, from bars before the entry only (${Math.round(g.ms / 1000)} s)`; } return Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v ? JSON.stringify(v) : String(v); };
  const fields: Record<string, string> = { setup: 'Setup', reason: 'Reason', confidence: 'Confidence', emotion: 'Feeling', mistake: 'Mistake', notes: 'Notes', lesson: 'Lesson', reviewed: 'Reviewed', stop: 'Stop', target: 'Target', blind: 'Blind grade', ticket: 'Intent ticket', withdrawn: 'Ticket withdrawn' };
  const seen = new Map<string, number>();
  return (
    <ol className="words">
      {history.map((e) => { const k = e.subject + e.field, v = (seen.get(k) ?? 0) + 1; seen.set(k, v); const after = e.at > t.exitTime;
        return (
          <li key={e.id} className={`word ${after ? 'after' : 'before'}`}>
            <span className="w-when num">{time(e.at)}<small>{rel(e.at)}</small></span>
            <span className="w-what"><span className="w-f">{fields[e.field] ?? e.field}{v > 1 ? <small> · version {v}</small> : null}{e.basis !== 'clock' ? <small> · {e.basis === 'offline' ? 'written offline' : 'time unknown (migrated)'}</small> : null}</span> {e.field === 'confidence' ? `${String(e.value)}%` : e.field === 'reviewed' ? (e.value ? 'yes' : 'no') : e.field === 'stop' || e.field === 'target' ? (typeof e.value === 'number' ? price(e.value) : 'cleared') : show(e)}</span>
          </li>
        ); })}
    </ol>
  );
}

/** Inline review: setup, mistake and notes. Saved as I type (a pause of 0.8 s), with undo. */
function Review({ t }: { t: Trade }) {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, testify = useApp((s) => s.testify);
  const cur = { setup: note(snap.notes, t.id, 'setup', ''), notes: note(snap.notes, t.id, 'notes', ''), reviewed: note(snap.notes, t.id, 'reviewed', false) };
  const [notes, setNotes] = useState(cur.notes);
  useEffect(() => setNotes(cur.notes), [t.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveNotes = (v: string) => { setNotes(v); if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => void testify([{ subject: t.id, field: 'notes', value: v }]), 800); };
  const setups = useMemo(() => [...new Set([...d.setups, cur.setup].filter(Boolean))], [d.setups, cur.setup]);
  return (
    <div className="rev-form">
      <label className="fld">Setup
        <select value={cur.setup} onChange={(e) => void testify([{ subject: t.id, field: 'setup', value: e.target.value }], { text: `Setup set to ${e.target.value || 'none'}.`, back: [{ subject: t.id, field: 'setup', value: cur.setup }] })}>
          <option value="">None</option>{setups.map((s) => <option key={s}>{s}</option>)}
        </select>
      </label>
      <label className="fld wide">Notes<textarea rows={4} value={notes} onChange={(e) => saveNotes(e.target.value)} placeholder="What I saw, what I did, what I would do again." /></label>
      <label className="chk"><input type="checkbox" checked={cur.reviewed} onChange={(e) => void testify([{ subject: t.id, field: 'reviewed', value: e.target.checked }], { text: e.target.checked ? 'Marked reviewed.' : 'Marked not reviewed.', back: [{ subject: t.id, field: 'reviewed', value: cur.reviewed }] })} /> Reviewed</label>
    </div>
  );
}

/** Minute candles around the trade, with entry, exit, stop and target. */
function PriceChart({ t, bars }: { t: Trade; bars: Bar[] }) {
  const pad = Math.max(20, Math.round((t.exitTime - t.entryTime) / 60_000 * 0.8));
  const from = t.entryTime - pad * 60_000, to = t.exitTime + pad * 60_000;
  const b = bars.filter((x) => x.t >= from && x.t <= to);
  if (b.length < 3) return <p className="quiet">The bars do not cover this trade.</p>;
  const levels = [t.entryAvg, t.exitAvg, ...(t.risk.stop !== null ? [t.risk.stop] : []), ...(t.target !== null ? [t.target] : [])];
  const lo = Math.min(...b.map((x) => x.l), ...levels), hi = Math.max(...b.map((x) => x.h), ...levels), W = 1000, H = 300, padY = 12;
  const X = (ts: number) => ((ts - from) / (to - from)) * W, Y = (p: number) => padY + (1 - (p - lo) / (hi - lo)) * (H - 2 * padY), bw = Math.max(1, (W / b.length) * 0.62);
  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <figure className="pchart">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${b.length} minute bars from ${time(from)} to ${time(to)}; entry ${price(t.entryAvg)}, exit ${price(t.exitAvg)}${t.risk.stop !== null ? `, stop ${price(t.risk.stop)}` : ''}`}>
        <rect x={X(t.entryTime)} width={Math.max(2, X(t.exitTime) - X(t.entryTime))} y="0" height={H} className="pc-held" />
        {b.map((x) => { const up = x.c >= x.o; return (
          <g key={x.t} className={up ? 'pc-up' : 'pc-dn'}>
            <line x1={X(x.t + 30_000)} x2={X(x.t + 30_000)} y1={Y(x.h)} y2={Y(x.l)} vectorEffect="non-scaling-stroke" />
            <rect x={X(x.t + 30_000) - bw / 2} width={bw} y={Y(Math.max(x.o, x.c))} height={Math.max(0.8, Math.abs(Y(x.o) - Y(x.c)))} />
          </g>); })}
        {t.risk.stop !== null ? <line x1={X(t.entryTime)} x2={W} y1={Y(t.risk.stop)} y2={Y(t.risk.stop)} className="pc-stop" vectorEffect="non-scaling-stroke" /> : null}
        {t.target !== null ? <line x1={X(t.entryTime)} x2={W} y1={Y(t.target)} y2={Y(t.target)} className="pc-target" vectorEffect="non-scaling-stroke" /> : null}
        <line x1={X(t.entryTime)} x2={X(t.exitTime)} y1={Y(t.entryAvg)} y2={Y(t.exitAvg)} className={`pc-trade ${signClass(t.net)}`} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="pc-axis" aria-hidden="true">{ticks.map((p) => <span key={p} className="num" style={{ top: `${(Y(p) / H) * 100}%` }}>{price(Math.round(p * 4) / 4)}</span>)}</div>
      <figcaption className="legend"><span className="lg lg-held" />in the trade <span className="lg lg-stop" />stop <span className="lg lg-target" />target <span className="lg lg-path" />entry to exit</figcaption>
    </figure>
  );
}
