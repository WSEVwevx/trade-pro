/**
 * LETTERS · a weekly and a monthly letter, written by rules from the journal alone. Each line answers one of
 * the three questions and names the trades behind it. An optional model on this computer may only reword a
 * letter; a rewording that adds, drops or changes a number, or gives advice, is thrown away (DECISIONS 180).
 */
import { note, settingsOf, solidR, type Notes, type Trade } from '../journal/doc';
import { addDays } from '../journal/capture';
import { sayVsDo } from '../mirror/mirror';

export type LetterKind = 'week' | 'month';
export interface Line { text: string; ids?: string[] }
export interface Letter {
  kind: LetterKind; key: string; subject: string; title: string; from: string; to: string; complete: boolean;
  did: Line[]; luck: Line[]; next: Line[]; words: Line[];
  /** Every number the letter states, for checking a rewording. */
  facts: string[];
  n: number;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const fmtD = (d: string) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8))}`;
const money = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const rT = (v: number) => `${v < 0 ? '−' : v > 0 ? '+' : ''}${Math.abs(v).toFixed(2)} R`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const dow = (d: string) => new Date(d + 'T12:00:00Z').getUTCDay();

/** ISO week key (2026-W47) for a date. */
export function isoWeek(date: string): string {
  const d = new Date(date + 'T12:00:00Z'), day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const y = d.getUTCFullYear(), first = new Date(Date.UTC(y, 0, 4)), w = 1 + Math.round(((d.getTime() - first.getTime()) / 86_400_000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return `${y}-W${String(w).padStart(2, '0')}`;
}
const monday = (date: string) => addDays(date, -((dow(date) + 6) % 7));

/** The periods that have letters: the last `weeks` weeks and `months` months that hold a trade or end before today. */
export function periods(trades: Trade[], today: string, weeks = 12, months = 6): { kind: LetterKind; from: string; to: string }[] {
  const out: { kind: LetterKind; from: string; to: string }[] = [];
  const first = trades.length ? trades.reduce((a, t) => (t.tradingDate < a ? t.tradingDate : a), today) : today;
  for (let k = 0, m = monday(today); k < weeks && addDays(m, 6) >= first; k++, m = addDays(m, -7)) out.push({ kind: 'week', from: m, to: addDays(m, 6) });
  for (let k = 0; k < months; k++) {
    const d = new Date(today.slice(0, 8) + '01T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - k);
    const from = d.toISOString().slice(0, 10), to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    if (to < first) break;
    out.push({ kind: 'month', from, to });
  }
  return out;
}

export function letterOf(kind: LetterKind, from: string, to: string, trades: Trade[], notes: Notes, today: string, extra: { next?: string | null; lab?: string | null } = {}): Letter {
  const key = kind === 'week' ? isoWeek(from) : from.slice(0, 7), complete = to < today;
  const ts = trades.filter((t) => t.tradingDate >= from && t.tradingDate <= to).sort((a, b) => a.entryTime - b.entryTime);
  const title = kind === 'week' ? `The week of ${fmtD(from)}` : `${MONTH[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`;
  const facts: string[] = [], f = (s: string) => { facts.push(s); return s; };
  const did: Line[] = [], luck: Line[] = [], next: Line[] = [], words: Line[] = [];
  const ids = ts.map((t) => t.id), days = new Set(ts.map((t) => t.tradingDate)).size;
  const so = complete ? '' : ' so far';

  // What did I really do?
  if (!ts.length) did.push({ text: `No trades${so}.` });
  else {
    const net = ts.reduce((s, t) => s + t.net, 0), fees = ts.reduce((s, t) => s + t.costs, 0);
    did.push({ text: `${f(plural(ts.length, 'trade'))} on ${f(plural(days, 'day'))}${so}, ${f(money(net))} net after ${f(money(fees))} in costs.`, ids });
    const rs = ts.map(solidR).filter((x): x is number => x !== null);
    if (rs.length) did.push({ text: `${f(rT(rs.reduce((a, b) => a + b, 0)))} over the ${f(plural(rs.length, 'trade'))} with a known stop${rs.length < ts.length ? `; ${f(String(ts.length - rs.length))} had none` : ''}.`, ids: ts.filter((t) => solidR(t) !== null).map((t) => t.id) });
    const L = settingsOf(notes).limits;
    if (Object.values(L).some((v) => v > 0)) {
      const s = sayVsDo(ts, notes), broke = s.limits.filter((l) => l.broke), bad = [...new Set(broke.flatMap((l) => l.ids))];
      did.push(broke.length ? { text: `${f(plural(bad.length, 'trade'))} broke a limit I set: ${broke.map((l) => l.said.toLowerCase()).join('; ')}.`, ids: bad } : { text: 'No limit I set was broken.' });
    }
    const allDays: string[] = []; for (let d = from; d <= (complete ? to : today); d = addDays(d, 1)) if (dow(d) > 0 && dow(d) < 6) allDays.push(d);
    const planned = allDays.filter((d) => notes[`day:${d}`]?.plan).length, reviewed = ts.filter((t) => note(notes, t.id, 'reviewed', false)).length;
    did.push({ text: `A plan before the open on ${f(String(planned))} of ${f(String(allDays.length))} weekdays; ${f(String(reviewed))} of ${f(String(ts.length))} trades reviewed.` });
    // Against my own usual: trades a trading day, this period vs the eight weeks before it.
    const before = trades.filter((t) => t.tradingDate < from && t.tradingDate >= addDays(from, -56)), bDays = new Set(before.map((t) => t.tradingDate)).size;
    if (bDays >= 5 && days) { const a = ts.length / days, b = before.length / bDays; did.push({ text: `${f(a.toFixed(1))} trades a trading day, against ${f(b.toFixed(1))} in the eight weeks before.` }); }
  }

  // Skill, luck, or too early to tell? This period's R against what luck alone gives at this many trades.
  const allR = trades.filter((t) => t.tradingDate <= to).map(solidR).filter((x): x is number => x !== null);
  const pr = ts.map(solidR).filter((x): x is number => x !== null);
  if (pr.length && allR.length >= 20) {
    const m = allR.reduce((a, b) => a + b, 0) / allR.length, sd = Math.sqrt(allR.reduce((s, x) => s + (x - m) ** 2, 0) / (allR.length - 1)), band = 1.96 * sd * Math.sqrt(pr.length), tot = pr.reduce((a, b) => a + b, 0);
    luck.push({ text: `${f(rT(tot))} is ${Math.abs(tot) <= band ? 'inside' : 'outside'} the ±${f(band.toFixed(2))} R that luck alone gives over ${f(plural(pr.length, 'trade'))} at my usual spread. ${Math.abs(tot) <= band ? `One ${kind} says nothing about skill either way.` : `Even so, one ${kind} is one ${kind}; Review weighs the whole record.`}` });
  } else luck.push({ text: `Too few trades with a known stop to say anything${so}.` });

  // What one thing do I try next?
  if (extra.lab) next.push({ text: extra.lab });
  else if (extra.next) next.push({ text: extra.next });
  else next.push({ text: 'Nothing stands out strongly enough to test. Keep the record complete.' });

  // In my own words: what I wrote in this period's debriefs and lessons, quoted, never judged.
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const db = note<{ change?: string } | null>(notes, `day:${d}`, 'debrief', null);
    if (db?.change) words.push({ text: `${fmtD(d)}: “${db.change}”` });
  }
  for (const t of ts) { const l = note(notes, t.id, 'lesson', ''); if (l) words.push({ text: `${fmtD(t.tradingDate)}, a lesson: “${l}”`, ids: [t.id] }); }
  return { kind, key, subject: `letter:${kind}:${key}`, title, from, to, complete, did, luck, next, words: words.slice(-8), facts, n: ts.length };
}

/** The letter as plain text, for reading aloud, copying, or a local model to reword. */
export const letterText = (l: Letter) => [l.title, '', 'What I did', ...l.did.map((x) => x.text), '', 'Skill, luck, or too early', ...l.luck.map((x) => x.text), '', 'One thing next', ...l.next.map((x) => x.text)].join('\n');

// ── Checking a local model's rewording ─────────────────────────────────────────────────────────────────────────
const NUM = /[−-]?\$?\d[\d,]*(?:\.\d+)?%?/g;
const norm = (s: string) => s.replace(/−/g, '-').replace(/[$,%]/g, '').replace(/^-?0+(?=\d)/, '').replace(/\.0+$/, '').replace(/^\+/, '');
const BANNED = /\b(you should|i should|buy|sell|go long|go short|guarantee|proven|proves|caused|because of|will (rise|fall|go)|next week the market|streak|badge|congratulations|amazing|great job)\b/i;
/** Null when the rewording keeps exactly the letter's numbers and adds no advice or praise; otherwise why not. */
export function unfaithful(rewrite: string, original: string): string | null {
  if (!rewrite.trim()) return 'empty';
  if (BANNED.test(rewrite) && !BANNED.test(original)) return 'adds advice, cause or praise';
  const want = new Set((original.match(NUM) ?? []).map(norm)), got = (rewrite.match(NUM) ?? []).map(norm);
  const extra = got.filter((x) => !want.has(x));
  if (extra.length) return `adds numbers: ${extra.slice(0, 3).join(', ')}`;
  const missing = [...want].filter((x) => !got.includes(x));
  if (missing.length) return `drops numbers: ${missing.slice(0, 3).join(', ')}`;
  return null;
}
