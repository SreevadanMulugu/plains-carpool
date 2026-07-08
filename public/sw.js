// Service worker — handles push events so notifications fire even when the app is closed.
// Also caches the app shell so it loads fast on repeat visits.

self.addEventListener('push', e => {
  const data = e.data ? e.data.json() : {};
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

  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      // If a window is already open, focus it and pass the action
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && 'focus' in c) {
          c.postMessage({ type: 'NOTIF_ACTION', action, payload });
          return c.focus();
        }
      }
      // Otherwise open a new window — the app picks up the action via localStorage flag
      if (payload.url) return clients.openWindow(payload.url);
      return clients.openWindow('/');
    })
  );
});
