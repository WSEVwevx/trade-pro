/**
 * What may be shown when a decision is graded blind: only what existed at the entry. No exit, no result, no later bar,
 * no word written afterwards, no contracts that a later fill added. Pure.
 */
import type { Bar, Sym } from '../types';
import { daySchedule } from './spec';
import { liveFills, notesOf, type JournalDoc, type NewEntry, type Notes, type Testimony, type Trade } from './doc';
import type { BarStore } from './bars';
import type { MarketContext } from './context';
import { armOn, experiments, running } from '../lab/lab';
import { tradingDate } from './spec';

export interface BlindView {
  id: string; symbol: Sym; contract: string; side: 1 | -1; qty: number; entryTime: number; entry: number; tradingDate: string;
  /** A stop and target a broker reported at the entry, or typed before it. */
  stop: number | null; target: number | null;
  bars: Bar[]; source: { sym: Sym; proxy: boolean } | null;
  context: MarketContext | null;
  /** The day's plan and anything said about this trade, both as of the entry. */
  said: Pick<Testimony, 'subject' | 'field' | 'value' | 'at'>[];
}
const MIN = 60_000;
export const barsKnownAt = (bars: Bar[], at: number): Bar[] => bars.filter((b) => b.t + MIN <= at);

export function blindView(t: Trade, doc: JournalDoc, store: BarStore): BlindView {
  const at = t.entryTime, keys = new Set(t.fillIds);
  const first = liveFills(doc).filter((f) => f.account === t.account && keys.has(f.id) && f.t <= at && f.side === t.side);
  const qty = first.reduce((n, f) => n + f.qty, 0) || 1, px = first.length ? first.reduce((n, f) => n + f.qty * f.price, 0) / qty : t.entryAvg;
  const seen = doc.testimony.filter((e) => e.at <= at), n = notesOf(seen);
  const near = (xs: JournalDoc['stops']) => xs.find((e) => e.account === t.account && e.contract === t.contract && e.t >= at - 1000 && e.t <= at + 2000)?.price ?? null;
  const typed = (f: string) => { const v = n[t.id]?.[f]?.v; return typeof v === 'number' ? v : null; };
  const src = store.source(t.symbol, t.tradingDate);
  return {
    id: t.id, symbol: t.symbol, contract: t.contract, side: t.side, qty, entryTime: at, entry: Math.round(px * 100) / 100, tradingDate: t.tradingDate,
    stop: near(doc.stops) ?? typed('stop'), target: near(doc.targets) ?? typed('target'),
    bars: src ? barsKnownAt(store.around(src.sym, t.tradingDate), at) : [], source: src, context: store.context({ symbol: t.symbol, tradingDate: t.tradingDate, entryTime: at, entryAvg: px }),
    said: seen.filter((e) => e.subject === t.id || (e.subject === `day:${t.tradingDate}` && e.field === 'plan')).map(({ subject, field, value, at: w }) => ({ subject, field, value, at: w })),
  };
}

/** When a day's plan stops being a plan: the regular open (or 09:30 on days without one). */
export const planLock = (date: string): number => { const s = daySchedule(date); return s.rth?.open ?? s.close - 7.5 * 3_600_000; };

/** Rules that depend on what is already written; the server and the demo both apply them. The reason, or null. */
export function refusal(notes: Notes, e: NewEntry, now: number): string | null {
  if (e.subject.startsWith('day:') && e.field === 'plan' && now >= planLock(e.subject.slice(4)) && e.wrote === undefined) return 'The plan locked at the open. Use the session notes instead.';
  if ((e.field === 'sealed' || e.field === 'protocol') && notes[e.subject]?.[e.field] !== undefined) return 'This is sealed and cannot be changed. Withdraw it and write a new one.';
  if (e.subject.startsWith('exp:') && e.field === 'assign' && notes[e.subject]?.assign !== undefined) return 'This day already has its arm. The seed chose it; it cannot be changed.';
  if (e.subject.startsWith('exp:') && e.field === 'assign') {
    const [, id, date] = e.subject.split(':'), x = experiments(notes).find((y) => y.id === id), arm = x ? armOn(x, date) : null;
    if (!x || !arm || (e.value as { arm?: string })?.arm !== arm) return 'Only the arm the seed chose can be written, on one of the experiment’s days.';
    if (date > tradingDate(now)) return 'A day’s arm is shown on that day, not before.';
  }
  if (/^exp:[a-z0-9]+$/.test(e.subject) && e.field === 'protocol' && running(notes, tradingDate(now))) return 'One experiment runs at a time. Stop the running one first.';
  if (e.subject.startsWith('grade:') && e.field === 'blind' && notes[e.subject]?.blind !== undefined) return 'A blind grade is kept as first given. Re-grade it in two weeks instead.';
  if (e.subject.startsWith('grade:') && e.field === 'again') {
    const g = notes[e.subject]?.blind;
    if (!g) return 'Grade it blind first.';
    if (now - g.at < 14 * 86_400_000) return 'A re-grade counts only two weeks or more after the first grade.';
  }
  return null;
}
