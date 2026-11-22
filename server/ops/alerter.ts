/**
 * Sends phone alerts through ntfy with per-condition cooldowns and a daily cap (shared/ops/health.ts gate()).
 * The cooldown state is saved in data/ops/alerts.json, so a restart loop cannot re-send the same alert. An alert that
 * could not be delivered (no network, ntfy down) is kept there too and retried every minute for a day.
 */
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { freshAlertState, gate, type Alert, type AlertKey, type AlertState } from '../../shared/ops/health';
import type { Notifier } from './notify';

export interface SentAlert { at: number; key: AlertKey; title: string; delivered: boolean }

const RETRY_MS = 60_000, KEEP_MS = 86_400_000, MAX_PENDING = 20;
interface Pending { at: number; alert: Alert }

export class Alerter {
  private pending: Pending[] = [];
  private timer: NodeJS.Timeout | null = null;
  private state: AlertState;
  private file: string;
  /** The most recent alerts (sent or attempted) for the admin page. */
  recent: SentAlert[] = [];

  constructor(dataDir: string, private notifier: Notifier, private now = () => Date.now()) {
    this.file = path.join(dataDir, 'ops', 'alerts.json');
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as AlertState & { recent?: SentAlert[]; pending?: Pending[] };
      this.state = { last: s.last ?? {}, sent: Array.isArray(s.sent) ? s.sent : [] };
      this.recent = Array.isArray(s.recent) ? s.recent.slice(0, 20) : [];
      this.pending = Array.isArray(s.pending) ? s.pending.slice(0, MAX_PENDING) : [];
      this.schedule();
    } catch { this.state = freshAlertState(); }
  }

  /** `firing` = threshold conditions currently true (re-arms the ones that cleared); null for one-off events. */
  async raise(alerts: Alert[], firing: AlertKey[] | null = null): Promise<Alert[]> {
    const t = this.now();
    const r = gate(this.state, alerts, firing, t);
    this.state = r.state;
    for (const a of r.dropped) console.warn(`[alert] daily cap reached, not sent: ${a.title}`);
    for (const a of r.send) {
      const delivered = await this.notifier.send(a.title, a.message, a.level);
      this.recent.unshift({ at: t, key: a.key, title: a.title, delivered });
      if (!delivered && !this.notifier.off) this.pending = [...this.pending, { at: t, alert: a }].slice(-MAX_PENDING);
    }
    this.recent = this.recent.slice(0, 20);
    if (r.send.length || firing) await this.save();
    this.schedule();
    return r.send;
  }

  /** Send what could not be delivered earlier. */
  async retry(): Promise<void> {
    const list = this.pending.filter((p) => this.now() - p.at < KEEP_MS);
    const left: Pending[] = [];
    for (const p of list) {
      const late = Math.round((this.now() - p.at) / 60_000);
      const ok = await this.notifier.send(p.alert.title, `${p.alert.message} (Sent ${late} min late: the server could not reach ntfy.)`, p.alert.level);
      if (!ok) left.push(p);
      else { const r = this.recent.find((x) => x.at === p.at && x.key === p.alert.key); if (r) r.delivered = true; }
    }
    // Alerts raised while this was sending stay queued.
    this.pending = [...left, ...this.pending.filter((p) => !list.includes(p) && this.now() - p.at < KEEP_MS)];
    await this.save().catch(() => undefined);
    this.schedule();
  }
  private schedule(): void {
    if (this.timer || !this.pending.length || this.notifier.off) return;
    this.timer = setTimeout(() => { this.timer = null; void this.retry(); }, RETRY_MS);
    this.timer.unref?.();
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file + '.tmp', JSON.stringify({ ...this.state, recent: this.recent, pending: this.pending }));
    await fs.rename(this.file + '.tmp', this.file);
  }
}
