import webpush from 'web-push';

const vapidPublic  = process.env.VAPID_PUBLIC_KEY;
const vapidPrivate = process.env.VAPID_PRIVATE_KEY;

if (vapidPublic && vapidPrivate) {
  webpush.setVapidDetails('mailto:tech@ridhira.com', vapidPublic, vapidPrivate);
}

export const VAPID_PUBLIC_KEY = vapidPublic;

// Send a web push to one stored subscription object.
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

// Send a push notification to one Expo push token (mobile app).
// No auth needed; 410-equivalent is DeviceNotRegistered.
export async function sendExpoPush(token, payload) {
  if (!/^Expo(nent)?PushToken\[/.test(token || '')) return { ok: false, reason: 'invalid token' };
  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        to: token,
        title: payload.title,
        body: payload.body,
        data: payload.payload ?? {},
        sound: 'default',
        priority: payload.requireInteraction ? 'high' : 'normal',
      }),
    });
    if (!res.ok) return { ok: false, status: res.status, reason: `Expo HTTP ${res.status}` };
    const json = await res.json().catch(() => ({}));
    const status = json?.data?.status;
    if (status === 'error') {
      const details = json?.data?.details?.error;
      if (details === 'DeviceNotRegistered') return { ok: false, status: 410, reason: 'DeviceNotRegistered' };
      return { ok: false, reason: details ?? json?.data?.message ?? 'unknown Expo error' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}
