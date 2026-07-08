import * as db from './db.js';
import { sendPush } from './push.js';

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

const GOOGLE_KEY = process.env.GOOGLE_MAPS_API_KEY;
const ETA_THRESHOLD_MIN  = parseInt(process.env.ETA_NOTIFY_MINUTES || '10', 10);
const HERE_RADIUS_KM     = 0.2;  // 200m → "I'm here, come out"
const DEST_RADIUS_KM     = 0.3;  // 300m of destination → auto-stop journey
const MIN_MOVEMENT_KM    = 0.5;  // don't call Routes API if barely moved

// Single Routes API call: returns duration in minutes or null on failure.
export async function getRouteEtaMinutes(originLat, originLon, destLat, destLon) {
  if (!GOOGLE_KEY) return null;
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_KEY,
        'X-Goog-FieldMask': 'routes.duration',
      },
      body: JSON.stringify({
        origin:      { location: { latLng: { latitude: originLat,  longitude: originLon } } },
        destination: { location: { latLng: { latitude: destLat,    longitude: destLon  } } },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const secs = parseInt((data?.routes?.[0]?.duration ?? '').replace('s', ''), 10);
    return isNaN(secs) ? null : Math.round(secs / 60);
  } catch { return null; }
}

// HH:MM IST string for (now + durationMinutes)
export function etaTimeStr(durationMinutes) {
  const d = new Date(Date.now() + durationMinutes * 60_000);
  const ist = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  return `${String(ist.getHours()).padStart(2,'0')}:${String(ist.getMinutes()).padStart(2,'0')}`;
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
    const giverProfile = loc.profile;
    if (giverProfile.role !== 'giver') continue;

    // ── Auto-stop: giver reached their destination ──────────────────────────
    if (giverProfile.destPoint) {
      const distToDest = haversineKm(loc.lat, loc.lon, giverProfile.destPoint.lat, giverProfile.destPoint.lon);
      if (distToDest <= DEST_RADIUS_KM) {
        await db.stopLiveLocation(giverProfile.id);
        const giverIdentity = await db.getIdentityForProfile(giverProfile.id).catch(() => null);
        if (giverIdentity) {
          const subs = await db.getPushSubscriptionsForIdentity(giverIdentity.id);
          await pushToSubs(subs, {
            title: 'Journey complete',
            body: 'You\'ve arrived. Location sharing stopped automatically.',
            tag: `dest-${giverProfile.id}`,
            payload: { type: 'journey_done' },
          });
        }
        continue; // no further checks for this giver this cycle
      }
    }

    const takerMatches = await db.getMatchedTakersForGiver(giverProfile.id).catch(() => []);
    if (!takerMatches?.length) continue;

    // ── "I'm here" geofence: giver within 200m of any taker's pickup ────────
    // Runs regardless of eta_notified — fires AFTER the "arriving soon" push.
    if (!loc.hereNotified) {
      for (const taker of takerMatches) {
        if (!taker.origin_lat) continue;
        const distToPickup = haversineKm(loc.lat, loc.lon, taker.origin_lat, taker.origin_lon);
        if (distToPickup <= HERE_RADIUS_KM) {
          const subs = await db.getPushSubscriptionsForIdentity(taker.taker_identity_id);
          const firstName = taker.taker_name?.split(' ')[0] ?? 'You';
          await pushToSubs(subs, {
            title: 'Ride is here!',
            body: 'Your driver is at the pickup point. Come out now.',
            tag: `here-${giverProfile.id}`,
            requireInteraction: true,
            payload: { type: 'here', giverProfileId: giverProfile.id },
          });
        }
      }
      // Check if we're within HERE_RADIUS of the first taker's pickup
      const atPickup = takerMatches.some(t => t.origin_lat &&
        haversineKm(loc.lat, loc.lon, t.origin_lat, t.origin_lon) <= HERE_RADIUS_KM);
      if (atPickup) {
        await db.markHereNotified(giverProfile.id);
        continue; // already at pickup — skip the ETA push
      }
    }

    // ── ETA threshold: ~10 min away, push "arriving soon" ───────────────────
    // Skip if "I'm here" already fired — giver was so close on first GPS update that we
    // jumped straight to the proximity notification; the "arriving soon" would fire a
    // cycle later since etaNotified was never set, producing a nonsensical ordering.
    if (loc.etaNotified || loc.hereNotified) continue;

    // Skip Routes API if giver hasn't moved meaningfully since last call
    if (loc.lastRoutesLat != null && loc.lastRoutesLon != null) {
      const moved = haversineKm(loc.lat, loc.lon, loc.lastRoutesLat, loc.lastRoutesLon);
      if (moved < MIN_MOVEMENT_KM) continue;
    }

    const firstTaker = takerMatches[0];
    if (!firstTaker?.origin_lat) continue;

    const etaMin = await getRouteEtaMinutes(loc.lat, loc.lon, firstTaker.origin_lat, firstTaker.origin_lon);
    if (etaMin === null) continue;

    await db.markLastRoutesPosition(giverProfile.id, loc.lat, loc.lon).catch(() => {});

    if (etaMin > ETA_THRESHOLD_MIN) continue;

    for (const taker of takerMatches) {
      const subs = await db.getPushSubscriptionsForIdentity(taker.taker_identity_id);
      await pushToSubs(subs, {
        title: 'Ride arriving soon',
        body: `Your ride is ~${etaMin} min away. Head to pickup now.`,
        tag: `eta-${giverProfile.id}`,
        requireInteraction: true,
        payload: { type: 'eta', giverProfileId: giverProfile.id },
      });
    }

    const giverIdentity = await db.getIdentityForProfile(giverProfile.id).catch(() => null);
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
  if (etaTimer) return;
  etaTimer = setInterval(() => {
    checkEtasAndNotify().catch(e => console.error('[eta watcher]', e));
  }, 30_000);
  console.log('[eta watcher] started (30s interval)');
}

export function stopEtaWatcher() {
  if (etaTimer) { clearInterval(etaTimer); etaTimer = null; }
}
