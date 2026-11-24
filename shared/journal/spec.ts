/**
 * Futures specifications and the CME equity-index calendar, as used by the journal.
 * Single source of truth: contract values come from INSTRUMENTS; everything here is pure and tested.
 * Times are UTC milliseconds; "ET" means America/New_York wall-clock time (DST-correct).
 */
import { INSTRUMENTS, type Sym } from '../types';
import { DAY, ET, HOUR, MIN, localMinutes, tradingDayStart, tzOffset, usHoliday } from '../sessions';
import { frontMonth, quarterlyExpiry } from '../contracts';

export { INSTRUMENTS };
export const pointValue = (s: Sym) => INSTRUMENTS[s].pointValue;
export const tickValue = (s: Sym) => INSTRUMENTS[s].tickValue;
export const tickSize = (s: Sym) => INSTRUMENTS[s].tickSize;
/** Mini-equivalent contracts: 1 MNQ = 0.1 NQ, 1 MES = 0.1 ES. */
export const miniEquivalent = (s: Sym, qty: number) => (INSTRUMENTS[s].micro ? qty / 10 : qty);

// ── Trading day ────────────────────────────────────────────────────────────

/** Wall-clock ET date parts of a timestamp. */
function etParts(ts: number) {
  const d = new Date(ts + tzOffset(ts, ET));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), dow: d.getUTCDay(), min: localMinutes(ts, ET) };
}
const iso = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** UTC timestamp of an ET wall-clock time on a given calendar date (DST-correct). */
export function etTime(y: number, m: number, d: number, minutes: number): number {
  const guess = Date.UTC(y, m, d, 0, minutes);
  let t = guess - tzOffset(guess - 5 * HOUR, ET);
  t = guess - tzOffset(t, ET);
  return t;
}

/**
 * Trading date of a timestamp: the ET calendar date on which its Globex session closes.
 * The session runs 18:00 ET → 17:00 ET next day, so 19:00 Monday belongs to Tuesday,
 * and Sunday-evening trading belongs to Monday.
 */
export function tradingDate(ts: number): string {
  const p = etParts(tradingDayStart(ts) + 7 * HOUR); // 18:00 + 7h = 01:00 on the closing date
  return iso(p.y, p.m, p.d);
}

// ── CME holiday schedule ───────────────────────────────────────────────────

export type DayKind = 'regular' | 'closed' | 'holiday-halt' | 'early-close';
export interface DaySchedule {
  date: string; kind: DayKind; holiday: string | null;
  /** Session close for this trading date (UTC). Regular: 17:00 ET. */
  close: number;
  /** RTH window, or null when there is no regular cash session. */
  rth: { open: number; close: number } | null;
}

/**
 * Equity-index (NQ/ES) Globex schedule for a trading date "YYYY-MM-DD".
 * Encodes CME's usual pattern; exceptional one-off changes can be supplied via `overrides`.
 * - Closed: New Year's Day, Good Friday, Christmas Day.
 * - Holiday halt at 13:00 ET (no RTH session): MLK, Presidents', Memorial, Juneteenth, Independence, Labor Day, Thanksgiving.
 * - Early close at 13:15 ET: day after Thanksgiving, Christmas Eve, and July 3 when it's a weekday.
 * Weekends are 'closed'.
 */
const schedules = new Map<string, DaySchedule>();
/** The day's schedule; without overrides the answer for a date never changes, so it is kept. */
export function daySchedule(date: string, overrides: Record<string, Partial<Pick<DaySchedule, 'kind'>> & { closeMin?: number }> = {}): DaySchedule {
  const plain = overrides[date] === undefined;
  if (plain) { const hit = schedules.get(date); if (hit) return hit; }
  const out = scheduleOf(date, overrides);
  if (plain) { if (schedules.size > 20_000) schedules.clear(); schedules.set(date, Object.freeze(out)); }
  return out;
}
function scheduleOf(date: string, overrides: Record<string, Partial<Pick<DaySchedule, 'kind'>> & { closeMin?: number }>): DaySchedule {
  const [y, m1, d] = date.split('-').map(Number);
  const m = m1 - 1;
  const noon = etTime(y, m, d, 12 * 60);
  const dow = new Date(Date.UTC(y, m, d)).getUTCDay();
  const holiday = usHoliday(noon);
  let kind: DayKind = 'regular', closeMin = 17 * 60;
  if (dow === 0 || dow === 6) kind = 'closed';
  else if (holiday === "New Year's Day" || holiday === 'Good Friday' || holiday === 'Christmas Day') kind = 'closed';
  else if (holiday) { kind = 'holiday-halt'; closeMin = 13 * 60; }
  else if (isDayAfterThanksgiving(y, m, d) || (m === 11 && d === 24) || (m === 6 && d === 3)) { kind = 'early-close'; closeMin = 13 * 60 + 15; }
  const o = overrides[date];
  if (o) { if (o.kind) kind = o.kind; if (o.closeMin != null) closeMin = o.closeMin; }
  const close = etTime(y, m, d, closeMin);
  const rth = kind === 'regular' ? { open: etTime(y, m, d, 9 * 60 + 30), close: etTime(y, m, d, 16 * 60) }
    : kind === 'early-close' ? { open: etTime(y, m, d, 9 * 60 + 30), close } : null;
  return { date, kind, holiday, close, rth };
}
function isDayAfterThanksgiving(y: number, m: number, d: number): boolean {
  if (m !== 10) return false;
  const first = new Date(Date.UTC(y, 10, 1)).getUTCDay();
  const thanksgiving = 1 + ((4 - first + 7) % 7) + 21;
  return d === thanksgiving + 1;
}

/** Is Globex trading NQ/ES at ts? Includes the daily halt, weekends and the holiday schedule. */
export function isCmeOpen(ts: number): boolean {
  const p = etParts(ts);
  if (p.min >= 17 * 60 && p.min < 18 * 60) return false; // daily maintenance halt
  if (p.dow === 6) return false;
  if (p.dow === 5 && p.min >= 17 * 60) return false;
  if (p.dow === 0 && p.min < 18 * 60) return false;
  const sch = daySchedule(tradingDate(ts));
  if (sch.kind === 'closed') return false;
  if (ts >= sch.close) return false;
  // A trading date only reopens at 18:00 ET of the previous evening if that evening is not itself inside a closure.
  return true;
}

// ── Session buckets ────────────────────────────────────────────────────────

export type SessionBucket = 'asia' | 'london' | 'preRth' | 'open' | 'morning' | 'lunch' | 'afternoon' | 'close' | 'postClose' | 'halt';
export const SESSION_LABEL: Record<SessionBucket, string> = {
  asia: 'Asia (overnight)', london: 'London', preRth: 'Pre-RTH', open: 'RTH open', morning: 'Morning', lunch: 'Lunch',
  afternoon: 'Afternoon', close: 'Close', postClose: 'Post-close', halt: 'Halt / closed',
};

/** Minutes after ET midnight at which 07:00 London falls on the ET date of ts (02:00 normally, 03:00 during US/UK DST mismatch weeks). */
export function londonOpenEtMinutes(ts: number): number {
  const p = etParts(ts);
  const lonMidnightUtc = Date.UTC(p.y, p.m, p.d, 12) ; // reference instant on that date
  const lonOff = tzOffset(lonMidnightUtc, 'Europe/London'), etOff = tzOffset(lonMidnightUtc, ET);
  return 7 * 60 - (lonOff - etOff) / MIN;
}

/**
 * Session bucket in exchange time. London starts at 07:00 London time (02:00 ET in normal weeks,
 * 03:00 ET during the spring/autumn weeks when US and UK daylight saving disagree).
 */
export function sessionBucket(ts: number): SessionBucket {
  if (!isCmeOpen(ts)) return 'halt';
  const m = localMinutes(ts, ET);
  if (m >= 18 * 60) return 'asia';
  if (m < londonOpenEtMinutes(ts)) return 'asia';
  if (m < 8 * 60 + 30) return 'london';
  if (m < 9 * 60 + 30) return 'preRth';
  if (m < 10 * 60) return 'open';
  if (m < 11 * 60 + 30) return 'morning';
  if (m < 13 * 60 + 30) return 'lunch';
  if (m < 15 * 60) return 'afternoon';
  if (m < 16 * 60) return 'close';
  return 'postClose';
}

/** 15-minute ET time-of-day bucket label, e.g. "09:45". */
export function timeBucket15(ts: number): string {
  const m = Math.floor(localMinutes(ts, ET) / 15) * 15;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// ── Contracts & roll ───────────────────────────────────────────────────────

export interface RollInfo { contract: string; expiry: number; rollStart: number; inRollWeek: boolean }
/**
 * Front-month contract at ts, and whether ts falls in roll week: from 8 days before the expiring
 * contract's third-Friday expiry until that expiry. Contract names are broker short form (NQZ6).
 */
export function rollInfo(sym: Sym, ts: number): RollInfo {
  const fm = frontMonth(sym, ts);
  // The contract that is (or was most recently) expiring around now: the quarter of `fm` minus one.
  const y = new Date(ts).getUTCFullYear();
  let inRollWeek = false;
  for (const yy of [y - 1, y, y + 1]) for (const mm of [2, 5, 8, 11]) {
    const exp = quarterlyExpiry(yy, mm);
    if (ts >= exp - 8 * DAY && ts < exp) inRollWeek = true;
  }
  return { contract: fm.name, expiry: fm.expiry, rollStart: fm.expiry - 8 * DAY, inRollWeek };
}

/** Root of a symbol for cross-product grouping. */
export const rootOf = (s: Sym) => INSTRUMENTS[s].root;
/** Weekday of the trading date (Sunday-evening trades count as Monday). */
export const dowName = (ts: number) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(tradingDate(ts) + 'T12:00:00Z').getUTCDay()];
