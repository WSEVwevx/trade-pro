/** Rule 1: no orders. Source, HTTP and WebSocket surface, dependencies, built bundle and permissions are scanned. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ROOT, clean, server, tmp, type Srv } from './rig';

const walk = (d: string): string[] => readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const files = [...['server', 'shared', 'src', 'public', 'scripts'].filter((d) => { try { return statSync(path.join(ROOT, d)).isDirectory(); } catch { return false; } }).flatMap(walk), 'index.html'].filter((f) => /\.(ts|tsx|js|mjs|html|json|webmanifest)$/.test(f));
const text = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');

/** Things that send, stage, change, simulate or cancel an order, or connect to something that can. */
const BANNED: [string, RegExp][] = [
  ['order message', /\border\.(place|cancel|cancelAll|modify|result|submit)\b/],
  ['position message', /\bposition\.(close|reverse|flatten)\b/],
  ['order function', /\b(place|submit|send|cancel|modify|stage|route|amend)(Bracket)?Orders?\b/i],
  ['flatten or liquidate', /\b(flattenAll|liquidatePosition|closePosition|reversePosition)\b/i],
  ['broker or feed class', /\b(PaperBroker|MarketHub|UnconfiguredLiveBroker|SimulatedProvider|YahooProvider|TradovateSession)\b/],
  ['broker host', /(tradovateapi\.com|rithmic\.com|cqg\.com|interactivebrokers|ibkr\.com|api\.tradestation|topstepx|projectx)/i],
  ['market data host', /(query\d\.finance\.yahoo|finance\.yahoo\.com\/v|tradingview\.com|tradingview-widget)/i],
  ['order endpoint', /\/v\d\/orders?\b|\/order\/(place|cancel|liquidate)/i],
  ['order button', />\s*(Buy|Sell|Flatten|Reverse|Place order|Submit order)\b[^<]{0,12}</],
  ['payment permission', /payment=\(self|PaymentRequest\(/],
];
/** The scanner's own list lives in this test only. Import presets describe files other programs wrote. */
const scan = (name: string, s: string) => BANNED.filter(([, re]) => re.test(s)).map(([why]) => `${name}: ${why}`);

describe('no orders', () => {
  it('source has no way to send, stage, change or simulate an order', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files.flatMap((f) => scan(f, text(f)))).toEqual([]);
  });
  it('the scanner catches what it is meant to catch', () => {
    for (const bad of ["case 'order.place':", 'await placeOrder(x)', 'broker.cancelOrders()', 'new PaperBroker()', 'https://live.tradovateapi.com/v1/order/placeorder', '<button>Buy 1</button>', '<b>Flatten</b>'])
      expect(scan('x', bad), bad).not.toEqual([]);
  });
  it('only listed packages are installed', () => {
    const p = JSON.parse(text('package.json')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    const ok = /^(@fontsource(-variable)?\/[a-z0-9-]+|@simplewebauthn\/(browser|server)|age-encryption|qrcode|react|react-dom|tsx|web-push|ws|zustand|@playwright\/test|@axe-core\/playwright|@types\/[a-z-]+|@vitejs\/plugin-react|typescript|vite|vitest|knip)$/;
    expect(Object.keys({ ...p.dependencies, ...p.devDependencies }).filter((n) => !ok.test(n))).toEqual([]);
  });
  it('the HTTP surface is exactly this list', () => {
    const s = text('server/index.ts');
    const urls = [...s.matchAll(/(?:url === |url\.startsWith\()'(\/[^']*)'/g)].map((m) => m[1]), subs = [...s.matchAll(/\bp === '(\/[^']*)'/g)].map((m) => '/api/journal' + m[1]);
    expect([...new Set([...urls, ...subs])].sort()).toEqual([
      '/', '/api/', '/api/admin', '/api/auth', '/api/health', '/api/journal', '/api/journal/', '/api/journal/backup', '/api/journal/bars', '/api/journal/coach/model', '/api/journal/coach/rephrase', '/api/journal/day', '/api/journal/entries', '/api/journal/history',
      '/api/journal/import', '/api/journal/import/undo', '/api/journal/ledger', '/api/journal/media', '/api/journal/restore', '/api/journal/trade', '/api/journal/typed', '/api/journal/void',
      '/api/login', '/api/logout', '/api/passkey', '/api/passkey/login', '/api/passkey/login/options', '/api/passkey/login/verify', '/api/passkey/register/options', '/api/passkey/register/verify', '/api/passkey/remove', '/api/password',
      '/api/push', '/api/push/remove', '/api/push/subscribe', '/api/push/test', '/api/repl/', '/api/repl/log', '/api/repl/push', '/api/repl/role', '/api/repl/state', '/api/repl/writable',
      '/api/security', '/api/security/recovery', '/api/security/sessions/revoke', '/api/security/totp/begin', '/api/security/totp/disable', '/api/security/totp/enable', '/api/status', '/status',
    ].filter((x) => [...urls, ...subs].includes(x) || x !== '/'));
  });
  it('the app and its permissions ask for nothing that trades or pays', () => {
    expect(text('server/index.ts')).toMatch(/payment=\(\)/);
    expect(text('server/index.ts')).toMatch(/connect-src 'self'"/);
    expect(text('public/manifest.webmanifest')).not.toMatch(/"permissions"|payment/);
    const sw = text('public/sw.js');
    expect([...sw.matchAll(/action/gi)].length).toBe(0); // no buttons on notifications
  });
  it('the built bundle contains none of it and calls no other site', async () => {
    const out = tmp('tp-dist-');
    await build({ root: ROOT, mode: 'production', logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' }, build: { outDir: out, emptyOutDir: true } });
    const js = readdirSync(path.join(out, 'assets')).filter((f) => /\.(js|css)$/.test(f)).map((f) => [f, readFileSync(path.join(out, 'assets', f), 'utf8')] as const);
    clean(out);
    expect(js.length).toBeGreaterThan(0);
    expect(js.flatMap(([f, s]) => scan(f, s))).toEqual([]);
    // React and the fonts mention these in text; none is ever requested.
    const hosts = new Set(js.flatMap(([, s]) => [...s.matchAll(/(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase())));
    expect([...hosts].filter((h) => !['react.dev', 'reactjs.org', 'www.w3.org', 'fb.me'].includes(h))).toEqual([]);
  }, 60_000);
});

describe('no orders, at run time', () => {
  let s: Srv;
  beforeAll(async () => { s = await server(); }, 30_000);
  afterAll(async () => { await s.stop(); clean(s.dir); });
  it('old trading routes are gone', async () => {
    for (const p of ['/api/tradovate/connect', '/api/orders', '/api/order/place', '/api/alerts', '/api/feed', '/api/coach/run']) { const r = await s.post(p, {}); expect([404, 200].includes(r.status) && r.body.ok !== true, `${p} ${r.status}`).toBe(true); }
  });
  it('the socket answers nothing but a ping', async () => {
    const got: string[] = [];
    await new Promise<void>((res, rej) => {
      const ws = new WebSocket(s.base.replace('http', 'ws') + '/ws');
      ws.on('error', rej);
      ws.on('message', (m) => got.push((JSON.parse(String(m)) as { type: string }).type));
      ws.on('open', () => {
        for (const type of ['order.place', 'order.cancel', 'position.close', 'risk.set', 'feed.set', 'sub', 'history', 'ping']) ws.send(JSON.stringify({ type, order: { account: 'PAPER-001', symbol: 'NQ', side: 1, qty: 1, type: 'market' } }));
        setTimeout(() => { ws.close(); res(); }, 700);
      });
    });
    expect(got).toEqual(['welcome', 'pong']);
    const v = (await (await s.get('/api/journal')).json()) as { trades: unknown[] };
    expect(v.trades).toEqual([]);
  });
});
