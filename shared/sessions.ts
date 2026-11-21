/**
 * Session engine: exchange-time conversion (DST-correct via the IANA database),
 * CME trading-day boundaries, session classification and reference levels.
 */
import type { Bar, Levels, SessionConfig, SessionStat, TfId, TimeTf } from './types';
import { buildProfile } from './orderflow';

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const ET = 'America/New_York';
/** CME equity-index trading day starts 18:00 ET. */
const DAY_START_MIN = 18 * 60;

const fmts = new Map<string, Intl.DateTimeFormat>();
const offCache = new Map<string, number>();

/** Milliseconds to add to a UTC timestamp to get wall-clock time in `tz`. */
export function tzOffset(ts: number, tz: string = ET): number {
  const hour = Math.floor(ts / HOUR);
  const key = tz + hour;
  const hit = offCache.get(key);
  if (hit !== undefined) return hit;
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmts.set(tz, f);
  }
  const base = hour * HOUR;
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(base)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  const off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - base;
  if (offCache.size > 50_000) offCache.clear();
  offCache.set(key, off);
  return off;
}

export const localMinutes = (ts: number, tz: string = ET) => Math.floor((((ts + tzOffset(ts, tz)) % DAY) + DAY) % DAY / MIN);
export const localDow = (ts: number, tz: string = ET) => new Date(ts + tzOffset(ts, tz)).getUTCDay();

let memoStart = 0;
/** Start (UTC ms) of the CME trading day containing ts: the most recent 18:00 ET. */
export function tradingDayStart(ts: number): number {
  if (ts >= memoStart && ts < memoStart + 22 * HOUR) return memoStart;
  const off = tzOffset(ts);
  const local = ts + off;
  const shift = DAY_START_MIN * MIN;
  const localStart = Math.floor((local - shift) / DAY) * DAY + shift;
  let start = localStart - off;
  const off2 = tzOffset(start);
  if (off2 !== off) start = localStart - off2;
  if (start > ts) start -= DAY;
  memoStart = start;
  return start;
}

/** Start of the trading week: Sunday 18:00 ET. */
export function tradingWeekStart(ts: number): number {
  let s = tradingDayStart(ts);
  for (let i = 0; i < 7 && localDow(s) !== 0; i++) s = tradingDayStart(s - 1);
  return s;
}

/** Calendar month key in ET for the trading day (uses the day the session closes in). */
export function tradingMonthKey(ts: number): number {
  const d = new Date(tradingDayStart(ts) + tzOffset(ts) + 12 * HOUR);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

/** Regular CME Globex hours: Sun 18:00 – Fri 17:00 ET with a daily 17:00–18:00 halt. Exchange holidays are not modelled. */
export function isMarketOpen(ts: number): boolean {
  const dow = localDow(ts);
  const m = localMinutes(ts);
  if (dow === 6) return false;
  if (dow === 0) return m >= 18 * 60;
  if (dow === 5) return m < 17 * 60;
  return m < 17 * 60 || m >= 18 * 60;
}

export const TF_MS: Record<TimeTf, number> = {
  '1s': 1000, '5s': 5000, '15s': 15_000, '30s': 30_000, '1m': MIN, '2m': 2 * MIN, '3m': 3 * MIN, '5m': 5 * MIN,
  '15m': 15 * MIN, '30m': 30 * MIN, '1h': HOUR, '4h': 4 * HOUR, '1D': DAY, '1W': 7 * DAY,
};
export const TIMEFRAMES = Object.keys(TF_MS) as TimeTf[];
export const isTimeTf = (x: unknown): x is TimeTf => typeof x === 'string' && x in TF_MS;
/** Parses a price-based series id such as T512, R16 or K20. */
export function priceTf(tf: string): { kind: 'T' | 'R' | 'K'; n: number } | null {
  const m = /^([TRK])(\d{1,5})$/.exec(tf);
  const n = m ? Number(m[2]) : 0;
  return m && n >= 1 && n <= 50_000 ? { kind: m[1] as 'T' | 'R' | 'K', n } : null;
}
export const isTf = (x: unknown): x is TfId => isTimeTf(x) || (typeof x === 'string' && priceTf(x) !== null);
/** Nominal bar duration; price-based series have none, so one minute is used for axis extrapolation only. */
export const tfMillis = (tf: TfId) => (isTimeTf(tf) ? TF_MS[tf] : MIN);
export const tfLabel = (tf: TfId) => { const p = priceTf(tf); return !p ? tf : p.kind === 'T' ? `${p.n} tick` : p.kind === 'R' ? `Range ${p.n}` : `Renko ${p.n}`; };

/**
 * US holidays on which CME equity-index futures run a shortened or closed session. Dates are derived
 * from the statutory rules; the exact halt times vary by year and must be checked against the CME calendar.
 */
export function usHoliday(ts: number): string | null {
  const d = new Date(ts + tzOffset(ts));
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate(), dow = d.getUTCDay();
  const nth = (n: number, wd: number) => { const first = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + ((wd - first + 7) % 7) + (n - 1) * 7; };
  const lastMon = () => { const last = new Date(Date.UTC(y, m + 1, 0)); return last.getUTCDate() - ((last.getUTCDay() + 6) % 7); };
  const fixed = (mm: number, dd: number) => { // observed on Friday/Monday when it falls on a weekend
    const wd = new Date(Date.UTC(y, mm, dd)).getUTCDay();
    const obs = wd === 6 ? dd - 1 : wd === 0 ? dd + 1 : dd;
    return m === mm && day === obs;
  };
  if (fixed(0, 1)) return "New Year's Day";
  if (m === 0 && dow === 1 && day === nth(3, 1)) return 'Martin Luther King Jr. Day';
  if (m === 1 && dow === 1 && day === nth(3, 1)) return "Presidents' Day";
  if (m === 4 && dow === 1 && day === lastMon()) return 'Memorial Day';
  if (fixed(5, 19)) return 'Juneteenth';
  if (fixed(6, 4)) return 'Independence Day';
  if (m === 8 && dow === 1 && day === nth(1, 1)) return 'Labor Day';
  if (m === 10 && dow === 4 && day === nth(4, 4)) return 'Thanksgiving';
  if (fixed(11, 25)) return 'Christmas Day';
  // Good Friday (anonymous Gregorian computus)
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7, mm = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = Date.UTC(y, Math.floor((h + l - 7 * mm + 114) / 31) - 1, ((h + l - 7 * mm + 114) % 31) + 1);
  if (Date.UTC(y, m, day) === easter - 2 * DAY) return 'Good Friday';
  return null;
}

export function bucketStart(t: number, tf: TimeTf): number {
  if (tf === '1D') return tradingDayStart(t);
  if (tf === '1W') return tradingWeekStart(t);
  const ms = TF_MS[tf];
  return Math.floor(t / ms) * ms;
}

export const DEFAULT_SESSIONS: SessionConfig = {
  tz: ET,
  sessions: [
    { id: 'asia', name: 'Asia', start: 18 * 60, end: 3 * 60 },
    { id: 'london', name: 'London', start: 3 * 60, end: 9 * 60 + 30 },
    { id: 'ny', name: 'New York', start: 9 * 60 + 30, end: 16 * 60 },
  ],
  rthStart: 9 * 60 + 30,
  rthEnd: 16 * 60,
  premarketStart: 4 * 60,
  orMinutes: 15,
  ibMinutes: 60,
};

export function validSessionConfig(c: SessionConfig): boolean {
  const okMin = (m: unknown) => typeof m === 'number' && Number.isInteger(m) && m >= 0 && m < 1440;
  try { new Intl.DateTimeFormat('en-US', { timeZone: c.tz }); } catch { return false; }
  return Array.isArray(c.sessions) && c.sessions.length <= 8 && c.sessions.every((s) => okMin(s.start) && okMin(s.end) && typeof s.name === 'string' && typeof s.id === 'string')
    && okMin(c.rthStart) && okMin(c.rthEnd) && okMin(c.premarketStart) && c.orMinutes >= 1 && c.orMinutes <= 240 && c.ibMinutes >= 1 && c.ibMinutes <= 390;
}

/** Offset (ms) from the trading-day start for a minute-of-day expressed in cfg.tz. */
export function sessionOffset(minute: number, dayStart: number, cfg: SessionConfig): number {
  const startLocalMin = localMinutes(dayStart, cfg.tz);
  return (((minute - startLocalMin) % 1440) + 1440) % 1440 * MIN;
}

export function sessionWindows(dayStart: number, cfg: SessionConfig): { id: string; name: string; start: number; end: number }[] {
  return cfg.sessions.map((s) => {
    const a = sessionOffset(s.start, dayStart, cfg);
    let b = sessionOffset(s.end, dayStart, cfg);
    if (b <= a) b += DAY;
    return { id: s.id, name: s.name, start: dayStart + a, end: dayStart + Math.min(b, DAY) };
  });
}

export function sessionAt(ts: number, cfg: SessionConfig): string {
  for (const w of sessionWindows(tradingDayStart(ts), cfg)) if (ts >= w.start && ts < w.end) return w.name;
  return 'Other';
}

export function lowerBound(bars: Bar[], t: number): number {
  let lo = 0, hi = bars.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].t < t) lo = m + 1; else hi = m; }
  return lo;
}

interface Range { open: number; high: number; low: number; close: number; volume: number; delta: number; n: number }
function range(bars: Bar[], t0: number, t1: number): Range | null {
  const a = lowerBound(bars, t0), b = lowerBound(bars, t1);
  if (b <= a) return null;
  let high = -Infinity, low = Infinity, volume = 0, delta = 0;
  for (let i = a; i < b; i++) { const x = bars[i]; if (x.h > high) high = x.h; if (x.l < low) low = x.l; volume += x.v; delta += x.av - x.bv; }
  return { open: bars[a].o, high, low, close: bars[b - 1].c, volume, delta, n: b - a };
}

/** Exact traded-volume-weighted price sum for a bar (uses the footprint when present). */
export function barPV(b: Bar, tickSize: number): number {
  if (b.fp.length) { let pv = 0; for (let i = 0; i < b.fp.length; i += 3) pv += b.fp[i] * tickSize * (b.fp[i + 1] + b.fp[i + 2]); return pv; }
  return ((b.h + b.l + b.c) / 3) * b.v;
}

/** Reference levels for the trading day containing `now`, from ascending 1-minute bars. */
export function computeLevels(bars: Bar[], now: number, cfg: SessionConfig, tickSize: number): Levels {
  const empty: Levels = { dayStart: tradingDayStart(now), open: null, high: null, low: null, volume: 0, vwap: null, cvd: 0, prevClose: null, settleEst: null, pdh: null, pdl: null, pwh: null, pwl: null, onh: null, onl: null, pmh: null, pml: null, rthOpen: null, rthHigh: null, rthLow: null, orh: null, orl: null, ibh: null, ibl: null, poc: null, vah: null, val: null, sessions: [] };
  if (!bars.length) return empty;
  let dayStart = tradingDayStart(now);
  if (lowerBound(bars, dayStart) >= bars.length) dayStart = tradingDayStart(bars[bars.length - 1].t);
  const L: Levels = { ...empty, dayStart };
  const dayEnd = dayStart + DAY;
  const i0 = lowerBound(bars, dayStart);
  const today = range(bars, dayStart, dayEnd);
  if (today) {
    L.open = today.open; L.high = today.high; L.low = today.low; L.volume = today.volume; L.cvd = today.delta;
    let pv = 0;
    for (let i = i0; i < bars.length; i++) pv += barPV(bars[i], tickSize);
    L.vwap = today.volume > 0 ? pv / today.volume : null;
    const prof = buildProfile(bars, i0, bars.length, 1, 0.7, tickSize);
    if (prof.total > 0) { L.poc = prof.pocTick * tickSize; L.vah = prof.vahTick * tickSize; L.val = prof.valTick * tickSize; }
  }
  const rthS = dayStart + sessionOffset(cfg.rthStart, dayStart, cfg);
  const rthE = dayStart + sessionOffset(cfg.rthEnd, dayStart, cfg);
  const pmS = dayStart + sessionOffset(cfg.premarketStart, dayStart, cfg);
  const on = range(bars, dayStart, rthS); if (on) { L.onh = on.high; L.onl = on.low; }
  const pm = range(bars, pmS, rthS); if (pm) { L.pmh = pm.high; L.pml = pm.low; }
  const rth = range(bars, rthS, rthE); if (rth) { L.rthOpen = rth.open; L.rthHigh = rth.high; L.rthLow = rth.low; }
  const or = range(bars, rthS, rthS + cfg.orMinutes * MIN); if (or) { L.orh = or.high; L.orl = or.low; }
  const ib = range(bars, rthS, rthS + cfg.ibMinutes * MIN); if (ib) { L.ibh = ib.high; L.ibl = ib.low; }
  if (i0 > 0) {
    const pStart = tradingDayStart(bars[i0 - 1].t);
    const prev = range(bars, pStart, dayStart);
    if (prev) { L.pdh = prev.high; L.pdl = prev.low; L.prevClose = prev.close; }
    const pRthE = pStart + sessionOffset(cfg.rthEnd, pStart, cfg);
    const k = lowerBound(bars, pRthE);
    if (k > 0 && bars[k - 1].t >= pStart) L.settleEst = bars[k - 1].c;
  }
  const wStart = tradingWeekStart(dayStart);
  const w0 = lowerBound(bars, wStart);
  if (w0 > 0) {
    const pw = range(bars, tradingWeekStart(bars[w0 - 1].t), wStart);
    if (pw) { L.pwh = pw.high; L.pwl = pw.low; }
  }
  const stats: SessionStat[] = [];
  for (const w of sessionWindows(dayStart, cfg)) {
    const r = range(bars, w.start, w.end);
    if (r) stats.push({ id: w.id, name: w.name, start: w.start, end: w.end, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, delta: r.delta });
  }
  L.sessions = stats;
  return L;
}
