/**
 * Sends phone alerts through ntfy with per-condition cooldowns and a daily cap (shared/ops/health.ts gate()).
 * The cooldown state is saved in data/ops/alerts.json, so a restart loop cannot re-send the same alert.
 */
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { freshAlertState, gate, type Alert, type AlertKey, type AlertState } from '../../shared/ops/health';
import type { Notifier } from './notify';

export interface SentAlert { at: number; key: AlertKey; title: string; delivered: boolean }

export class Alerter {
  private state: AlertState;
  private file: string;
  /** The most recent alerts (sent or attempted) for the admin page. */
  recent: SentAlert[] = [];

  constructor(dataDir: string, private notifier: Notifier, private now = () => Date.now()) {
    this.file = path.join(dataDir, 'ops', 'alerts.json');
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as AlertState & { recent?: SentAlert[] };
      this.state = { last: s.last ?? {}, sent: Array.isArray(s.sent) ? s.sent : [] };
      this.recent = Array.isArray(s.recent) ? s.recent.slice(0, 20) : [];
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
    }
    this.recent = this.recent.slice(0, 20);
    if (r.send.length || firing) await this.save();
    return r.send;
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file + '.tmp', JSON.stringify({ ...this.state, recent: this.recent }));
    await fs.rename(this.file + '.tmp', this.file);
  }
}
