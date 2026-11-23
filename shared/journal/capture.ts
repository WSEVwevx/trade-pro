/**
 * What still needs me: the inbox, and the broker statement check. Pure. The inbox never nags about trading more; it
 * lists only what would make the record true and complete.
 */
import { daySchedule, tradingDate } from './spec';
import { note, solidR, type Notes, type Trade } from './doc';
import type { OpenPosition } from './model';
import { intentsOf, matchIntents } from './intent';
import type { DayCell } from './review';

export interface Statement { date: string; account: string; net: number; fees: number | null; contracts: number }
export function statementsOf(n: Notes): Statement[] {
  const out = new Map<string, Statement>();
  // One per account per day (stmt:DATE:ACCOUNT). Older journals kept one per day (day:DATE); the newer form wins.
  for (const pass of ['day:', 'stmt:'] as const) for (const [s, f] of Object.entries(n)) {
    if (!s.startsWith(pass) || !f.statement) continue;
    const v = f.statement.v as Partial<Statement> | null;
    if (!v || typeof v.net !== 'number') continue;
    const date = s.slice(pass.length, pass.length + 10), account = String(v.account ?? '');
    out.set(`${date}|${account}`, { date, account, net: v.net, fees: typeof v.fees === 'number' ? v.fees : null, contracts: typeof v.contracts === 'number' ? v.contracts : 0 });
  }
  return [...out.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.account < b.account ? -1 : 1));
}

export interface ReconRow { date: string; account: string; broker: number; journal: number; diff: number; trades: number; state: 'match' | 'differs' | 'accepted'; why: string }
/** Broker net per day against the journal's. Within $1.50 a contract is a match (rounding of fees); otherwise it differs until I accept it with a reason. */
export function reconcile(trades: Trade[], n: Notes): ReconRow[] {
  return statementsOf(n).map((s) => {
    const mine = trades.filter((t) => t.tradingDate === s.date && (!s.account || t.account === s.account));
    const journal = Math.round(mine.reduce((a, t) => a + t.net, 0) * 100) / 100, diff = Math.round((s.net - journal) * 100) / 100;
    const key = `recon:${s.date}:${s.account || 'all'}`, ok = note(n, key, 'accepted', false), why = note(n, key, 'note', '');
    const tol = 1.5 * Math.max(1, s.contracts);
    return { date: s.date, account: s.account, broker: s.net, journal, diff, trades: mine.length, state: Math.abs(diff) <= tol ? 'match' : ok ? 'accepted' : 'differs', why };
  });
}

export interface InboxItem { key: string; title: string; detail: string; n: number; go: { path: string; q?: Record<string, string> } | null; action?: 'no-trade' }
export interface InboxInput { trades: Trade[]; notes: Notes; open: OpenPosition[]; days: DayCell[]; today: string; now: number; barDates: Set<string> }

/** In order of how much each one costs the truth of the record. */
export function inboxOf(x: InboxInput): InboxItem[] {
  const out: InboxItem[] = [];
  const recent = x.days.filter((d) => d.date >= addDays(x.today, -30));
  for (const o of x.open) out.push({ key: `open:${o.account}|${o.contract}`, title: `${o.contract} is still open in the journal`, detail: `${o.qty > 0 ? 'Long' : 'Short'} ${Math.abs(o.qty)} since ${tradingDate(o.since)}. Import the closing fill, or the file that has it.`, n: 1, go: { path: 'capture', q: { tab: 'import' } } });
  const differs = reconcile(x.trades, x.notes).filter((r) => r.state === 'differs');
  if (differs.length) out.push({ key: 'recon', title: `${differs.length} statement day${differs.length === 1 ? '' : 's'} differ from the journal`, detail: differs.slice(0, 3).map((r) => `${r.date}: ${r.diff > 0 ? '+' : '−'}$${Math.abs(r.diff).toFixed(2)}`).join(' · '), n: differs.length, go: { path: 'capture', q: { tab: 'statement' } } });
  const openDays = new Set(x.open.map((o) => tradingDate(o.since)));
  const unknown = recent.filter((d) => d.state === 'unknown' && !openDays.has(d.date));
  for (const d of unknown.slice(-5).reverse()) out.push({ key: `day:${d.date}`, title: `${dayName(d.date)}: nothing recorded`, detail: 'If you did not trade, say so. If you did, import the fills.', n: 1, go: null, action: 'no-trade' });
  const tickets = matchIntents(x.trades, intentsOf(x.notes)).unmatched.filter((i) => x.now - i.at > 35 * 60_000 && i.at > x.now - 14 * 86_400_000);
  if (tickets.length) out.push({ key: 'intents', title: `${tickets.length} intent ticket${tickets.length === 1 ? '' : 's'} without a trade`, detail: 'Either the fills are not imported yet, or you did not take the trade. Both are worth knowing.', n: tickets.length, go: { path: 'capture', q: { tab: 'import' } } });
  const noStop = x.trades.filter((t) => t.tradingDate >= addDays(x.today, -30) && solidR(t) === null);
  if (noStop.length) out.push({ key: 'nostop', title: `${noStop.length} recent trade${noStop.length === 1 ? '' : 's'} without a known stop`, detail: 'Without the stop there is no R, and the trade cannot count in any claim.', n: noStop.length, go: { path: 'trades', q: { r: 'none' } } });
  const unrev = x.trades.filter((t) => t.tradingDate >= addDays(x.today, -30) && !note(x.notes, t.id, 'reviewed', false));
  if (unrev.length) out.push({ key: 'review', title: `${unrev.length} recent trade${unrev.length === 1 ? '' : 's'} not reviewed`, detail: 'Oldest first is easiest: memory fades, the record does not.', n: unrev.length, go: { path: 'trades', q: { reviewed: 'no', sort: 'when' } } });
  const barless = [...new Set(x.trades.filter((t) => t.tradingDate >= addDays(x.today, -30)).map((t) => t.tradingDate))].filter((d) => !x.barDates.has(d));
  if (barless.length) out.push({ key: 'bars', title: `${barless.length} recent traded day${barless.length === 1 ? '' : 's'} without minute bars`, detail: 'Bars give each trade its excursion, context and replay. Export 1-minute bars from your platform for those days.', n: barless.length, go: { path: 'capture', q: { tab: 'bars' } } });
  const lock = daySchedule(x.today).rth?.open ?? null;
  if (lock && x.now < lock && !x.notes[`day:${x.today}`]?.plan) out.push({ key: 'plan', title: 'No plan for today yet', detail: `It can be written until the regular open at 09:30 ET.`, n: 1, go: { path: 'capture', q: { tab: 'plan' } } });
  return out;
}

/** "Monday, October 26": the date as a person says it. */
export const dayName = (date: string) => new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
export function addDays(date: string, k: number): string { return new Date(Date.parse(date + 'T12:00:00Z') + k * 86_400_000).toISOString().slice(0, 10); }
