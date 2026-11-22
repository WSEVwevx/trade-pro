/**
 * Gateway journal store: persists the v2 journal document (data/journal.json), records fills and
 * protective orders from brokers, freezes market context + MAE/MFE per trade, keeps daily backups.
 */
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isSym, type Fill, type JournalTrade, type Side, type Sym } from '../shared/types';
import { DAY } from '../shared/sessions';
import { rollInfo, sessionBucket, tradingDate } from '../shared/journal/spec';
import { facetsOf } from '../shared/journal/facets';
import { excursion, groupFills, type JFill } from '../shared/journal/model';
import { annotate, buildTrades, emptyJournal, loadJournal, migrateV1, updateDay, upsertSetup, type Annotation, type DayNote, type JournalDoc, type JournalSettings, type JournalTradeV2, type SetupDef } from '../shared/journal/schema';
import { daySchedule } from '../shared/journal/spec';
import type { Bar } from '../shared/types';
import { buildContext, type CtxEvent } from '../shared/journal/context';
import { summarize } from '../shared/journal/metrics';
import type { MarketHub } from './MarketHub';
import type { JournalView } from '../shared/journal/view';
import { parseImport, planImport, type ImportOptions, type ImportPlan } from '../shared/journal/importer';
import { makeBackup, mergeJournals, readBackup, countsOf, type Backup } from '../shared/journal/backup';

export interface JournalEnv {
  hub: () => MarketHub;
  source: () => { feed: string; simulated: boolean; delayed: boolean; orderFlow: boolean };
  events: () => CtxEvent[];
  changed: () => void;
}

const OTHER: Record<Sym, Sym> = { NQ: 'ES', MNQ: 'MES', ES: 'NQ', MES: 'MNQ' };
const BACKUP_DAYS = 30;

export class JournalStore {
  doc: JournalDoc;
  private file: string;
  private timer: NodeJS.Timeout | null = null;
  private cache: { trades: JournalTradeV2[] } | null = null;

  constructor(private dir: string, legacy: JournalTrade[], private env: JournalEnv) {
    this.file = path.join(dir, 'journal.json');
    let doc = emptyJournal();
    try { if (existsSync(this.file)) doc = loadJournal(JSON.parse(readFileSync(this.file, 'utf8'))); }
    catch (e) { console.error('[journal] could not read journal.json — keeping it untouched and starting from the legacy journal:', e); this.file = path.join(dir, 'journal.recovered.json'); }
    const before = doc.migrated.length;
    this.doc = migrateV1(doc, legacy);
    if (this.doc.migrated.length !== before) { console.log(`[journal] migrated ${this.doc.migrated.length - before} legacy trades`); this.save(); }
    void this.backup();
  }

  private invalidate() { this.cache = null; this.env.changed(); }

  /** A broker fill. Contract is the front month at fill time unless the broker supplies one. */
  recordFill(f: Fill, opts: { contract?: string; source: JFill['source']; simulated: boolean; feesFromSchedule?: boolean }): void {
    if (!isSym(f.symbol) || this.doc.fills.some((x) => x.id === f.id && x.account === f.account)) return;
    this.doc.fills.push({ id: f.id, account: f.account, symbol: f.symbol, contract: opts.contract ?? rollInfo(f.symbol, f.t).contract, side: f.side, qty: f.qty, price: f.price, t: f.t, commission: opts.feesFromSchedule ? undefined : f.commission, source: opts.source, simulated: opts.simulated });
    this.freezeClosed('at-close');
    // A fill is written at once (not debounced), so it reaches disk and the standby within milliseconds.
    void this.saveNow().catch((e) => console.error('[journal] save failed', e)); this.invalidate();
  }

  private seenProtective = new Set<string>();
  /** Idempotent variant for brokers that report state snapshots (e.g. Tradovate): key = order id + price. */
  recordProtectiveOnce(key: string, kind: 'stop' | 'target', account: string, symbol: Sym, t: number, price: number): void {
    if (this.seenProtective.has(key)) return;
    this.seenProtective.add(key);
    if ((kind === 'stop' ? this.doc.stops : this.doc.targets).some((x) => x.account === account && x.t === t && x.price === price)) return;
    this.recordProtective(kind, account, symbol, t, price);
  }

  recordProtective(kind: 'stop' | 'target', account: string, symbol: Sym, t: number, price: number, contract?: string): void {
    (kind === 'stop' ? this.doc.stops : this.doc.targets).push({ account, contract: contract ?? rollInfo(symbol, t).contract, t, price });
    this.save(); this.invalidate();
  }

  /** Manual trade = an entry fill and an exit fill. */
  addManual(m: { account: string; symbol: Sym; side: Side; qty: number; entry: number; exit: number; entryTime: number; exitTime: number; stop: number | null; target: number | null; commission: number | null }, now: number): string {
    const id = `M${now.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    const contract = rollInfo(m.symbol, m.entryTime).contract, account = m.account || 'MANUAL';
    const half = m.commission != null ? m.commission / 2 : undefined;
    const base = { account, symbol: m.symbol, contract, qty: m.qty, source: 'manual' as const, simulated: false };
    this.doc.fills.push({ ...base, id: `${id}:in`, side: m.side, price: m.entry, t: m.entryTime, commission: half });
    this.doc.fills.push({ ...base, id: `${id}:out`, side: (-m.side) as Side, price: m.exit, t: m.exitTime, commission: half });
    if (m.stop != null) this.doc.stops.push({ account, contract, t: m.entryTime, price: m.stop });
    if (m.target != null) this.doc.targets.push({ account, contract, t: m.entryTime, price: m.target });
    this.freezeClosed('backfill');
    this.save(); this.invalidate();
    return `T:${id}:in`;
  }

  /** Delete a trade's fills (manual/imported only — broker fills are a record of what happened). */
  deleteTrade(tradeId: string): { ok: boolean; reason?: string } {
    const t = this.trades().find((x) => x.id === tradeId);
    if (!t) return { ok: false, reason: 'Trade not found' };
    if (t.source !== 'manual' && t.source !== 'imported') return { ok: false, reason: 'Broker-recorded trades cannot be deleted; tag them instead (e.g. "exclude").' };
    const ids = new Set(t.fillIds);
    this.doc.fills = this.doc.fills.filter((f) => !(ids.has(f.id) && f.account === t.account));
    delete this.doc.derived[tradeId];
    this.save(); this.invalidate();
    return { ok: true };
  }

  annotate(tradeId: string, patch: Partial<Annotation>, now: number): void {
    this.doc = annotate(this.doc, tradeId, patch, now);
    this.save(); this.invalidate();
  }

  updateDay(date: string, patch: Partial<DayNote>, now: number): void {
    const sch = daySchedule(date);
    this.doc = updateDay(this.doc, date, patch, now, sch.rth?.open ?? sch.close);
    this.save(); this.invalidate();
  }

  upsertSetup(name: string, def: Omit<SetupDef, 'name' | 'createdAt'> | null, now: number): void {
    this.doc = upsertSetup(this.doc, name, def, now);
    this.save(); this.invalidate();
  }

  /** 1-minute bars around a trade for the replay chart, if still stored. */
  bars(tradeId: string): { bars: Bar[]; feed: string; simulated: boolean } | null {
    const t = this.trades().find((x) => x.id === tradeId);
    if (!t) return null;
    const pad = Math.max(20 * 60_000, (t.exitTime - t.entryTime) * 0.6);
    const src = this.env.source();
    return { bars: this.env.hub().rawBars(t.symbol, '1m', t.entryTime - pad, t.exitTime + pad), feed: src.feed, simulated: src.simulated };
  }

  setSettings(s: Partial<JournalSettings>): void {
    this.doc.settings = { ...this.doc.settings, ...s };
    this.save(); this.invalidate();
  }

  /** Compute context and excursions for closed trades that don't have them yet, from stored bars. */
  freezeClosed(mode: 'at-close' | 'backfill'): number {
    const hub = this.env.hub(), src = this.env.source();
    const { trades } = groupFills(this.doc.fills, this.doc.settings.fees);
    let n = 0;
    for (const t of trades) {
      if (this.doc.derived[t.id]) continue;
      const m1 = hub.rawBars(t.symbol, '1m', t.entryTime - 21 * DAY, t.exitTime + 60_000);
      const covered = m1.length > 0 && m1[0].t <= t.entryTime && m1[m1.length - 1].t + 60_000 >= t.entryTime;
      if (!covered) continue; // no stored data for this period: leave it un-frozen rather than invent context
      const s1 = hub.rawBars(t.symbol, '1s', t.entryTime - 1000, t.exitTime);
      const stop = this.doc.stops.find((x) => x.account === t.account && x.contract === t.contract && x.t >= t.entryTime && x.t <= t.entryTime + 10_000)?.price ?? null;
      const target = this.doc.targets.find((x) => x.account === t.account && x.contract === t.contract && x.t >= t.entryTime && x.t <= t.entryTime + 10_000)?.price ?? null;
      const other = OTHER[t.symbol];
      const context = buildContext({
        symbol: t.symbol, asOf: t.entryTime, price: t.entryAvg, m1,
        daily: hub.rawBars(t.symbol, '1d', t.entryTime - 60 * DAY, t.entryTime),
        other: { symbol: other, m1: hub.rawBars(other, '1m', t.entryTime - 2 * DAY, t.entryTime) },
        events: this.env.events(), orderFlow: src.orderFlow,
        source: { feed: src.feed, simulated: src.simulated, delayed: src.delayed }, // describes the price data, not whether the fill was paper
      });
      this.doc.derived[t.id] = { excursion: excursion(t, s1, m1.filter((b) => b.t >= t.entryTime - 60_000), { stop, target }), context, frozen: mode, at: Date.now() };
      n++;
    }
    return n;
  }

  /**
   * Market conditions right now, as facet values (session, gap, opening range, VWAP band …), computed
   * with the same as-of context builder used for trade entries — so they compare like-for-like with
   * your history. Null when there is no recent stored data.
   */
  conditionsNow(symbol: Sym, now: number): Record<string, string> | null {
    const hub = this.env.hub(), src = this.env.source();
    const m1 = hub.rawBars(symbol, '1m', now - 21 * DAY, now);
    if (!m1.length || now - m1[m1.length - 1].t > 15 * 60_000) return null;
    const other = OTHER[symbol];
    const context = buildContext({
      symbol, asOf: now, price: m1[m1.length - 1].c, m1, daily: hub.rawBars(symbol, '1d', now - 60 * DAY, now),
      other: { symbol: other, m1: hub.rawBars(other, '1m', now - 2 * DAY, now) }, events: this.env.events(), orderFlow: src.orderFlow,
      source: { feed: src.feed, simulated: src.simulated, delayed: src.delayed },
    });
    // A probe "trade" at this instant: only its market-condition facets are used.
    const probe = { id: 'probe', account: '', symbol, contract: '', side: 1, qty: 1, maxPos: 1, entryAvg: 0, exitAvg: 0, entryTime: now, exitTime: now, fillIds: [], gross: 0, costs: 0, net: 0, points: 0, ticks: 0,
      tradingDate: tradingDate(now), session: sessionBucket(now), simulated: false, source: 'manual', outcome: 'breakeven', risk: { stop: null, stopChanges: [], riskPoints: null, riskDollars: null, r: null, source: null, missing: 'no-stop' },
      target: null, excursion: null, context, frozen: null, annotation: { setup: '', strategy: '', notes: '', tags: [], screenshots: [], grade: null } } as unknown as JournalTradeV2;
    return { ...facetsOf([probe]).values[0], ...(src.simulated ? { dataNote: 'simulated prices' } : {}) };
  }

  // ── Import / backup ──────────────────────────────────────────────────────
  /**
   * Preview (commit=false) or apply a CSV import. Applying snapshots the journal first, adds only new fills
   * (see planImport), records the batch so it can be undone, and freezes context where bars are stored.
   */
  async importCsv(text: string, opts: ImportOptions & { keepLikelyRecorded?: boolean; file?: string }, commit: boolean, now = Date.now()): Promise<{ plan: Omit<ImportPlan, 'fills' | 'add'> & { newFills: number; newTrades: number; net: number; sample: { contract: string; side: number; qty: number; price: number; t: number }[] }; batchId?: string }> {
    const parsed = parseImport(text, opts);
    const plan = planImport(parsed, this.doc.fills, { keepLikelyRecorded: opts.keepLikelyRecorded });
    const before = new Set(this.trades().map((t) => t.id));
    const after = buildTrades({ ...this.doc, fills: [...this.doc.fills, ...plan.add] }).filter((t) => !before.has(t.id));
    const { open } = groupFills([...this.doc.fills, ...plan.add], this.doc.settings.fees);
    const touched = new Set(plan.add.map((f) => f.account + '|' + f.contract));
    const dangling = open.filter((o) => touched.has(o.account + '|' + o.contract));
    if (dangling.length) plan.warnings.push(`After this import ${dangling.map((o) => `${o.account} ${o.contract} is ${o.qty > 0 ? 'long' : 'short'} ${Math.abs(o.qty)}`).join('; ')} with no closing fill. If the file starts or ends mid-position, export a wider date range.`);
    const { fills: _f, add, ...rest } = plan;
    const summary = { ...rest, newFills: add.length, newTrades: after.length, net: Math.round(after.reduce((a, t) => a + t.net, 0) * 100) / 100, sample: add.slice(0, 8).map((f) => ({ contract: f.contract, side: f.side, qty: f.qty, price: f.price, t: f.t })) };
    if (!commit || !add.length) return { plan: summary };
    await this.snapshot('before-import', now);
    const batchId = `I${now.toString(36)}`;
    this.doc.fills.push(...add);
    this.doc.imports = [...this.doc.imports, { id: batchId, at: now, file: (opts.file ?? 'import.csv').slice(0, 120), preset: plan.preset?.id ?? 'custom', fills: add.map((f) => f.account + '|' + f.id), trades: after.length }];
    this.freezeClosed('backfill');
    this.save(); this.invalidate();
    return { plan: summary, batchId };
  }

  /** Remove the fills a CSV import added (fills since deleted are ignored). Annotations are kept, harmlessly. */
  async undoImport(batchId: string, now = Date.now()): Promise<{ ok: boolean; reason?: string; removed?: number }> {
    const b = this.doc.imports.find((x) => x.id === batchId);
    if (!b) return { ok: false, reason: 'Import not found' };
    await this.snapshot('before-undo-import', now);
    const keys = new Set(b.fills);
    const n = this.doc.fills.length;
    this.doc.fills = this.doc.fills.filter((f) => !keys.has(f.account + '|' + f.id));
    this.doc.imports = this.doc.imports.filter((x) => x.id !== batchId);
    this.save(); this.invalidate();
    return { ok: true, removed: n - this.doc.fills.length };
  }

  backupDoc(now = Date.now()): Backup { return makeBackup(this.doc, now); }

  /** Preview or apply a restore. 'replace' swaps in the backup; 'merge' only adds what's missing. A snapshot is always taken first. */
  async restore(raw: unknown, mode: 'replace' | 'merge', commit: boolean, now = Date.now()): Promise<{ ok: boolean; reason?: string; current?: ReturnType<typeof countsOf>; incoming?: ReturnType<typeof countsOf>; added?: Record<string, number>; conflicts?: number; warnings?: string[]; exportedAt?: string | null; snapshot?: string }> {
    const r = readBackup(raw);
    if ('error' in r) return { ok: false, reason: r.error };
    const merged = mode === 'merge' ? mergeJournals(this.doc, r.doc) : null;
    const res = { ok: true, current: countsOf(this.doc), incoming: countsOf(r.doc), added: merged?.added, conflicts: merged?.conflicts, warnings: r.warnings, exportedAt: r.exportedAt };
    if (!commit) return res;
    const snap = await this.snapshot(mode === 'merge' ? 'before-merge' : 'before-restore', now);
    this.doc = merged ? merged.doc : r.doc;
    this.freezeClosed('backfill');
    await this.saveNow(); this.invalidate();
    return { ...res, snapshot: snap };
  }

  /** Write the current document to backups/journal-<label>-<time>.json; keeps the newest 20 such files. */
  private async snapshot(label: string, now: number): Promise<string> {
    const dir = path.join(this.dir, 'backups');
    await fs.mkdir(dir, { recursive: true });
    const name = `journal-${label}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`;
    await fs.writeFile(path.join(dir, name), JSON.stringify(this.doc));
    const snaps = (await fs.readdir(dir)).filter((f) => /^journal-before-[a-z-]+-\d{4}-.*\.json$/.test(f)).sort((a, b) => a.slice(-29).localeCompare(b.slice(-29)));
    for (const f of snaps.slice(0, Math.max(0, snaps.length - 20))) await fs.unlink(path.join(dir, f)).catch(() => {});
    return name;
  }

  /** Write any pending change now (before a restart, a switchover or a stop). */
  async flush(): Promise<void> { if (this.timer) await this.saveNow(); else await this.writing.catch(() => undefined); }

  private writing: Promise<void> = Promise.resolve();
  /** Writes are serialized: two saves never race on the same temporary file. */
  private saveNow(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const next = this.writing.catch(() => undefined).then(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(this.file + '.tmp', JSON.stringify(this.doc));
      await fs.rename(this.file + '.tmp', this.file);
    });
    this.writing = next;
    return next;
  }

  trades(): JournalTradeV2[] {
    if (!this.cache) this.cache = { trades: buildTrades(this.doc) };
    return this.cache.trades;
  }

  view(): JournalView {
    const trades = this.trades();
    const { open } = groupFills(this.doc.fills, this.doc.settings.fees);
    const summary = summarize(trades.map((t) => ({ net: t.net, r: t.risk.r, outcome: t.outcome, exitTime: t.exitTime, tradingDate: t.tradingDate, costs: t.costs, gross: t.gross })));
    return { schemaVersion: this.doc.schemaVersion, trades, open, summary, settings: this.doc.settings, edits: this.doc.edits.slice(-2000), days: this.doc.days, setups: this.doc.setups, imports: this.doc.imports.map(({ fills, ...b }) => ({ ...b, fills: fills.length })) };
  }

  private save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.saveNow().catch((e) => console.error('[journal] save failed', e));
    }, 300);
  }

  /** One backup per calendar day, keeping the last 30. */
  async backup(now = Date.now()): Promise<void> {
    try {
      if (!existsSync(this.file)) return;
      const dir = path.join(this.dir, 'backups');
      await fs.mkdir(dir, { recursive: true });
      const name = `journal-${new Date(now).toISOString().slice(0, 10)}.json`;
      if (!existsSync(path.join(dir, name))) await fs.copyFile(this.file, path.join(dir, name));
      const files = (await fs.readdir(dir)).filter((f) => /^journal-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      for (const f of files.slice(0, Math.max(0, files.length - BACKUP_DAYS))) await fs.unlink(path.join(dir, f));
    } catch (e) { console.error('[journal] backup failed', e); }
  }
}
