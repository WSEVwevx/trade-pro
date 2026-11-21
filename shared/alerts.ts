/**
 * Price alerts and guardrail warnings. The gateway evaluates these (not the browser), so they fire — and reach
 * your phone through Web Push — while the app is closed. Pure functions: the server, the browser and the tests
 * call the same code.
 */
import { SYMBOLS, type Quote, type Sym } from './types';

export type AlertKind = 'price' | 'vwap' | 'sessionHL' | 'pdHL' | 'volSpike' | 'divergence' | 'bookImb' | 'poc' | 'va' | 'volExp';
export interface AlertRule { id: string; symbol: Sym; kind: AlertKind; value: number; once: boolean; on: boolean; note: string; lastFired: number }
export const ALERT_KIND_IDS: AlertKind[] = ['price', 'vwap', 'sessionHL', 'pdHL', 'volSpike', 'divergence', 'bookImb', 'poc', 'va', 'volExp'];
/** A repeating alert re-arms after this long. */
export const REARM_MS = 30_000;
export const MAX_RULES = 200;

const p2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const crossed = (a: number | null, b: number | null, level: number | null) => a != null && b != null && level != null && a !== b && (a - level) * (b - level) <= 0;

/** The message for a rule that fired between quote `p` and quote `q`, or null. */
export function evaluate(r: AlertRule, q: Quote, p: Quote): string | null {
  const L = q.levels, A = q.analytics, s = r.symbol;
  switch (r.kind) {
    case 'price': return crossed(p.last, q.last, r.value) ? `${s} crossed ${p2(r.value)} (last ${p2(q.last)})` : null;
    case 'vwap': return crossed(p.last, q.last, L.vwap) ? `${s} crossed session VWAP ${p2(L.vwap)}` : null;
    case 'sessionHL':
      if (L.dayStart !== p.levels.dayStart || L.high == null || p.levels.high == null || L.low == null || p.levels.low == null) return null;
      return L.high > p.levels.high ? `${s} new session high ${p2(L.high)}` : L.low < p.levels.low ? `${s} new session low ${p2(L.low)}` : null;
    case 'pdHL': return crossed(p.last, q.last, L.pdh) ? `${s} crossed previous day high ${p2(L.pdh)}` : crossed(p.last, q.last, L.pdl) ? `${s} crossed previous day low ${p2(L.pdl)}` : null;
    case 'volSpike': return A.volRatio != null && A.volRatio >= r.value && (p.analytics.volRatio ?? 0) < r.value ? `${s} 1m volume ${A.volRatio.toFixed(1)}× average` : null;
    case 'divergence': return A.divergence !== 0 && p.analytics.divergence !== A.divergence ? `${s} ${A.divergence > 0 ? 'bullish' : 'bearish'} delta divergence (calculated)` : null;
    case 'bookImb': { const v = (A.bookImbalance ?? 0) * 100, pv = (p.analytics.bookImbalance ?? 0) * 100; return Math.abs(v) >= r.value && Math.abs(pv) < r.value ? `${s} book imbalance ${v > 0 ? 'bid' : 'ask'}-heavy ${Math.abs(v).toFixed(0)}%` : null; }
    case 'poc': return crossed(p.last, q.last, L.poc) ? `${s} at session POC ${p2(L.poc)}` : null;
    case 'va': return crossed(p.last, q.last, L.vah) ? `${s} crossed VAH ${p2(L.vah)}` : crossed(p.last, q.last, L.val) ? `${s} crossed VAL ${p2(L.val)}` : null;
    case 'volExp': return A.atrRatio != null && A.atrRatio >= r.value && (p.analytics.atrRatio ?? 0) < r.value ? `${s} volatility expanding — ATR ratio ${A.atrRatio.toFixed(2)}` : null;
  }
}

export interface Fired { rule: AlertRule; text: string; t: number }

/**
 * Runs every active rule for one symbol's new quote. Returns what fired and the updated rules
 * (lastFired set; one-shot rules switched off). Repeating rules re-arm after REARM_MS.
 */
export function runAlerts(rules: AlertRule[], q: Quote, p: Quote | undefined, now: number): { fired: Fired[]; rules: AlertRule[] } {
  if (!p) return { fired: [], rules };
  const fired: Fired[] = [];
  const next = rules.map((r) => {
    if (!r.on || r.symbol !== q.symbol || now - r.lastFired < REARM_MS) return r;
    const text = evaluate(r, q, p);
    if (!text) return r;
    const upd = { ...r, lastFired: now, on: !r.once };
    fired.push({ rule: upd, text: r.note ? `${text} — ${r.note}` : text, t: now });
    return upd;
  });
  return { fired, rules: fired.length ? next : rules };
}

/** Rules arriving from a browser: drops anything malformed, caps sizes. */
export function sanitizeRules(x: unknown): AlertRule[] | null {
  if (!Array.isArray(x)) return null;
  const out: AlertRule[] = [];
  const ids = new Set<string>();
  for (const r of x.slice(0, MAX_RULES)) {
    if (!r || typeof r !== 'object') continue;
    const a = r as Record<string, unknown>;
    const id = typeof a.id === 'string' ? a.id.slice(0, 40) : '';
    if (!id || ids.has(id) || !SYMBOLS.includes(a.symbol as Sym) || !ALERT_KIND_IDS.includes(a.kind as AlertKind)) continue;
    const value = typeof a.value === 'number' && Number.isFinite(a.value) ? a.value : 0;
    ids.add(id);
    out.push({ id, symbol: a.symbol as Sym, kind: a.kind as AlertKind, value, once: a.once === true, on: a.on === true, note: typeof a.note === 'string' ? a.note.slice(0, 80) : '', lastFired: typeof a.lastFired === 'number' && Number.isFinite(a.lastFired) ? a.lastFired : 0 });
  }
  return out;
}

// ── Guardrail warnings (sent as push notifications) ─────────────────────────
export interface GuardState {
  account: string; dayStart: number; net: number; maxDailyLoss: number; warnAtPct: number; enabled: boolean;
  locked: boolean; lockReason: string | null; positions: { symbol: string; qty: number }[];
}
export interface NewsEvent { t: number; title: string; impact: string }
export interface GuardWarning { key: string; title: string; body: string }
/** Warn about high-impact news this many minutes ahead while a position is open. */
export const NEWS_LEAD_MIN = 10;

const usd = (v: number) => `$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;

/**
 * Warnings that should reach you even with the app closed. Each has a key that is unique per trading day (or
 * per news event), so the caller sends it once: `sent` holds keys already sent.
 */
export function guardrailWarnings(g: GuardState, events: NewsEvent[], now: number, sent: ReadonlySet<string>): GuardWarning[] {
  const out: GuardWarning[] = [];
  const day = `${g.account}:${g.dayStart}`;
  if (g.locked && !sent.has(`locked:${day}`)) {
    out.push({ key: `locked:${day}`, title: `${g.account}: trading locked`, body: `${g.lockReason ?? 'A risk limit was reached'}. New orders are refused until the next session; open positions are not closed unless you set that.` });
  } else if (g.enabled && g.maxDailyLoss > 0 && g.warnAtPct > 0 && g.net < 0 && -g.net >= (g.maxDailyLoss * g.warnAtPct) / 100 && !sent.has(`loss:${day}`)) {
    out.push({ key: `loss:${day}`, title: `${g.account}: ${Math.round((-g.net / g.maxDailyLoss) * 100)}% of today’s loss limit used`, body: `Net ${g.net < 0 ? '−' : ''}${usd(g.net)} of a ${usd(g.maxDailyLoss)} daily limit. Consider stopping for the day.` });
  }
  const open = g.positions.filter((p) => p.qty !== 0);
  if (open.length) {
    for (const e of events) {
      if (e.impact !== 'high') continue;
      const mins = (e.t - now) / 60_000;
      const key = `news:${g.account}:${e.t}:${e.title}`;
      if (mins > 0 && mins <= NEWS_LEAD_MIN && !sent.has(key)) {
        const pos = open.map((p) => `${p.qty > 0 ? 'long' : 'short'} ${Math.abs(p.qty)} ${p.symbol}`).join(', ');
        out.push({ key, title: `${g.account}: high-impact news in ${Math.max(1, Math.round(mins))} min`, body: `${e.title} — you are ${pos}. Volatility and slippage often jump at the release.` });
      }
    }
  }
  return out;
}
