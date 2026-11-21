/**
 * Automated security check against a running Trade Pro:  npm run security-check -- <base URL>
 *   e.g.  npm run security-check -- https://mytrades.duckdns.org     or     http://localhost:8787
 *
 * Checks, without credentials: security headers, every protected endpoint refusing anonymous and forged
 * tokens, origin/host checks (CSRF, DNS rebinding), the WebSocket refusing strangers, path traversal and
 * malformed requests, sign-in rate limiting, TLS version and certificate (https), and which common TCP
 * ports are open (remote hosts only). Prints a Markdown report; exit code 1 if anything failed.
 * Only point it at your own server.
 */
import net from 'node:net';
import tls from 'node:tls';
import { createRequire } from 'node:module';

const WebSocket = createRequire(import.meta.url)('ws') as typeof import('ws').default;
const base = (process.argv[2] ?? '').replace(/\/$/, '');
if (!/^https?:\/\//.test(base)) { console.error('Use: npm run security-check -- <https://your.address | http://localhost:8787>'); process.exit(2); }
const u = new URL(base);
const origin = u.origin;
const rows: { area: string; check: string; ok: boolean | null; got: string }[] = [];
const add = (area: string, check: string, ok: boolean | null, got: string) => rows.push({ area, check, ok, got });
const req = (p: string, init: RequestInit & { headers?: Record<string, string> } = {}) => fetch(base + p, { redirect: 'manual', ...init, headers: { origin, ...(init.headers ?? {}) } });

async function headers() {
  const r = await req('/');
  const h = (k: string) => r.headers.get(k) ?? '';
  const csp = h('content-security-policy');
  add('Headers', 'Content-Security-Policy present', !!csp, csp ? csp.slice(0, 60) + '…' : 'missing');
  for (const d of ["object-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "default-src 'self'"]) add('Headers', `CSP has ${d}`, csp.includes(d), csp.includes(d) ? 'yes' : 'no');
  add('Headers', "CSP has no 'unsafe-eval' and no inline scripts", !/unsafe-eval/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), /unsafe-eval|script-src[^;]*unsafe-inline/.test(csp) ? 'found' : 'none');
  add('Headers', 'X-Content-Type-Options: nosniff', h('x-content-type-options') === 'nosniff', h('x-content-type-options') || 'missing');
  add('Headers', 'Referrer-Policy: no-referrer', h('referrer-policy') === 'no-referrer', h('referrer-policy') || 'missing');
  add('Headers', 'Permissions-Policy blocks camera/mic/location', /camera=\(\)/.test(h('permissions-policy')) && /microphone=\(\)/.test(h('permissions-policy')) && /geolocation=\(\)/.test(h('permissions-policy')), h('permissions-policy') ? 'set' : 'missing');
  if (u.protocol === 'https:') {
    add('Headers', 'Strict-Transport-Security ≥ 180 days', Number(/max-age=(\d+)/.exec(h('strict-transport-security'))?.[1] ?? 0) >= 15_552_000, h('strict-transport-security') || 'missing');
    add('Headers', 'Server software not advertised', !h('server'), h('server') || 'hidden');
    const plain = await fetch(`http://${u.host}/`, { redirect: 'manual' }).catch(() => null);
    add('TLS', 'Plain http redirects to https', !!plain && plain.status >= 300 && plain.status < 400 && (plain.headers.get('location') ?? '').startsWith('https://'), plain ? `${plain.status} → ${plain.headers.get('location') ?? ''}` : 'port 80 closed');
  }
}

async function auth() {
  const probes: [string, string][] = [
    ['GET', '/api/journal'], ['GET', '/api/journal/backup'], ['POST', '/api/journal/restore'], ['POST', '/api/journal/import'], ['POST', '/api/journal/annotate'],
    ['GET', '/api/tradovate'], ['POST', '/api/tradovate/connect'], ['GET', '/api/coach/status'], ['POST', '/api/coach/settings'],
    ['GET', '/api/security'], ['POST', '/api/security/sessions/revoke'], ['POST', '/api/security/totp/begin'], ['POST', '/api/passkey/register/options'], ['POST', '/api/logout'], ['GET', '/api/admin'], ['GET', '/api/alerts'], ['POST', '/api/alerts'], ['GET', '/api/push'], ['POST', '/api/push/subscribe'], ['POST', '/api/push/test'],
  ];
  const a = await (await req('/api/auth')).json() as { required: boolean };
  if (!a.required) { add('Access', 'A password is set', null, 'no password — local-only mode, access checks skipped'); return; }
  let refused = 0, forgedRefused = 0;
  const leaks: string[] = [];
  for (const [m, p] of probes) {
    const init = { method: m, headers: { 'content-type': 'application/json' }, body: m === 'POST' ? '{}' : undefined };
    const anon = await req(p, init);
    if (anon.status === 401 || anon.status === 403) refused++; else leaks.push(`${m} ${p} → ${anon.status}`);
    const forged = await req(p, { ...init, headers: { ...init.headers, authorization: 'Bearer ' + 'a'.repeat(64) } });
    if (forged.status === 401 || forged.status === 403) forgedRefused++; else leaks.push(`${m} ${p} (forged) → ${forged.status}`);
  }
  add('Access', `${probes.length} protected endpoints refuse anonymous requests`, refused === probes.length, `${refused}/${probes.length}${leaks.length ? ' · ' + leaks.slice(0, 3).join(', ') : ''}`);
  add('Access', `…and refuse a forged session token`, forgedRefused === probes.length, `${forgedRefused}/${probes.length}`);
  const h = await (await req('/api/health')).json() as Record<string, unknown>;
  add('Access', 'Health check reveals nothing to strangers', Object.keys(h).length === 1, JSON.stringify(h).slice(0, 60));
  const st = await req('/api/status');
  const body = st.ok ? await st.text() : '';
  const keys = st.ok ? Object.keys(JSON.parse(body) as object).sort().join(',') : '';
  const expected = 'backup,cert,deploy,feed,generatedAt,overall,problems,responseMs,server';
  add('Access', 'Public status shows only whitelisted fields', st.ok && keys === expected && !/clients|"ip"|account|journal|token/i.test(body), st.ok ? keys.slice(0, 60) : `HTTP ${st.status}`);
}

async function origins() {
  const evil = await fetch(base + '/api/auth', { headers: { origin: 'https://evil.example' } });
  add('Origin', 'Another website is refused (CSRF)', evil.status === 403, String(evil.status));
  const form = await req('/api/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=x' });
  add('Origin', 'Form posts (no JSON) are refused', form.status === 415, String(form.status));
  if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
    const reb = await new Promise<number>((res) => { const r = net.connect(Number(u.port || 80), u.hostname, () => r.write(`GET /api/auth HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`)); let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(Number(s.split(' ')[1]))); r.on('error', () => res(0)); });
    add('Origin', 'Unknown Host header refused (DNS rebinding)', reb === 403, String(reb));
  }
}

function ws(o: string, auth?: string): Promise<string> {
  return new Promise((res) => {
    const w = new WebSocket(base.replace(/^http/, 'ws') + '/ws', { origin: o });
    const msgs: string[] = [];
    w.on('open', () => { if (auth) w.send(JSON.stringify({ type: 'auth', token: auth })); });
    w.on('message', (m) => msgs.push(JSON.parse(String(m)).type));
    w.on('unexpected-response', (_q, r) => res(`rejected ${r.statusCode}`));
    w.on('close', (c) => res(`closed ${c}${msgs.length ? ` after ${msgs.join(',')}` : ''}`));
    w.on('error', () => res('error'));
    setTimeout(() => { w.terminate(); res(`still open, got ${msgs.join(',') || 'nothing'}`); }, 7000);
  });
}
async function websocket() {
  const a = await (await req('/api/auth')).json() as { required: boolean };
  const evil = await ws('https://evil.example');
  add('WebSocket', 'Another website cannot connect', /^rejected/.test(evil), evil);
  if (!a.required) return;
  const anon = await ws(origin);
  add('WebSocket', 'No data before sign-in; dropped after 5 s', /^closed 4401$/.test(anon), anon);
  const forged = await ws(origin, 'f'.repeat(64));
  add('WebSocket', 'Forged token is dropped', /^closed 4401$/.test(forged), forged);
}

async function robustness() {
  const t = await req('/..%2f..%2fpackage.json');
  const body = await t.text();
  add('Requests', 'Path traversal does not escape the app folder', !body.includes('"devDependencies"'), body.startsWith('<!doctype') ? 'served the app page' : `${t.status}`);
  const bad = await req('/%E0%A4%A');
  add('Requests', 'Malformed URL gets 400, gateway stays up', bad.status === 400 && (await req('/api/auth')).ok, `${bad.status}, then ${(await req('/api/auth')).status}`);
  const big = await req('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'x'.repeat(10_000) }) }).catch(() => null);
  add('Requests', 'Oversized sign-in body is cut off', !big || big.status >= 400, big ? String(big.status) : 'connection closed');
}

async function rateLimit() {
  const a = await (await req('/api/auth')).json() as { required: boolean };
  if (!a.required) return;
  let limited = 0;
  for (let i = 0; i < 7; i++) { const r = await req('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: `wrong-${i}-${Date.now()}` }) }); const j = await r.json() as { reason?: string }; if (/Too many/.test(j.reason ?? '')) limited++; }
  add('Sign-in', 'Guessing is slowed: 6th+ wrong password in a minute refused', limited >= 1, `${limited} of 7 refused as too many (this address is now locked out for 1 minute)`);
}

async function tlsCheck() {
  if (u.protocol !== 'https:') { add('TLS', 'HTTPS', null, 'not tested (http URL)'); return; }
  const info = await new Promise<{ proto: string; issuer: string; days: number } | string>((res) => {
    const s = tls.connect({ host: u.hostname, port: Number(u.port || 443), servername: u.hostname }, () => {
      const c = s.getPeerCertificate();
      res({ proto: s.getProtocol() ?? '?', issuer: String(c.issuer?.O ?? c.issuer?.CN ?? '?'), days: Math.round((new Date(c.valid_to).getTime() - Date.now()) / 86_400_000) });
      s.end();
    });
    s.on('error', (e) => res(e.message));
  });
  if (typeof info === 'string') { add('TLS', 'Certificate valid', false, info); return; }
  add('TLS', 'TLS 1.2 or 1.3 negotiated', /TLSv1\.[23]/.test(info.proto), info.proto);
  add('TLS', 'Certificate trusted and valid > 14 days', info.days > 14, `${info.issuer}, ${info.days} days left`);
  const old = await new Promise<string>((res) => { const s = tls.connect({ host: u.hostname, port: Number(u.port || 443), servername: u.hostname, maxVersion: 'TLSv1.1', minVersion: 'TLSv1' }, () => { res(`accepted ${s.getProtocol()}`); s.end(); }); s.on('error', () => res('refused')); });
  add('TLS', 'Old TLS 1.0/1.1 refused', old === 'refused', old);
}

async function ports() {
  if (['localhost', '127.0.0.1'].includes(u.hostname)) { add('Ports', 'Open ports', null, 'skipped for localhost (the gateway binds to 127.0.0.1 only)'); return; }
  const list = [21, 22, 23, 25, 80, 443, 3000, 3306, 5173, 5432, 6379, 8080, 8443, 8787, 8788, 9000, 11434, 27017];
  const open: number[] = [];
  await Promise.all(list.map((p) => new Promise<void>((res) => { const s = net.connect({ host: u.hostname, port: p, timeout: 3000 }, () => { open.push(p); s.destroy(); res(); }); s.on('timeout', () => { s.destroy(); res(); }); s.on('error', () => res()); })));
  open.sort((a, b) => a - b);
  const extra = open.filter((p) => ![22, 80, 443].includes(p));
  add('Ports', 'Only 22, 80 and 443 reachable', extra.length === 0, `open: ${open.join(', ') || 'none'}`);
}

const run = async () => {
  for (const [name, f] of [['headers', headers], ['access', auth], ['origin', origins], ['websocket', websocket], ['requests', robustness], ['tls', tlsCheck], ['ports', ports], ['rate limit', rateLimit]] as const) {
    try { await f(); } catch (e) { add(name, 'check ran', false, (e as Error).message); }
  }
  const fails = rows.filter((r) => r.ok === false).length, passes = rows.filter((r) => r.ok).length;
  console.log(`## Security check — ${base} — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC\n`);
  console.log('| Area | Check | Result | Observed |\n| --- | --- | --- | --- |');
  for (const r of rows) console.log(`| ${r.area} | ${r.check} | ${r.ok === null ? 'not tested' : r.ok ? 'PASS' : '**FAIL**'} | ${r.got.replace(/\|/g, '\\|')} |`);
  console.log(`\n${passes} passed, ${fails} failed, ${rows.length - passes - fails} not tested.`);
  process.exit(fails ? 1 : 0);
};
void run();
