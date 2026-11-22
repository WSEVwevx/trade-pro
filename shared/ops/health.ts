/**
 * Self-healing and observability rules. Pure functions only (no clock, no I/O): the gateway, the ops CLI and
 * the tests all call these with explicit times, so the behaviour that decides restarts and phone alerts is
 * tested exactly as it runs.
 */

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

// ── Restart budget ────────────────────────────────────────────────────────
/** At most 3 automatic restarts of one piece in 10 minutes; after that, stop and alert instead of looping. */
export const RESTART_LIMIT = 3;
export const RESTART_WINDOW = 10 * MIN;

export interface Budget { restarts: number[]; gaveUpAt: number | null }
export const freshBudget = (): Budget => ({ restarts: [], gaveUpAt: null });
export type BudgetDecision = 'restart' | 'give-up' | 'gave-up';

/**
 * What to do about a piece that is unhealthy right now. 'give-up' is returned exactly once (send the alert
 * then); afterwards 'gave-up' until the piece has been healthy again (see healthy()).
 */
export function decide(b: Budget, now: number): { decision: BudgetDecision; budget: Budget } {
  if (b.gaveUpAt !== null) return { decision: 'gave-up', budget: b };
  const recent = b.restarts.filter((t) => now - t < RESTART_WINDOW);
  if (recent.length >= RESTART_LIMIT) return { decision: 'give-up', budget: { restarts: recent, gaveUpAt: now } };
  return { decision: 'restart', budget: { restarts: [...recent, now], gaveUpAt: null } };
}

/** The piece is working again: after a give-up the budget re-arms, and old restarts age out normally. */
export function healthy(b: Budget, now: number): Budget {
  const restarts = b.restarts.filter((t) => now - t < RESTART_WINDOW);
  return b.gaveUpAt === null && restarts.length === b.restarts.length ? b : { restarts, gaveUpAt: null };
}

// ── Stall detection ──────────────────────────────────────────────────────
/**
 * How long a feed may go without delivering anything before it counts as stalled. Each threshold is several
 * times the provider's normal cadence, so one slow request never triggers a restart.
 * "Data" means the last successful contact with the provider, not the last new price: on a weekend Yahoo
 * answers every poll with no new bars, and that is healthy.
 * sim: ticks several times a second · yahoo: polled every 20 s. Tradovate is not watched here: the gateway
 * already falls back to the delayed feed the moment its session drops.
 */
export const STALL_AFTER: Record<string, number> = { sim: 30_000, yahoo: 90_000 };

export interface FeedProbe { id: string; ready: boolean; lastData: number; error: string; startedAt: number }
export type FeedHealth = { ok: true } | { ok: false; why: string };

export function feedHealth(f: FeedProbe, now: number): FeedHealth {
  const limit = STALL_AFTER[f.id];
  if (limit === undefined) return { ok: true }; // providers with nothing to stream (e.g. unconfigured) are not watched
  if (!f.ready) {
    // Initial history load failed (or is still running): give it one stall window from start before acting.
    if (now - f.startedAt < limit) return { ok: true };
    return { ok: false, why: f.error ? `history load failed: ${f.error}` : 'history never finished loading' };
  }
  const since = now - Math.max(f.lastData, f.startedAt);
  return since > limit ? { ok: false, why: `no data for ${Math.round(since / 1000)} s` } : { ok: true };
}

// ── Per-minute series ────────────────────────────────────────────────────
export interface MinutePoint { t: number; req: number; err: number; bytes: number; msSum: number }
export const SERIES_KEEP = 24 * 60;

/** Adds to the bucket for the minute containing `now` (creating it, and dropping anything older than 24 h). */
export function bump(series: MinutePoint[], now: number, add: Partial<Omit<MinutePoint, 't'>>): MinutePoint[] {
  const t = Math.floor(now / MIN) * MIN;
  let last = series[series.length - 1];
  if (!last || last.t < t) { last = { t, req: 0, err: 0, bytes: 0, msSum: 0 }; series.push(last); }
  else if (last.t > t) return series; // clock went backwards: ignore rather than corrupt the order
  last.req += add.req ?? 0; last.err += add.err ?? 0; last.bytes += add.bytes ?? 0; last.msSum += add.msSum ?? 0;
  const cut = t - SERIES_KEEP * MIN;
  let i = 0; while (i < series.length && series[i].t <= cut) i++;
  if (i) series.splice(0, i);
  return series;
}

/** A dense series (zeros for quiet minutes) covering the last `minutes`, ending with the current minute. */
export function window(series: MinutePoint[], now: number, minutes: number): MinutePoint[] {
  const end = Math.floor(now / MIN) * MIN;
  const by = new Map(series.map((p) => [p.t, p]));
  const out: MinutePoint[] = [];
  for (let t = end - (minutes - 1) * MIN; t <= end; t += MIN) out.push(by.get(t) ?? { t, req: 0, err: 0, bytes: 0, msSum: 0 });
  return out;
}

export function totals(points: MinutePoint[]) {
  const r = points.reduce((a, p) => ({ req: a.req + p.req, err: a.err + p.err, bytes: a.bytes + p.bytes, msSum: a.msSum + p.msSum }), { req: 0, err: 0, bytes: 0, msSum: 0 });
  return { ...r, errorRate: r.req ? r.err / r.req : 0, avgMs: r.req ? r.msSum / r.req : 0 };
}

/** Nearest-rank percentile (p in 0..100) of a sample; null when empty. */
export function percentile(sample: number[], p: number): number | null {
  if (!sample.length) return null;
  const s = [...sample].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

// ── Monthly bandwidth ────────────────────────────────────────────────────
/** Oracle Always Free outbound data transfer: 10 TB per month (cited in DECISIONS 61). */
export const FREE_EGRESS_BYTES = 10 * 1e12;

export interface Bandwidth { month: string; bytes: number }
export const monthKey = (now: number) => new Date(now).toISOString().slice(0, 7);
export function addBytes(b: Bandwidth, now: number, n: number): Bandwidth {
  const month = monthKey(now);
  return month === b.month ? { month, bytes: b.bytes + n } : { month, bytes: n };
}

// ── Certificate ──────────────────────────────────────────────────────────
export const certDaysLeft = (validTo: number, now: number) => Math.floor((validTo - now) / DAY);

// ── Alerts ───────────────────────────────────────────────────────────────
export type AlertKey = 'server-down' | 'failover' | 'failover-blocked' | 'split-brain' | 'deploy-failed' | 'backup-failed' | 'backup-check-failed' | 'disk' | 'cert' | 'bandwidth' | 'gave-up' | 'recovered';
export type Level = 'info' | 'warn' | 'urgent';
export interface Alert { key: AlertKey; title: string; message: string; level: Level }

/**
 * Every alert is one line: what happened, then what to do. They never contain journal data, prices,
 * account names, passwords or addresses beyond the server's own name.
 */
export const ALERTS = {
  serverDown: (server: string, detail: string): Alert => ({ key: 'server-down', level: 'urgent', title: `Trade Pro: ${server} is down`,
    message: `${server} is not answering (${detail}). If Oracle stopped it, the hourly outside check starts it again; otherwise follow docs/OPERATIONS.md "Server down".` }),
  failover: (from: string, to: string): Alert => ({ key: 'failover', level: 'warn', title: 'Trade Pro failed over',
    message: `${from} stopped answering, so ${to} took over and is now serving the app. Nothing to do now; check ${from} later (docs/OPERATIONS.md "Failover").` }),
  failoverBlocked: (why: string): Alert => ({ key: 'failover-blocked', level: 'urgent', title: 'Trade Pro failover needs you',
    message: `${why} Follow docs/OPERATIONS.md "Failover blocked".` }),
  splitBrain: (why: string): Alert => ({ key: 'split-brain', level: 'urgent', title: 'Trade Pro: both servers claimed primary',
    message: `${why} One stepped down automatically; follow docs/OPERATIONS.md "Both servers primary" to check no fill was lost.` }),
  deployFailed: (version: string, why: string): Alert => ({ key: 'deploy-failed', level: 'urgent', title: 'Trade Pro deploy failed',
    message: `Deploy of ${version} failed (${why}) and the previous version is still running. Check the GitHub Actions log before pushing again.` }),
  backupFailed: (why: string): Alert => ({ key: 'backup-failed', level: 'urgent', title: 'Trade Pro backup failed',
    message: `The hourly backup failed (${why}). Run on the server: journalctl -u tradepro-backup -n 30 (docs/OPERATIONS.md "Backup failed").` }),
  backupCheckFailed: (why: string): Alert => ({ key: 'backup-check-failed', level: 'urgent', title: 'Trade Pro backup check FAILED',
    message: `The daily restore test failed (${why}), so backups may not be restorable. Follow docs/OPERATIONS.md "Backup check failed".` }),
  disk: (pct: number): Alert => ({ key: 'disk', level: 'warn', title: `Trade Pro disk ${pct}% full`,
    message: `The server disk is ${pct}% full (alert at 80%). Free space: sudo journalctl --vacuum-size=200M, then see docs/OPERATIONS.md "Disk full".` }),
  cert: (days: number, host: string): Alert => ({ key: 'cert', level: days <= 3 ? 'urgent' : 'warn', title: `Trade Pro certificate expires in ${days} days`,
    message: `The HTTPS certificate for ${host} expires in ${days} days and has not renewed. Run: sudo systemctl restart caddy, then journalctl -u caddy -n 50.` }),
  bandwidth: (pct: number): Alert => ({ key: 'bandwidth', level: 'warn', title: `Trade Pro used ${pct}% of free bandwidth`,
    message: `This month's outbound traffic is ${pct}% of the 10 TB free allowance. Find the cause before 100% (Settings → System); traffic over the allowance is billed.` }),
  gaveUp: (piece: string, why: string): Alert => ({ key: 'gave-up', level: 'urgent', title: `Trade Pro stopped restarting ${piece}`,
    message: `${piece} failed 3 times in 10 minutes (${why}), so automatic restarts are paused. See docs/OPERATIONS.md "Restarts paused".` }),
  recovered: (piece: string, after = 'automatic restarts were paused'): Alert => ({ key: 'recovered', level: 'info', title: `Trade Pro: ${piece} recovered`,
    message: `${piece} is working again after ${after}. Nothing to do.` }),
};

export const DISK_ALERT = 0.8;
export const CERT_ALERT_DAYS = 14;
export const BANDWIDTH_ALERT = 0.5;
/** A repeating condition re-alerts at most once a day; a cleared condition re-arms at once. */
export const REALERT_AFTER = DAY;
/**
 * Incidents: the sender already reports each one once, so a second one the same day is a NEW incident and must get
 * through. The short cooldown only stops a tight loop (the daily cap stops a slow one).
 */
export const INCIDENT_KEYS: readonly AlertKey[] = ['server-down', 'failover', 'failover-blocked', 'split-brain', 'deploy-failed'];
export const INCIDENT_COOLDOWN = 10 * MIN;
/** Hard cap on phone alerts per rolling day (ntfy's free limit is 250 per visitor per day). */
export const DAILY_ALERT_CAP = 30;

export interface Observed { diskUsed?: number | null; certValidTo?: number | null; certHost?: string; bandwidthBytes?: number | null }

/** The threshold alerts that are firing for these readings (independent of cooldowns). */
export function thresholdAlerts(o: Observed, now: number): Alert[] {
  const out: Alert[] = [];
  if (o.diskUsed != null && o.diskUsed >= DISK_ALERT) out.push(ALERTS.disk(Math.round(o.diskUsed * 100)));
  if (o.certValidTo != null) { const d = certDaysLeft(o.certValidTo, now); if (d < CERT_ALERT_DAYS) out.push(ALERTS.cert(Math.max(0, d), o.certHost ?? 'the site')); }
  if (o.bandwidthBytes != null && o.bandwidthBytes >= BANDWIDTH_ALERT * FREE_EGRESS_BYTES) out.push(ALERTS.bandwidth(Math.round((o.bandwidthBytes / FREE_EGRESS_BYTES) * 100)));
  return out;
}

export interface AlertState { last: Partial<Record<AlertKey, number>>; sent: number[] }
export const freshAlertState = (): AlertState => ({ last: {}, sent: [] });

/**
 * Filters alerts through per-condition cooldowns and the daily cap. `firing` is the set of threshold
 * conditions currently true: a condition missing from it re-arms (its cooldown is cleared).
 */
export function gate(state: AlertState, candidates: Alert[], firing: AlertKey[] | null, now: number): { send: Alert[]; dropped: Alert[]; state: AlertState } {
  const last = { ...state.last };
  if (firing) for (const k of ['disk', 'cert', 'bandwidth'] as AlertKey[]) if (!firing.includes(k)) delete last[k];
  const sent = state.sent.filter((t) => now - t < DAY);
  const send: Alert[] = []; const dropped: Alert[] = [];
  for (const a of candidates) {
    const prev = last[a.key];
    const cooled = a.key === 'recovered' || prev === undefined || now - prev >= (INCIDENT_KEYS.includes(a.key) ? INCIDENT_COOLDOWN : REALERT_AFTER);
    if (!cooled) continue;
    if (sent.length >= DAILY_ALERT_CAP) { dropped.push(a); continue; }
    send.push(a); sent.push(now); last[a.key] = now;
  }
  return { send, dropped, state: { last, sent } };
}

// ── Public status ────────────────────────────────────────────────────────
export interface StatusInput {
  now: number; server: string; role: string; startedAt: number; hostUptimeS: number;
  responseMs: { p50: number | null; p95: number | null; samples: number };
  feed: { name: string; status: string; simulated: boolean; delayed: boolean; lastData: number; ok: boolean };
  deploy: { version: string; at: number | null; source: string; release?: string };
  backup: { lastAt: number | null; verifiedAt: number | null; verifyOk: boolean | null };
  cert: { validTo: number | null; checkedAt: number | null; error: string };
  watchdog: Record<string, { restarts: number; paused: boolean }>;
}
export type Overall = 'ok' | 'degraded' | 'down';

/**
 * The public /status document. Built field by field from an explicit whitelist so that nothing private
 * (clients, IPs, accounts, journal, errors with paths) can leak through a spread.
 */
export function publicStatus(s: StatusInput) {
  const backupAge = s.backup.lastAt === null ? null : s.now - s.backup.lastAt;
  const certDays = s.cert.validTo === null ? null : certDaysLeft(s.cert.validTo, s.now);
  const problems: string[] = [];
  if (!s.feed.ok) problems.push('Market data is not updating');
  if (backupAge !== null && backupAge > 2.5 * HOUR) problems.push('Last backup is overdue');
  if (s.backup.verifyOk === false) problems.push('Last backup check failed');
  if (certDays !== null && certDays < CERT_ALERT_DAYS) problems.push(`Certificate expires in ${certDays} days`);
  for (const [k, w] of Object.entries(s.watchdog)) if (w.paused) problems.push(`Automatic restarts of ${k} are paused`);
  const overall: Overall = problems.length ? 'degraded' : 'ok';
  return {
    overall, problems,
    generatedAt: new Date(s.now).toISOString(),
    server: { name: s.server, role: s.role, uptimeS: Math.round((s.now - s.startedAt) / 1000), hostUptimeS: Math.round(s.hostUptimeS) },
    responseMs: s.responseMs,
    feed: { name: s.feed.name, status: s.feed.status, simulated: s.feed.simulated, delayed: s.feed.delayed, lastDataAgeS: s.feed.lastData ? Math.round((s.now - s.feed.lastData) / 1000) : null },
    deploy: { version: s.deploy.version, at: s.deploy.at ? new Date(s.deploy.at).toISOString() : null, source: s.deploy.source, ...(s.deploy.release ? { release: s.deploy.release } : {}) },
    backup: { lastAt: s.backup.lastAt ? new Date(s.backup.lastAt).toISOString() : null, verifiedAt: s.backup.verifiedAt ? new Date(s.backup.verifiedAt).toISOString() : null, verifyOk: s.backup.verifyOk },
    cert: { daysLeft: certDays, validTo: s.cert.validTo ? new Date(s.cert.validTo).toISOString() : null, checkedAt: s.cert.checkedAt ? new Date(s.cert.checkedAt).toISOString() : null, checked: s.cert.checkedAt !== null && !s.cert.error },
  };
}
export type PublicStatus = ReturnType<typeof publicStatus>;

/** Compact human durations for the status page and the admin view. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60); if (m < 90) return `${m} min`;
  const h = Math.round(m / 60); if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}
