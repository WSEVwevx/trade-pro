/** Daily workflow (plan → session notes → review), setups, manual entry, CSV export. */
import { useEffect, useMemo, useState } from 'react';
import { EMPTY_DAY, type DayNote, type DayPlan, type JournalTradeV2 } from '../../../shared/journal/schema';
import { daySchedule, tradingDate } from '../../../shared/journal/spec';
import { summarize } from '../../../shared/journal/metrics';
import { INSTRUMENTS, SYMBOLS, type Side, type Sym } from '../../../shared/types';
import { feed, useFeed } from '../../data/feed';
import { Modal, Seg, activate, duration, money, time, useTz } from '../../ui/bits';
import { useJ, type JData } from './state';
import { Stat, rf } from './fmt';
import { DayChecks, scoreTone, useDiscipline } from './Discipline';
import { CoachPanel } from './Coach';

const post = async (path: string, body: unknown) => {
  const r = await feed.api<{ ok: boolean; reason?: string }>(path, body);
  if (!r.ok) feed.notify('error', r.reason ?? 'Could not save');
  return r.ok;
};

// ── Daily ──────────────────────────────────────────────────────────────────
export function DailyTab({ data }: { data: JData }) {
  const f = useFeed(), tz = useTz();
  const today = tradingDate(f.now());
  const picked = useJ((s) => s.day), set = useJ((s) => s.set);
  const date = picked ?? today;
  const note: DayNote = f.journal?.days[date] ?? EMPTY_DAY;
  const rules = f.journal?.settings.rules ?? [];
  const dates = useMemo(() => [...new Set([today, ...data.all.map((t) => t.tradingDate), ...Object.keys(f.journal?.days ?? {})])].sort().reverse(), [data.all, f.journal, today]);
  const trades = useMemo(() => data.all.filter((t) => t.tradingDate === date).sort((a, b) => a.entryTime - b.entryTime), [data.all, date]);
  const s = useMemo(() => summarize(trades.map((x) => ({ net: x.net, r: x.risk.r, outcome: x.outcome, exitTime: x.exitTime, tradingDate: x.tradingDate, costs: x.costs, gross: x.gross }))), [trades]);
  const sch = daySchedule(date), lockAt = sch.rth?.open ?? sch.close;
  const locked = f.now() >= lockAt;
  const [plan, setPlan] = useState<DayPlan>(note.plan), [sn, setSn] = useState(note.sessionNotes), [rv, setRv] = useState(note.review);
  useEffect(() => { setPlan(note.plan); setSn(note.sessionNotes); setRv(note.review); }, [date, note.plan, note.sessionNotes, note.review]);
  const save = (patch: Partial<DayNote>) => post('/api/journal/day', { date, patch });
  const planDirty = JSON.stringify(plan) !== JSON.stringify(note.plan);
  const maxLossHit = plan.maxLoss != null && plan.maxLoss > 0 && s.net <= -plan.maxLoss;
  const answered = rules.filter((r) => note.rules[r] !== undefined).length;
  const discipline = useDiscipline(data.all);
  const disc = discipline.find((d) => d.date === date);
  const keptN = disc?.checks.filter((c) => c.ok).length ?? 0;
  return (
    <div className="jdaily">
      <div className="jdays">
        <span className="label" style={{ padding: '0 8px 6px' }}>Trading days</span>
        {dates.map((d) => {
          const dn = data.all.filter((t) => t.tradingDate === d).reduce((a, t) => a + t.net, 0), has = data.all.some((t) => t.tradingDate === d);
          return <button key={d} className={`jday${d === date ? ' on' : ''}`} onClick={() => set({ day: d })}>
            <span>{d === today ? 'Today' : new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}</span>
            <span className={`mono ${dn > 0 ? 'up' : dn < 0 ? 'down' : 'faint'}`}>{has ? money(dn, true) : '—'}</span>
          </button>;
        })}
      </div>
      <div className="cards">
        <div className="row"><h2 style={{ fontSize: '1rem', textTransform: 'none', letterSpacing: 0, color: 'var(--text)' }}>{new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}</h2>
          {sch.kind !== 'regular' && <span className="chip sim">{sch.kind === 'closed' ? 'Market closed' : sch.kind === 'holiday-halt' ? `${sch.holiday}: halt 13:00 ET, no RTH` : 'Early close 13:15 ET'}</span>}</div>
        <div className="kpis jkpis">
          <Stat k="Net" value={trades.length ? money(s.net, true) : '—'} tone={s.net > 0 ? 'up' : s.net < 0 ? 'down' : ''} sub={`${s.n} trade${s.n === 1 ? '' : 's'} · ${s.wins}W ${s.losses}L ${s.breakevens}BE`} />
          <Stat k="Total R" value={trades.some((t) => t.risk.r != null) ? rf(trades.reduce((a, t) => a + (t.risk.r ?? 0), 0)) : '—'} sub={`${trades.filter((t) => t.risk.r != null).length} with R`} />
          <Stat k="Max loss (plan)" value={plan.maxLoss ? money(-plan.maxLoss) : '—'} tone={maxLossHit ? 'down' : ''} sub={maxLossHit ? 'limit reached' : plan.maxLoss ? `${money(plan.maxLoss + s.net)} left` : 'not set'} />
          <Stat k="Discipline" value={disc?.score != null ? `${disc.score}%` : '—'} tone={scoreTone(disc?.score ?? null)} sub={disc?.checks.length ? `${keptN} of ${disc.checks.length} rules kept${answered < rules.length ? ` · ${rules.length - answered} unanswered` : ''}` : 'no rules applied yet'} />
        </div>

        <div className="jgrid2">
          <div className="card"><div className="card-h"><h2>Pre-market plan</h2><span className="sp" />
            {note.planCreatedAt && <span className="chip">written {time(note.planCreatedAt, tz, 'full')}</span>}
            {note.planEditedAfterOpen ? <span className="chip sim" title="The plan was changed after the RTH open">edited after open · {time(note.planEditedAfterOpen, tz, 'time')}</span> : locked && note.planCreatedAt ? <span className="chip ok">locked at open</span> : null}
          </div><div className="card-b jform">
            {locked && !note.planCreatedAt && <div className="banner info wide">The RTH session has opened. A plan written now is still saved but marked “edited after open”.</div>}
            <label><span className="label">Bias</span><Seg value={plan.bias || 'none'} onChange={(v) => setPlan({ ...plan, bias: v === 'none' ? '' : v })} options={[['long', 'Long'], ['neutral', 'Neutral'], ['short', 'Short'], ['none', '—']] as const} /></label>
            <label><span className="label">Max loss today ($)</span><input className="input" type="number" min={0} step={50} value={plan.maxLoss ?? ''} onChange={(e) => setPlan({ ...plan, maxLoss: e.target.value === '' ? null : Math.max(0, Number(e.target.value)) })} /></label>
            <label className="wide"><span className="label">Key levels</span><textarea className="input" rows={3} value={plan.levels} onChange={(e) => setPlan({ ...plan, levels: e.target.value })} placeholder="ONH 21,480 · PDH 21,455 · PD VAL 21,310 · weekly low 21,200" /></label>
            <label className="wide"><span className="label">Scenarios</span><textarea className="input" rows={4} value={plan.scenarios} onChange={(e) => setPlan({ ...plan, scenarios: e.target.value })} placeholder="If we open inside value and reject VAH → short to POC. If we accept above ONH → long pullbacks to VWAP. CPI 08:30: no trades before 09:45." /></label>
            <div className="row wide"><span className="sp" /><button className="btn on" disabled={!planDirty} onClick={() => void feed.writeNote({ kind: 'day', date, field: 'plan' }, plan)}>Save plan</button></div>
          </div></div>
          <div className="card"><div className="card-h"><h2>Rules & state</h2><span className="src">automatic: Settings → Risk · checklist: Setups</span></div><div className="card-b">
            <DayChecks day={disc} />
            {rules.length > 0 && <span className="label" style={{ display: 'block', margin: '4px 0' }}>Your checklist</span>}
            {rules.map((r) => <div key={r} className="jrule"><span>{r}</span><span className="sp" />
              <button className={`btn sm${note.rules[r] === true ? ' on' : ''}`} onClick={() => void save({ rules: { [r]: true } })}>Kept</button>
              <button className={`btn sm${note.rules[r] === false ? ' danger on' : ''}`} onClick={() => void save({ rules: { [r]: false } })}>Broke</button></div>)}
            <div className="row" style={{ marginTop: 10, gap: 14, flexWrap: 'wrap' }}>
              {(['sleep', 'stress', 'focus'] as const).map((k) => <div key={k} className="col" style={{ gap: 3 }}><span className="label">{k} 1–5</span>
                <div className="row" style={{ gap: 2 }}>{[1, 2, 3, 4, 5].map((v) => <button key={v} className={`btn sm${note[k] === v ? ' on' : ''}`} onClick={() => void save({ [k]: note[k] === v ? null : v })}>{v}</button>)}</div></div>)}
            </div>
          </div></div>
        </div>

        <div className="card"><div className="card-h"><h2>Coach review</h2><span className="src">3 strengths · 3 fixes · 1 rule — from this day's data</span></div><div className="card-b">
          <CoachPanel key={date} kind="review" date={date} label="Review this session" /></div></div>

        <div className="jgrid2">
          <div className="card"><div className="card-h"><h2>Session notes</h2><span className="src">during the session</span></div><div className="card-b">
            <textarea className="input" aria-label="Session notes" style={{ width: '100%' }} rows={6} value={sn} onChange={(e) => setSn(e.target.value)} onBlur={() => sn !== note.sessionNotes && void feed.writeNote({ kind: 'day', date, field: 'sessionNotes' }, sn)} placeholder="What's the market doing? What are you feeling?" />
          </div></div>
          <div className="card"><div className="card-h"><h2>Post-session review</h2></div><div className="card-b">
            <textarea className="input" aria-label="End-of-day review" style={{ width: '100%' }} rows={6} value={rv} onChange={(e) => setRv(e.target.value)} onBlur={() => rv !== note.review && void feed.writeNote({ kind: 'day', date, field: 'review' }, rv)} placeholder="Did you follow the plan? Best trade, worst trade, one thing to change tomorrow." />
          </div></div>
        </div>

        <div className="card"><div className="card-h"><h2>Trades</h2><span className="src">{trades.length} on {date}</span></div>
          {!trades.length ? <div className="empty">No trades on this day.</div> :
            <table className="grid"><thead><tr><th>Entry</th><th className="l">Contract</th><th>Side</th><th>Qty</th><th>Net</th><th>R</th><th>Held</th><th className="l">Setup</th><th className="l">Notes</th></tr></thead><tbody>
              {trades.map((t) => <tr key={t.id} style={{ cursor: 'pointer' }} {...activate(() => set({ selected: t.id }))}><td>{time(t.entryTime, tz, 'time')}</td><td className="t l">{t.contract}</td><td className={t.side > 0 ? 'up' : 'down'}>{t.side > 0 ? 'LONG' : 'SHORT'}</td><td>{t.qty}</td><td className={t.net > 0 ? 'up' : t.net < 0 ? 'down' : ''}>{money(t.net, true)}</td><td>{rf(t.risk.r)}</td><td>{duration(t.exitTime - t.entryTime)}</td><td className="t l">{t.annotation.setup || '—'}</td><td className="t l muted jclip">{t.annotation.notes}</td></tr>)}
            </tbody></table>}
        </div>
      </div>
    </div>
  );
}

// ── Setups ─────────────────────────────────────────────────────────────────
export function SetupsTab({ data }: { data: JData }) {
  const f = useFeed(), set = useJ((s) => s.set), setFacet = useJ((s) => s.setFacet);
  const defs = f.journal?.setups ?? {}, settings = f.journal?.settings;
  const names = useMemo(() => [...new Set([...Object.keys(defs), ...data.all.map((t) => t.annotation.setup).filter(Boolean)])].sort(), [defs, data.all]);
  const [sel, setSel] = useState<string | null>(null), [draft, setDraft] = useState({ name: '', definition: '', criteria: '', risk: '' });
  const [rulesText, setRulesText] = useState((settings?.rules ?? []).join('\n'));
  useEffect(() => setRulesText((settings?.rules ?? []).join('\n')), [settings?.rules]);
  const open = (n: string | null) => { setSel(n); const d = n ? defs[n] : null; setDraft({ name: n ?? '', definition: d?.definition ?? '', criteria: (d?.criteria ?? []).join('\n'), risk: n && settings?.assumedRiskPoints[n] != null ? String(settings.assumedRiskPoints[n]) : '' }); };
  const stats = (n: string) => { const ts = data.all.filter((t) => t.annotation.setup === n); return { ts, s: summarize(ts.map((x) => ({ net: x.net, r: x.risk.r, outcome: x.outcome, exitTime: x.exitTime, tradingDate: x.tradingDate, costs: x.costs, gross: x.gross })), { resamples: 1000 }) }; };
  const saveSetup = async () => {
    const name = draft.name.trim(); if (!name) return;
    if (await post('/api/journal/setup', { name, def: { definition: draft.definition, criteria: draft.criteria.split('\n').map((x) => x.trim()).filter(Boolean) } })) {
      const arp = { ...(settings?.assumedRiskPoints ?? {}) };
      if (draft.risk.trim() && Number(draft.risk) > 0) arp[name] = Number(draft.risk); else delete arp[name];
      await post('/api/journal/settings', { settings: { assumedRiskPoints: arp } });
      setSel(name);
    }
  };
  return (
    <div className="jgrid2" style={{ gridTemplateColumns: 'minmax(300px, 1fr) minmax(360px, 1.3fr)' }}>
      <div className="cards">
        <div className="card"><div className="card-h"><h2>Setups</h2><span className="sp" /><button className="btn sm on" onClick={() => open(null)}>New setup</button></div>
          {!names.length ? <div className="empty">No setups yet. Define the trades you take — e.g. “OR break”, “VWAP reclaim”, “Failed auction at VAH” — then tag trades with them.</div> :
            <table className="grid"><thead><tr><th className="l">Setup</th><th>n</th><th>Win rate</th><th>Exp. R</th><th>Net</th></tr></thead><tbody>
              {names.map((n) => { const { s } = stats(n); return <tr key={n} className={`${sel === n ? 'sel' : ''}${s.n < 15 ? ' early' : ''}`} style={{ cursor: 'pointer' }} {...activate(() => open(n))}>
                <td className="t l">{n}{!defs[n] ? <span className="faint"> (undefined)</span> : null}</td><td>{s.n}</td><td>{s.winRate ? `${(s.winRate.value * 100).toFixed(0)}%` : '—'}</td><td>{s.expectancyR ? rf(s.expectancyR.value) : '—'}</td><td className={s.net > 0 ? 'up' : s.net < 0 ? 'down' : ''}>{money(s.net, true)}</td></tr>; })}
            </tbody></table>}
        </div>
        <div className="card"><div className="card-h"><h2>Daily rules</h2><span className="src">one per line · used in the Daily checklist</span></div><div className="card-b">
          <textarea className="input" aria-label="Checklist rules, one per line" style={{ width: '100%' }} rows={6} value={rulesText} onChange={(e) => setRulesText(e.target.value)} />
          <div className="row" style={{ marginTop: 6 }}><span className="sp" /><button className="btn on" disabled={rulesText === (settings?.rules ?? []).join('\n')} onClick={() => void post('/api/journal/settings', { settings: { rules: rulesText.split('\n').map((x) => x.trim()).filter(Boolean) } })}>Save rules</button></div>
        </div></div>
      </div>
      <div className="card"><div className="card-h"><h2>{sel ? sel : 'New setup'}</h2><span className="sp" />
        {sel && defs[sel] && <button className="btn sm danger" onClick={async () => { if (window.confirm(`Delete the definition of “${sel}”? Trades keep their tag.`)) { await post('/api/journal/setup', { name: sel, def: null }); open(null); } }}>Delete definition</button>}
      </div><div className="card-b jform">
        <label className="wide"><span className="label">Name</span><input className="input" value={draft.name} disabled={!!sel} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="VWAP reclaim" /></label>
        <label className="wide"><span className="label">Definition</span><textarea className="input" rows={3} value={draft.definition} onChange={(e) => setDraft({ ...draft, definition: e.target.value })} placeholder="Price loses VWAP, then reclaims it on rising delta; enter on the first pullback that holds VWAP." /></label>
        <label className="wide"><span className="label">Entry criteria (one per line)</span><textarea className="input" rows={4} value={draft.criteria} onChange={(e) => setDraft({ ...draft, criteria: e.target.value })} placeholder={'Above prior-day VAL\nNQ and ES both reclaim VWAP\nNo high-impact news in the next 15 min'} /></label>
        <label><span className="label">Default risk (points)</span><input className="input" type="number" min={0} step={0.25} value={draft.risk} onChange={(e) => setDraft({ ...draft, risk: e.target.value })} placeholder="optional" /></label>
        <div className="faint" style={{ alignSelf: 'end' }}>Used only as a labelled “assumed R” for trades of this setup that had no stop.</div>
        <div className="row wide"><span className="sp" /><button className="btn on" disabled={!draft.name.trim()} onClick={() => void saveSetup()}>Save setup</button></div>
        {sel && (() => { const { ts, s } = stats(sel); return <div className="wide cards" style={{ marginTop: 6 }}>
          <div className="kpis jkpis-sm">
            <Stat k="Expectancy (R)" iv={s.expectancyR} kind="r" /><Stat k="Win rate" iv={s.winRate} kind="pct" /><Stat k="Net" value={money(s.net, true)} sub={`${s.n} trades`} />
          </div>
          {ts.length > 0 && <button className="btn" onClick={() => { setFacet('setup', [sel]); set({ tab: 'trades' }); }}>Show {ts.length} trade{ts.length === 1 ? '' : 's'}</button>}
        </div>; })()}
      </div></div>
    </div>
  );
}

// ── Manual trade ───────────────────────────────────────────────────────────
const localInput = (ts: number) => { const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60_000); return d.toISOString().slice(0, 16); };
export function ManualTradeModal({ onClose }: { onClose: () => void }) {
  const f = useFeed();
  const now = f.now();
  const [m, setM] = useState({ symbol: 'NQ' as Sym, side: 1 as Side, qty: 1, entry: '', exit: '', stop: '', target: '', entryTime: localInput(now - 15 * 60_000), exitTime: localInput(now), commission: '', account: 'MANUAL' });
  const [err, setErr] = useState('');
  const tick = INSTRUMENTS[m.symbol].tickSize;
  const num = (s: string) => (s.trim() === '' ? null : Number(s));
  const submit = async () => {
    const body = { ...m, entry: num(m.entry), exit: num(m.exit), stop: num(m.stop), target: num(m.target), commission: num(m.commission), entryTime: new Date(m.entryTime).getTime(), exitTime: new Date(m.exitTime).getTime() };
    const r = await feed.api<{ ok: boolean; reason?: string }>('/api/journal/manual', body);
    if (r.ok) onClose(); else setErr(r.reason ?? 'Could not save');
  };
  return (
    <Modal title="Add a trade" onClose={onClose} width={560} footer={<><span className="faint">Times are in your computer's time zone.</span><span className="sp" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn on" onClick={() => void submit()}>Add trade</button></>}>
      <div className="jform">
        <label><span className="label">Instrument</span><Seg value={m.symbol} onChange={(v) => setM({ ...m, symbol: v })} options={SYMBOLS.map((s) => [s, s] as const)} /></label>
        <label><span className="label">Direction</span><Seg value={String(m.side) as '1' | '-1'} onChange={(v) => setM({ ...m, side: Number(v) as Side })} options={[['1', 'Long'], ['-1', 'Short']] as const} /></label>
        <label><span className="label">Contracts</span><input className="input" type="number" min={1} max={500} value={m.qty} onChange={(e) => setM({ ...m, qty: Math.max(1, Math.round(Number(e.target.value) || 1)) })} /></label>
        <label><span className="label">Account label</span><input className="input" value={m.account} onChange={(e) => setM({ ...m, account: e.target.value })} /></label>
        <label><span className="label">Entry price</span><input className="input" type="number" step={tick} value={m.entry} onChange={(e) => setM({ ...m, entry: e.target.value })} /></label>
        <label><span className="label">Exit price</span><input className="input" type="number" step={tick} value={m.exit} onChange={(e) => setM({ ...m, exit: e.target.value })} /></label>
        <label><span className="label">Stop at entry (for R)</span><input className="input" type="number" step={tick} value={m.stop} onChange={(e) => setM({ ...m, stop: e.target.value })} placeholder="optional" /></label>
        <label><span className="label">Target</span><input className="input" type="number" step={tick} value={m.target} onChange={(e) => setM({ ...m, target: e.target.value })} placeholder="optional" /></label>
        <label><span className="label">Entry time</span><input className="input" type="datetime-local" value={m.entryTime} onChange={(e) => setM({ ...m, entryTime: e.target.value })} /></label>
        <label><span className="label">Exit time</span><input className="input" type="datetime-local" value={m.exitTime} onChange={(e) => setM({ ...m, exitTime: e.target.value })} /></label>
        <label><span className="label">Round-trip costs ($)</span><input className="input" type="number" min={0} step={0.01} value={m.commission} onChange={(e) => setM({ ...m, commission: e.target.value })} placeholder="blank = fee schedule" /></label>
        {err && <div className="banner bad wide">{err}</div>}
      </div>
    </Modal>
  );
}

// ── Export ─────────────────────────────────────────────────────────────────
export function exportCsv(trades: JournalTradeV2[]) {
  const head = ['id', 'trading_date', 'account', 'contract', 'symbol', 'side', 'qty', 'entry_time_utc', 'exit_time_utc', 'entry_avg', 'exit_avg', 'points', 'gross', 'costs', 'net', 'outcome', 'r', 'r_source', 'risk_points', 'stop', 'target', 'mae_pts', 'mfe_pts', 'excursion_resolution', 'exit_efficiency', 'session', 'setup', 'grade', 'tags', 'notes', 'source', 'paper', 'context_feed', 'context_simulated'];
  const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = trades.map((t) => [t.id, t.tradingDate, t.account, t.contract, t.symbol, t.side > 0 ? 'LONG' : 'SHORT', t.qty, new Date(t.entryTime).toISOString(), new Date(t.exitTime).toISOString(), t.entryAvg, t.exitAvg, t.points.toFixed(2), t.gross, t.costs, t.net, t.outcome,
    t.risk.r?.toFixed(3), t.risk.source, t.risk.riskPoints, t.risk.stop, t.target, t.excursion?.maePoints, t.excursion?.mfePoints, t.excursion?.resolution, t.excursion?.exitEfficiency?.toFixed(3), t.session, t.annotation.setup, t.annotation.grade, t.annotation.tags.join('; '), t.annotation.notes, t.source, t.simulated, t.context?.provenance.feed, t.context?.provenance.simulated].map(esc).join(','));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([[head.join(','), ...rows].join('\n')], { type: 'text/csv' }));
  a.download = 'tradepro-journal.csv'; a.click(); URL.revokeObjectURL(a.href);
}
