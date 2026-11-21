/**
 * AI coach contract.
 *
 * INPUT: a JSON summary built by the gateway from your journal. Every citable thing has an `id`:
 *   T:<trade id>  a trade          I:<facet=value>  an insight       M:<scope>  a metrics block
 *   D:<date>      a trading day    W:<from>         a week            E:<n>      a calendar event
 *   P:<date>      your own plan text (your words, quoted as such)      L:limits   your risk limits
 *   C:now         current market conditions
 * Free text you wrote (notes, plan) is passed as text, never as facts — except numbers in your plan,
 * which are listed explicitly under P:<date> so the coach may quote your own plan back to you.
 *
 * OUTPUT: sections of short items, each item citing the ids its numbers come from. The validator
 * rejects any number that isn't a value of one of the cited objects.
 */
export type CoachKind = 'review' | 'weekly' | 'premarket' | 'trade' | 'chat';

export interface CoachItem { text: string; cite: string[] }
export interface CoachSection { title: string; items: CoachItem[] }
export interface CoachOutput { sections: CoachSection[]; insufficientData?: boolean }

export interface CoachInput {
  kind: CoachKind;
  /** ISO time the summary was built. */
  asOf: string;
  scope: { date?: string; from?: string; to?: string; tradeId?: string; question?: string };
  unit: 'R' | '$';
  sample: { trades: number; days: number; enough: boolean; note: string };
  metrics: Record<string, unknown>[];
  insights: Record<string, unknown>[];
  trades: Record<string, unknown>[];
  days: Record<string, unknown>[];
  events: Record<string, unknown>[];
  plan: Record<string, unknown> | null;
  limits: Record<string, unknown> | null;
  conditions: Record<string, unknown> | null;
}

/** Sections each kind must produce (titles are fixed so the UI can lay them out). */
export const SECTIONS: Record<CoachKind, { title: string; max: number }[]> = {
  review: [{ title: 'Strengths', max: 3 }, { title: 'Fixes', max: 3 }, { title: 'Rule for tomorrow', max: 1 }],
  weekly: [{ title: 'The week in numbers', max: 4 }, { title: 'What worked', max: 3 }, { title: 'What cost you', max: 3 }, { title: 'Focus next week', max: 1 }],
  premarket: [{ title: 'Your plan', max: 3 }, { title: 'Today’s calendar', max: 3 }, { title: 'Your history in conditions like now', max: 4 }, { title: 'Watch-outs', max: 2 }],
  trade: [{ title: 'What went well', max: 3 }, { title: 'What to improve', max: 3 }],
  chat: [{ title: 'Answer', max: 6 }],
};

export const DISCLAIMER = 'Performance coaching from your own journal — not financial advice, and never a call to buy or sell.';

/** Lenient parse of a model reply: the first JSON object in the text, coerced to CoachOutput. */
export function parseOutput(raw: string): CoachOutput | null {
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let j: unknown;
  try { j = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  const o = j as { sections?: unknown; insufficientData?: unknown };
  if (!Array.isArray(o.sections)) return null;
  const sections: CoachSection[] = [];
  for (const s of o.sections as Record<string, unknown>[]) {
    if (!s || typeof s.title !== 'string' || !Array.isArray(s.items)) return null;
    const items: CoachItem[] = [];
    for (const it of s.items as Record<string, unknown>[]) {
      if (typeof it === 'string') { items.push({ text: it, cite: [] }); continue; }
      if (!it || typeof it.text !== 'string') return null;
      items.push({ text: it.text, cite: Array.isArray(it.cite) ? it.cite.filter((c): c is string => typeof c === 'string') : [] });
    }
    sections.push({ title: s.title, items });
  }
  return { sections, insufficientData: o.insufficientData === true };
}
