/**
 * Append-only, hash-chained audit log (data/audit.jsonl): sign-ins, security changes, orders, imports,
 * restores, deploys. Each line links to the previous one's hash, so any edit, deletion or reordering is
 * detected by verify(). Lines are appended synchronously so their order is the order of events.
 * Never logged: passwords, codes, tokens, keys, prices of other people's data — only what happened, when, from where.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chainEntry, verifyChain, type AuditEntry, type AuditEvent } from '../../shared/security/core';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class AuditLog {
  private file: string;
  private last: { seq: number; hash: string } | null = null;
  private broken: string | null = null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'audit.jsonl');
    const all = this.readAll();
    const v = verifyChain(all.entries, sha);
    if (!v.ok) this.broken = `line ${v.at}: ${v.reason}`;
    if (all.bad) this.broken = `line ${all.bad}: unreadable`;
    const tail = all.entries[all.entries.length - 1];
    if (tail) this.last = { seq: tail.seq, hash: tail.hash };
    if (this.broken) console.error(`[audit] chain check failed at ${this.broken} — new entries continue from the last readable line`);
  }

  private readAll(): { entries: AuditEntry[]; bad: number | null } {
    if (!existsSync(this.file)) return { entries: [], bad: null };
    const entries: AuditEntry[] = [];
    let bad: number | null = null;
    readFileSync(this.file, 'utf8').split('\n').forEach((line, i) => {
      if (!line.trim()) return;
      try { entries.push(JSON.parse(line) as AuditEntry); } catch { bad ??= i + 1; }
    });
    return { entries, bad };
  }

  add(type: string, ip?: string, detail?: AuditEvent['detail'], now = Date.now()): AuditEntry {
    const e = chainEntry(this.last, { t: now, type, ...(ip ? { ip } : {}), ...(detail ? { detail } : {}) }, sha);
    mkdirSync(path.dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
    this.last = { seq: e.seq, hash: e.hash };
    return e;
  }

  /** Newest first. */
  recent(n = 100): AuditEntry[] { return this.readAll().entries.slice(-n).reverse(); }

  verify(): { ok: boolean; count: number; problem: string | null } {
    const all = this.readAll();
    const v = verifyChain(all.entries, sha);
    if (all.bad) return { ok: false, count: all.entries.length, problem: `line ${all.bad} is unreadable` };
    return v.ok ? { ok: true, count: v.count, problem: this.broken } : { ok: false, count: all.entries.length, problem: `line ${v.at}: ${v.reason}` };
  }
}
