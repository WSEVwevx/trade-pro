/**
 * BLIND GRADING · Grade the decision to enter from what existed at the entry only: bars complete before it, the day's
 * plan, the stop and words written by then. Nothing after the entry is on the page — no exit, result, chart past the
 * entry or later words. Re-grading, weeks later, hides the date and the first grade too, so my consistency can be
 * measured against myself.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Trade } from '../../shared/journal/doc';
import { consistency, consistencyText, replayAt, toGrade, toRegrade, REGRADE_AFTER } from '../../shared/journal/story';
import { href, useRoute } from '../router';
import { useApp } from '../state';
import { Head, Skeleton } from '../ui/chrome';
import { dateLong, price, time } from '../ui/num';
import { FrameChart } from '../ui/replay';
import { FIELD, showValue, useDetail } from './trade';

const SCALE = ['', 'Should not have entered', 'Weak', 'Acceptable', 'Good', 'Exactly my plan'];

export function Grade() {
  const snap = useApp((s) => s.snap)!, { q } = useRoute(), again = q.get('grade') === 'again';
  const [ids] = useState(() => (again ? toRegrade(snap.trades, snap.notes, snap.now) : toGrade(snap.trades, snap.notes)).map((t) => t.id));
  const [i, setI] = useState(0), [done, setDone] = useState(0);
  const byId = useMemo(() => new Map(snap.trades.map((t) => [t.id, t])), [snap.trades]);
  const t = ids[i] ? byId.get(ids[i]) : undefined;
  const cons = consistency(snap.trades, snap.notes);
  return (
    <div className="page grade">
      <Head q="Skill, luck, or too early to tell?" title={again ? 'Re-grade, unlabelled' : 'Grade the entry, blind'}
        sub={t ? <>{again ? 'Graded at least two weeks ago; the date and the first grade are hidden.' : 'Only what existed at the entry is shown. The result stays hidden.'} · {consistencyText(cons)} · keys <kbd>1</kbd>–<kbd>5</kbd>, <kbd>Ctrl</kbd> <kbd>Enter</kbd> saves</> : null} />
      {t ? <section className="sec" aria-labelledby="g-n"><h2 id="g-n" className="label">{i + 1} of {ids.length}</h2><Card key={t.id} t={t} again={again} onSaved={() => { setDone((n) => n + 1); setI((k) => k + 1); }} onSkip={() => setI((k) => k + 1)} /></section> : (
        <section className="sec" aria-label="Done">
          <p className="quiet">{ids.length ? `Done: ${done} graded${ids.length - done ? `, ${ids.length - done} skipped` : ''}.` : again ? `Nothing to re-grade: a re-grade counts only ${Math.round(REGRADE_AFTER / 86_400_000)} days or more after the first grade.` : 'Every trade has a blind grade.'}</p>
          <p className="row-start"><a className="btn" href={href('review')}>Back to Review</a></p>
        </section>
      )}
    </div>
  );
}

function Card({ t, again, onSaved, onSkip }: { t: Trade; again: boolean; onSaved: () => void; onSkip: () => void }) {
  const testify = useApp((s) => s.testify), det = useDetail(t);
  const [grade, setGrade] = useState(0), [why, setWhy] = useState(''), [err, setErr] = useState<string | null>(null);
  const opened = useRef(Date.now()), first = useRef<HTMLDivElement>(null);
  // Everything shown is this one frame at the entry; nothing else about the trade is read.
  const f = useMemo(() => (det ? replayAt({ t, bars: det.bars, fills: det.fills, history: det.history }, t.entryTime) : null), [det, t]);
  useEffect(() => { first.current?.focus(); }, []);
  const save = async () => {
    if (!grade) return setErr('Pick a grade from 1 to 5.');
    const r = await testify([{ subject: `grade:${t.id}`, field: again ? 'again' : 'blind', value: { grade, stage: again ? 'regrade' : 'entry', ms: Date.now() - opened.current, why: why.trim(), seen: 'entry' } }]);
    if (r) onSaved(); else setErr('Not saved.');
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); return; }
    if ((e.target as HTMLElement).tagName === 'TEXTAREA') return;
    if (/^[1-5]$/.test(e.key)) { e.preventDefault(); setGrade(Number(e.key)); setErr(null); }
  };
  const entryQty = f ? f.fills.reduce((q, x) => q + x.qty, 0) : 0;
  const plan = f?.levels.filter((l) => l.from === 'plan') ?? [];
  return (
    <div className="blind" onKeyDown={onKey} data-entry={t.entryTime} data-trade={t.id}>
      <p className="blind-head"><strong>{t.symbol} {t.side > 0 ? 'long' : 'short'} <span className="num">{entryQty || ''}</span></strong> · {again ? null : <>{dateLong(t.tradingDate)} · </>}entered <span className="num">{time(t.entryTime)}</span> ET at <span className="num">{f?.fills[0] ? price(f.fills[0].price) : '…'}</span>{f?.stop != null ? <> · stop <span className="num">{price(f.stop)}</span></> : ' · no stop known at entry'}{f?.target != null ? <> · target <span className="num">{price(f.target)}</span></> : null}</p>
      {!det || !f ? <Skeleton lines={4} /> : f.bars.length >= 3 ? <FrameChart f={f} label="The market up to the entry" /> : <p className="quiet">No bars before the entry.</p>}
      {plan.length ? <p className="muted">Plan levels written before the entry: {plan.map((l) => `${l.name} ${price(l.price)}`).join(' · ')}</p> : null}
      {f?.words.length ? <ul className="blind-words">{f.words.map((w) => <li key={w.id}><span className="muted num">{time(w.at)}</span> {FIELD[w.field] ?? w.field}: {showValue(w.field, w.value)}</li>)}</ul> : <p className="muted">Nothing was written about this trade before the entry.</p>}
      <div className="g-scale" role="radiogroup" aria-label="Grade of the decision to enter" tabIndex={-1} ref={first}>
        {[1, 2, 3, 4, 5].map((g) => <button key={g} type="button" role="radio" aria-checked={grade === g} className="chip-t" onClick={() => { setGrade(g); setErr(null); }}><span className="num">{g}</span> {SCALE[g]}</button>)}
      </div>
      <label className="fld">Why, in a line (optional)<textarea rows={2} value={why} onChange={(e) => setWhy(e.target.value)} /></label>
      {err ? <p className="warn-t" role="alert">{err}</p> : null}
      <div className="q-bar"><button type="button" className="btn" onClick={onSkip}>Skip</button><a className="link" href={href('review')}>Stop</a><button type="button" className="btn primary" onClick={() => void save()}>Save grade</button></div>
    </div>
  );
}
