/** LAB · What one thing do I try next? One behaviour against a control, on days a sealed seed chooses, with an answer that says how sure it is at any look. */
import { useEffect, useMemo, useState } from 'react';
import { armOn, blankProtocol, complyEntry, design, experiments, isOver, MAX_DAYS, MIN_DAYS, MIN_PAIRS, OUTCOMES, powerAt as powerOf, resultOf, revealEntry, running, tradingDaysAfter, type Experiment, type Outcome, type Result } from '../../shared/lab/lab';
import { href, useRoute } from '../router';
import { useApp } from '../state';
import { Head } from '../ui/chrome';
import { dateShort, pct } from '../ui/num';
import { EvidenceBar } from '../ui/viz';

export function Lab() {
  const snap = useApp((s) => s.snap)!, testify = useApp((s) => s.testify);
  const now = running(snap.notes, snap.today), all = useMemo(() => experiments(snap.notes), [snap]);
  // Today's arm is written the first time it is shown, so the record proves when I learned it.
  const reveal = now ? revealEntry(now, snap.today, snap.notes) : null;
  useEffect(() => { if (reveal) void testify([reveal]); }, [reveal?.subject]); // eslint-disable-line react-hooks/exhaustive-deps
  const past = all.filter((x) => x !== now && isOver(x, snap.today));
  return (
    <div className="page lab">
      <Head q="What one thing do I try next?" title={now ? now.p.title : 'Lab'} sub={now ? <>Day {Math.max(0, now.dates.filter((d) => d <= snap.today).length)} of {now.p.days} · started {dateShort(now.start)}</> : 'One behaviour, a control, days chosen at random, and an answer that says how sure it is.'} />
      {now ? <Running x={now} /> : <Designer />}
      {past.length ? (
        <section className="sec sec-past" aria-labelledby="lp-h">
          <h2 id="lp-h" className="label">Earlier experiments</h2>
          <ol className="lab-past">{past.map((x) => <PastRow key={x.id} x={x} />)}</ol>
        </section>
      ) : null}
    </div>
  );
}

function PastRow({ x }: { x: Experiment }) {
  const snap = useApp((s) => s.snap)!, r = useMemo(() => resultOf(x, snap.trades, snap.notes, snap.today), [x, snap]);
  return <li><h3>{x.p.title}</h3><p>{r.sentence}</p><p className="muted small">{x.stop ? `Stopped ${dateShort(new Date(x.stop.at).toISOString().slice(0, 10))}: ${x.stop.why}` : `Ran ${dateShort(x.start)} to ${dateShort(x.dates[x.dates.length - 1])}`}</p></li>;
}

function Running({ x }: { x: Experiment }) {
  const snap = useApp((s) => s.snap)!, r = useMemo(() => resultOf(x, snap.trades, snap.notes, snap.today), [x, snap]);
  const arm = armOn(x, snap.today), next = x.dates.find((d) => d > snap.today), O = OUTCOMES[x.p.outcome];
  return (
    <>
      <section className="sec sec-today-arm" aria-labelledby="la-h">
        <h2 id="la-h" className="label">Today</h2>
        {arm ? (
          <div className={`arm arm-${arm}`} data-arm={arm}>
            <p className="arm-word">{arm === 'do' ? 'Do it today' : 'As usual today'}</p>
            <p>{arm === 'do' ? x.p.behaviour : x.p.control}</p>
            {arm === 'do' && x.p.rule ? <p className="muted small">How I will know I did it: {x.p.rule}</p> : null}
          </div>
        ) : <p className="quiet">Not an experiment day.{next ? ` The next is ${dateShort(next)}; its arm is shown that morning, not before.` : ''}</p>}
      </section>
      <Answer r={r} unit={O.unit} />
      <Follow r={r} />
      <Days r={r} />
      <section className="sec sec-protocol" aria-labelledby="lpr-h">
        <h2 id="lpr-h" className="label">The protocol, sealed {dateShort(new Date(x.sealedAt).toISOString().slice(0, 10))}</h2>
        <dl className="kv">
          <div><dt>Do</dt><dd>{x.p.behaviour}</dd></div>
          <div><dt>Control</dt><dd>{x.p.control}</dd></div>
          <div><dt>Measured</dt><dd>{O.label}: {O.what}</dd></div>
          <div><dt>Days</dt><dd className="num">{x.p.days}, in {Math.floor(x.p.days / 2)} pairs</dd></div>
          <div><dt>Planned for</dt><dd>{O.unit === 'R' ? `${x.p.effect.toFixed(2)} R` : `${x.p.effect} ${O.unit}`} a day, found {pct(x.p.power)} of the time</dd></div>
        </dl>
        <p className="muted small">Within each pair of days the sealed seed chose which day is “do”. The answer counts every day by the arm it was given, followed or not. It is valid whenever I look and whenever I stop.</p>
        <Stop x={x} />
      </section>
    </>
  );
}

function Answer({ r, unit }: { r: Result; unit: string }) {
  return (
    <section className="sec sec-answer" aria-labelledby="ln-h">
      <h2 id="ln-h" className="label">The answer so far</h2>
      <p className="verdict lab-sentence">{r.sentence}</p>
      {r.pairs >= MIN_PAIRS ? <EvidenceBar est={r.est} iv={r.interval} n={r.pairs} level="PRE-REGISTERED" unit={unit} /> : null}
      <dl className="kv">
        <div><dt>Pairs measured</dt><dd className="num">{r.pairs} of {r.planned}</dd></div>
        {r.missingPairs ? <div><dt>Pairs not measurable</dt><dd>{r.missingPairs}, a day in each had a trade without a known stop</dd></div> : null}
        {r.lateReveal.length ? <div><dt>Arm seen after trading</dt><dd>{r.lateReveal.length} day{r.lateReveal.length === 1 ? '' : 's'}; the seed still chose them</dd></div> : null}
      </dl>
    </section>
  );
}

function Follow({ r }: { r: Result }) {
  const testify = useApp((s) => s.testify), ask = r.follow.unanswered.slice(-3).reverse();
  const rate = (f: { yes: number; of: number }) => (f.of ? `${f.yes} of ${f.of}` : 'not asked yet');
  return (
    <section className="sec sec-follow" aria-labelledby="lf-h">
      <h2 id="lf-h" className="label">Did I follow the day?</h2>
      <p>Do days followed: <span className="num">{rate(r.follow.do)}</span> · as-usual days kept as usual: <span className="num">{rate(r.follow.control)}</span>. Shown beside the answer, never mixed into it.</p>
      {ask.length ? (
        <ul className="lab-ask">
          {ask.map((date) => {
            const d = r.days.find((y) => y.date === date)!;
            return (
              <li key={date}>
                <span>{dateShort(date)}: the day said <strong>{d.arm === 'do' ? 'do it' : 'as usual'}</strong>.</span>
                <span className="row-start">
                  <button className="btn" onClick={() => void testify([complyEntry(r.x, date, true)])}>{d.arm === 'do' ? 'I did it' : 'I traded as usual'}</button>
                  <button className="btn ghost" onClick={() => void testify([complyEntry(r.x, date, false)])}>I did not</button>
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {r.follow.unanswered.length > ask.length ? <p className="muted small">{r.follow.unanswered.length - ask.length} earlier day{r.follow.unanswered.length - ask.length === 1 ? '' : 's'} not answered; the answer above does not need them.</p> : null}
    </section>
  );
}

function Days({ r }: { r: Result }) {
  const O = OUTCOMES[r.x.p.outcome];
  const show = (y: number | null) => (y === null ? '—' : O.unit === 'R' ? `${y < 0 ? '−' : y > 0 ? '+' : ''}${Math.abs(y).toFixed(2)}` : String(y));
  const seen = r.days.filter((d) => d.done);
  if (!seen.length) return null;
  return (
    <section className="sec sec-days" aria-labelledby="ld-h">
      <h2 id="ld-h" className="label">Each day so far</h2>
      <ol className="lab-days" aria-label={`${O.label} by day`}>
        {seen.map((d) => (
          <li key={d.date} className={`ld ld-${d.arm}`} data-arm={d.arm}>
            <span className="ld-date">{dateShort(d.date)}</span>
            <span className="ld-arm">{d.arm === 'do' ? 'do' : 'usual'}</span>
            {d.trades.length ? <a className="num" href={href('trades', { date: d.date })}>{show(d.y)}</a> : <span className="num">{show(d.y)}</span>}
            <span className="ld-f muted">{d.followed === null ? '' : d.followed ? 'followed' : 'not followed'}</span>
          </li>
        ))}
      </ol>
      <p className="muted small">{O.label} per day; days without trades count as zero{O.unit === 'R' ? ', and a day with a trade whose stop is unknown is shown as —' : ''}.</p>
    </section>
  );
}

function Stop({ x }: { x: Experiment }) {
  const testify = useApp((s) => s.testify), [why, setWhy] = useState('');
  return (
    <details className="lab-stop">
      <summary>Stop the experiment</summary>
      <p className="muted small">Stopping early is allowed: the answer stays honest at any stop. The reason is kept with it.</p>
      <textarea aria-label="Why I am stopping" value={why} onChange={(e) => setWhy(e.target.value)} rows={2} className="wide-in" />
      <button className="btn" disabled={!why.trim()} onClick={() => void testify([{ subject: `exp:${x.id}`, field: 'stop', value: why.trim() }])}>Stop it</button>
    </details>
  );
}

const seedOf = () => { const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map((b) => b.toString(16).padStart(2, '0')).join(''); };
const newId = () => seedOf().slice(0, 12).replace(/[^a-z0-9]/g, 'a');

function Designer() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d), testify = useApp((s) => s.testify), { q } = useRoute();
  const from = q.get('from'), claim = d?.claims.find((c) => c.key === from);
  const [p, setP] = useState(() => blankProtocol(from));
  const [effect, setEffect] = useState<number | null>(null), [days, setDays] = useState<number | null>(null), [err, setErr] = useState<string | null>(null);
  const plan = useMemo(() => design(p.outcome, snap.trades, snap.notes, snap.today, effect ?? undefined), [p.outcome, snap, effect]);
  const n = days ?? plan.days, O = OUTCOMES[p.outcome], start = tradingDaysAfter(snap.today, 1)[0];
  const power = useMemo(() => (plan.sdDay ? powerOf(n, plan.effect, plan.sdDay) : 0), [n, plan]);
  const set = <K extends keyof typeof p>(k: K, v: (typeof p)[K]) => { setP({ ...p, [k]: v }); setErr(null); };
  const seal = async () => {
    if (!p.title.trim() || !p.behaviour.trim() || !p.control.trim()) return setErr('Name it, and write both what I will do and what I do otherwise.');
    if (n < MIN_DAYS || n > MAX_DAYS || n % 2) return setErr(`Days must be an even number from ${MIN_DAYS} to ${MAX_DAYS}.`);
    const ok = await testify([{ subject: `exp:${newId()}`, field: 'protocol', value: { ...p, title: p.title.trim(), behaviour: p.behaviour.trim(), control: p.control.trim(), rule: p.rule.trim(), unit: 'day', days: n, power: Math.round(power * 100) / 100, effect: plan.effect, seed: seedOf() } }]);
    if (!ok) setErr('Not sealed.');
  };
  return (
    <section className="sec sec-design" aria-labelledby="dz-h">
      <h2 id="dz-h" className="label">Design one experiment</h2>
      {claim ? <p className="lab-from">From Review: <a href={href('review', { claim: claim.key })}>{claim.title}</a>. {claim.says}</p> : <p className="muted">Review names the one thing most worth testing. Or write my own.</p>}
      <div className="form">
        <label className="fld-row"><span className="fld-l">Name</span><input className="wide-in" value={p.title} onChange={(e) => set('title', e.target.value)} maxLength={120} placeholder="A pause after a loss" /></label>
        <label className="fld-row"><span className="fld-l">On do days I will</span><textarea className="wide-in" rows={2} value={p.behaviour} onChange={(e) => set('behaviour', e.target.value)} maxLength={400} /></label>
        <label className="fld-row"><span className="fld-l">On the other days</span><textarea className="wide-in" rows={2} value={p.control} onChange={(e) => set('control', e.target.value)} maxLength={400} /></label>
        <label className="fld-row"><span className="fld-l">How I will know I did it</span><input className="wide-in" value={p.rule} onChange={(e) => set('rule', e.target.value)} maxLength={140} /></label>
        <label className="fld-row"><span className="fld-l">Measured by</span>
          <select value={p.outcome} onChange={(e) => { set('outcome', e.target.value as Outcome); setEffect(null); setDays(null); }}>
            {(Object.keys(OUTCOMES) as Outcome[]).map((k) => <option key={k} value={k}>{OUTCOMES[k].label}</option>)}
          </select>
        </label>
        <label className="fld-row"><span className="fld-l">A change worth finding ({O.unit} a day)</span><input type="number" inputMode="decimal" step={O.unit === 'R' ? 0.05 : 0.1} min={0} value={plan.effect} onChange={(e) => { setEffect(Math.max(0, Number(e.target.value) || 0)); setDays(null); }} /></label>
        <label className="fld-row"><span className="fld-l">Trading days</span><input type="number" step={2} min={MIN_DAYS} max={MAX_DAYS} value={n} onChange={(e) => setDays(Number(e.target.value) || MIN_DAYS)} /></label>
      </div>
      <p className="lab-power">{plan.sdDay === null
        ? `Only ${plan.history} past days to judge the spread from, so how long it needs is a guess. It will still answer honestly, just perhaps “not sure yet”.`
        : <>Over my last {plan.history} trading days, {O.noun} varied by about <span className="num">{O.unit === 'R' ? `${plan.sdDay.toFixed(2)} R` : plan.sdDay.toFixed(1)}</span> from one day to the next. Over {n} trading days{n > 40 ? ` (about ${Math.round(n / 21)} months)` : ''}, a real change of {plan.effect} {O.unit} a day would be found about <span className="num">{pct(power)}</span> of the time{plan.reachable ? '' : '; finding it reliably needs a larger change or more than 250 days'}.</>}</p>
      <p className="muted small">Starts {start ? dateShort(start) : 'the next trading day'}. In each pair of days a seed decides which one is “do”; I learn it that morning. Once sealed, the protocol cannot be changed, only stopped.</p>
      {err ? <p className="err" role="alert">{err}</p> : null}
      <p className="row-start"><button className="btn primary" onClick={() => void seal()}>Seal and start</button></p>
    </section>
  );
}
