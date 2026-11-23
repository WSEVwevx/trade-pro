/** Exchange time (DST-correct via the IANA database), CME trading-day boundaries and US holidays. */
import type { Bar } from './types';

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

/** Index of the first bar at or after t. */
export function lowerBound(bars: Bar[], t: number): number {
  let lo = 0, hi = bars.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].t < t) lo = m + 1; else hi = m; }
  return lo;
}
