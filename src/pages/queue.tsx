/**
 * REVIEW QUEUE · One trade at a time: setup, reason, mistake, feeling, note, next. Built for the keyboard (Tab moves,
 * Space picks, Ctrl+Enter saves and moves on) and for one thumb on a phone (the save bar sits at the bottom).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { FEELINGS, mistakeWords, reviewQueue } from '../../shared/journal/capture';
import { note, solidR, type NewEntry, type Trade } from '../../shared/journal/doc';
import { go, href, useRoute } from '../router';
import { useApp } from '../state';
import { Head } from '../ui/chrome';
import { dateShort, Money, R, time } from '../ui/num';
import { Fingerprint, fingerprintText } from '../ui/viz';

export function Queue() {
  const snap = useApp((s) => s.snap)!, { q } = useRoute(), scope = q.get('scope') === 'all' ? 'all' : 'recent';
  // The queue is fixed when it opens, so a trade I just reviewed does not shift the count under me.
  const [ids] = useState(() => reviewQueue(snap.trades, snap.notes, snap.today, scope).map((t) => t.id));
  const [i, setI] = useState(0), [done, setDone] = useState(0);
  const byId = useMemo(() => new Map(snap.trades.map((t) => [t.id, t])), [snap.trades]);
  const t = ids[i] ? byId.get(ids[i]) ?? null : null;
  const next = () => setI((k) => k + 1);
  return (
    <div className="page queue">
      <Head q="What did I really do?" title="One trade at a time" sub={t ? <>{ids.length} not reviewed{scope === 'recent' ? ' from the last 30 days' : ''}, oldest first · <kbd>Ctrl</kbd> <kbd>Enter</kbd> saves and moves on</> : null} />
      {t ? <section className="sec" aria-labelledby="q-n"><h2 id="q-n" className="label">Trade {i + 1} of {ids.length}</h2><Card key={t.id} t={t} onSaved={() => { setDone((n) => n + 1); next(); }} onSkip={next} /></section>
        : (
          <section className="sec" aria-label="Done">
            <p className="quiet">{ids.length ? `Done: ${done} reviewed${ids.length - done ? `, ${ids.length - done} skipped` : ''}.` : 'Nothing to review.'}</p>
            <p className="row-start"><a className="btn" href={href('inbox')}>Back to the inbox</a>{scope === 'recent' ? <a className="link" href={href('inbox', { review: '1', scope: 'all' })}>Older trades too</a> : null}</p>
          </section>
        )}
    </div>
  );
}

function Card({ t, onSaved, onSkip }: { t: Trade; onSaved: () => void; onSkip: () => void }) {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, testify = useApp((s) => s.testify), privacy = useApp((s) => s.privacy);
  const cur = (f: string, dflt: unknown) => note(snap.notes, t.id, f, dflt as never);
  const [setup, setSetup] = useState<string>(cur('setup', '') as string), [reason, setReason] = useState<string>(cur('reason', '') as string);
  const [mistake, setMistake] = useState<string[]>((cur('mistake', []) as string[]) ?? []), [emotion, setEmotion] = useState<string>(cur('emotion', '') as string);
  const [notes, setNotes] = useState<string>(cur('notes', '') as string), [nextTime, setNext] = useState<string>(cur('next', '') as string);
  const words = useMemo(() => [...new Set([...mistakeWords(snap.notes), ...mistake])], [snap.notes]); // eslint-disable-line react-hooks/exhaustive-deps
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus(); }, []);
  const save = async () => {
    const want: [string, unknown][] = [['setup', setup.trim()], ['reason', reason.trim()], ['mistake', mistake], ['emotion', emotion], ['notes', notes.trim()], ['next', nextTime.trim()]];
    const was = (f: string) => cur(f, f === 'mistake' ? [] : '');
    const changed = want.filter(([f, v]) => JSON.stringify(v) !== JSON.stringify(was(f)));
    const list: NewEntry[] = [...changed.map(([field, value]) => ({ subject: t.id, field, value })), { subject: t.id, field: 'reviewed', value: true }];
    const back: NewEntry[] = [...changed.map(([field]) => ({ subject: t.id, field, value: was(field) })), { subject: t.id, field: 'reviewed', value: false }];
    if (await testify(list, { text: `${t.symbol} ${dateShort(t.tradingDate)} reviewed.`, back })) onSaved();
  };
  const toggle = (w: string) => setMistake((m) => (m.includes(w) ? m.filter((x) => x !== w) : [...m, w]));
  const r = solidR(t);
  return (
    <form className="card-q" aria-label={`Review of ${fingerprintText(t)}`} onSubmit={(e) => { e.preventDefault(); void save(); }}
      onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); } }}>
      <header className="q-head">
        <Fingerprint t={t} size={32} />
        <div>
          <p className="q-what"><a href={href(`trade/${encodeURIComponent(t.id)}`)}>{t.symbol} {t.side > 0 ? 'long' : 'short'} <span className="num">{t.qty}</span></a> · {dateShort(t.tradingDate)} <span className="num">{time(t.entryTime)}–{time(t.exitTime)}</span></p>
          <p className="q-res"><R v={r} /> {privacy ? null : <Money v={t.net} digits={2} />}{r === null ? <span className="muted"> · no known stop</span> : null}</p>
        </div>
      </header>
      <label className="fld">Setup<input ref={first} list="q-setups" value={setup} onChange={(e) => setSetup(e.target.value)} placeholder="The name you trade it by" /></label>
      <datalist id="q-setups">{d.setups.map((s) => <option key={s} value={s} />)}</datalist>
      <label className="fld">Why I took it<textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <fieldset className="chips">
        <legend>Mistake</legend>
        <Chips label="Mistake" items={words} on={(w) => mistake.includes(w)} pick={toggle} />
      </fieldset>
      <fieldset className="chips">
        <legend>How I felt</legend>
        <Chips label="How I felt" items={[...FEELINGS]} on={(w) => emotion === w} pick={(w) => setEmotion(emotion === w ? '' : w)} />
      </fieldset>
      <label className="fld">Note<textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What I saw, what I did." /></label>
      <label className="fld">Next time<input value={nextTime} onChange={(e) => setNext(e.target.value)} placeholder="One thing, in a few words" /></label>
      <div className="q-bar">
        <button type="button" className="btn" onClick={onSkip}>Skip</button>
        <button type="button" className="btn ghost" onClick={() => go('inbox')}>Stop</button>
        <button className="btn primary">Save and next</button>
      </div>
    </form>
  );
}

/** One Tab stop per group; arrows move inside it, Space or Enter picks (the toolbar pattern). */
function Chips({ label, items, on, pick }: { label: string; items: string[]; on: (w: string) => boolean; pick: (w: string) => void }) {
  const [at, setAt] = useState(0), refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (k: number) => { const n = (k + items.length) % items.length; setAt(n); refs.current[n]?.focus(); };
  return (
    <div role="toolbar" aria-label={label} className="chip-row" onKeyDown={(e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); move(at + 1); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); move(at - 1); }
      else if (e.key === 'Home') { e.preventDefault(); move(0); } else if (e.key === 'End') { e.preventDefault(); move(items.length - 1); }
    }}>
      {items.map((w, i) => <button type="button" key={w} ref={(el) => { refs.current[i] = el; }} tabIndex={i === at ? 0 : -1} className="chip-t" aria-pressed={on(w)} onFocus={() => setAt(i)} onClick={() => pick(w)}>{w}</button>)}
    </div>
  );
}
