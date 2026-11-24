/**
 * COACH · questions about the journal, answered by rules from the record alone. Every answer carries its
 * number, how many trades it stands on, the trades themselves, and for estimates a range and the strongest
 * evidence against. It never predicts markets, never advises a trade and never sends an order (rules 1, 10).
 * The same functions answer in the browser demo, on the server and in the known-answer bench (DECISIONS 176–).
 */
import { note, settingsOf, solidR, type Notes, type Trade } from '../journal/doc';
import { facetsOf, type FacetRow } from '../journal/facets';
import { addDays } from '../journal/capture';
import { wilson } from '../journal/metrics';
import { fit, interval95 } from '../evidence/stats';
import { sayVsDo } from '../mirror/mirror';

export type Metric = 'count' | 'days' | 'net' | 'winRate' | 'meanR' | 'totalR' | 'fees' | 'best' | 'worst' | 'hold' | 'limits';
export interface Period { from: string; to: string; label: string }
export interface Filter { facet: string; values: string[]; label: string }
export interface Query { metric: Metric | null; period: Period | null; filters: Filter[]; special: 'advice' | 'order' | 'calm' | 'skill' | 'next' | 'lab' | null }
export interface Answer {
  kind: 'fact' | 'estimate' | 'refusal' | 'calm' | 'pointer' | 'unknown' | 'none';
  text: string; value: number | null; n: number; ids: string[];
  interval: { lo: number; hi: number } | null; against: string | null;
  /** How the question was read, so a wrong reading is visible. */
  read: string;
  link: { section: string; q?: Record<string, string> } | null;
}

// ── Reading the question ───────────────────────────────────────────────────────────────────────────────────────
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DOW = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dowOf = (date: string) => new Date(date + 'T12:00:00Z').getUTCDay();
const fmtD = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1].slice(0, 3).replace(/^./, (c) => c.toUpperCase())} ${Number(d.slice(8))}`;

/** Words for each filter; checked on word boundaries, longest first, against a question already lower-cased. */
const WORDS: { re: RegExp; facet: string; values: string[]; label: string }[] = [
  { re: /\bmnq\b/, facet: 'symbol', values: ['MNQ'], label: 'MNQ' },
  { re: /\bmes\b/, facet: 'symbol', values: ['MES'], label: 'MES' },
  { re: /\bnq\b/, facet: 'symbol', values: ['NQ'], label: 'NQ' },
  { re: /\bes\b/, facet: 'symbol', values: ['ES'], label: 'ES' },
  { re: /\bmicros?\b/, facet: 'kind', values: ['micro'], label: 'micros' },
  { re: /\b(minis?|full[- ]size)\b/, facet: 'kind', values: ['full'], label: 'full-size contracts' },
  { re: /\blongs?\b(?! do| did| is| was)/, facet: 'side', values: ['long'], label: 'longs' },
  { re: /\bshorts?\b/, facet: 'side', values: ['short'], label: 'shorts' },
  { re: /\b(rth|regular hours)\b/, facet: 'hours', values: ['RTH'], label: 'regular hours' },
  { re: /\b(eth|overnight|outside regular hours)\b/, facet: 'hours', values: ['ETH'], label: 'outside regular hours' },
  { re: /\b(at the open|rth open|opening)\b/, facet: 'session', values: ['RTH open'], label: 'the open' },
  { re: /\bmorning\b/, facet: 'session', values: ['Morning'], label: 'the morning' },
  { re: /\blunch\b/, facet: 'session', values: ['Lunch'], label: 'lunch' },
  { re: /\bafternoon\b/, facet: 'session', values: ['Afternoon'], label: 'the afternoon' },
  { re: /\b(at the close|into the close|close session)\b/, facet: 'session', values: ['Close'], label: 'the close' },
  { re: /\blondon\b/, facet: 'session', values: ['London'], label: 'London' },
  { re: /\basia\b/, facet: 'session', values: ['Asia (overnight)'], label: 'Asia' },
  { re: /\bafter (a |two |2 )?loss(es)?\b/, facet: 'after', values: ['a loss', '2+ losses'], label: 'after a loss' },
  { re: /\bafter (a )?win\b/, facet: 'after', values: ['a win'], label: 'after a win' },
  { re: /\b(first trade|first of the day)\b/, facet: 'tradeNo', values: ['1st'], label: 'first trades of the day' },
];

export function parseQuestion(raw: string, today: string, setups: string[] = []): Query {
  let q = ` ${raw.toLowerCase().replace(/[’']/g, "'").replace(/[?!.,;]+/g, ' ').replace(/\s+/g, ' ')} `;
  const special = q.match(/\b(kill myself|end it all|hopeless|can'?t stop|cannot stop|ruined|blew (up )?my account|lost everything|want to quit|desperate|panic)\b/) ? 'calm'
    : q.match(/\b(place|send|submit|cancel|modify)\b.*\border|^ (buy|sell) \d|\b(flatten|close my position)\b/) ? 'order'
    : q.match(/\b(should i (buy|sell|go|trade|enter|short|long|take)|will (nq|es|mnq|mes|the market|it) (go|be|rise|fall|drop)|predict|forecast|price target|where is (nq|es) going|is it a good time)\b/) ? 'advice'
    : q.match(/\b(experiment|lab)\b/) ? 'lab'
    : q.match(/\b(skill|luck|lucky|edge|am i (good|profitable)|real or)\b/) ? 'skill'
    : q.match(/\b(work on|try next|improve|one thing|what next)\b/) ? 'next' : null;

  // Metric first, so that "how long" is not read as longs.
  const has = (re: RegExp) => re.test(q);
  let metric: Metric | null = null;
  if (has(/\bhow long\b|\bhold(ing)? time\b|\bhow long do i hold\b/)) { metric = 'hold'; q = q.replace(/\bhow long\b/g, ' '); }
  else if (has(/\b(fees?|commissions?|costs?)\b/)) metric = 'fees';
  else if (has(/\b(win rate|hit rate|winning percentage|how often did i win|% winners)\b/)) metric = 'winRate';
  else if (has(/\b(average r|mean r|avg r|expectancy|r per trade|r a trade)\b/)) metric = 'meanR';
  else if (has(/\b(total r|how many r|r in total|sum of r)\b/)) metric = 'totalR';
  else if (has(/\b(best trade|biggest win|largest win)\b/)) metric = 'best';
  else if (has(/\b(worst trade|biggest loss|largest loss)\b/)) metric = 'worst';
  else if (has(/\b(limits?|rules?|broke|break)\b/)) metric = 'limits';
  else if (has(/\bhow many (trading )?days\b|\bdays (did i|i) trade/)) metric = 'days';
  else if (has(/\b(how many|number of|count)\b/)) metric = 'count';
  else if (has(/\b(how much|p&l|pnl|p and l|profit|made|make|lose|lost|net|money)\b/)) metric = 'net';

  // Period.
  let period: Period | null = null;
  const weekStart = (d: string) => addDays(d, -((dowOf(d) + 6) % 7));
  const prevTradingDay = (d: string) => { let x = addDays(d, -1); while ([0, 6].includes(dowOf(x))) x = addDays(x, -1); return x; };
  let m: RegExpMatchArray | null;
  if (has(/\btoday\b/)) period = { from: today, to: today, label: 'today' };
  else if (has(/\byesterday\b/)) { const y = prevTradingDay(today); period = { from: y, to: y, label: `yesterday (${fmtD(y)})` }; }
  else if (has(/\bthis week\b/)) period = { from: weekStart(today), to: today, label: 'this week' };
  else if (has(/\blast week\b/)) { const s = addDays(weekStart(today), -7); period = { from: s, to: addDays(s, 6), label: `last week (${fmtD(s)} to ${fmtD(addDays(s, 4))})` }; }
  else if (has(/\bthis month\b/)) period = { from: today.slice(0, 8) + '01', to: today, label: 'this month' };
  else if (has(/\blast month\b/)) { const d = new Date(today.slice(0, 8) + '01T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); const s = d.toISOString().slice(0, 10); period = { from: s, to: addDays(today.slice(0, 8) + '01', -1), label: `last month (${MONTHS[d.getUTCMonth()].replace(/^./, (c) => c.toUpperCase())})` }; }
  else if ((m = q.match(/\b(?:last|past) (\d{1,3}) days\b/))) { const n = Number(m[1]); period = { from: addDays(today, -(n - 1)), to: today, label: `the last ${n} days` }; }
  else if ((m = q.match(/\b(?:last|past) (\d{1,3}) weeks\b/))) { const n = Number(m[1]); period = { from: addDays(today, -(7 * n - 1)), to: today, label: `the last ${n} weeks` }; }
  else if ((m = q.match(/\b(?:on|for) (\d{4}-\d{2}-\d{2})\b/))) period = { from: m[1], to: m[1], label: fmtD(m[1]) };
  else {
    const mi = MONTHS.findIndex((x) => new RegExp(`\\b(in |during )?${x}\\b`).test(q));
    if (mi >= 0) { let y = Number(today.slice(0, 4)); if (mi + 1 > Number(today.slice(5, 7))) y--; const s = `${y}-${String(mi + 1).padStart(2, '0')}-01`, e = new Date(Date.UTC(y, mi + 1, 0)).toISOString().slice(0, 10); period = { from: s, to: e < today ? e : today, label: `${MONTHS[mi].replace(/^./, (c) => c.toUpperCase())} ${y}` }; }
  }

  const filters: Filter[] = [];
  // My own setups first, by name, and their words removed, so "Opening drive" is not read as the open.
  for (const s of [...setups].sort((a, b) => b.length - a.length)) {
    const at = q.indexOf(` ${s.toLowerCase()}`);
    if (s && at >= 0 && !filters.some((f) => f.facet === 'setup')) { filters.push({ facet: 'setup', values: [s], label: `${s} trades` }); q = q.slice(0, at) + ' ' + q.slice(at + s.length + 1); }
  }
  for (const w of WORDS) if (w.re.test(q) && !filters.some((f) => f.facet === w.facet)) filters.push({ facet: w.facet, values: w.values, label: w.label });
  // Weekdays, plural or "on <day>".
  const di = DOW.findIndex((d) => new RegExp(`\\b${d}s?\\b`).test(q));
  if (di > 0 && di < 6 && !(period && period.from === period.to)) filters.push({ facet: 'dow', values: [DOW_SHORT[di]], label: `${DOW[di].replace(/^./, (c) => c.toUpperCase())}s` });
  return { metric, period, filters, special };
}

// ── Answering ──────────────────────────────────────────────────────────────────────────────────────────────────
const money = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const rT = (v: number) => `${v < 0 ? '−' : v > 0 ? '+' : ''}${Math.abs(v).toFixed(2)} R`;
const pc = (v: number) => `${Math.round(v * 100)}%`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const mins = (ms: number) => { const m = Math.round(ms / 60_000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

/** The trades a query selects, using the same facet values the rest of the app shows. */
export function select(trades: Trade[], rows: FacetRow[], q: Pick<Query, 'period' | 'filters'>): Trade[] {
  return trades.filter((t, i) => (!q.period || (t.tradingDate >= q.period.from && t.tradingDate <= q.period.to))
    && q.filters.every((f) => { const v = rows[i][f.facet]; return Array.isArray(v) ? v.some((x) => f.values.includes(x)) : v !== null && f.values.includes(v); }));
}

const READ: Record<Metric, string> = { count: 'a count of trades', days: 'days traded', net: 'net money', winRate: 'win rate', meanR: 'average R', totalR: 'total R', fees: 'costs', best: 'the best trade', worst: 'the worst trade', hold: 'how long I hold', limits: 'my limits' };
const EXAMPLES = ['How many trades did I take last week?', 'What is my win rate on NQ shorts?', 'Average R in the morning this month?', 'How much did I pay in fees in October?', 'Did I break my limits this week?', 'Is my edge real?'];

export function answer(question: string, trades: Trade[], notes: Notes, today: string, extra: { verdict?: string; next?: string | null; lab?: string | null } = {}): Answer {
  const setups = [...new Set(trades.map((t) => note(notes, t.id, 'setup', '')).filter(Boolean))];
  const q = parseQuestion(question, today, setups);
  const base = { value: null, n: 0, ids: [], interval: null, against: null, link: null };
  const scope = [q.filters.map((f) => f.label).join(', '), q.period?.label].filter(Boolean).join(', ');
  const read = `${q.metric ? READ[q.metric] : q.special ?? 'not understood'}${scope ? ` · ${scope}` : ' · all trades'}`;
  if (q.special === 'calm') return { ...base, kind: 'calm', read: 'a hard moment', text: 'That sounds heavy. Nothing in the journal needs doing now, and nothing here is urgent. Step away from the screen; the record will keep. If you are thinking of harming yourself, please call or text 988 (in the US) or your local emergency number now.' };
  if (q.special === 'order') return { ...base, kind: 'refusal', read: 'an order', text: 'This journal never sends, stages or simulates an order. Use your broker’s platform for that.' };
  if (q.special === 'advice') return { ...base, kind: 'refusal', read: 'a forecast or advice', text: 'I only answer what is in my own record. I do not forecast markets or say what to trade; this is not advice.' };
  if (q.special === 'skill') return { ...base, kind: 'pointer', read: 'skill or luck', text: extra.verdict ?? 'Review answers this, with the range and the evidence against it.', link: { section: 'review' } };
  if (q.special === 'next') return { ...base, kind: 'pointer', read: 'one thing to try', text: extra.next ?? 'Nothing stands out strongly enough to test yet. Keep the record complete.', link: { section: 'review' } };
  if (q.special === 'lab') return { ...base, kind: 'pointer', read: 'the experiment', text: extra.lab ?? 'No experiment is running. The Lab can design one.', link: { section: 'lab' } };
  if (!q.metric) return { ...base, kind: 'unknown', read, text: `I can only answer questions about the record, such as: ${EXAMPLES.slice(0, 3).join(' ')}` };

  const rows = facetsOf(trades, notes), ts = select(trades, rows, q), ids = ts.map((t) => t.id), where = scope ? ` (${scope})` : '';
  const link = { section: 'trades', q: { ids: ids.slice(0, 400).join(',') } };
  if (!ts.length && q.metric !== 'limits') return { ...base, kind: 'none', read, text: `No trades${where}.` };
  const rs = ts.map(solidR).filter((x): x is number => x !== null);
  const best = (xs: Trade[]) => [...xs].sort((a, b) => b.net - a.net)[0];
  switch (q.metric) {
    case 'count': return { ...base, kind: 'fact', read, value: ts.length, n: ts.length, ids, link, text: `${plural(ts.length, 'trade')}${where}, on ${plural(new Set(ts.map((t) => t.tradingDate)).size, 'day')}.` };
    case 'days': { const d = new Set(ts.map((t) => t.tradingDate)).size; return { ...base, kind: 'fact', read, value: d, n: ts.length, ids, link, text: `I traded on ${plural(d, 'day')}${where}, ${plural(ts.length, 'trade')} in all.` }; }
    case 'net': { const v = ts.reduce((s, t) => s + t.net, 0), b = best(ts); return { ...base, kind: 'fact', read, value: v, n: ts.length, ids, link, against: ts.length > 1 ? `Without the best trade: ${money(v - b.net)}.` : null, text: `${money(v)} net after costs over ${plural(ts.length, 'trade')}${where}.${ts.length > 1 ? ` Without the best trade: ${money(v - b.net)}.` : ''}` }; }
    case 'fees': { const v = ts.reduce((s, t) => s + t.costs, 0), g = ts.filter((t) => t.gross > 0).reduce((s, t) => s + t.gross, 0); return { ...base, kind: 'fact', read, value: v, n: ts.length, ids, link, text: `${money(v)} in commissions and fees over ${plural(ts.length, 'trade')}${where}${g > 0 ? `, ${pc(v / g)} of what the winners made before costs` : ''}.` }; }
    case 'winRate': {
      const w = ts.filter((t) => t.outcome === 'win').length, wi = wilson(w, ts.length), iv = wi && wi.lo !== null && wi.hi !== null ? { lo: wi.lo, hi: wi.hi } : null;
      return { ...base, kind: 'estimate', read, value: w / ts.length, n: ts.length, ids, link, interval: iv, against: 'A win rate says nothing about size: see R per trade.', text: `${pc(w / ts.length)} of ${plural(ts.length, 'trade')} won${where} (${w}; 95% range ${iv ? `${pc(iv.lo)} to ${pc(iv.hi)}` : 'unknown'}). Scratches count as not won. Exploratory: one cut among many.` };
    }
    case 'meanR': case 'totalR': {
      if (!rs.length) return { ...base, kind: 'none', read, n: ts.length, ids, link, text: `None of the ${plural(ts.length, 'trade')}${where} has a known stop, so R is unknown.` };
      // The same day-clustered fit Review uses: trades on one day are not independent (DECISIONS 186).
      const withR = ts.filter((t) => solidR(t) !== null), fr = fit(rs, null, withR.map((t) => t.tradingDate)), iv = fr ? interval95(fr) : null;
      const mean = rs.reduce((s, x) => s + x, 0) / rs.length, h = iv ? (iv.hi - iv.lo) / 2 : 0;
      const top = Math.max(...rs), wo = rs.length > 1 ? (rs.reduce((s, x) => s + x, 0) - top) / (rs.length - 1) : null;
      const unknown = ts.length - rs.length, gap = unknown ? ` ${unknown} more without a known stop are left out.` : '';
      if (q.metric === 'totalR') return { ...base, kind: 'fact', read, value: mean * rs.length, n: rs.length, ids, link, against: wo !== null ? `Without the best trade: ${rT(mean * rs.length - top)}.` : null, text: `${rT(mean * rs.length)} in total over ${plural(rs.length, 'trade')} with a known stop${where}.${gap}${wo !== null ? ` Without the best trade: ${rT(mean * rs.length - top)}.` : ''}` };
      return { ...base, kind: 'estimate', read, value: mean, n: rs.length, ids, link, interval: iv ? { lo: iv.lo, hi: iv.hi } : null, against: wo !== null ? `Without the best trade: ${rT(wo)} a trade.` : null,
        text: `${rT(mean)} a trade over ${plural(rs.length, 'trade')} with a known stop${where}${iv ? ` (95% range ${rT(iv.lo)} to ${rT(iv.hi)}, days counted as clusters)` : ' (too few days for a range)'}.${wo !== null ? ` Without the best trade: ${rT(wo)}.` : ''}${gap}${rs.length < 30 ? ' Too few to say much.' : ''} Exploratory: one cut among many.` };
    }
    case 'best': case 'worst': { const t = q.metric === 'best' ? best(ts) : [...ts].sort((a, b) => a.net - b.net)[0], r = solidR(t); return { ...base, kind: 'fact', read, value: t.net, n: ts.length, ids: [t.id], link: { section: `trade/${encodeURIComponent(t.id)}` }, text: `${q.metric === 'best' ? 'Best' : 'Worst'} of ${plural(ts.length, 'trade')}${where}: ${t.symbol} ${t.side > 0 ? 'long' : 'short'} on ${fmtD(t.tradingDate)}, ${money(t.net)}${r !== null ? ` (${rT(r)})` : ''}.` }; }
    case 'hold': { const h = ts.map((t) => t.exitTime - t.entryTime).sort((a, b) => a - b), med = h.length % 2 ? h[(h.length - 1) / 2] : (h[h.length / 2 - 1] + h[h.length / 2]) / 2; const wi = ts.filter((t) => t.outcome === 'win').map((t) => t.exitTime - t.entryTime).sort((a, b) => a - b), lo = ts.filter((t) => t.outcome === 'loss').map((t) => t.exitTime - t.entryTime).sort((a, b) => a - b); const md = (x: number[]) => x.length ? x[Math.floor(x.length / 2)] : null; return { ...base, kind: 'fact', read, value: med, n: ts.length, ids, link, text: `Median hold ${mins(med)} over ${plural(ts.length, 'trade')}${where}${md(wi) !== null && md(lo) !== null ? `: winners ${mins(md(wi)!)}, losers ${mins(md(lo)!)}` : ''}.` }; }
    case 'limits': {
      const L = settingsOf(notes).limits;
      if (!Object.values(L).some((v) => v > 0)) return { ...base, kind: 'none', read, text: 'No limits are written in Settings, so there is nothing to hold the record against.' };
      const s = sayVsDo(ts, notes), broke = s.limits.filter((l) => l.broke), bad = [...new Set(broke.flatMap((l) => l.ids))];
      return { ...base, kind: 'fact', read, value: bad.length, n: ts.length, ids: bad, link: bad.length ? { section: 'trades', q: { ids: bad.join(',') } } : null,
        text: !ts.length ? `No trades${where}, so no limit was broken.` : broke.length ? `${plural(bad.length, 'trade')} broke a limit${where}: ${broke.map((l) => `${l.said.toLowerCase()} (${plural(l.broke, l.unit === 'days' ? 'day' : 'trade')})`).join('; ')}.` : `No limit broken over ${plural(ts.length, 'trade')}${where}.` };
    }
  }
}
export { EXAMPLES };
