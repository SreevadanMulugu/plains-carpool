// Route-aware matching: a taker (rider) matches a giver (driver) when the taker's
// pickup AND dropoff both lie along the giver's ACTUAL route — not just "close in
// distance" to the giver's origin/destination independently. This is asymmetric:
// only the giver has a route to check against.
import { getRoute, nearestOnRoute } from './route.js';
import { datesCompatible } from './recurrence.js';

// Accepts "09:30", "9:30", "8:30 PM", "9 AM" and returns minutes since midnight.
function parseTimeToMinutes(t) {
  if (!t) return null;
  const m = String(t).trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ap = (m[3] || '').toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function minutesApart(t1, t2) {
  const a = parseTimeToMinutes(t1);
  const b = parseTimeToMinutes(t2);
  if (a == null || b == null) return null;
  const d = Math.abs(a - b);
  return Math.min(d, 1440 - d); // wrap around midnight
}

function haversineKm(a, b) {
  if (!a || !b) return null;
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const lat1 = a.lat * Math.PI / 180;
  const lat2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(h));
}

// Fallback when the giver's route can't be fetched (geocode missing, OSRM down) —
// plain point-distance comparison, clearly flagged as the weaker check.
function scorePointFallback(taker, giver) {
  const originKm = haversineKm(taker.originPoint, giver.originPoint);
  const destKm = haversineKm(taker.destPoint, giver.destPoint);
  const timeGapMin = minutesApart(taker.time, giver.time);
  const total = (originKm ?? 15) + (destKm ?? 15) + (timeGapMin != null ? timeGapMin / 15 : 5);
  return {
    routeAware: false,
    verdict: total < 6 ? 'possible match' : 'weak match', // capped below "strong" — never route-verified
    timeGapMin,
    flags: ['route unavailable — fell back to straight-line distance, not verified against the actual road path'],
  };
}

// Walking-distance tolerance ONLY — the point is "your exact door isn't literally on the
// road, so you walk to it," not "somewhere generally nearby." The rest of the route must
// be a near-exact subset of the giver's path; this constant is not general slack.
const CORRIDOR_KM = 1.0; // a ~2 km thick corridor around the route (1 km each side - the top of the walking range)

// A pair's score depends only on the two profiles' trip details, so the same pair
// with the same details is never scored twice - the minute sweep only does new work.
// Bounded FIFO: entries die when the details change (the key changes) or on eviction.
const scoreCache = new Map();
const tripFp = p => [p.origin, p.destination, p.time, p.days ?? '', p.date ?? '',
  p.viaPoint ? `${p.viaPoint.lat},${p.viaPoint.lon}` : ''].join('|');

export async function scoreRouteMatch(taker, giver) {
  const key = `${tripFp(taker)}||${tripFp(giver)}`;
  const hit = scoreCache.get(key);
  if (hit) return hit;
  const result = await scoreRouteMatchUncached(taker, giver);
  if (scoreCache.size >= 200) scoreCache.delete(scoreCache.keys().next().value);
  scoreCache.set(key, result);
  return result;
}

async function scoreRouteMatchUncached(taker, giver) {
  // Cheap rejection before any routing call: if both of the taker's ends sit far
  // outside the rectangle the giver's trip can possibly cover, the pair is weak -
  // no route request, no snapping, no time maths. The pad is deliberately huge, so
  // this can only ever reject what is truly impossible.
  if (taker.originPoint && taker.destPoint && giver.originPoint && giver.destPoint) {
    const PAD = 0.25; // ~25 km in degrees
    const lats = [giver.originPoint.lat, giver.destPoint.lat, giver.viaPoint?.lat].filter(Number.isFinite);
    const lons = [giver.originPoint.lon, giver.destPoint.lon, giver.viaPoint?.lon].filter(Number.isFinite);
    const inside = p => p.lat >= Math.min(...lats) - PAD && p.lat <= Math.max(...lats) + PAD &&
                         p.lon >= Math.min(...lons) - PAD && p.lon <= Math.max(...lons) + PAD;
    if (!inside(taker.originPoint) || !inside(taker.destPoint)) {
      return { routeAware: false, onRoute: false, verdict: 'weak match', pickupOffRouteKm: null,
        dropoffOffRouteKm: null, etaAtPickup: null, timeGapMin: null,
        flags: ['outside the route corridor'], routeCoordinates: null };
    }
  }
  // Recurring (`days`, e.g. "weekdays") and specific (`date`) commutes are now
  // reconciled properly — a recurring giver and a taker whose specific date falls on
  // one of the giver's days are compatible, not a hard mismatch (real gap found and
  // fixed: previously only exact `date` equality was ever checked, so `days` was
  // parsed and stored but never actually used in matching).
  const dateCheck = datesCompatible(taker, giver);
  const dateMismatch = dateCheck.ok ? null : dateCheck.reason;
  // The giver's stated via-point (e.g. "full ORR"), if the message named one and it
  // resolved — forces the route through it rather than trusting whatever the
  // default point-to-point route happens to pick, which isn't always the real
  // intended path (confirmed: routing engines can pick a shorter-distance-but-
  // slower default over a real faster route a stated via-point would reveal).
  const route = await getRoute(giver.originPoint, giver.destPoint, giver.viaPoint ? [giver.viaPoint] : undefined);
  if (!route) {
    const fb = scorePointFallback(taker, giver);
    if (dateMismatch) { fb.verdict = 'weak match'; fb.flags.push(dateMismatch); }
    return fb;
  }

  const pickup = nearestOnRoute(taker.originPoint, route.coordinates);
  const dropoff = nearestOnRoute(taker.destPoint, route.coordinates);
  if (!pickup || !dropoff) {
    const fb = scorePointFallback(taker, giver);
    if (dateMismatch) { fb.verdict = 'weak match'; fb.flags.push(dateMismatch); }
    return fb;
  }

  const flags = [];
  const pickupOnRoute = pickup.distanceKm <= CORRIDOR_KM;
  const dropoffOnRoute = dropoff.distanceKm <= CORRIDOR_KM;
  const rightDirection = dropoff.fraction >= pickup.fraction;

  if (!pickupOnRoute) flags.push(`pickup ${pickup.distanceKm.toFixed(1)}km off the giver's route`);
  if (!dropoffOnRoute) flags.push(`dropoff ${dropoff.distanceKm.toFixed(1)}km off the giver's route`);
  if (pickupOnRoute && dropoffOnRoute && !rightDirection) flags.push('dropoff comes before pickup on the route — wrong direction');

  const onRoute = pickupOnRoute && dropoffOnRoute && rightDirection;

  // ETA at the pickup point: giver's stated departure time + (fraction of route × total duration)
  let etaAtPickup = null, timeGapMin = null;
  const giverMin = parseTimeToMinutes(giver.time);
  if (giverMin != null) {
    const etaMin = Math.round(giverMin + (pickup.fraction * route.durationSec) / 60);
    etaAtPickup = `${String(Math.floor(etaMin / 60) % 24).padStart(2, '0')}:${String(etaMin % 60).padStart(2, '0')}`;
    const takerMin = parseTimeToMinutes(taker.time);
    if (takerMin != null) {
      const gap = Math.abs(etaMin - takerMin);
      timeGapMin = Math.min(gap, 1440 - gap);
    }
  }

  const verdict = onRoute && timeGapMin != null && timeGapMin <= 15 ? 'strong match'
    : onRoute ? 'possible match'
    : 'weak match';

  return {
    routeAware: true,
    onRoute,
    pickupOffRouteKm: Math.round(pickup.distanceKm * 10) / 10,
    dropoffOffRouteKm: Math.round(dropoff.distanceKm * 10) / 10,
    etaAtPickup,
    timeGapMin,
    verdict: dateMismatch ? 'weak match' : verdict,
    flags: dateMismatch ? [...flags, dateMismatch] : flags,
    routeCoordinates: route.coordinates, // [lon, lat] pairs — for the frontend's map preview only, not used in scoring
  };
}
