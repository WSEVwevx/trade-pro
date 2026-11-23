/**
 * NQ/ES market context at a trade's entry.
 *
 * NO LOOK-AHEAD: buildContext() first cuts every bar series to bars that had *completed* by `asOf`
 * (bar.t + 1 min ≤ asOf) and daily bars to days that ended before the current trading day. Nothing
 * after that line reads the original inputs, so no field can see the future. Scheduled calendar events
 * are the only future-dated input, which is legitimate: their times are published in advance.
 */
import { INSTRUMENTS, type Bar, type Sym } from '../types';
import { MIN, HOUR, lowerBound, tradingDayStart, tradingWeekStart } from '../sessions';
import { daySchedule, dowName, rollInfo, sessionBucket, timeBucket15, tradingDate, type SessionBucket } from './spec';

export interface CtxEvent { t: number; title: string; impact: 'high' | 'medium' | 'low' }
export interface CtxInput {
  symbol: Sym; asOf: number; price: number;
  /** 1-minute bars for this symbol (any range; cut at asOf here). */
  m1: Bar[];
  /** Trading-day bars (t = trading-day start). */
  daily: Bar[];
  other?: { symbol: Sym; m1: Bar[] };
  events?: CtxEvent[];
  source: { feed: string; simulated: boolean };
}

type Pos = 'above' | 'inside' | 'below';
export interface RangeCtx { high: number; low: number; position: Pos; broken: 'up' | 'down' | 'both' | null; extension: number }
export interface ProfileCtx { poc: number; vah: number; val: number; estimated: boolean }
export interface Level { name: string; price: number; distTicks: number }

export interface MarketContext {
  asOf: number; tradingDate: string; session: SessionBucket; timeBucket: string; dow: string; contract: string; rollWeek: boolean;
  provenance: { feed: string; simulated: boolean; resolution: '1m'; barsUsed: number };
  prior: { date: string; high: number; low: number; close: number; settleApprox: number; vwapClose: number | null } | null;
  overnight: { high: number; low: number; mid: number; range: number; rangeVsAvg: number | null; avgN: number; inventory: 'long' | 'short' | 'neutral' | null; complete: boolean } | null;
  gap: { open: number; vsClose: number; vsSettle: number; atrFrac: number | null; filled: boolean } | null;
  ranges: { or5: RangeCtx | null; or15: RangeCtx | null; or30: RangeCtx | null; ib: RangeCtx | null };
  dayType: { label: 'trend-up' | 'trend-down' | 'normal-variation' | 'neutral' | 'inside-ib'; provisional: true } | null;
  vwap: { value: number; sd: number; distPts: number; distSd: number | null; rth: { value: number; sd: number; distPts: number; distSd: number | null } | null } | null;
  profile: { prior: ProfileCtx | null; developing: ProfileCtx | null; vsPriorValue: Pos | null };
  levels: { nearest: Level | null; all: Level[] };
  intermarket: { other: Sym; ret15: number; ret60: number | null; otherRet15: number; otherRet60: number | null; rs15: number; rs60: number | null; confirm15: boolean } | null;
  volatility: { rangeSoFar: number; atr20: number | null; atrN: number; rangeVsAtr: number | null };
  calendar: { next: { title: string; minutes: number } | null; last: { title: string; minutes: number } | null; within15: boolean };
}

const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
const slice = (bars: Bar[], from: number, to: number) => bars.slice(lowerBound(bars, from), lowerBound(bars, to));
const hiLo = (bars: Bar[]) => { let h = -Infinity, l = Infinity; for (const b of bars) { if (b.h > h) h = b.h; if (b.l < l) l = b.l; } return bars.length ? { h, l } : null; };
const pos = (p: number, hi: number, lo: number): Pos => (p > hi ? 'above' : p < lo ? 'below' : 'inside');

function vwapOf(bars: Bar[]): { value: number; sd: number } | null {
  let pv = 0, v = 0, pv2 = 0;
  for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; pv2 += tp * tp * b.v; v += b.v; }
  if (!(v > 0)) return null;
  const value = pv / v;
  return { value, sd: Math.sqrt(Math.max(0, pv2 / v - value * value)) };
}

/**
 * Volume profile with a 70% value area. Minute bars do not say at which price volume traded, so each bar's volume is
 * spread evenly over its range: always labelled estimated.
 */
export function profileOf(bars: Bar[], tick: number): ProfileCtx | null {
  const at = new Map<number, number>();
  let total = 0;
  for (const b of bars) {
    const lo = Math.round(b.l / tick), hi = Math.round(b.h / tick), v = b.v / (hi - lo + 1);
    for (let t = lo; t <= hi; t++) at.set(t, (at.get(t) ?? 0) + v);
    total += b.v;
  }
  if (!(total > 0)) return null;
  const ticks = [...at.keys()].sort((x, y) => x - y);
  let i = 0;
  ticks.forEach((t, k) => { if (at.get(t)! > at.get(ticks[i])!) i = k; });
  let lo = i, hi = i, sum = at.get(ticks[i])!;
  while (sum < 0.7 * total && (lo > 0 || hi < ticks.length - 1)) {
    const down = lo > 0 ? at.get(ticks[lo - 1])! : -1, up = hi < ticks.length - 1 ? at.get(ticks[hi + 1])! : -1;
    if (up >= down) sum += at.get(ticks[++hi])!; else sum += at.get(ticks[--lo])!;
  }
  return { poc: ticks[i] * tick, vah: ticks[hi] * tick, val: ticks[lo] * tick, estimated: true };
}

/** Most recent trading date before `dayStart` that had an RTH session, with its bars. */
function priorRth(bars: Bar[], dayStart: number) {
  let s = dayStart;
  for (let k = 0; k < 10; k++) {
    s = tradingDayStart(s - 1);
    const date = tradingDate(s);
    const sch = daySchedule(date);
    if (!sch.rth) continue;
    const day = slice(bars, s, sch.close);
    const rth = slice(bars, sch.rth.open, sch.rth.close);
    if (!rth.length) return null; // no data for that day: report missing rather than skip to an older day
    return { date, day, rth };
  }
  return null;
}

function rangeCtx(window: Bar[], after: Bar[], price: number): RangeCtx | null {
  const r = hiLo(window);
  if (!r) return null;
  const a = hiLo(after);
  const up = !!a && a.h > r.h, down = !!a && a.l < r.l;
  const width = r.h - r.l;
  const ext = a && width > 0 ? Math.max(0, a.h - r.h, r.l - a.l) / width : 0;
  return { high: r.h, low: r.l, position: pos(price, r.h, r.l), broken: up && down ? 'both' : up ? 'up' : down ? 'down' : null, extension: round(ext, 3) };
}

export function buildContext(input: CtxInput): MarketContext {
  const { symbol, asOf, price } = input;
  const inst = INSTRUMENTS[symbol], tick = inst.tickSize;
  // ── The look-ahead cut. Only `m1`, `daily`, `other` below are used from here on. ──
  const m1 = input.m1.slice(0, lowerBound(input.m1, asOf - MIN + 1));
  const dayStart = tradingDayStart(asOf);
  const daily = input.daily.filter((d) => d.t < dayStart);
  const other = input.other ? { symbol: input.other.symbol, m1: input.other.m1.slice(0, lowerBound(input.other.m1, asOf - MIN + 1)) } : null;

  const date = tradingDate(asOf), sch = daySchedule(date);
  const today = slice(m1, dayStart, asOf + 1);
  const ri = rollInfo(symbol, asOf);

  // Prior RTH day
  const pr = priorRth(m1, dayStart);
  let prior: MarketContext['prior'] = null;
  if (pr) {
    const hl = hiLo(pr.rth)!;
    const last = pr.rth[pr.rth.length - 1];
    prior = { date: pr.date, high: hl.h, low: hl.l, close: last.c, settleApprox: last.c, vwapClose: vwapOf(pr.rth)?.value ?? null };
  }

  // ATR(20) from completed daily bars
  const trs: number[] = [];
  for (let i = Math.max(1, daily.length - 20); i < daily.length; i++) { const d = daily[i], pc = daily[i - 1].c; trs.push(Math.max(d.h - d.l, Math.abs(d.h - pc), Math.abs(d.l - pc))); }
  const atr20 = trs.length >= 5 ? trs.reduce((s, x) => s + x, 0) / trs.length : null;

  // Overnight: trading-day start → RTH open (or asOf if earlier)
  const rthOpen = sch.rth?.open ?? null;
  const onEnd = rthOpen != null ? Math.min(asOf, rthOpen) : asOf;
  const onBars = slice(today, dayStart, onEnd);
  let overnight: MarketContext['overnight'] = null;
  const onHL = hiLo(onBars);
  if (onHL) {
    const avgRanges: number[] = [];
    let s = dayStart;
    for (let k = 0; k < 20; k++) {
      s = tradingDayStart(s - 1);
      const sc = daySchedule(tradingDate(s));
      if (!sc.rth) continue;
      const hl = hiLo(slice(m1, s, sc.rth.open));
      if (hl) avgRanges.push(hl.h - hl.l);
    }
    const range = onHL.h - onHL.l;
    const avg = avgRanges.length >= 5 ? avgRanges.reduce((a, b) => a + b, 0) / avgRanges.length : null;
    const lastOn = onBars[onBars.length - 1].c;
    let inventory: 'long' | 'short' | 'neutral' | null = null;
    if (prior) { const ch = lastOn - prior.settleApprox, band = atr20 != null ? 0.1 * atr20 : 4 * tick; inventory = Math.abs(ch) <= band ? 'neutral' : ch > 0 ? 'long' : 'short'; }
    overnight = { high: onHL.h, low: onHL.l, mid: (onHL.h + onHL.l) / 2, range, rangeVsAvg: avg ? round(range / avg, 3) : null, avgN: avgRanges.length, inventory, complete: rthOpen != null && asOf >= rthOpen };
  }

  // RTH-dependent fields
  let gap: MarketContext['gap'] = null;
  const ranges: MarketContext['ranges'] = { or5: null, or15: null, or30: null, ib: null };
  let dayType: MarketContext['dayType'] = null;
  const rthBars = rthOpen != null && asOf >= rthOpen ? slice(today, rthOpen, asOf + 1) : [];
  if (rthOpen != null && rthBars.length && rthBars[0].t === rthOpen && prior) {
    const open = rthBars[0].o;
    const vsClose = open - prior.close;
    const filled = vsClose > 0 ? rthBars.some((b) => b.l <= prior.close) : vsClose < 0 ? rthBars.some((b) => b.h >= prior.close) : true;
    gap = { open, vsClose, vsSettle: open - prior.settleApprox, atrFrac: atr20 ? round(vsClose / atr20, 3) : null, filled };
  }
  if (rthOpen != null) {
    const mk = (mins: number) => {
      const end = rthOpen + mins * MIN;
      if (asOf < end) return null; // not complete yet as of entry
      const w = slice(rthBars, rthOpen, end);
      if (w.length < mins * 0.8) return null; // too many missing minutes to trust
      return rangeCtx(w, slice(rthBars, end, asOf + 1), price);
    };
    ranges.or5 = mk(5); ranges.or15 = mk(15); ranges.or30 = mk(30); ranges.ib = mk(60);
    const ib = ranges.ib;
    if (ib) {
      const width = ib.high - ib.low, a = hiLo(rthBars)!;
      const upExt = width > 0 ? (a.h - ib.high) / width : 0, dnExt = width > 0 ? (ib.low - a.l) / width : 0;
      const label = upExt > 0 && dnExt > 0 ? 'neutral' : upExt >= 1 ? 'trend-up' : dnExt >= 1 ? 'trend-down' : upExt > 0 || dnExt > 0 ? 'normal-variation' : 'inside-ib';
      dayType = { label, provisional: true };
    }
  }

  // VWAP (Globex session) and RTH VWAP
  let vwap: MarketContext['vwap'] = null;
  const gv = vwapOf(today);
  if (gv) {
    const rv = rthBars.length ? vwapOf(rthBars) : null;
    vwap = {
      value: gv.value, sd: gv.sd, distPts: price - gv.value, distSd: gv.sd > 0 ? round((price - gv.value) / gv.sd, 3) : null,
      rth: rv ? { value: rv.value, sd: rv.sd, distPts: price - rv.value, distSd: rv.sd > 0 ? round((price - rv.value) / rv.sd, 3) : null } : null,
    };
  }

  // Volume profile
  const priorProfile = pr ? profileOf(pr.rth, tick) : null;
  const developing = profileOf(today, tick);
  const profile = { prior: priorProfile, developing, vsPriorValue: priorProfile ? pos(price, priorProfile.vah, priorProfile.val) : null };

  // Levels
  const levels: Level[] = [];
  const add = (name: string, p: number | null | undefined) => { if (p != null && Number.isFinite(p)) levels.push({ name, price: p, distTicks: Math.round((price - p) / tick) }); };
  if (prior) { add('Prior high', prior.high); add('Prior low', prior.low); add('Prior close', prior.close); }
  if (overnight) { add('ON high', overnight.high); add('ON low', overnight.low); }
  const wk = tradingWeekStart(asOf);
  const lastWeek = daily.filter((d) => d.t < wk && d.t >= wk - 7 * 24 * HOUR - HOUR);
  const lw = hiLo(lastWeek);
  if (lw) { add('Prior week high', lw.h); add('Prior week low', lw.l); }
  const step = inst.root === 'NQ' ? 100 : 25;
  add('Round number', Math.round(price / step) * step);
  const nearest = levels.length ? levels.reduce((a, b) => (Math.abs(b.distTicks) < Math.abs(a.distTicks) ? b : a)) : null;

  // Intermarket relative strength
  let intermarket: MarketContext['intermarket'] = null;
  if (other && m1.length && other.m1.length) {
    const ret = (bars: Bar[], mins: number) => {
      if (!bars.length) return null;
      const now = bars[bars.length - 1];
      if (asOf - (now.t + MIN) > 2 * MIN) return null; // stale
      const i = lowerBound(bars, now.t - mins * MIN + 1) - 1;
      const then = bars[i];
      if (!then || now.t - then.t > (mins + 2) * MIN) return null;
      return (now.c - then.c) / then.c * 100;
    };
    const r15 = ret(m1, 15), o15 = ret(other.m1, 15), r60 = ret(m1, 60), o60 = ret(other.m1, 60);
    if (r15 != null && o15 != null) intermarket = {
      other: other.symbol, ret15: round(r15), ret60: r60 != null ? round(r60) : null, otherRet15: round(o15), otherRet60: o60 != null ? round(o60) : null,
      rs15: round(r15 - o15), rs60: r60 != null && o60 != null ? round(r60 - o60) : null, confirm15: Math.sign(r15) === Math.sign(o15),
    };
  }

  // Volatility
  const dayHL = hiLo(today);
  const rangeSoFar = dayHL ? dayHL.h - dayHL.l : 0;
  const volatility = { rangeSoFar, atr20, atrN: trs.length, rangeVsAtr: atr20 ? round(rangeSoFar / atr20, 3) : null };

  // Calendar (scheduled events only)
  const high = (input.events ?? []).filter((e) => e.impact === 'high').sort((a, b) => a.t - b.t);
  const nx = high.find((e) => e.t >= asOf), ls = [...high].reverse().find((e) => e.t < asOf);
  const calendar = {
    next: nx ? { title: nx.title, minutes: Math.round((nx.t - asOf) / MIN) } : null,
    last: ls ? { title: ls.title, minutes: Math.round((asOf - ls.t) / MIN) } : null,
    within15: (!!nx && nx.t - asOf <= 15 * MIN) || (!!ls && asOf - ls.t <= 15 * MIN),
  };

  return {
    asOf, tradingDate: date, session: sessionBucket(asOf), timeBucket: timeBucket15(asOf), dow: dowName(asOf), contract: ri.contract, rollWeek: ri.inRollWeek,
    provenance: { ...input.source, resolution: '1m', barsUsed: today.length },
    prior, overnight, gap, ranges, dayType, vwap, profile, levels: { nearest, all: levels }, intermarket, volatility, calendar,
  };
}
