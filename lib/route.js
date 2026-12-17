// Primary: Google Routes API (routes.googleapis.com/directions/v2:computeRoutes), via
// the same card-free Demo Key as geocoding. Verified live (2026-07-06): on the exact
// motivating test case (HCL Tech Phoenix Avance → Yamjal), Google's route — with NO
// waypoint hint at all — passes within 20-60 METERS of both known ORR exit points
// (Exit 19 and Exit 12), correctly identifying the ring road as the natural fastest
// path on its own. Ola Maps' route for the same two points stayed 4-5.5km away from
// both exits and was actually SLOWER despite being shorter in distance (42km/99min vs
// Google's 62.5km/69min) — Google's road-graph data is simply more complete/accurate
// for this corridor, not a routing-algorithm quirk. Ola Maps/OSRM kept as fallback only.
//
// `waypoints` (optional array of {lat,lon}) is still supported end-to-end (Google via
// `intermediates`, Ola via its own `waypoints` param, confirmed working) for cases
// where a message states an explicit via-point/route that the default route doesn't
// naturally capture — worth keeping even though it wasn't needed for the ORR case.

const routeCache = new Map();

async function getRouteGoogle(origin, dest, waypoints) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return null;

  const toWaypoint = p => ({ location: { latLng: { latitude: p.lat, longitude: p.lon } } });
  const body = {
    origin: toWaypoint(origin),
    destination: toWaypoint(dest),
    travelMode: 'DRIVE',
  };
  if (waypoints?.length) body.intermediates = waypoints.map(toWaypoint);

  let data;
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null; // includes cap-hit responses — fall back to Ola/OSRM
    data = await res.json();
  } catch { return null; }

  const route = data.routes?.[0];
  const encoded = route?.polyline?.encodedPolyline;
  if (!route || !encoded) return null;

  const durationSec = parseFloat(route.duration) || 0; // format: "4153s" (string, not a plain number)
  return {
    coordinates: decodePolyline(encoded), // [[lon,lat], ...]
    durationSec,
    distanceM: route.distanceMeters ?? 0,
  };
}

async function getRouteOlaMaps(origin, dest, waypoints) {
  const key = process.env.OLAMAPS_API_KEY;
  if (!key) return null;

  let url = `https://api.olamaps.io/routing/v1/directions?origin=${origin.lat},${origin.lon}&destination=${dest.lat},${dest.lon}&api_key=${key}`;
  if (waypoints?.length) url += `&waypoints=${waypoints.map(p => `${p.lat},${p.lon}`).join('|')}`;

  let data;
  try {
    const res = await fetch(url, { method: 'POST' });
    if (!res.ok) return null;
    data = await res.json();
  } catch { return null; } // network failure → fall through to OSRM
  if (data.status !== 'SUCCESS') return null;

  const route = data.routes?.[0];
  const legs = route?.legs;
  const encoded = route?.overview_polyline;
  if (!route || !legs?.length || !encoded) return null; // schema didn't match — let caller fall back to OSRM

  return {
    coordinates: decodePolyline(encoded), // [[lon,lat], ...]
    durationSec: legs.reduce((s, l) => s + (l.duration ?? 0), 0), // multi-leg when waypoints given
    distanceM: legs.reduce((s, l) => s + (l.distance ?? 0), 0),
  };
}

async function getRouteOSRM(origin, dest, waypoints) {
  const points = [origin, ...(waypoints ?? []), dest].map(p => `${p.lon},${p.lat}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${points}?overview=full&geometries=geojson`;
  let data;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    data = await res.json();
  } catch { return null; } // network failure → match layer uses its point-distance fallback
  if (data.code !== 'Ok' || !data.routes?.length) return null;

  const route = data.routes[0];
  return {
    coordinates: route.geometry.coordinates, // [[lon,lat], ...]
    durationSec: route.duration,
    distanceM: route.distance,
  };
}

export async function getRoute(origin, dest, waypoints) {
  if (!origin || !dest) return null;
  const wpKey = waypoints?.length ? '|' + waypoints.map(p => `${p.lat},${p.lon}`).join(',') : '';
  const key = `${origin.lat},${origin.lon}-${dest.lat},${dest.lon}${wpKey}`;
  if (routeCache.has(key)) return routeCache.get(key);

  // OSRM first (free, no key); Google/Ola only if OSRM fails.
  const result = (await getRouteOSRM(origin, dest, waypoints))
    || (await getRouteGoogle(origin, dest, waypoints))
    || (await getRouteOlaMaps(origin, dest, waypoints));
  if (result) routeCache.set(key, result);
  return result;
}

// Standard Google-style encoded polyline decoder (Ola Maps mirrors this format too).
function decodePolyline(encoded) {
  let index = 0, lat = 0, lon = 0;
  const coords = [];
  while (index < encoded.length) {
    let shift = 0, result = 0, byte;
    do { byte = encoded.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5; } while (byte >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    shift = 0; result = 0;
    do { byte = encoded.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5; } while (byte >= 0x20);
    lon += (result & 1) ? ~(result >> 1) : (result >> 1);

    coords.push([lon / 1e5, lat / 1e5]);
  }
  return coords;
}

function toXY(lat, lon, refLat) {
  const kmPerDegLat = 111.32;
  const kmPerDegLon = 111.32 * Math.cos(refLat * Math.PI / 180);
  return { x: lon * kmPerDegLon, y: lat * kmPerDegLat };
}

// Nearest approach of `point` to the route polyline — how far off-route it is (km),
// and how far along the route (0..1) that closest point falls, for ETA calculation.
export function nearestOnRoute(point, coordinates) {
  if (!point || !coordinates?.length) return null;
  const refLat = point.lat;
  const p = toXY(point.lat, point.lon, refLat);
  const path = coordinates.map(([lon, lat]) => toXY(lat, lon, refLat));

  const segLens = [];
  let totalLen = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const len = Math.hypot(path[i + 1].x - path[i].x, path[i + 1].y - path[i].y);
    segLens.push(len);
    totalLen += len;
  }

  let best = { distanceKm: Infinity, lenBefore: 0 };
  let cumLen = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1];
    const abx = b.x - a.x, aby = b.y - a.y;
    const segLenSq = abx * abx + aby * aby || 1e-9;
    let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / segLenSq;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(p.x - (a.x + t * abx), p.y - (a.y + t * aby));
    if (d < best.distanceKm) best = { distanceKm: d, lenBefore: cumLen + t * segLens[i] };
    cumLen += segLens[i];
  }

  return { distanceKm: best.distanceKm, fraction: totalLen > 0 ? best.lenBefore / totalLen : 0 };
}
