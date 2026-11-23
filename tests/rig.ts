/** Test helpers: a real server process on a temporary folder, and small fixtures. */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { etTime } from '../shared/journal/spec';
import type { JFill } from '../shared/journal/model';
import type { Bar, Side } from '../shared/types';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const tmp = (p = 'tp-') => mkdtempSync(path.join(tmpdir(), p));
/** ET wall clock → UTC ms. */
export const et = (date: string, hhmm: string) => { const [y, m, d] = date.split('-').map(Number), [h, mi] = hhmm.split(':').map(Number); return etTime(y, m - 1, d, h * 60 + mi); };
export const fill = (id: string, side: Side, qty: number, price: number, t: number, o: Partial<JFill> = {}): JFill =>
  ({ id, account: 'A', symbol: 'NQ', contract: 'NQZ6', side, qty, price, t, commission: 2.25, source: 'imported', simulated: false, rec: t + 3_600_000, ...o });
export const bar = (t: number, o: number, h: number, l: number, c: number, v = 100): Bar => ({ t, o, h, l, c, v });

export interface Srv { base: string; dir: string; log: () => string; get: (p: string) => Promise<Response>; post: (p: string, b: unknown) => Promise<{ status: number; body: Record<string, unknown> }>; stop: () => Promise<void> }
export const freePort = () => new Promise<number>((res, rej) => { const tryPort = (p: number) => { if (p > 8889) return rej(new Error('no free port in 8870-8889')); const s = net.createServer().once('error', () => tryPort(p + 1)).once('listening', () => s.close(() => res(p))).listen(p, '127.0.0.1'); }; tryPort(8870 + Math.floor(Math.random() * 12)); });
export async function server(opts: { dir?: string; env?: Record<string, string> } = {}): Promise<Srv> {
  const dir = opts.dir ?? tmp('tp-srv-'), port = await freePort();
  let out = '';
  const p: ChildProcess = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], { cwd: ROOT, env: { ...process.env, TRADEPRO_DATA: dir, TRADEPRO_PORT: String(port), TRADEPRO_PUBLIC_URL: '', TRADEPRO_PEER_URL: '', ...opts.env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  p.stdout!.on('data', (d) => { out += String(d); }); p.stderr!.on('data', (d) => { out += String(d); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (p.exitCode !== null) throw new Error(`server exited: ${out.slice(-500)}`);
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* not yet */ }
    if (i > 150) throw new Error(`server did not start: ${out.slice(-500)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dir, log: () => out, get: (x) => fetch(base + x),
    post: async (x, b) => { const r = await fetch(base + x, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }; },
    stop: () => new Promise((res) => { if (p.exitCode !== null) return res(); p.once('exit', () => res()); p.kill('SIGKILL'); }),
  };
}
export const clean = (...dirs: string[]) => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold it a moment */ } };
