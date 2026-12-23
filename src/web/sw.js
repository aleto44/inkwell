// Inkwell's service worker: the app opens without a connection, and new-mail notifications.
// Mail itself always comes from the server (it's searched there), so only the app is cached.
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const CACHE = `inkwell-${VERSION}`;

self.addEventListener('install', (e) => {
  // From the server, not the browser's own cache: an old page there would ask for files this version doesn't have.
  const files = PRECACHE.map((f) => new Request(f, { cache: 'reload' }));
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(files)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('inkwell-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Pages: the app shell (routes like /m/123 are the same page), from the device, so a slow connection doesn't leave
  // the screen blank. A new version comes with a new service worker, and the page reloads when that takes over.
  if (e.request.mode === 'navigate') {
    e.respondWith(caches.match('/').then((hit) => hit || fetch(e.request)));
    return;
  }
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});

self.addEventListener('push', (e) => {
  let n = { title: 'New mail', body: '', tag: 'new-mail', url: '/' };
  try {
    n = { ...n, ...e.data.json() };
  } catch {}
  e.waitUntil(
    self.registration.showNotification(n.title, {
      body: n.body,
      tag: n.tag,
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      data: { url: n.url },
      renotify: false,
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if ('focus' in w) {
          w.navigate(url);
          return w.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
