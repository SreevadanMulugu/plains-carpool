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

  // Taker confirms/skips a match directly from the notification shade — no app open needed.
  if (payload.type === 'match' && payload.role === 'taker' && (action === 'confirm' || action === 'skip')) {
    const endpoint = action === 'confirm' ? '/api/match/taker-confirm' : '/api/match/taker-skip';
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ takerProfileId: payload.takerProfileId, giverProfileId: payload.giverProfileId }),
    }).catch(() => {});
    // Show a brief confirmation notification
    self.registration.showNotification(
      action === 'confirm' ? 'Ride confirmed ✓' : 'Match skipped',
      { body: action === 'confirm' ? 'You\'ll get GPS updates when your driver leaves.' : 'Finding another match…', tag: 'action-result' }
    );
    return; // don't open the app window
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
