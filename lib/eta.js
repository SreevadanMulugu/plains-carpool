// ETA watcher — runs every 30s while any giver is sharing live location.
// For each active giver, finds their current strongest-match taker from
// match_notifications, computes a Routes API ETA from giver's current
// position to the taker's pickup point, and fires a push once when ETA
// crosses the configured threshold (default 10 min).
import * as db from './db.js';
import { sendPush } from './push.js';

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

// Don't call Routes API unless giver moved at least this far since last call.
// 500m ≈ 1-2 minutes of driving — filters out GPS jitter and slow crawl in traffic
// without missing meaningful progress.
const ROUTES_API_MIN_MOVEMENT_KM = 0.5;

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

async function pushToSubs(subs, msg) {
  for (const sub of subs) {
    const r = await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, msg);
    if (!r.ok && r.status === 410) await db.deletePushSubscription(sub.endpoint);
  }
}

export async function checkEtasAndNotify() {
  let activeLocs;
  try { activeLocs = await db.getActiveLiveLocations(); } catch { return; }

  for (const loc of activeLocs) {
    if (loc.etaNotified) continue;

    const giverProfile = loc.profile;
    if (giverProfile.role !== 'giver') continue;

    // Skip Routes API if giver hasn't moved meaningfully since last call — GPS jitter
    // and traffic-crawl produce near-identical positions that would burn quota for nothing
    if (loc.lastRoutesLat != null && loc.lastRoutesLon != null) {
      const moved = haversineKm(loc.lat, loc.lon, loc.lastRoutesLat, loc.lastRoutesLon);
      if (moved < ROUTES_API_MIN_MOVEMENT_KM) continue;
    }

    // All takers on this giver's route (could be multiple pickups)
    let takerMatches;
    try { takerMatches = await db.getMatchedTakersForGiver(giverProfile.id); } catch { continue; }
    if (!takerMatches?.length) continue;

    // ETA to the first (closest) taker on the route
    const firstTaker = takerMatches[0];
    if (!firstTaker?.origin_lat) continue;

    const etaMin = await getRouteEtaMinutes(loc.lat, loc.lon, firstTaker.origin_lat, firstTaker.origin_lon);
    if (etaMin === null) continue;

    await db.markLastRoutesPosition(giverProfile.id, loc.lat, loc.lon).catch(() => {});

    if (etaMin > ETA_THRESHOLD_MIN) continue;

    // Push to every matched taker — they all get the "arriving soon" notice
    for (const taker of takerMatches) {
      const firstName = taker.taker_name ? taker.taker_name.split(' ')[0] : 'them';
      const subs = await db.getPushSubscriptionsForIdentity(taker.taker_identity_id);
      await pushToSubs(subs, {
        title: 'Ride arriving soon',
        body: `Your ride is ~${etaMin} min away. Head to pickup now.`,
        tag: `eta-${giverProfile.id}`,
        requireInteraction: true,
        payload: { type: 'eta', giverProfileId: giverProfile.id },
      });
    }

    // Tell giver who they're picking up (first name only, colleague context)
    const giverIdentity = await db.getIdentityForProfile(giverProfile.id);
    if (giverIdentity) {
      const names = takerMatches.map(t => t.taker_name?.split(' ')[0] ?? '').filter(Boolean).join(', ') || 'your rider';
      const giverSubs = await db.getPushSubscriptionsForIdentity(giverIdentity.id);
      await pushToSubs(giverSubs, {
        title: 'Approaching pickup',
        body: `~${etaMin} min to pickup. Picking up: ${names}`,
        tag: `eta-giver-${giverProfile.id}`,
        payload: { type: 'eta_giver' },
      });
    }

    await db.markEtaNotified(giverProfile.id);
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
