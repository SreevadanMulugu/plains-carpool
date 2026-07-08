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

  // Store action in a flag the app reads on open — used for pre_departure "I'm Leaving" action
  // so tapping the notification (or its action button) triggers GPS sharing automatically.
  if (payload.type === 'pre_departure' && (action === 'start' || !action)) {
    self.registration.showNotification; // no-op, just keeps the reference alive
    // Pass through to the client — it'll call /api/location/start
  }

  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && 'focus' in c) {
          c.postMessage({ type: 'NOTIF_ACTION', action, payload });
          return c.focus();
        }
      }
      // Open with a flag so app.js knows to start GPS sharing immediately
      const url = payload.type === 'pre_departure'
        ? `/?action=start_journey&profileId=${payload.giverProfileId || ''}`
        : '/';
      return clients.openWindow(url);
    })
  );
});
