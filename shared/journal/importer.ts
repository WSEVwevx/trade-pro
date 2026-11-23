/**
 * CSV trade import: parse a broker/platform export into journal fills. Pure and deterministic.
 *
 * Export layouts differ between platform versions and with the columns a user has switched on, so presets
 * match headers by alias rather than by position, and every preset can be overridden with an explicit
 * column mapping. Nothing is guessed silently: unparseable rows are reported with their row number.
 *
 * Idempotent: each fill gets a stable id (the platform's own id when the file has one, otherwise a hash of
 * the fill's contents plus its occurrence number in the file), so importing the same file twice adds nothing.
 * See docs/IMPORT.md.
 */
import type { Side, Sym } from '../types';
import { tzOffset } from '../sessions';
import { rollInfo } from './spec';
import type { JFill } from './model';

// ── CSV ─────────────────────────────────────────────────────────────────────
/** RFC 4180 CSV with auto-detected delimiter (, ; or tab), quoted fields, CRLF, and a UTF-8 BOM. */
export function parseCsv(text: string): { header: string[]; rows: string[][]; delimiter: string } {
  const s = text.replace(/^﻿/, '');
  const firstLine = s.slice(0, s.search(/\r?\n|$/));
  const count = (d: string) => firstLine.split(d).length - 1;
  const delimiter = [',', ';', '\t'].reduce((a, d) => (count(d) > count(a) ? d : a), ',');
  const out: string[][] = [];
  let row: string[] = [], f = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === delimiter) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.some((x) => x.trim() !== '')) out.push(row);
      row = [];
    } else f += c;
  }
  row.push(f);
  if (row.some((x) => x.trim() !== '')) out.push(row);
  const header = (out.shift() ?? []).map((h) => h.trim());
  return { header, rows: out, delimiter };
}

// ── Presets ─────────────────────────────────────────────────────────────────
/**
 * fills     — one row per execution (or per filled order at its average price).
 * buysell   — one row per matched buy/sell lot pair (Tradovate “Performance”).
 * entryexit — one row per round-trip trade with direction, entry and exit (NinjaTrader “Trades”).
 */
export type Shape = 'fills' | 'buysell' | 'entryexit';
export type Field =
  | 'account' | 'symbol' | 'side' | 'qty' | 'price' | 'time' | 'id' | 'commission' | 'status'
  | 'buyPrice' | 'sellPrice' | 'buyTime' | 'sellTime' | 'buyId' | 'sellId'
  | 'direction' | 'entryPrice' | 'exitPrice' | 'entryTime' | 'exitTime' | 'tradeId';
export type Mapping = Partial<Record<Field, string>>;

export interface Preset {
  id: string; name: string; shape: Shape;
  /** Header aliases per field, matched case- and punctuation-insensitively; first match wins. */
  aliases: Partial<Record<Field, string[]>>;
  required: Field[];
  /** Fields that must be present to auto-detect this preset (beyond `required`). */
  signature: Field[];
  howTo: string;
}

export const PRESETS: Preset[] = [
  {
    id: 'tradovate-perf', name: 'Tradovate — Performance', shape: 'buysell',
    aliases: { symbol: ['symbol', 'contract'], qty: ['qty', 'quantity'], buyPrice: ['buyPrice', 'buy price'], sellPrice: ['sellPrice', 'sell price'], buyTime: ['boughtTimestamp', 'bought timestamp', 'buy time'], sellTime: ['soldTimestamp', 'sold timestamp', 'sell time'], buyId: ['buyFillId', 'buy fill id'], sellId: ['sellFillId', 'sell fill id'], account: ['account', 'accountName'] },
    required: ['symbol', 'qty', 'buyPrice', 'sellPrice', 'buyTime', 'sellTime'], signature: ['buyTime', 'sellTime'],
    howTo: 'Tradovate → Account Reports → Performance → choose dates → Download CSV. It has no commissions; your fee schedule is used.',
  },
  {
    id: 'tradovate-orders', name: 'Tradovate — Orders', shape: 'fills',
    aliases: { account: ['Account', 'accountName'], id: ['Order ID', 'orderId'], side: ['B/S', 'Buy/Sell', 'action'], symbol: ['Contract', 'Product'], qty: ['filledQty', 'Filled Qty', 'Quantity'], price: ['avgPrice', 'Avg Fill Price', 'Avg Price'], time: ['Fill Time', 'Timestamp', 'Date'], status: ['Status'], commission: ['Commission'] },
    required: ['side', 'symbol', 'qty', 'price', 'time'], signature: ['side', 'status'],
    howTo: 'Tradovate → Orders tab (or Account Reports → Orders) → Download CSV. Only rows with status Filled are imported.',
  },
  {
    id: 'rithmic', name: 'Rithmic R|Trader Pro — Order/Fill history', shape: 'fills',
    aliases: { account: ['Account'], id: ['Order Number', 'Fill ID', 'Order Id'], side: ['Buy/Sell', 'Side'], symbol: ['Symbol', 'Contract'], qty: ['Qty Filled', 'Filled Qty', 'Fill Qty', 'Qty'], price: ['Avg Fill Price', 'Fill Price', 'Price'], time: ['Update Time', 'Fill Time', 'Create Time', 'Time'], status: ['Status'], commission: ['Commission', 'Commission Fill Rate'] },
    required: ['side', 'symbol', 'qty', 'price', 'time'], signature: ['side', 'qty'],
    howTo: 'R|Trader Pro → Recent/Completed Orders (or Fill History) → right-click headings → add “Qty Filled”, “Avg Fill Price”, “Update Time”, “Order Number” → Export as CSV.',
  },
  {
    id: 'ninjatrader-exec', name: 'NinjaTrader 8 — Executions', shape: 'fills',
    aliases: { account: ['Account'], id: ['ID', 'Execution ID'], side: ['Action'], symbol: ['Instrument'], qty: ['Quantity', 'Qty'], price: ['Price'], time: ['Time'], commission: ['Commission'] },
    required: ['side', 'symbol', 'qty', 'price', 'time'], signature: ['side', 'symbol'],
    howTo: 'NinjaTrader 8 → Control Center → New → Trade Performance → Display: Executions → Generate → right-click grid → Export… → CSV.',
  },
  {
    id: 'ninjatrader-trades', name: 'NinjaTrader 8 — Trades', shape: 'entryexit',
    aliases: { tradeId: ['Trade number', 'Trade #'], symbol: ['Instrument'], account: ['Account'], direction: ['Market pos.', 'Market pos', 'Position'], qty: ['Qty', 'Quantity'], entryPrice: ['Entry price'], exitPrice: ['Exit price'], entryTime: ['Entry time'], exitTime: ['Exit time'], commission: ['Commission'] },
    required: ['symbol', 'direction', 'qty', 'entryPrice', 'exitPrice', 'entryTime', 'exitTime'], signature: ['entryTime', 'exitTime', 'direction'],
    howTo: 'NinjaTrader 8 → Trade Performance → Display: Trades → Generate → right-click → Export… → CSV. Prefer Executions when you can: it keeps scale-ins and scale-outs.',
  },
  {
    id: 'tradingview', name: 'TradingView — Paper/broker order history', shape: 'fills',
    aliases: { symbol: ['Symbol'], side: ['Side'], qty: ['Qty', 'Quantity', 'Filled Qty'], price: ['Fill Price', 'Avg Fill Price', 'Price'], time: ['Closing Time', 'Fill Time', 'Placing Time', 'Time'], id: ['Order ID', 'Order Id', 'ID'], status: ['Status'], commission: ['Commission'] },
    required: ['side', 'symbol', 'qty', 'price', 'time'], signature: ['side', 'price'],
    howTo: 'TradingView → Trading panel → History (Filled) → ⋯ → enable Side, Qty, Fill Price, Status, Closing Time, Order ID, Commission → logo menu → Export data → History.',
  },
];
/** Generic fills preset used with a user-supplied mapping. */
export const CUSTOM: Preset = { id: 'custom', name: 'Custom column mapping', shape: 'fills', aliases: {}, required: ['side', 'symbol', 'qty', 'price', 'time'], signature: [], howTo: 'Pick which column holds each field.' };

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Resolve a preset's aliases against a header → field → header name. */
export function mapHeaders(p: Preset, header: string[]): Mapping {
  const byNorm = new Map(header.map((h) => [norm(h), h]));
  const m: Mapping = {};
  for (const [f, al] of Object.entries(p.aliases) as [Field, string[]][]) for (const a of al) { const h = byNorm.get(norm(a)); if (h) { m[f] = h; break; } }
  return m;
}

/** Most specific preset whose required + signature fields are all present. */
export function detectPreset(header: string[]): Preset | null {
  let best: Preset | null = null, score = -1;
  for (const p of PRESETS) {
    const m = mapHeaders(p, header);
    if (![...p.required, ...p.signature].every((f) => m[f])) continue;
    const s = Object.keys(m).length * 10 + p.signature.length;
    if (s > score) { best = p; score = s; }
  }
  return best;
}

// ── Field parsers ───────────────────────────────────────────────────────────
const CODES = 'FGHJKMNQUVXZ';
const ROOTS: Sym[] = ['MNQ', 'MES', 'NQ', 'ES'];
/**
 * Contract text → instrument + contract in Trade Pro's short form (NQZ5). Accepts NQZ5, NQZ25, NQZ2025,
 * "NQ 12-25", "/NQZ5", "CME_MINI:NQZ2025", "NQZ5.CME", and continuous "NQ1!" (contract inferred from date).
 */
export function parseSymbol(raw: string, t: number): { sym: Sym; contract: string } | null {
  let s = raw.trim().toUpperCase().replace(/^\//, '');
  s = s.replace(/^[A-Z_]+:/, '').replace(/\.[A-Z]+$/, '').replace(/\s+(CME|GLOBEX|CBOT)$/, '');
  const root = ROOTS.find((r) => s.startsWith(r));
  if (!root) return null;
  const rest = s.slice(root.length).trim();
  let m = /^([FGHJKMNQUVXZ])(\d{1,4})$/.exec(rest);
  if (m) return { sym: root, contract: `${root}${m[1]}${Number(m[2]) % 10}` };
  m = /^(\d{1,2})-(\d{2,4})$/.exec(rest);
  if (m && +m[1] >= 1 && +m[1] <= 12) return { sym: root, contract: `${root}${CODES[+m[1] - 1]}${Number(m[2]) % 10}` };
  if (rest === '' || /^\d!$/.test(rest) || rest === '!') return { sym: root, contract: rollInfo(root, t).contract };
  return null;
}

export function parseSide(raw: string): Side | null {
  const s = raw.trim().toLowerCase();
  if (/^(b|buy|bot|bought|long|buy to cover|buytocover|buy to open|cover)$/.test(s)) return 1;
  if (/^(s|sell|sld|sold|short|sell short|sellshort|sell to close)$/.test(s)) return -1;
  return null;
}

/** "$1,234.50", "(12.50)", "-3", "1 234,5" (decimal comma when no dot). */
export function parseNum(raw: string): number | null {
  let s = raw.trim().replace(/[$€£\s]/g, '').replace(/USD$/i, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.includes(',') && !s.includes('.') && /^-?\d+,\d{1,8}$/.test(s)) s = s.replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

export type DateOrder = 'mdy' | 'dmy' | 'auto';
/** UTC ms of a wall-clock time in `tz` (DST-correct, two-pass). */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number, tz: string): number {
  const wall = Date.UTC(y, mo, d, h, mi, s, ms);
  let t = wall - tzOffset(wall, tz);
  t = wall - tzOffset(t, tz);
  return t;
}

/**
 * Parse a timestamp. ISO strings with Z/offset are absolute; anything else is a wall-clock time in `tz`.
 * Accepts YYYY-MM-DD[ T]HH:mm[:ss[.fff]], M/D/YYYY h:mm[:ss] [AM|PM] (or D/M with order 'dmy'), and epoch ms/s.
 */
export function parseTime(raw: string, tz: string, order: 'mdy' | 'dmy' = 'mdy'): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{10}(\d{3})?$/.test(s)) return s.length === 10 ? Number(s) * 1000 : Number(s);
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
  let y: number, mo: number, d: number, rest: string;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T]*(.*)$/.exec(s);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; rest = m[4]; }
  else {
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4}),?\s*(.*)$/.exec(s);
    if (!m) return null;
    const a = +m[1], b = +m[2];
    [mo, d] = order === 'dmy' ? [b, a] : [a, b];
    y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; rest = m[4];
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let h = 0, mi = 0, sec = 0, ms = 0;
  if (rest) {
    const tm = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?\s*(AM|PM|am|pm)?$/.exec(rest.trim());
    if (!tm) return null;
    h = +tm[1]; mi = +tm[2]; sec = tm[3] ? +tm[3] : 0; ms = tm[4] ? Math.round(Number('0.' + tm[4]) * 1000) : 0;
    const ap = tm[5]?.toUpperCase();
    if (ap) { if (h < 1 || h > 12) return null; if (ap === 'PM' && h < 12) h += 12; if (ap === 'AM' && h === 12) h = 0; }
    if (h > 23 || mi > 59 || sec > 59) return null;
  }
  return zonedTime(y, mo - 1, d, h, mi, sec, ms, tz);
}

/** With 'auto': D/M if any slash-date has a first part > 12, else M/D. Null when the file can't be told apart. */
export function detectDateOrder(values: string[]): { order: 'mdy' | 'dmy'; ambiguous: boolean } {
  let firstBig = false, secondBig = false, any = false;
  for (const v of values) {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/.exec(v.trim());
    if (!m) continue;
    any = true;
    if (+m[1] > 12) firstBig = true;
    if (+m[2] > 12) secondBig = true;
  }
  if (firstBig && !secondBig) return { order: 'dmy', ambiguous: false };
  return { order: 'mdy', ambiguous: any && !firstBig && !secondBig };
}

/** 32-bit FNV-1a, hex. Only used to make stable ids for rows without a platform id. */
export function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ── Import ──────────────────────────────────────────────────────────────────
export interface ImportOptions {
  /** Preset id, 'auto' (default) or 'custom' (needs `mapping`). */
  preset?: string;
  /** Overrides on top of the preset's own header mapping. */
  mapping?: Mapping;
  /** IANA timezone the file's times are in (when they carry no offset). */
  tz: string;
  dateOrder?: DateOrder;
  /** Account name for files without an account column. */
  account?: string;
  /** Mark imported fills as paper/simulated (e.g. a TradingView paper account). */
  simulated?: boolean;
}

export interface RowIssue { row: number; issue: string }
export interface ParsedImport {
  preset: { id: string; name: string; shape: Shape; howTo: string } | null;
  header: string[];
  mapping: Mapping;
  /** Fields the preset needs that the file lacks. */
  missing: Field[];
  rows: number;
  fills: JFill[];
  /** Rows deliberately skipped (cancelled orders, other instruments …), by reason. */
  skipped: Record<string, number>;
  errors: RowIssue[];
  warnings: string[];
  dateOrder: 'mdy' | 'dmy';
  hasCommission: boolean;
}

const FILLED = /^(filled|fill|complete|completed|executed|partially filled|partial|partfilled)$/i;

/** Parse a CSV export into fills (no journal access: duplicates are resolved by `planImport`). */
/** Files that are not a table at all, with what to do instead. Null when the text may be a table. */
function notATable(text: string): string | null {
  const head = text.slice(0, 2000);
  if (head.startsWith('PK\u0003\u0004')) return 'This is an Excel workbook (or another zip file), not a CSV. In Excel choose File → Save As → CSV, then import that file.';
  if (head.startsWith('%PDF')) return 'This is a PDF. Only PDFs whose pages hold real text can be read; export a CSV from the platform if you can.';
  if (/^\s*<(!doctype html|html|\?xml|table)/i.test(head)) return 'This is a web page or XML saved from the browser, not a CSV. Use the platform’s Export or Download CSV, or copy the table on the page and paste it under “Or paste a table”.';
  const odd = [...head].filter((c) => c === '\u0000' || c === '\ufffd').length;
  if (odd > 4) return 'This file is not text. Export a CSV from the platform.';
  return null;
}
/** Summary rows that platforms put at the bottom of an export. */
const TOTALS = /^\s*(grand\s+)?(total|totals|summary)\s*:?\s*$/i;

export function parseImport(text: string, opts: ImportOptions): ParsedImport {
  const parsedCsv = parseCsv(text), header = parsedCsv.header;
  const rows = parsedCsv.rows, totals = rows.filter((r) => TOTALS.test(r[0] ?? '')).length;
  const want = opts.preset ?? 'auto';
  const preset = want === 'custom' ? CUSTOM : want === 'auto' ? detectPreset(header) : PRESETS.find((p) => p.id === want) ?? null;
  const base: ParsedImport = { preset: preset && { id: preset.id, name: preset.name, shape: preset.shape, howTo: preset.howTo }, header, mapping: {}, missing: [], rows: rows.length, fills: [], skipped: {}, errors: [], warnings: [], dateOrder: 'mdy', hasCommission: false };
  const why = notATable(text);
  if (why) return { ...base, header: [], warnings: [why] };
  if (!header.length) return { ...base, warnings: ['The file is empty.'] };
  if (!preset) return { ...base, warnings: ['Could not recognise this file’s columns. Choose a format, or map the columns yourself.'] };
  const mapping: Mapping = { ...mapHeaders(preset, header) };
  for (const [f, h] of Object.entries(opts.mapping ?? {}) as [Field, string][]) { if (h === '') delete mapping[f]; else if (header.includes(h)) mapping[f] = h; }
  const missing = preset.required.filter((f) => !mapping[f]);
  const out: ParsedImport = { ...base, mapping, missing, hasCommission: !!mapping.commission };
  if (missing.length) return { ...out, warnings: [`Missing column${missing.length > 1 ? 's' : ''} for: ${missing.join(', ')}.`] };
  if (rows.length === totals) return { ...out, warnings: ['The file has column names but no rows: the export may cover days with no fills.'] };

  const col = Object.fromEntries(Object.entries(mapping).map(([f, h]) => [f, header.indexOf(h!)])) as Partial<Record<Field, number>>;
  const get = (r: string[], f: Field) => (col[f] != null && col[f]! >= 0 ? (r[col[f]!] ?? '').trim() : '');
  const timeFields: Field[] = preset.shape === 'fills' ? ['time'] : preset.shape === 'buysell' ? ['buyTime', 'sellTime'] : ['entryTime', 'exitTime'];
  const det = detectDateOrder(rows.flatMap((r) => timeFields.map((f) => get(r, f))));
  // A file written with decimal commas or semicolons comes from a day-first locale; an undecidable date follows it.
  const european = parsedCsv.delimiter === ';' || rows.slice(0, 50).some((r) => r.some((c) => /^-?\d+,\d{1,4}$/.test(c.trim())));
  const auto = !opts.dateOrder || opts.dateOrder === 'auto';
  const order = !auto ? opts.dateOrder as 'mdy' | 'dmy' : det.ambiguous && european ? 'dmy' : det.order;
  out.dateOrder = order;
  if (det.ambiguous && auto) out.warnings.push(order === 'dmy'
    ? 'Dates like 03/04 could be day/month or month/day; read as day/month because the file writes numbers with decimal commas. Change “Date order” if that’s wrong.'
    : 'Dates like 03/04 could be day/month or month/day; read as month/day. Change “Date order” if that’s wrong.');

  const skip = (why: string) => { out.skipped[why] = (out.skipped[why] ?? 0) + 1; };
  const err = (i: number, issue: string) => { if (out.errors.length < 200) out.errors.push({ row: i + 2, issue }); };
  const seen = new Map<string, number>();
  /** Stable id: platform id if present, else content hash + occurrence number within this file. */
  const idFor = (native: string, content: string) => {
    if (native) return `imp:${preset.id}:${native}`;
    const k = fnv(content), n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return `imp:${preset.id}:h${k}${n > 1 ? '.' + n : ''}`;
  };
  const acct = (r: string[]) => get(r, 'account') || opts.account?.trim() || 'IMPORTED';
  const sim = !!opts.simulated;
  const commissionOf = (r: string[]) => { const c = mapping.commission ? parseNum(get(r, 'commission')) : null; return c == null ? undefined : Math.abs(c); };

  rows.forEach((r, i) => {
    if (TOTALS.test(r[0] ?? '')) return skip('a totals row');
    if (preset.shape === 'fills') {
      const status = get(r, 'status');
      if (status && !FILLED.test(status)) return skip(`status “${status}”`);
      const t = parseTime(get(r, 'time'), opts.tz, order);
      if (t == null) return err(i, `can’t read time “${get(r, 'time')}”`);
      const sy = parseSymbol(get(r, 'symbol'), t);
      if (!sy) return get(r, 'symbol') ? skip('not NQ/MNQ/ES/MES') : err(i, 'no symbol');
      const side = parseSide(get(r, 'side'));
      if (side == null) return err(i, `can’t read side “${get(r, 'side')}”`);
      const qty = parseNum(get(r, 'qty')), price = parseNum(get(r, 'price'));
      if (qty == null || qty === 0) return skip('zero quantity filled');
      if (price == null || price <= 0) return err(i, `can’t read price “${get(r, 'price')}”`);
      const account = acct(r), q = Math.abs(qty);
      out.fills.push({ id: idFor(get(r, 'id'), [account, sy.contract, side, q, price, t].join('|')), account, symbol: sy.sym, contract: sy.contract, side, qty: q, price, t, commission: commissionOf(r), source: 'imported', simulated: sim });
    } else if (preset.shape === 'buysell') {
      const bt = parseTime(get(r, 'buyTime'), opts.tz, order), st = parseTime(get(r, 'sellTime'), opts.tz, order);
      if (bt == null || st == null) return err(i, `can’t read time “${bt == null ? get(r, 'buyTime') : get(r, 'sellTime')}”`);
      const sy = parseSymbol(get(r, 'symbol'), Math.min(bt, st));
      if (!sy) return get(r, 'symbol') ? skip('not NQ/MNQ/ES/MES') : err(i, 'no symbol');
      const qty = parseNum(get(r, 'qty')), bp = parseNum(get(r, 'buyPrice')), sp = parseNum(get(r, 'sellPrice'));
      if (qty == null || qty <= 0) return skip('zero quantity filled');
      if (bp == null || sp == null || bp <= 0 || sp <= 0) return err(i, 'can’t read buy/sell price');
      const account = acct(r), pair = get(r, 'buyId') && get(r, 'sellId') ? `${get(r, 'buyId')}-${get(r, 'sellId')}` : '';
      const id = idFor(pair, [account, sy.contract, qty, bp, sp, bt, st].join('|'));
      const b = { account, symbol: sy.sym, contract: sy.contract, qty, source: 'imported' as const, simulated: sim };
      out.fills.push({ ...b, id: id + ':b', side: 1, price: bp, t: bt }, { ...b, id: id + ':s', side: -1, price: sp, t: st });
    } else {
      const et = parseTime(get(r, 'entryTime'), opts.tz, order), xt = parseTime(get(r, 'exitTime'), opts.tz, order);
      if (et == null || xt == null) return err(i, `can’t read time “${et == null ? get(r, 'entryTime') : get(r, 'exitTime')}”`);
      const sy = parseSymbol(get(r, 'symbol'), et);
      if (!sy) return get(r, 'symbol') ? skip('not NQ/MNQ/ES/MES') : err(i, 'no symbol');
      const side = parseSide(get(r, 'direction'));
      if (side == null) return err(i, `can’t read direction “${get(r, 'direction')}”`);
      const qty = parseNum(get(r, 'qty')), ep = parseNum(get(r, 'entryPrice')), xp = parseNum(get(r, 'exitPrice'));
      if (qty == null || qty <= 0) return skip('zero quantity filled');
      if (ep == null || xp == null || ep <= 0 || xp <= 0) return err(i, 'can’t read entry/exit price');
      const account = acct(r), c = commissionOf(r);
      const id = idFor(get(r, 'tradeId') ? `${account}#${get(r, 'tradeId')}` : '', [account, sy.contract, side, qty, ep, xp, et, xt].join('|'));
      const half = c == null ? undefined : Math.round((c / 2) * 100) / 100;
      const b = { account, symbol: sy.sym, contract: sy.contract, qty, source: 'imported' as const, simulated: sim };
      out.fills.push({ ...b, id: id + ':in', side, price: ep, t: et, commission: half }, { ...b, id: id + ':out', side: (-side) as Side, price: xp, t: xt, commission: c == null ? undefined : Math.round((c - half!) * 100) / 100 });
    }
  });
  if (!out.fills.length && out.skipped['not NQ/MNQ/ES/MES']) out.warnings.push(`No NQ, ES, MNQ or MES fills in this file: ${out.skipped['not NQ/MNQ/ES/MES']} row${out.skipped['not NQ/MNQ/ES/MES'] === 1 ? ' is' : 's are'} other markets, which this journal does not keep.`);
  if (!out.hasCommission) out.warnings.push('No commission column: costs come from your fee schedule (Settings → Journal).');
  if (out.fills.length && out.fills.every((f) => f.t > Date.now() + 86_400_000)) out.warnings.push('All times are in the future — check the timezone and date order.');
  return out;
}

// ── Plan against the journal ────────────────────────────────────────────────
export interface ImportPlan extends ParsedImport {
  /** Fills that will be added. */
  add: JFill[];
  /** Already in the journal with the same id (re-import). */
  alreadyImported: number;
  /** Same account/contract/side/qty/price within 2 s of a fill the broker connection already recorded. */
  likelyRecorded: number;
  range: { from: number; to: number } | null;
}

/**
 * Decide which parsed fills are new. Same-id fills are skipped (idempotent re-import). Fills that match a
 * live/paper fill already recorded by a broker connection (same account if the file names accounts,
 * contract, side, qty, price, within 2 s) are skipped too, unless `keepLikelyRecorded`.
 */
export function planImport(parsed: ParsedImport, existing: JFill[], opts: { keepLikelyRecorded?: boolean; fileHasAccounts?: boolean } = {}): ImportPlan {
  const ids = new Set(existing.map((f) => f.account + '|' + f.id));
  const recorded = existing.filter((f) => f.source === 'recorded' || f.source === 'paper');
  const byKey = new Map<string, JFill[]>();
  for (const f of recorded) { const k = `${f.contract}|${f.side}|${f.qty}|${f.price}`; const l = byKey.get(k); if (l) l.push(f); else byKey.set(k, [f]); }
  const used = new Set<JFill>();
  const fileHasAccounts = opts.fileHasAccounts ?? !!parsed.mapping.account;
  let alreadyImported = 0, likelyRecorded = 0;
  const add: JFill[] = [];
  for (const f of parsed.fills) {
    if (ids.has(f.account + '|' + f.id)) { alreadyImported++; continue; }
    const m = (byKey.get(`${f.contract}|${f.side}|${f.qty}|${f.price}`) ?? []).find((x) => !used.has(x) && Math.abs(x.t - f.t) <= 2000 && (!fileHasAccounts || x.account === f.account));
    if (m && !opts.keepLikelyRecorded) { used.add(m); likelyRecorded++; continue; }
    ids.add(f.account + '|' + f.id);
    add.push(f);
  }
  const ts = add.map((f) => f.t);
  return { ...parsed, add, alreadyImported, likelyRecorded, range: ts.length ? { from: Math.min(...ts), to: Math.max(...ts) } : null };
}
