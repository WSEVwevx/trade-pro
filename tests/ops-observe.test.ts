import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Alerter } from '../server/ops/alerter';
import { statusHtml } from '../server/ops/observe';
import { MIN, publicStatus } from '../shared/ops/health';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'tp-ops-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('alerts', () => {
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
      journal: { readOnly: false },
      deploy: { version: 'abc1234', at: now, source: 'git commit' }, backup: { lastAt: null, verifiedAt: null, verifyOk: null },
      cert: { validTo: null, checkedAt: null, error: '' },
    });
    const html = statusHtml(doc, now);
    expect(html).not.toContain('<img');
    expect(html).toContain('&#60;img');
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain('writable');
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
