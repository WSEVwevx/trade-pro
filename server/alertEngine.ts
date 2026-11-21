/**
 * Runs price alerts and guardrail warnings on the gateway, once a second, so they fire while every browser is
 * closed. Rules are kept in data/alerts.json; the browser edits them through PUT /api/alerts. Each firing is
 * broadcast to open apps (toast, sound, history) and sent as a Web Push notification to subscribed devices.
 */
import { readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { guardrailWarnings, runAlerts, type AlertRule, type GuardState, type NewsEvent } from '../shared/alerts';
import type { Quote, ServerMsg, Sym } from '../shared/types';
import type { PushService } from './push';

export class AlertEngine {
  rules: AlertRule[] = [];
  /** False until a browser has uploaded or confirmed a rule list (first-run migration from browser storage). */
  initialized = false;
  updatedAt = 0;
  private prev: Partial<Record<Sym, Quote>> = {};
  private sentGuard = new Set<string>();
  private file: string; private guardFile: string;

  constructor(dataDir: string, private push: PushService, private broadcast: (m: ServerMsg) => void) {
    this.file = path.join(dataDir, 'alerts.json');
    this.guardFile = path.join(dataDir, 'guard-sent.json');
    try { const j = JSON.parse(readFileSync(this.file, 'utf8')); if (Array.isArray(j.rules)) { this.rules = j.rules; this.initialized = true; this.updatedAt = j.updatedAt ?? 0; } } catch { /* first run */ }
    try { const g = JSON.parse(readFileSync(this.guardFile, 'utf8')); if (Array.isArray(g)) this.sentGuard = new Set(g.slice(-500)); } catch { /* none */ }
  }

  get active() { return this.rules.some((r) => r.on); }

  async setRules(rules: AlertRule[], now = Date.now()): Promise<void> {
    this.rules = rules; this.initialized = true; this.updatedAt = now;
    await this.save();
    this.broadcast({ type: 'alerts', rules: this.rules, updatedAt: this.updatedAt });
  }

  /** Price alerts for this second's quotes. */
  async tick(quotes: Quote[], now = Date.now()): Promise<void> {
    if (!this.active) { for (const q of quotes) this.prev[q.symbol] = q; return; }
    let rules = this.rules;
    const fired: { text: string; t: number; ruleId: string }[] = [];
    for (const q of quotes) {
      const r = runAlerts(rules, q, this.prev[q.symbol], now);
      this.prev[q.symbol] = q;
      rules = r.rules;
      for (const f of r.fired) fired.push({ text: f.text, t: f.t, ruleId: f.rule.id });
    }
    if (!fired.length) return;
    this.rules = rules; this.updatedAt = now;
    await this.save();
    this.broadcast({ type: 'alerts', rules: this.rules, updatedAt: this.updatedAt, fired });
    for (const f of fired) await this.push.send({ kind: 'alert', title: 'Trade Pro alert', body: f.text, tag: `alert-${f.ruleId}` }, now);
  }

  /** Guardrail warnings for the accounts' current state; each is sent once (per day or per news event). */
  async guard(states: GuardState[], events: NewsEvent[], now = Date.now()): Promise<void> {
    const out = states.flatMap((g) => guardrailWarnings(g, events, now, this.sentGuard));
    if (!out.length) return;
    for (const w of out) {
      this.sentGuard.add(w.key);
      // The paper broker already announces a lockout in the app; the push still goes to phones.
      if (!w.key.startsWith('locked:')) this.broadcast({ type: 'notice', level: 'warn', text: `${w.title} — ${w.body}` });
      await this.push.send({ kind: 'guardrail', title: w.title, body: w.body, tag: w.key.split(':')[0] }, now);
    }
    await fs.writeFile(this.guardFile, JSON.stringify([...this.sentGuard].slice(-500))).catch(() => undefined);
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.file + '.tmp', JSON.stringify({ rules: this.rules, updatedAt: this.updatedAt }));
    await fs.rename(this.file + '.tmp', this.file);
  }
}
