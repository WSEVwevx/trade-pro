// Starts the gateway and the web client together using the current Node binary (no PATH lookups).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (name, args) => {
  const p = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  p.stdout.on('data', (d) => process.stdout.write(d));
  p.stderr.on('data', (d) => process.stderr.write(d));
  p.on('exit', (code) => { console.log(`[${name}] exited (${code})`); shutdown(code ?? 0); });
  return p;
};
const procs = [
  run('gateway', ['node_modules/tsx/dist/cli.mjs', 'watch', '--clear-screen=false', 'server/index.ts']),
  run('web', ['node_modules/vite/bin/vite.js']),
];
let closing = false;
function shutdown(code) { if (closing) return; closing = true; for (const p of procs) p.kill(); process.exit(code); }
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
