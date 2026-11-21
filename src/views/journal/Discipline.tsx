/** Discipline: each day scored against your rules, and whether following them actually pays. */
import { useMemo } from 'react';
import { compareDiscipline, disciplineByDay, type DayDiscipline } from '../../../shared/journal/discipline';
import type { JournalTradeV2 } from '../../../shared/journal/schema';
import { useFeed } from '../../data/feed';
import { money } from '../../ui/bits';
import { useJ } from './state';
import { ci } from './fmt';

/** Days scored with your current limits (Settings → Risk) and your daily checklist answers. */
export function useDiscipline(trades: JournalTradeV2[]): DayDiscipline[] {
  const f = useFeed();
  const rs = f.account('PAPER-001')?.riskSettings;
  const days = f.journal?.days, rules = f.journal?.settings.rules, events = f.macro.events;
  return useMemo(() => (rs ? disciplineByDay(trades, rs, days ?? {}, rules ?? [], events) : []), [trades, rs, days, rules, events]);
}

export const scoreTone = (s: number | null) => (s == null ? 'faint' : s === 100 ? 'up' : s >= 70 ? '' : 'down');

/** The day's automatic checks (manual checklist answers are edited right below this list). */
export function DayChecks({ day }: { day: DayDiscipline | undefined }) {
  const auto = day?.checks.filter((c) => c.auto) ?? [];
  if (!auto.length) return <div className="faint" style={{ marginBottom: 8 }}>No automatic checks — no trades on this day, or risk limits are disabled.</div>;
  return (
    <div style={{ marginBottom: 10 }}>
      {auto.map((c) => <div key={c.id} className="jrule"><span>{c.label}</span><span className="sp" /><span className={`chip ${c.ok ? 'ok' : 'bad'}`}>{c.ok ? 'kept' : c.detail}</span></div>)}
    </div>
  );
}

export function DisciplineCard({ trades }: { trades: JournalTradeV2[] }) {
  const days = useDiscipline(trades);
  const set = useJ((s) => s.set);
  const c = useMemo(() => compareDiscipline(days), [days]);
  const scored = days.filter((d) => d.score != null && d.trades > 0);
  const avg = scored.length ? Math.round(scored.reduce((s, d) => s + d.score!, 0) / scored.length) : null;
  const recent = scored.slice(-20);
  return (
    <div className="card">
      <div className="card-h"><h2>Discipline</h2><span className="src">days scored against your rules (Settings → Risk + daily checklist)</span></div>
      {!scored.length ? <div className="empty">No scored days yet. Trade with risk limits enabled, or answer your daily checklist in the Daily tab.</div> :
        <div className="card-b col" style={{ gap: 12 }}>
          <div className="row" style={{ gap: 18, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div className="col" style={{ gap: 2 }}><span className="label">Average score</span><b className={`mono ${scoreTone(avg)}`} style={{ fontSize: '1.4rem' }}>{avg}%</b><span className="faint">{scored.length} days · {c.clean.days} fully clean</span></div>
            <div className="jscore-strip" aria-label="Score of the last 20 trading days">
              {recent.map((d) => <button key={d.date} title={`${d.date}: ${d.score}% · ${money(d.net, true)}`} className={`jscore ${scoreTone(d.score)}`} style={{ height: `${8 + (d.score! / 100) * 32}px` }} onClick={() => set({ tab: 'daily', day: d.date })} />)}
            </div>
          </div>
          <table className="grid"><thead><tr><th className="l" /><th>Days</th><th>Trades</th><th>Net / day</th><th>95% range / day</th><th>Net / trade</th></tr></thead><tbody>
            {([['Rules kept (100%)', c.clean], ['Any rule broken', c.broken]] as const).map(([k, g]) => <tr key={k}><td className="t l">{k}</td><td>{g.days}</td><td>{g.trades}</td>
              <td className={(g.netPerDay ?? 0) > 0 ? 'up' : (g.netPerDay ?? 0) < 0 ? 'down' : ''}>{g.netPerDay == null ? '—' : money(g.netPerDay, true)}</td><td className="faint">{g.ci ? ci(g.ci, 'money').range || '—' : '—'}</td><td>{g.perTrade == null ? '—' : money(g.perTrade, true)}</td></tr>)}
          </tbody></table>
          <div className={`banner ${c.earlySignal ? 'info' : 'ok'}`}>
            {c.diff == null ? 'Need at least 2 clean and 2 rule-breaking days to compare.' : <>
              Clean days averaged <b>{money(c.diff, true)}</b> {c.diff >= 0 ? 'more' : 'less'} per day than rule-breaking days{c.p != null ? ` (p = ${c.p < 0.001 ? '<0.001' : c.p.toFixed(3)})` : ''}.{' '}
              {c.earlySignal ? 'Early signal: fewer than 15 days in a group, so this can easily change.' : c.p != null && c.p < 0.05 ? 'That gap is unlikely to be luck.' : 'The gap could still be luck.'}</>}
          </div>
          {c.costliest.length > 0 && <div className="col" style={{ gap: 4 }}>
            <span className="label">Most-broken rules</span>
            {c.costliest.slice(0, 5).map((x) => <div key={x.id} className="jrule"><span>{x.label}</span><span className="sp" /><span className="faint">broken on {x.days} day{x.days > 1 ? 's' : ''} · those days averaged</span><b className={`mono ${x.netPerDay < 0 ? 'down' : 'up'}`} style={{ minWidth: 80, textAlign: 'right' }}>{money(x.netPerDay, true)}</b></div>)}
          </div>}
        </div>}
    </div>
  );
}
