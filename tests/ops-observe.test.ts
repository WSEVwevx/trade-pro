import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MarketHub } from '../server/MarketHub';
import { Alerter } from '../server/ops/alerter';
import { Metrics } from '../server/ops/metrics';
import { createOps, statusHtml } from '../server/ops/observe';
import { MIN, publicStatus } from '../shared/ops/health';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'tp-ops-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function rig() {
  const dir = tmp();
  const sent: { title: string; message: string }[] = [];
  const notifier = { send: async (title: string, message: string) => { sent.push({ title, message }); return true; } };
  let clock = Date.UTC(2026, 10, 21, 15, 0, 0);
  const hub = {
    ready: true, error: '', startedAt: clock - 10 * MIN, last: clock,
    alive() { return this.last; },
    provider: { simulated: true, caps: { delayMs: 0 }, info: () => ({ name: 'Trade Pro simulator', status: 'connected' }) },
  };
  let restarts = 0;
  const alerter = new Alerter(dir, notifier, () => clock);
  const audit: string[] = [];
  const ops = createOps({
    dataDir: dir, rootDir: dir, hub: hub as unknown as MarketHub, metrics: new Metrics(dir), alerter,
    feedId: () => 'sim', busy: () => false,
    restartFeed: async () => { restarts++; hub.startedAt = clock; /* still stalled: no data arrives */ },
    clients: () => 0, publicHost: null, log: (t) => audit.push(t),
  });
  return { ops, hub, sent, audit, get restarts() { return restarts; }, tick: (ms: number) => { clock += ms; return clock; } };
}

describe('feed watchdog', () => {
  it('restarts a stalled feed 3 times, then stops and alerts once, then reports recovery', async () => {
    const r = rig();
    r.tick(31_000); // sim stalls after 30 s without data
    for (let i = 0; i < 8; i++) { await r.ops.watchFeed(r.tick(i ? 31_000 : 0)); }
    expect(r.restarts).toBe(3);
    expect(r.sent.map((s) => s.title)).toEqual(['Trade Pro stopped restarting market data']);
    expect(r.sent[0].message).toMatch(/^market data failed 3 times in 10 minutes \(no data for \d+ s\)/);
    expect(r.audit.filter((a) => a === 'ops.restart')).toHaveLength(3);
    expect(r.audit).toContain('ops.gave-up');
    const st = await r.ops.status(r.tick(6000));
    expect(st.overall).toBe('degraded');
    expect(st.problems).toContain('Automatic restarts of market data are paused');

    r.hub.last = r.tick(1000); // data flows again
    await r.ops.watchFeed(r.tick(1000));
    expect(r.sent.map((s) => s.title)).toEqual(['Trade Pro stopped restarting market data', 'Trade Pro: market data recovered']);
    expect(r.ops.isFeedOk()).toBe(true);
  });

  it('a healthy feed is never restarted', async () => {
    const r = rig();
    for (let i = 0; i < 10; i++) { r.hub.last = r.tick(10_000); await r.ops.watchFeed(r.tick(0)); }
    expect(r.restarts).toBe(0);
    expect(r.sent).toEqual([]);
  });

  it('alert cooldown survives a restart of the gateway (state is on disk)', async () => {
    const dir = tmp();
    const sent: string[] = [];
    const n = { send: async (t: string) => { sent.push(t); return true; } };
    const t0 = Date.UTC(2026, 10, 21);
    await new Alerter(dir, n, () => t0).raise([{ key: 'disk', title: 'disk', message: 'm', level: 'warn' }], ['disk']);
    await new Alerter(dir, n, () => t0 + MIN).raise([{ key: 'disk', title: 'disk', message: 'm', level: 'warn' }], ['disk']);
    expect(sent).toEqual(['disk']);
  });
});

describe('status page', () => {
  it('escapes every value and contains no script', () => {
    const now = Date.UTC(2026, 10, 21, 15);
    const doc = publicStatus({
      now, server: '<img src=x onerror=alert(1)>', role: 'single server', startedAt: now - 60_000, hostUptimeS: 100,
      responseMs: { p50: null, p95: null, samples: 0 },
      feed: { name: 'Trade Pro simulator', status: 'connected', simulated: true, delayed: false, lastData: now, ok: true },
      deploy: { version: 'abc1234', at: now, source: 'git commit' }, backup: { lastAt: null, verifiedAt: null, verifyOk: null },
      cert: { validTo: null, checkedAt: null, error: '' }, watchdog: {},
    });
    const html = statusHtml(doc, now);
    expect(html).not.toContain('<img');
    expect(html).toContain('&#60;img');
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain('SIMULATED');
    expect(html).toContain('All systems normal');
  });
});

describe('undelivered alerts', () => {
  it('are kept across a restart and sent once the network is back', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-alert-'));
    let online = false; const got: string[] = [];
    const n = { send: async (title: string) => { if (online) got.push(title); return online; } };
    const t = Date.UTC(2026, 10, 21);
    const a = { key: 'failover-blocked' as const, title: 'needs you', message: 'm', level: 'urgent' as const };
    await new Alerter(dir, n, () => t).raise([a]);
    const again = new Alerter(dir, n, () => t + 5 * 60_000);
    await again.retry(); expect(got).toEqual([]);
    online = true;
    await again.retry(); expect(got).toEqual(['needs you']);
    expect(again.recent[0].delivered).toBe(true);
    await again.retry(); expect(got).toHaveLength(1);
    // Without a topic nothing is queued.
    const off = new Alerter(mkdtempSync(path.join(os.tmpdir(), 'tp-alert-')), { off: true, send: async () => false }, () => t);
    await off.raise([a]); await off.retry();
  });
});
