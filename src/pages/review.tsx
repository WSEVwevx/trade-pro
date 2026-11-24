/** REVIEW · Skill, luck, or too early to tell? One verdict, the fog it sits in, and each check with the evidence against it. */
import { useCallback, useMemo } from 'react';
import { note, solidR, type Trade } from '../../shared/journal/doc';
import type { Claim } from '../../shared/journal/review';
import { go, href, useRoute } from '../router';
import { useApp } from '../state';
import { Head } from '../ui/chrome';
import { pct, R, rText } from '../ui/num';
import { DecisionMap, EvidenceBar, Fog, YearStrip } from '../ui/viz';
import { consistency, consistencyText, toGrade, toRegrade } from '../../shared/journal/story';
import { Grade } from './grade';
import { Comparisons, Mirror, ReviewNav } from './mirror';

export function Review() {
  const { q } = useRoute();
  const v = q.get('view');
  return q.get('grade') ? <Grade /> : v === 'mirror' ? <Mirror /> : v === 'compare' ? <Comparisons /> : <Verdict />;
}

/** Blind grades: how many entries wait, and how consistent my re-grades are with my first grades. */
function Grades() {
  const snap = useApp((s) => s.snap)!;
  const n = useMemo(() => ({ todo: toGrade(snap.trades, snap.notes).length, again: toRegrade(snap.trades, snap.notes, snap.now).length, cons: consistency(snap.trades, snap.notes) }), [snap]);
  return (
    <div className="grades">
      <p>Entries are graded from what was known at the moment of entry, with the result hidden; weeks later they are graded again without labels. My grades are used only beside this: {consistencyText(n.cons)}.</p>
      <p className="row-start">
        {n.todo ? <a className="btn" href={href('review', { grade: 'blind' })}>Grade {n.todo} entr{n.todo === 1 ? 'y' : 'ies'} blind</a> : <span className="muted">Every entry has a blind grade.</span>}
        {n.again ? <a className="btn" href={href('review', { grade: 'again' })}>Re-grade {n.again}, unlabelled</a> : <span className="muted">Nothing to re-grade yet (two weeks after a first grade).</span>}
      </p>
    </div>
  );
}

function Verdict() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, { q } = useRoute();
  const v = d.verdict, focus = q.get('claim');
  const rs = useMemo(() => snap.trades.filter((t) => solidR(t) !== null).sort((a, b) => a.entryTime - b.entryTime).map((t) => solidR(t)!), [snap]);
  const setupOf = useCallback((t: Trade) => note(snap.notes, t.id, 'setup', ''), [snap]);
  const found = d.claims.filter((c) => c.state === 'found'), quiet = d.claims.filter((c) => c.state !== 'found' && c.state !== 'held');
  const next = d.suggest ? found.find((c) => c.key !== 'edge' && c.key !== 'harm') : undefined, held = d.claims.filter((c) => c.state === 'held');
  const word = v.state === 'skill' ? 'Skill, so far' : v.state === 'harm' ? 'A real loss, so far' : v.state === 'no-data' ? 'Nothing to judge yet' : 'Too early to tell';
  return (
    <div className="page review">
      <Head q="Skill, luck, or too early to tell?" title={word} right={<ReviewNav />} sub={<>{v.n} trades with a known stop over {v.days} days · record {d.complete.score}% complete{d.complete.limit === 'none' ? ` · ${held.length ? `${held.length} finding${held.length === 1 ? '' : 's'} held back` : 'findings held back'} until the record is at least 50% complete` : d.complete.limit === 'cautious' ? ' · findings shown with the gap in the record named against them' : ''}</>} />

      <section className="sec sec-verdict" aria-label="Verdict">
        <p className="verdict">{v.sentence.replace(/^Too early to tell\. /, '')}</p>
        {v.meanR !== null ? <EvidenceBar est={v.meanR} iv={v.interval} n={v.n} level="PRE-REGISTERED" /> : null}
        <dl className="kv verdict-kv">
          <div><dt>Mean R a trade</dt><dd><R v={v.meanR} /></dd></div>
          <div><dt>Without the best three</dt><dd><R v={v.withoutBest3} /></dd></div>
          <div><dt>95% range</dt><dd className="num">{v.interval ? `${rText(v.interval.lo)} to ${rText(v.interval.hi)}` : '—'}</dd></div>
          {v.more !== null ? <div><dt>Trades to know</dt><dd>about <span className="num">{v.more.toLocaleString('en-US')}</span> more</dd></div> : null}
        </dl>
      </section>

      <section className="sec sec-grades" aria-labelledby="gr-h">
        <h2 id="gr-h" className="label">My own judgement</h2>
        <Grades />
      </section>

      <section className="sec sec-fog" aria-labelledby="fog-h">
        <h2 id="fog-h" className="label">Total R, inside the fog of luck</h2>
        <Fog rs={rs} />
      </section>

      <section className="sec sec-claims" aria-labelledby="cl-h">
        <h2 id="cl-h" className="label">What the checks found</h2>
        {found.length ? <ol className="claims">{found.map((c) => <ClaimRow key={c.key} c={c} open={focus === c.key} />)}</ol> : <p className="quiet">Nothing found yet. That is an answer: see how strong each check is below.</p>}
        {held.length ? <ol className="claims held-list" aria-label="Held back">{held.map((c) => <ClaimRow key={c.key} c={c} open={focus === c.key} />)}</ol> : null}
        <details className="silence" open={!!focus && quiet.some((c) => c.key === focus)}>
          <summary>Checks that found nothing ({quiet.length}), and how strong each one is</summary>
          <ol className="claims quiet-list">{quiet.map((c) => <ClaimRow key={c.key} c={c} open={focus === c.key} />)}</ol>
        </details>
      </section>

      <section className="sec sec-next" aria-labelledby="nx-h">
        <h2 id="nx-h" className="label">One thing to try next</h2>
        {next ? <p className="next">{next.title}: {next.says} <a href={href('lab', { from: next.key })}>Design an experiment</a></p> : !d.suggest ? <p className="quiet">No suggestion while the record is {d.complete.score}% complete. Filling the gaps comes first: see the inbox.</p> : <p className="quiet">Nothing stands out strongly enough to test. Keep the record complete.</p>}
      </section>

      <section className="sec sec-map" aria-labelledby="dm-h">
        <h2 id="dm-h" className="label">Setups by time of day <span className="lvl lvl-exploratory">Exploratory</span></h2>
        <DecisionMap trades={snap.trades} setupOf={setupOf} onPick={(s, session) => go('trades', { setup: s, session })} />
        <p className="muted small">Mean R per trade; fainter cells stand on fewer trades. Looking at many cells finds patterns by chance; a cell is a question, not an answer.</p>
      </section>

      <section className="sec sec-year" aria-labelledby="yr-h">
        <h2 id="yr-h" className="label">The year</h2>
        <YearStrip days={d.days} onPick={(date) => go('trades', { date })} />
      </section>

      <section className="sec sec-complete" aria-labelledby="cp-h">
        <h2 id="cp-h" className="label">How complete the record is</h2>
        <ul className="parts">{d.complete.parts.map((p) => <li key={p.label}><span>{p.label}</span><span className="meter" style={{ ['--v' as string]: String(p.of ? p.have / p.of : 1) }} aria-hidden="true" /><span className="num">{p.have}/{p.of}</span></li>)}</ul>
      </section>
    </div>
  );
}

function ClaimRow({ c, open }: { c: Claim; open: boolean }) {
  return (
    <li className={`claim ${c.state}`} id={`claim-${c.key}`} data-open={open || undefined}>
      <div className="cl-head"><h3>{c.title}</h3><span className="cl-q muted">{c.question}</span></div>
      <p className="cl-says">{c.says}</p>
      {c.state !== 'too-early' && c.effect !== null ? <EvidenceBar est={c.effect} iv={c.interval} n={c.n} level={c.level} unit={c.unit} /> : null}
      <dl className="cl-ev">
        <div><dt>For</dt><dd>{c.for}</dd></div>
        <div><dt>Against</dt><dd>{c.against}</dd></div>
        {c.power !== null && c.state !== 'found' ? <div><dt>Strength</dt><dd>finds a typical case {pct(c.power)} of the time at n {c.n}</dd></div> : null}
      </dl>
      {c.ids.length ? <a className="cl-ids" href={href('trades', { claim: c.key })}>The {c.ids.length} trades behind it</a> : null}
    </li>
  );
}
