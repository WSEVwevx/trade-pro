/* Trade Pro service worker.
 *
 * Caches the app shell (the built page, scripts, styles, icons) so Trade Pro opens without a network, and shows
 * Web Push notifications while the app is closed.
 *
 * It never caches or replays anything under /api/, /ws or /status: market data, orders and account state always
 * come live from the gateway, and nothing is queued here. The offline journal copy is kept by the app itself
 * (IndexedDB, opt-in per device), not by this worker.
 */
const SHELL = 'tp-shell-';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const m = await (await fetch('/precache.json', { cache: 'no-store' })).json();
    const cache = await caches.open(SHELL + m.version);
    await cache.addAll(['/', '/precache.json', ...m.files].map((u) => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // caches.keys() lists caches in creation order: keep the newest shell, drop the older ones.
    const shells = (await caches.keys()).filter((k) => k.startsWith(SHELL));
    await Promise.all(shells.slice(0, -1).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const currentShell = async () => { const shells = (await caches.keys()).filter((k) => k.startsWith(SHELL)); return shells.length ? caches.open(shells[shells.length - 1]) : null; };
const LIVE = /^\/(api\/|ws$|ws\/|status$|sw\.js$|precache\.json$)/;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || LIVE.test(url.pathname)) return;

  if (req.mode === 'navigate') {
    // Network first so a new release is picked up at once; the cached page when offline.
    event.respondWith((async () => {
      try { return await fetch(req); }
      catch { const c = await currentShell(); return (c && (await c.match('/'))) || new Response('Trade Pro is offline and the app has not been cached yet.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }); }
    })());
    return;
  }

  // Build files are content-hashed: cache first. Icons and the manifest: cache, refreshed in the background.
  event.respondWith((async () => {
    const c = await currentShell();
    const hit = c && (await c.match(req));
    const refresh = fetch(req).then((res) => { if (res.ok && c) void c.put(req, res.clone()); return res; });
    if (hit) { if (!url.pathname.startsWith('/assets/')) event.waitUntil(refresh.catch(() => undefined)); return hit; }
    return refresh;
  })());
});

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { title: 'Trade Pro', body: event.data ? event.data.text() : '' }; }
  const title = d.title || 'Trade Pro';
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    timestamp: d.t || Date.now(),
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    requireInteraction: d.kind === 'guardrail',
    data: { url: d.url || '/', kind: d.kind },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if (new URL(w.url).origin === self.location.origin) { await w.focus(); return; }
    await self.clients.openWindow(target);
  })());
});
