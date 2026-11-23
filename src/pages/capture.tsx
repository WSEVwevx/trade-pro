/**
 * CAPTURE · Getting what happened into the journal: the plan before the open, fills from the broker's file, minute
 * bars, and the broker's statement to check them against. Every write says when it was written.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CUSTOM, PRESETS, type Field } from '../../shared/journal/importer';
import { daySchedule } from '../../shared/journal/spec';
import { note } from '../../shared/journal/doc';
import { reconcile } from '../../shared/journal/capture';
import { addDays } from '../../shared/journal/capture';
import { SYMBOLS, type Sym } from '../../shared/types';
import type { BarsResult, ImportResult, ReconResult } from '../data/source';
import { takeShared } from '../data/incoming';
import { href, useRoute } from '../router';
import { useApp } from '../state';
import { Head, Problem } from '../ui/chrome';
import { PriceInput } from '../ui/price';
import { dateLong, dateShort, etDay, Money, money, price, time } from '../ui/num';

const TABS = [
  { k: 'plan', label: 'Plan', q: 'Before the open' },
  { k: 'import', label: 'Fills', q: 'From the broker’s file' },
  { k: 'bars', label: 'Bars', q: 'Minute bars for traded days' },
  { k: 'statement', label: 'Statement', q: 'Check against the broker' },
] as const;
type Tab = (typeof TABS)[number]['k'];

export function Capture() {
  const { q } = useRoute(), tab = (TABS.find((t) => t.k === q.get('tab'))?.k ?? 'plan') as Tab;
  return (
    <div className="page capture">
      <Head q="What did I really do? Put it on the record." title="Capture" />
      <nav className="tabs" aria-label="Capture">
        {TABS.map((t) => <a key={t.k} href={href('capture', { tab: t.k })} className="tab" aria-current={tab === t.k ? 'page' : undefined}>{t.label}<small>{t.q}</small></a>)}
      </nav>
      {tab === 'plan' ? <PlanDesk /> : tab === 'import' ? <ImportFills /> : tab === 'bars' ? <ImportBars /> : <StatementCheck />}
    </div>
  );
}

// ── Plan ────────────────────────────────────────────────────────────────
interface Level { name: string; price: number | null }
interface Scenario { if: string; then: string; setup: string }
interface Plan { bias: '' | 'long' | 'short' | 'neutral'; levels: Level[]; scenarios: Scenario[]; maxRisk: number | null; experiment: string; notes: string }
const EMPTY: Plan = { bias: '', levels: [{ name: 'Overnight high', price: null }, { name: 'Prior close', price: null }, { name: 'Overnight low', price: null }], scenarios: [{ if: '', then: '', setup: '' }], maxRisk: null, experiment: '', notes: '' };

/** The next session whose open has not passed: plans are written before, never after. */
function nextSession(today: string, now: number): string {
  for (let i = 0; i < 10; i++) { const d = addDays(today, i), r = daySchedule(d).rth; if (r && r.open > now) return d; }
  return today;
}

function PlanDesk() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!, testify = useApp((s) => s.testify);
  const date = nextSession(snap.today, snap.now), cell = snap.notes[`day:${date}`]?.plan;
  const last = useMemo(() => { const days = Object.keys(snap.notes).filter((k) => k.startsWith('day:') && snap.notes[k].plan && k < `day:${date}`).sort(); return days.length ? (snap.notes[days.at(-1)!].plan.v as Plan) : null; }, [snap, date]);
  const [p, setP] = useState<Plan>(() => (cell?.v as Plan) ?? { ...EMPTY, experiment: last?.experiment ?? '', maxRisk: last?.maxRisk ?? null });
  const [mood, setMood] = useState<number>(note(snap.notes, `day:${date}`, 'checkin', { mood: 3 } as { mood: number }).mood);
  const [energy, setEnergy] = useState<number>(note(snap.notes, `day:${date}`, 'checkin', { energy: 3 } as { energy: number }).energy);
  const set = <K extends keyof Plan>(k: K, v: Plan[K]) => setP((x) => ({ ...x, [k]: v }));
  const lock = daySchedule(date).rth!.open;
  const save = () => testify([{ subject: `day:${date}`, field: 'plan', value: { ...p, levels: p.levels.filter((l) => l.name.trim()), scenarios: p.scenarios.filter((s) => s.if.trim() || s.then.trim()) } }, { subject: `day:${date}`, field: 'checkin', value: { mood, energy, note: '' } }]);
  return (
    <section className="sec" aria-labelledby="plan-h">
      <h2 id="plan-h" className="label">Plan for {dateLong(date)}</h2>
      <form className="desk" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <p className="muted">Locks at the regular open, {time(lock)} ET{cell ? ` · version ${cell.n} written ${dateShort(etDay(cell.at))} ${time(cell.at)}` : ' · not written yet'}. After the open, write session notes instead.</p>
        <Row label="Bias">
          <div className="seg" role="radiogroup" aria-label="Bias">{(['long', 'short', 'neutral'] as const).map((b) => <button type="button" key={b} role="radio" aria-checked={p.bias === b} className="seg-b" onClick={() => set('bias', p.bias === b ? '' : b)}>{b[0].toUpperCase() + b.slice(1)}</button>)}</div>
        </Row>
        <Row label="Levels">
          <div className="grid-list">
            {p.levels.map((l, i) => (
              <div className="pair" key={i}>
                <input aria-label={`Level ${i + 1} name`} value={l.name} onChange={(e) => set('levels', p.levels.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <PriceInput label={`Level ${i + 1} price`} placeholder="Price" value={l.price} onChange={(v) => set('levels', p.levels.map((x, j) => (j === i ? { ...x, price: v } : x)))} />
              </div>
            ))}
            <button type="button" className="link" onClick={() => set('levels', [...p.levels, { name: '', price: null }])}>Add a level</button>
          </div>
        </Row>
        <Row label="If, then">
          <div className="grid-list">
            {p.scenarios.map((s, i) => (
              <div className="scen-in" key={i}>
                <input aria-label={`Scenario ${i + 1}: if`} placeholder="If price…" value={s.if} onChange={(e) => set('scenarios', p.scenarios.map((x, j) => (j === i ? { ...x, if: e.target.value } : x)))} />
                <input aria-label={`Scenario ${i + 1}: then`} placeholder="then I…" value={s.then} onChange={(e) => set('scenarios', p.scenarios.map((x, j) => (j === i ? { ...x, then: e.target.value } : x)))} />
                <input aria-label={`Scenario ${i + 1}: setup`} placeholder="Setup" list="setups" value={s.setup} onChange={(e) => set('scenarios', p.scenarios.map((x, j) => (j === i ? { ...x, setup: e.target.value } : x)))} />
              </div>
            ))}
            <button type="button" className="link" onClick={() => set('scenarios', [...p.scenarios, { if: '', then: '', setup: '' }])}>Add a scenario</button>
          </div>
          <datalist id="setups">{d.setups.map((s) => <option key={s} value={s} />)}</datalist>
        </Row>
        <Row label="Most I will lose today"><input type="number" inputMode="decimal" min={0} step={50} aria-label="Most I will lose today, in dollars" value={p.maxRisk ?? ''} onChange={(e) => set('maxRisk', e.target.value === '' ? null : Math.max(0, Number(e.target.value)))} /></Row>
        <Row label="Trying"><input className="wide-in" aria-label="One thing I am trying" placeholder="One behaviour, for today" value={p.experiment} onChange={(e) => set('experiment', e.target.value)} /></Row>
        <Row label="How I am">
          <div className="row-start">
            <Scale label="Mood" value={mood} onChange={setMood} /><Scale label="Energy" value={energy} onChange={setEnergy} />
          </div>
        </Row>
        <div className="row-end"><button className="btn primary">{cell ? 'Save a new version' : 'Save the plan'}</button></div>
      </form>
    </section>
  );
}
const Row = ({ label, children }: { label: string; children: ReactNode }) => <div className="fld-row"><span className="fld-l">{label}</span><div>{children}</div></div>;
function Scale({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return <div className="seg" role="radiogroup" aria-label={label}><span className="seg-l">{label}</span>{[1, 2, 3, 4, 5].map((v) => <button type="button" key={v} role="radio" aria-checked={value === v} className="seg-b num" onClick={() => onChange(v)}>{v}</button>)}</div>;
}
// ── Fills ───────────────────────────────────────────────────────────────
const ZONES = ['America/New_York', 'America/Chicago', 'UTC', 'Europe/London'];
const FIELD_LABEL: Partial<Record<Field, string>> = { symbol: 'Contract', side: 'Buy or sell', qty: 'Quantity', price: 'Price', time: 'Time', buyPrice: 'Buy price', sellPrice: 'Sell price', buyTime: 'Buy time', sellTime: 'Sell time', direction: 'Direction', entryPrice: 'Entry price', exitPrice: 'Exit price', entryTime: 'Entry time', exitTime: 'Exit time' };

function useFile() {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null), [over, setOver] = useState(false);
  const pick = async (f: File | undefined | null) => { if (f) setFile({ name: f.name, text: await f.text() }); };
  const drop = { onDragOver: (e: React.DragEvent) => { e.preventDefault(); setOver(true); }, onDragLeave: () => setOver(false), onDrop: (e: React.DragEvent) => { e.preventDefault(); setOver(false); void pick(e.dataTransfer.files[0]); } };
  return { file, setFile, over, pick, drop };
}
function DropZone({ f, accept, hint }: { f: ReturnType<typeof useFile>; accept: string; hint: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className={`drop ${f.over ? 'over' : ''}`} {...f.drop}>
      <p>{f.file ? <><strong>{f.file.name}</strong> · {Math.max(0, f.file.text.split(/\r?\n/).filter((l) => l.trim()).length - 1)} lines after the header</> : hint}</p>
      <div className="row-start">
        <button type="button" className="btn" onClick={() => input.current?.click()}>{f.file ? 'Choose another file' : 'Choose a file'}</button>
        <input ref={input} type="file" accept={accept} hidden onChange={(e) => void f.pick(e.target.files?.[0])} aria-label="File" />
        <span className="muted">or drop it here, or</span>
        <button type="button" className="link" onClick={async () => { const t = await navigator.clipboard?.readText().catch(() => ''); if (t) f.setFile({ name: 'pasted text', text: t }); }}>paste from the clipboard</button>
      </div>
      <details className="paste">
        <summary>Or paste a table copied from a web page or spreadsheet</summary>
        <textarea rows={4} aria-label="Pasted table" placeholder="Columns separated by tabs, commas or semicolons; the first line names them." onChange={(e) => f.setFile(e.target.value.trim() ? { name: 'pasted table', text: e.target.value } : null)} />
      </details>
    </div>
  );
}

function ImportFills() {
  const snap = useApp((s) => s.snap)!, source = useApp((s) => s.source), load = useApp((s) => s.load), { q } = useRoute();
  const f = useFile();
  // A file shared to the app or opened with it arrives here once.
  useEffect(() => { if (q.get('shared') === '1') void takeShared().then((x) => { if (x) f.setFile(x); }); }, [q.get('shared')]); // eslint-disable-line react-hooks/exhaustive-deps
  const [preset, setPreset] = useState('auto'), [tz, setTz] = useState('America/New_York'), [account, setAccount] = useState(''), [sim, setSim] = useState(false);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [res, setRes] = useState<ImportResult | null>(null), [busy, setBusy] = useState(false), [done, setDone] = useState<string | null>(null);
  const opts = () => ({ text: f.file!.text, file: f.file!.name, preset: Object.keys(mapping).length ? 'custom' : preset, tz, account: account || undefined, simulated: sim, mapping: Object.keys(mapping).length ? mapping : undefined });
  const preview = async () => { if (!f.file) return; setBusy(true); setDone(null); setRes(await source.importCsv(opts(), false)); setBusy(false); };
  const commit = async () => {
    setBusy(true); const r = await source.importCsv(opts(), true); setBusy(false);
    if (r.ok && r.batchId) {
      const id = r.batchId; setDone(`${r.plan.newFills} fills imported as ${r.plan.newTrades} trades.`); setRes(null); f.setFile(null); await load();
      useApp.getState().offerUndo(`${r.plan.newFills} fills imported.`, () => void source.undoImport(id).then(() => load()));
    } else setRes(r);
  };
  const plan = res?.ok ? res.plan : null;
  const required = plan ? (PRESETS.find((p) => p.id === plan.preset?.id) ?? CUSTOM).required : CUSTOM.required;
  return (
    <section className="sec" aria-labelledby="imp-h">
      <h2 id="imp-h" className="label">Fills from your broker</h2>
      <div className="desk">
        <DropZone f={f} accept=".csv,.txt,text/csv" hint="A CSV export of fills, orders or trades from Tradovate, Rithmic, NinjaTrader or TradingView." />
        <div className="fld-row"><span className="fld-l">Format</span><select aria-label="Format" value={preset} onChange={(e) => setPreset(e.target.value)}><option value="auto">Recognise it</option>{PRESETS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
        <div className="fld-row"><span className="fld-l">Times are in</span><select aria-label="Time zone of the file" value={tz} onChange={(e) => setTz(e.target.value)}>{ZONES.map((z) => <option key={z}>{z}</option>)}</select></div>
        <div className="fld-row"><span className="fld-l">Account, if the file has none</span><input aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value)} /></div>
        <label className="chk"><input type="checkbox" checked={sim} onChange={(e) => setSim(e.target.checked)} /> These are paper trades (kept apart from real ones)</label>
        <div className="row-end"><button className="btn" disabled={!f.file || busy} onClick={() => void preview()}>{busy ? 'Reading…' : 'Preview'}</button></div>
      </div>
      {done ? <p className="ok" role="status">{done}</p> : null}
      {res && !res.ok ? <Problem title="The file could not be read">{res.reason}</Problem> : null}
      {plan ? (
        <div className="preview" aria-live="polite">
          <p className="pv-head">{plan.preset ? <>Read as <strong>{plan.savedMapping ? 'your saved mapping for these columns' : plan.preset.name}</strong>.</> : <strong>The format was not recognised.</strong>} {plan.rows} rows · {plan.newFills} new fills · {plan.newTrades} new trades{plan.newTrades ? <> · net <Money v={plan.net} digits={2} /></> : null}{plan.range ? <> · {dateShort(etDay(plan.range.from))} to {dateShort(etDay(plan.range.to))}</> : null}</p>
          {plan.preset?.howTo ? <p className="muted small">{plan.preset.howTo}</p> : null}
          {plan.alreadyImported ? <p className="muted">{plan.alreadyImported} fills are already in the journal and will be skipped.</p> : null}
          {plan.likelyRecorded ? <p className="muted">{plan.likelyRecorded} fills look like ones already recorded and will be skipped.</p> : null}
          {Object.entries(plan.skipped).map(([why, n]) => <p key={why} className="muted">{n} rows skipped: {why}.</p>)}
          {plan.warnings.map((w) => <p key={w} className="warn-t">{w}</p>)}
          {plan.missing.length || !plan.preset ? (
            <div className="mapping">
              <p>Say which column holds each of these:</p>
              {required.map((k) => <div key={k} className="fld-row"><span className="fld-l">{FIELD_LABEL[k] ?? k}</span><select aria-label={FIELD_LABEL[k] ?? k} value={mapping[k] ?? ''} onChange={(e) => setMapping((m) => ({ ...m, [k]: e.target.value }))}><option value="">—</option>{plan.header.map((h) => <option key={h}>{h}</option>)}</select></div>)}
              <div className="row-end"><button className="btn" onClick={() => void preview()}>Read again</button></div>
            </div>
          ) : null}
          {plan.errors.length ? <details className="errs" open><summary>{plan.errors.length} row{plan.errors.length === 1 ? '' : 's'} could not be read</summary><ul>{plan.errors.slice(0, 12).map((e) => <li key={e.row}><span className="num">row {e.row}</span> {e.issue}</li>)}</ul></details> : null}
          {plan.sample.length ? (
            <table className="mini"><caption className="label">First fills</caption><thead><tr><th>Time</th><th>Contract</th><th>Side</th><th className="r">Qty</th><th className="r">Price</th></tr></thead>
              <tbody>{plan.sample.map((s, i) => <tr key={i}><td className="num">{new Date(s.t).toISOString().slice(0, 16).replace('T', ' ')} UTC</td><td>{s.contract}</td><td>{s.side > 0 ? 'Buy' : 'Sell'}</td><td className="r num">{s.qty}</td><td className="r num">{price(s.price)}</td></tr>)}</tbody></table>
          ) : null}
          <div className="row-end">
            <button className="btn" onClick={() => setRes(null)}>Cancel</button>
            <button className="btn primary" disabled={!plan.newFills || busy} onClick={() => void commit()}>{plan.newFills ? `Import ${plan.newFills} fills` : 'Nothing new to import'}</button>
          </div>
        </div>
      ) : null}
      <Imports />
      {source.kind === 'demo' ? <p className="muted small">Synthetic journal: imports here stay in this tab and are labelled SYNTHETIC.</p> : null}
      {snap.problem ? <p className="warn-t">{snap.problem}</p> : null}
    </section>
  );
}

function Imports() {
  const snap = useApp((s) => s.snap)!, source = useApp((s) => s.source), load = useApp((s) => s.load);
  if (!snap.imports.length) return null;
  return (
    <div className="imports">
      <h3 className="label">Earlier imports</h3>
      <ol>{[...snap.imports].reverse().slice(0, 12).map((b) => (
        <li key={b.id} className={b.undone ? 'undone' : ''}>
          <span className="num">{etDay(b.at)}</span><span>{b.file}</span><span className="num">{b.fills} fills · {b.trades} trades</span>
          {b.undone ? <span className="muted">withdrawn (kept, can come back by importing again)</span> : <button className="link" onClick={() => { useApp.setState({ undo: null }); void source.undoImport(b.id).then(() => load()); }}>Withdraw</button>}
        </li>
      ))}</ol>
    </div>
  );
}

// ── Bars ────────────────────────────────────────────────────────────────
function ImportBars() {
  const snap = useApp((s) => s.snap)!, source = useApp((s) => s.source), load = useApp((s) => s.load);
  const f = useFile();
  const [tz, setTz] = useState('America/New_York'), [sym, setSym] = useState<Sym | ''>(''), [res, setRes] = useState<BarsResult | null>(null), [done, setDone] = useState<string | null>(null);
  const o = () => ({ text: f.file!.text, file: f.file!.name, tz, symbol: sym || undefined });
  const traded = [...new Set(snap.trades.map((t) => t.tradingDate))].sort().slice(-30);
  const have = new Set(Object.values(snap.bars).flat());
  const need = traded.filter((d) => !have.has(d));
  return (
    <section className="sec" aria-labelledby="bars-h">
      <h2 id="bars-h" className="label">Minute bars</h2>
      <div className="desk">
        <p className="muted">Bars are kept only for days you traded and the session before. They give each trade its excursion, context and replay. Nothing is fetched from the internet.</p>
        {need.length ? <p>Missing for {need.length} of your last {traded.length} traded days: <span className="num wrap">{need.slice(-6).map(dateShort).join(', ')}{need.length > 6 ? '…' : ''}</span></p> : <p className="ok">Every recent traded day has bars.</p>}
        <DropZone f={f} accept=".csv,.txt" hint="A 1-minute bar export (time, open, high, low, close, volume) from your platform." />
        <div className="fld-row"><span className="fld-l">Contract</span><select aria-label="Contract" value={sym} onChange={(e) => setSym(e.target.value as Sym | '')}><option value="">From the file name</option>{SYMBOLS.map((s) => <option key={s}>{s}</option>)}</select></div>
        <div className="fld-row"><span className="fld-l">Times are in</span><select aria-label="Time zone of the file" value={tz} onChange={(e) => setTz(e.target.value)}>{ZONES.map((z) => <option key={z}>{z}</option>)}</select></div>
        <div className="row-end"><button className="btn" disabled={!f.file} onClick={async () => { setDone(null); setRes(await source.importBars(o(), false)); }}>Preview</button></div>
      </div>
      {done ? <p className="ok" role="status">{done}</p> : null}
      {res && !res.ok ? <Problem title="The file could not be read">{res.reason}</Problem> : null}
      {res?.ok ? (
        <div className="preview">
          <p className="pv-head">{res.symbol ?? 'Unknown contract'} · {res.rows} rows · {res.bars} bars read · {res.days} traded day{res.days === 1 ? '' : 's'} kept ({res.kept} bars){res.ignored ? ` · ${res.ignored} bars outside traded days ignored` : ''}</p>
          {!res.symbol ? <p className="warn-t">Choose the contract: the file name does not say.</p> : null}
          {res.conflicts.length ? <p className="muted">Already have bars for {res.conflicts.length} of these days; the first import is kept.</p> : null}
          {res.warnings.map((w) => <p key={w} className="warn-t">{w}</p>)}
          {res.errors.length ? <details className="errs"><summary>{res.errors.length} rows could not be read</summary><ul>{res.errors.slice(0, 12).map((e) => <li key={e.row}><span className="num">row {e.row}</span> {e.issue}</li>)}</ul></details> : null}
          <div className="row-end"><button className="btn primary" disabled={!res.days} onClick={async () => { const r = await source.importBars(o(), true); if (r.ok) { setDone(`Bars kept for ${r.days} day${r.days === 1 ? '' : 's'}.`); setRes(null); f.setFile(null); await load(); } else setRes(r); }}>{res.days ? `Keep bars for ${res.days} day${res.days === 1 ? '' : 's'}` : 'No traded day in this file'}</button></div>
        </div>
      ) : null}
    </section>
  );
}

// ── Statement ───────────────────────────────────────────────────────────
function StatementCheck() {
  const snap = useApp((s) => s.snap)!, testify = useApp((s) => s.testify), privacy = useApp((s) => s.privacy);
  const accounts = useMemo(() => [...new Set(snap.trades.map((t) => t.account))], [snap]);
  const [date, setDate] = useState(snap.today), [account, setAccount] = useState(accounts[0] ?? ''), [net, setNet] = useState(''), [fees, setFees] = useState(''), [contracts, setContracts] = useState('');
  const rows = reconcile(snap.trades, snap.notes).reverse();
  const [why, setWhy] = useState<Record<string, string>>({});
  const save = async () => {
    const ok = await testify([{ subject: `stmt:${date}:${account || 'all'}`, field: 'statement', value: { account, net: toNum(net), fees: fees === '' ? null : Math.abs(toNum(fees)), contracts: contracts === '' ? 0 : Math.round(toNum(contracts)), file: 'typed' } }]);
    if (ok) { setNet(''); setFees(''); setContracts(''); }
  };
  return (
    <section className="sec" aria-labelledby="st-h">
      <h2 id="st-h" className="label">The broker’s statement</h2>
      <form className="desk" onSubmit={(e) => { e.preventDefault(); if (net !== '' && Number.isFinite(toNum(net))) void save(); }}>
        <p className="muted">Type the day’s net from your broker’s daily statement. A difference means a fill is missing, doubled, or priced differently, and every number in the journal depends on that.</p>
        <div className="fld-row"><span className="fld-l">Day</span><input type="date" aria-label="Day" value={date} max={snap.today} onChange={(e) => setDate(e.target.value)} /></div>
        <div className="fld-row"><span className="fld-l">Account</span><select aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value)}>{accounts.map((a) => <option key={a}>{a}</option>)}</select></div>
        <div className="fld-row"><span className="fld-l">Net after fees</span><input inputMode="decimal" aria-label="Net after fees, in dollars" value={net} onChange={(e) => setNet(e.target.value)} placeholder="−125.50" /></div>
        <div className="fld-row"><span className="fld-l">Fees</span><input inputMode="decimal" aria-label="Fees, in dollars" value={fees} onChange={(e) => setFees(e.target.value)} /></div>
        <div className="fld-row"><span className="fld-l">Contracts traded</span><input inputMode="numeric" aria-label="Contracts traded" value={contracts} onChange={(e) => setContracts(e.target.value)} /></div>
        <div className="row-end"><button className="btn primary" disabled={net === '' || !Number.isFinite(toNum(net))}>Check this day</button></div>
      </form>
      {rows.length ? (
        <table className="mini recon"><caption className="label">Checked days</caption>
          <thead><tr><th>Day</th><th>Account</th><th className="r">Broker</th><th className="r">Journal</th><th className="r">Difference</th><th>State</th></tr></thead>
          <tbody>{rows.map((r) => { const k = `${r.date}:${r.account || 'all'}`; return (
            <tr key={k} className={r.state}>
              <td className="num"><a href={href('trades', { date: r.date })}>{r.date}</a></td><td>{r.account || 'all'}</td>
              <td className="r num">{privacy ? '•••' : money(r.broker, 2)}</td><td className="r num">{privacy ? '•••' : money(r.journal, 2)}</td><td className="r num">{privacy ? '•••' : money(r.diff, 2)}</td>
              <td>{r.state === 'match' ? 'Matches' : r.state === 'accepted' ? <span title={r.why}>Accepted: {r.why || 'no reason'}</span> : (
                <span className="row-start"><span className="due">Differs</span><input aria-label={`Reason for ${r.date}`} placeholder="Why, if you accept it" value={why[k] ?? ''} onChange={(e) => setWhy((w) => ({ ...w, [k]: e.target.value }))} />
                  <button className="btn" disabled={!why[k]?.trim()} onClick={() => void testify([{ subject: `recon:${r.date}:${r.account || 'all'}`, field: 'note', value: why[k].trim() }, { subject: `recon:${r.date}:${r.account || 'all'}`, field: 'accepted', value: true }])}>Accept</button></span>)}</td>
            </tr>); })}</tbody>
        </table>
      ) : <p className="quiet">No statement checked yet.</p>}
      <FillsCheck />
    </section>
  );
}

/** The broker's own fills file, compared fill by fill. Reads only; to add what is missing, import the same file. */
function FillsCheck() {
  const source = useApp((s) => s.source), privacy = useApp((s) => s.privacy), f = useFile();
  const [tz, setTz] = useState('America/New_York'), [res, setRes] = useState<ReconResult | null>(null), [busy, setBusy] = useState(false);
  const run = async () => { if (!f.file) return; setBusy(true); setRes(await source.reconcileFile({ text: f.file.text, file: f.file.name, preset: 'auto', tz })); setBusy(false); };
  const r = res?.ok ? res.recon : null;
  const row = (x: ReconFill, k: string) => <tr key={k}><td className="num">{new Date(x.t).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</td><td>{x.contract}</td><td>{x.side > 0 ? 'Buy' : 'Sell'}</td><td className="r num">{x.qty}</td><td className="r num">{price(x.price)}</td></tr>;
  const head = <thead><tr><th>Time (ET)</th><th>Contract</th><th>Side</th><th className="r">Qty</th><th className="r">Price</th></tr></thead>;
  return (
    <div className="desk fills-check">
      <h3 className="label">Fill by fill</h3>
      <p className="muted">Drop the broker’s fills or orders export. Every fill is matched to the journal’s by id or time; nothing is written.</p>
      <DropZone f={f} accept=".csv,.txt,.tsv" hint="The broker’s fills file for the days to check." />
      <div className="fld-row"><span className="fld-l">Times are in</span><select aria-label="Time zone of the fills file" value={tz} onChange={(e) => setTz(e.target.value)}>{ZONES.map((z) => <option key={z}>{z}</option>)}</select></div>
      <div className="row-end"><button className="btn" disabled={!f.file || busy} onClick={() => void run()}>{busy ? 'Comparing…' : 'Compare fills'}</button></div>
      {res && !res.ok ? <p className="warn-t">{res.reason}</p> : null}
      {res?.ok ? (
        <div className="preview" aria-live="polite">
          <p className="pv-head">{res.preset ? <>Read as <strong>{res.preset}</strong>. </> : <strong>The format was not recognised. </strong>}{res.fills} fills · {r!.matched} match · {r!.differ.length} differ · {r!.missing.length} missing from the journal · {r!.extra.length} only in the journal</p>
          {res.warnings.map((w) => <p key={w} className="warn-t">{w}</p>)}
          {r!.feeJournal !== null ? <p className="muted">Fees on the paired fills: journal {privacy ? '•••' : money(r!.feeJournal, 2)}, broker {r!.feeBroker === null ? 'not in the file' : privacy ? '•••' : money(r!.feeBroker, 2)}.</p> : null}
          {r!.differ.length ? <table className="mini"><caption className="label">Different</caption><thead><tr><th>Time (ET)</th><th>Contract</th><th>What differs</th><th className="r">Journal</th><th className="r">Broker</th></tr></thead>
            <tbody>{r!.differ.map((d, i) => <tr key={i} className="differs"><td className="num">{time(d.broker.t)}</td><td>{d.broker.contract}</td><td>{d.what.join(', ')}</td><td className="r num">{d.journal.qty} @ {price(d.journal.price)}</td><td className="r num">{d.broker.qty} @ {price(d.broker.price)}</td></tr>)}</tbody></table> : null}
          {r!.missing.length ? <table className="mini"><caption className="label">On the statement, not in the journal</caption>{head}<tbody>{r!.missing.map((x, i) => row(x, 'm' + i))}</tbody></table> : null}
          {r!.missing.length ? <p><a href={href('capture', { tab: 'import' })}>Import this file</a> to add them; fills already in the journal are skipped.</p> : null}
          {r!.extra.length ? <table className="mini"><caption className="label">In the journal, not on the statement</caption>{head}<tbody>{r!.extra.map((x, i) => row(x, 'x' + i))}</tbody></table> : null}
          {!r!.differ.length && !r!.missing.length && !r!.extra.length && res.fills ? <p className="ok">Every fill matches.</p> : null}
        </div>
      ) : null}
    </div>
  );
}
type ReconFill = { t: number; contract: string; side: number; qty: number; price: number };

/** Money as people type it: −125.50, -125.50, $1,250 and (125.50) all read. */
const toNum = (s: string) => { const t = s.trim().replace(/−/g, '-').replace(/[$,\s]/g, ''); const m = /^\((.*)\)$/.exec(t); return t === '' ? NaN : Number(m ? `-${m[1]}` : t); };
