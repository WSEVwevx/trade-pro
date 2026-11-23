/**
 * Watched folder, for a local install only (TRADEPRO_WATCH=<folder>): every new or changed .csv/.tsv in it is
 * imported as an ordinary, undoable import. Files are read, never moved or changed. What was seen is kept in
 * data/watch.json so a restart does not import a file twice (imports are idempotent anyway).
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface Seen { [name: string]: string }
export interface Listed { name: string; size: number; mtime: number }
/** The files to read now: tables only, new or changed since last seen, and not still being written (quiet for 5 s). */
export function toRead(list: Listed[], seen: Seen, now: number): Listed[] {
  return list.filter((f) => /\.(csv|tsv|txt)$/i.test(f.name) && f.size > 0 && now - f.mtime > 5000 && seen[f.name] !== `${f.size}:${f.mtime}`);
}

export function startWatch(o: { dir: string; dataDir: string; tz: string; isPublic: boolean; importText: (text: string, file: string) => Promise<{ fills: number; reason?: string }>; log: (s: string) => void }): (() => void) | null {
  if (o.isPublic) { o.log('[watch] ignored: a watched folder is only for a local install'); return null; }
  if (!existsSync(o.dir)) { o.log(`[watch] folder not found: ${o.dir}`); return null; }
  const file = path.join(o.dataDir, 'watch.json');
  let seen: Seen = {};
  try { seen = JSON.parse(readFileSync(file, 'utf8')) as Seen; } catch { /* first run */ }
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const list = readdirSync(o.dir).map((name) => { try { const s = statSync(path.join(o.dir, name)); return s.isFile() ? { name, size: s.size, mtime: s.mtimeMs } : null; } catch { return null; } }).filter((x): x is Listed => !!x);
      for (const f of toRead(list, seen, Date.now())) {
        let text: string;
        try { text = readFileSync(path.join(o.dir, f.name), 'utf8'); } catch { continue; } // locked (OneDrive, an open editor): next time
        const r = await o.importText(text, f.name);
        o.log(`[watch] ${f.name}: ${r.reason ?? `${r.fills} new fills`}`);
        seen = { ...seen, [f.name]: `${f.size}:${f.mtime}` };
        writeFileSync(file, JSON.stringify(seen));
      }
    } finally { busy = false; }
  };
  const t = setInterval(() => void tick(), 30_000);
  void tick();
  o.log(`[watch] reading new files in ${o.dir} every 30 s`);
  return () => clearInterval(t);
}
