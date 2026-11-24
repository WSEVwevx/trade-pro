/** LETTERS · What did I really do, week by week? Letters written by rules from the record, and questions answered from it. */
import { useEffect, useMemo, useState } from 'react';
import { answer, EXAMPLES, type Answer } from '../../shared/coach/ask';
import { letterOf, letterText, periods, type Letter, type Line } from '../../shared/coach/letter';
import { resultOf, running } from '../../shared/lab/lab';
import { note } from '../../shared/journal/doc';
import { href, useRoute, go } from '../router';
import { useApp } from '../state';
import { Head } from '../ui/chrome';

/** What Review and the Lab currently say, for the letters' last section and the coach's pointers. */
function useExtra() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!;
  return useMemo(() => {
    const nx = d.suggest ? d.claims.find((c) => c.state === 'found' && c.key !== 'edge' && c.key !== 'harm') : undefined;
    const x = running(snap.notes, snap.today);
    return { verdict: d.verdict.sentence, next: nx ? `Review names one thing worth testing: ${nx.title.toLowerCase()}. ${nx.says}` : null, lab: x ? `The experiment “${x.p.title}”: ${resultOf(x, snap.trades, snap.notes, snap.today).sentence}` : null };
  }, [snap, d]);
}

export function Letters() {
  const snap = useApp((s) => s.snap)!, { q } = useRoute(), extra = useExtra();
  const list = useMemo(() => periods(snap.trades, snap.today), [snap]);
  const pick = q.get('l'), weeks = list.filter((p) => p.kind === 'week'), months = list.filter((p) => p.kind === 'month');
  const keyOf = (p: { kind: string; from: string; to: string }) => `${p.kind}:${p.from}`;
  const cur = list.find((p) => keyOf(p) === pick) ?? weeks.find((p) => p.to < snap.today) ?? weeks[0];
  const letter = useMemo(() => (cur ? letterOf(cur.kind, cur.from, cur.to, snap.trades, snap.notes, snap.today, extra) : null), [cur, snap, extra]);
  const unread = (p: { kind: 'week' | 'month'; from: string; to: string }) => p.to < snap.today && !note(snap.notes, letterOf(p.kind, p.from, p.to, [], {}, snap.today).subject, 'read', false);
  return (
    <div className="page letters">
      <Head q="What did I really do, week by week?" title="Letters" sub="Written by rules from the record alone, on this computer. Nothing leaves it." />
      <Ask extra={extra} />
      <div className="lt-wrap">
        <nav className="lt-list" aria-label="Letters">
          <h2 className="label">Weeks</h2>
          <ol>{weeks.map((p) => <PeriodLink key={keyOf(p)} k={keyOf(p)} on={p === cur} unread={unread(p)} text={`Week of ${short(p.from)}${p.to >= snap.today ? ', so far' : ''}`} />)}</ol>
          <h2 className="label">Months</h2>
          <ol>{months.map((p) => <PeriodLink key={keyOf(p)} k={keyOf(p)} on={p === cur} unread={unread(p)} text={`${MONTH[Number(p.from.slice(5, 7)) - 1]} ${p.from.slice(0, 4)}${p.to >= snap.today ? ', so far' : ''}`} />)}</ol>
        </nav>
        {letter ? <LetterView key={letter.subject} l={letter} /> : <p className="quiet">No letters yet: they start with the first trade.</p>}
      </div>
    </div>
  );
}
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const short = (d: string) => `${MONTH[Number(d.slice(5, 7)) - 1].slice(0, 3)} ${Number(d.slice(8))}`;

function PeriodLink({ k, on, unread, text }: { k: string; on: boolean; unread: boolean; text: string }) {
  return <li><a href={href('letters', { l: k })} aria-current={on ? 'page' : undefined} className={unread ? 'unread' : undefined}>{text}{unread ? <span className="sr-only"> (unread)</span> : null}</a></li>;
}

function Lines({ xs }: { xs: Line[] }) {
  return <ul className="lt-lines">{xs.map((x, i) => <li key={i}>{x.text}{x.ids?.length ? <> <a className="lt-ids" href={href('trades', { ids: x.ids.slice(0, 400).join(',') })}>the {x.ids.length === 1 ? 'trade' : `${x.ids.length} trades`}</a></> : null}</li>)}</ul>;
}

function LetterView({ l }: { l: Letter }) {
  const snap = useApp((s) => s.snap)!, testify = useApp((s) => s.testify), source = useApp((s) => s.source);
  const read = note(snap.notes, l.subject, 'read', false), saved = note(snap.notes, l.subject, 'reply', '');
  const [reply, setReply] = useState(saved), [model, setModel] = useState<string | null>(null), [plain, setPlain] = useState<{ text: string; model: string } | { reason: string } | null>(null), [busy, setBusy] = useState(false);
  // Marked read once it has been open for a moment, not when a list is flicked through.
  useEffect(() => { if (!l.complete || read) return; const t = setTimeout(() => void testify([{ subject: l.subject, field: 'read', value: true }]), 1500); return () => clearTimeout(t); }, [l.subject]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { let on = true; source.model().then((m) => on && setModel(m)).catch(() => null); return () => { on = false; }; }, [source]);
  const reword = async () => { setBusy(true); const r = await source.rephrase(letterText(l)); setBusy(false); setPlain(r.ok ? { text: r.text, model: r.model } : { reason: r.reason }); };
  return (
    <article className="letter" aria-labelledby="lt-h">
      <h2 id="lt-h" className="lt-title">{l.title}{l.complete ? '' : <span className="muted"> · so far</span>}</h2>
      <section aria-labelledby="lt-did"><h3 id="lt-did" className="label">What I did</h3><Lines xs={l.did} /></section>
      <section aria-labelledby="lt-luck"><h3 id="lt-luck" className="label">Skill, luck, or too early to tell</h3><Lines xs={l.luck} /><p className="muted small"><a href={href('review')}>Review</a> weighs the whole record.</p></section>
      <section aria-labelledby="lt-next"><h3 id="lt-next" className="label">One thing to try next</h3><Lines xs={l.next} /></section>
      {l.words.length ? <section aria-labelledby="lt-words"><h3 id="lt-words" className="label">In my own words</h3><Lines xs={l.words} /></section> : null}
      {model ? (
        <section aria-labelledby="lt-plain">
          <h3 id="lt-plain" className="label">In plainer words</h3>
          {plain && 'text' in plain ? <><p className="lt-plain">{plain.text}</p><p className="muted small">Reworded by {plain.model} on this computer; every number was checked against the letter above.</p></> : plain ? <p className="muted">{plain.reason}</p> : <button className="btn" disabled={busy} onClick={() => void reword()}>{busy ? 'Rewording…' : `Reword with ${model}`}</button>}
        </section>
      ) : null}
      <section aria-labelledby="lt-reply">
        <h3 id="lt-reply" className="label">A reply to myself</h3>
        <textarea className="wide-in" rows={3} aria-label="My reply" value={reply} onChange={(e) => setReply(e.target.value)} maxLength={4000} />
        <p className="row-start"><button className="btn" disabled={reply.trim() === saved.trim()} onClick={() => void testify([{ subject: l.subject, field: 'reply', value: reply.trim() }])}>Keep the reply</button>{saved ? <span className="muted small">Kept; every version is in the record.</span> : null}</p>
      </section>
    </article>
  );
}

function Ask({ extra }: { extra: ReturnType<typeof useExtra> }) {
  const snap = useApp((s) => s.snap)!, [text, setText] = useState(''), [a, setA] = useState<Answer | null>(null), [asked, setAsked] = useState('');
  const ask = (q: string) => { const v = q.trim(); if (!v) return; setAsked(v); setA(answer(v, snap.trades, snap.notes, snap.today, extra)); };
  return (
    <section className="sec sec-ask" aria-labelledby="ask-h">
      <h2 id="ask-h" className="label">Ask the record</h2>
      <form className="ask-form" onSubmit={(e) => { e.preventDefault(); ask(text); }}>
        <input className="wide-in" aria-label="A question about my trades" placeholder="How many trades did I take last week?" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} />
        <button className="btn primary" type="submit">Ask</button>
      </form>
      {!a ? <p className="ask-ex">{EXAMPLES.slice(0, 4).map((x) => <button key={x} type="button" className="btn ghost" onClick={() => { setText(x); ask(x); }}>{x}</button>)}</p> : (
        <div className={`ask-a ask-${a.kind}`} role="status" aria-live="polite">
          <p className="ask-q muted small">“{asked}” · read as {a.read}</p>
          <p className="ask-text">{a.text}</p>
          {a.ids.length && a.link ? <p><a href={href(a.link.section, a.link.q)}>{a.ids.length === 1 ? 'Open the trade' : `The ${a.ids.length} trades behind it`}</a></p> : a.link && a.kind === 'pointer' ? <p><button className="btn ghost" onClick={() => go(a.link!.section)}>Open {a.link.section === 'lab' ? 'the Lab' : 'Review'}</button></p> : null}
          <p className="muted small">Answered by rules from the record alone. Not advice.</p>
        </div>
      )}
    </section>
  );
}
