/**
 * Journal replication from the primary to the standby: checksummed snapshots of the data files.
 *
 * On every journal save (and every 30 s as a heartbeat) the primary sends the files whose SHA-256 changed
 * since the standby's last acknowledgement. The standby verifies each hash, writes the files atomically into
 * its replica folder and acknowledges the sequence number. Lag = acknowledgement time - change time.
 * See docs/DECISIONS.md for why snapshots rather than an append-only fill log.
 */

/** Files that make up a server's state. Metrics, caches and local backups are not replicated. */
export const REPL_FILES = ['journal.json', 'bars.json', 'media.json', 'auth.json', 'sessions.json', 'state.json', 'reminders.json', 'push.json', 'push-subs.json', 'audit.jsonl'] as const;
export type ReplFile = (typeof REPL_FILES)[number];
export const MAX_BUNDLE_BYTES = 96 * 1024 * 1024;

export type Manifest = Partial<Record<ReplFile, string>>; // file → sha256 hex
export interface Bundle {
  from: 'a' | 'b';
  epoch: number;
  seq: number;
  /** When the oldest change in this bundle happened on the primary (ms). */
  changedAt: number;
  sentAt: number;
  /** Full manifest of the primary: lets the standby delete files the primary no longer has. */
  manifest: Manifest;
  /** Only the changed files, base64. */
  files: Partial<Record<ReplFile, string>>;
  /** Planned switchover: the receiver becomes primary at `epoch + 1` after applying this bundle. */
  handover?: boolean;
}
export interface Ack { ok: boolean; seq: number; manifest: Manifest; reason?: string }

/** Files the terminal (before the journal) also sent. Accepted from an older primary during an upgrade, and dropped. */
const RETIRED = new Set(['alerts.json', 'guard-sent.json', 'coach.json']);
export const isReplFile = (x: string): x is ReplFile => (REPL_FILES as readonly string[]).includes(x);

/** The files to send: changed or new relative to what the standby acknowledged. */
export function changed(local: Manifest, acked: Manifest): ReplFile[] {
  return REPL_FILES.filter((f) => local[f] !== undefined && local[f] !== acked[f]);
}

/**
 * Checks a received bundle before anything is written. `hash` is SHA-256 hex of the decoded bytes.
 * Returns the decoded files, or the reason it was refused.
 */
export function verify(b: Bundle, mine: { epoch: number; role: string; lastSeq: number }, hash: (bytes: Uint8Array) => string, decode: (b64: string) => Uint8Array): { ok: true; files: [ReplFile, Uint8Array][] } | { ok: false; reason: string } {
  if (!b || typeof b !== 'object' || typeof b.seq !== 'number' || typeof b.epoch !== 'number' || !b.manifest || !b.files) return { ok: false, reason: 'malformed bundle' };
  if (mine.role === 'primary') return { ok: false, reason: 'this server is primary; it does not accept replication' };
  if (b.epoch < mine.epoch) return { ok: false, reason: `stale sender: epoch ${b.epoch} < ${mine.epoch}` };
  if (b.epoch === mine.epoch && b.seq < mine.lastSeq) return { ok: false, reason: `old sequence ${b.seq} < ${mine.lastSeq}` };
  const out: [ReplFile, Uint8Array][] = [];
  for (const [name, b64] of Object.entries(b.files)) {
    if (RETIRED.has(name)) continue;
    if (!isReplFile(name) || typeof b64 !== 'string') return { ok: false, reason: `unexpected file ${name}` };
    const bytes = decode(b64);
    if (hash(bytes) !== b.manifest[name]) return { ok: false, reason: `checksum mismatch for ${name}` };
    out.push([name, bytes]);
  }
  for (const name of Object.keys(b.manifest)) if (!isReplFile(name) && !RETIRED.has(name)) return { ok: false, reason: `unexpected file ${name}` };
  return { ok: true, files: out };
}

/** Rolling lag statistics for the status page (last 500 acknowledgements). */
export interface LagStats { n: number; p50: number | null; p95: number | null; max: number | null; lastAckAt: number | null }
export function lagStats(samples: number[], lastAckAt: number | null): LagStats {
  if (!samples.length) return { n: 0, p50: null, p95: null, max: null, lastAckAt };
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: s[s.length - 1], lastAckAt };
}
