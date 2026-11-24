/**
 * Trade Pro server: the journal's HTTP API, sign-in, backups, replication and push reminders. It holds no broker
 * connection and no market feed, and has no way to place an order. Binds to localhost only, unless public mode
 * (TRADEPRO_PUBLIC_URL, behind an HTTPS proxy) is set; then a password is mandatory. See docs/DEPLOY.md.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fs, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import QRCode from 'qrcode';
import { isSym, onGrid, type JournalTrade, type Side } from '../shared/types';
import { settingsOf, type NewEntry } from '../shared/journal/doc';
import { checkEntry } from '../shared/journal/validate';
import { blindView } from '../shared/journal/blind';
import { dueReminders } from '../shared/reminders';
import { PUBLIC_MIN_PASSWORD, clientIp, exposureFrom } from '../shared/exposure';
import { ALERTS } from '../shared/ops/health';
import { JournalStore } from './journal';
import { Auth, sessionId, sessionKey } from './auth';
import { Replication, replOptionsFromEnv } from './repl';
import { AuditLog } from './security/audit';
import { Passkeys } from './security/passkeys';
import { Metrics } from './ops/metrics';
import { Alerter } from './ops/alerter';
import { notifierFrom } from './ops/notify';
import { STATUS_HEADERS, createOps, statusHtml } from './ops/observe';
import { PushService, idOf, sanitizeSub } from './push';
import { startWatch } from './watch';
import { localModel, rephrase } from './coach';

// Settings were renamed from KESTREL_* to TRADEPRO_*; the old names still work.
for (const [k, v] of Object.entries(process.env)) if (k.startsWith('KESTREL_') && process.env[`TRADEPRO_${k.slice(8)}`] === undefined) process.env[`TRADEPRO_${k.slice(8)}`] = v;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** This server's own data folder: market-history cache, metrics, alert state, role and replica. */
const BASE = process.env.TRADEPRO_DATA ? path.resolve(process.env.TRADEPRO_DATA) : path.join(ROOT, 'data');
// Two-server mode (TRADEPRO_PEER_URL + TRADEPRO_REPL_KEY): the primary works on BASE, a standby on a read-only
// copy. Single-server mode (the default) is always primary on BASE. See server/repl.ts.
let journalFlush: () => Promise<void> = async () => undefined;
let socketsClose: () => void = () => undefined;
let lateAlert: (key: string, text: string) => Promise<void> = async (k, t) => console.error(`[alert] ${k}: ${t}`);
const repl = new Replication(replOptionsFromEnv(process.env, BASE, (k, t) => lateAlert(k, t), async () => { socketsClose(); await journalFlush(); }));
/** Replicated state (journal, sign-in, settings, alerts, audit log): the real folder on the primary. */
const DATA = repl.viewDir;
const STATE_FILE = path.join(DATA, 'state.json');
const PORT = Number(process.env.TRADEPRO_PORT) || 8787;
const EXPOSURE = exposureFrom(process.env);
if (EXPOSURE.error) { console.error(`[trade-pro] ${EXPOSURE.error}`); process.exit(1); }

/** What the old terminal left in state.json. Read once for the schema 1 trades and an open paper position; never written. */
function legacyState(): { trades: JournalTrade[]; positions: { account: string; symbol: string; qty: number; avg: number }[] } {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { journal?: JournalTrade[]; paper?: { id?: string; positions?: { account?: string; symbol: string; qty: number; avg: number }[] } };
    return { trades: Array.isArray(s.journal) ? s.journal : [], positions: (s.paper?.positions ?? []).filter((p) => p && typeof p.qty === 'number').map((p) => ({ account: p.account ?? 'PAPER', symbol: p.symbol, qty: p.qty, avg: p.avg })) };
  } catch { return { trades: [], positions: [] }; }
}
const auth = new Auth(DATA, { ...(EXPOSURE.isPublic ? { locked: true, minLength: PUBLIC_MIN_PASSWORD } : {}), smokeKey: process.env.TRADEPRO_SMOKE_KEY?.trim() || null });
const audit = new AuditLog(DATA);
const passkeys = new Passkeys(auth);
// A freshly built standby has no password file yet: it starts locked (only replication and the health check
// answer) and restarts as soon as the primary's copy, including the password, arrives.
const awaitingCopy = EXPOSURE.isPublic && !auth.required && repl.peerConfigured && repl.role !== 'primary';
if (awaitingCopy) { repl.restartWhenReceived('auth.json'); console.log('[trade-pro] new standby: locked until the first copy of the data arrives from the primary'); }
if (EXPOSURE.isPublic && !auth.required && !awaitingCopy) {
  console.error('[trade-pro] Public mode needs a password before it will start. On the server run:  npm run set-password');
  process.exit(1);
}
const clients = new Map<WebSocket, { alive: boolean; authed: boolean; ip: string; token: string | null }>();
/** Close the live connections that belong to a session (sign-out, revoke, password change). */
function dropSession(key: string | null, why: string) {
  for (const [ws, c] of clients) if (key === null ? auth.required : c.token !== null && sessionKey(c.token) === key) { c.authed = false; ws.close(4401, why); }
}
const broadcast = (m: { type: string; rev?: number }) => { const s = JSON.stringify(m); for (const [ws, c] of clients) if (c.authed && ws.readyState === ws.OPEN) ws.send(s); };
// Web Push identifies this server to the push services with a URL or mailto (RFC 8292); never the user's email.
const PUSH_SUBJECT = process.env.TRADEPRO_PUSH_SUBJECT?.trim() || EXPOSURE.origins.find((o) => o.startsWith('https://')) || 'https://tradepro.invalid';
const push = new PushService(DATA, PUSH_SUBJECT);

let journalPing: NodeJS.Timeout | null = null;
const journal: JournalStore = new JournalStore(DATA, legacyState(), {
  writable: repl.writable,
  changed: () => { if (!journalPing) journalPing = setTimeout(() => { journalPing = null; broadcast({ type: 'journal.changed', rev: journal.rev }); }, 120); },
});

// ── HTTP: packaged client ────────────────────────────────────────────────────
const DIST = path.join(ROOT, 'dist');
const MIME: Record<string, string> = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
/**
 * Security headers for the app page. Everything is served from this origin. Inline styles are allowed because printable
 * pages (sandboxed srcdoc frames) use a <style> block; scripts are never inline. Pictures and audio are blob: or data:.
 */
const PAGE_HEADERS: Record<string, string> = {
  'content-security-policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "media-src 'self' blob:", "font-src 'self' data:", "connect-src 'self'",
    "frame-src 'self'", "worker-src 'self'", "manifest-src 'self'",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '),
  'permissions-policy': 'camera=(), microphone=(self), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};
async function serveStatic(url: string, res: ServerResponse) {
  if (!existsSync(path.join(DIST, 'index.html'))) return json(res, 200, { ok: true, note: 'Client not built. Run "npm run build", or use "npm run dev" and open http://localhost:5173.' });
  let rel: string;
  try { rel = path.normalize(decodeURIComponent(url)).replace(/^([/\\])+/, ''); } catch { return json(res, 400, { ok: false }); }
  let file = path.join(DIST, rel);
  if (!file.startsWith(DIST + path.sep) || !existsSync(file) || url === '/') file = path.join(DIST, 'index.html'); // SPA fallback; never serve outside dist
  try {
    const data = await fs.readFile(file);
    const html = file.endsWith('index.html');
    // Only content-hashed build files are cached forever; the service worker, manifest and icons must update.
    const hashed = rel.replace(/\\/g, '/').startsWith('assets/');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': html ? 'no-store' : hashed ? 'public, max-age=31536000, immutable' : 'no-cache', 'x-content-type-options': 'nosniff', ...(html ? PAGE_HEADERS : {}), ...(file.endsWith('sw.js') ? { 'service-worker-allowed': '/' } : {}) });
    res.end(data);
  } catch { json(res, 404, { ok: false }); }
}

// ── HTTP: health + sign-in ───────────────────────────────────────────────────
function body(req: IncomingMessage, max = 4096): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > max) { req.destroy(); resolve({ __tooLarge: true }); } });
    req.on('end', () => { try { const j = JSON.parse(raw || '{}'); resolve(j && typeof j === 'object' ? j : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
/**
 * Only Trade Pro's own pages may talk to the gateway. Browsers let any website open a WebSocket or send a
 * request to localhost, so without this check a malicious page could place orders on a connected account.
 * Host is checked too, to defeat DNS-rebinding.
 */
const LOCAL_PORTS = [PORT, 5173];
const okHosts = new Set([...LOCAL_PORTS.flatMap((p) => [`localhost:${p}`, `127.0.0.1:${p}`]), ...EXPOSURE.hosts]);
const okOrigins = new Set([...LOCAL_PORTS.flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`]), ...EXPOSURE.origins]);
function trusted(req: IncomingMessage): boolean {
  const host = String(req.headers.host ?? '').toLowerCase(), origin = req.headers.origin;
  if (!okHosts.has(host)) return false;
  return origin === undefined || okOrigins.has(origin.toLowerCase());
}
const bearer = (req: IncomingMessage) => { const h = String(req.headers.authorization ?? ''); return h.startsWith('Bearer ') ? h.slice(7) : null; };
const json = (res: ServerResponse, code: number, data: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
/** Large documents are compressed when the client accepts it. */
function bigJson(req: IncomingMessage, res: ServerResponse, text: string, etag?: string) {
  const h: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store', ...(etag ? { etag } : {}) };
  if (text.length > 4096 && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) { res.writeHead(200, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding' }); res.end(gzipSync(text, { level: 4 })); }
  else { res.writeHead(200, h); res.end(text); }
}
const metrics = new Metrics(BASE);
const http = createServer((req, res) => {
  const t0 = performance.now();
  res.once('finish', () => metrics.request(performance.now() - t0, res.statusCode));
  // A malformed request must never take the gateway down (an unhandled rejection would end the process).
  route(req, res).catch((e) => { metrics.error(); console.error('[http]', req.method, (req.url ?? '').slice(0, 120), (e as Error).message); if (!res.headersSent) json(res, 400, { ok: false, reason: 'Bad request' }); else res.end(); });
});
metrics.attach(http);
let alerter: Alerter;
try { alerter = new Alerter(BASE, notifierFrom(process.env)); }
catch (e) { console.error(`[alert] ${(e as Error).message} — phone alerts are off`); alerter = new Alerter(BASE, notifierFrom({})); }
lateAlert = (key, text) => {
  const peer = repl.status().node === 'a' ? 'server b' : 'server a', me = `server ${repl.status().node}`;
  const a = key === 'failover' ? { ...ALERTS.failover(peer, me), message: text }
    : key === 'peer-down' ? { ...ALERTS.serverDown(peer, 'no answer to replication checks'), message: text }
    : key === 'split-brain' ? ALERTS.splitBrain(text) : ALERTS.failoverBlocked(text);
  return alerter.raise([a]).then(() => undefined, () => undefined);
};
const ops = createOps({
  dataDir: BASE, rootDir: ROOT, metrics, alerter, role: () => repl.peerConfigured ? `${repl.role} (server ${repl.status().node})` : 'single server', repl: () => ({ ...repl.status(), log: repl.recentLog(12) }),
  readOnly: () => journal.readOnly, clients: () => clients.size,
  publicHost: EXPOSURE.hosts[0]?.replace(/:\d+$/, '') ?? null,
});
const READONLY_OK = new Set(['/api/login', '/api/logout', '/api/auth']);
async function replRoute(url: string, req: IncomingMessage, res: ServerResponse) {
  // Load balancer health check (Caddy): 200 only on the server that accepts writes. No details.
  if (url === '/api/repl/writable') return json(res, repl.writable ? 200 : 503, { ok: repl.writable });
  if (!repl.authorized(req.headers.authorization)) return json(res, 401, { ok: false, reason: 'replication key required' });
  if (url === '/api/repl/state' && req.method === 'GET') return json(res, 200, repl.status());
  if (url === '/api/repl/log' && req.method === 'GET') return json(res, 200, { ok: true, log: repl.recentLog(200) });
  if (req.method !== 'POST') return json(res, 405, { ok: false });
  if (url === '/api/repl/push') return json(res, 200, await repl.receive(await body(req, 70 * 1024 * 1024) as never));
  if (url === '/api/repl/role') {
    const b = await body(req, 1024);
    if (!['primary', 'standby', 'fence'].includes(String(b.role))) return json(res, 400, { ok: false, reason: 'role must be primary, standby or fence' });
    const r = await repl.setRole(b.role as 'primary' | 'standby' | 'fence');
    audit.add('repl.role', ipOf(req), { role: String(b.role), ok: r.ok });
    return json(res, r.ok ? 200 : 409, r);
  }
  return json(res, 404, { ok: false });
}
function typedTrade(b: Record<string, unknown>) {
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  if (!isSym(b.symbol)) return 'Unknown instrument';
  if (b.side !== 1 && b.side !== -1) return 'Choose long or short';
  if (!Number.isInteger(b.qty) || (b.qty as number) < 1 || (b.qty as number) > 500) return 'Contracts must be from 1 to 500';
  if (!num(b.entry) || !num(b.exit) || !num(b.entryTime) || !num(b.exitTime) || b.exitTime < b.entryTime) return 'Check the prices and times (the exit must be after the entry)';
  if (b.exitTime > Date.now() + 60_000) return 'The exit is in the future';
  if (!onGrid(b.entry) || !onGrid(b.exit)) return 'Prices must be on the 0.25 grid';
  return { account: typeof b.account === 'string' ? b.account.trim().slice(0, 40) : '', symbol: b.symbol, side: b.side as Side, qty: b.qty as number, entry: b.entry, exit: b.exit, entryTime: b.entryTime, exitTime: b.exitTime, commission: num(b.commission) && b.commission >= 0 ? b.commission : null, simulated: b.simulated === true };
}
async function journalRoute(url: string, req: IncomingMessage, res: ServerResponse) {
  if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in to Trade Pro first' });
  const q = new URL(req.url ?? '', 'http://x').searchParams, p = url.slice('/api/journal'.length);
  if (req.method === 'GET') {
    if (p === '') {
      const at = Number(q.get('at')), asOf = q.has('at') && Number.isFinite(at) ? at : null;
      const etag = `"${BOOT}-${journal.rev}-${asOf ?? ''}"`;
      if (asOf === null && req.headers['if-none-match'] === etag && !journal.busy) { res.writeHead(304, { etag }); return void res.end(); }
      return bigJson(req, res, JSON.stringify(journal.view(asOf)), etag);
    }
    if (p === '/trade') {
      const t = journal.find((q.get('id') ?? '').slice(0, 200));
      if (!t) return json(res, 404, { ok: false, reason: 'Trade not found' });
      const s = journal.barStore(), src = s.source(t.symbol, t.tradingDate);
      if (q.has('blind')) return json(res, 200, { ok: true, ...blindView(t, journal.doc, s) });
      return bigJson(req, res, JSON.stringify({ ok: true, bars: src ? s.around(src.sym, t.tradingDate) : [], source: src, context: s.context(t), history: journal.historyOf(t), fills: journal.fillsOf(t) }));
    }
    if (p === '/day') {
      const sym = q.get('symbol'), date = q.get('date') ?? '';
      if (!isSym(sym) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { ok: false, reason: 'Which day?' });
      const s = journal.barStore(), src = s.source(sym, date);
      return bigJson(req, res, JSON.stringify({ ok: true, source: src, bars: src ? s.around(src.sym, date) : [] }));
    }
    if (p === '/history') return json(res, 200, { ok: true, entries: journal.history((q.get('subject') ?? '').slice(0, 200)) });
    if (p === '/media') {
      const m = journal.media.items[q.get('id') ?? ''];
      if (!m) return json(res, 404, { ok: false, reason: 'Not found' });
      res.writeHead(200, { 'content-type': m.mime, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline', 'content-security-policy': "default-src 'none'; sandbox" });
      return void res.end(Buffer.from(m.data, 'base64'));
    }
    if (p === '/backup') return bigJson(req, res, JSON.stringify(journal.backupDoc()));
    if (p === '/ledger') return json(res, 200, { ok: true, compared: journal.compared() });
    if (p === '/coach/model') return json(res, 200, { ok: true, model: await localModel() });
    return json(res, 404, { ok: false });
  }
  if (req.method !== 'POST') return json(res, 405, { ok: false });
  if (p === '/restore') {
    const b = await body(req, 200_000_000), mode = b.mode === 'merge' ? 'merge' : 'replace';
    const r = await journal.restore(b.backup, mode, b.commit === true);
    if (b.commit === true) audit.add('journal.restore', ipOf(req), { mode, ok: r.ok, snapshot: (r as { snapshot?: string }).snapshot ?? null });
    return json(res, 200, r);
  }
  if (p === '/import' || p === '/bars') {
    const b = await body(req, 24_000_000);
    if (typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { ok: false, reason: 'The file is empty.' });
    const tz = typeof b.tz === 'string' ? b.tz : 'America/New_York', file = typeof b.file === 'string' ? b.file.slice(0, 120) : 'pasted text';
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return json(res, 400, { ok: false, reason: `Unknown timezone “${tz.slice(0, 60)}”` }); }
    if (b.commit === true && journal.readOnly) return json(res, 409, { ok: false, reason: journal.problem });
    if (p === '/bars') return json(res, 200, await journal.importBars(b.text, { tz, symbol: isSym(b.symbol) ? b.symbol : undefined, file }, b.commit === true));
    const mapping = b.mapping && typeof b.mapping === 'object' ? Object.fromEntries(Object.entries(b.mapping as Record<string, unknown>).filter(([k, v]) => k.length < 30 && typeof v === 'string').map(([k, v]) => [k, (v as string).slice(0, 120)]).slice(0, 30)) : undefined;
    // A broker's fills file compared with the journal, fill by fill: read only.
    if (b.reconcile === true) return json(res, 200, { ok: true, ...journal.reconcile(b.text, { preset: typeof b.preset === 'string' ? b.preset.slice(0, 40) : 'auto', mapping, tz, account: typeof b.account === 'string' ? b.account.trim().slice(0, 60) : undefined }) });
    const r = await journal.importCsv(b.text, {
      preset: typeof b.preset === 'string' ? b.preset.slice(0, 40) : 'auto', mapping, tz, dateOrder: b.dateOrder === 'mdy' || b.dateOrder === 'dmy' ? b.dateOrder : 'auto',
      account: typeof b.account === 'string' ? b.account.trim().slice(0, 60) : undefined, simulated: b.simulated === true, keepLikelyRecorded: b.keepLikelyRecorded === true, file,
    }, b.commit === true);
    if (b.commit === true) audit.add('journal.import', ipOf(req), { file: file.slice(0, 80), fills: r.plan.newFills });
    return json(res, 200, { ok: true, ...r });
  }
  const b = await body(req, 9_000_000);
  if (b.__tooLarge) return json(res, 413, { ok: false, reason: 'That is too large to save.' });
  if (journal.readOnly) return json(res, 409, { ok: false, reason: journal.problem });
  if (p === '/entries') {
    if (!Array.isArray(b.entries) || b.entries.length > 500) return json(res, 400, { ok: false, reason: 'Expected a list of entries.' });
    const good: NewEntry[] = [], refused: { i: number; reason: string }[] = [];
    b.entries.forEach((x, i) => { const r = checkEntry(x); if (typeof r === 'string') refused.push({ i, reason: r }); else { const why = journal.refuses(r, Date.now()); if (why) refused.push({ i, reason: why }); else good.push(r); } });
    journal.testify(good);
    // "Saved" means on disk.
    await journal.flush();
    return json(res, 200, { ok: refused.length === 0, saved: good.length, refused, rev: journal.rev, at: Date.now() });
  }
  if (p === '/ledger') {
    const keys = Array.isArray(b.keys) ? b.keys.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 200).slice(0, 5000) : [];
    return json(res, 200, { ok: true, count: journal.countComparisons(keys) });
  }
  if (p === '/coach/rephrase') return json(res, 200, await rephrase(String(b.text ?? '').slice(0, 8000)));
  if (p === '/import/undo') { const id = String(b.id ?? '').slice(0, 80); audit.add('journal.import.undo', ipOf(req), { id }); return json(res, 200, await journal.undoImport(id)); }
  if (p === '/typed') { const m = typedTrade(b); if (typeof m === 'string') return json(res, 400, { ok: false, reason: m }); const id = journal.addTyped(m, Date.now()); await journal.flush(); return json(res, 200, { ok: true, id }); }
  if (p === '/void') { const r = journal.setVoid(String(b.id ?? '').slice(0, 200), b.off !== false, typeof b.reason === 'string' ? b.reason : ''); await journal.flush(); return json(res, 200, r); }
  if (p === '/media') { const r = journal.addMedia(String(b.mime ?? ''), String(b.name ?? ''), String(b.data ?? '')); await journal.flush(); return json(res, 200, r); }
  return json(res, 404, { ok: false });
}
const BOOT = Math.random().toString(36).slice(2, 8);
async function route(req: IncomingMessage, res: ServerResponse) {
  const url = (req.url ?? '/').split('?')[0];
  // Server-to-server replication: authenticated by the shared replication key, so it is reachable through
  // either server's own name (the browser Host/Origin checks below are for browser requests).
  if (url.startsWith('/api/repl/')) return replRoute(url, req, res);
  if (awaitingCopy && url !== '/api/health' && url !== '/api/status') return json(res, 503, { ok: false, reason: 'This server was just built and is waiting for its first copy of the data from the primary.' });
  if (url.startsWith('/api/')) {
    if (!trusted(req)) return json(res, 403, { ok: false, reason: 'Forbidden origin' });
    // JSON-only POSTs: a plain HTML form on another site cannot send this content type without a CORS preflight, which is never granted.
    if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { ok: false, reason: 'JSON required' });
    if (req.method === 'POST' && url !== '/api/logout' && auth.readOnly(bearer(req))) return json(res, 403, { ok: false, reason: 'Read-only smoke-test session' });
    // Single-writer rule: only the primary accepts anything that changes state. Sign-in is allowed everywhere.
    if (req.method === 'POST' && !repl.writable && !READONLY_OK.has(url) && !url.startsWith('/api/passkey/login')) return json(res, 503, { ok: false, standby: true, reason: 'This server is the standby (read-only). Retry in a few seconds.' });
  }
  if (url === '/api/journal' || url.startsWith('/api/journal/')) return journalRoute(url, req, res);
  if (url.startsWith('/api/security') || url.startsWith('/api/passkey') || url === '/api/login' || url === '/api/logout' || url === '/api/password' || url === '/api/auth') return securityRoute(url, req, res);
  if (url.startsWith('/api/push')) {
    if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in first' });
    if (url === '/api/push' && req.method === 'GET') return json(res, 200, { ok: true, publicKey: push.publicKey, devices: push.list() });
    if (req.method !== 'POST') return json(res, 405, { ok: false });
    const b = await body(req, 64 * 1024);
    if (url === '/api/push/subscribe') {
      const sub = sanitizeSub(b.subscription, typeof b.device === 'string' ? b.device : 'Unknown device', Date.now());
      if (typeof sub === 'string') return json(res, 400, { ok: false, reason: sub });
      await push.add(sub);
      audit.add('push.subscribe', ipOf(req), { device: sub.device, service: new URL(sub.endpoint).hostname });
      return json(res, 200, { ok: true, id: idOf(sub.endpoint), devices: push.list() });
    }
    if (url === '/api/push/remove') {
      const id = typeof b.id === 'string' ? b.id.slice(0, 1000) : '';
      const removed = await push.remove(id);
      if (removed) audit.add('push.remove', ipOf(req), {});
      return json(res, 200, { ok: true, removed, devices: push.list() });
    }
    if (url === '/api/push/test') {
      const r = await push.send({ kind: 'test', title: 'Trade Pro test notification', body: 'Push notifications reach this device, even with Trade Pro closed.', tag: 'test' });
      return json(res, 200, { ok: r.sent > 0, ...r, devices: push.list(), reason: r.capped ? 'Hourly push limit reached' : r.sent ? undefined : 'No device accepted the message' });
    }
    return json(res, 404, { ok: false });
  }
  if (url === '/status' && req.method === 'GET') { const doc = await ops.status(); res.writeHead(200, STATUS_HEADERS); return void res.end(statusHtml(doc)); }
  if (url === '/api/status' && req.method === 'GET') return json(res, 200, await ops.status());
  if (url === '/api/admin' && req.method === 'GET') { if (!auth.valid(bearer(req))) return json(res, 401, { ok: false, reason: 'Sign in first' }); return json(res, 200, await ops.admin()); }
  if (url === '/api/health') return json(res, 200, (EXPOSURE.isPublic || auth.required) && !auth.valid(bearer(req)) ? { ok: true } : { ok: true, clients: clients.size, readOnly: journal.readOnly });
  if (url.startsWith('/api/') || (req.method !== 'GET' && req.method !== 'HEAD')) return json(res, 404, { ok: false, reason: 'Not found' });
  return serveStatic(url, res);
}
// ── Sign-in, sessions, two-factor, passkeys, audit log ─────────────────────
const ipOf = (req: IncomingMessage) => clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], EXPOSURE.trustProxy);
/** Relying party for passkeys: the trusted host the page came from. WebAuthn needs a domain name (or localhost), not an IP. */
function siteOf(req: IncomingMessage): { rpID: string; origin: string } | string {
  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (!okOrigins.has(origin)) return 'Unknown origin';
  const rpID = new URL(origin).hostname;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rpID) || rpID.includes(':')) return 'Passkeys need a name, not an IP address — open Trade Pro at http://localhost:' + PORT + ' or at its web address';
  return { rpID, origin };
}
async function securityRoute(url: string, req: IncomingMessage, res: ServerResponse) {
  const ip = ipOf(req), ua = String(req.headers['user-agent'] ?? '').slice(0, 300);
  if (url === '/api/auth' && req.method === 'GET') return json(res, 200, { required: auth.required, public: EXPOSURE.isPublic, minLength: auth.minLength, passkeys: auth.passkeys.length > 0 });
  if (req.method !== 'POST' && url !== '/api/security') return json(res, 404, { ok: false });
  if (url === '/api/login') {
    const b = await body(req);
    const r = typeof b.smoke === 'string' ? auth.smokeLogin(b.smoke, ip, ua) : auth.login(b.password, ip, { code: b.code, ua });
    if (r.ok) audit.add('signin.ok', ip, { method: r.method ?? 'password', device: auth.session(r.token)?.device ?? '' });
    else if (r.need && !b.code) audit.add('signin.password-ok-code-needed', ip);
    else audit.add('signin.fail', ip, { reason: r.reason ?? '' });
    return json(res, r.ok ? 200 : 401, r);
  }
  if (url === '/api/passkey/login/options') {
    if (!auth.required || !auth.passkeys.length) return json(res, 400, { ok: false, reason: 'No passkeys are set up' });
    if (auth.limited(ip)) return json(res, 429, { ok: false, reason: 'Too many attempts — wait a minute' });
    const site = siteOf(req); if (typeof site === 'string') return json(res, 400, { ok: false, reason: site });
    return json(res, 200, { ok: true, ...(await passkeys.loginOptions(site)) });
  }
  if (url === '/api/passkey/login/verify') {
    if (auth.limited(ip)) return json(res, 429, { ok: false, reason: 'Too many attempts — wait a minute' });
    const b = await body(req, 64_000);
    const v = await passkeys.loginVerify(b.challengeId, b.response);
    if (!v.ok) { auth.noteFail(ip); audit.add('signin.fail', ip, { method: 'passkey', reason: v.reason ?? '' }); return json(res, 401, v); }
    const token = auth.issue('passkey', ip, ua);
    audit.add('signin.ok', ip, { method: 'passkey', passkey: auth.passkeys.find((p) => p.id === v.credentialId)?.name ?? '', device: auth.session(token)?.device ?? '' });
    return json(res, 200, { ok: true, token });
  }
  // Everything below needs a signed-in session (or no password at all, in local mode).
  const token = bearer(req);
  if (!auth.valid(token, ip)) return json(res, 401, { ok: false, reason: 'Sign in to Trade Pro first' });
  const me = auth.session(token);
  if (url === '/api/logout') { audit.add('signout', ip, { session: me?.id ?? null }); auth.logout(token); dropSession(token ? sessionKey(token) : null, 'signed out'); return json(res, 200, { ok: true }); }
  if (url === '/api/password') {
    const b = await body(req);
    const r = auth.setPassword(b.current, b.next, ip, ua);
    audit.add(r.ok ? (b.next === '' ? 'password.removed' : 'password.changed') : 'password.change-failed', ip);
    if (r.ok) dropSession(null, 'password changed');
    return json(res, r.ok ? 200 : 400, r);
  }
  if (url === '/api/security' && req.method === 'GET') {
    const v = audit.verify();
    return json(res, 200, {
      ok: true, required: auth.required, public: EXPOSURE.isPublic,
      sessions: auth.listSessions().map((s) => ({ ...s, current: s.id === me?.id })),
      totp: auth.totpEnabled, recoveryLeft: auth.recoveryLeft,
      passkeys: auth.passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsed: p.lastUsed, backedUp: p.backedUp })),
      audit: { ok: v.ok, count: v.count, problem: v.problem, recent: audit.recent(60) },
    });
  }
  if (!auth.required) return json(res, 400, { ok: false, reason: 'Set a password first — two-factor and passkeys add to a password, they do not replace having one' });
  const b = await body(req, 64_000);
  if (url === '/api/security/sessions/revoke') {
    const id = typeof b.id === 'string' ? b.id : '';
    const t = auth.revoke(id);
    if (!t) return json(res, 404, { ok: false, reason: 'Session not found' });
    audit.add('session.revoked', ip, { session: id, own: id === me?.id });
    dropSession(t, 'signed out from another device');
    return json(res, 200, { ok: true });
  }
  if (url === '/api/security/totp/begin') {
    const t = auth.totpBegin();
    return json(res, 200, { ok: true, secret: t.secret, uri: t.uri, qr: await QRCode.toString(t.uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } }) });
  }
  if (url === '/api/security/totp/enable') { const r = auth.totpEnable(b.code); if (r.ok) audit.add('2fa.enabled', ip); return json(res, r.ok ? 200 : 400, r); }
  if (url === '/api/security/totp/disable') { const r = auth.totpDisable(b.password, b.code); audit.add(r.ok ? '2fa.disabled' : '2fa.disable-failed', ip); return json(res, r.ok ? 200 : 400, r); }
  if (url === '/api/security/recovery') { const r = auth.regenerateRecovery(b.password); if (r.ok) audit.add('2fa.recovery-regenerated', ip); return json(res, r.ok ? 200 : 400, r); }
  if (url === '/api/passkey/register/options') {
    const site = siteOf(req); if (typeof site === 'string') return json(res, 400, { ok: false, reason: site });
    return json(res, 200, { ok: true, ...(await passkeys.registerOptions(site)) });
  }
  if (url === '/api/passkey/register/verify') {
    const r = await passkeys.registerVerify(b.challengeId, b.response, b.name);
    if (r.ok) audit.add('passkey.added', ip, { name: auth.passkeys.find((p) => p.id === r.id)?.name ?? '' });
    return json(res, r.ok ? 200 : 400, r);
  }
  if (url === '/api/passkey/remove') {
    if (!auth.checkPassword(b.password)) return json(res, 400, { ok: false, reason: 'Password is incorrect' });
    const name = auth.passkeys.find((p) => p.id === b.id)?.name ?? '';
    const ok = typeof b.id === 'string' && auth.removePasskey(b.id);
    if (ok) audit.add('passkey.removed', ip, { name });
    return json(res, ok ? 200 : 404, ok ? { ok } : { ok, reason: 'Passkey not found' });
  }
  return json(res, 404, { ok: false });
}

// The socket only says that the journal changed; everything else is HTTP.
const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 4096, verifyClient: ({ req }: { req: IncomingMessage }) => !awaitingCopy && trusted(req) });
wss.on('connection', (ws, req) => {
  const c = { alive: true, authed: !auth.required, ip: ipOf(req), token: null as string | null };
  clients.set(ws, c);
  const welcome = () => ws.send(JSON.stringify({ type: 'welcome', rev: journal.rev }));
  if (c.authed) welcome(); else setTimeout(() => { if (!c.authed) ws.close(4401, 'auth required'); }, 5000);
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', (raw) => {
    let m: { type?: unknown; token?: unknown } | null = null;
    try { m = JSON.parse(String(raw)) as { type?: unknown; token?: unknown }; } catch { return; }
    if (!c.authed && m?.type === 'auth' && typeof m.token === 'string' && auth.valid(m.token, c.ip)) { c.authed = true; c.token = m.token; welcome(); }
    else if (!c.authed) ws.close(4401, 'auth required');
    else if (m?.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
  });
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

// Review reminders: at most one of each kind per day, only from the primary, never with money in them.
const REMIND_FILE = path.join(DATA, 'reminders.json');
let reminded: Record<string, string> = {};
try { reminded = JSON.parse(readFileSync(REMIND_FILE, 'utf8')) as Record<string, string>; } catch { /* none yet */ }
async function remind(now = Date.now()) {
  if (!repl.writable || journal.readOnly) return;
  const c = journal.trades(), due = dueReminders({ now, settings: settingsOf(c.notes).reminders, notes: c.notes, trades: c.trades, sent: reminded });
  for (const d of due) {
    reminded[d.kind] = d.day;
    await push.send({ kind: 'reminder', title: d.title, body: d.body, tag: d.kind, url: d.url });
  }
  if (due.length) { await fs.writeFile(REMIND_FILE + '.tmp', JSON.stringify(reminded)); await fs.rename(REMIND_FILE + '.tmp', REMIND_FILE); }
}

http.listen(PORT, EXPOSURE.host, () => console.log(`[trade-pro] listening on ${EXPOSURE.host}:${PORT}${auth.required ? ' (password protected)' : ''}${EXPOSURE.origins.length ? ` · public at ${EXPOSURE.origins.join(', ')}` : ''}`));
ops.start();
repl.start();
setInterval(() => {
  for (const [ws, c] of clients) {
    // A session can end while its socket is open (expiry, revoke).
    if (c.authed && auth.required && !auth.valid(c.token, c.ip)) { c.authed = false; ws.close(4401, 'session ended'); continue; }
    if (!c.alive) { ws.terminate(); clients.delete(ws); } else { c.alive = false; ws.ping(); }
  }
}, 15_000);
setInterval(() => void remind().catch((e) => console.error('[remind]', e)), 60_000);
setInterval(() => { if (repl.writable) void journal.backup(); }, 6 * 3_600_000);
journalFlush = () => journal.flush();
if (process.env.TRADEPRO_WATCH && repl.role === 'primary') startWatch({
  dir: path.resolve(process.env.TRADEPRO_WATCH), dataDir: DATA, tz: process.env.TRADEPRO_WATCH_TZ || 'America/New_York', isPublic: EXPOSURE.isPublic, log: (x) => console.log(x),
  importText: async (text, file) => { const r = await journal.importCsv(text, { preset: 'auto', tz: process.env.TRADEPRO_WATCH_TZ || 'America/New_York', file }, true); audit.add('journal.import', 'watch', { file: file.slice(0, 80), fills: r.plan.newFills }); return { fills: r.plan.newFills, reason: r.plan.newFills ? undefined : r.plan.warnings[0] ?? 'nothing new' }; },
});
socketsClose = () => { for (const ws of clients.keys()) ws.close(1012, 'server switching'); };
let stopping = false;
const shutdown = () => {
  if (stopping) return; stopping = true;
  // Save the journal and hand the newest copy to the standby before exiting (bounded: a few seconds).
  // In two-server mode a stopped primary hands over first (planned switchover), so stopping it for maintenance
  // costs users seconds, not the 2-minute failover wait. If the standby cannot take over, the newest copy is
  // still sent before exiting.
  void (async () => {
    try {
      await journal.flush();
      const handed = repl.role === 'primary' && repl.peerConfigured
        ? await Promise.race([repl.switchover(), new Promise<{ ok: boolean }>((r) => setTimeout(() => r({ ok: false }), 25_000))]) : { ok: false };
      if (!handed.ok) await repl.flushBeforeExit();
    } catch { /* exit anyway */ }
    process.exit(0);
  })();
};
// Windows has no catchable SIGTERM: the supervisor asks for a graceful stop over its IPC channel instead.
process.on('message', (m) => { if (m === 'shutdown') shutdown(); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
