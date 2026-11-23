/**
 * Backup tiers and verification fingerprints. Pure.
 *
 * Every run writes an hourly copy; the first run of a UTC day also writes a daily copy, and the first run of a
 * UTC month a monthly copy. Expiry is by tier and age (Oracle Object Storage lifecycle rules in the cloud,
 * `expired()` for a local folder), so no backup job ever needs permission to delete anything.
 */
import { countsOf, journalChecksum, type BackupCounts, type Extras } from '../journal/backup';
import { buildTrades, type JournalDoc } from '../journal/doc';

export type Tier = 'hourly' | 'daily' | 'monthly';
export const TIERS: readonly Tier[] = ['hourly', 'daily', 'monthly'];
/** How long each tier is kept: 48 hourly, 30 daily, 12 monthly copies at one run per hour. */
export const KEEP_MS: Record<Tier, number> = { hourly: 48 * 3_600_000, daily: 30 * 86_400_000, monthly: 366 * 86_400_000 };

export interface PlanState { lastDay?: string; lastMonth?: string }
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const month = (t: number) => new Date(t).toISOString().slice(0, 7);

export function tiersFor(now: number, s: PlanState): Tier[] {
  const out: Tier[] = ['hourly'];
  if (s.lastDay !== day(now)) out.push('daily');
  if (s.lastMonth !== month(now)) out.push('monthly');
  return out;
}
export function advance(now: number, s: PlanState, written: Tier[]): PlanState {
  return { lastDay: written.includes('daily') ? day(now) : s.lastDay, lastMonth: written.includes('monthly') ? month(now) : s.lastMonth };
}

/** Object name: tier/2026-11-21T153000Z-host.json.age (sorts by time within a tier). */
export function objectName(tier: Tier, now: number, host: string): string {
  const ts = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${tier}/${ts}-${host.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 30) || 'server'}.json.age`;
}
export function parseName(name: string): { tier: Tier; time: number; host: string } | null {
  const m = /^(hourly|daily|monthly)\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([a-zA-Z0-9-]+)\.json\.age$/.exec(name);
  if (!m) return null;
  return { tier: m[1] as Tier, time: Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]), host: m[8] };
}
export function expired(name: string, now: number): boolean {
  const p = parseName(name);
  return !!p && now - p.time > KEEP_MS[p.tier];
}
/** Newest valid backup among names (any tier). */
export function latest(names: string[]): string | null {
  let best: { n: string; t: number } | null = null;
  for (const n of names) { const p = parseName(n); if (p && (!best || p.time > best.t)) best = { n, t: p.time }; }
  return best?.n ?? null;
}

/** What a restore must reproduce exactly. */
export interface Fingerprint { checksum: string; counts: BackupCounts; trades: number; net: number; r: number }
export function fingerprint(doc: JournalDoc, extras: Extras = {}): Fingerprint {
  const { trades } = buildTrades(doc);
  const net = Math.round(trades.reduce((s, t) => s + t.net, 0) * 100) / 100;
  return { checksum: journalChecksum(doc), counts: countsOf(doc, extras), trades: trades.length, net, r: Math.round(trades.reduce((s, t) => s + (t.risk.r ?? 0), 0) * 1000) / 1000 };
}
export function compareFingerprints(expected: Fingerprint, got: Fingerprint): string[] {
  const out: string[] = [];
  if (expected.trades !== got.trades) out.push(`trades ${expected.trades} → ${got.trades}`);
  if (expected.net !== got.net) out.push(`net P&L ${expected.net} → ${got.net}`);
  if (expected.r !== undefined && expected.r !== got.r) out.push(`R ${expected.r} → ${got.r}`);
  for (const k of Object.keys(expected.counts) as (keyof BackupCounts)[]) if (expected.counts[k] !== got.counts[k]) out.push(`${k} ${expected.counts[k]} → ${got.counts[k]}`);
  if (expected.checksum !== got.checksum) out.push(`checksum ${expected.checksum} → ${got.checksum}`);
  return out;
}
