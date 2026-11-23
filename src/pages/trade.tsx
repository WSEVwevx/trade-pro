/** TRADE · One trade's case file: what I knew, planned, did, managed, felt and concluded, in the order written; the market replayed as it was; other exits; and the trades most like it at entry. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { note, PROVENANCE_LABEL, solidR, stopLateness, type Trade } from '../../shared/journal/doc';
import { SESSION_LABEL, daySchedule } from '../../shared/journal/spec';
import { fillsAgree } from '../../shared/journal/bars';
import { FACET_BY_KEY, facetsOf } from '../../shared/journal/facets';
import { caseFile, consistency, consistencyText, entryFacts, exitAlternatives, gradeOf, regradeOf, twins, type StoryItem } from '../../shared/journal/story';
import type { TradeDetail } from '../data/source';
import { go, href, useRoute } from '../router';
import { useApp } from '../state';
import { Head, Problem, Skeleton } from '../ui/chrome';
import { dateLong, dateShort, dur, Money, plain, price, Price, R, rText, signClass, signed, time } from '../ui/num';
import { Fingerprint, fingerprintText } from '../ui/viz';
import { Attachments } from '../ui/media';
import { Replay } from '../ui/replay';
import { Compare } from './compare';

const EMPTY: TradeDetail = { bars: [], source: null, history: [], fills: [] };
export function useDetail(t: Trade | undefined): TradeDetail | null {
  const source = useApp((s) => s.source), rev = useApp((s) => s.snap?.rev);
  const [det, setDet] = useState<TradeDetail | null>(null);
  useEffect(() => { let on = true; setDet(null); if (t) source.trade(t).then((x) => on && setDet(x)).catch(() => on && setDet(EMPTY)); return () => { on = false; }; }, [source, t?.id, rev]); // eslint-disable-line react-hooks/exhaustive-deps
  return det;
}
/** Facts known at each entry, for every trade (sequence facts need them all). */
export function useEntryFacts() {
  const snap = useApp((s) => s.snap)!;
  return useMemo(() => { const rows = facetsOf(snap.trades, snap.notes); return snap.trades.map((t, i) => entryFacts(t, rows[i], snap.notes)); }, [snap.trades, snap.notes]);
}
/** The trade's own bars for its day (the detail also holds the session before, for levels). */
const ownDay = (t: Trade, det: TradeDetail) => (det.source && !det.source.proxy ? det.bars.filter((b) => b.t >= t.entryTime - 18 * 3_600_000) : []);

export function TradePage({ id }: { id: string }) {
  const { q } = useRoute(), vs = q.get('vs');
  return vs ? <Compare a={id} b={vs} /> : <Story id={id} />;
}

function Story({ id }: { id: string }) {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!;
  const i = snap.trades.findIndex((t) => t.id === id), t = snap.trades[i];
  const det = useDetail(t);
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.target as HTMLElement).closest('input, textarea, select, .replay')) return; const to = e.key === '[' ? snap.trades[i - 1] : e.key === ']' ? snap.trades[i + 1] : null; if (to) go(`trade/${encodeURIComponent(to.id)}`); };
    window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f);
  }, [i, snap]);
  const input = useMemo(() => (det && t ? { t, bars: det.bars, fills: det.fills, history: det.history } : null), [det, t]);
  if (!t) return <Problem title="This trade is not in the journal" action={<a className="btn" href={href('trades')}>All trades</a>}>It may have been withdrawn with its import. Withdrawn fills are kept and can be restored.</Problem>;
  const r = solidR(t), late = stopLateness(t), unit = r !== null ? t.risk.riskPoints : null;
  const prev = snap.trades[i - 1], next = snap.trades[i + 1];
  const claims = d.claims.filter((c) => c.state === 'found' && c.ids.includes(t.id));
  const usable = !!det && det.bars.length > 0 && fillsAgree(t, det.bars);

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
        {!det || !input ? <Skeleton lines={4} /> : !det.bars.length ? <p className="quiet">No minute bars for this day. Import bars to replay the trade against the market.</p> : !usable ? <p className="warn-t">The bars for this day do not contain these fills: they look like another contract month, time zone or market. Nothing on this page is measured from them. Re-export the bars for {t.contract} in the right time zone.</p> : <Replay t={t} input={input} />}
        <p className="fp-text muted">{fingerprintText(t)}{t.exc && unit ? ` · went ${rText(-t.exc.maePoints / unit, 1)} against, ${rText(t.exc.mfePoints / unit, 1)} for` : ''}</p>
      </section>

      <section className="sec sec-story" aria-labelledby="st-h">
        <h2 id="st-h" className="label">The case file</h2>
        {det ? <CaseFileView t={t} det={det} /> : <Skeleton lines={5} />}
      </section>

      <section className="sec sec-exits" aria-labelledby="ex-h">
        <h2 id="ex-h" className="label">Other exits</h2>
        {det ? <Exits t={t} bars={usable ? ownDay(t, det) : []} proxy={!!det.source?.proxy} /> : <Skeleton lines={3} />}
      </section>

      <section className="sec sec-twins" aria-labelledby="tw-h">
        <h2 id="tw-h" className="label">Most like it at entry</h2>
        <Twins t={t} i={i} />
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

export const FIELD: Record<string, string> = { setup: 'Setup', reason: 'Reason', confidence: 'Confidence', emotion: 'Feeling', mistake: 'Mistake', notes: 'Notes', lesson: 'Lesson', next: 'Next time', reviewed: 'Reviewed', stop: 'Stop', target: 'Target', blind: 'Blind grade', again: 'Re-grade', ticket: 'Intent ticket', withdrawn: 'Ticket withdrawn', plan: 'The day’s plan', transcript: 'Voice notes, typed', images: 'Pictures', audio: 'Voice notes', tags: 'Tags', plannedR: 'Planned R', strategy: 'Strategy', grade: 'Grade' };
export const showValue = (field: string, v: unknown): string => {
  if (field === 'ticket' && v && typeof v === 'object') { const k = v as { symbol: string; side: number; setup?: string; reason?: string; stop?: number | null; target?: number | null; confidence?: number }; return [`${k.symbol} ${k.side > 0 ? 'long' : 'short'}`, k.setup, k.stop != null ? `stop ${price(k.stop)}` : '', k.target != null ? `target ${price(k.target)}` : '', k.confidence != null ? `${k.confidence}% sure` : '', k.reason ? `“${k.reason}”` : ''].filter(Boolean).join(' · '); }
  if (field === 'plan' && v && typeof v === 'object') { const p = v as { bias?: string; levels?: { name: string; price: number | null }[]; scenarios?: unknown[]; experiment?: string }; return [p.bias ? `bias ${p.bias}` : '', p.levels?.length ? `levels ${p.levels.filter((l) => l.price !== null).map((l) => `${l.name} ${price(l.price!)}`).join(', ')}` : '', p.scenarios?.length ? `${p.scenarios.length} if-then` : '', p.experiment ? `experiment: ${p.experiment}` : ''].filter(Boolean).join(' · ') || 'empty'; }
  if (field === 'blind' || field === 'again') { const g = v as { grade: number; ms: number; why?: string }; return `${g.grade}/5, from what was known at the entry only (${Math.round(g.ms / 1000)} s)${g.why ? ` · “${g.why}”` : ''}`; }
  if (field === 'images' || field === 'audio') return `${(v as unknown[]).length} kept`;
  if (field === 'confidence') return `${String(v)}%`;
  if (field === 'reviewed') return v ? 'yes' : 'no';
  if (field === 'stop' || field === 'target') return typeof v === 'number' ? price(v) : 'cleared';
  return Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v ? JSON.stringify(v) : String(v);
};

function CaseFileView({ t, det }: { t: Trade; det: TradeDetail }) {
  const snap = useApp((s) => s.snap)!;
  const c = useMemo(() => caseFile(t, det.history, det.fills), [t, det]);
  const cons = useMemo(() => consistency(snap.trades, snap.notes), [snap.trades, snap.notes]);
  const rel = (at: number) => at < t.entryTime ? (t.entryTime - at < 60_000 ? "just before entry" : `${dur(t.entryTime - at)} before entry`) : at === t.entryTime ? 'at entry' : at <= t.exitTime ? 'during the trade' : `${dur(at - t.exitTime)} after exit`;
  const line = (x: StoryItem) => {
    if (x.kind === 'market') return <><span className="w-f">The market at entry</span> {Object.entries(x.facts).map(([k, v]) => `${FACET_BY_KEY[k]?.label ?? k}: ${v}`).join(' · ')} <small className="muted">(from bars complete before the entry)</small></>;
    if (x.kind === 'fill') return <><span className="w-f">{x.role === 'entry' ? 'Entered' : x.role === 'exit' ? 'Out' : x.role === 'add' ? 'Added' : 'Took some off'}</span> {x.side > 0 ? 'bought' : 'sold'} <span className="num">{x.qty}</span> at <Price v={x.price} /></>;
    if (x.kind === 'stop') return <><span className="w-f">{x.first ? 'Stop placed' : 'Stop moved'}</span> <Price v={x.price} /> <small className="muted">(broker)</small></>;
    const late = x.stage === 'planned' && x.when !== 'before';
    return <><span className="w-f">{FIELD[x.field] ?? x.field}{x.version > 1 ? <small> · version {x.version}</small> : null}{x.basis !== 'clock' ? <small> · {x.basis === 'offline' ? 'written offline' : 'time unknown (migrated)'}</small> : null}{late ? <small className="late-tag"> · written after the entry</small> : null}</span> {showValue(x.field, x.value)}{x.field === 'blind' || x.field === 'again' ? <small className="muted"> · {consistencyText(cons)}</small> : null}</>;
  };
  const none: Record<string, string> = { knew: 'No plan for the day and no bars before the entry.', planned: 'Nothing written before the entry.', did: 'No fills.', managed: 'No adds, partial exits or stop moves.', felt: 'No feeling or mistake written.', concluded: 'No conclusion written.' };
  return (
    <div className="story">
      {c.latePlans ? <p className="warn-t">{c.latePlans} planning note{c.latePlans === 1 ? ' was' : 's were'} written after the entry. They are shown where they belong, marked, and never count as foresight.</p> : null}
      {c.stages.map((st) => (
        <div key={st.key} className={`st st-${st.key}`}>
          <h3 className="st-h">{st.label}</h3>
          {st.items.length ? (
            <ol className="words">
              {st.items.map((x, k) => <li key={k} className={`word ${x.when === 'after' ? 'after' : 'before'}`}><span className="w-when num">{time(x.at)}<small>{rel(x.at)}</small></span><span className="w-what">{line(x)}</span></li>)}
            </ol>
          ) : <p className="quiet small">{none[st.key]}</p>}
        </div>
      ))}
    </div>
  );
}

function Exits({ t, bars, proxy }: { t: Trade; bars: TradeDetail['bars']; proxy: boolean }) {
  const x = useMemo(() => (bars.length ? exitAlternatives(t, bars, daySchedule(t.tradingDate).close) : null), [t, bars]);
  if (proxy) return <p className="quiet">Only {t.symbol === 'MNQ' ? 'NQ' : t.symbol === 'MES' ? 'ES' : 'its sibling’s'} bars exist for this day. Other exits are priced only from the trade’s own bars.</p>;
  if (t.risk.stop === null || !(t.risk.source === 'stop' || t.risk.source === 'typed')) return <p className="quiet">No stop known, so there is no 1R to measure other exits against.</p>;
  if (!x) return <p className="quiet">No usable bars for this trade’s own contract, so other exits cannot be priced.</p>;
  return (
    <div className="exits">
      <p className="cf"><span className="tag cf-tag">COUNTERFACTUAL</span> Same entry, same first stop (<Price v={x.stop} />), then left alone. Costs of <span className="num">{x.costR.toFixed(2)} R</span> are included. Bars cover <span className="num">{Math.round(x.coverage * 100)}%</span> of the minutes to the session end.</p>
      <table className="tbl-s">
        <thead><tr><th scope="col">Exit</th><th scope="col" className="n">R</th></tr></thead>
        <tbody>
          <tr className="taken"><th scope="row">What I did</th><td className="n"><R v={x.taken} /></td></tr>
          {x.alts.map((a) => <tr key={a.key}><th scope="row">{a.label}</th><td className="n">{a.r === null ? <span className="muted">unknown: bars missing</span> : a.r.ambiguous && a.r.lo !== a.r.hi ? <span className="num">{rText(a.r.lo)} to {rText(a.r.hi)} <small className="muted">one bar touched both</small></span> : <R v={a.r.lo} />}</td></tr>)}
        </tbody>
      </table>
      <p className="muted small">Tested on minute bars: when one bar reaches both the stop and the target, the order inside it is unknown, so both readings are shown.</p>
    </div>
  );
}

function Twins({ t, i }: { t: Trade; i: number }) {
  const snap = useApp((s) => s.snap)!, facts = useEntryFacts();
  const list = useMemo(() => twins(i, facts, snap.trades.map((x) => x.id)), [i, facts, snap.trades]);
  const byId = useMemo(() => new Map(snap.trades.map((x) => [x.id, x])), [snap.trades]);
  if (!list.length) return <p className="quiet">Too few facts known at this entry to find similar trades (bars before the entry add most of them).</p>;
  const rs = list.map((w) => solidR(byId.get(w.id)!)).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const won = list.filter((w) => byId.get(w.id)!.outcome === 'win').length, lost = list.filter((w) => byId.get(w.id)!.outcome === 'loss').length;
  return (
    <div className="twins">
      <p className="muted">The {list.length} trades closest by what was known at the entry only ({Object.keys(facts[i]).length} facts). All of them: {won} won, {lost} lost, {list.length - won - lost} scratched{rs.length ? <>; median <R v={rs[Math.floor(rs.length / 2)]} /></> : null}. Similar is not the same, and this says nothing about cause.</p>
      <ol className="twin-list">
        {list.map((w) => { const x = byId.get(w.id)!; return (
          <li key={w.id} className="twin">
            <a href={href(`trade/${encodeURIComponent(x.id)}`)} className="tw-name">{dateShort(x.tradingDate)} <span className="num">{time(x.entryTime)}</span> {x.symbol} {x.side > 0 ? 'long' : 'short'}</a>
            <span className="tw-r"><R v={solidR(x)} /></span>
            <span className="tw-d num" title="Facts that differ, with unknown ones counted as half">{Math.round(w.distance * 100)}% apart</span>
            <span className="tw-diff muted">{w.differ.length ? w.differ.map((f) => `${f.label}: ${f.theirs}`).join(' · ') : `same in all ${w.compared} facts`}{w.unknown ? ` · ${w.unknown} unknown` : ''}</span>
            <a className="link tw-cmp" href={href(`trade/${encodeURIComponent(t.id)}`, { vs: x.id })}>Compare</a>
          </li>); })}
      </ol>
    </div>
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
      <GradeLine t={t} />
      <label className="chk"><input type="checkbox" checked={cur.reviewed} onChange={(e) => void testify([{ subject: t.id, field: 'reviewed', value: e.target.checked }], { text: e.target.checked ? 'Marked reviewed.' : 'Marked not reviewed.', back: [{ subject: t.id, field: 'reviewed', value: cur.reviewed }] })} /> Reviewed</label>
    </div>
  );
}

/** A blind grade, beside my own consistency; or where to give one. */
function GradeLine({ t }: { t: Trade }) {
  const snap = useApp((s) => s.snap)!, g = gradeOf(snap.notes, t.id), r = regradeOf(snap.notes, t.id);
  const cons = useMemo(() => consistency(snap.trades, snap.notes), [snap.trades, snap.notes]);
  if (!g) return <p className="muted small wide">Not graded blind. Blind grades are given from <a href={href('review', { grade: 'blind' })}>Review → Grade entries blind</a>, before the result is seen.</p>;
  return <p className="wide">Blind grade <span className="num">{g.grade}/5</span>{r && r.at > g.at ? <>, re-graded <span className="num">{r.grade}/5</span></> : null} <span className="muted small">· {consistencyText(cons)}</span></p>;
}
