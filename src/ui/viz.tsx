/**
 * The signature visuals. Each one has a text equivalent (aria-label or a caption) and uses only token colours.
 * SESSION RIBBON · TRADE FINGERPRINT · R LANDSCAPE · FOG · DECISION MAP · YEAR STRIP · EVIDENCE BAR
 */
import { useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { solidR, type Trade } from '../../shared/journal/doc';
import type { DayCell, Level } from '../../shared/journal/review';
import type { Interval95 } from '../../shared/evidence/stats';
import { daySchedule, etTime, SESSION_LABEL, type SessionBucket } from '../../shared/journal/spec';
import { eventsOn } from '../../shared/journal/events';
import { INSTRUMENTS, type Bar } from '../../shared/types';
import { dateShort, rText, signClass, signed, time } from './num';

const MIN = 60_000;

// ── TRADE FINGERPRINT ─────────────────────────────────────────────────────
/** 24px: how far it ran for me (up) and against me (down), in R when the stop is known, and where it ended. */
export function fingerprintText(t: Trade): string {
  const r = solidR(t), unit = r !== null && t.risk.riskPoints ? t.risk.riskPoints : null;
  const side = t.side > 0 ? 'Long' : 'Short';
  const best = t.path ? Math.max(...t.path) : null, worst = t.path ? Math.min(...t.path) : null;
  const f = (p: number) => (unit ? `${signed(p / unit, 1)} R` : `${signed(p, 2)} pt`);
  const run = best !== null && worst !== null ? `, ran ${f(best)}, against ${f(worst)}` : ', no bars';
  return `${side} ${t.symbol}${run}, closed ${unit ? rText(r, 1) : `${signed(t.points, 2)} pt`}`;
}
export function Fingerprint({ t, size = 24 }: { t: Trade; size?: number }) {
  const r = solidR(t), unit = r !== null && t.risk.riskPoints ? t.risk.riskPoints : null;
  const p = t.path ?? [0, t.points];
  const scale = unit ?? Math.max(1e-9, ...p.map(Math.abs));
  const span = unit ? 2.2 : 1.1; // ±2.2 R or ±max
  const y = (v: number) => 12 - Math.max(-1, Math.min(1, v / scale / span)) * 9.5;
  const x = (i: number) => 2 + (i / (p.length - 1)) * 20;
  const d = p.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const end = p.at(-1)!;
  return (
    <svg className="fp" width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={fingerprintText(t)}>
      <line x1="1" x2="23" y1="12" y2="12" className="fp-zero" />
      {unit ? <line x1="1" x2="23" y1={y(-unit)} y2={y(-unit)} className="fp-stop" /> : null}
      <path d={d} className="fp-path" />
      <circle cx={x(p.length - 1)} cy={y(end)} r="2.2" className={`fp-end ${signClass(t.net)}`} />
      {!t.path ? <line x1="2" x2="22" y1="20" y2="20" className="fp-nobars" /> : null}
    </svg>
  );
}

// ── EVIDENCE BAR ─────────────────────────────────────────────────────────
/** Estimate, its 95% interval, zero, n and the level, on one line. */
export function EvidenceBar({ est, iv, n, level, unit = 'R', span }: { est: number | null; iv: Interval95 | null; n: number; level: Level; unit?: string; span?: number }) {
  const m = span ?? Math.max(0.5, ...(iv ? [Math.abs(iv.lo), Math.abs(iv.hi)] : [0]), Math.abs(est ?? 0)) * 1.1;
  const X = (v: number) => 50 + (Math.max(-m, Math.min(m, v)) / m) * 48;
  const text = est === null ? `n ${n}, no estimate yet` : `${signed(est)} ${unit}, 95% range ${iv ? `${signed(iv.lo)} to ${signed(iv.hi)}` : 'unknown'}, n ${n}, ${level.toLowerCase()}`;
  return (
    <div className="ebar" role="img" aria-label={text}>
      <svg viewBox="0 0 100 12" preserveAspectRatio="none" className="ebar-svg" aria-hidden="true">
        <line x1="0" x2="100" y1="6" y2="6" className="ebar-track" />
        {[0, 100].map((x) => <line key={x} x1={x} x2={x} y1="4" y2="8" className="ebar-track" />)}
        <line x1="50" x2="50" y1="0" y2="12" className="ebar-zero" />
        {iv ? <line x1={X(iv.lo)} x2={X(iv.hi)} y1="6" y2="6" className="ebar-iv" /> : null}
        {est !== null ? <line x1={X(est)} x2={X(est)} y1="1.5" y2="10.5" className={`ebar-est ${signClass(est)}`} /> : null}
      </svg>
      <span className="ebar-n num">n {n}</span>
      <span className="ebar-scale num" aria-hidden="true"><span>{signed(-m, m < 1 ? 2 : 1)}</span><span>0</span><span>{signed(m, m < 1 ? 2 : 1)}</span></span>
      <span className={`lvl lvl-${level.toLowerCase().replace('-', '')}`}>{level === 'PRE-REGISTERED' ? 'Pre-registered' : level === 'REPLICATED' ? 'Replicated' : 'Exploratory'}</span>
    </div>
  );
}

// ── SESSION RIBBON ───────────────────────────────────────────────────────
const BANDS: { from: number; to: number; label: string; k: string }[] = [
  { from: 18 * 60 - 24 * 60, to: 3 * 60, label: 'Asia', k: 'asia' },
  { from: 3 * 60, to: 9 * 60 + 30, label: 'London', k: 'london' },
  { from: 9 * 60 + 30, to: 16 * 60, label: 'Regular hours', k: 'rth' },
  { from: 16 * 60, to: 17 * 60, label: 'After', k: 'post' },
];
/** The whole trading day, 18:00 to 17:00 ET, with the price, my trades, news and when my plan was written. */
export function SessionRibbon({ date, trades, bars, root = null, planAt, compact = false }: { date: string; trades: Trade[]; bars: Bar[]; root?: string | null; planAt: number | null; compact?: boolean }) {
  const [y, m, d] = date.split('-').map(Number);
  const t0 = etTime(y, m - 1, d, 0) - 6 * 60 * MIN, t1 = etTime(y, m - 1, d, 17 * 60);
  const W = 1000, H = compact ? 44 : 96, top = compact ? 4 : 18, bottom = H - (compact ? 4 : 20);
  const X = (t: number) => ((t - t0) / (t1 - t0)) * W;
  const lo = bars.length ? Math.min(...bars.map((b) => b.l)) : 0, hi = bars.length ? Math.max(...bars.map((b) => b.h)) : 1;
  const Y = (p: number) => bottom - ((p - lo) / Math.max(1e-9, hi - lo)) * (bottom - top - 6) - 3;
  const line = useMemo(() => {
    if (!bars.length) return '';
    let s = '', last = -1;
    for (const b of bars) { if (b.t < t0 || b.t > t1) continue; const x = X(b.t); if (x - last < 0.8) continue; s += `${s ? 'L' : 'M'}${x.toFixed(1)} ${Y(b.c).toFixed(1)}`; last = x; }
    return s;
  }, [bars, t0, t1]); // eslint-disable-line react-hooks/exhaustive-deps
  const news = eventsOn(date), lock = daySchedule(date).rth?.open ?? null;
  const label = `${dateShort(date)}: ${trades.length} trade${trades.length === 1 ? '' : 's'}${news.length ? `, ${news.map((n) => `${n.title} at ${time(n.t)}`).join(', ')}` : ''}${planAt ? `, plan written ${time(planAt)}` : ', no plan'}`;
  return (
    <figure className={`ribbon ${compact ? 'compact' : ''}`}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={label}>
        {BANDS.map((b) => { const a = X(etTime(y, m - 1, d, Math.max(b.from, -6 * 60))), z = X(etTime(y, m - 1, d, b.to)); return <rect key={b.k} x={a} width={z - a} y={top} height={bottom - top} className={`band band-${b.k}`} />; })}
        {line ? <path d={line} className="rb-price" vectorEffect="non-scaling-stroke" /> : null}
        {lock ? <line x1={X(lock)} x2={X(lock)} y1={top - 2} y2={bottom} className="rb-lock" vectorEffect="non-scaling-stroke" /> : null}
        {planAt ? <line x1={X(planAt)} x2={X(planAt)} y1={top} y2={bottom} className="rb-plan" vectorEffect="non-scaling-stroke" /> : null}
        {news.map((n) => <line key={n.t} x1={X(n.t)} x2={X(n.t)} y1={top} y2={bottom} className="rb-news" vectorEffect="non-scaling-stroke" />)}
        {trades.map((t) => {
          const a = X(t.entryTime), z = Math.max(a + 3, X(t.exitTime));
          return bars.length && INSTRUMENTS[t.symbol].root === root
            ? <line key={t.id} x1={a} x2={z} y1={Y(t.entryAvg)} y2={Y(t.exitAvg)} className={`rb-trade ${signClass(t.net)}`} vectorEffect="non-scaling-stroke" />
            : <rect key={t.id} x={a} width={z - a} y={bottom - 10} height="8" className={`rb-block ${signClass(t.net)}`} />;
        })}
      </svg>
      {!compact ? (
        <figcaption className="ribbon-axis" aria-hidden="true">
          <span style={{ left: '0%' }}>18:00</span><span style={{ left: `${(X(etTime(y, m - 1, d, 3 * 60)) / W) * 100}%` }}>03:00</span>
          <span style={{ left: `${(X(etTime(y, m - 1, d, 9 * 60 + 30)) / W) * 100}%` }}>09:30</span><span style={{ left: `${(X(etTime(y, m - 1, d, 16 * 60)) / W) * 100}%` }}>16:00</span>
          {news.map((n) => <span key={n.t} className="ax-news" style={{ left: `${(X(n.t) / W) * 100}%` }}>{n.title}</span>)}
        </figcaption>
      ) : null}
    </figure>
  );
}

// ── FOG ──────────────────────────────────────────────────────────────────
/** Cumulative R against what a trader with no edge could have drawn by luck (the fog, ±1.96·sd·√k). */
export function Fog({ rs, height = 220 }: { rs: number[]; height?: number }) {
  const W = 1000, H = height, pad = 8;
  const cum: number[] = [0]; for (const r of rs) cum.push(cum.at(-1)! + r);
  const n = rs.length, mean = n ? rs.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 1;
  const band = (k: number) => 1.96 * sd * Math.sqrt(k);
  const ext = Math.max(1, ...cum.map(Math.abs), band(n)) * 1.08;
  const X = (k: number) => (k / Math.max(1, n)) * W, Y = (v: number) => H / 2 - (v / ext) * (H / 2 - pad);
  let up = '', dn = '';
  for (let k = 0; k <= n; k += Math.max(1, Math.floor(n / 200))) { up += `${up ? 'L' : 'M'}${X(k).toFixed(1)} ${Y(band(k)).toFixed(1)}`; dn = `L${X(k).toFixed(1)} ${Y(-band(k)).toFixed(1)}` + dn; }
  up += `L${X(n)} ${Y(band(n))}`; dn = `L${X(n)} ${Y(-band(n))}` + dn;
  const path = cum.map((v, k) => `${k ? 'L' : 'M'}${X(k).toFixed(1)} ${Y(v).toFixed(1)}`).join('');
  const inside = Math.abs(cum.at(-1)!) <= band(n);
  const text = `${n} trades with a known stop. Total ${signed(cum.at(-1)!, 1)} R. ${inside ? 'Inside' : 'Outside'} the range a trader with no edge reaches 95% of the time (±${band(n).toFixed(1)} R).`;
  return (
    <figure className="fog">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={text}>
        <path d={up + dn + 'Z'} className="fog-band" />
        <line x1="0" x2={W} y1={Y(0)} y2={Y(0)} className="fog-zero" vectorEffect="non-scaling-stroke" />
        <path d={path} className="fog-line" vectorEffect="non-scaling-stroke" />
      </svg>
      <figcaption>{text}</figcaption>
    </figure>
  );
}

// ── YEAR STRIP ───────────────────────────────────────────────────────────
/** Every weekday of the last year. Unknown days are hatched: missing is not the same as flat. */
export function YearStrip({ days, onPick }: { days: DayCell[]; onPick?: (date: string) => void }) {
  const weeks: (DayCell | null)[][] = [];
  for (const c of days) {
    const dow = new Date(c.date + 'T12:00:00Z').getUTCDay() - 1;
    if (!weeks.length || dow === 0) weeks.push([null, null, null, null, null]);
    weeks.at(-1)![dow] = c;
  }
  const max = Math.max(1, ...days.map((c) => Math.abs(c.r ?? 0)));
  const [hover, setHover] = useState<DayCell | null>(null);
  const say = (c: DayCell) => `${dateShort(c.date)}: ${c.state === 'traded' ? `${c.n} trade${c.n === 1 ? '' : 's'}${c.r !== null ? `, ${rText(c.r, 1)}` : ''}` : c.state === 'no-trade' ? 'no trade, by choice' : c.state === 'unknown' ? 'nothing recorded' : c.state === 'closed' ? 'market closed' : 'ahead'}`;
  const counts = { traded: days.filter((c) => c.state === 'traded').length, none: days.filter((c) => c.state === 'no-trade').length, unknown: days.filter((c) => c.state === 'unknown').length };
  return (
    <figure className="year">
      <div className="year-grid" style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }} role="grid" aria-label={`Last ${days.length} weekdays: ${counts.traded} traded, ${counts.none} no trade by choice, ${counts.unknown} with nothing recorded`}>
        {weeks.map((w, i) => (
          <div className="year-col" role="row" key={i}>
            {w.map((c, j) => c ? (
              <button key={j} role="gridcell" className={`yc ${c.state} ${c.state === 'traded' ? signClass(c.r ?? c.net) : ''}`}
                style={c.state === 'traded' && c.r !== null ? { opacity: 0.35 + 0.65 * Math.min(1, Math.abs(c.r) / max) } : undefined}
                aria-label={say(c)} onMouseEnter={() => setHover(c)} onFocus={() => setHover(c)} onClick={() => onPick?.(c.date)} tabIndex={-1} />
            ) : <span key={j} className="yc empty" />)}
          </div>
        ))}
      </div>
      <figcaption className="year-cap"><span className="num">{hover ? say(hover) : `${counts.traded} traded · ${counts.none} stood aside · ${counts.unknown} unknown`}</span><span className="year-key"><i className="yc traded pos" />gain <i className="yc traded neg" />loss <i className="yc no-trade" />stood aside <i className="yc unknown" />unknown</span></figcaption>
    </figure>
  );
}

// ── R LANDSCAPE ──────────────────────────────────────────────────────────
/** Every trade's R in time order. Drag to select a stretch; the selection becomes the URL. */
export function RLandscape({ trades, sel, onSelect, height = 160 }: { trades: Trade[]; sel: [number, number] | null; onSelect: (r: [number, number] | null) => void; height?: number }) {
  const pts = useMemo(() => trades.map((t) => ({ t, r: solidR(t) })).filter((p): p is { t: Trade; r: number } => p.r !== null).sort((a, b) => a.t.entryTime - b.t.entryTime), [trades]);
  const W = 1000, H = height, pad = 6;
  const ext = Math.max(1, ...pts.map((p) => Math.abs(p.r))) * 1.05;
  const t0 = pts[0]?.t.entryTime ?? 0, t1 = pts.at(-1)?.t.entryTime ?? 1;
  const X = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * pad) + pad, T = (x: number) => t0 + ((x - pad) / (W - 2 * pad)) * (t1 - t0);
  const Y = (r: number) => H / 2 - (r / ext) * (H / 2 - pad);
  const ref = useRef<SVGSVGElement>(null), [drag, setDrag] = useState<[number, number] | null>(null);
  const xOf = (e: RPointerEvent) => { const b = ref.current!.getBoundingClientRect(); return ((e.clientX - b.left) / b.width) * W; };
  const shown = drag ?? (sel ? [X(sel[0]), X(sel[1])] : null);
  return (
    <figure className="land">
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${pts.length} trades by R over time${sel ? `; selected ${dateShort(new Date(sel[0]).toISOString().slice(0, 10))} to ${dateShort(new Date(sel[1]).toISOString().slice(0, 10))}` : ''}. Drag to select a stretch.`}
        onPointerDown={(e) => { ref.current!.setPointerCapture(e.pointerId); const x = xOf(e); setDrag([x, x]); }}
        onPointerMove={(e) => { if (drag) setDrag([drag[0], xOf(e)]); }}
        onPointerUp={() => { if (!drag) return; const [a, b] = [Math.min(...drag), Math.max(...drag)]; setDrag(null); onSelect(b - a < 6 ? null : [T(a), T(b)]); }}>
        {shown ? <rect x={Math.min(...shown)} width={Math.abs(shown[1] - shown[0])} y="0" height={H} className="land-sel" /> : null}
        <line x1="0" x2={W} y1={Y(0)} y2={Y(0)} className="land-zero" vectorEffect="non-scaling-stroke" />
        {[-1, 1].map((k) => <line key={k} x1="0" x2={W} y1={Y(k)} y2={Y(k)} className="land-grid" vectorEffect="non-scaling-stroke" />)}
        {pts.map((p) => <line key={p.t.id} x1={X(p.t.entryTime)} x2={X(p.t.entryTime)} y1={Y(0)} y2={Y(p.r)} className={`land-stem ${signClass(p.r)}`} vectorEffect="non-scaling-stroke" />)}
      </svg>
    </figure>
  );
}

// ── DECISION MAP ─────────────────────────────────────────────────────────
const COLS: SessionBucket[] = ['london', 'preRth', 'open', 'morning', 'lunch', 'afternoon'];
/** Setup × time of day. Each cell: mean R and n; fainter where fewer trades stand behind it. EXPLORATORY by design. */
export function DecisionMap({ trades, setupOf, onPick }: { trades: Trade[]; setupOf: (t: Trade) => string; onPick?: (setup: string, session: SessionBucket) => void }) {
  const rows = useMemo(() => {
    const m = new Map<string, Map<SessionBucket, number[]>>();
    for (const t of trades) { const r = solidR(t); if (r === null) continue; const s = setupOf(t) || 'No setup'; const row = m.get(s) ?? new Map(); m.set(s, row); const l = row.get(t.session) ?? []; row.set(t.session, l); l.push(r); }
    return [...m.entries()].map(([s, row]) => ({ s, row, n: [...row.values()].reduce((a, l) => a + l.length, 0) })).sort((a, b) => b.n - a.n);
  }, [trades, setupOf]);
  return (
    <div className="dmap" role="table" aria-label="Mean R by setup and time of day (exploratory)">
      <div role="row" className="dm-row dm-head"><span role="columnheader" className="dm-setup">Setup</span>{COLS.map((c) => <span role="columnheader" key={c}>{SESSION_LABEL[c].replace(' (overnight)', '')}</span>)}</div>
      {rows.map(({ s, row }) => (
        <div role="row" className="dm-row" key={s}>
          <span role="rowheader" className="dm-setup">{s}</span>
          {COLS.map((c) => {
            const l = row.get(c) ?? [], n = l.length, mean = n ? l.reduce((a, b) => a + b, 0) / n : 0;
            const sure = Math.min(1, n / 30);
            return n ? (
              <button role="cell" key={c} className={`dm-cell ${signClass(mean)}`} style={{ ['--sure' as string]: String(0.15 + 0.85 * sure) }} onClick={() => onPick?.(s, c)} aria-label={`${s}, ${SESSION_LABEL[c]}: ${rText(mean)} over ${n} trade${n === 1 ? '' : 's'}`}>
                <span className="num">{signed(mean, 2)}</span><span className="dm-n num">{n}</span>
              </button>
            ) : <span role="cell" key={c} className="dm-cell empty" aria-label="no trades">·</span>;
          })}
        </div>
      ))}
    </div>
  );
}
