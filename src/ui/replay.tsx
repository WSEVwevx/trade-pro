/**
 * The market as it was at one moment: bars complete by then, fills done by then, the stop and the levels as known
 * then. The window slides with the moment and the price scale comes only from what is visible, so neither the axis
 * nor the scale gives away what came later. Used still (blind grading, compare) and moving (replay).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { replayAt, type Frame, type ReplayInput } from '../../shared/journal/story';
import { daySchedule } from '../../shared/journal/spec';
import type { Trade } from '../../shared/journal/doc';
import { price, time } from './num';

const MIN = 60_000, BEFORE = 120 * MIN, AFTER = 15 * MIN;

export function FrameChart({ f, label }: { f: Frame; label: string }) {
  const from = f.at - BEFORE, to = f.at + AFTER;
  const b = f.bars.filter((x) => x.t >= from);
  if (b.length < 3) return <p className="quiet">No bars before {time(f.at)} ET.</p>;
  const lo0 = Math.min(...b.map((x) => x.l)), hi0 = Math.max(...b.map((x) => x.h)), pad = Math.max(1, (hi0 - lo0) * 0.25);
  const fixed = [...f.fills.map((x) => x.price), ...(f.stop !== null ? [f.stop] : []), ...(f.target !== null ? [f.target] : [])].filter((p) => p >= lo0 - pad * 2 && p <= hi0 + pad * 2);
  const shown = f.levels.filter((l) => l.price >= lo0 - pad && l.price <= hi0 + pad);
  const lo = Math.min(lo0, ...fixed, ...shown.map((l) => l.price)), hi = Math.max(hi0, ...fixed, ...shown.map((l) => l.price)), W = 1000, H = 300, py = 14;
  const X = (ts: number) => ((ts - from) / (to - from)) * W, Y = (p: number) => py + (1 - (p - lo) / Math.max(0.25, hi - lo)) * (H - 2 * py), bw = Math.max(1, (W / ((to - from) / MIN)) * 0.62);
  const entry = f.fills[0];
  // Labels too close to the one above are left to the list below the chart.
  const labelled = [...shown].sort((p, q) => q.price - p.price).filter((l, i, xs) => i === 0 || Math.abs(Y(l.price) - Y(xs[i - 1].price)) >= 16);
  return (
    <figure className="pchart" data-last-bar={b[b.length - 1].t}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${label}: ${b.length} minute bars to ${time(f.at)} ET${f.stop !== null ? `, stop ${price(f.stop)}` : ''}${shown.length ? `, ${shown.length} levels` : ''}`}>
        {entry ? <rect x={X(entry.t)} width={Math.max(2, X(f.position !== 0 ? f.at : f.fills[f.fills.length - 1].t) - X(entry.t))} y="0" height={H} className="pc-held" /> : null}
        {shown.map((l) => <line key={l.name + l.price} x1="0" x2={W} y1={Y(l.price)} y2={Y(l.price)} className={`pc-level ${l.from}`} vectorEffect="non-scaling-stroke" />)}
        {b.map((x) => { const up = x.c >= x.o; return (
          <g key={x.t} className={up ? 'pc-up' : 'pc-dn'}>
            <line x1={X(x.t + 30_000)} x2={X(x.t + 30_000)} y1={Y(x.h)} y2={Y(x.l)} vectorEffect="non-scaling-stroke" />
            <rect x={X(x.t + 30_000) - bw / 2} width={bw} y={Y(Math.max(x.o, x.c))} height={Math.max(0.8, Math.abs(Y(x.o) - Y(x.c)))} />
          </g>); })}
        {f.stop !== null ? <line x1={entry ? X(entry.t) : 0} x2={W} y1={Y(f.stop)} y2={Y(f.stop)} className="pc-stop" vectorEffect="non-scaling-stroke" /> : null}
        {f.target !== null ? <line x1={entry ? X(entry.t) : 0} x2={W} y1={Y(f.target)} y2={Y(f.target)} className="pc-target" vectorEffect="non-scaling-stroke" /> : null}
        <line x1={X(f.at)} x2={X(f.at)} y1="0" y2={H} className="pc-now" vectorEffect="non-scaling-stroke" />
      </svg>
      {f.fills.map((x, i) => <span key={i} className={`pc-fill ${x.side > 0 ? 'buy' : 'sell'}`} style={{ left: `${(X(x.t) / W) * 100}%`, top: `${(Y(x.price) / H) * 100}%` }} title={`${x.side > 0 ? 'Bought' : 'Sold'} ${x.qty} at ${price(x.price)}, ${time(x.t)}`} aria-hidden="true" />)}
      <div className="pc-axis" aria-hidden="true">{labelled.map((l) => <span key={l.name + l.price} className="pc-lv" style={{ top: `${(Y(l.price) / H) * 100}%` }}>{l.name}</span>)}{[lo, hi].map((p) => <span key={p} className="num" style={{ top: `${(Y(p) / H) * 100}%` }}>{price(Math.round(p * 4) / 4)}</span>)}</div>
      <figcaption className="legend"><span className="lg lg-held" />in the trade <span className="lg lg-stop" />stop <span className="lg lg-target" />target <span className="lg lg-level" />level known then <span className="lg lg-now" />now</figcaption>
    </figure>
  );
}

const SPEEDS = [1, 10, 60, 300];
/** Replay with a scrubber, speeds and keys. It starts after the exit; Home goes back to an hour before the entry. */
export function Replay({ t, input }: { t: Trade; input: ReplayInput }) {
  const start = t.entryTime - 60 * MIN, end = Math.max(t.exitTime + 30 * MIN, Math.min(daySchedule(t.tradingDate).close, t.exitTime + 6 * 60 * MIN));
  const [at, setAt] = useState(() => Math.min(end, t.exitTime + 20 * MIN)), [play, setPlay] = useState(false), [speed, setSpeed] = useState(60);
  const f = useMemo(() => replayAt(input, at), [input, at]);
  const tick = useRef(at); tick.current = at;
  useEffect(() => {
    if (!play) return;
    const i = setInterval(() => { const n = tick.current + speed * 100; if (n >= end) { setAt(end); setPlay(false); } else setAt(n); }, 100);
    return () => clearInterval(i);
  }, [play, speed, end]);
  const step = (ms: number) => { setPlay(false); setAt((a) => Math.min(end, Math.max(start, Math.floor((a + ms) / MIN) * MIN))); };
  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'SELECT') return;
    const k = e.key, big = e.shiftKey ? 10 : 1;
    if (k === ' ') { e.preventDefault(); if (!play && at >= end) setAt(start); setPlay((p) => !p); }
    else if (k === 'ArrowRight') { e.preventDefault(); step(big * MIN); } else if (k === 'ArrowLeft') { e.preventDefault(); step(-big * MIN); }
    else if (k === 'Home') { e.preventDefault(); step(start - at); } else if (k === 'End') { e.preventDefault(); step(end - at); }
  };
  const side = f.position > 0 ? `long ${f.position}` : f.position < 0 ? `short ${-f.position}` : 'flat';
  return (
    <div className="replay" role="group" aria-label="Replay" tabIndex={0} onKeyDown={onKey} aria-keyshortcuts="Space ArrowLeft ArrowRight Home End">
      <FrameChart f={f} label="Replay" />
      <div className="rp-bar">
        <button type="button" className="btn" onClick={() => { if (!play && at >= end) setAt(start); setPlay(!play); }} aria-pressed={play}>{play ? 'Pause' : 'Play'}</button>
        <input type="range" className="rp-scrub" min={start} max={end} step={MIN} value={at} onChange={(e) => { setPlay(false); setAt(Number(e.target.value)); }} aria-label="Time" aria-valuetext={`${time(at)} ET`} />
        <span className="num rp-at" aria-live="off">{time(at)}</span>
        <label className="rp-speed">Speed <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>{SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}</select></label>
      </div>
      <p className="rp-known muted"><span className="num">{time(at)}</span> ET · {side}{f.stop !== null ? <> · stop <span className="num">{price(f.stop)}</span></> : ' · no stop known'}{f.levels.length ? ` · ${f.levels.length} level${f.levels.length === 1 ? '' : 's'} known` : ''}{f.words.length ? ` · ${f.words.length} thing${f.words.length === 1 ? '' : 's'} written by then` : ' · nothing written yet'} <span className="small">· Space plays, arrows step a minute (Shift: ten)</span></p>
    </div>
  );
}
