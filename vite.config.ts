import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';

/** Writes dist/precache.json: every file the offline app shell needs, for public/sw.js. */
const PUBLIC_SHELL = ['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/badge-96.png', '/icons/apple-touch-icon.png'];
const precache = {
  name: 'tradepro-precache',
  apply: 'build' as const,
  generateBundle(this: { emitFile: (f: { type: 'asset'; fileName: string; source: string }) => void }, _o: unknown, bundle: Record<string, unknown>) {
    const files = Object.keys(bundle).filter((f) => !f.endsWith('.map')).sort().map((f) => `/${f}`);
    const all = [...files, ...PUBLIC_SHELL];
    const version = createHash('sha256').update(all.join('\n')).digest('hex').slice(0, 12);
    this.emitFile({ type: 'asset', fileName: 'precache.json', source: JSON.stringify({ version, files: all }) });
  },
};

export default defineConfig({
  plugins: [react(), precache],
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    proxy: { '/ws': { target: 'ws://127.0.0.1:8787', ws: true }, '/api': { target: 'http://127.0.0.1:8787' } },
  },
  test: { include: ['tests/**/*.test.ts'] },
} as never);
