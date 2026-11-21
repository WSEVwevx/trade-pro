/** Journal data in and out: CSV import (preview → confirm → undo), JSON backup/restore, printable PDF report. */
import { useMemo, useRef, useState } from 'react';
import type { JournalTradeV2 } from '../../../shared/journal/schema';
import type { Field, Mapping } from '../../../shared/journal/importer';
import { PRESETS } from '../../../shared/journal/importer';
import { summarize } from '../../../shared/journal/metrics';
import { SESSION_LABEL, dowName } from '../../../shared/journal/spec';
import { feed, useFeed } from '../../data/feed';
import { Modal, Seg, money, time, useTz } from '../../ui/bits';
import { pctf, rf } from './fmt';

// ── Import ──────────────────────────────────────────────────────────────────
interface Plan {
  preset: { id: string; name: string; shape: string; howTo: string } | null;
  header: string[]; mapping: Mapping; missing: Field[]; rows: number;
  skipped: Record<string, number>; errors: { row: number; issue: string }[]; warnings: string[];
  dateOrder: 'mdy' | 'dmy'; hasCommission: boolean;
  alreadyImported: number; likelyRecorded: number; range: { from: number; to: number } | null;
  newFills: number; newTrades: number; net: number;
  sample: { contract: string; side: number; qty: number; price: number; t: number }[];
}
const FIELDS: Record<string, Field[]> = {
  fills: ['time', 'symbol', 'side', 'qty', 'price', 'account', 'commission', 'id', 'status'],
  buysell: ['symbol', 'qty', 'buyPrice', 'sellPrice', 'buyTime', 'sellTime', 'buyId', 'sellId', 'account'],
  entryexit: ['symbol', 'direction', 'qty', 'entryPrice', 'exitPrice', 'entryTime', 'exitTime', 'commission', 'account', 'tradeId'],
};
const TZS: [string, string][] = [['America/New_York', 'New York (ET)'], ['America/Chicago', 'Chicago (CT)'], ['America/Denver', 'Denver (MT)'], ['America/Los_Angeles', 'Los Angeles (PT)'], ['Europe/London', 'London'], ['Europe/Berlin', 'Central Europe'], ['UTC', 'UTC']];

export function ImportModal({ onClose }: { onClose: () => void }) {
  const f = useFeed(), tz = useTz();
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [opt, setOpt] = useState({ preset: 'auto', tz: local || 'America/New_York', dateOrder: 'auto', account: '', simulated: false, keepLikelyRecorded: false });
  const [mapping, setMapping] = useState<Mapping>({});
  const [plan, setPlan] = useState<Plan | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState(''), [done, setDone] = useState('');
  const run = async (commit: boolean, o = opt, m = mapping, fl = file) => {
    if (!fl) return;
    setBusy(true); setErr('');
    try {
      const r = await feed.api<{ ok: boolean; reason?: string; plan: Plan; batchId?: string }>('/api/journal/import', { text: fl.text, file: fl.name, ...o, mapping: m, commit });
      if (!r.ok) setErr(r.reason ?? 'Import failed');
      else { setPlan(r.plan); if (commit) setDone(r.batchId ? `Imported ${r.plan.newTrades} trade${r.plan.newTrades === 1 ? '' : 's'} (${r.plan.newFills} fills). A snapshot of your journal was saved first.` : 'Nothing new to import.'); }
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const pick = async (fl: File | undefined) => {
    if (!fl) return;
    if (fl.size > 10_000_000) return setErr('File too large (max 10 MB).');
    const next = { name: fl.name, text: await fl.text() };
    setFile(next); setMapping({}); setDone(''); void run(false, opt, {}, next);
  };
  const change = (patch: Partial<typeof opt>) => { const o = { ...opt, ...patch }; setOpt(o); setDone(''); void run(false, o); };
  const remap = (fld: Field, h: string) => { const m = { ...mapping, [fld]: h }; setMapping(m); setDone(''); void run(false, opt, m); };
  const shape = plan?.preset?.shape ?? (opt.preset === 'custom' ? 'fills' : null);
  const imports = [...(f.journal?.imports ?? [])].reverse();
  const undo = async (id: string) => {
    const r = await feed.api<{ ok: boolean; reason?: string; removed?: number }>('/api/journal/import/undo', { id });
    setDone(r.ok ? `Removed ${r.removed} imported fills.` : r.reason ?? 'Undo failed');
  };
  const canCommit = !!plan && plan.newFills > 0 && !plan.missing.length && !busy && !done;
  return (
    <Modal title="Import trades from CSV" onClose={onClose} width={760}
      footer={<><span className="faint" style={{ marginRight: 'auto' }}>Imports are idempotent: importing the same file again adds nothing.</span>
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn on" disabled={!canCommit} onClick={() => void run(true)}>{plan && plan.newFills ? `Import ${plan.newTrades} trade${plan.newTrades === 1 ? '' : 's'}` : 'Import'}</button></>}>
      <div className="col" style={{ gap: 12 }}>
        <div className="jimp-grid">
          <label><span className="label">File</span><input className="input" type="file" accept=".csv,.txt,text/csv" onChange={(e) => void pick(e.target.files?.[0])} aria-label="CSV file" /></label>
          <label><span className="label">Format</span>
            <select className="input" value={opt.preset} onChange={(e) => { setMapping({}); change({ preset: e.target.value }); }}>
              <option value="auto">Detect automatically</option>
              {PRESETS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              <option value="custom">Other — map columns myself</option>
            </select></label>
          <label><span className="label">Times in the file are</span>
            <select className="input" value={opt.tz} onChange={(e) => change({ tz: e.target.value })}>
              {[...(TZS.some(([z]) => z === local) ? [] : [[local, `This computer (${local})`] as [string, string]]), ...TZS].map(([z, l]) => <option key={z} value={z}>{z === local ? `${l} — this computer` : l}</option>)}
            </select></label>
          <label><span className="label">Date order</span><Seg value={opt.dateOrder} onChange={(v) => change({ dateOrder: v })} options={[['auto', 'Auto'], ['mdy', 'M/D/Y'], ['dmy', 'D/M/Y']] as const} /></label>
          <label><span className="label">Account (if the file has none)</span><input className="input" value={opt.account} placeholder="IMPORTED" onChange={(e) => setOpt({ ...opt, account: e.target.value })} onBlur={() => change({})} /></label>
          <label className="row" style={{ gap: 6, alignSelf: 'end' }}><input type="checkbox" checked={opt.simulated} onChange={(e) => change({ simulated: e.target.checked })} />These are paper / sim trades</label>
        </div>
        {plan?.preset && <div className="faint"><b>{plan.preset.name}.</b> {plan.preset.howTo}</div>}
        {!file && <div className="empty">Choose a CSV exported from Tradovate, Rithmic R|Trader Pro, NinjaTrader 8 or TradingView — or any CSV with time, symbol, side, quantity and price columns. Nothing is saved until you press Import.</div>}
        {err && <div className="banner bad">{err}</div>}
        {done && <div className="banner ok">{done}</div>}
        {plan && shape && plan.header.length > 0 && (plan.missing.length > 0 || opt.preset === 'custom' || Object.keys(mapping).length > 0) && (
          <details open={plan.missing.length > 0}><summary>Column mapping{plan.missing.length ? ` — ${plan.missing.length} needed` : ''}</summary>
            <div className="jimp-map">{FIELDS[shape].map((fld) => (
              <label key={fld}><span className={`label${plan.missing.includes(fld) ? ' down' : ''}`}>{fld}</span>
                <select className="input" value={plan.mapping[fld] ?? ''} onChange={(e) => remap(fld, e.target.value)}>
                  <option value="">—</option>{plan.header.map((h) => <option key={h} value={h}>{h}</option>)}</select></label>))}
            </div></details>)}
        {plan && !plan.missing.length && plan.preset && <>
          <div className="jimp-stats">
            <div><b>{plan.rows}</b><span>rows</span></div>
            <div><b className={plan.newTrades ? 'up' : ''}>{plan.newTrades}</b><span>new trades</span></div>
            <div><b>{plan.newFills}</b><span>new fills</span></div>
            <div><b>{plan.alreadyImported}</b><span>already imported</span></div>
            <div><b>{plan.likelyRecorded}</b><span>already recorded live</span></div>
            <div><b className={plan.net >= 0 ? 'up' : 'down'}>{money(plan.net)}</b><span>net of new trades</span></div>
          </div>
          {plan.range && <div className="faint">New fills from {time(plan.range.from, tz, 'full')} to {time(plan.range.to, tz, 'full')} (shown in your display timezone). If those times look shifted, change “Times in the file are”.</div>}
          {plan.likelyRecorded > 0 && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={opt.keepLikelyRecorded} onChange={(e) => change({ keepLikelyRecorded: e.target.checked })} />Import the {plan.likelyRecorded} fills that match ones a broker connection already recorded (same price, size and time within 2 s) anyway</label>}
          {plan.warnings.map((w, i) => <div key={i} className="banner warn">{w}</div>)}
          {Object.keys(plan.skipped).length > 0 && <div className="faint">Skipped: {Object.entries(plan.skipped).map(([k, v]) => `${v} × ${k}`).join(' · ')}</div>}
          {plan.errors.length > 0 && <details><summary className="down">{plan.errors.length} row{plan.errors.length > 1 ? 's' : ''} could not be read (not imported)</summary><ul>{plan.errors.slice(0, 50).map((e) => <li key={e.row}>Row {e.row}: {e.issue}</li>)}</ul></details>}
          {plan.sample.length > 0 && <table className="jimp-table"><thead><tr><th>Time</th><th>Contract</th><th>Side</th><th className="num">Qty</th><th className="num">Price</th></tr></thead>
            <tbody>{plan.sample.map((s, i) => <tr key={i}><td>{time(s.t, tz, 'full')}</td><td>{s.contract}</td><td className={s.side > 0 ? 'up' : 'down'}>{s.side > 0 ? 'Buy' : 'Sell'}</td><td className="num">{s.qty}</td><td className="num">{s.price}</td></tr>)}</tbody></table>}
        </>}
        {imports.length > 0 && <details><summary>Previous imports ({imports.length})</summary>
          {imports.map((b) => <div key={b.id} className="row" style={{ gap: 8, padding: '4px 0' }}><span>{b.file}</span><span className="faint">{time(b.at, tz, 'full')} · {b.trades} trades · {b.fills} fills</span><span className="sp" />
            <button className="btn sm ghost danger" onClick={() => { if (confirm(`Remove the ${b.fills} fills imported from ${b.file}? A snapshot is saved first.`)) void undo(b.id); }}>Undo import</button></div>)}
        </details>}
      </div>
    </Modal>
  );
}

// ── Backup & restore ────────────────────────────────────────────────────────
interface Counts { fills: number; annotations: number; days: number; setups: number; edits: number; screenshots: number }
interface RestoreResp { ok: boolean; reason?: string; current?: Counts; incoming?: Counts; added?: Record<string, number>; conflicts?: number; warnings?: string[]; exportedAt?: string | null; snapshot?: string }
const countLine = (c: Counts) => `${c.fills} fills · ${c.annotations} trade notes · ${c.screenshots} screenshots · ${c.days} day notes · ${c.setups} setups`;

export function BackupModal({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false), [err, setErr] = useState(''), [msg, setMsg] = useState('');
  const [backup, setBackup] = useState<{ name: string; json: unknown } | null>(null);
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [pv, setPv] = useState<RestoreResp | null>(null);
  const download = async () => {
    setBusy(true); setErr('');
    try {
      const b = await feed.api<{ counts: Counts }>('/api/journal/backup');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(b)], { type: 'application/json' }));
      a.download = `tradepro-journal-${new Date().toISOString().slice(0, 10)}.json`; a.click(); URL.revokeObjectURL(a.href);
      setMsg(`Backup downloaded: ${countLine(b.counts)}.`);
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const preview = async (json: unknown, m = mode) => {
    setBusy(true); setErr(''); setPv(null);
    try { const r = await feed.api<RestoreResp>('/api/journal/restore', { backup: json, mode: m, commit: false }); if (!r.ok) setErr(r.reason ?? 'Not a valid backup'); else setPv(r); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const pick = async (fl: File | undefined) => {
    if (!fl) return;
    setMsg('');
    try { const json = JSON.parse(await fl.text()); setBackup({ name: fl.name, json }); void preview(json); }
    catch { setErr('That file is not valid JSON.'); setBackup(null); }
  };
  const apply = async () => {
    if (!backup) return;
    if (mode === 'replace' && !confirm('Replace your whole journal with this backup? Your current journal is saved as a snapshot first, so this can be undone by restoring that snapshot.')) return;
    setBusy(true);
    const r = await feed.api<RestoreResp>('/api/journal/restore', { backup: backup.json, mode, commit: true });
    setBusy(false);
    if (!r.ok) setErr(r.reason ?? 'Restore failed');
    else { setMsg(`${mode === 'merge' ? 'Merged' : 'Restored'}. Your previous journal was saved as data/backups/${r.snapshot}.`); setBackup(null); setPv(null); }
  };
  return (
    <Modal title="Backup & restore" onClose={onClose} width={620} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <div className="col" style={{ gap: 14 }}>
        <div className="col" style={{ gap: 6 }}>
          <b>Back up</b>
          <span className="faint">One JSON file with everything: fills, stops, notes, tags, grades, screenshots, day plans, setups, settings and the edit log. The gateway also keeps a daily copy (last 30 days) and a snapshot before every import or restore in <code>data/backups</code>.</span>
          <div><button className="btn on" disabled={busy} onClick={() => void download()}>Download backup</button></div>
        </div>
        <div className="col" style={{ gap: 6 }}>
          <b>Restore</b>
          <input className="input" type="file" accept=".json,application/json" onChange={(e) => void pick(e.target.files?.[0])} aria-label="Backup file" />
          <Seg value={mode} onChange={(v) => { setMode(v); if (backup) void preview(backup.json, v); }} options={[['merge', 'Merge — add what’s missing'], ['replace', 'Replace everything']] as const} />
          {pv && pv.current && pv.incoming && <div className="col" style={{ gap: 4 }}>
            {pv.exportedAt && <span className="faint">Backup made {new Date(pv.exportedAt).toLocaleString()}</span>}
            <span>Now: {countLine(pv.current)}</span>
            <span>Backup: {countLine(pv.incoming)}</span>
            {mode === 'merge' && pv.added && <span className={Object.values(pv.added).some(Boolean) ? 'up' : 'faint'}>Merge adds {pv.added.fills} fills, {pv.added.annotations} trade notes, {pv.added.days} day notes, {pv.added.setups} setups{pv.conflicts ? ` · ${pv.conflicts} notes differ — your current version is kept` : ''}.</span>}
            {mode === 'replace' && <span className="down">Replace discards everything not in the backup (after saving a snapshot).</span>}
            {pv.warnings?.map((w, i) => <div key={i} className="banner warn">{w}</div>)}
            <div><button className={`btn ${mode === 'replace' ? 'danger' : 'on'}`} disabled={busy} onClick={() => void apply()}>{mode === 'merge' ? 'Merge backup' : 'Replace journal'}</button></div>
          </div>}
        </div>
        {err && <div className="banner bad">{err}</div>}
        {msg && <div className="banner ok">{msg}</div>}
      </div>
    </Modal>
  );
}

// ── Printable report (Save as PDF) ──────────────────────────────────────────
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function groupRows(trades: JournalTradeV2[], key: (t: JournalTradeV2) => string) {
  const m = new Map<string, JournalTradeV2[]>();
  for (const t of trades) { const k = key(t) || '(none)'; const l = m.get(k); if (l) l.push(t); else m.set(k, [t]); }
  return [...m.entries()].map(([k, ts]) => {
    const w = ts.filter((t) => t.outcome === 'win').length, l = ts.filter((t) => t.outcome === 'loss').length;
    const rs = ts.filter((t) => t.risk.r != null).map((t) => t.risk.r!);
    return { k, n: ts.length, net: ts.reduce((a, t) => a + t.net, 0), wr: w + l ? w / (w + l) : null, r: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null, rn: rs.length };
  }).sort((a, b) => b.n - a.n);
}

function equitySvg(trades: JournalTradeV2[]): string {
  const ts = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  if (ts.length < 2) return '';
  let c = 0; const pts = [0, ...ts.map((t) => (c += t.net))];
  const W = 700, H = 160, lo = Math.min(0, ...pts), hi = Math.max(0, ...pts), span = hi - lo || 1;
  const x = (i: number) => (i / (pts.length - 1)) * W, y = (v: number) => H - ((v - lo) / span) * H;
  return `<svg viewBox="-2 -6 ${W + 4} ${H + 12}" width="100%" height="${H + 12}" role="img" aria-label="Equity curve"><line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}" stroke="#bbb" stroke-dasharray="3 3"/><polyline fill="none" stroke="#1f6feb" stroke-width="1.6" points="${pts.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/><text x="2" y="10" font-size="10" fill="#666">${usd(hi)}</text><text x="2" y="${H}" font-size="10" fill="#666">${usd(lo)}</text></svg>`;
}

export function reportHtml(trades: JournalTradeV2[], o: { title: string; scope: string; tz: string; generatedAt: number; maxRows: number }): string {
  const ts = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  const s = summarize([...ts].sort((a, b) => a.exitTime - b.exitTime).map((t) => ({ net: t.net, r: t.risk.r, outcome: t.outcome, exitTime: t.exitTime, tradingDate: t.tradingDate, costs: t.costs, gross: t.gross })));
  const fmtT = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: o.tz, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const paper = ts.filter((t) => t.simulated).length, imported = ts.filter((t) => t.source === 'imported').length, simCtx = ts.filter((t) => t.context?.provenance.simulated).length, withR = ts.filter((t) => t.risk.r != null).length;
  const iv = (x: { value: number; lo: number | null; hi: number | null } | null, f: (v: number) => string) => (x ? `${f(x.value)}${x.lo != null && x.hi != null ? ` <small>(95% ${f(x.lo)} to ${f(x.hi)})</small>` : ''}` : '—');
  const table = (title: string, rows: ReturnType<typeof groupRows>) => `<h2>${esc(title)}</h2><table><thead><tr><th>${esc(title.replace(/^By (.)/, (_, c: string) => c.toUpperCase()))}</th><th class="n">Trades</th><th class="n">Net</th><th class="n">Win rate</th><th class="n">Avg R</th></tr></thead><tbody>${rows.map((r) => `<tr class="${r.n < 15 ? 'thin' : ''}"><td>${esc(r.k)}</td><td class="n">${r.n}</td><td class="n ${r.net < 0 ? 'neg' : 'pos'}">${usd(r.net)}</td><td class="n">${r.wr == null ? '—' : pctf(r.wr)}</td><td class="n">${r.r == null ? '—' : `${rf(r.r)} <small>n=${r.rn}</small>`}</td></tr>`).join('')}</tbody></table>`;
  const rows = ts.slice(-o.maxRows);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(o.title)}</title><style>
  @page { size: A4; margin: 14mm; } * { box-sizing: border-box; }
  body { font: 11px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; color: #111; margin: 0; padding: 18px; background: #fff; }
  h1 { font-size: 20px; margin: 0 0 2px; } h2 { font-size: 13px; margin: 18px 0 6px; border-bottom: 1px solid #ddd; padding-bottom: 3px; break-after: avoid; }
  .sub { color: #555; margin-bottom: 10px; } small { color: #777; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; } .kpi { border: 1px solid #ddd; border-radius: 4px; padding: 6px 8px; } .kpi b { display: block; font-size: 14px; } .kpi span { color: #666; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; } th, td { text-align: left; padding: 3px 5px; border-bottom: 1px solid #eee; } th { color: #555; font-weight: 600; font-size: 10px; } .n { text-align: right; }
  tr { break-inside: avoid; } .pos { color: #137333; } .neg { color: #b3261e; } .thin td { color: #888; }
  .note { background: #f6f7f9; border: 1px solid #e3e5e8; border-radius: 4px; padding: 6px 8px; margin: 8px 0; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media print { body { padding: 0; } }
  </style></head><body>
  <h1>${esc(o.title)}</h1>
  <div class="sub">${esc(o.scope)} · ${ts.length ? `${esc(ts[0].tradingDate)} to ${esc(ts[ts.length - 1].tradingDate)}` : 'no trades'} · generated ${esc(new Date(o.generatedAt).toLocaleString('en-US', { timeZone: o.tz }))} (${esc(o.tz)})</div>
  ${paper || simCtx || imported ? `<div class="note">${paper ? `<b>${paper} of ${ts.length} trades are paper/simulated fills — hypothetical results, not real trading performance.</b> ` : ''}${imported ? `${imported} trades were imported from CSV. ` : ''}${simCtx ? `${simCtx} trades have market context computed from simulated prices.` : ''}</div>` : ''}
  ${s.earlySignal ? `<div class="note">Only ${s.n} trades: every figure here is an early signal, not a conclusion.</div>` : ''}
  <h2>Summary</h2>
  <div class="kpis">
   <div class="kpi"><span>Net P&amp;L</span><b class="${s.net < 0 ? 'neg' : 'pos'}">${usd(s.net)}</b><small>gross ${usd(s.gross)} · costs ${usd(s.costs)}</small></div>
   <div class="kpi"><span>Trades</span><b>${s.n}</b><small>${s.wins} W · ${s.losses} L · ${s.breakevens} BE</small></div>
   <div class="kpi"><span>Win rate</span><b>${s.winRate ? pctf(s.winRate.value) : '—'}</b><small>${s.winRate && s.winRate.lo != null ? `95% ${pctf(s.winRate.lo)}–${pctf(s.winRate.hi)}` : ''}</small></div>
   <div class="kpi"><span>Profit factor</span><b>${s.profitFactor === 'no-losses' ? 'no losses' : s.profitFactor == null ? '—' : s.profitFactor.toFixed(2)}</b></div>
   <div class="kpi"><span>Expectancy / trade</span><b>${iv(s.expectancy, usd)}</b></div>
   <div class="kpi"><span>Avg R</span><b>${iv(s.expectancyR, (v) => rf(v))}</b><small>${withR} of ${ts.length} trades have R</small></div>
   <div class="kpi"><span>Max drawdown</span><b class="neg">${usd(-Math.abs(s.maxDrawdown))}</b></div>
   <div class="kpi"><span>Best / worst day</span><b>${s.bestDay ? usd(s.bestDay.net) : '—'} / ${s.worstDay ? usd(s.worstDay.net) : '—'}</b><small>${esc(s.bestDay?.date ?? '')} · ${esc(s.worstDay?.date ?? '')}</small></div>
  </div>
  ${ts.length >= 2 ? `<h2>Equity (net, by exit)</h2>${equitySvg(ts)}` : ''}
  <div class="two"><div>${table('By setup', groupRows(ts, (t) => t.annotation.setup))}</div><div>${table('By session', groupRows(ts, (t) => SESSION_LABEL[t.session] ?? t.session))}</div></div>
  <div class="two"><div>${table('By weekday', groupRows(ts, (t) => dowName(t.entryTime)))}</div><div>${table('By instrument', groupRows(ts, (t) => t.symbol))}</div></div>
  <p><small>Grey rows have fewer than 15 trades (early signal). Win rate excludes breakevens. Definitions: docs/METRICS.md.</small></p>
  <h2>Trades${rows.length < ts.length ? ` (last ${rows.length} of ${ts.length})` : ''}</h2>
  <table><thead><tr><th>Entry (${esc(o.tz)})</th><th>Contract</th><th>Side</th><th class="n">Qty</th><th class="n">Entry</th><th class="n">Exit</th><th class="n">Net</th><th class="n">R</th><th>Setup</th><th>Grade</th></tr></thead><tbody>
  ${rows.map((t) => `<tr><td>${esc(fmtT(t.entryTime))}</td><td>${esc(t.contract)}${t.simulated ? ' <small>paper</small>' : ''}</td><td>${t.side > 0 ? 'Long' : 'Short'}</td><td class="n">${t.qty}</td><td class="n">${t.entryAvg}</td><td class="n">${t.exitAvg}</td><td class="n ${t.net < 0 ? 'neg' : 'pos'}">${usd(t.net)}</td><td class="n">${t.risk.r == null ? '—' : rf(t.risk.r)}</td><td>${esc(t.annotation.setup)}</td><td>${t.annotation.grade ?? ''}</td></tr>`).join('')}
  </tbody></table>
  <p><small>Trade Pro journal report. Figures are computed from recorded fills; not financial advice.</small></p>
  </body></html>`;
}

export function ReportModal({ trades, filtered, onClose }: { trades: JournalTradeV2[]; filtered: boolean; onClose: () => void }) {
  const tz = useTz();
  const [range, setRange] = useState<'all' | '30' | 'month' | 'week'>('all');
  const [now] = useState(() => Date.now());
  const frame = useRef<HTMLIFrameElement>(null);
  const sel = useMemo(() => {
    if (range === 'all') return trades;
    const d = new Date(now);
    const from = range === '30' ? now - 30 * 86_400_000 : range === 'week' ? now - 7 * 86_400_000 : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    return trades.filter((t) => t.exitTime >= from);
  }, [trades, range, now]);
  const scope = `${filtered ? 'Current journal filters' : 'All trades'}${range === 'all' ? '' : range === '30' ? ', last 30 days' : range === 'week' ? ', last 7 days' : ', this month'}`;
  const html = useMemo(() => reportHtml(sel, { title: 'Trading journal report', scope, tz, generatedAt: now, maxRows: 400 }), [sel, scope, tz, now]);
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    a.download = `tradepro-report-${new Date(now).toISOString().slice(0, 10)}.html`; a.click(); URL.revokeObjectURL(a.href);
  };
  return (
    <Modal title="PDF report" onClose={onClose} width={900}
      footer={<><span className="faint" style={{ marginRight: 'auto' }}>{sel.length} trades · {scope}</span>
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn" disabled={!sel.length} onClick={download}>Download HTML</button>
        <button className="btn on" disabled={!sel.length} onClick={() => frame.current?.contentWindow?.print()}>Print / Save as PDF</button></>}>
      <div className="col" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <Seg value={range} onChange={setRange} options={[['all', 'All'], ['30', '30 days'], ['month', 'This month'], ['week', '7 days']] as const} />
          <span className="faint">In the print dialog choose “Save as PDF”. Paper trades and small samples are labelled in the report.</span>
        </div>
        <iframe ref={frame} className="jreport" title="Report preview" srcDoc={html} sandbox="allow-modals allow-same-origin" />
      </div>
    </Modal>
  );
}
