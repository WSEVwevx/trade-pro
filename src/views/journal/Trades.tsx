/** Trades table (virtualized) and the trade drawer. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { JournalTradeV2, Annotation } from '../../../shared/journal/schema';
import { SESSION_LABEL } from '../../../shared/journal/spec';
import { INSTRUMENTS } from '../../../shared/types';
import { feed } from '../../data/feed';
import { activate, duration, money, px, time, useTz } from '../../ui/bits';
import { COLUMNS, useJ, type Column, type JData } from './state';
import { ReplayChart } from './charts';
import { pctf, rf } from './fmt';
import { CoachPanel } from './Coach';

const ROW = 28;
const COL_LABEL: Record<Column, string> = { date: 'Date', time: 'Entry', contract: 'Contract', side: 'Side', qty: 'Qty', entry: 'Entry px', exit: 'Exit px', net: 'Net', r: 'R', mae: 'MAE', mfe: 'MFE', eff: 'Exit eff.', hold: 'Held', session: 'Session', setup: 'Setup', grade: 'Grade', tags: 'Tags', account: 'Account' };
const LEFT = new Set<Column>(['contract', 'session', 'setup', 'tags', 'account']);

function cell(t: JournalTradeV2, c: Column, tz: string): React.ReactNode {
  switch (c) {
    case 'date': return t.tradingDate.slice(5);
    case 'time': return time(t.entryTime, tz, 'time');
    case 'contract': return <>{t.contract}{t.simulated ? <span className="jsim">P</span> : null}</>;
    case 'side': return <span className={t.side > 0 ? 'up' : 'down'}>{t.side > 0 ? 'LONG' : 'SHORT'}</span>;
    case 'qty': return t.qty;
    case 'entry': return px(t.entryAvg);
    case 'exit': return px(t.exitAvg);
    case 'net': return <span className={t.net > 0 ? 'up' : t.net < 0 ? 'down' : ''}>{money(t.net, true)}</span>;
    case 'r': return t.risk.r == null ? <span className="faint">—</span> : <span className={t.risk.r > 0 ? 'up' : t.risk.r < 0 ? 'down' : ''}>{rf(t.risk.r)}{t.risk.source === 'assumed' ? '*' : ''}</span>;
    case 'mae': return t.excursion ? t.excursion.maePoints.toFixed(2) : <span className="faint">—</span>;
    case 'mfe': return t.excursion ? t.excursion.mfePoints.toFixed(2) : <span className="faint">—</span>;
    case 'eff': return t.excursion?.exitEfficiency != null ? pctf(t.excursion.exitEfficiency) : <span className="faint">—</span>;
    case 'hold': return duration(t.exitTime - t.entryTime);
    case 'session': return SESSION_LABEL[t.session];
    case 'setup': return t.annotation.setup || <span className="faint">—</span>;
    case 'grade': return t.annotation.grade ? '★'.repeat(t.annotation.grade) : <span className="faint">—</span>;
    case 'tags': return t.annotation.tags.join(', ');
    case 'account': return t.account;
  }
}

export function TradesTab({ data }: { data: JData }) {
  const tz = useTz();
  const cols = useJ((s) => s.columns), selected = useJ((s) => s.selected), set = useJ((s) => s.set);
  const box = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState(0), [h, setH] = useState(600), [chooser, setChooser] = useState(false);
  useEffect(() => { const el = box.current; if (!el) return; const ro = new ResizeObserver(() => setH(el.clientHeight)); ro.observe(el); return () => ro.disconnect(); }, []);
  // keep the selected row in view when moving with j/k
  useEffect(() => {
    const i = data.trades.findIndex((t) => t.id === selected), el = box.current;
    if (i < 0 || !el) return;
    const top = i * ROW;
    if (top < el.scrollTop) el.scrollTop = top; else if (top + ROW > el.scrollTop + el.clientHeight - ROW) el.scrollTop = top - el.clientHeight + 2 * ROW;
  }, [selected, data.trades]);
  const first = Math.max(0, Math.floor(scroll / ROW) - 10), last = Math.min(data.trades.length, Math.ceil((scroll + h) / ROW) + 10);
  if (!data.trades.length) return <div className="empty">{data.all.length ? 'No trades match these filters.' : 'No trades yet. Closed paper and Tradovate trades appear here automatically; use “Add trade” for manual entries.'}</div>;
  return (
    <div className="card jtrades">
      <div className="card-h"><h2>Trades</h2><span className="src">newest first · click a row or use j/k · * = assumed R · P = paper</span><span className="sp" />
        <div style={{ position: 'relative' }}>
          <button className="btn sm" onClick={() => setChooser(!chooser)}>Columns</button>
          {chooser && <div className="jpop" onMouseLeave={() => setChooser(false)}>{COLUMNS.map((c) => <label key={c} className="row" style={{ gap: 4 }}><input type="checkbox" checked={cols.includes(c)} onChange={(e) => set({ columns: e.target.checked ? COLUMNS.filter((x) => x === c || cols.includes(x)) : cols.filter((x) => x !== c) })} />{COL_LABEL[c]}</label>)}</div>}
        </div>
      </div>
      <div ref={box} className="jtable" onScroll={(e) => setScroll((e.target as HTMLDivElement).scrollTop)}>
        <table className="grid">
          <thead><tr>{cols.map((c) => <th key={c} className={LEFT.has(c) ? 'l' : ''}>{COL_LABEL[c]}</th>)}</tr></thead>
          <tbody>
            {first > 0 && <tr style={{ height: first * ROW }}><td colSpan={cols.length} /></tr>}
            {data.trades.slice(first, last).map((t) => <tr key={t.id} className={t.id === selected ? 'sel' : ''} style={{ height: ROW, cursor: 'pointer' }} aria-selected={t.id === selected} {...activate(() => set({ selected: t.id }))}>
              {cols.map((c) => <td key={c} className={LEFT.has(c) ? 't l' : ''}>{cell(t, c, tz)}</td>)}
            </tr>)}
            {last < data.trades.length && <tr style={{ height: (data.trades.length - last) * ROW }}><td colSpan={cols.length} /></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Drawer ─────────────────────────────────────────────────────────────────
export function TradeDrawer({ trade: t, data, onClose }: { trade: JournalTradeV2; data: JData; onClose: () => void }) {
  const tz = useTz();
  const f = feed;
  const setups = useMemo(() => [...new Set([...Object.keys(f.journal?.setups ?? {}), ...data.all.map((x) => x.annotation.setup).filter(Boolean)])].sort(), [f.journal, data.all]);
  const [note, setNote] = useState(t.annotation.notes), [tag, setTag] = useState('');
  const noteRef = useRef<HTMLTextAreaElement>(null), tagRef = useRef<HTMLInputElement>(null);
  const [gradeMode, setGradeMode] = useState(false);
  useEffect(() => { setNote(t.annotation.notes); setTag(''); }, [t.id, t.annotation.notes]);
  const save = async (patch: Partial<Annotation>) => {
    const r = await f.api<{ ok: boolean; reason?: string }>('/api/journal/annotate', { id: t.id, patch });
    if (!r.ok) f.notify('error', r.reason ?? 'Could not save');
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      if (gradeMode && e.key >= '1' && e.key <= '5') { e.preventDefault(); void save({ grade: Number(e.key) }); setGradeMode(false); return; }
      setGradeMode(false);
      if (e.key === 'n') { e.preventDefault(); noteRef.current?.focus(); }
      else if (e.key === 't') { e.preventDefault(); tagRef.current?.focus(); }
      else if (e.key === 'g') { e.preventDefault(); setGradeMode(true); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const addShot = (file?: File) => {
    if (!file) return;
    if (file.size > 1_000_000) return f.notify('warn', 'Image too large (max 1 MB)');
    const rd = new FileReader();
    rd.onload = () => void save({ screenshots: [...t.annotation.screenshots, String(rd.result)].slice(0, 4) });
    rd.readAsDataURL(file);
  };
  const inst = INSTRUMENTS[t.symbol], c = t.context, x = t.excursion;
  const history = (f.journal?.edits ?? []).filter((e) => e.tradeId === t.id).slice(-12).reverse();
  return (
    <div className="jdrawer" role="dialog" aria-label={`Trade ${t.contract}`}>
      <div className="jdrawer-h">
        <span className={`chip ${t.side > 0 ? 'ok' : 'bad'}`}>{t.side > 0 ? 'LONG' : 'SHORT'} {t.qty}</span>
        <b>{t.contract}</b><span className="muted">{t.tradingDate} · {time(t.entryTime, tz, 'time')} → {time(t.exitTime, tz, 'time')} · {duration(t.exitTime - t.entryTime)}</span>
        {t.simulated && <span className="chip sim">PAPER</span>}<span className="chip">{t.source}</span>
        <span className="sp" />
        <button className="btn ghost" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <div className="jdrawer-b">
        <div className="kpis jkpis-sm">
          <div className="kpi"><span className="label">Net</span><b className={t.net > 0 ? 'up' : t.net < 0 ? 'down' : ''}>{money(t.net, true)}</b><span className="kpi-sub">gross {money(t.gross, true)} · costs {money(-t.costs)}</span></div>
          <div className="kpi"><span className="label">R</span><b>{rf(t.risk.r)}</b><span className="kpi-sub">{t.risk.source === 'stop' ? `1R = ${money(t.risk.riskDollars)} (${t.risk.riskPoints?.toFixed(2)} pts)` : t.risk.source === 'assumed' ? `assumed: ${t.risk.riskPoints} pts setup default` : t.risk.missing === 'stop-wrong-side' ? 'stop was on the wrong side' : 'no stop within 10 s of entry'}</span></div>
          <div className="kpi"><span className="label">Points</span><b>{t.points >= 0 ? '+' : ''}{t.points.toFixed(2)}</b><span className="kpi-sub">{Math.round(t.ticks)} ticks · {px(t.entryAvg)} → {px(t.exitAvg)}</span></div>
          <div className="kpi"><span className="label">MAE / MFE</span><b>{x ? `${x.maePoints.toFixed(2)} / ${x.mfePoints.toFixed(2)}` : '—'}</b><span className="kpi-sub">{x ? `${x.resolution} data${x.exitEfficiency != null ? ` · kept ${pctf(x.exitEfficiency)} of MFE` : ''}${x.orderAmbiguous ? ' · order ambiguous' : ''}` : 'no stored bars'}</span></div>
        </div>
        <ReplayChart trade={t} />
        {t.risk.stopChanges.length > 0 && <div className="faint">Stop moved {t.risk.stopChanges.length}×: {t.risk.stopChanges.map((s) => `${px(s.price)} @ ${time(s.t, tz, 'time')}`).join(', ')}</div>}

        <div className="jsec"><h2>Coach</h2><CoachPanel key={t.id} kind="trade" tradeId={t.id} label="Coach feedback on this trade" /></div>

        <div className="jsec"><h2>Notes</h2>
          <div className="jform">
            <label><span className="label">Setup</span>
              <input className="input" list="jsetups" defaultValue={t.annotation.setup} key={'s' + t.id} onBlur={(e) => e.target.value !== t.annotation.setup && void save({ setup: e.target.value.trim() })} placeholder="e.g. OR break" />
              <datalist id="jsetups">{setups.map((s) => <option key={s} value={s} />)}</datalist></label>
            <label><span className="label">Grade {gradeMode && <span className="accent">press 1–5</span>}</span>
              <div className="row" style={{ gap: 2 }}>{[1, 2, 3, 4, 5].map((g) => <button key={g} className={`btn sm${(t.annotation.grade ?? 0) >= g ? ' on' : ''}`} onClick={() => void save({ grade: t.annotation.grade === g ? null : g })} aria-label={`Grade ${g}`}>★</button>)}</div></label>
            <label className="wide"><span className="label">Tags</span>
              <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
                {t.annotation.tags.map((g) => <span key={g} className="chip jchip">{g}<button className="x" aria-label={`Remove ${g}`} onClick={() => void save({ tags: t.annotation.tags.filter((y) => y !== g) })}>×</button></span>)}
                <input ref={tagRef} className="input" style={{ width: 140 }} value={tag} placeholder="add tag ⏎  ( t )" onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && tag.trim()) { void save({ tags: [...t.annotation.tags, tag.trim()] }); setTag(''); } }} />
              </div></label>
            <label className="wide"><span className="label">Notes ( n )</span>
              <textarea ref={noteRef} className="input" rows={4} value={note} maxLength={8000} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== t.annotation.notes && void feed.writeNote({ kind: 'trade', tradeId: t.id, field: 'notes' }, note)} placeholder="What did you see? Why did you take it? What would you do differently?" /></label>
            <label className="wide"><span className="label">Screenshots ({t.annotation.screenshots.length}/4)</span>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {t.annotation.screenshots.map((s, i) => <div key={i} className="jshot"><a href={s} target="_blank" rel="noreferrer"><img src={s} alt={`Screenshot ${i + 1}`} /></a><button className="x" aria-label="Remove screenshot" onClick={() => void save({ screenshots: t.annotation.screenshots.filter((_, k) => k !== i) })}>×</button></div>)}
                {t.annotation.screenshots.length < 4 && <label className="btn sm">Attach image<input type="file" accept="image/*" hidden onChange={(e) => { addShot(e.target.files?.[0]); e.target.value = ''; }} /></label>}
              </div></label>
          </div>
        </div>

        <div className="jsec"><h2>Market context at entry</h2>
          {!c ? <div className="faint">No context: there were no stored bars for this time when the trade was recorded. Context is never filled in from later data.</div> : <>
            <div className="jprov"><span className={`chip ${c.provenance.simulated ? 'sim' : ''}`}>{c.provenance.feed}{c.provenance.simulated ? ' · simulated' : ''}{c.provenance.delayed ? ' · delayed' : ''}</span><span className="chip">1m bars · {c.provenance.barsUsed} used</span><span className="chip">{t.frozen === 'at-close' ? 'captured at close' : 'back-filled (as of entry)'}</span></div>
            <div className="jctx">
              <K k="Session" v={`${SESSION_LABEL[c.session]} · ${c.timeBucket} ET · ${c.dow}`} />
              <K k="Contract" v={`${c.contract}${c.rollWeek ? ' · roll week' : ''}`} />
              <K k="Gap" v={c.gap ? `${signedPts(c.gap.vsClose)} vs prior close${c.gap.atrFrac != null ? ` (${(c.gap.atrFrac * 100).toFixed(0)}% ATR)` : ''} · ${c.gap.filled ? 'filled' : 'unfilled'}` : '—'} />
              <K k="Overnight" v={c.overnight ? `${px(c.overnight.low)}–${px(c.overnight.high)} (${c.overnight.range.toFixed(2)} pts${c.overnight.rangeVsAvg != null ? `, ${(c.overnight.rangeVsAvg * 100).toFixed(0)}% of avg` : ''}) · inventory ${c.overnight.inventory ?? '—'}` : '—'} />
              <K k="Opening range" v={['or5', 'or15', 'or30'].map((k) => { const r = c.ranges[k as 'or5']; return r ? `${k.slice(2)}m ${r.position}${r.broken ? ` (broke ${r.broken})` : ''}` : null; }).filter(Boolean).join(' · ') || 'not formed yet'} />
              <K k="Initial balance" v={c.ranges.ib ? `${px(c.ranges.ib.low)}–${px(c.ranges.ib.high)} · ${c.ranges.ib.position}${c.ranges.ib.extension ? ` · ext ${c.ranges.ib.extension.toFixed(2)}×` : ''}` : 'not complete'} />
              <K k="Day type" v={c.dayType ? `${c.dayType.label} (provisional)` : '—'} />
              <K k="VWAP" v={c.vwap ? `${px(c.vwap.value)} · ${signedPts(c.vwap.distPts)}${c.vwap.distSd != null ? ` (${c.vwap.distSd.toFixed(2)}σ)` : ''}${c.vwap.rth ? ` · RTH ${signedPts(c.vwap.rth.distPts)}` : ''}` : '—'} />
              <K k="Prior value" v={c.profile.prior ? `VAL ${px(c.profile.prior.val)} · POC ${px(c.profile.prior.poc)} · VAH ${px(c.profile.prior.vah)} → ${c.profile.vsPriorValue}${c.profile.prior.estimated ? ' (est. from OHLCV)' : ''}` : '—'} />
              <K k="Nearest level" v={c.levels.nearest ? `${c.levels.nearest.name} ${px(c.levels.nearest.price)} · ${c.levels.nearest.distTicks} ticks` : '—'} />
              <K k={`vs ${c.intermarket?.other ?? 'other index'} (15m)`} v={c.intermarket ? `${c.intermarket.ret15.toFixed(2)}% vs ${c.intermarket.otherRet15.toFixed(2)}% · ${c.intermarket.confirm15 ? 'confirming' : 'diverging'}` : '—'} />
              <K k="Range so far" v={`${c.volatility.rangeSoFar.toFixed(2)} pts${c.volatility.rangeVsAtr != null ? ` · ${(c.volatility.rangeVsAtr * 100).toFixed(0)}% of ATR(${c.volatility.atrN})` : ' · ATR unavailable'}`} />
              <K k="News" v={[c.calendar.last ? `${c.calendar.last.title} ${c.calendar.last.minutes}m ago` : null, c.calendar.next ? `${c.calendar.next.title} in ${c.calendar.next.minutes}m` : null].filter(Boolean).join(' · ') || 'no high-impact events listed'} />
              <K k="Order flow" v={c.orderFlow === 'unavailable' ? 'unavailable (feed has no measured bid/ask volume)' : `Δ5m ${c.orderFlow.delta5} · Δ15m ${c.orderFlow.delta15}`} />
            </div></>}
        </div>

        {history.length > 0 && <div className="jsec"><h2>Edit history</h2>
          {history.map((e, i) => <div key={i} className="faint mono">{time(e.t, tz, 'full')} · {e.field}: {short(e.old)} → {short(e.new)}</div>)}</div>}
        <div className="faint">{inst.name} · ${inst.pointValue}/pt · fills: {t.fillIds.join(', ')}</div>
      </div>
    </div>
  );
}
const K = ({ k, v }: { k: string; v: string }) => <div className="jk"><span className="label">{k}</span><span>{v}</span></div>;
const signedPts = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(2)} pts`;
const short = (v: unknown) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s == null ? '—' : s.length > 40 ? s.slice(0, 40) + '…' : s || '""'; };
