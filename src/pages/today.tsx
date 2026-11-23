/** TODAY · What did I really do? The session as it happened, my plan as it was written, and what is still open. */
import { useEffect, useMemo, useState } from 'react';
import { note, solidR, type Notes, type Trade } from '../../shared/journal/doc';
import { daySchedule } from '../../shared/journal/spec';
import { INSTRUMENTS, type Bar } from '../../shared/types';
import { href } from '../router';
import { useApp } from '../state';
import { Head } from '../ui/chrome';
import { InboxList } from './inbox';
import { dateLong, dateShort, dur, Money, N, price, R, rText, signClass, time } from '../ui/num';
import { missedOf } from '../../shared/journal/capture';
import { Fingerprint, SessionRibbon } from '../ui/viz';
import { armOn, revealEntry, running } from '../../shared/lab/lab';

interface Plan { bias?: string; levels?: { name: string; price: number | null }[]; scenarios?: { if: string; then: string; setup: string }[]; experiment?: string }

export function Today() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, source = useApp((s) => s.source);
  const date = snap.today, trades = useMemo(() => snap.trades.filter((t) => t.tradingDate === date), [snap, date]);
  const main = trades[0]?.symbol ?? 'NQ';
  const [bars, setBars] = useState<Bar[]>([]);
  useEffect(() => { let on = true; source.day(main, date).then((b) => on && setBars(b)).catch(() => on && setBars([])); return () => { on = false; }; }, [source, main, date]);
  const plan = note<Plan | null>(snap.notes, `day:${date}`, 'plan', null), planCell = snap.notes[`day:${date}`]?.plan;
  const lock = daySchedule(date).rth?.open ?? null, late = planCell && lock && planCell.at > lock;
  const net = trades.reduce((a, t) => a + t.net, 0), rs = trades.map(solidR).filter((x): x is number => x !== null), rSum = rs.reduce((a, b) => a + b, 0);
  const reviewed = trades.filter((t) => note(snap.notes, t.id, 'reviewed', false)).length;
  const lim = d.settings.limits, losses = streakOfLosses(trades);
  const over = (lim.maxLossDay > 0 && -net >= lim.maxLossDay) || (lim.lossesInRow > 0 && losses >= lim.lossesInRow) || (lim.maxTrades > 0 && trades.length > lim.maxTrades);
  const week = d.days.slice(-10);
  const sch = daySchedule(date), missed = missedOf(snap.notes).filter((m) => m.date === date);
  const testify = useApp((s) => s.testify), exp = running(snap.notes, date), arm = exp ? armOn(exp, date) : null, reveal = exp ? revealEntry(exp, date, snap.notes) : null;
  // Today's arm is written the first time it is shown, so the record proves when I learned it.
  useEffect(() => { if (reveal) void testify([reveal]); }, [reveal?.subject]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="page today">
      <Head q="What did I really do?" title={dateLong(date)}
        sub={<>{sch.rth ? 'Regular hours 09:30 to 16:00 ET' : 'No regular session'}{' · '}{planCell ? <>plan written {time(planCell.at)}{late ? ' (after the open)' : ', locked at the open'}</> : 'no plan written'}</>} />

      {over ? (
        <aside className="sec calm" role="note">
          <p>You are past a limit you set for yourself{lim.maxLossDay > 0 && -net >= lim.maxLossDay ? ' (the daily loss)' : losses >= lim.lossesInRow ? ` (${losses} losses in a row)` : ' (the number of trades)'}. Nothing here needs doing now. The journal will keep until you come back to it.</p>
        </aside>
      ) : null}

      <section className="sec sec-figures" aria-label="The day in numbers">
        <dl className="figures">
          <div className="fig hero"><dt>Net</dt><dd><Money v={net} /></dd></div>
          <div className="fig"><dt>R from known stops</dt><dd>{rs.length ? <R v={rSum} /> : <span className="num none">—</span>}<small className="num">{rs.length} of {trades.length}</small></dd></div>
          <div className="fig"><dt>Trades</dt><dd><N v={trades.length} />{lim.maxTrades ? <small className="num">limit {lim.maxTrades}</small> : null}</dd></div>
          <div className="fig"><dt>Reviewed</dt><dd><span className="num">{reviewed}/{trades.length}</span></dd></div>
        </dl>
      </section>

      {/* Silence when past a limit: nothing here needs doing now. */}
      {!over && d.inbox.length ? (
        <section className="sec sec-inbox" aria-labelledby="ib-h">
          <h2 id="ib-h" className="label">Needs you</h2>
          <InboxList items={d.inbox.slice(0, 3)} />
          {d.inbox.length > 3 ? <p><a href={href('inbox')}>All {d.inbox.length} in the inbox</a></p> : null}
        </section>
      ) : null}

      <section className="sec sec-ribbon" aria-labelledby="rb-h">
        <h2 id="rb-h" className="label">The session</h2>
        <SessionRibbon date={date} trades={trades} bars={bars} root={INSTRUMENTS[main].root} planAt={planCell?.at ?? null} />
        <p className="legend"><span className="lg lg-plan" />plan written <span className="lg lg-lock" />regular open (plan locks) <span className="lg lg-news" />scheduled news {bars.length ? <span className="muted">· {INSTRUMENTS[main].root} minute bars{INSTRUMENTS[main].micro ? ' (proxy)' : ''}; other contracts shown as blocks</span> : <span className="muted">· no bars imported for this day</span>}</p>
      </section>

      <section className="sec sec-trades" aria-labelledby="tr-h">
        <h2 id="tr-h" className="label">Trades</h2>
        {trades.length ? (
          <ol className="tlist">
            {trades.map((t) => <TradeLine key={t.id} t={t} reviewed={note(snap.notes, t.id, 'reviewed', false)} setup={note(snap.notes, t.id, 'setup', '')} before={saidBefore(snap.notes, t)} />)}
          </ol>
        ) : <p className="quiet">No trades on this day.{source.kind === 'live' ? ' Fills arrive when you import a statement.' : ''}</p>}
      </section>

      {missed.length ? (
        <section className="sec sec-missed" aria-labelledby="ms-h">
          <h2 id="ms-h" className="label">Seen, not taken</h2>
          <ol className="tlist missed">
            {missed.map((m) => <li key={m.id} className="tl"><span className="tl-time num">{time(m.t)}</span><span className="tl-what">{m.symbol} {m.side > 0 ? 'long' : 'short'}{m.entry !== null ? <> at <span className="num">{price(m.entry)}</span></> : null}{m.setup ? ` · ${m.setup}` : ''}</span><span className="tl-setup muted">{m.why || 'no reason written'}{m.written - m.t > 30 * 60_000 ? ` · written ${dur(m.written - m.t)} later` : ''}</span></li>)}
          </ol>
        </section>
      ) : null}

      <section className="sec sec-plan" aria-labelledby="pl-h">
        <h2 id="pl-h" className="label">The plan, as written</h2>
        {plan ? (
          <div className="plan">
            <p className="plan-bias">Bias <strong>{plan.bias || 'none'}</strong>{plan.levels?.length ? <> · levels {plan.levels.map((l, i) => <span key={i} className="lvl-p"><span>{l.name}</span> <span className="num">{l.price?.toFixed(2) ?? '—'}</span></span>)}</> : null}</p>
            {plan.scenarios?.length ? <ul className="scen">{plan.scenarios.map((s, i) => <li key={i}><span className="if">If</span> {s.if} <span className="if">then</span> {s.then}</li>)}</ul> : null}
            {plan.experiment ? <p className="trying"><span className="label">Trying</span> {plan.experiment}</p> : null}
          </div>
        ) : <p className="quiet">No plan for this day. A plan can be written until the regular open.</p>}
        {exp && arm ? <p className="trying" data-arm={arm}><span className="label">Experiment</span> <a href={href('lab')}>{exp.p.title}</a>: {arm === 'do' ? <>do it today. {exp.p.behaviour}</> : <>as usual today. {exp.p.control}</>}</p> : null}
      </section>

      <section className="sec sec-open" aria-labelledby="op-h">
        <h2 id="op-h" className="label">Still open</h2>
        <ul className="todo">
          {trades.filter((t) => !note(snap.notes, t.id, 'reviewed', false)).map((t) => <li key={t.id}><a href={href(`trade/${encodeURIComponent(t.id)}`)}>Review {t.symbol} {t.side > 0 ? 'long' : 'short'} at {time(t.entryTime)}</a></li>)}
          {trades.some((t) => solidR(t) === null) ? <li><a href={href('trades', { date, r: 'none' })}>Add the stop to {trades.filter((t) => solidR(t) === null).length} trade(s) without one</a></li> : null}
          {!snap.notes[`day:${date}`]?.debrief ? <li className="muted">Write the debrief after the close</li> : null}
          {reviewed === trades.length && snap.notes[`day:${date}`]?.debrief ? <li className="muted">Nothing. The day is recorded.</li> : null}
        </ul>
      </section>

      <section className="sec sec-week" aria-labelledby="wk-h">
        <h2 id="wk-h" className="label">The last two weeks</h2>
        <ol className="week">
          {week.map((c) => (
            <li key={c.date} className={`wd ${c.state}`}>
              <a href={href('trades', { date: c.date })} title={c.state === 'traded' ? `${c.n} trade${c.n === 1 ? '' : 's'}` : c.state === 'unknown' ? 'nothing recorded' : c.state}>
                <span className="wd-d">{dateShort(c.date).replace(' ', ' ')}</span>
                <span className={`wd-r num ${signClass(c.r)}`}>{c.state === 'traded' ? (c.r === null ? '—' : rText(c.r, 1)) : c.state === 'no-trade' ? 'aside' : c.state === 'unknown' ? '?' : c.state === 'closed' ? 'closed' : ''}</span>
                <span className="wd-bar" style={{ ['--h' as string]: String(Math.min(1, Math.abs(c.r ?? 0) / 4)) }} data-sign={signClass(c.r)} />
              </a>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function streakOfLosses(ts: Trade[]) { let k = 0; for (const t of ts) k = t.net < 0 ? k + 1 : 0; return k; }
const saidBefore = (notes: Notes, t: Trade) => { const c = notes[t.id]?.setup; return !!c && c.first <= t.entryTime; };

function TradeLine({ t, reviewed, setup, before }: { t: Trade; reviewed: boolean; setup: string; before: boolean }) {
  return (
    <li className="tl">
      <a href={href(`trade/${encodeURIComponent(t.id)}`)} className="tl-a">
        <Fingerprint t={t} />
        <span className="tl-time num">{time(t.entryTime)}</span>
        <span className="tl-what"><strong>{t.symbol}</strong> {t.side > 0 ? 'long' : 'short'} <span className="num">{t.qty}</span></span>
        <span className="tl-setup">{setup || <span className="muted">no setup</span>}{before ? <span className="tag" title="Written before the entry">before</span> : null}</span>
        <span className="tl-r"><R v={solidR(t)} /></span>
        <span className="tl-net"><Money v={t.net} /></span>
        <span className="tl-rev">{reviewed ? <span className="muted">reviewed</span> : <span className="due">to review</span>}</span>
      </a>
    </li>
  );
}
