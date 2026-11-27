/**
 * Files that reach the installed app from outside: the phone's share sheet (via the service worker) or "Open with"
 * on the desktop (file handlers). Each is read once by the import screen; nothing leaves the device.
 */
import { go } from '../router';

type Incoming = { name: string; text: string };
let pending: Incoming | null = null;

/** A file shared to the app, if the service worker kept one. */
export async function takeShared(): Promise<Incoming | null> {
  if (pending) { const p = pending; pending = null; return p; }
  if (typeof caches === 'undefined') return null;
  try {
    const c = await caches.open('tp-shared'), r = await c.match('/shared-file');
    if (!r) return null;
    await c.delete('/shared-file');
    return { name: decodeURIComponent(r.headers.get('x-name') ?? 'shared.csv'), text: await r.text() };
  } catch { return null; }
}

interface LaunchParams { files: { getFile(): Promise<File> }[] }
/** Register the service worker (built app only) and listen for files opened with the app. */
export function startPwa() {
  if (import.meta.env.PROD && import.meta.env.VITE_SITE !== '1' && 'serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  const lq = (window as unknown as { launchQueue?: { setConsumer(f: (p: LaunchParams) => void): void } }).launchQueue;
  lq?.setConsumer(async (p) => {
    const f = await p.files[0]?.getFile();
    if (!f) return;
    pending = { name: f.name, text: await f.text() };
    go('capture', { tab: 'import', shared: '1' });
  });
}
