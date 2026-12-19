// Primary geocoder: Google Places API (New) + Geocoding v4, via a genuinely card-free
// "Maps Demo Key" (mapsplatform.google.com/maps-demo-key — Google Account only, no
// billing account, no card). Real, authoritative Google map data, not a workaround.
//
// Verified live (2026-07-06) against our two hardest known cases:
// - Exit shorthand ("ORR Exit 19 toll plaza, Hyderabad") resolves correctly in ONE plain
//   REST call — no LLM, no rate limit, matches what Gemini's grounding took all session
//   to get right on a lucky run.
// - "Yamjal" ambiguity (two real, differently-located places share this name — confirmed
//   via distinct real Google Place data, not a hallucination): `locationBias` alone does
//   NOT fix this (it's a soft ranking nudge — the wrong, more prominent "Yamjal,
//   Secunderabad" still won even with bias centered 36km away). `locationRestriction`
//   (a hard rectangle) DOES fix it — filters to only the correct real cluster. So the
//   region box below is applied as a hard restriction, not a bias.
//
// Nominatim (free OSM) is kept as a fallback ONLY — for when GOOGLE_MAPS_API_KEY is
// unset, or Google's undisclosed daily cap on the Demo Key is hit (calls pause, no
// charge, per Google's own docs) or any other failure. It should not be the everyday
// path anymore; Google is authoritative and not subject to Nominatim's usage-policy
// rate limit that this session's own testing volume tripped earlier.

const candidateCache = new Map();
const regionBoxes = new Map(); // region string (lowercased) → box or null

const HOME_CITY = process.env.HOME_CITY || 'Hyderabad, Telangana, India';
const HOME_RADIUS_DEG = 0.5; // ~55km — only used for the Nominatim-box fallback path

export const sleep = ms => new Promise(r => setTimeout(r, ms)); // exported so exit-table.js can reuse the same Nominatim spacing discipline

// ---------- Google Places (New) + Geocoding v4 — primary path ----------

async function getRegionBoxGoogle(region, key) {
  try {
    const res = await fetch(`https://geocode.googleapis.com/v4beta/geocode/address/${encodeURIComponent(region)}?key=${key}`);
    if (!res.ok) return null;
    const data = await res.json();
    const vp = data.results?.[0]?.viewport;
    if (!vp) return null;
    return { minLat: vp.low.latitude, minLon: vp.low.longitude, maxLat: vp.high.latitude, maxLon: vp.high.longitude };
  } catch { return null; }
}

// Returns null (not []) on any failure/unavailability — null is the signal to the
// caller to fall back to Nominatim; [] means Google genuinely found nothing.
async function googlePlacesSearch(query, box, limit, key) {
  const body = { textQuery: query };
  // Hard restriction, not locationBias — confirmed via live testing that bias alone
  // isn't enough to overcome a more "prominent" wrong same-named place elsewhere.
  if (box) {
    body.locationRestriction = {
      rectangle: {
        low: { latitude: box.minLat, longitude: box.minLon },
        high: { latitude: box.maxLat, longitude: box.maxLon },
      },
    };
  }
  try {
    const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location,places.types,places.addressComponents',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null; // includes 403/429-style cap-hit responses — fall back
    const data = await res.json();
    return (data.places || []).slice(0, limit).map(p => ({
      lat: p.location.latitude,
      lon: p.location.longitude,
      displayName: p.formattedAddress || p.displayName?.text || query,
      lowConfidence: false, // real Places result, not a generic road/way feature
      matchedQuery: query,
      types: p.types ?? [],
      addressComponents: p.addressComponents ?? [],
    }));
  } catch { return null; }
}

const AREA_TYPES = ['locality', 'sublocality_level_1', 'sublocality', 'neighborhood'];
// Google tags sublocality_level_2/3/4 results with the bare 'sublocality' string too
// (confirmed in raw data), so a naive AREA_TYPES.some() match lets deeper, too-
// specific/verbose levels slip through — explicitly reject those even if they also
// carry the generic tag.
const DEEP_SUBLOCALITY = ['sublocality_level_2', 'sublocality_level_3', 'sublocality_level_4', 'sublocality_level_5'];

// When a message gives just a bare area name ("Yamjal") with no road/building
// specifics, Places Text Search's top result is often a specific POI or road within
// that area (confirmed real case: "Yamjal" → "Turka Yamjal Road", a `route`-typed
// result, or even an unrelated florist) rather than the area itself — Text Search is
// fundamentally a POI/business search, not built to resolve named areas.
//
// REVERSE-geocode the resolved point's own coordinate (works regardless of which
// source — Google Places or Nominatim — produced it) to find real area candidates.
// Real bug found in testing: picking strictly by administrative TYPE priority is
// wrong — reverse-geocoding "Yamjal" gives "Nadargul" (a `locality`) ahead of
// "Gurram Guda" (only `sublocality_level_1`) by type rank, but the colloquially
// correct, locally-recognized area ("Turkayamjal") never appears in the reverse-
// geocode hierarchy at all — it only showed up because an earlier version of this
// function EXTRACTED a candidate name from a nearby `route` result ("Turkayamjal X
// Roads") and forward-geocoded it. User's explicit correction (2026-07-06): a road
// can be informally named after any nearby recognizable place without that place
// actually being the containing administrative area — road-name extraction is NOT a
// reliable source of area candidates, full stop. Removed entirely. The only
// authoritative source now is Google's own real reverse-geocode area hierarchy
// (the actual official box/boundary data), nothing text-derived from a road name.
//
// Returns: null (nothing to do — keep the original point), a single point object
// (one clear area from the official hierarchy), or an ARRAY (the rare case where the
// hierarchy itself yields more than one non-overlapping area-level result) — surfaced
// through the same needsClarification path as every other ambiguity in this app,
// never silently picked via a heuristic tiebreak.
export async function resolveAreaIfBare(query, point, key) {
  const isBareQuery = !query.includes(',') && query.trim().split(/\s+/).length <= 3;
  if (!isBareQuery) return null;

  // Real bug found in testing: a short query isn't necessarily a bare AREA name —
  // "Vanasthalipuram DPS school" is 3 words, no comma, and was wrongly substituted
  // with a generic area point even though Google's result was a correctly-matched,
  // specific, intentional place (a real school named in the query itself: "DPS
  // school" → result typed `school`/`secondary_school`). Don't second-guess a result
  // whose own type is explicitly named in the query — that's an intentional specific
  // reference, not an accidental road/POI match for what was meant as a bare area.
  const queryLower = query.toLowerCase();
  const typeExplicitlyAsked = point.types?.some(t => queryLower.includes(t.replace(/_/g, ' ')));
  if (typeExplicitlyAsked) return null;

  try {
    const res = await fetch(`https://geocode.googleapis.com/v4beta/geocode/location/${point.lat},${point.lon}?key=${key}`);
    if (!res.ok) return null;
    const data = await res.json();
    const results = data.results ?? [];

    const candidates = results
      .filter(r => AREA_TYPES.some(t => r.types?.includes(t)) && !DEEP_SUBLOCALITY.some(t => r.types?.includes(t)))
      .map(r => ({ lat: r.location.latitude, lon: r.location.longitude, displayName: r.formattedAddress }));

    // Drop anything too far away to plausibly be "the area" at all.
    const plausible = candidates.filter(c => haversineKm(point, c) <= 10);
    if (!plausible.length) return null;

    // De-dup near-identical candidates (different methods can agree) before deciding
    // whether this is genuinely contested.
    const distinct = [];
    for (const c of plausible) {
      if (!distinct.some(d => haversineKm(d, c) < 3)) distinct.push(c);
    }

    const toPoint = c => ({ lat: c.lat, lon: c.lon, displayName: c.displayName, lowConfidence: false, matchedQuery: query });
    if (distinct.length === 1) return toPoint(distinct[0]);
    return distinct.map(toPoint); // genuine disagreement — let the caller ask the user
  } catch { return null; }
}

// ---------- Nominatim (free OSM) — fallback path only ----------
// Kept mostly as-built earlier this session: cascading comma-segment (highest
// place_rank wins, region-name segments excluded) then word-trim fallback. This logic
// fixed three separate confirmed bugs earlier and is still worth keeping for when
// Google is unavailable, rather than failing outright.

// Nominatim's usage policy is max 1 request/second per client. Serialize every call
// through one queue so concurrent requests (inbox refresh + cron + submit) can't burst.
let nominatimQueue = Promise.resolve();
let lastNominatimAt = 0;
function nominatimFetch(url) {
  const request = nominatimQueue.then(async () => {
    const wait = 1100 - (Date.now() - lastNominatimAt);
    if (wait > 0) await sleep(wait);
    lastNominatimAt = Date.now();
    return fetch(url, { headers: { 'User-Agent': 'plains-carpool/1.0 (commute matching)' } });
  });
  nominatimQueue = request.then(() => {}, () => {});
  return request;
}

async function getRegionBoxNominatim(region) {
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(region)}`;
  let res;
  try { res = await nominatimFetch(url); }
  catch { return null; }
  if (!res.ok) return null;
  const results = await res.json();
  if (!results.length) return null;
  const lat = parseFloat(results[0].lat), lon = parseFloat(results[0].lon);
  return { minLon: lon - HOME_RADIUS_DEG, minLat: lat - HOME_RADIUS_DEG, maxLon: lon + HOME_RADIUS_DEG, maxLat: lat + HOME_RADIUS_DEG };
}

async function nominatimLookup(query, box, limit) {
  let url = `https://nominatim.openstreetmap.org/search?format=json&limit=${limit}&q=${encodeURIComponent(query)}`;
  if (box) url += `&viewbox=${box.minLon},${box.maxLat},${box.maxLon},${box.minLat}&bounded=1`;
  try {
    const res = await nominatimFetch(url);
    return res.ok ? await res.json() : [];
  } catch { return []; }
}

async function nominatimFallback(placeName, region, limit) {
  const box = await getRegionBoxNominatim(region);
  let results = await nominatimLookup(placeName, box, limit);
  let matchedQuery = placeName;

  // The region box is a strong hint, not a cage: a name that lives elsewhere
  // ("Bangalore" while in Hyderabad) must still be findable. Keep the local
  // hits first, then append the unbounded ones.
  if (box) {
    await sleep(300);
    const wide = await nominatimLookup(placeName, null, limit);
    const near = r => results.some(k =>
      Math.abs(parseFloat(k.lat) - parseFloat(r.lat)) < 0.02 &&
      Math.abs(parseFloat(k.lon) - parseFloat(r.lon)) < 0.02);
    const localN = results.length;
    // With local hits already found, only city/state-level places from elsewhere are
    // worth appending - otherwise every local search would drag in its namesakes.
    const keepWide = r => localN === 0 || (r.place_rank ?? 99) <= 18;
    results = results.concat(wide.filter(r => !near(r) && keepWide(r)));
    // A real city named like the query belongs near the top, not buried under
    // local shops that merely share the word ("Bangalore" bakeries in Hyderabad).
    const words = new Set(placeName.toLowerCase().split(/[,\s]+/).filter(w => w.length > 2));
    const admin = /city|town|village|suburb|administrative|state|district/i;
    const i = results.findIndex((r, idx) => idx >= localN &&
      admin.test(`${r.class || ''} ${r.type || ''}`) &&
      r.display_name.toLowerCase().split(/[,\s]+/).some(w => words.has(w)));
    if (i > 1) { const [hit] = results.splice(i, 1); results.splice(1, 0, hit); }
  }

  if (!results.length && box) {
    await sleep(300);
    results = await nominatimLookup(`${placeName}, ${region}`, null, limit);
  }

  if (!results.length) {
    const regionWords = new Set(region.toLowerCase().split(/[,\s]+/).filter(Boolean));
    const isRegionLike = s => {
      const words = s.toLowerCase().split(/\s+/).filter(Boolean);
      return words.every(w => regionWords.has(w));
    };
    const segments = placeName.split(',').map(s => s.trim()).filter(s => s && !isRegionLike(s));

    let best = null, bestRank = -1, bestSeg = null;
    for (const seg of segments) {
      await sleep(300);
      const segResults = await nominatimLookup(seg, box, limit);
      if (segResults.length && (segResults[0].place_rank ?? 0) > bestRank) {
        best = segResults;
        bestRank = segResults[0].place_rank ?? 0;
        bestSeg = seg;
      }
    }
    if (best) { results = best; matchedQuery = bestSeg; }
  }

  if (!results.length) {
    const words = placeName.trim().split(/\s+/);
    for (let cut = words.length - 1; cut >= 1 && !results.length; cut--) {
      await sleep(300);
      const trimmed = words.slice(0, cut).join(' ');
      results = await nominatimLookup(trimmed, box, limit);
      if (results.length) matchedQuery = trimmed;
    }
  }

  return results.map(r => ({
    lat: parseFloat(r.lat), lon: parseFloat(r.lon), displayName: r.display_name,
    lowConfidence: r.class === 'highway',
    matchedQuery,
  }));
}

// ---------- Public API — unchanged signatures, Google-first internals ----------

export async function geocodeCandidates(placeName, region, limit = 5) {
  if (!placeName) return [];
  region = region || HOME_CITY;
  const key = `${limit}|${region.trim().toLowerCase()}|${placeName.trim().toLowerCase()}`;
  if (candidateCache.has(key)) return candidateCache.get(key);

  const googleKey = process.env.GOOGLE_MAPS_API_KEY;
  let points = null;

  if (googleKey) {
    const box = await getRegionBoxGoogle(region, googleKey);
    points = await googlePlacesSearch(placeName, box, limit, googleKey);

    // Prefer the containing area over a specific POI/road for bare area-style
    // queries — e.g. "Yamjal" resolving to "Turka Yamjal Road" specifically, when
    // what a real message means is the general area, not that one road.
    if (points?.length) {
      const areaResult = await resolveAreaIfBare(placeName, points[0], googleKey);
      if (Array.isArray(areaResult)) {
        // Genuinely contested area name — surface all candidates rather than pick
        // one; they'll flow into the normal ambiguity/needsClarification path.
        points = [...areaResult, ...points.slice(1)];
      } else if (areaResult) {
        points = [areaResult, ...points.slice(1)];
      }
    }
  }

  if (points === null) {
    // Google unset, or unavailable/capped this call — degrade to free Nominatim
    // rather than fail outright.
    points = await nominatimFallback(placeName, region, limit);
  } else if (points.length) {
    // Cross-check against Nominatim for the SAME bare name, even though Google
    // succeeded — real bug found in testing: some place names are genuinely
    // ambiguous (confirmed real case, "Yamjal" — one real place near ORR Exit
    // 12/Bongulur, a completely different real place near Secunderabad), and
    // Google's own Places ranking doesn't even surface the alternate as a
    // candidate for a bare query — it just picks one, confidently, silently.
    // A tight geographic restriction *would* fix this, but only if you already
    // know which sub-area is right, which is circular for genuine ambiguity.
    // Instead: if free Nominatim's own top match for the same bare name is far
    // (>3km) from Google's answer, that disagreement between two independent
    // real map sources IS the ambiguity signal — surface Nominatim's point as
    // an additional candidate so the normal "multiple candidates, ask the user"
    // path (already built into the tool prompts) can catch it, rather than
    // silently trusting whichever provider answered.
    // Only trust the disagreement if Nominatim matched the name directly, with no
    // fallback degradation (comma-segment/word-trim) — a degraded match (confirmed
    // real case: "HCL tech phoenix avance" has no OSM entry, so Nominatim's cascade
    // trims it down to bare "HCL," which spuriously hits an unrelated, distant real
    // business also named "HCL") is a WEAKER, lower-quality match, not a co-equal
    // real alternative — treating it as ambiguity would ask the user unnecessary
    // questions on cases that were never actually ambiguous. Only a same-strength,
    // undegraded Nominatim match — like a bare "Yamjal" resolving directly, no
    // trimming needed — carries enough weight to challenge Google's answer.
    // One retry on empty — real non-determinism found in testing: an empty result
    // here is indistinguishable from "Nominatim genuinely has nothing," but it can
    // also mean a transient rate-limit/network blip silently swallowed by
    // nominatimLookup's catch-to-[] behavior. Since a false "no disagreement" here
    // means silently trusting a possibly-wrong answer (not a safe failure mode), a
    // single retry after a short wait is worth the extra latency.
    let nomi = await nominatimFallback(placeName, region, 1);
    // Capped at one retry with a short wait — Vercel Hobby's 10s function timeout
    // makes the original 1s→2s→4s chain dangerous. A single 400ms retry catches
    // transient blips without risking the whole request.
    if (!nomi.length) {
      await sleep(400);
      nomi = await nominatimFallback(placeName, region, 1);
    }
    const degraded = nomi.length && nomi[0].matchedQuery.trim().split(/\s+/).length < placeName.trim().split(/\s+/).length;
    if (nomi.length && !degraded) {
      const distKm = haversineKm(points[0], nomi[0]);
      if (distKm > 3) points = [...points, nomi[0]];
    }
  }

  // Never cache an empty result: it usually means Google was capped/unavailable and
  // the Nominatim fallback swallowed a transient error, and caching it would make the
  // same place permanently unresolvable for the life of the process. A genuine "no
  // such place" only costs one repeated lookup.
  if (points.length) candidateCache.set(key, points);
  return points;
}

export function haversineKm(a, b) {
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const lat1 = a.lat * Math.PI / 180, lat2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export async function geocode(placeName, region) {
  const candidates = await geocodeCandidates(placeName, region, 1);
  return candidates[0] ?? null;
}

// Real area name at a point: Google Geocoding (location) first, Nominatim fallback.
export async function reverseArea(lat, lon, key = process.env.GOOGLE_MAPS_API_KEY) {
  try {
    if (key) {
      const res = await fetch(`https://geocode.googleapis.com/v4beta/geocode/location/${lat},${lon}?key=${key}`);
      if (res.ok) {
        const data = await res.json();
        const r = data.results?.[0];
        const comp = r?.addressComponents?.find(c =>
          ['sublocality_level_1', 'sublocality', 'locality', 'neighborhood'].includes(c.types?.[0]));
        const name = comp?.longText || r?.formattedAddress?.split(',')[0];
        if (name) return name;
      }
    }
    const res = await nominatimFetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`);
    if (!res.ok) return null;
    const d = await res.json();
    const a = d?.address ?? {};
    return a.suburb || a.neighbourhood || a.city_district || a.village || a.town || a.city
      || d?.display_name?.split(',')[0] || null;
  } catch { return null; }
}

// ---------- Numbered highway exits ----------
// "Exit 19" is a junction number, not a place name - Nominatim can't find it and a
// raw text search returns random businesses with "Exit" in their name. OSM tags
// motorway junctions with their exit number, so one Overpass query (keyless) turns
// the number into the real locality. Mirrors are tried in order; a broken mirror
// answers XML, which fails res.json() and moves on to the next.
const exitCache = new Map(); // "region|number" -> results
// Public Overpass instances come and go (capacity 502s, half-broken mirrors), so
// they race in parallel and the first real JSON answer wins.
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

async function overpassJson(url, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'plains-carpool/1.0 (commute matching)' },
      body,
    });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json(); // a broken mirror answers XML, so this throws too
  } finally { clearTimeout(timer); }
}

export async function searchExitOSM(exitNumber, region) {
  const key = `${region.toLowerCase()}|${exitNumber}`;
  if (exitCache.has(key)) return exitCache.get(key);
  const box = await getRegionBoxNominatim(region);
  if (!box) return [];
  const bbox = `${box.minLat},${box.minLon},${box.maxLat},${box.maxLon}`;
  const body = `data=${encodeURIComponent(
    `[out:json][timeout:20];node["highway"="motorway_junction"]["ref"="${exitNumber}"](${bbox});out 30;`)}`;
  const json = await Promise.any(OVERPASS.map(u => overpassJson(u, body))).catch(() => null);
  if (!json) return [];
  const nodes = (json.elements || []).filter(e => Number.isFinite(e.lat) && Number.isFinite(e.lon));
  // one junction is several nodes sharing a name: average them into one result
  const groups = new Map();
  for (const e of nodes) {
    const name = e.tags?.name || `Exit ${exitNumber}`;
    const g = groups.get(name) || { label: name, lat: 0, lon: 0, n: 0 };
    g.lat += e.lat; g.lon += e.lon; g.n++;
    groups.set(name, g);
  }
  const out = [...groups.values()].map(g =>
    ({ label: `Exit ${exitNumber} · ${g.label}`, lat: g.lat / g.n, lon: g.lon / g.n }));
  if (out.length) exitCache.set(key, out); // never cache a miss: a flaky mirror would poison it
  return out;
}

// Last resort for approximate spellings: Photon (OSM, keyless) is fuzzy where
// Nominatim is exact - "Bongloor" finds Bonguloor. Results are kept inside the
// region box (with a small pad) so a lookalike name on another continent can't win.
async function photonLookup(placeName, region, limit) {
  const box = await getRegionBoxNominatim(region);
  let url = `https://photon.komoot.io/api/?q=${encodeURIComponent(placeName)}&limit=${Math.max(limit * 2, 8)}`;
  if (box) url += `&lat=${((box.minLat + box.maxLat) / 2).toFixed(4)}&lon=${((box.minLon + box.maxLon) / 2).toFixed(4)}`;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'plains-carpool/1.0 (commute matching)' },
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = await res.json();
    const inBox = f => {
      const [lon, lat] = f.geometry?.coordinates || [];
      if (!box || !Number.isFinite(lat)) return true;
      const pad = 0.1;
      return lat >= box.minLat - pad && lat <= box.maxLat + pad &&
             lon >= box.minLon - pad && lon <= box.maxLon + pad;
    };
    return (data.features || []).filter(inBox).slice(0, limit).map(f => {
      const p = f.properties || {};
      const [lon, lat] = f.geometry.coordinates;
      const label = [p.name, p.street, p.district, p.city, p.state]
        .filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
      return { lat, lon, displayName: label || placeName, lowConfidence: true, matchedQuery: p.name || placeName };
    });
  } catch { return []; }
}

// Plain place search for pickers: unlike geocodeCandidates it does NOT swap a POI
// for its containing area - "Amb Mall" must come back as the mall.
// Repeated identical searches are answered from here instead of hitting the
// geocoders again (they are rate-limited and shared).
const searchCache = new Map(); // "region|query|limit" -> { at, results }
const SEARCH_TTL = 10 * 60 * 1000;

export async function searchPlacesRaw(query, region, limit = 5) {
  const q = String(query || '').trim();
  if (!q) return [];
  region = region || HOME_CITY;
  const key = `${region.toLowerCase()}|${q.toLowerCase()}|${limit}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.results;
  const results = await searchPlacesUncached(q, region, limit);
  if (searchCache.size >= 200) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(key, { at: Date.now(), results });
  return results;
}

async function searchPlacesUncached(q, region, limit) {
  // "Exit 19" is a junction number - resolve it from OSM before any text search.
  const exitM = /\bexit\s*(?:no\.?|number)?\s*(\d{1,2})\b/i.exec(q);
  if (exitM) {
    const exits = await searchExitOSM(Number(exitM[1]), region);
    if (exits.length) return exits.slice(0, limit);
  }
  const googleKey = process.env.GOOGLE_MAPS_API_KEY;
  if (googleKey) {
    const box = await getRegionBoxGoogle(region, googleKey);
    const points = await googlePlacesSearch(q, box, limit, googleKey);
    if (points?.length) return points;
  }
  const local = await nominatimFallback(q, region, limit);
  if (local.length) return local;
  return photonLookup(q, region, limit); // nothing exact: try the fuzzy spelling
}
