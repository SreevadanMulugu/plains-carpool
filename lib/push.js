import webpush from 'web-push';

const vapidPublic  = process.env.VAPID_PUBLIC_KEY;
const vapidPrivate = process.env.VAPID_PRIVATE_KEY;

if (vapidPublic && vapidPrivate) {
  webpush.setVapidDetails('mailto:tech@ridhira.com', vapidPublic, vapidPrivate);
}

export const VAPID_PUBLIC_KEY = vapidPublic;

// Send a push to one stored subscription object.
// Never throws — a stale/expired subscription (410) should be removed by the caller.
export async function sendPush(subscription, payload) {
  if (!vapidPublic) return { ok: false, reason: 'VAPID not configured' };
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload));
    return { ok: true };
  } catch (err) {
    return { ok: false, status: err.statusCode, reason: err.message };
  }
}
