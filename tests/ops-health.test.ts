import { describe, expect, it } from 'vitest';
import {
  ALERTS, DAILY_ALERT_CAP, DAY, FREE_EGRESS_BYTES, HOUR, MIN, addBytes, ago, bump, certDaysLeft, decide, feedHealth, freshAlertState, freshBudget,
  gate, healthy, percentile, publicStatus, thresholdAlerts, totals, window, type StatusInput,
} from '../shared/ops/health';

const T0 = Date.UTC(2026, 10, 21, 15, 0, 0);

describe('restart budget', () => {
  it('allows 3 restarts in 10 minutes, then gives up exactly once', () => {
    let b = freshBudget();
    const seq: string[] = [];
    for (let i = 0; i < 6; i++) { const r = decide(b, T0 + i * MIN); seq.push(r.decision); b = r.budget; }
    expect(seq).toEqual(['restart', 'restart', 'restart', 'give-up', 'gave-up', 'gave-up']);
  });
  it('restarts spread over more than 10 minutes never give up', () => {
    let b = freshBudget();
    for (let i = 0; i < 20; i++) { const r = decide(b, T0 + i * 4 * MIN); expect(r.decision).toBe('restart'); b = r.budget; }
  });
  it('re-arms after the piece is healthy again', () => {
    let b = freshBudget();
    for (let i = 0; i < 4; i++) b = decide(b, T0 + i * 1000).budget;
    expect(b.gaveUpAt).not.toBeNull();
    b = healthy(b, T0 + 15 * MIN);
    expect(b).toEqual({ restarts: [], gaveUpAt: null });
    expect(decide(b, T0 + 16 * MIN).decision).toBe('restart');
  });
  it('healthy() returns the same object when nothing changes', () => {
    const b = decide(freshBudget(), T0).budget;
    expect(healthy(b, T0 + MIN)).toBe(b);
  });
});

describe('feed stall detection', () => {
  const base = { id: 'yahoo', ready: true, lastData: T0, error: '', startedAt: T0 - HOUR };
  it('tolerates normal polling gaps and flags a long silence', () => {
    expect(feedHealth(base, T0 + 60_000).ok).toBe(true);
    const r = feedHealth(base, T0 + 120_000);
    expect(r).toEqual({ ok: false, why: 'no data for 120 s' });
  });
  it('the simulator has a shorter threshold', () => {
    expect(feedHealth({ ...base, id: 'sim' }, T0 + 31_000).ok).toBe(false);
  });
  it('a failed history load is flagged only after a grace period', () => {
    const f = { ...base, ready: false, error: 'HTTP 429', startedAt: T0 };
    expect(feedHealth(f, T0 + 10_000).ok).toBe(true);
    expect(feedHealth(f, T0 + 100_000)).toEqual({ ok: false, why: 'history load failed: HTTP 429' });
  });
  it('a fresh restart is not judged on the old lastData', () => {
    expect(feedHealth({ ...base, lastData: T0 - HOUR, startedAt: T0 }, T0 + 30_000).ok).toBe(true);
  });
  it('unknown/unconfigured providers are not watched', () => {
    expect(feedHealth({ ...base, id: 'cme', lastData: 0 }, T0 + DAY).ok).toBe(true);
  });
});

describe('per-minute series', () => {
  it('buckets by minute, keeps 24 h and fills gaps with zeros', () => {
    const s = bump([], T0 + 5_000, { req: 1, msSum: 10 });
    bump(s, T0 + 50_000, { req: 1, err: 1, msSum: 30 });
    bump(s, T0 + 3 * MIN, { bytes: 500 });
    expect(s).toHaveLength(2);
    const w = window(s, T0 + 3 * MIN, 5);
    expect(w.map((p) => p.req)).toEqual([0, 2, 0, 0, 0]);
    expect(w[4].bytes).toBe(500);
    const t = totals(w);
    expect(t).toMatchObject({ req: 2, err: 1, bytes: 500, errorRate: 0.5, avgMs: 20 });
    bump(s, T0 + 25 * HOUR, { req: 1 });
    expect(s).toHaveLength(1);
  });
  it('ignores a clock that went backwards', () => {
    const s = bump([], T0 + 2 * MIN, { req: 1 });
    bump(s, T0, { req: 5 });
    expect(s).toEqual([{ t: T0 + 2 * MIN, req: 1, err: 0, bytes: 0, msSum: 0 }]);
  });
  it('percentile uses nearest rank', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
  });
});

describe('bandwidth, certificate and threshold alerts', () => {
  it('bandwidth resets when the UTC month changes', () => {
    let b = addBytes({ month: '2026-11', bytes: 10 }, T0, 5);
    expect(b).toEqual({ month: '2026-11', bytes: 15 });
    b = addBytes(b, Date.UTC(2026, 11, 1, 0, 0, 1), 7);
    expect(b).toEqual({ month: '2026-12', bytes: 7 });
  });
  it('certificate days left rounds down', () => {
    expect(certDaysLeft(T0 + 13.9 * DAY, T0)).toBe(13);
  });
  it('fires disk ≥ 80 %, cert < 14 days and bandwidth ≥ 50 % only', () => {
    expect(thresholdAlerts({ diskUsed: 0.79, certValidTo: T0 + 14 * DAY, bandwidthBytes: 0.49 * FREE_EGRESS_BYTES }, T0)).toEqual([]);
    const a = thresholdAlerts({ diskUsed: 0.8, certValidTo: T0 + 5 * DAY, certHost: 'x.duckdns.org', bandwidthBytes: 0.5 * FREE_EGRESS_BYTES }, T0);
    expect(a.map((x) => x.key)).toEqual(['disk', 'cert', 'bandwidth']);
    expect(a[0].title).toBe('Trade Pro disk 80% full');
    expect(a[1].message).toContain('x.duckdns.org expires in 5 days');
  });
  it('every alert is one line that says what happened and what to do', () => {
    const all = [ALERTS.serverDown('tp-a', 'timeout'), ALERTS.failover('tp-a', 'tp-b'), ALERTS.deployFailed('abc123', 'health check failed'),
      ALERTS.backupFailed('x'), ALERTS.backupCheckFailed('x'), ALERTS.disk(85), ALERTS.cert(9, 'h'), ALERTS.bandwidth(51), ALERTS.gaveUp('market data', 'x'), ALERTS.recovered('market data')];
    for (const a of all) {
      expect(a.message).not.toMatch(/\n/);
      expect(a.title.length).toBeLessThanOrEqual(120);
      expect(a.message.length).toBeLessThan(300);
    }
  });
});

describe('alert gate', () => {
  it('sends a condition once a day while it lasts, and again after it clears and returns', () => {
    let st = freshAlertState();
    const disk = ALERTS.disk(85);
    let r = gate(st, [disk], ['disk'], T0); expect(r.send).toHaveLength(1); st = r.state;
    r = gate(st, [disk], ['disk'], T0 + HOUR); expect(r.send).toHaveLength(0); st = r.state;
    r = gate(st, [], [], T0 + 2 * HOUR); st = r.state; // cleared → re-armed
    r = gate(st, [disk], ['disk'], T0 + 3 * HOUR); expect(r.send).toHaveLength(1); st = r.state;
    r = gate(st, [disk], ['disk'], T0 + 3 * HOUR + DAY); expect(r.send).toHaveLength(1);
  });
  it('event alerts are not re-armed by a threshold check', () => {
    let st = gate(freshAlertState(), [ALERTS.gaveUp('feed', 'x')], null, T0).state;
    st = gate(st, [], [], T0 + MIN).state;
    expect(gate(st, [ALERTS.gaveUp('feed', 'x')], null, T0 + 2 * MIN).send).toHaveLength(0);
  });
  it('a second incident the same day gets through; a tight loop does not', () => {
    const a = ALERTS.failoverBlocked('x');
    let r = gate(freshAlertState(), [a], null, T0); expect(r.send).toHaveLength(1);
    r = gate(r.state, [a], null, T0 + 5 * MIN); expect(r.send).toHaveLength(0);
    r = gate(r.state, [a], null, T0 + 11 * MIN); expect(r.send).toHaveLength(1);
  });
  it('caps alerts per rolling day', () => {
    let st = freshAlertState();
    let sent = 0; let dropped = 0;
    for (let i = 0; i < DAILY_ALERT_CAP + 5; i++) { const r = gate(st, [ALERTS.recovered(`p${i}`)], null, T0 + i * MIN); sent += r.send.length; dropped += r.dropped.length; st = r.state; }
    expect(sent).toBe(DAILY_ALERT_CAP);
    expect(dropped).toBe(5);
  });
});

describe('public status', () => {
  const input: StatusInput = {
    now: T0, server: 'tp-a', role: 'primary', startedAt: T0 - 2 * HOUR, hostUptimeS: 86_400,
    responseMs: { p50: 2, p95: 9, samples: 120 },
    feed: { name: 'Yahoo Finance (delayed)', status: 'connected', simulated: false, delayed: true, lastData: T0 - 10_000, ok: true },
    deploy: { version: 'abc1234', at: T0 - DAY, source: 'git' },
    backup: { lastAt: T0 - 30 * MIN, verifiedAt: T0 - 8 * HOUR, verifyOk: true },
    cert: { validTo: T0 + 60 * DAY, checkedAt: T0 - HOUR, error: '' },
    watchdog: { 'market data': { restarts: 0, paused: false } },
  };
  it('is ok when everything is fine and exposes only whitelisted fields', () => {
    const s = publicStatus({ ...input, ...({ clients: 3, ip: '1.2.3.4' } as object) });
    expect(s.overall).toBe('ok');
    expect(s.server).toEqual({ name: 'tp-a', role: 'primary', uptimeS: 7200, hostUptimeS: 86400 });
    expect(s.feed.lastDataAgeS).toBe(10);
    expect(s.cert.daysLeft).toBe(60);
    expect(JSON.stringify(s)).not.toMatch(/1\.2\.3\.4|clients/);
  });
  it('reports the release id when there is one (the deploy checks it)', () => {
    const release = 'a'.repeat(64);
    expect(publicStatus({ ...input, deploy: { ...input.deploy, release } }).deploy).toMatchObject({ release });
    expect(publicStatus(input).deploy).not.toHaveProperty('release');
  });
  it('lists every problem in plain words', () => {
    const s = publicStatus({ ...input, feed: { ...input.feed, ok: false }, backup: { lastAt: T0 - 3 * HOUR, verifiedAt: T0, verifyOk: false }, cert: { validTo: T0 + 3 * DAY, checkedAt: T0, error: '' }, watchdog: { 'market data': { restarts: 3, paused: true } } });
    expect(s.overall).toBe('degraded');
    expect(s.problems).toEqual(['Market data is not updating', 'Last backup is overdue', 'Last backup check failed', 'Certificate expires in 3 days', 'Automatic restarts of market data are paused']);
  });
  it('ago() is compact', () => {
    expect([ago(5000), ago(5 * MIN), ago(3 * HOUR), ago(3 * DAY)]).toEqual(['5 s', '5 min', '3 h', '3 days']);
  });
});
