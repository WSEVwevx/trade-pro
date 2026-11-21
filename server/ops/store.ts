/**
 * Where encrypted backups go. Two implementations behind one interface:
 *  - LocalDirStore: a folder (tests, a USB drive, a second disk). Prunes by tier age itself.
 *  - ParStore: an Oracle Object Storage pre-authenticated request (PAR) URL with read, write and listing,
 *    scoped to one bucket. A PAR cannot delete, so expiry is done by the bucket's lifecycle rules.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expired } from '../../shared/ops/backupPlan';

export interface BackupStore {
  readonly label: string;
  put(name: string, data: Uint8Array): Promise<void>;
  get(name: string): Promise<Uint8Array>;
  list(prefix?: string): Promise<string[]>;
  /** Remove expired copies where the store allows it (local only). Returns how many were removed. */
  prune(now: number): Promise<number>;
}

const safe = (name: string) => {
  if (!/^[a-z]+\/[A-Za-z0-9.-]+$/.test(name)) throw new Error(`Refusing unexpected object name "${name}"`);
  return name;
};

export class LocalDirStore implements BackupStore {
  constructor(private dir: string) {}
  get label() { return `folder ${this.dir}`; }
  async put(name: string, data: Uint8Array) {
    const file = path.join(this.dir, safe(name));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file + '.tmp', data);
    await fs.rename(file + '.tmp', file);
  }
  async get(name: string) { return new Uint8Array(await fs.readFile(path.join(this.dir, safe(name)))); }
  async list(prefix = '') {
    const out: string[] = [];
    for (const tier of ['hourly', 'daily', 'monthly']) {
      let files: string[] = [];
      try { files = await fs.readdir(path.join(this.dir, tier)); } catch { continue; }
      for (const f of files) if (f.endsWith('.age') && `${tier}/${f}`.startsWith(prefix)) out.push(`${tier}/${f}`);
    }
    return out.sort();
  }
  async prune(now: number) {
    let n = 0;
    for (const name of await this.list()) if (expired(name, now)) { await fs.rm(path.join(this.dir, name)); n++; }
    return n;
  }
}

export class ParStore implements BackupStore {
  private base: string;
  constructor(parUrl: string, private fetcher: typeof fetch = fetch) {
    const u = new URL(parUrl);
    if (u.protocol !== 'https:') throw new Error('The backup URL must be https');
    this.base = parUrl.endsWith('/') ? parUrl : parUrl + '/';
  }
  get label() { return 'Oracle Object Storage'; } // never print the PAR URL: it is a credential
  private url(name: string) { return this.base + safe(name).split('/').map(encodeURIComponent).join('/'); }
  private async ok(r: Response, what: string) { if (!r.ok) throw new Error(`${what} failed: HTTP ${r.status}`); return r; }
  async put(name: string, data: Uint8Array) {
    await this.ok(await this.fetcher(this.url(name), { method: 'PUT', body: new Blob([data as Uint8Array<ArrayBuffer>]), headers: { 'content-type': 'application/octet-stream' } }), 'Upload');
  }
  async get(name: string) {
    const r = await this.ok(await this.fetcher(this.url(name)), 'Download');
    return new Uint8Array(await r.arrayBuffer());
  }
  async list(prefix = '') {
    const out: string[] = [];
    let start: string | undefined;
    for (let page = 0; page < 50; page++) {
      const q = new URLSearchParams({ prefix, limit: '1000' }); if (start) q.set('start', start);
      const r = await this.ok(await this.fetcher(`${this.base}?${q}`), 'Listing');
      const j = await r.json() as { objects?: { name: string }[]; nextStartWith?: string };
      for (const o of j.objects ?? []) out.push(o.name);
      if (!j.nextStartWith) break;
      start = j.nextStartWith;
    }
    return out.sort();
  }
  async prune() { return 0; }
}

export function storeFrom(env: Record<string, string | undefined>, dataDir: string): BackupStore {
  if (env.TRADEPRO_BACKUP_PAR) return new ParStore(env.TRADEPRO_BACKUP_PAR);
  return new LocalDirStore(env.TRADEPRO_BACKUP_DIR ? path.resolve(env.TRADEPRO_BACKUP_DIR) : path.join(dataDir, 'offsite'));
}
