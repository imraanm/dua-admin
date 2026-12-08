/*
 * Service worker: caches the app shell so the PWA opens instantly and works
 * offline for already-loaded screens. API calls are never cached, so access
 * decisions always come from the server.
 * Bump VERSION when you deploy changes to static files.
 */
const VERSION = 'dua-v2-workflow';
const SHELL = [
  '/', '/index.html', '/css/app.css', '/manifest.webmanifest',
  '/icons/icon.svg',
  '/fonts/inter-latin-400-normal.woff2', '/fonts/inter-latin-500-normal.woff2', '/fonts/inter-latin-600-normal.woff2', '/fonts/inter-latin-700-normal.woff2',
  '/fonts/inter-latin-400-italic.woff2', '/fonts/plus-jakarta-sans-latin-500-normal.woff2', '/fonts/plus-jakarta-sans-latin-600-normal.woff2', '/fonts/plus-jakarta-sans-latin-700-normal.woff2', '/icons/icon-192.png', '/icons/icon-512.png',
  '/js/main.js', '/js/lib/html.js', '/js/lib/api.js', '/js/lib/ui.js', '/js/lib/icons.js', '/js/lib/notifications.js', '/js/lib/motion.js',
  '/js/views/auth.js', '/js/views/dashboard.js', '/js/views/profile.js',
  '/js/apps/index.js', '/js/apps/enrollment.js', '/js/apps/notices.js',
  '/js/apps/directory.js', '/js/apps/admin.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;

  // Navigations: network first, fall back to the cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match('/index.html')));
    return;
  }

  // Static assets: network first (always fresh after a deploy), cache as offline fallback.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req))
  );
});

/* ---------- push notifications ---------- */

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: event.data?.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'DUA Admin', {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: data.tag,
    data: { url: data.url || '/' },
  }));
});

// Clicking a notification focuses an open DUA Admin window (or opens one) at the item
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = windows.find((w) => new URL(w.url).origin === self.location.origin);
    if (win) { await win.focus(); return win.navigate(url); }
    return self.clients.openWindow(url);
  })());
});
