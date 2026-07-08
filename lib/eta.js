// ETA watcher — runs every 30s while any giver is sharing live location.
// For each active giver, finds their current strongest-match taker from
// match_notifications, computes a Routes API ETA from giver's current
// position to the taker's pickup point, and fires a push once when ETA
// crosses the configured threshold (default 10 min).
import * as db from './db.js';
import { sendPush } from './push.js';

const GOOGLE_KEY = process.env.GOOGLE_MAPS_API_KEY;
const ETA_THRESHOLD_MIN = parseInt(process.env.ETA_NOTIFY_MINUTES || '10', 10);

async function getRouteEtaMinutes(originLat, originLon, destLat, destLon) {
  if (!GOOGLE_KEY) return null;
  const body = {
    origin: { location: { latLng: { latitude: originLat, longitude: originLon } } },
    destination: { location: { latLng: { latitude: destLat, longitude: destLon } } },
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE',
  };
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': GOOGLE_KEY,
      'X-Goog-FieldMask': 'routes.duration',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const durationStr = data?.routes?.[0]?.duration;
  if (!durationStr) return null;
  // duration is like "1234s"
  const secs = parseInt(durationStr.replace('s', ''), 10);
  return isNaN(secs) ? null : Math.round(secs / 60);
}

export async function checkEtasAndNotify() {
  let activeLocs;
  try { activeLocs = await db.getActiveLiveLocations(); } catch { return; }

  for (const loc of activeLocs) {
    if (loc.etaNotified) continue; // already sent, don't spam

    const giverProfile = loc.profile;
    if (giverProfile.role !== 'giver') continue;

    // Find the taker this giver is matched with (best unseen notification where this giver is the matched side)
    let takerMatch;
    try { takerMatch = await db.getBestMatchForGiver(giverProfile.id); } catch { continue; }
    if (!takerMatch) continue;

    const takerProfile = takerMatch.takerProfile;
    if (!takerProfile?.originPoint) continue;

    const etaMin = await getRouteEtaMinutes(
      loc.lat, loc.lon,
      takerProfile.originPoint.lat, takerProfile.originPoint.lon
    );

    if (etaMin === null) continue;

    if (etaMin <= ETA_THRESHOLD_MIN) {
      // Push to taker
      const takerSubs = await db.getPushSubscriptionsForIdentity(takerMatch.takerIdentityId);
      const takerMsg = {
        title: 'Ride arriving soon',
        body: `Your ride is ~${etaMin} min away. PIN: ${takerMatch.pickupPin}`,
        tag: `eta-${giverProfile.id}`,
        requireInteraction: true,
        payload: { type: 'eta', giverProfileId: giverProfile.id },
      };
      for (const sub of takerSubs) {
        const result = await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, takerMsg);
        if (!result.ok && result.status === 410) await db.deletePushSubscription(sub.endpoint);
      }

      // Push to giver too — confirm they're heading to the right person
      const giverIdentity = await db.getIdentityForProfile(giverProfile.id);
      if (giverIdentity) {
        const giverSubs = await db.getPushSubscriptionsForIdentity(giverIdentity.id);
        const giverMsg = {
          title: 'Approaching pickup',
          body: `~${etaMin} min to pickup. Taker: ${takerProfile.origin}`,
          tag: `eta-giver-${giverProfile.id}`,
          payload: { type: 'eta_giver' },
        };
        for (const sub of giverSubs) {
          const result = await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, giverMsg);
          if (!result.ok && result.status === 410) await db.deletePushSubscription(sub.endpoint);
        }
      }

      await db.markEtaNotified(giverProfile.id);
    }
  }
}

let etaTimer = null;

export function startEtaWatcher() {
  if (etaTimer) return; // already running
  etaTimer = setInterval(() => {
    checkEtasAndNotify().catch(e => console.error('[eta watcher]', e));
  }, 30_000);
  console.log('[eta watcher] started (30s interval)');
}

export function stopEtaWatcher() {
  if (etaTimer) { clearInterval(etaTimer); etaTimer = null; }
}
