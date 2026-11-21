/**
 * Notes written while offline, and how they are merged when the gateway is reachable again.
 *
 * Each queued edit remembers the value the field had on the server copy it was edited from (`base`). On sync:
 *  - the server still has `base`        → nobody else changed it: send the edit,
 *  - the server already has the new value → nothing to do,
 *  - the server has something else      → a conflict, shown to you to resolve (keep mine / keep theirs / keep
 *                                         both). Nothing is overwritten silently, and nothing is dropped.
 * Only free-text notes can be edited offline: day plan, session notes and review, and a trade's notes.
 */
import type { DayPlan } from './schema';
import { EMPTY_DAY } from './schema';
import type { JournalView } from './view';

export type DayField = 'plan' | 'sessionNotes' | 'review';
export type NoteTarget = { kind: 'day'; date: string; field: DayField } | { kind: 'trade'; tradeId: string; field: 'notes' };
export type NoteValue = string | DayPlan;
export interface NoteOp { target: NoteTarget; base: NoteValue; value: NoteValue; at: number }

export const targetKey = (t: NoteTarget) => (t.kind === 'day' ? `day:${t.date}:${t.field}` : `trade:${t.tradeId}:notes`);

export const sameValue = (a: unknown, b: unknown) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
function normalize(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k] ?? null]));
  }
  return v ?? '';
}

/** The value a target has in a (server) view. Unknown trades → null (the trade was deleted). */
export function currentValue(view: JournalView, t: NoteTarget): NoteValue | null {
  if (t.kind === 'trade') { const tr = view.trades.find((x) => x.id === t.tradeId); return tr ? tr.annotation.notes : null; }
  const d = view.days[t.date] ?? EMPTY_DAY;
  return t.field === 'plan' ? d.plan : d[t.field];
}

/**
 * Adds an edit to the outbox. A second edit of the same field replaces the value but keeps the first base,
 * so the comparison on sync is against what the server had before any offline editing. An edit back to the
 * original value removes the entry.
 */
export function enqueue(outbox: NoteOp[], op: NoteOp): NoteOp[] {
  const k = targetKey(op.target);
  const i = outbox.findIndex((o) => targetKey(o.target) === k);
  if (i < 0) return sameValue(op.base, op.value) ? outbox : [...outbox, op];
  const merged = { ...outbox[i], value: op.value, at: op.at };
  const next = outbox.filter((_, j) => j !== i);
  return sameValue(merged.base, merged.value) ? next : [...next, merged];
}

/** The view with queued edits applied, for display (never sent anywhere). */
export function overlay(view: JournalView, outbox: NoteOp[]): JournalView {
  if (!outbox.length) return view;
  let days = view.days, trades = view.trades;
  for (const op of outbox) {
    const t = op.target;
    if (t.kind === 'day') {
      const prev = days[t.date] ?? EMPTY_DAY;
      days = { ...days, [t.date]: { ...prev, [t.field]: op.value } };
    } else {
      trades = trades.map((x) => (x.id === t.tradeId ? { ...x, annotation: { ...x.annotation, notes: String(op.value) } } : x));
    }
  }
  return { ...view, days, trades };
}

export interface Conflict { op: NoteOp; server: NoteValue | null }
export interface SyncPlan { send: NoteOp[]; done: NoteOp[]; conflicts: Conflict[] }

/** Decides, against a fresh server view, what each queued edit needs. */
export function planSync(outbox: NoteOp[], server: JournalView): SyncPlan {
  const out: SyncPlan = { send: [], done: [], conflicts: [] };
  for (const op of outbox) {
    const cur = currentValue(server, op.target);
    if (cur !== null && sameValue(cur, op.value)) out.done.push(op);
    else if (cur !== null && sameValue(cur, op.base)) out.send.push(op);
    else out.conflicts.push({ op, server: cur });
  }
  return out;
}

export type Resolution = 'mine' | 'theirs' | 'both';

const joinText = (server: string, mine: string, at: number) => {
  if (!server.trim()) return mine;
  if (!mine.trim()) return server;
  return `${server}\n\n— Written offline ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC —\n${mine}`;
};

/**
 * The value to send for a resolved conflict, or null when nothing should be sent ('theirs', or the trade no
 * longer exists). 'both' keeps the server text and appends yours; for a day plan the free-text parts are joined
 * and your bias and max loss are used.
 */
export function resolve(c: Conflict, how: Resolution): NoteValue | null {
  if (how === 'theirs' || c.server === null) return null;
  if (how === 'mine') return c.op.value;
  if (typeof c.op.value === 'string') return joinText(String(c.server ?? ''), c.op.value, c.op.at);
  const s = c.server as DayPlan, m = c.op.value as DayPlan;
  return { bias: m.bias || s.bias, maxLoss: m.maxLoss ?? s.maxLoss, levels: joinText(s.levels, m.levels, c.op.at), scenarios: joinText(s.scenarios, m.scenarios, c.op.at) };
}

/** The gateway request that applies a value. */
export function requestFor(t: NoteTarget, value: NoteValue): { path: string; body: unknown } {
  return t.kind === 'day'
    ? { path: '/api/journal/day', body: { date: t.date, patch: { [t.field]: value } } }
    : { path: '/api/journal/annotate', body: { id: t.tradeId, patch: { notes: value } } };
}

/** A one-line description for the conflict list. */
export function describeTarget(t: NoteTarget): string {
  if (t.kind === 'trade') return 'Trade notes';
  return `${t.field === 'plan' ? 'Pre-market plan' : t.field === 'sessionNotes' ? 'Session notes' : 'Review'} · ${t.date}`;
}
