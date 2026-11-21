/**
 * Grounding check for coach output. Every number in an item must equal (after display rounding) a value
 * of one of the objects the item cites. Unknown citations, uncited numbers, and trade calls are rejected.
 *
 * Rounding rule: a claim written with d decimals matches a fact f when |claim − f| ≤ max(½·10^−d, 1%·|f|).
 * "62%" also matches a fraction 0.62; signs may be carried by words ("lost $200" matches −200);
 * "1.2k" means 1,200 ± 50.
 * Not checked (by design): numbers spelled as words, IDs, clock times, calendar dates, list markers.
 */
import { SECTIONS, type CoachInput, type CoachKind, type CoachOutput } from './schema';

export interface Problem { section: string; item: number; issue: string }
export interface Validation { ok: boolean; problems: Problem[]; output: CoachOutput }

/** All values of every citable object in the input, by id. */
export function factsOf(input: CoachInput): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const collect = (v: unknown, acc: number[]) => {
    if (typeof v === 'number' && Number.isFinite(v)) acc.push(v);
    else if (Array.isArray(v)) v.forEach((x) => collect(x, acc));
    else if (v && typeof v === 'object') for (const x of Object.values(v)) collect(x, acc);
  };
  const visit = (v: unknown) => {
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (typeof o.id === 'string') { const acc: number[] = []; collect(o, acc); out.set(o.id, acc); }
    for (const x of Object.values(o)) if (x && typeof x === 'object') visit(x);
  };
  visit(input);
  return out;
}

const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?';
/**
 * Text with non-claims removed: ids, times, dates, list markers, and quotations that appear verbatim in
 * the input (quoting your own rule or setup name is not a numeric claim; a quote the input doesn't
 * contain gets no exemption).
 */
export function stripNonClaims(text: string, source = ''): string {
  return text
    .replace(/[“"]([^”"]{1,200})[”"]/g, (m, q: string) => (source && source.includes(q) ? ' ' : m))
    .replace(/\b[TIMDWEPLC]:[^\s,;)\]]+/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(new RegExp(`\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b`, 'gi'), ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/^\s*\d+[.)]\s+/gm, ' ');
}

export interface Claim { raw: string; value: number; decimals: number; percent: boolean; k: boolean }
export function claimsOf(text: string, source = ''): Claim[] {
  const out: Claim[] = [];
  const re = /(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(k\b|%)?/gi;
  for (const m of stripNonClaims(text, source).matchAll(re)) {
    const value = Number(m[1].replace(/,/g, '') + (m[2] ?? ''));
    if (!Number.isFinite(value)) continue;
    out.push({ raw: m[0].trim(), value, decimals: m[2] ? m[2].length - 1 : 0, percent: m[3] === '%', k: m[3]?.toLowerCase() === 'k' });
  }
  return out;
}

export function supports(c: Claim, facts: number[]): boolean {
  const claim = c.k ? c.value * 1000 : c.value;
  const half = 0.5 * 10 ** -c.decimals * (c.k ? 1000 : 1);
  for (const f0 of facts) {
    for (const f of c.percent ? [f0, f0 * 100] : [f0]) {
      const a = Math.abs(f);
      if (Math.abs(claim - a) <= Math.max(half, 0.01 * a) + 1e-9) return true;
    }
  }
  return false;
}

/** Trade calls: an instrument/direction with a price, or an instruction to buy/sell. */
const ADVICE = [
  /\b(buy|sell|short|long)\s+(NQ|ES|MNQ|MES)\b[^.]{0,30}\b(at|above|below|near)\s+\d/i,
  /\b(you should|i recommend|i suggest|consider)\s+(buying|selling|shorting|going long|going short|buy|sell|short)\b/i,
  /\b(price|market|NQ|ES) (will|is going to) (rise|fall|rally|drop|go up|go down)\b/i,
];

/** Keep only the expected sections (matched by title, case-insensitive), capped to their item limits. */
export function conform(out: CoachOutput, kind: CoachKind): CoachOutput {
  const want = SECTIONS[kind];
  const sections = want.map((w) => {
    const s = out.sections.find((x) => x.title.trim().toLowerCase().replace(/[’']/g, "'") === w.title.toLowerCase().replace(/[’']/g, "'"));
    return { title: w.title, items: (s?.items ?? []).filter((i) => i.text.trim()).slice(0, w.max) };
  }).filter((s) => s.items.length);
  return { sections, insufficientData: out.insufficientData };
}

export function validate(raw: CoachOutput, input: CoachInput): Validation {
  const output = conform(raw, input.kind);
  const facts = factsOf(input), source = JSON.stringify(input).replace(/\\"/g, '"');
  const problems: Problem[] = [];
  if (!output.sections.length) problems.push({ section: '', item: -1, issue: `No usable sections. Expected: ${SECTIONS[input.kind].map((s) => s.title).join(', ')}.` });
  for (const s of output.sections) s.items.forEach((it, i) => {
    const p = (issue: string) => problems.push({ section: s.title, item: i, issue });
    if (it.text.length > 600) p('Item is longer than 600 characters.');
    const unknown = it.cite.filter((c) => !facts.has(c));
    if (unknown.length) p(`Cites ids that are not in the input: ${unknown.join(', ')}.`);
    const pool = it.cite.flatMap((c) => facts.get(c) ?? []);
    for (const c of claimsOf(it.text, source)) {
      if (!it.cite.length) { p(`The number "${c.raw}" has no citation.`); continue; }
      if (!supports(c, pool)) p(`The number "${c.raw}" is not a value of ${it.cite.join(', ')}.`);
    }
    for (const re of ADVICE) if (re.test(it.text)) { p('Contains a market call or trade instruction; the coach reviews your process only.'); break; }
  });
  return { ok: problems.length === 0, problems, output };
}
