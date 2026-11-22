/**
 * Runs the gateway and starts it again at once when it exits to change role (exit code 75: promoted,
 * stepped down, or switched over). Any other exit is passed on, so systemd's crash handling (3 restarts in
 * 10 minutes, then an alert) still sees real crashes and only those.
 *
 *   node node_modules/tsx/dist/cli.mjs server/supervisor.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESTART_CODE = 75;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = path.join(ROOT, 'node_modules/tsx/dist/cli.mjs');
let child: ChildProcess | null = null;
let stopping = false;
let quick: number[] = [];

function run() {
  child = spawn(process.execPath, [tsx, path.join(ROOT, 'server/index.ts')], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: process.env, cwd: ROOT });
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) process.exit(code === RESTART_CODE ? 0 : code ?? 0);
    if (code === RESTART_CODE) {
      // A role change. Guard against a loop of role changes all the same (more than 5 in a minute = a bug).
      const now = Date.now();
      quick = [...quick.filter((t) => now - t < 60_000), now];
      if (quick.length > 5) { console.error('[supervisor] more than 5 role changes in a minute; stopping so the failure is visible'); process.exit(1); }
      console.log('[supervisor] gateway changed role; starting it again');
      return run();
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}

const stop = () => { stopping = true; if (!child) process.exit(0); child.send?.('shutdown'); setTimeout(() => child?.kill('SIGKILL'), 40_000).unref(); };
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, stop);
// Graceful stop over IPC (used on Windows, where a signal cannot be caught, and by the local two-server harness).
process.on('message', (m) => { if (m === 'stop') stop(); });
run();
