/** Which review reminder is due now. Once a day each, none on closed days, and never any money in the text. Pure. */
import { daySchedule, tradingDate } from './journal/spec';
import { isReal, note, type Notes, type Trade } from './journal/doc';
import type { ReminderSettings } from './journal/doc';

type ReminderKind = 'plan' | 'review' | 'week';
export interface Reminder { kind: ReminderKind; day: string; title: string; body: string; url: string }

const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit' });
export function etParts(now: number): { date: string; min: number; dow: string } {
  const p = Object.fromEntries(et.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute), dow: p.weekday };
}
const minutes = (s: string): number | null => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
/** A reminder later than this many minutes after its time is skipped: nothing is gained by a stale nudge. */
const LATE = 90;

export function dueReminders(o: { now: number; settings: ReminderSettings; notes: Notes; trades: Trade[]; sent: Record<string, string> }): Reminder[] {
  const { date, min, dow } = etParts(o.now), out: Reminder[] = [];
  const due = (k: ReminderKind) => { const at = minutes(o.settings[k] ?? ''); return at !== null && min >= at && min < at + LATE && o.sent[k] !== date; };
  const open = daySchedule(date).rth !== null;
  if (open && due('plan') && note<unknown>(o.notes, `day:${date}`, 'plan', null) === null)
    out.push({ kind: 'plan', day: date, title: 'Plan the day', body: 'Nothing written yet. The plan locks at the open.', url: '/#/today' });
  if (due('review')) {
    const todo = o.trades.filter((t) => isReal(t.prov) && tradingDate(t.exitTime) === date && !note<boolean>(o.notes, t.id, 'reviewed', false)).length;
    if (todo) out.push({ kind: 'review', day: date, title: 'Review', body: `${todo} trade${todo === 1 ? '' : 's'} from today not reviewed yet.`, url: '/#/inbox' });
  }
  if (dow === 'Sat' && due('week')) out.push({ kind: 'week', day: date, title: 'Weekly letter', body: 'This week is ready to read.', url: '/#/letters' });
  return out;
}
