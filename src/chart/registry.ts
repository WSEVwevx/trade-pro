/** Indicator registry: definitions, parameters and calculation adapters for the chart engine. */
import type { Bar } from '../../shared/types';
import * as ind from '../../shared/indicators';
import { cumulativeDelta } from '../../shared/orderflow';
import { tradingDayStart } from '../../shared/sessions';

export interface ParamDef { key: string; label: string; def: number; min: number; max: number; step?: number }
export interface IndicatorInst { id: string; kind: string; params: Record<string, number>; color: string; on: boolean }
export interface IndLine { v: number[]; color: string; width?: number; dash?: boolean }
export interface IndOutput {
  lines: IndLine[];
  hist?: { v: number[]; sign?: number[] };
  fill?: { a: number[]; b: number[] };
  guides?: number[];
  fixed?: [number, number];
  /** Set when the active feed cannot measure what this study needs. */
  na?: string;
}
export interface IndCtx { tickSize: number; up: string; down: string; muted: string; orderFlow: boolean }
const NEEDS_FLOW: IndOutput = { lines: [], na: 'needs a feed with bid/ask trade volume' };
export interface IndicatorDef {
  kind: string; name: string; short: string; pane: boolean; color: string; params: ParamDef[];
  /** 'measured' = straight from trade prints; 'calculated' = derived maths. */
  basis: 'measured' | 'calculated';
  calc(bars: Bar[], p: Record<string, number>, color: string, ctx: IndCtx): IndOutput;
}

const closes = (b: Bar[]) => b.map((x) => x.c);
const len = (def = 20, max = 500): ParamDef => ({ key: 'len', label: 'Length', def, min: 1, max });
const dim = (hex: string) => hex + '99';

export const INDICATORS: IndicatorDef[] = [
  { kind: 'ema', name: 'Exponential Moving Average', short: 'EMA', pane: false, color: '#d9a15b', basis: 'calculated', params: [len(21)], calc: (b, p, c) => ({ lines: [{ v: ind.ema(closes(b), p.len), color: c }] }) },
  { kind: 'sma', name: 'Simple Moving Average', short: 'SMA', pane: false, color: '#7aa2d6', basis: 'calculated', params: [len(50)], calc: (b, p, c) => ({ lines: [{ v: ind.sma(closes(b), p.len), color: c }] }) },
  { kind: 'vwap', name: 'Session VWAP', short: 'VWAP', pane: false, color: '#c9b46a', basis: 'calculated', params: [{ key: 'bands', label: 'Std-dev bands (0 = off)', def: 0, min: 0, max: 4, step: 0.5 }],
    calc: (b, p, c, x) => {
      const { vwap, sd } = ind.sessionVwap(b, x.tickSize);
      const lines: IndLine[] = [{ v: vwap, color: c, width: 1.5 }];
      if (p.bands > 0) lines.push({ v: vwap.map((v, i) => v + p.bands * sd[i]), color: dim(c), dash: true }, { v: vwap.map((v, i) => v - p.bands * sd[i]), color: dim(c), dash: true });
      return { lines };
    } },
  { kind: 'bb', name: 'Bollinger Bands', short: 'BB', pane: false, color: '#8e9bb3', basis: 'calculated', params: [len(20), { key: 'mult', label: 'Std-dev', def: 2, min: 0.5, max: 5, step: 0.1 }],
    calc: (b, p, c) => { const r = ind.bollinger(closes(b), p.len, p.mult); return { lines: [{ v: r.mid, color: dim(c) }, { v: r.upper, color: c }, { v: r.lower, color: c }], fill: { a: r.upper, b: r.lower } }; } },
  { kind: 'kc', name: 'Keltner Channels', short: 'KC', pane: false, color: '#9a86c9', basis: 'calculated', params: [len(20), { key: 'mult', label: 'ATR multiple', def: 1.5, min: 0.5, max: 5, step: 0.1 }, { key: 'atr', label: 'ATR length', def: 10, min: 1, max: 100 }],
    calc: (b, p, c) => { const r = ind.keltner(b, p.len, p.mult, p.atr); return { lines: [{ v: r.mid, color: dim(c) }, { v: r.upper, color: c }, { v: r.lower, color: c }], fill: { a: r.upper, b: r.lower } }; } },
  { kind: 'volume', name: 'Volume', short: 'Vol', pane: true, color: '#5c6673', basis: 'measured', params: [{ key: 'ma', label: 'Average length (0 = off)', def: 20, min: 0, max: 200 }],
    calc: (b, p, c) => { const v = b.map((x) => x.v); return { hist: { v, sign: b.map((x) => (x.c >= x.o ? 1 : -1)) }, lines: p.ma > 0 ? [{ v: ind.sma(v, p.ma), color: c }] : [] }; } },
  { kind: 'delta', name: 'Volume Delta', short: 'Delta', pane: true, color: '#5c6673', basis: 'measured', params: [],
    calc: (b, _p, _c, x) => (x.orderFlow ? { hist: { v: b.map((y) => y.av - y.bv) }, lines: [], guides: [0] } : NEEDS_FLOW) },
  { kind: 'cvd', name: 'Cumulative Delta', short: 'CVD', pane: true, color: '#58b0c9', basis: 'measured', params: [{ key: 'reset', label: 'Reset each session (1/0)', def: 1, min: 0, max: 1 }],
    calc: (b, p, c, x) => (!x.orderFlow ? NEEDS_FLOW : { lines: [{ v: cumulativeDelta(b, p.reset ? (i) => i > 0 && tradingDayStart(b[i].t) !== tradingDayStart(b[i - 1].t) : undefined), color: c, width: 1.5 }], guides: [0] }) },
  { kind: 'rsi', name: 'Relative Strength Index', short: 'RSI', pane: true, color: '#b08fd8', basis: 'calculated', params: [len(14, 200)], calc: (b, p, c) => ({ lines: [{ v: ind.rsi(closes(b), p.len), color: c }], guides: [30, 50, 70], fixed: [0, 100] }) },
  { kind: 'macd', name: 'MACD', short: 'MACD', pane: true, color: '#7aa2d6', basis: 'calculated', params: [{ key: 'fast', label: 'Fast', def: 12, min: 1, max: 200 }, { key: 'slow', label: 'Slow', def: 26, min: 2, max: 400 }, { key: 'signal', label: 'Signal', def: 9, min: 1, max: 100 }],
    calc: (b, p, c) => { const r = ind.macd(closes(b), p.fast, p.slow, p.signal); return { hist: { v: r.hist }, lines: [{ v: r.line, color: c }, { v: r.signal, color: '#d9a15b' }], guides: [0] }; } },
  { kind: 'atr', name: 'Average True Range', short: 'ATR', pane: true, color: '#c98f6a', basis: 'calculated', params: [len(14, 200)], calc: (b, p, c) => ({ lines: [{ v: ind.atr(b, p.len), color: c }] }) },
  { kind: 'stoch', name: 'Stochastic', short: 'Stoch', pane: true, color: '#7aa2d6', basis: 'calculated', params: [{ key: 'k', label: '%K length', def: 14, min: 1, max: 200 }, { key: 'smooth', label: '%K smoothing', def: 3, min: 1, max: 50 }, { key: 'd', label: '%D length', def: 3, min: 1, max: 50 }],
    calc: (b, p, c) => { const r = ind.stochastic(b, p.k, p.smooth, p.d); return { lines: [{ v: r.k, color: c }, { v: r.d, color: '#d9a15b' }], guides: [20, 80], fixed: [0, 100] }; } },
  { kind: 'adx', name: 'Average Directional Index', short: 'ADX', pane: true, color: '#d7dbe0', basis: 'calculated', params: [len(14, 200)],
    calc: (b, p, c, x) => { const r = ind.adx(b, p.len); return { lines: [{ v: r.adx, color: c, width: 1.5 }, { v: r.pdi, color: x.up }, { v: r.mdi, color: x.down }], guides: [25] }; } },
];
export const IND_BY_KIND: Record<string, IndicatorDef> = Object.fromEntries(INDICATORS.map((d) => [d.kind, d]));

let seq = 0;
export const uid = (p = 'i') => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;
export function makeIndicator(kind: string, params?: Record<string, number>): IndicatorInst {
  const d = IND_BY_KIND[kind];
  return { id: uid(), kind, params: { ...Object.fromEntries(d.params.map((p) => [p.key, p.def])), ...params }, color: d.color, on: true };
}
export const indLabel = (i: IndicatorInst) => {
  const d = IND_BY_KIND[i.kind];
  const ps = d.params.filter((p) => !(p.key === 'bands' || p.key === 'reset' || p.key === 'ma') || i.params[p.key]).map((p) => i.params[p.key]);
  return ps.length ? `${d.short} ${ps.join(' ')}` : d.short;
};
