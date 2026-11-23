/**
 * Intent tickets: what I meant to do, written before the fill exists. When the fills arrive (by import, usually
 * hours later) a ticket joins the first trade of the same index and side that starts within 30 minutes after it was
 * written. Its words then count as said before the entry, which is the only time they can prove anything. Pure.
 */
import { INSTRUMENTS, isSym, type Side, type Sym } from '../types';
import { groupFills, type TradeCore } from './model';
import { liveFills, notesOf, type Cell, type JournalDoc, type Notes } from './doc';

export interface Intent { id: string; at: number; basis: Cell['basis']; symbol: Sym; side: Side; setup: string; reason: string; stop: number | null; target: number | null; confidence: number | null }
const MIN = 60_000;
/** A ticket matches a trade whose entry is from 1 minute before it was written (clock slack) to 30 minutes after. */
const MATCH = { before: 1 * MIN, after: 30 * MIN };
const FIELDS = ['setup', 'reason', 'stop', 'target', 'confidence'] as const;

export function intentsOf(n: Notes): Intent[] {
  const out: Intent[] = [];
  for (const [subject, f] of Object.entries(n)) {
    if (!subject.startsWith('intent:') || !f.ticket || f.withdrawn?.v) continue;
    const v = f.ticket.v as Partial<Intent>;
    if (!v || !isSym(v.symbol) || (v.side !== 1 && v.side !== -1)) continue;
    out.push({ id: subject, at: f.ticket.first, basis: f.ticket.basis, symbol: v.symbol, side: v.side, setup: String(v.setup ?? ''), reason: String(v.reason ?? ''), stop: typeof v.stop === 'number' ? v.stop : null, target: typeof v.target === 'number' ? v.target : null, confidence: typeof v.confidence === 'number' ? v.confidence : null });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Each ticket to at most one trade and each trade to at most one ticket: the earliest ticket takes the nearest entry. */
export function matchIntents(trades: Pick<TradeCore, 'id' | 'symbol' | 'side' | 'entryTime'>[], intents: Intent[]): { byTrade: Map<string, Intent>; unmatched: Intent[] } {
  const byTrade = new Map<string, Intent>(), unmatched: Intent[] = [];
  const sorted = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  for (const i of intents) {
    const root = INSTRUMENTS[i.symbol].root;
    const t = sorted.find((x) => !byTrade.has(x.id) && INSTRUMENTS[x.symbol].root === root && x.side === i.side && x.entryTime >= i.at - MATCH.before && x.entryTime <= i.at + MATCH.after);
    if (t) byTrade.set(t.id, i); else unmatched.push(i);
  }
  return { byTrade, unmatched };
}

/**
 * Notes with tickets folded into their trades. A word I wrote on the trade itself wins (it may be a correction), but
 * the ticket stays its first version, so "first written" is the ticket's time.
 */
export function journalNotes(doc: JournalDoc, notes: Notes = notesOf(doc.testimony)): Notes {
  const intents = intentsOf(notes);
  if (!intents.length) return notes;
  const { byTrade } = matchIntents(groupFills(liveFills(doc)).trades, intents);
  if (!byTrade.size) return notes;
  const out: Notes = Object.assign(Object.create(null) as Notes, notes);
  for (const [id, i] of byTrade) {
    const own = notes[id] ?? {}, merged: Record<string, Cell> = { ...own };
    for (const f of FIELDS) {
      const v = i[f];
      if (v === null || v === '') continue;
      const o = own[f];
      merged[f] = o ? { ...o, first: Math.min(o.first, i.at), n: o.n + 1 } : { v, at: i.at, basis: i.basis, first: i.at, n: 1 };
    }
    merged.intent = { v: i.id, at: i.at, basis: i.basis, first: i.at, n: 1 };
    out[id] = merged;
  }
  return out;
}
