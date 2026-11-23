/**
 * What may be written as testimony. Every subject and field is listed; anything else is refused. Text is stored as
 * data and never interpreted. Pure.
 */
import { isSym, onGrid } from '../types';
import type { NewEntry } from './doc';

type Check = (v: unknown) => unknown; // returns the cleaned value, or throws
const bad = (why: string): never => { throw new Error(why); };
const text = (max: number): Check => (v) => (typeof v === 'string' ? v.slice(0, max) : bad('expected text'));
const num = (lo: number, hi: number): Check => (v) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`expected a number from ${lo} to ${hi}`));
const int = (lo: number, hi: number): Check => (v) => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? v : bad(`expected a whole number from ${lo} to ${hi}`));
const opt = (c: Check): Check => (v) => (v === null ? null : c(v));
const bool: Check = (v) => (typeof v === 'boolean' ? v : bad('expected yes or no'));
const one = (...xs: string[]): Check => (v) => (xs.includes(v as string) ? v : bad(`expected one of ${xs.join(', ')}`));
const list = (c: Check, max: number): Check => (v) => (Array.isArray(v) ? v.slice(0, max).map(c) : bad('expected a list'));
const words = (max = 20, len = 60): Check => (v) => [...new Set((list(text(len), max)(v) as string[]).map((x) => x.trim()).filter(Boolean))];
const map = (c: Check, max: number): Check => (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as object).filter(([k]) => k.length <= 140 && k !== '__proto__').slice(0, max).map(([k, x]) => [k, c(x)])) : bad('expected a map'));
const shape = (s: Record<string, Check>): Check => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('expected an object');
  const o = v as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const [k, c] of Object.entries(s)) if (o[k] !== undefined) { try { out[k] = c(o[k]); } catch (e) { bad(`${k}: ${(e as Error).message}`); } }
  return out;
};
const price: Check = (v) => (typeof v === 'number' && onGrid(v) ? v : bad('expected a price on the 0.25 grid'));
const sha = (v: unknown) => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : bad('expected a media id'));
const date: Check = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : bad('expected a date'));
const time: Check = num(946684800000, 4102444800000);

const clock: Check = (v) => (typeof v === 'string' && /^(([01]\d|2[0-3]):[0-5]\d)?$/.test(v) ? v : bad('expected a time as HH:MM'));

const TRADE: Record<string, Check> = {
  setup: text(60), reason: text(2000), mistake: words(), emotion: text(40), notes: text(8000), next: text(2000), tags: words(20, 30), lesson: text(1000),
  stop: opt(price), target: opt(price), plannedR: opt(num(0, 50)), confidence: opt(int(0, 100)),
  images: list(shape({ id: sha, marks: list(shape({ x: num(0, 1), y: num(0, 1), x2: num(0, 1), y2: num(0, 1), text: text(200), kind: one('note', 'arrow', 'box') }), 50) }), 12),
  audio: list(sha, 8), transcript: text(8000), reviewed: bool, grade: opt(int(1, 5)), strategy: text(60), screenshots: list(text(1_500_000), 4),
};
const PLAN = shape({ bias: one('long', 'short', 'neutral', ''), levels: list(shape({ name: text(60), price: opt(price) }), 30), scenarios: list(shape({ if: text(300), then: text(300), setup: text(60) }), 20), maxRisk: opt(num(0, 1e7)), experiment: text(300), notes: text(4000) });
/** A broker's daily statement for one account. Subject stmt:DATE:ACCOUNT (older journals kept one per day: day:DATE). */
const STATEMENT = shape({ account: text(60), net: num(-1e7, 1e7), fees: opt(num(0, 1e6)), contracts: opt(int(0, 1e6)), file: text(120) });
const DAYF: Record<string, Check> = {
  plan: PLAN, sessionNotes: text(8000), review: text(8000), rules: map(bool, 30), sleep: opt(int(1, 5)), stress: opt(int(1, 5)), focus: opt(int(1, 5)),
  noTrade: text(300), debrief: shape({ well: text(1000), change: text(1000), score: opt(int(1, 5)) }),
  statement: STATEMENT,
  checkin: shape({ mood: int(1, 5), energy: int(1, 5), note: text(300) }),
};
const SETTINGS: Record<string, Check> = {
  fees: shape({ default: map(num(0, 200), 4), byAccount: map(map(num(0, 200), 4), 50) }), beTicks: num(0, 20), assumedRiskPoints: map(num(0, 10000), 100), startBalance: map(num(0, 1e9), 50),
  rules: words(20, 140), limits: shape({ maxTrades: int(0, 500), maxLossDay: num(0, 1e7), maxContracts: int(0, 500), maxRisk: num(0, 1e7), cooldownMin: int(0, 600), lossesInRow: int(0, 50) }),
  setupsOrder: words(60), mistakes: words(40), emotions: words(30),
  mappings: map(shape({ name: text(60), preset: text(40), mapping: map(text(120), 30), tz: text(60), dateOrder: one('auto', 'mdy', 'dmy') }), 40),
  reminders: shape({ plan: clock, review: clock, week: clock }),
  prop: opt(shape({ name: text(60), drawdown: num(0, 1e7), trailing: bool, dailyLoss: num(0, 1e7), target: num(0, 1e7) })),
};
const GRADE = shape({ grade: int(1, 5), stage: one('entry', 'regrade'), ms: num(0, 1e9), why: text(500), seen: text(40) });
const MISSED = shape({ date, symbol: (v) => (isSym(v) ? v : bad('unknown instrument')), t: time, side: (v) => (v === 1 || v === -1 ? v : bad('expected 1 or -1')), setup: text(60), entry: opt(price), stop: opt(price), target: opt(price), why: text(1000) });
const SETUP: Record<string, Check> = { def: opt(shape({ name: text(60), definition: text(4000), criteria: list(text(200), 20), createdAt: time })), status: one('active', 'retired'), statusWhy: text(500) };
const HYP = shape({ claim: text(300), metric: one('R', 'win', 'net'), facet: text(40), value: text(120), dir: (v) => (v === 1 || v === -1 ? v : bad('expected 1 or -1')), n: int(20, 5000), why: text(1000) });
const INTENT = shape({ symbol: (v) => (isSym(v) ? v : bad('unknown instrument')), side: (v) => (v === 1 || v === -1 ? v : bad('expected 1 or -1')), setup: text(60), reason: text(2000), stop: opt(price), target: opt(price), confidence: opt(int(0, 100)) });
const EXPERIMENT = shape({ title: text(120), behaviour: text(400), control: text(400), outcome: one('R', 'quick', 'late', 'rule'), rule: text(140), unit: one('day', 'trade'), days: int(5, 250), power: num(0, 1), effect: num(0, 100), seed: text(64) });

const SUBJECTS: { re: RegExp; fields: Record<string, Check> }[] = [
  { re: /^T:[^\0]{1,160}$/, fields: TRADE },
  { re: /^day:\d{4}-\d{2}-\d{2}$/, fields: DAYF },
  { re: /^settings$/, fields: SETTINGS },
  { re: /^setup:.{1,60}$/, fields: SETUP },
  { re: /^grade:T:.{1,160}$/, fields: { blind: GRADE, again: GRADE } },
  { re: /^intent:[a-z0-9]{4,30}$/, fields: { ticket: INTENT, withdrawn: text(300) } },
  { re: /^missed:[a-z0-9]{4,30}$/, fields: { record: MISSED, withdrawn: text(300) } },
  { re: /^hyp:[a-z0-9]{4,30}$/, fields: { sealed: HYP, verdict: text(300), withdrawn: text(300) } },
  { re: /^exp:[a-z0-9]{4,30}$/, fields: { protocol: EXPERIMENT, assign: shape({ key: text(80), arm: one('do', 'control'), draw: text(64) }), comply: shape({ key: text(80), followed: bool, note: text(300) }), stop: text(300) } },
  { re: /^exp:[a-z0-9]{4,30}:\d{4}-\d{2}-\d{2}$/, fields: { assign: shape({ key: text(80), arm: one('do', 'control'), draw: text(64) }), comply: shape({ key: text(80), followed: bool, note: text(300) }) } },
  { re: /^insight:[a-z0-9]{4,60}$/, fields: { made: map((v) => v, 40), checked: map((v) => v, 20), retracted: text(600), seen: bool } },
  { re: /^ledger$/, fields: { compared: list(text(200), 2000) } },
  { re: /^letter:[a-z]+:[0-9W-]{4,12}$/, fields: { read: bool, reply: text(4000) } },
  { re: /^recon:\d{4}-\d{2}-\d{2}:[^\0]{1,60}$/, fields: { note: text(500), accepted: bool } },
  { re: /^stmt:\d{4}-\d{2}-\d{2}:[^\0]{1,60}$/, fields: { statement: STATEMENT } },
  { re: /^card:[a-z0-9]{4,40}$/, fields: { answer: one('again', 'good') } },
  { re: /^position:.{1,120}$/, fields: { abandoned: shape({ reason: text(300), qty: num(-1e6, 1e6), avg: num(0, 1e6) }) } },
];
/** Subjects only the server itself writes. */
const SERVER_ONLY = /^(insight|position|ledger)/;

/** Clean one entry, or say why it is refused. */
export function checkEntry(x: unknown, opts: { server?: boolean } = {}): NewEntry | string {
  if (!x || typeof x !== 'object') return 'Not an entry.';
  const e = x as Record<string, unknown>, subject = typeof e.subject === 'string' ? e.subject : '', field = typeof e.field === 'string' ? e.field : '';
  const s = SUBJECTS.find((k) => k.re.test(subject));
  if (!s) return 'Unknown subject.';
  if (SERVER_ONLY.test(subject) && !opts.server && !(subject.startsWith('insight:') && field === 'seen')) return 'Only the server writes this.';
  const c = Object.hasOwn(s.fields, field) ? s.fields[field] : null;
  if (!c) return `Unknown field "${field.slice(0, 40)}".`;
  try {
    const value = e.value === null && subject.startsWith('settings') === false && field !== 'protocol' ? null : c(e.value);
    if (JSON.stringify(value).length > 6_500_000) return 'Too large.';
    const wrote = typeof e.wrote === 'number' && Number.isFinite(e.wrote) && e.wrote > 946684800000 ? e.wrote : undefined;
    return { subject, field, value, ...(wrote !== undefined ? { wrote, basis: 'offline' as const } : {}) };
  } catch (err) { return `${field}: ${(err as Error).message}`; }
}
