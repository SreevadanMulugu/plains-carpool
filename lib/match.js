// Route-aware matching: a taker (rider) matches a giver (driver) when the taker's
// pickup AND dropoff both lie along the giver's ACTUAL route — not just "close in
// distance" to the giver's origin/destination independently. This is asymmetric:
// only the giver has a route to check against.
import { getRoute, nearestOnRoute } from './route.js';
import { datesCompatible } from './recurrence.js';

function minutesApart(t1, t2) {
  if (!t1 || !t2) return null;
  const [h1, m1] = t1.split(':').map(Number);
  const [h2, m2] = t2.split(':').map(Number);
  return Math.abs((h1 * 60 + m1) - (h2 * 60 + m2));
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
const CORRIDOR_KM = 0.7; // 500m–1km walk range requested; 700m as the working middle

export async function scoreRouteMatch(taker, giver) {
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
  if (giver.time) {
    const [gh, gm] = giver.time.split(':').map(Number);
    const etaMin = Math.round(gh * 60 + gm + (pickup.fraction * route.durationSec) / 60);
    etaAtPickup = `${String(Math.floor(etaMin / 60) % 24).padStart(2, '0')}:${String(etaMin % 60).padStart(2, '0')}`;
    if (taker.time) {
      const [th, tm] = taker.time.split(':').map(Number);
      timeGapMin = Math.abs(etaMin - (th * 60 + tm));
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
