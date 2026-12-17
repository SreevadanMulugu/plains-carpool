// Service worker — push notifications plus an offline app shell.
// API responses are never cached (privacy: they contain personal data).

const CACHE = 'pc-shell-v3';
const SHELL = ['/', '/app', '/app.js', '/style.css', '/manifest.json', '/icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      // addAll is atomic: one bad URL used to leave the offline shell empty with no
      // signal. Cache each item independently and log what fails instead.
      .then(c => Promise.all(SHELL.map(u => c.add(u).catch(err => console.warn('[sw] precache failed', u, err)))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // network only, never cached

  // Navigations: network first so a deploy is picked up, cache as offline fallback.
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) caches.open(CACHE).then(c => c.put(req, res.clone())).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then(r => r || caches.match('/app')))
    );
    return;
  }

  // Code and styles: network first, so a deploy can never pair new HTML with stale JS.
  // Everything else static: cache first, refresh in the background.
  const isCode = /\/(app\.js|style\.css)$/.test(url.pathname);
  if (isCode) {
    e.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) caches.open(CACHE).then(c => c.put(req, res.clone())).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Never cache large binaries (the APK, videos) - they bloat Cache Storage forever.
  if (/\.(apk|mp4|webm|zip)$/.test(url.pathname)) return;

  e.respondWith(
    caches.match(req).then(cached => {
      const network = fetch(req).then(res => {
        if (res.ok) caches.open(CACHE).then(c => c.put(req, res.clone())).catch(() => {});
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});

self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : '' }; }
  const title = data.title || 'Plains Carpool';
  const body  = data.body  || '';
  const tag   = data.tag   || 'plains-carpool';
  const actions = data.actions || [];

  e.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: data.payload || {},
      actions,
      requireInteraction: data.requireInteraction ?? false,
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const payload = e.notification.data || {};
  const action  = e.action;

  // Taker confirms/skips from the notification shade. The session token lives in
  // the page's localStorage (not readable here), so hand the action to the app
  // window instead of calling the API unauthenticated.
  if (payload.type === 'match' && payload.role === 'taker' && (action === 'confirm' || action === 'skip')) {
    e.waitUntil(
      clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
        const c = list.find(w => w.url.startsWith(self.location.origin) && 'focus' in w);
        if (c) {
          // The action listener lives in app.js, which only /app loads - navigating
          // an index.html window to /app first means the postMessage isn't lost.
          if (!c.url.includes('/app')) c.navigate('/app').catch(() => {});
          c.postMessage({ type: 'NOTIF_ACTION', action, payload });
          return c.focus();
        }
        return clients.openWindow('/app');
      })
    );
    return;
  }

  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && 'focus' in c) {
          if (!c.url.includes('/app')) c.navigate('/app').catch(() => {});
          c.postMessage({ type: 'NOTIF_ACTION', action, payload });
          return c.focus();
        }
      }
      // Open with a flag so app.js can offer to start GPS sharing (it asks first).
      const url = payload.type === 'pre_departure'
        ? `/app?action=start_journey&profileId=${encodeURIComponent(payload.giverProfileId || '')}`
        : '/app';
      return clients.openWindow(url);
    })
  );
});
