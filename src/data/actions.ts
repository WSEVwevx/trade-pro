/** Trading actions with safeguards, and the browser side of alerts (rules sync; the gateway evaluates them). */
import { INSTRUMENTS, type Order, type OrderRequest, type Sym } from '../../shared/types';
import { commission, ticksToDollars } from '../../shared/risk';
import { guardOrder, protectiveStopOf, refPriceOf, type GuardFinding } from '../../shared/guard';
import { tradingDate } from '../../shared/journal/spec';
import { confirmDialog, money, px } from '../ui/bits';
import { useStore, type AlertRule } from '../state/store';
import { feed } from './feed';

const TYPE_LABEL: Record<string, string> = { market: 'Market', limit: 'Limit', stop: 'Stop market', stoplimit: 'Stop limit', trail: 'Trailing stop' };

/**
 * The same personal guardrails the gateway enforces, evaluated in the browser so warnings appear
 * before you click. The gateway re-checks with its own data, so this can only ever be stricter-looking,
 * never a bypass.
 */
export function previewGuards(req: OrderRequest): GuardFinding[] {
  const acct = feed.account(req.account);
  if (!acct) return [];
  const last = feed.last[req.symbol]?.p ?? feed.quotes[req.symbol]?.last ?? null;
  const pos = acct.positions.find((p) => p.symbol === req.symbol)?.qty ?? 0;
  const unreal = acct.positions.reduce((s, p) => { const l = feed.last[p.symbol]?.p ?? feed.quotes[p.symbol]?.last; return l == null ? s : s + (l - p.avg) * p.qty * INSTRUMENTS[p.symbol].pointValue; }, 0);
  const now = feed.now(), day = tradingDate(now);
  const lastLossAt = (feed.journal?.trades ?? []).filter((t) => t.account === req.account && t.tradingDate === day && t.net < 0).reduce<number | null>((m, t) => (m == null || t.exitTime > m ? t.exitTime : m), null);
  const ref = refPriceOf(req, last);
  return guardOrder(acct.riskSettings, {
    now, symbol: req.symbol, side: req.side, qty: req.qty, posQty: pos, refPrice: ref,
    stopPrice: protectiveStopOf(req, ref, acct.orders, pos),
    dayNet: acct.risk.realized - acct.risk.commissions + unreal, commissionRT: 2 * commission(req.symbol, 1, acct.riskSettings),
    events: feed.macro.events, lastLossAt,
  });
}

/** Every order path funnels through here: account check → confirmation → gateway → explicit result. */
export async function submitOrder(req: OrderRequest, opts: { force?: boolean } = {}): Promise<boolean> {
  const acct = feed.account(req.account);
  if (!acct) { feed.notify('error', 'No account selected — order not sent'); return false; }
  if (!acct.connected) { feed.notify('error', `${acct.name} is not connected to a broker. Nothing was sent. Connect and authenticate a broker adapter, or switch to the paper account.`); return false; }
  const { prefs } = useStore.getState();
  const findings = previewGuards(req);
  const blocks = findings.filter((x) => x.level === 'block'), warns = findings.filter((x) => x.level === 'warn');
  if (blocks.length) { feed.notify('error', `Blocked by your rules — ${blocks.map((b) => b.text).join(' ')} Nothing was sent.`); return false; }
  if (prefs.confirmOrders || !acct.simulated || opts.force || warns.length) {
    const lines: [string, string][] = [
      ['Account', `${acct.id}${acct.simulated ? ' · simulated' : ' · LIVE'}`],
      ['Order', `${req.side > 0 ? 'BUY' : 'SELL'} ${req.qty} ${req.symbol}`],
      ['Type', TYPE_LABEL[req.type]],
    ];
    if (req.limit !== undefined) lines.push(['Limit', px(req.limit)]);
    if (req.stop !== undefined) lines.push(['Stop', px(req.stop)]);
    if (req.trail !== undefined) lines.push(['Trail', `${px(req.trail)} pts`]);
    if (req.bracket?.stopTicks) lines.push([req.bracket.trailing ? 'Trailing stop' : 'Stop loss', `${req.bracket.stopTicks} ticks · ${money(-ticksToDollars(req.symbol, req.bracket.stopTicks, req.qty))}`]);
    if (req.bracket?.targetTicks) lines.push(['Profit target', `${req.bracket.targetTicks} ticks · ${money(ticksToDollars(req.symbol, req.bracket.targetTicks, req.qty), true)}`]);
    lines.push(['Est. commission', `${money(commission(req.symbol, req.qty, acct.riskSettings) * 2)} round trip`]);
    for (const w of warns) lines.push(['⚠ Rule', w.text]);
    const ok = await confirmDialog({ title: warns.length ? `Rule warning${warns.length > 1 ? 's' : ''} — ${acct.simulated ? 'paper' : 'LIVE'} order` : acct.simulated ? 'Confirm paper order' : 'Confirm LIVE order', lines, confirm: `${req.side > 0 ? 'Buy' : 'Sell'} ${req.qty} ${req.symbol}`, tone: req.side > 0 ? 'buy' : 'sell', note: acct.simulated ? undefined : 'This order will be routed to a live market.' });
    if (!ok) return false;
  }
  const r = await feed.placeOrder(req);
  if (!r.ok) feed.notify('error', `Order rejected — ${r.reason ?? 'unknown reason'}`);
  // The gateway may know something the browser didn't (e.g. a news event): surface any new warning.
  // Compared without digits: times and dollar amounts can tick between the two checks.
  else { const key = (t: string) => t.replace(/[\d$,.]/g, ''); for (const w of r.warnings ?? []) if (!warns.some((x) => key(x.text) === key(w))) feed.notify('warn', w); }
  return r.ok;
}

export async function flatten(account: string, symbol: Sym) {
  const acct = feed.account(account);
  const pos = acct?.positions.find((p) => p.symbol === symbol);
  if (!acct?.connected) return feed.notify('error', 'Account is not connected — nothing was sent');
  if (!pos && !acct.orders.some((o) => o.symbol === symbol && o.status === 'working')) return feed.notify('info', `No ${symbol} position or working orders`);
  if (useStore.getState().prefs.confirmOrders && pos) {
    const ok = await confirmDialog({ title: 'Close position', lines: [['Position', `${pos.qty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(pos.qty)} ${symbol} @ ${px(pos.avg)}`], ['Action', 'Cancel working orders and exit at market']], confirm: 'Close position', tone: 'danger' });
    if (!ok) return;
  }
  if (!feed.send({ type: 'position.close', account, symbol })) feed.notify('error', 'Gateway offline — nothing was sent');
}
export async function reverse(account: string, symbol: Sym) {
  const pos = feed.account(account)?.positions.find((p) => p.symbol === symbol);
  if (!pos) return feed.notify('info', `No ${symbol} position to reverse`);
  const ok = await confirmDialog({ title: 'Reverse position', lines: [['From', `${pos.qty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(pos.qty)} ${symbol}`], ['To', `${pos.qty > 0 ? 'SHORT' : 'LONG'} ${Math.abs(pos.qty)} ${symbol}`], ['Action', 'Cancel working orders, exit and re-enter at market']], confirm: 'Reverse', tone: 'danger' });
  if (ok && !feed.send({ type: 'position.reverse', account, symbol })) feed.notify('error', 'Gateway offline — nothing was sent');
}
export async function cancelAll(account: string, symbol?: Sym) {
  const n = feed.account(account)?.orders.filter((o) => (o.status === 'working' || o.status === 'held') && (!symbol || o.symbol === symbol)).length ?? 0;
  if (!n) return feed.notify('info', 'No working orders');
  if (!feed.send({ type: 'order.cancelAll', account, symbol })) feed.notify('error', 'Gateway offline — nothing was sent');
}
export async function moveOrder(o: Order, price: number) {
  const current = o.type === 'limit' || (o.type === 'stoplimit' && o.triggered) ? o.limit : o.stop;
  if (current === price) return;
  const isLimit = o.type === 'limit' || (o.type === 'stoplimit' && o.triggered);
  if (useStore.getState().prefs.confirmOrders) {
    const ok = await confirmDialog({ title: 'Modify order', lines: [['Order', `${o.side > 0 ? 'BUY' : 'SELL'} ${o.qty} ${o.symbol}`], ['From', px(current)], ['To', px(price)]], confirm: 'Modify', tone: o.side > 0 ? 'buy' : 'sell' });
    if (!ok) return;
  }
  feed.send({ type: 'order.modify', id: o.id, ...(isLimit ? { limit: price } : { stop: price }) });
}

// ── Alerts ───────────────────────────────────────────────────────────────────
export const ALERT_KINDS: Record<AlertRule['kind'], { name: string; unit: string; def: number; needsValue: boolean; basis: string }> = {
  price: { name: 'Price crosses level', unit: 'price', def: 0, needsValue: true, basis: 'measured' },
  vwap: { name: 'Price crosses session VWAP', unit: '', def: 0, needsValue: false, basis: 'calculated' },
  sessionHL: { name: 'New session high / low', unit: '', def: 0, needsValue: false, basis: 'measured' },
  pdHL: { name: 'Breaks previous day high / low', unit: '', def: 0, needsValue: false, basis: 'measured' },
  volSpike: { name: '1m volume spike (× 20-bar average)', unit: '×', def: 2.5, needsValue: true, basis: 'calculated' },
  divergence: { name: 'Delta divergence detected', unit: '', def: 0, needsValue: false, basis: 'calculated' },
  bookImb: { name: 'Order-book imbalance beyond', unit: '%', def: 45, needsValue: true, basis: 'measured' },
  poc: { name: 'Price touches session POC', unit: '', def: 0, needsValue: false, basis: 'calculated' },
  va: { name: 'Value area break (VAH / VAL)', unit: '', def: 0, needsValue: false, basis: 'calculated' },
  volExp: { name: 'Volatility expansion (ATR5 / ATR30)', unit: '×', def: 1.6, needsValue: true, basis: 'calculated' },
};

let audio: AudioContext | null = null;
export function beep() {
  try {
    audio ??= new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = 'sine'; o.frequency.value = 880; g.gain.setValueAtTime(0.0001, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.12, audio.currentTime + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.35);
    o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.36);
  } catch { /* audio unavailable */ }
}

// ── Alerts: evaluated on the gateway (shared/alerts.ts), so they fire with the app closed ──────────────
// This browser keeps a copy of the rules for the Alerts page and the chart. Edits are uploaded to the gateway;
// the gateway's list wins otherwise. Edits made while offline are marked unsent and uploaded on reconnect.
let applying = false;
let uploadTimer: ReturnType<typeof setTimeout> | null = null;
const DIRTY = 'tradepro.alerts.unsent';
const isDirty = () => { try { return localStorage.getItem(DIRTY) === '1'; } catch { return false; } };
const setDirty = (v: boolean) => { try { if (v) localStorage.setItem(DIRTY, '1'); else localStorage.removeItem(DIRTY); } catch { /* storage blocked */ } };
/** True when this device receives Web Push (then the system notification comes from the push, not from here). */
export const PUSH_FLAG = 'tradepro.push.thisDevice';

function applyServer(rules: AlertRule[]) { applying = true; try { useStore.getState().set({ alerts: rules }); } finally { applying = false; } }

async function upload(): Promise<void> {
  const rules = useStore.getState().alerts;
  try {
    const r = await feed.api<{ ok: boolean; reason?: string }>('/api/alerts', { rules });
    if (r.ok) setDirty(false); else feed.notify('error', `Alerts not saved on the gateway: ${r.reason ?? 'error'}`);
  } catch { setDirty(true); /* offline: uploaded on reconnect */ }
}

function announce(text: string) {
  const st = useStore.getState();
  st.logAlert(text);
  feed.notify('alert', text);
  if (st.prefs.sound) beep();
  let pushHere = false; try { pushHere = !!localStorage.getItem(PUSH_FLAG); } catch { /* ignore */ }
  if (!pushHere && st.prefs.desktop && 'Notification' in window && Notification.permission === 'granted') new Notification('Trade Pro alert', { body: text });
}

export function startAlertSync() {
  const offStore = useStore.subscribe((s, p) => {
    if (s.alerts === p.alerts || applying) return;
    setDirty(true);
    if (uploadTimer) clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => void upload(), 400);
  });
  const offAlerts = feed.onAlerts((m) => { applyServer(m.rules); for (const f of m.fired ?? []) announce(f.text); });
  const offWelcome = feed.onWelcome(() => void (async () => {
    try {
      const r = await feed.api<{ ok: boolean; rules: AlertRule[]; initialized: boolean }>('/api/alerts');
      if (!r.ok) return;
      // First run on this gateway: rules that only existed in this browser are moved to the gateway.
      if (isDirty() || (!r.initialized && useStore.getState().alerts.length)) await upload();
      else applyServer(r.rules);
    } catch { /* offline */ }
  })());
  return () => { offStore(); offAlerts(); offWelcome(); };
}
export const tickValueOf = (s: Sym) => INSTRUMENTS[s].tickValue;
