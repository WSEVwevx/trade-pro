/**
 * AI coach service (gateway side). Local-first: Ollama on this machine is auto-detected. An optional
 * Claude API key can be entered in Settings — it is stored only in the gateway's data folder, never sent
 * to the browser, and only used when the user turns it on. The browser never calls an AI service.
 * Every answer goes through the grounding validator; failures fall back to the template coach.
 */
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { RiskSettings } from '../shared/types';
import { facetsOf } from '../shared/journal/facets';
import { findInsights, rowsFromTrades, NOT_TESTED, PAIR_WITH } from '../shared/journal/insights';
import { disciplineByDay } from '../shared/journal/discipline';
import { tradingDate } from '../shared/journal/spec';
import { buildCoachInput, type CoachScope } from '../shared/coach/input';
import { runCoach, type CoachResult, type Llm } from '../shared/coach/run';
import { DISCLAIMER, type CoachInput, type CoachKind } from '../shared/coach/schema';
import type { JournalStore } from './journal';

export type Provider = 'auto' | 'ollama' | 'claude' | 'template';
export interface CoachConfig {
  provider: Provider;
  ollamaUrl: string;
  ollamaModel: string | null;
  claudeEnabled: boolean;
  claudeModel: string;
  /** Never leaves the gateway. */
  claudeKey: string | null;
}
const DEFAULTS: CoachConfig = { provider: 'auto', ollamaUrl: 'http://127.0.0.1:11434', ollamaModel: null, claudeEnabled: false, claudeModel: 'claude-haiku-5-5', claudeKey: null };
/** Small instruction-tuned models that run on a laptop, best first. */
const PREFERRED = [/^qwen2\.5:(7|3|14)b/, /^llama3\.[123]:(8|3)b/, /^qwen3:(8|4)b/, /^gemma[23]:(9|4|2)b/, /^phi[34]/, /^mistral/, /^qwen/, /^llama/];

export interface CoachStatus {
  provider: Provider;
  ollama: { url: string; available: boolean; models: string[]; model: string | null; error: string | null };
  claude: { enabled: boolean; hasKey: boolean; model: string };
  /** Which engine a run would use right now. */
  active: string;
  disclaimer: string;
}
export interface CoachEnv { journal: JournalStore; rs: () => RiskSettings; events: () => { t: number; title: string; impact: string }[] }

export const isLocalUrl = (u: string) => { try { const x = new URL(u); return x.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(x.hostname); } catch { return false; } };

export class CoachService {
  private cfg: CoachConfig;
  private file: string;
  private probe: { at: number; models: string[]; error: string | null } = { at: 0, models: [], error: null };
  private cache = new Map<string, { result: CoachResult; input: CoachInput; at: number }>();

  constructor(dir: string, private env: CoachEnv, private fetcher: typeof fetch = fetch) {
    this.file = path.join(dir, 'coach.json');
    let c: Partial<CoachConfig> = {};
    try { if (existsSync(this.file)) c = JSON.parse(readFileSync(this.file, 'utf8')); } catch { /* fall back to defaults */ }
    this.cfg = { ...DEFAULTS, ...c };
    if (!isLocalUrl(this.cfg.ollamaUrl)) this.cfg.ollamaUrl = DEFAULTS.ollamaUrl;
  }

  private async save() {
    const tmp = this.file + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(this.cfg, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  /** Ollama's model list, cached for 10 s. */
  async detect(force = false): Promise<{ models: string[]; error: string | null }> {
    if (!force && Date.now() - this.probe.at < 10_000) return this.probe;
    try {
      const r = await this.fetcher(`${this.cfg.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
      const j = (await r.json()) as { models?: { name?: string }[] };
      this.probe = { at: Date.now(), models: (j.models ?? []).map((m) => String(m.name ?? '')).filter(Boolean), error: null };
    } catch (e) {
      const msg = (e as Error).name === 'TimeoutError' || /ECONNREFUSED|fetch failed/i.test(String((e as Error).message) + String((e as { cause?: unknown }).cause)) ? 'Ollama is not running on this machine.' : (e as Error).message;
      this.probe = { at: Date.now(), models: [], error: msg };
    }
    return this.probe;
  }

  pickModel(models: string[]): string | null {
    if (this.cfg.ollamaModel && models.includes(this.cfg.ollamaModel)) return this.cfg.ollamaModel;
    for (const re of PREFERRED) { const m = models.find((x) => re.test(x)); if (m) return m; }
    return models.find((m) => !/embed/i.test(m)) ?? null;
  }

  async status(force = false): Promise<CoachStatus> {
    const p = await this.detect(force);
    const model = this.pickModel(p.models);
    const llm = await this.llm();
    return {
      provider: this.cfg.provider,
      ollama: { url: this.cfg.ollamaUrl, available: p.models.length > 0, models: p.models, model, error: p.error ?? (p.models.length ? null : 'Ollama is running but has no models. Run: ollama pull qwen2.5:7b') },
      claude: { enabled: this.cfg.claudeEnabled, hasKey: !!this.cfg.claudeKey, model: this.cfg.claudeModel },
      active: llm?.name ?? 'template', disclaimer: DISCLAIMER,
    };
  }

  async configure(patch: Partial<CoachConfig>): Promise<string | null> {
    const next = { ...this.cfg };
    if (patch.provider !== undefined) { if (!['auto', 'ollama', 'claude', 'template'].includes(patch.provider)) return 'Unknown provider'; next.provider = patch.provider; }
    if (patch.ollamaUrl !== undefined) { if (!isLocalUrl(patch.ollamaUrl)) return 'Ollama must run on this machine (http://127.0.0.1 or localhost)'; next.ollamaUrl = patch.ollamaUrl.replace(/\/+$/, ''); }
    if (patch.ollamaModel !== undefined) { if (patch.ollamaModel !== null && !/^[\w.:/-]{1,100}$/.test(patch.ollamaModel)) return 'Invalid model name'; next.ollamaModel = patch.ollamaModel || null; }
    if (patch.claudeModel !== undefined) { if (!/^claude-[a-z0-9.-]{1,60}$/.test(patch.claudeModel)) return 'Invalid Claude model id'; next.claudeModel = patch.claudeModel; }
    if (patch.claudeKey !== undefined) {
      if (patch.claudeKey === null || patch.claudeKey === '') next.claudeKey = null;
      else if (!/^sk-ant-[A-Za-z0-9_-]{20,250}$/.test(patch.claudeKey)) return 'That doesn’t look like an Anthropic API key (sk-ant-…)';
      else next.claudeKey = patch.claudeKey;
    }
    if (patch.claudeEnabled !== undefined) next.claudeEnabled = !!patch.claudeEnabled;
    if (next.claudeEnabled && !next.claudeKey) return 'Add an API key before turning Claude on';
    this.cfg = next;
    this.probe.at = 0; this.cache.clear();
    await this.save();
    return null;
  }

  private ollama(model: string): Llm {
    return async (system, user) => {
      const r = await this.fetcher(`${this.cfg.ollamaUrl}/api/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(180_000),
        body: JSON.stringify({ model, stream: false, format: 'json', options: { temperature: 0.2, num_ctx: 16384 }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      });
      if (!r.ok) throw new Error(`Ollama error ${r.status}`);
      const j = (await r.json()) as { message?: { content?: string } };
      return String(j.message?.content ?? '');
    };
  }

  private claude(): Llm {
    const key = this.cfg.claudeKey!, model = this.cfg.claudeModel;
    return async (system, user) => {
      const r = await this.fetcher('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: AbortSignal.timeout(90_000),
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 2000, temperature: 0.2, system, messages: [{ role: 'user', content: user }] }),
      });
      const j = (await r.json().catch(() => ({}))) as { content?: { type: string; text?: string }[]; error?: { message?: string } };
      if (!r.ok) throw new Error(`Claude API error ${r.status}${j.error?.message ? `: ${j.error.message}` : ''}`); // the key is never part of the message
      return (j.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
    };
  }

  /** The model a run would use, or null for the template coach. */
  private async llm(): Promise<{ name: string; call: Llm } | null> {
    const p = this.cfg.provider;
    if (p === 'template') return null;
    const claudeOk = this.cfg.claudeEnabled && !!this.cfg.claudeKey;
    if (p === 'claude') return claudeOk ? { name: `claude:${this.cfg.claudeModel}`, call: this.claude() } : null;
    const m = this.pickModel((await this.detect()).models);
    if (m) return { name: `ollama:${m}`, call: this.ollama(m) };
    if (p === 'auto' && claudeOk) return { name: `claude:${this.cfg.claudeModel}`, call: this.claude() };
    return null;
  }

  /** Build the input from the journal (never from the request), then run the coach loop. */
  buildInput(kind: CoachKind, scope: CoachScope, now = Date.now()): CoachInput {
    const trades = this.env.journal.trades();
    const fx = facetsOf(trades);
    const withR = trades.filter((t) => t.risk.r != null).length;
    const unit: 'R' | '$' = withR >= Math.max(30, trades.length * 0.6) ? 'R' : '$';
    const rows = rowsFromTrades(trades, fx.values, fx.tags, unit);
    const insights = rows.length >= 30 ? findInsights(rows, { unit, exclude: NOT_TESTED, pairBase: 'setup', pairWith: PAIR_WITH }) : null;
    const doc = this.env.journal.doc, rs = this.env.rs(), events = this.env.events();
    const discipline = disciplineByDay(trades, rs, doc.days, doc.settings.rules, events);
    const conditions = kind === 'premarket' ? this.env.journal.conditionsNow('NQ', now) : null;
    if (kind === 'premarket' && !scope.date) scope = { ...scope, date: tradingDate(now) };
    return buildCoachInput(kind, scope, { trades, facets: fx.values, insights, discipline, days: doc.days, rs, events, now, conditions });
  }

  async run(kind: CoachKind, scope: CoachScope, opts: { fresh?: boolean } = {}): Promise<{ result: CoachResult; input: CoachInput; cached: boolean }> {
    const input = this.buildInput(kind, scope);
    const llm = await this.llm();
    // Same data + same engine → same answer (premarket "minutesFromNow" changes each minute, which is fine).
    const { asOf: _asOf, ...stable } = input;
    const key = createHash('sha256').update(JSON.stringify([llm?.name ?? 'template', stable])).digest('hex');
    const hit = this.cache.get(key);
    if (hit && !opts.fresh) return { result: hit.result, input: hit.input, cached: true };
    const result = await runCoach(input, llm);
    this.cache.set(key, { result, input, at: Date.now() });
    if (this.cache.size > 60) this.cache.delete(this.cache.keys().next().value!);
    return { result, input, cached: false };
  }
}
