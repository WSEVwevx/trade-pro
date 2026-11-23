/**
 * Journal store: journal.json (fills + testimony), bars.json and media.json (evidence), and derived.json (a cache that
 * can be deleted at any time). Nothing here can create a trade except recording one that happened.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { JournalTrade, Side, Sym } from '../shared/types';
import { groupFills, riskOf, type JFill, type TradeCore } from '../shared/journal/model';
import { rollInfo } from '../shared/journal/spec';
import { asKnown, buildTrades, canonical, emptyJournal, fillKey, liveFills, notesOf, primaryChecksum, settingsOf, testify, useHash, verifyChain, type Evidence, type JournalDoc, type NewEntry, type Notes, type Trade } from '../shared/journal/doc';
import { loadJournal, migrateV1, readV2, type DocV2 } from '../shared/journal/migrate';
import { BarStore, addBars, emptyBars, evidenceFrom, loadBars, parseBars, type BarsDoc } from '../shared/journal/bars';
import { planLock } from '../shared/journal/blind';
import { countsOf, makeBackup, mergeJournals, readBackup, type Backup } from '../shared/journal/backup';
import { parseImport, planImport, type ImportOptions, type ImportPlan } from '../shared/journal/importer';

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
useHash(sha);

const BACKUP_DAYS = 30;
const MAX_MEDIA = 40 * 1024 * 1024, MAX_ITEM = 6 * 1024 * 1024;
export interface MediaDoc { schemaVersion: 1; items: Record<string, { mime: string; at: number; name: string; data: string }> }
export interface JournalView {
  rev: string; at: number;
  trades: Trade[]; notes: Notes; open: ReturnType<typeof groupFills>['open'];
  imports: { id: string; at: number; file: string; preset: string; fills: number; trades: number; undone: boolean }[];
  bars: Partial<Record<Sym, string[]>>;
  voided: number; chain: { ok: boolean; count: number; heads: number }; media: number; mediaBytes: number;
  problem: string | null; asOf: number | null;
}

/** Trades, net and R must survive a migration unchanged. Returns the differences. */
export function compareV2(d: DocV2, doc: JournalDoc): string[] {
  const fees = settingsOf(notesOf(doc.testimony)).fees, arp = (d.settings.assumedRiskPoints ?? {}) as Record<string, number>;
  const old = groupFills(d.fills as unknown as JFill[], fees).trades, neu = new Map(buildTrades(doc).trades.map((t) => [t.id, t]));
  const out: string[] = [];
  if (old.length !== neu.size) out.push(`trades ${old.length} → ${neu.size}`);
  for (const t of old) {
    const n = neu.get(t.id), setup = d.annotations[t.id]?.setup ?? '';
    if (!n) { out.push(`${t.id} is missing`); continue; }
    const r = riskOf(t, d.stops, { assumedRiskPoints: setup ? arp[setup] ?? null : null }).r;
    if (n.net !== t.net) out.push(`${t.id} net ${t.net} → ${n.net}`);
    if (n.risk.r !== r) out.push(`${t.id} R ${r} → ${n.risk.r}`);
  }
  if (d.fills.length !== doc.fills.length) out.push(`fills ${d.fills.length} → ${doc.fills.length}`);
  return out;
}

export class JournalStore {
  doc: JournalDoc = emptyJournal();
  bars: BarsDoc = emptyBars();
  media: MediaDoc = { schemaVersion: 1, items: {} };
  /** Set when the file on disk could not be read: everything is read-only until a restore. */
  problem: string | null = null;
  private file: string;
  private timer: NodeJS.Timeout | null = null;
  private cache: { trades: Trade[]; open: ReturnType<typeof groupFills>['open']; notes: Notes } | null = null;
  private store = new BarStore(this.bars);
  private derived = new Map<string, Evidence>();
  private chain = { ok: true, count: 0, heads: 0 };
  private queue: TradeCore[] = [];
  private used = new Set<string>();
  private working = false;
  rev = 0;

  constructor(private dir: string, legacy: { trades: JournalTrade[]; positions: { account: string; symbol: string; qty: number; avg: number }[] }, private env: { writable: boolean; changed: () => void }) {
    this.file = path.join(dir, 'journal.json');
    this.load(legacy);
    const readJson = (n: string) => { try { return JSON.parse(readFileSync(path.join(dir, n), 'utf8')) as unknown; } catch { return null; } };
    this.bars = loadBars(readJson('bars.json'));
    this.store = new BarStore(this.bars);
    const m = readJson('media.json') as MediaDoc | null;
    if (m?.schemaVersion === 1 && m.items) this.media = m;
    const d = readJson('derived.json') as { key?: string; items?: Record<string, Evidence> } | null;
    if (d?.key === this.derivedKey() && d.items) this.derived = new Map(Object.entries(d.items));
    this.checkChain();
    if (this.env.writable) void this.backup();
  }

  private load(legacy: { trades: JournalTrade[]; positions: { account: string; symbol: string; qty: number; avg: number }[] }) {
    const now = Date.now();
    let from = 3, text: string | null = null;
    if (existsSync(this.file)) {
      try {
        text = readFileSync(this.file, 'utf8');
        const raw = JSON.parse(text) as Record<string, unknown>;
        const r = loadJournal(raw, now);
        from = r.from; this.doc = r.doc;
        if (from === 2) {
          const diff = compareV2(readV2(raw), r.doc);
          if (diff.length) throw new Error(`the upgrade would change results (${diff.slice(0, 3).join('; ')})`);
          if (this.env.writable) this.keepOld(text, now);
        }
      } catch (e) {
        this.problem = `The journal file could not be used: ${(e as Error).message}. It has been left untouched and nothing can be written. Restore a backup in Settings, or see docs/OPERATIONS.md.`;
        console.error('[journal]', this.problem);
        this.doc = this.newestSnapshot(now) ?? emptyJournal();
        return;
      }
    }
    const before = this.doc;
    this.doc = migrateV1(this.doc, legacy.trades, now);
    // An open paper position is marked abandoned. No closing fill is made up.
    const notes = notesOf(this.doc.testimony), add: NewEntry[] = [];
    const openPaper = [...legacy.positions.filter((p) => p.qty !== 0).map((p) => ({ key: `${p.account}|${p.symbol}`, qty: p.qty, avg: p.avg })), ...groupFills(liveFills(this.doc)).open.filter((o) => /paper/i.test(o.account)).map((o) => ({ key: `${o.account}|${o.contract}`, qty: o.qty, avg: o.avg }))];
    for (const p of openPaper) if (!notes[`position:${p.key}`]) add.push({ subject: `position:${p.key}`, field: 'abandoned', value: { reason: 'Open paper position when trading was removed from the app. No exit was recorded.', qty: p.qty, avg: p.avg }, basis: 'migrated' });
    this.doc = testify(this.doc, add, now);
    if (this.env.writable && (from !== 3 || this.doc !== before)) { void this.saveNow().catch((e) => console.error('[journal] save failed', e)); if (from !== 3) console.log(`[journal] upgraded schema ${from} → 3 (${this.doc.fills.length} fills, ${this.doc.testimony.length} entries); the old file is kept in backups/`); }
  }

  /** Byte copy of the old file, read back and migrated again before the new one is ever written. */
  private keepOld(text: string, now: number) {
    const dir = path.join(this.dir, 'backups');
    mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `journal-schema2-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(f, text);
    const again = readFileSync(f, 'utf8');
    if (sha(again) !== sha(text)) throw new Error('the safety copy could not be verified');
    if (primaryChecksum(loadJournal(JSON.parse(again), now).doc) !== primaryChecksum(this.doc)) throw new Error('the safety copy does not migrate to the same journal');
  }
  private newestSnapshot(now: number): JournalDoc | null {
    try {
      const dir = path.join(this.dir, 'backups');
      for (const f of readdirSync(dir).filter((x) => /^journal-.*\.json$/.test(x)).map((x) => ({ x, t: x.match(/\d{4}-\d{2}-\d{2}.*/)?.[0] ?? '' })).sort((a, b) => (a.t < b.t ? 1 : -1))) {
        try { return loadJournal(JSON.parse(readFileSync(path.join(dir, f.x), 'utf8')), now).doc; } catch { /* next */ }
      }
    } catch { /* none */ }
    return null;
  }

  get readOnly() { return this.problem !== null; }
  private checkChain() { const c = verifyChain(this.doc.testimony); this.chain = { ok: c.ok, count: c.count, heads: c.heads }; if (!c.ok) console.error('[journal] testimony seals do not match:', c.broken.slice(0, 5).join(', ')); }
  private touch() { this.cache = null; this.rev++; this.env.changed(); }

  /** Rules that depend on what is already written. Returns the reason an entry is refused, or null. */
  refuses(e: NewEntry, now: number): string | null {
    const has = (f: string) => this.trades().notes[e.subject]?.[f] !== undefined;
    if (e.subject.startsWith('day:') && e.field === 'plan' && now >= planLock(e.subject.slice(4)) && e.wrote === undefined) return 'The plan locked at the open. Use the session notes instead.';
    if ((e.field === 'sealed' || e.field === 'protocol') && has(e.field)) return 'This is sealed and cannot be changed. Withdraw it and write a new one.';
    return null;
  }
  /** Every comparison ever made, in the order first made. */
  compared(): string[] { return [...this.ledger()]; }
  private ledger(): Set<string> { const s = new Set<string>(); for (const e of this.doc.testimony) if (e.subject === 'ledger' && e.field === 'compared') for (const k of e.value as string[]) s.add(k); return s; }
  /** Count new comparisons. Returns how many have ever been made. */
  countComparisons(keys: string[], now = Date.now()): number {
    const seen = this.ledger(), fresh = [...new Set(keys)].filter((k) => !seen.has(k));
    for (let i = 0; i < fresh.length; i += 2000) this.testify([{ subject: 'ledger', field: 'compared', value: fresh.slice(i, i + 2000) }], now);
    return seen.size + fresh.length;
  }

  // ── Writing ───────────────────────────────────────────────────────────────
  testify(list: NewEntry[], now = Date.now()): void {
    if (this.readOnly) throw new Error(this.problem!);
    if (!list.length) return;
    this.doc = testify(this.doc, list, now);
    this.chain.count = this.doc.testimony.length;
    this.save(); this.touch();
  }

  /** A trade that happened, typed by hand: an entry fill and an exit fill. */
  addTyped(m: { account: string; symbol: Sym; side: Side; qty: number; entry: number; exit: number; entryTime: number; exitTime: number; commission: number | null; simulated: boolean }, now: number): string {
    if (this.readOnly) throw new Error(this.problem!);
    const id = `M${now.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`, contract = rollInfo(m.symbol, m.entryTime).contract;
    const half = m.commission != null ? Math.round(m.commission * 50) / 100 : undefined;
    const base = { account: m.account || 'TYPED', symbol: m.symbol, contract, qty: m.qty, source: 'typed' as const, simulated: m.simulated, rec: now };
    this.doc = { ...this.doc, fills: [...this.doc.fills, { ...base, id: `${id}:in`, side: m.side, price: m.entry, t: m.entryTime, commission: half }, { ...base, id: `${id}:out`, side: (-m.side) as Side, price: m.exit, t: m.exitTime, commission: half != null ? Math.round((m.commission! - half) * 100) / 100 : undefined }] };
    void this.saveNow().catch((e) => console.error('[journal] save failed', e)); this.touch();
    return `T:${id}:in`;
  }

  /** Withdraw a typed or imported trade's fills from the calculations (or put them back). Nothing is deleted. */
  setVoid(tradeId: string, off: boolean, reason: string, now = Date.now()): { ok: boolean; reason?: string } {
    if (this.readOnly) return { ok: false, reason: this.problem! };
    const pool = off ? this.doc.fills : this.doc.fills.filter((f) => this.doc.voids.some((v) => v.key === fillKey(f)));
    const t = groupFills(pool).trades.find((x) => x.id === tradeId);
    if (!t) return { ok: false, reason: 'Trade not found' };
    if (off && t.source !== 'typed' && t.source !== 'imported') return { ok: false, reason: 'A trade recorded by a broker link is a record of what happened. Tag it instead.' };
    const ids = new Set(t.fillIds.map((i) => `${t.account}|${i}`));
    this.doc = { ...this.doc, voids: [...this.doc.voids, ...[...ids].map((key) => ({ key, at: now, reason: reason.slice(0, 200), ...(off ? {} : { back: true as const }) }))] };
    this.save(); this.touch();
    return { ok: true };
  }

  async importCsv(text: string, opts: ImportOptions & { keepLikelyRecorded?: boolean; file?: string }, commit: boolean, now = Date.now()): Promise<{ plan: Omit<ImportPlan, 'fills' | 'add'> & { newFills: number; newTrades: number; net: number; sample: { contract: string; side: number; qty: number; price: number; t: number }[] }; batchId?: string; tradeIds?: string[] }> {
    const parsed = parseImport(text, opts);
    const live = liveFills(this.doc), plan = planImport(parsed, live, { keepLikelyRecorded: opts.keepLikelyRecorded });
    const before = new Set(this.trades().trades.map((t) => t.id)), fees = settingsOf(this.trades().notes).fees;
    // Fills imported before and since undone come back as the same fills.
    const known = new Set(this.doc.fills.map(fillKey));
    const fresh = plan.add.filter((f) => !known.has(fillKey(f))).map((f) => ({ ...f, rec: now })), back = plan.add.filter((f) => known.has(fillKey(f)));
    const g = groupFills([...live, ...plan.add], fees), after = g.trades.filter((t) => !before.has(t.id));
    const touched = new Set(plan.add.map((f) => f.account + '|' + f.contract)), dangling = g.open.filter((o) => touched.has(o.account + '|' + o.contract));
    if (dangling.length) plan.warnings.push(`After this import ${dangling.map((o) => `${o.account} ${o.contract} is ${o.qty > 0 ? 'long' : 'short'} ${Math.abs(o.qty)}`).join('; ')} with no closing fill. If the file starts or ends mid-position, export a wider date range.`);
    const { fills: _f, add, ...rest } = plan;
    const summary = { ...rest, newFills: add.length, newTrades: after.length, net: Math.round(after.reduce((a, t) => a + t.net, 0) * 100) / 100, sample: add.slice(0, 8).map((f) => ({ contract: f.contract, side: f.side, qty: f.qty, price: f.price, t: f.t })) };
    if (!commit || !add.length || this.readOnly) return { plan: summary };
    await this.snapshot('before-import', now);
    const batchId = `I${now.toString(36)}`;
    this.doc = { ...this.doc, fills: [...this.doc.fills, ...fresh], voids: [...this.doc.voids, ...back.map((f) => ({ key: fillKey(f), at: now, reason: 'imported again', back: true as const }))], imports: [...this.doc.imports, { id: batchId, at: now, file: (opts.file ?? 'import.csv').slice(0, 120), preset: plan.preset?.id ?? 'custom', fills: add.map(fillKey), trades: after.length }] };
    await this.saveNow(); this.touch();
    return { plan: summary, batchId, tradeIds: after.map((t) => t.id) };
  }
  async undoImport(batchId: string, now = Date.now()): Promise<{ ok: boolean; reason?: string; removed?: number }> {
    const b = this.doc.imports.find((x) => x.id === batchId);
    if (!b) return { ok: false, reason: 'Import not found' };
    if (this.readOnly) return { ok: false, reason: this.problem! };
    const live = new Set(liveFills(this.doc).map(fillKey)), keys = b.fills.filter((k) => live.has(k));
    this.doc = { ...this.doc, voids: [...this.doc.voids, ...keys.map((key) => ({ key, at: now, reason: `undid import ${b.file}`.slice(0, 200) }))] };
    await this.saveNow(); this.touch();
    return { ok: true, removed: keys.length };
  }

  async importBars(text: string, o: { tz: string; symbol?: Sym; file: string }, commit: boolean, now = Date.now()) {
    const p = parseBars(text, o);
    const traded = new Set(this.trades().trades.filter((t) => p.symbol && t.symbol.replace('M', '') === p.symbol.replace('M', '')).map((t) => t.tradingDate));
    const r = p.symbol ? addBars(this.bars, { symbol: p.symbol, bars: p.bars, id: `B${now.toString(36)}`, at: now, file: o.file.slice(0, 120) }, traded) : null;
    const res = { symbol: p.symbol, rows: p.rows, bars: p.bars.length, errors: p.errors, warnings: p.warnings, kept: r?.kept ?? 0, days: r?.days ?? 0, ignored: r?.ignored ?? 0, conflicts: r?.conflicts ?? [] };
    if (commit && r && r.days && !this.readOnly) {
      this.bars = r.doc; this.store = new BarStore(this.bars); this.derived.clear();
      await this.write('bars.json', JSON.stringify(this.bars));
      this.touch();
    }
    return { ok: true, ...res };
  }

  addMedia(mime: string, name: string, data: string, now = Date.now()): { ok: boolean; id?: string; reason?: string } {
    if (this.readOnly) return { ok: false, reason: this.problem! };
    if (!/^(image\/(png|jpeg|webp|gif)|audio\/(webm|ogg|mp4|mpeg|wav))$/.test(mime)) return { ok: false, reason: 'Only PNG, JPEG, WebP or GIF images and WebM, OGG, MP4, MP3 or WAV audio can be attached.' };
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { ok: false, reason: 'The file was damaged on the way. Try again.' };
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_ITEM) return { ok: false, reason: `The file is ${(bytes.length / 1048576).toFixed(1)} MB; the limit is 6 MB.` };
    const id = sha(bytes);
    if (!this.media.items[id]) {
      if (this.mediaBytes() + data.length > MAX_MEDIA) return { ok: false, reason: 'The journal holds its maximum of 40 MB of images and audio. Remove some, or keep the file elsewhere and note its name.' };
      this.media = { ...this.media, items: { ...this.media.items, [id]: { mime, at: now, name: name.slice(0, 120), data } } };
      void this.write('media.json', JSON.stringify(this.media)).catch((e) => console.error('[media] save failed', e));
    }
    return { ok: true, id };
  }
  private mediaBytes() { return Object.values(this.media.items).reduce((n, i) => n + i.data.length, 0); }

  // ── Backup and restore ───────────────────────────────────────────────────
  backupDoc(now = Date.now()): Backup { return makeBackup(this.doc, now, { ...(this.bars.sets.length ? { bars: this.bars } : {}), ...(Object.keys(this.media.items).length ? { media: this.media } : {}) }); }
  async restore(raw: unknown, mode: 'replace' | 'merge', commit: boolean, now = Date.now()) {
    const r = readBackup(raw, now);
    if ('error' in r) return { ok: false as const, reason: r.error };
    const merged = mode === 'merge' ? mergeJournals(this.doc, r.doc) : null;
    const res = { ok: true as const, current: countsOf(this.doc, { bars: this.bars, media: this.media }), incoming: countsOf(r.doc, r.extras), added: merged?.added, conflicts: merged?.conflicts, warnings: r.warnings, exportedAt: r.exportedAt, from: r.from };
    if (!commit) return res;
    const snap = await this.snapshot(mode === 'merge' ? 'before-merge' : 'before-restore', now);
    if (this.problem && existsSync(this.file)) await fs.copyFile(this.file, `${this.file}.unreadable-${now}`);
    this.doc = merged ? merged.doc : r.doc;
    this.problem = null;
    if (r.extras.bars) {
      const inc = loadBars(r.extras.bars);
      this.bars = mode === 'replace' ? inc : { ...this.bars, sets: [...this.bars.sets, ...inc.sets.filter((s) => !this.bars.sets.some((x) => x.id === s.id))], days: Object.fromEntries([...new Set([...Object.keys(this.bars.days), ...Object.keys(inc.days)])].map((k) => [k, { ...inc.days[k as Sym], ...this.bars.days[k as Sym] }])) };
      this.store = new BarStore(this.bars); this.derived.clear();
      await this.write('bars.json', JSON.stringify(this.bars));
    }
    const m = r.extras.media as MediaDoc | undefined;
    // Media is content-addressed, so a union loses nothing; every item is checked against its own id.
    if (m?.items) { for (const [id, it] of Object.entries(m.items)) if (!this.media.items[id] && typeof it?.data === 'string' && sha(Buffer.from(it.data, 'base64')) === id) this.media.items[id] = it; await this.write('media.json', JSON.stringify(this.media)); }
    this.checkChain();
    await this.saveNow(); this.touch();
    return { ...res, snapshot: snap };
  }
  private async snapshot(label: string, now: number): Promise<string> {
    const dir = path.join(this.dir, 'backups');
    await fs.mkdir(dir, { recursive: true });
    const name = `journal-${label}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`;
    await fs.writeFile(path.join(dir, name), JSON.stringify(this.doc));
    const snaps = (await fs.readdir(dir)).filter((f) => /^journal-before-(import|merge|restore)-\d{4}-.*\.json$/.test(f)).sort((a, b) => a.slice(-29).localeCompare(b.slice(-29)));
    for (const f of snaps.slice(0, Math.max(0, snaps.length - 20))) await fs.unlink(path.join(dir, f)).catch(() => undefined);
    return name;
  }
  async backup(now = Date.now()): Promise<void> {
    try {
      if (!existsSync(this.file) || this.problem) return;
      const dir = path.join(this.dir, 'backups');
      await fs.mkdir(dir, { recursive: true });
      const name = `journal-${new Date(now).toISOString().slice(0, 10)}.json`;
      if (!existsSync(path.join(dir, name))) await fs.copyFile(this.file, path.join(dir, name));
      const files = (await fs.readdir(dir)).filter((f) => /^journal-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      for (const f of files.slice(0, Math.max(0, files.length - BACKUP_DAYS))) await fs.unlink(path.join(dir, f));
    } catch (e) { console.error('[journal] backup failed', e); }
  }

  // ── Saving ───────────────────────────────────────────────────────────────
  async flush(): Promise<void> { if (this.timer) await this.saveNow(); else await this.writing.catch(() => undefined); }
  private writing: Promise<void> = Promise.resolve();
  private write(name: string, text: string): Promise<void> {
    if (!this.env.writable) return Promise.resolve();
    const next = this.writing.catch(() => undefined).then(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      const f = path.join(this.dir, name), tmp = f + '.tmp';
      await fs.writeFile(tmp, text);
      // OneDrive or an indexer can hold the file for a moment.
      for (let i = 0; ; i++) { try { await fs.rename(tmp, f); break; } catch (e) { if (i >= 8 || !/EPERM|EBUSY|EACCES/.test(String((e as { code?: string }).code))) throw e; await new Promise((r) => setTimeout(r, 50 * 2 ** i)); } }
    });
    this.writing = next;
    return next;
  }
  private saveNow(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.problem) return Promise.resolve();
    return this.write('journal.json', JSON.stringify(this.doc));
  }
  private save(): void { if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.saveNow().catch((e) => console.error('[journal] save failed', e)); }, 150); }

  // ── Derived ──────────────────────────────────────────────────────────────
  private derivedKey() { return sha(canonical({ v: 1, sets: this.bars.sets.map((s) => s.id), days: Object.fromEntries(Object.entries(this.bars.days).map(([k, v]) => [k, Object.keys(v ?? {}).length])) })); }
  private evKey(t: TradeCore, stop: number | null, target: number | null) { return `${t.id}|${stop ?? ''}|${target ?? ''}|${t.exitTime}`; }
  /** Evidence is computed a few trades at a time, so a large journal never blocks the server. */
  private evidence = (t: TradeCore, stop: number | null, target: number | null): Evidence | null => {
    if (!this.store.source(t.symbol, t.tradingDate)) return null;
    const k = this.evKey(t, stop, target), hit = this.derived.get(k);
    this.used.add(k);
    if (hit) return hit;
    this.queue.push({ ...t, ...( { _k: k, _s: stop, _t: target } as object) } as TradeCore);
    return null;
  };
  private async work() {
    if (this.working) return;
    this.working = true;
    const f = evidenceFrom(this.store);
    while (this.queue.length) {
      const t0 = performance.now();
      while (this.queue.length && performance.now() - t0 < 25) {
        const t = this.queue.pop() as TradeCore & { _k: string; _s: number | null; _t: number | null };
        if (!this.derived.has(t._k)) this.derived.set(t._k, f(t, t._s, t._t) ?? { exc: null, held: null, cx: null, path: null });
      }
      await new Promise((r) => setImmediate(r));
    }
    this.working = false;
    void this.write('derived.json', JSON.stringify({ key: this.derivedKey(), items: Object.fromEntries([...this.derived].filter(([k]) => this.used.has(k)).sort(([a], [b]) => (a < b ? -1 : 1))) })).catch(() => undefined);
    this.touch();
  }
  trades(): NonNullable<JournalStore['cache']> {
    if (!this.cache) {
      const notes = notesOf(this.doc.testimony);
      this.queue = []; this.used.clear();
      this.cache = { ...buildTrades(this.doc, this.evidence, notes), notes };
      if (this.queue.length) setImmediate(() => void this.work());
    }
    return this.cache;
  }
  /** True while bar evidence is still being computed. */
  get busy() { return this.working || this.queue.length > 0; }

  view(at: number | null = null): JournalView {
    const past = at !== null ? asKnown(this.doc, at) : null;
    const c = past ? { ...buildTrades(past), notes: notesOf(past.testimony) } : this.trades();
    const live = new Set(liveFills(this.doc).map(fillKey));
    return {
      rev: `${this.rev}`, at: Date.now(), trades: c.trades, notes: c.notes, open: c.open,
      imports: (past ?? this.doc).imports.map(({ fills, ...b }) => ({ ...b, fills: fills.length, undone: !fills.some((k) => live.has(k)) })),
      bars: Object.fromEntries(Object.entries(this.bars.days).map(([k, v]) => [k, Object.keys(v ?? {}).sort()])),
      voided: this.doc.fills.length - live.size, chain: this.chain, media: Object.keys(this.media.items).length, mediaBytes: this.mediaBytes(), problem: this.problem, asOf: at,
    };
  }
  history(subject: string) { return this.doc.testimony.filter((e) => e.subject === subject || e.subject === `grade:${subject}`); }
  fillsOf(t: Trade): JFill[] { const ids = new Set(t.fillIds); return this.doc.fills.filter((f) => f.account === t.account && ids.has(f.id)); }
  barStore() { return this.store; }
  find(id: string): Trade | null { return this.trades().trades.find((t) => t.id === id) ?? null; }
  checksum() { return primaryChecksum(this.doc); }
}
