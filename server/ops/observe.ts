/**
 * Self-healing and observability for the running gateway:
 *  - a watchdog that restarts a stalled market-data provider (3 restarts in 10 minutes, then it stops and alerts),
 *  - threshold checks (disk, certificate, bandwidth) that send phone alerts through ntfy,
 *  - the public /status document and page, and the signed-in admin metrics.
 * Whole-process failures (crash, hang) are handled outside the process: systemd restarts it and the probe timer
 * (scripts/ops.ts probe) checks it from the same machine. See docs/OPERATIONS.md.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  ALERTS, FREE_EGRESS_BYTES, HOUR, MIN, ago, decide, feedHealth, freshBudget, healthy, publicStatus, thresholdAlerts, totals, window,
  type AlertKey, type Budget, type PublicStatus,
} from '../../shared/ops/health';
import type { MarketHub } from '../MarketHub';
import { readState } from './backup';
import { certExpiry } from './cert';
import { Metrics, systemInfo } from './metrics';
import type { Alerter } from './alerter';

export interface OpsDeps {
  dataDir: string; rootDir: string; hub: MarketHub; metrics: Metrics; alerter: Alerter;
  feedId: () => string; busy: () => boolean; restartFeed: () => Promise<void>;
  clients: () => number; publicHost: string | null; log: (type: string, detail: Record<string, unknown>) => void;
  /** Two-server mode: this server's current role, and the replication details for the admin page. */
  role?: () => string; repl?: () => unknown;
}

interface Deploy { version: string; at: number | null; source: string; /** Content hash of the installed release (deploy/setup.sh --release). */ release?: string }
/** What is running: release.json written by `npm run deploy:pack`, else the git commit, else the build time of dist/. */
export function readDeploy(root: string): Deploy {
  const d = readDeployBase(root);
  // RELEASE is written by deploy/setup.sh. TRADEPRO_RELEASE_ID stands in for it in the local two-server harness.
  try { const id = process.env.TRADEPRO_RELEASE_ID || readFileSync(path.join(root, 'RELEASE'), 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(id)) d.release = id; } catch { /* not installed by a release */ }
  return d;
}
function readDeployBase(root: string): Deploy {
  try { const r = JSON.parse(readFileSync(path.join(root, 'release.json'), 'utf8')) as { commit?: string; builtAt?: string }; if (r.commit) return { version: r.commit.includes('+') ? r.commit : r.commit.slice(0, 7), at: r.builtAt ? Date.parse(r.builtAt) : null, source: 'release package' }; } catch { /* not a packaged release */ }
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h %cI'], { cwd: root, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const [h, iso] = out.split(' ');
    if (h) return { version: h, at: Date.parse(iso), source: 'git commit' };
  } catch { /* no git */ }
  const idx = path.join(root, 'dist', 'index.html');
  return existsSync(idx) ? { version: 'local build', at: statSync(idx).mtimeMs, source: 'build time' } : { version: 'unknown', at: null, source: 'none' };
}

export function createOps(d: OpsDeps) {
  const server = (process.env.TRADEPRO_SERVER_NAME?.trim() || os.hostname().split('.')[0]).slice(0, 40);
  const roleOf = () => (d.role?.() ?? process.env.TRADEPRO_ROLE?.trim() ?? 'single server').slice(0, 40);
  const deploy = readDeploy(d.rootDir);
  const loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable();

  const budgets: Record<string, Budget> = { 'market data': freshBudget() };
  const restarts: { at: number; piece: string; why: string; result: string }[] = [];
  let feedOk = true;
  let restarting = false;
  const cert: { validTo: number | null; checkedAt: number | null; error: string } = { validTo: null, checkedAt: null, error: '' };
  let lastThreshold: { disk: number | null; at: number } = { disk: null, at: 0 };

  function feedState(now: number) {
    return feedHealth({ id: d.feedId(), ready: d.hub.ready, lastData: d.hub.alive(), error: d.hub.error, startedAt: d.hub.startedAt }, now);
  }

  /** Every 15 s: restart a stalled provider within the budget; alert once when the budget runs out. */
  async function watchFeed(now = Date.now()) {
    if (restarting || d.busy()) return;
    const h = feedState(now);
    const piece = 'market data';
    feedOk = h.ok;
    if (h.ok) {
      const was = budgets[piece];
      budgets[piece] = healthy(was, now);
      if (was.gaveUpAt !== null) { d.log('ops.recovered', { piece }); await d.alerter.raise([ALERTS.recovered(piece)]); }
      return;
    }
    const r = decide(budgets[piece], now);
    budgets[piece] = r.budget;
    if (r.decision === 'give-up') {
      console.error(`[watchdog] ${piece}: ${h.why} — 3 restarts in 10 min, pausing automatic restarts`);
      restarts.unshift({ at: now, piece, why: h.why, result: 'paused' });
      d.log('ops.gave-up', { piece, why: h.why });
      await d.alerter.raise([ALERTS.gaveUp(piece, h.why)]);
      return;
    }
    if (r.decision === 'gave-up') return;
    console.warn(`[watchdog] ${piece}: ${h.why} — restarting ${d.feedId()}`);
    restarting = true;
    let result = 'restarted';
    try { await d.restartFeed(); } catch (e) { result = `restart failed: ${(e as Error).message}`; }
    finally { restarting = false; }
    restarts.unshift({ at: now, piece, why: h.why, result });
    restarts.splice(20);
    d.log('ops.restart', { piece, why: h.why, result });
  }

  /** Every 10 min (and at start): disk, certificate (hourly), bandwidth → alerts with cooldowns. */
  async function checkThresholds(now = Date.now()) {
    const sys = await systemInfo(d.dataDir);
    if (d.publicHost && (cert.checkedAt === null || now - cert.checkedAt > HOUR)) {
      try { cert.validTo = await certExpiry(d.publicHost); cert.error = ''; } catch (e) { cert.error = (e as Error).message; }
      cert.checkedAt = now;
    }
    lastThreshold = { disk: sys.disk?.used ?? null, at: now };
    const alerts = thresholdAlerts({ diskUsed: sys.disk?.used ?? null, certValidTo: cert.validTo, certHost: d.publicHost ?? undefined, bandwidthBytes: d.metrics.bandwidth.bytes }, now);
    await d.alerter.raise(alerts, alerts.map((a) => a.key as AlertKey));
  }

  function watchdogView() {
    return Object.fromEntries(Object.entries(budgets).map(([k, b]) => [k, { restarts: b.restarts.length, paused: b.gaveUpAt !== null }]));
  }

  async function backupView() {
    const s = await readState(d.dataDir);
    return { lastAt: s.last?.at ?? null, verifiedAt: s.lastVerify?.at ?? null, verifyOk: s.lastVerify ? s.lastVerify.ok : null };
  }

  let cached: { at: number; doc: PublicStatus } | null = null;
  async function status(now = Date.now()): Promise<PublicStatus> {
    if (cached && now - cached.at < 5000) return cached.doc;
    const p = d.hub.provider.info();
    const doc = publicStatus({
      now, server, role: roleOf(), startedAt: d.metrics.startedAt, hostUptimeS: os.uptime(),
      responseMs: d.metrics.responseMs(now),
      feed: { name: p.name, status: p.status, simulated: d.hub.provider.simulated, delayed: d.hub.provider.caps.delayMs > 0, lastData: d.hub.alive(), ok: feedState(now).ok },
      deploy, backup: await backupView(), cert, watchdog: watchdogView(),
    });
    cached = { at: now, doc };
    return doc;
  }

  async function admin(now = Date.now()) {
    const hourly = window(d.metrics.series, now, 60);
    const day = window(d.metrics.series, now, 24 * 60);
    const day30 = [] as { t: number; req: number; err: number; bytes: number; avgMs: number }[];
    for (let i = 0; i < day.length; i += 30) { const t = totals(day.slice(i, i + 30)); day30.push({ t: day[i].t, req: t.req, err: t.err, bytes: t.bytes, avgMs: Math.round(t.avgMs * 10) / 10 }); }
    return {
      now, status: await status(now), system: await systemInfo(d.dataDir), repl: d.repl?.() ?? null,
      eventLoopMs: { p50: Math.round(loop.percentile(50) / 1e5) / 10, p99: Math.round(loop.percentile(99) / 1e5) / 10, max: Math.round(loop.max / 1e5) / 10 },
      clients: d.clients(),
      bandwidth: { month: d.metrics.bandwidth.month, bytes: d.metrics.bandwidth.bytes, allowance: FREE_EGRESS_BYTES, share: d.metrics.bandwidth.bytes / FREE_EGRESS_BYTES },
      lastHour: { points: hourly.map((p) => ({ t: p.t, req: p.req, err: p.err, bytes: p.bytes, avgMs: p.req ? Math.round((p.msSum / p.req) * 10) / 10 : 0 })), ...totals(hourly) },
      lastDay: { points: day30, ...totals(day) },
      cpu: d.metrics.cpu.slice(-60),
      watchdog: { budgets: watchdogView(), restarts },
      alerts: d.alerter.recent,
      cert: { ...cert, host: d.publicHost },
      thresholds: { diskCheckedAt: lastThreshold.at || null },
      since: d.metrics.startedAt,
    };
  }

  function start() {
    setInterval(() => void watchFeed().catch((e) => console.error('[watchdog]', e)), 15_000);
    setInterval(() => void d.metrics.tick().catch((e) => console.error('[metrics]', e)), MIN);
    setInterval(() => void checkThresholds().catch((e) => console.error('[ops] threshold check failed', e)), 10 * MIN);
    setTimeout(() => void checkThresholds().catch((e) => console.error('[ops] threshold check failed', e)), 20_000);
  }

  return { start, status, admin, watchFeed, checkThresholds, isFeedOk: () => feedOk };
}

// ── /status page ────────────────────────────────────────────────────────────
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const STATUS_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** A no-script page (refreshes every 30 s) built from the same whitelisted document as /api/status. */
export function statusHtml(s: PublicStatus, now = Date.now()): string {
  const since = (iso: string | null) => (iso ? `${ago(now - Date.parse(iso))} ago` : '—');
  const row = (k: string, v: string, tone: '' | 'ok' | 'warn' = '') => `<tr><th>${esc(k)}</th><td class="${tone}">${esc(v)}</td></tr>`;
  const feedTone = s.problems.includes('Market data is not updating') ? 'warn' : 'ok';
  const rows = [
    row('Server', `${s.server.name} · ${s.server.role}`),
    row('Gateway uptime', ago(s.server.uptimeS * 1000)),
    row('Machine uptime', ago(s.server.hostUptimeS * 1000)),
    row('Response time (last hour)', s.responseMs.p50 === null ? 'no requests yet' : `median ${s.responseMs.p50} ms · 95th percentile ${s.responseMs.p95} ms · ${s.responseMs.samples} requests`),
    row('Market data', `${s.feed.name} · ${s.feed.status}${s.feed.simulated ? ' · SIMULATED' : ''}${s.feed.delayed ? ' · delayed' : ''}${s.feed.lastDataAgeS !== null ? ` · last contact ${ago(s.feed.lastDataAgeS * 1000)} ago` : ''}`, feedTone),
    row('Running version', `${s.deploy.version} (${s.deploy.source}${s.deploy.at ? `, ${since(s.deploy.at)}` : ''})`),
    row('Last backup', s.backup.lastAt ? since(s.backup.lastAt) : 'none recorded on this server', s.problems.includes('Last backup is overdue') ? 'warn' : ''),
    row('Last backup check', s.backup.verifiedAt ? `${since(s.backup.verifiedAt)} · ${s.backup.verifyOk ? 'restore test passed' : 'FAILED'}` : 'none recorded', s.backup.verifyOk === false ? 'warn' : ''),
    row('HTTPS certificate', s.cert.daysLeft === null ? 'not checked (local or not yet checked)' : `expires in ${s.cert.daysLeft} days`, s.cert.daysLeft !== null && s.cert.daysLeft < 14 ? 'warn' : ''),
  ].join('');
  const head = s.overall === 'ok' ? 'All systems normal' : 'Degraded';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><meta name="robots" content="noindex"><title>Trade Pro status</title>
<style>:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#15171a;--mut:#5d6470;--card:#fff;--line:#e3e6ea;--ok:#0f7b4d;--warn:#a15c00}
@media (prefers-color-scheme:dark){:root{--bg:#08090b;--fg:#e8eaed;--mut:#9aa1ab;--card:#111318;--line:#22262d;--ok:#3ccf8e;--warn:#f0a43a}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:720px;margin:0 auto;padding:24px 16px}
h1{font-size:20px;margin:0 0 4px}.pill{display:inline-block;padding:2px 10px;border-radius:99px;font-weight:600;font-size:13px}.pill.ok{background:color-mix(in srgb,var(--ok) 16%,transparent);color:var(--ok)}.pill.warn{background:color-mix(in srgb,var(--warn) 18%,transparent);color:var(--warn)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;margin-top:16px}th,td{text-align:left;padding:10px 12px;border-top:1px solid var(--line);vertical-align:top}tr:first-child th,tr:first-child td{border-top:0}th{font-weight:500;color:var(--mut);width:38%}td.ok{color:var(--ok)}td.warn{color:var(--warn);font-weight:600}
ul{margin:12px 0 0;padding-left:20px;color:var(--warn)}p{color:var(--mut);font-size:13px}@media (max-width:520px){th{width:auto;display:block;border:0;padding-bottom:0}td{display:block;border:0;padding-top:2px}tr{display:block;border-top:1px solid var(--line)}tr:first-child{border:0}}</style></head>
<body><main><h1>Trade Pro status</h1><span class="pill ${s.overall === 'ok' ? 'ok' : 'warn'}">${head}</span>
${s.problems.length ? `<ul>${s.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
<table>${rows}</table>
<p>Generated ${esc(s.generatedAt.replace('T', ' ').slice(0, 19))} UTC by the server itself; refreshes every 30 s. Response time is how long the gateway took to handle requests, not including your network. Machine-readable: /api/status. No account, trade or personal data is shown here.</p></main></body></html>`;
}
