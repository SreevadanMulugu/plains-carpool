import 'dotenv/config';
import express from 'express';
import { timingSafeEqual, randomInt, createHmac } from 'node:crypto';
// The actual fix for gemma4's core unreliability lives inside the tool-loop parsers
// in lib/ai.js: it's a hard, code-enforced rule (zero tool calls made + a place
// claimed = untrusted, auto-escalate to Maps grounding) rather than a keyword guess about
// which messages "look like" they need it. A regex for "exit"/"toll" only catches that
// one pattern — the real rule the user wants is generic: ANY unverified place claim is a
// violation, whatever the message says. So this file just calls the parser directly.
// parseCommute dispatches on AI_PROVIDER (gemini by default); do not hardcode a vendor
// here again — that is what silently pinned production to an out-of-credits Ollama key.
import { parseCommute as parseCommuteWithTools } from './lib/ai.js';
import { geocodeCandidates, haversineKm, resolveAreaIfBare, reverseArea, searchPlacesRaw, searchExitOSM } from './lib/geocode.js';
import { scoreRouteMatch } from './lib/match.js';
import { getRoute } from './lib/route.js';
import * as db from './lib/db.js';
import { startDailyMatchJob, runDailyMatchJob, runPreDepartureCheck } from './lib/cron.js';
import { VAPID_PUBLIC_KEY, sendPush, sendExpoPush } from './lib/push.js';
import { startEtaWatcher, checkEtasAndNotify, getRouteEta, getRouteEtaMinutes, etaTimeStr } from './lib/eta.js';
import { installFetchTimeout } from './lib/http.js';
import { normalizeEmail, hashEmailCode, sendVerificationEmail, sendMatchEmail } from './lib/mail.js';

// Every outbound call gets a hard timeout so one slow upstream can't exhaust the
// serverless function budget.
installFetchTimeout();

const app = express();

// ---------- CORS ----------
// The web app runs on a different origin from the API (departhyd.vercel.app),
// so a browser needs explicit permission. Native apps and curl send no Origin
// and are unaffected. Override the list with CORS_ORIGINS if the site moves.
const CORS_ORIGINS = (process.env.CORS_ORIGINS ||
  'https://departhyd.vercel.app,https://plains-carpool.vercel.app')
  .split(',').map(o => o.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (!origin) return next();
  const allowed = CORS_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (allowed) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'authorization, content-type, x-identity-id');
    res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.set('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use(express.json());
// extensions: ['html'] lets /app serve public/app.html, /download serve public/download.html etc.
app.use(express.static('public', { extensions: ['html'] }));

// ---------- Access control ----------
// Identity sessions: the client holds a random token (localStorage) and sends it
// as `Authorization: Bearer <token>` together with `X-Identity-Id`. Only a hash of
// the token is stored server-side, so the identity id alone grants nothing.
function bearerToken(req) {
  const h = req.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function requestedIdentityId(req) {
  return req.get('x-identity-id') || req.body?.identityId || req.query?.identityId || null;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// Resolves the caller's identity from headers, or null.
async function authenticateIdentity(req) {
  const identityId = requestedIdentityId(req);
  if (!identityId) return null;
  const identity = await db.getIdentityById(identityId);
  if (!identity || !db.verifyIdentitySecret(identity, bearerToken(req))) return null;
  return identity;
}

async function requireIdentity(req, res, next) {
  try {
    const identity = await authenticateIdentity(req);
    if (!identity) return res.status(401).json({ ok: false, error: 'sign-in required' });
    req.identity = identity;
    next();
  } catch (e) { next(e); }
}

async function requireProfileOwnership(req, res, profileId) {
  if (!profileId) { res.status(400).json({ ok: false, error: 'profileId required' }); return false; }
  const owned = await db.profileBelongsToIdentity(profileId, req.identity.id);
  if (!owned) { res.status(403).json({ ok: false, error: 'not your profile' }); return false; }
  return true;
}

// Best-effort fixed-window limiter (per serverless instance; a real deployment
// should put this in front of the API at the edge as well).
const rateBuckets = new Map();
function rateLimit({ windowMs = 60_000, max = 120 } = {}) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.ip}|${req.path}|${Math.floor(now / windowMs)}`;
    const count = (rateBuckets.get(key) || 0) + 1;
    rateBuckets.set(key, count);
    if (rateBuckets.size > 10_000) rateBuckets.clear();
    if (count > max) return res.status(429).json({ ok: false, error: 'too many requests, slow down' });
    next();
  };
}

app.use('/api', rateLimit({ max: 240 }));

// During commute hours (IST 6–10am, 4–8pm), piggyback pre-departure check on any API call.
// This gives "good enough" delivery on Vercel Hobby (which only allows daily crons) as long
// as any user makes any API request in the 5-min notification window — likely at pilot scale.
// For guaranteed delivery, set up an external 1-minute cron via cron-job.org pointing at
// POST /api/admin/pre-departure-check with header X-Admin-Token: <ADMIN_TOKEN>.
app.use('/api', (req, res, next) => {
  const h = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getHours();
  if ((h >= 6 && h < 10) || (h >= 16 && h < 20)) {
    runPreDepartureCheck().catch(() => {});
  }
  next();
});

// Serves the Maps key + VAPID public key to the frontend.
// The VAPID public key is intentionally public (it's the P-256 EC public half of a key pair;
// only the private key needs protecting). It's required for subscribing to push.
app.get('/api/config', (req, res) => {
  res.json({
    googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || null,
    vapidPublicKey: VAPID_PUBLIC_KEY || null,
  });
});

// POST /api/auth/email/start { email } -> emails a 6-digit sign-in code.
// Email is the free verification channel (Orangepost/Resend-compatible), replacing
// the unverifiable "whoever knows the phone number claims it" model.
app.post('/api/auth/email/start', rateLimit({ max: 5 }), async (req, res, next) => { try {
  const email = normalizeEmail(req.body?.email);
  if (!email) return res.status(400).json({ ok: false, error: 'a valid email is required' });
  // Open to anyone by default. A deployment that wants a closed circle (one company,
  // one campus) can set COMPANY_EMAIL_DOMAINS="acme.com,acme.in" and only those
  // emails are accepted.
  const allowed = (process.env.COMPANY_EMAIL_DOMAINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(email.split('@')[1])) {
    return res.status(403).json({ ok: false, error: `use your company email (${allowed.map(d => '@' + d).join(' or ')})` });
  }
  const code = String(randomInt(100000, 1000000));
  await db.upsertEmailCode(email, hashEmailCode(email, code), Date.now() + 10 * 60 * 1000);
  const sent = await sendVerificationEmail(email, code);
  res.json({ ok: true, sent: sent.sent });
  } catch (e) { next(e); }
});

// POST /api/auth/email/verify { email, code, name?, phone? } -> signs in (or creates)
// the identity for that email and returns a session token.
app.post('/api/auth/email/verify', rateLimit({ max: 10 }), async (req, res, next) => { try {
  const email = normalizeEmail(req.body?.email);
  const code = String(req.body?.code || '').trim();
  const { name, phone } = req.body || {};
  if (!email || !/^\d{6}$/.test(code)) return res.status(400).json({ ok: false, error: 'email and 6-digit code required' });

  const row = await db.getEmailCode(email);
  if (!row || row.expires_at < Date.now() || row.attempts >= 5) {
    await db.deleteEmailCode(email);
    return res.status(401).json({ ok: false, error: 'code expired - request a new one' });
  }
  if (row.code_hash !== hashEmailCode(email, code)) {
    await db.bumpEmailCodeAttempts(email);
    return res.status(401).json({ ok: false, error: 'wrong code' });
  }
  await db.deleteEmailCode(email);

  const identity = await db.getOrCreateIdentityByEmail(email, name);
  const sessionToken = await db.rotateIdentitySecret(identity.id);
  // Phone is stored as contact info only, and only after the email proved ownership.
  if (phone) await db.setIdentityPhone(identity.id, phone).catch(() => false);
  res.json({ ok: true, identityId: identity.id, sessionToken, name: identity.name ?? name ?? null, email });
  } catch (e) { next(e); }
});

// POST /api/auth/google { idToken } -> signs in (or creates) the identity behind
// the Google account. Google has already verified the address, so no mail is
// sent; the token is checked against Google and must be minted for our client.
app.post('/api/auth/google', rateLimit({ max: 10 }), async (req, res, next) => { try {
  const idToken = String(req.body?.idToken || '');
  if (!idToken || idToken.length > 4096) return res.status(400).json({ ok: false, error: 'idToken required' });
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) return res.status(503).json({ ok: false, error: 'Google sign-in is not configured' });
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const info = r ? await r.json().catch(() => null) : null;
  // aud ties the token to OUR client; email_verified stops unverified addresses.
  if (!r?.ok || !info?.email || String(info.email_verified) !== 'true' || info.aud !== clientId) {
    return res.status(401).json({ ok: false, error: 'invalid Google token' });
  }
  const email = normalizeEmail(info.email);
  if (!email) return res.status(401).json({ ok: false, error: 'invalid Google email' });
  const allowed = (process.env.COMPANY_EMAIL_DOMAINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(email.split('@')[1])) {
    return res.status(403).json({ ok: false, error: `use your company email (${allowed.map(d => '@' + d).join(' or ')})` });
  }
  const identity = await db.getOrCreateIdentityByEmail(email, info.name);
  const sessionToken = await db.rotateIdentitySecret(identity.id);
  res.json({ ok: true, identityId: identity.id, sessionToken, name: identity.name ?? info.name ?? null, email });
  } catch (e) { next(e); }
});


// ---------- Saved places ----------
// The places behind quick chips (home, office, gym…). Kept per identity so they
// follow the person across devices, with coordinates so no map lookup is needed.

// GET /api/places/search?q=... -> candidate places for the app's live picker.
// One clear result is taken by the app automatically; several are shown to pick.
// GET /api/places/reverse?lat=&lon= -> the real area name at a point.
// GET /api/route/eta?fromLat=&fromLon=&toLat=&toLon= -> driving minutes under real conditions
app.get('/api/route/eta', rateLimit({ max: 30 }), async (req, res, next) => { try {
  const v = ['fromLat', 'fromLon', 'toLat', 'toLon'].map(k => Number(req.query[k]));
  if (v.some(n => !Number.isFinite(n))) return res.status(400).json({ ok: false, error: 'fromLat, fromLon, toLat, toLon required' });
  const eta = await getRouteEta(...v);
  const traffic = eta?.traffic ?? null;
  // Four states the car can act out: it passes, it slows, it queues, it's stuck.
  const state = traffic == null ? null
    : traffic < 0.15 ? 'free' : traffic < 0.45 ? 'slow' : traffic < 0.75 ? 'jam' : 'stuck';
  res.json({ ok: true, minutes: eta?.minutes ?? null, traffic, state });
  } catch (e) { next(e); } });

app.get('/api/places/reverse', rateLimit({ max: 30 }), async (req, res, next) => { try {
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ ok: false, error: 'lat and lon required' });
  res.json({ ok: true, area: await reverseArea(lat, lon) });
  } catch (e) { next(e); } });

app.get('/api/places/search', rateLimit({ max: 30 }), async (req, res, next) => { try {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ ok: true, places: [] });
  const pts = await searchPlacesRaw(q, String(req.query.region || 'Hyderabad, Telangana, India'), 5).catch(() => []);
  // Collapse near-duplicates: the same mall/area often comes back several times
  // with slightly different labels. ~220 m apart counts as the same place.
  const kept = [];
  for (const p of pts || []) {
    if (kept.some(k => Math.abs(k.lat - p.lat) < 0.002 && Math.abs(k.lon - p.lon) < 0.002)) continue;
    kept.push(p);
  }
  res.json({ ok: true, places: kept.slice(0, 5).map(p => ({ label: p.displayName ?? p.label ?? q, lat: p.lat, lon: p.lon })) });
  } catch (e) { next(e); } });

app.get('/api/places', requireIdentity, async (req, res, next) => { try {
  res.json({ ok: true, places: await db.listSavedPlaces(req.identity.id) });
  } catch (e) { next(e); }
});

app.post('/api/places', requireIdentity, async (req, res, next) => { try {
  const { label, lat, lon } = req.body || {};
  const name = String(label || '').trim().toLowerCase().slice(0, 40);
  if (!name || typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ ok: false, error: 'label, lat and lon are required' });
  }
  await db.saveSavedPlace(req.identity.id, name, lat, lon);
  res.json({ ok: true, places: await db.listSavedPlaces(req.identity.id) });
  } catch (e) { next(e); }
});

app.post('/api/places/delete', requireIdentity, async (req, res, next) => { try {
  const id = Number(req.body?.id);
  if (!id) return res.status(400).json({ ok: false, error: 'id required' });
  await db.deleteSavedPlace(req.identity.id, id);
  res.json({ ok: true, places: await db.listSavedPlaces(req.identity.id) });
  } catch (e) { next(e); }
});

// session token. A device that has an identity but no secret yet claims one on first
// call (legacy web clients and the native app); after that the token is required for
// every identity-scoped endpoint.
// Rate-limited because claiming a secret by phone number is the one endpoint that
// hands out credentials: keep it too slow to enumerate unclaimed numbers.
app.post('/api/session', rateLimit({ max: 10 }), async (req, res, next) => { try {
  const { identityId, phone } = req.body || {};
  let identity = null;
  if (identityId) identity = await db.getIdentityById(identityId);
  else if (phone) identity = await db.getOrCreateIdentity(phone);
  if (!identity) return res.status(identityId ? 404 : 400).json({ ok: false, error: identityId ? 'unknown account' : 'identityId or phone required' });
  if (identity.secret_hash) {
    if (!db.verifyIdentitySecret(identity, bearerToken(req))) return res.status(401).json({ ok: false, error: 'invalid session' });
    return res.json({ ok: true, identityId: identity.id, name: identity.name });
  }
  const fresh = await db.issueIdentitySecret(identity.id);
  if (!fresh) return res.status(409).json({ ok: false, error: 'session claim conflict, retry' });
  res.json({ ok: true, identityId: identity.id, name: identity.name, sessionToken: fresh });
  } catch (e) { next(e); }
});

// POST { identityId, subscription: { endpoint, keys: { p256dh, auth } } }
// Called once by the frontend after the user grants push permission.
app.post('/api/push/subscribe', requireIdentity, async (req, res, next) => { try {
  const { subscription } = req.body;
  if (!subscription?.endpoint) {
    return res.status(400).json({ ok: false, error: 'subscription.endpoint is required' });
  }
  await db.upsertPushSubscription(
    req.identity.id, subscription.endpoint,
    subscription.keys?.p256dh, subscription.keys?.auth
  );
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST { profileId } — giver confirms departure (taps notification or "I'm Leaving" button).
// Immediately notifies all matched takers: "Your ride is starting, ETA: HH:MM" — using the
// pre-computed etaAtPickup from match scoring, NOT a live Routes API call. The live ETA
// (Routes API) only kicks in when the giver is actually close to the pickup (eta.js watcher).
app.post('/api/location/start', requireIdentity, async (req, res, next) => { try {
  const { profileId, lat, lon } = req.body;
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  const profile = await db.getProfile(profileId);
  if (!profile || profile.role !== 'giver') {
    return res.status(400).json({ ok: false, error: 'profileId must belong to an active giver profile' });
  }
  if (lat != null && lon != null) await db.upsertLiveLocation(profileId, lat, lon);

  // Push to all matched takers with a live Routes API ETA from giver's actual position —
  // this is the one Routes API call that's worth making unconditionally: the giver has
  // just confirmed departure, so current traffic-aware ETA is precisely what the taker needs.
  const takerMatches = await db.getMatchedTakersForGiver(profileId).catch(() => []);
  const giverIdentity = await db.getIdentityForProfile(profileId).catch(() => null);
  const giverFirst = giverIdentity?.name?.split(' ')[0] ?? 'Your driver';
  for (const t of takerMatches) {
    const subs = await db.getPushSubscriptionsForIdentity(t.taker_identity_id).catch(() => []);
    if (!subs.length) continue;

    // Live ETA from giver's current position to this taker's pickup — one call per taker
    let etaStr = '';
    if (lat != null && lon != null && t.origin_lat != null) {
      const etaMin = await getRouteEtaMinutes(lat, lon, t.origin_lat, t.origin_lon).catch(() => null);
      if (etaMin != null) etaStr = ` Arrives at ${etaTimeStr(etaMin)}.`;
    }

    const msg = {
      title: `${giverFirst} has left`,
      body: `Your ride is on the way.${etaStr} Head to your pickup point.`,
      tag: `departure-${profileId}`,
      requireInteraction: true,
      payload: { type: 'departure', giverProfileId: profileId },
    };
    for (const sub of subs) {
      const r = await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, msg);
      if (!r.ok && r.status === 410) await db.deletePushSubscription(sub.endpoint);
    }
    const expoTokens = await db.getExpoPushTokensForIdentity(t.taker_identity_id).catch(() => []);
    for (const tok of expoTokens) await sendExpoPush(tok, msg).catch(() => {});
  }

  res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST { profileId, lat, lon } — giver app posts every 30s.
// Each update triggers an immediate ETA check so the notification fires as soon as the
// threshold is crossed rather than waiting for the next polling interval.
app.post('/api/location/update', requireIdentity, async (req, res, next) => { try {
  const { profileId, lat, lon } = req.body;
  if (lat == null || lon == null) {
    return res.status(400).json({ ok: false, error: 'profileId, lat, and lon are required' });
  }
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return res.status(400).json({ ok: false, error: 'invalid coordinates' });
  }
  // Two fixes tell the speed: that is how Depart knows the car is moving,
  // creeping in traffic, or standing still.
  const prev = await db.getLiveLocation(profileId).catch(() => null);
  await db.upsertLiveLocation(profileId, lat, lon);
  if (prev && prev.lat != null) {
    const dt = (Date.now() - (prev.updated_at ?? 0)) / 1000;
    const km = haversineKm(prev.lat, prev.lon, lat, lon);
    if (dt >= 5) {
      const kmh = km / dt * 3600;
      await db.setLiveMotion(profileId, kmh < 2 ? 'stopped' : kmh < 12 ? 'traffic' : 'moving').catch(() => {});
    }
  }
  // Fire ETA check immediately on each location update — don't wait for the interval timer.
  checkEtasAndNotify().catch(e => console.error('[location/update eta check]', e));
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// GET /api/location/eta?profileId=X → live ETA (minutes) from the giver's shared
// position to their first matched taker's pickup. Used by the native app's journey map.
app.get('/api/location/eta', requireIdentity, async (req, res, next) => { try {
  const { profileId } = req.query;
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  const loc = await db.getLiveLocation(profileId);
  if (!loc) return res.json({ ok: true, etaMin: null });
  const takers = await db.getMatchedTakersForGiver(profileId);
  const first = takers.find(t => t.origin_lat != null);
  if (!first) return res.json({ ok: true, etaMin: null });
  const etaMin = await getRouteEtaMinutes(loc.lat, loc.lon, first.origin_lat, first.origin_lon).catch(() => null);
  res.json({ ok: true, etaMin });
  } catch (e) { next(e); }
});

// GET /api/ride/state?profileId=X&withProfileId=Y -> the car's real state on a
// confirmed ride: moving, creeping in traffic, or stopped, from the driver's fixes.
app.get('/api/ride/state', requireIdentity, async (req, res, next) => { try {
  const { profileId, withProfileId } = req.query;
  if (!profileId || !withProfileId) return res.status(400).json({ ok: false, error: 'profileId and withProfileId are required' });
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  if (!(await db.confirmedMatchBetween(profileId, withProfileId))) return res.status(403).json({ ok: false, error: 'No confirmed ride between you' });
  const [me, other] = await Promise.all([db.getProfile(profileId), db.getProfile(withProfileId)]);
  const giverId = me?.role === 'giver' ? profileId : other?.role === 'giver' ? withProfileId : null;
  const loc = giverId ? await db.getLiveLocation(giverId) : null;
  res.json({ ok: true, motion: loc?.motion ?? null, updatedAt: loc?.updated_at ?? null });
  } catch (e) { next(e); }
});

// POST { profileId } — giver taps "Stop Sharing" or trip is estimated complete.
app.post('/api/location/stop', requireIdentity, async (req, res, next) => { try {
  const { profileId } = req.body;
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  await db.stopLiveLocation(profileId);
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// DELETE /api/account → erase this identity and everything attached to it.
// The app offers it in Settings, so no one has to email or call to leave.
app.delete('/api/account', requireIdentity, async (req, res, next) => { try {
  const result = await db.deleteIdentity(req.identity.id);
  res.json({ ok: true, ...result });
  } catch (e) { next(e); } });

// GET /api/board/mine → who else is really on your road in your hour: counts of
// active, non-test profiles within 2 km of your origin and destination and
// ±30 min of your time, split by role.
app.get('/api/board/mine', requireIdentity, async (req, res, next) => { try {
  const active = await db.getActiveProfilesForIdentity(req.identity.id);
  const mine = active[0];
  if (!mine) return res.json({ ok: true, drivers: 0, riders: 0, corridor: null, window: null });
  res.json({ ok: true, ...(await db.corridorCounts(mine)) });
  } catch (e) { next(e); } });

// GET /api/inbox → unseen match updates for the signed-in identity, so a recurring
// commuter sees "what changed" the next time they open the app instead of needing any
// real push/SMS/email transport (deliberately not built — see lib/cron.js/plan notes).
app.get('/api/inbox', requireIdentity, async (req, res, next) => { try {
  const identity = req.identity;

  // User-controlled refresh: opening the inbox re-scores this identity's own active
  // profile(s) right now, rather than only ever reflecting the last nightly cron pass —
  // gated by MATCH_REFRESH_COOLDOWN_MS so repeated opens don't re-hit the Routes API for
  // nothing. Per-profile failures (e.g. a routing hiccup) shouldn't break the whole inbox.
  let candidates = null;
  if (identity) {
    const now = Date.now();
    const activeProfiles = await db.getActiveProfilesForIdentity(identity.id);
    await Promise.all(
      activeProfiles
        .filter(p => now - (p.last_matched_at ?? 0) > MATCH_REFRESH_COOLDOWN_MS)
        .map(p => matchAndNotify(p).catch(e => console.error('[inbox refresh]', e)))
    );
    // How many people on the other side are on the board at all? Zero is an honest
    // answer ("nobody to match yet") instead of a search that can only spin.
    const role = activeProfiles[0]?.role;
    if (role) candidates = (await db.getActiveProfiles(role === 'taker' ? 'giver' : 'taker')).length;
  }

  res.json({ ok: true, identityId: identity?.id ?? null, candidates,
    notifications: identity ? await db.getActiveNotifications(identity.id) : [] });
  } catch (e) { next(e); }
});

// POST { ids: [...] } → mark notifications as seen once the user has opened the inbox.
app.post('/api/inbox/ack', requireIdentity, async (req, res, next) => { try {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ ok: false, error: 'ids must be an array' });
  await db.ackNotifications(ids, req.identity.id);
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST { takerProfileId, giverProfileId } — taker picks this giver from their options.
// Marks the match as explicitly chosen; giver's departure push will prioritise confirmed takers.
app.post('/api/match/taker-confirm', requireIdentity, async (req, res, next) => { try {
  const { takerProfileId, giverProfileId } = req.body;
  if (!giverProfileId) return res.status(400).json({ ok: false, error: 'takerProfileId and giverProfileId required' });
  if (!(await requireProfileOwnership(req, res, takerProfileId))) return;
  await db.takerConfirmMatch(takerProfileId, giverProfileId);
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST { takerProfileId, giverProfileId } - cancel a confirmed ride before pickup.
app.post('/api/match/taker-cancel', requireIdentity, async (req, res, next) => { try {
  const { takerProfileId, giverProfileId } = req.body || {};
  if (!takerProfileId || !giverProfileId) return res.status(400).json({ ok: false, error: 'takerProfileId and giverProfileId required' });
  if (!(await requireProfileOwnership(req, res, takerProfileId))) return;
  await db.takerCancelMatch(takerProfileId, giverProfileId);
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- Messages ----------
// A relay between the two people on a ride: the server stores the thread, so
// neither side ever sees the other's phone number.
app.post('/api/messages', requireIdentity, async (req, res, next) => { try {
  const { fromProfileId, toProfileId, body } = req.body || {};
  const text = String(body || '').trim().slice(0, 500);
  if (!fromProfileId || !toProfileId || !text) return res.status(400).json({ ok: false, error: 'fromProfileId, toProfileId and body are required' });
  if (fromProfileId === toProfileId) return res.status(400).json({ ok: false, error: 'You cannot message yourself' });
  if (!(await requireProfileOwnership(req, res, fromProfileId))) return;
  const message = await db.addMessage(fromProfileId, toProfileId, text);
  res.json({ ok: true, message });
  } catch (e) { next(e); }
});

app.get('/api/messages', requireIdentity, async (req, res, next) => { try {
  const { profileId, withProfileId, since } = req.query;
  if (!profileId || !withProfileId) return res.status(400).json({ ok: false, error: 'profileId and withProfileId are required' });
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  res.json({ ok: true, messages: await db.listMessages(profileId, withProfileId, Number(since) || 0) });
  } catch (e) { next(e); }
});

// ---------- Payments ----------
// The rider pays the shared fare inside the app; Razorpay holds it, and the
// driver's share settles 24 hours later - never instantly. The driver payout
// itself needs a RazorpayX route (fund account + payout API), configured
// separately; this side records the obligation and its settlement time.
function razorpayKeys() {
  return { id: process.env.RAZORPAY_KEY_ID, secret: process.env.RAZORPAY_KEY_SECRET };
}

app.post('/api/payment/order', requireIdentity, async (req, res, next) => { try {
  const { profileId, matchedProfileId, amount } = req.body || {};
  if (!profileId || !matchedProfileId) return res.status(400).json({ ok: false, error: 'profileId and matchedProfileId are required' });
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  // One payment per ride: a restart (or a second tap) must not charge again.
  const already = await db.paidPaymentBetween(profileId, matchedProfileId);
  if (already) return res.status(409).json({ ok: false, error: 'This ride is already paid', settlesAt: already.settlesAt });
  const rupees = Math.round(Number(amount));
  if (!(rupees > 0 && rupees <= 5000)) return res.status(400).json({ ok: false, error: 'Invalid amount' });
  const { id: keyId, secret } = razorpayKeys();
  if (!keyId || !secret) return res.status(503).json({ ok: false, error: 'Payments are not configured yet' });
  const r = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${keyId}:${secret}`).toString('base64'),
      'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: rupees * 100, currency: 'INR', receipt: `dep_${Date.now()}`,
      notes: { profileId, matchedProfileId } }),
  });
  const order = await r.json().catch(() => null);
  if (!r.ok || !order?.id) return res.status(502).json({ ok: false, error: order?.error?.description || 'Could not create the order' });
  await db.createPayment(order.id, profileId, matchedProfileId, order.amount);
  res.json({ ok: true, orderId: order.id, amount: order.amount, currency: order.currency, keyId });
  } catch (e) { next(e); }
});

app.post('/api/payment/verify', requireIdentity, async (req, res, next) => { try {
  const { orderId, paymentId, signature, profileId } = req.body || {};
  if (!orderId || !paymentId || !signature) return res.status(400).json({ ok: false, error: 'orderId, paymentId and signature are required' });
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  const pay = await db.getPayment(orderId);
  if (!pay || pay.profileId !== profileId) return res.status(404).json({ ok: false, error: 'Unknown order' });
  const { secret } = razorpayKeys();
  if (!secret) return res.status(503).json({ ok: false, error: 'Payments are not configured yet' });
  const expected = createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  const good = expected.length === String(signature).length
    && timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
  if (!good) return res.status(400).json({ ok: false, error: 'Bad signature' });
  const settlesAt = Date.now() + 24 * 60 * 60 * 1000;
  await db.markPaymentPaid(orderId, paymentId, settlesAt);
  res.json({ ok: true, settlesAt });
  } catch (e) { next(e); }
});

// POST { profileId, time } — correct the departure time on your own posted profile
// (the app asks when the message had no time) and re-score it immediately, so the
// matches aren't computed against a time-less profile.
app.post('/api/profile/time', requireIdentity, async (req, res, next) => { try {
  const { profileId, time } = req.body || {};
  if (!profileId || !time || !String(time).trim()) return res.status(400).json({ ok: false, error: 'profileId and time are required' });
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  const profile = await db.setProfileTime(profileId, String(time).trim());
  if (!profile) return res.status(404).json({ ok: false, error: 'profile not found' });
  const matches = await matchAndNotify(profile).catch(() => []);
  res.json({ ok: true, profile, matches });
  } catch (e) { next(e); }
});

// POST { matchedProfileId, reason? } - block & report the person behind a match.
// Mutual: neither side is ever matched with the other again, and open notifications
// between them are dropped.
app.post('/api/match/block', requireIdentity, async (req, res, next) => { try {
  const { matchedProfileId, reason } = req.body || {};
  if (!matchedProfileId) return res.status(400).json({ ok: false, error: 'matchedProfileId required' });
  const done = await db.blockProfileIdentity(req.identity.id, matchedProfileId, String(reason || '').slice(0, 500));
  if (!done) return res.status(404).json({ ok: false, error: 'profile not found' });
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST { takerProfileId, giverProfileId } — taker doesn't want this match.
// Removes it; re-runs matching so the next best giver surfaces in the next inbox load.
app.post('/api/match/taker-skip', requireIdentity, async (req, res, next) => { try {
  const { takerProfileId, giverProfileId } = req.body;
  if (!giverProfileId) return res.status(400).json({ ok: false, error: 'takerProfileId and giverProfileId required' });
  if (!(await requireProfileOwnership(req, res, takerProfileId))) return;
  await db.takerSkipMatch(takerProfileId, giverProfileId);
  // Re-run matching for this taker profile so the inbox immediately shows the next option
  const profile = await db.getProfile(takerProfileId);
  if (profile) await matchAndNotify(profile).catch(() => {});
  res.json({ ok: true });
  } catch (e) { next(e); }
});

// The "always verify via real Maps data, unconditionally" rule now lives inside
// geocodeCandidates() itself (lib/geocode.js) — it always calls the real Google Places
// API first (via the card-free Demo Key), only degrading to free Nominatim if Google is
// unavailable. It also cross-checks Google's answer against Nominatim's for the same
// bare name, appending Nominatim's point as a second candidate when they disagree by a
// meaningful distance — real bug found in testing: some place names are genuinely
// ambiguous (confirmed: "Yamjal" — two distinct real places, ORR-area and
// Secunderabad), and Google's own ranking doesn't even surface the alternate for a
// bare query.
//
// IMPORTANT: raw candidate count is NOT the ambiguity signal — a broad query like
// "HCL tech phoenix avance" naturally returns several buildings within the SAME real
// campus (confirmed: 5 Google results all within ~1km of each other), which is normal
// search granularity, not ambiguity. The actual signal is GEOGRAPHIC SPREAD: only
// treat it as genuine ambiguity when candidates fall into meaningfully separate real
// locations (>3km apart) — cluster candidates against the top pick and only surface
// the ones that are far from it.
async function resolvePoint(placeName, region) {
  if (!placeName) return { point: null, ambiguousOptions: null };
  const candidates = await geocodeCandidates(placeName, region, 5);
  if (!candidates.length) return { point: null, ambiguousOptions: null };

  const top = candidates[0];
  const distinct = [top, ...candidates.slice(1).filter(c => haversineKm(top, c) > 3)];

  // Prefer the containing area over a specific POI/road for each distinct candidate,
  // not just whichever Google's own ranking happened to put first — the correct real
  // candidate for an ambiguous name (e.g. the south "Yamjal") can come from the
  // Nominatim cross-check rather than Google's native top pick, and needs the same
  // area-preference treatment applied to it. resolveAreaIfBare can itself return
  // MULTIPLE candidates when the area name is genuinely contested (e.g. two real,
  // independently-verified areas disagree) — flatten those in rather than pick one.
  const googleKey = process.env.GOOGLE_MAPS_API_KEY;
  let resolved = distinct;
  if (googleKey) {
    const areaResults = await Promise.all(distinct.map(c => resolveAreaIfBare(placeName, c, googleKey)));
    resolved = distinct.flatMap((c, i) => {
      const areaResult = areaResults[i];
      if (Array.isArray(areaResult)) return areaResult;
      return [areaResult || c];
    });
    // Re-dedupe — area-substitution can merge previously-distinct candidates onto
    // the same real area, or split one into several contested ones.
    const merged = [];
    for (const c of resolved) {
      if (!merged.some(m => haversineKm(m, c) <= 3)) merged.push(c);
    }
    resolved = merged;
  }

  if (resolved.length > 1) {
    return { point: resolved[0], ambiguousOptions: resolved.map(c => ({ label: c.displayName, lat: c.lat, lon: c.lon })) };
  }
  return { point: resolved[0], ambiguousOptions: null };
}

// Best-effort email for a new or changed match. Push needs FCM credentials;
// email only needs an address, which email sign-ins already have.
async function emailMatch(profile, pickupPin, m) {
  const ident = await db.getIdentityForProfile(profile.id).catch(() => null);
  if (!ident?.email || ident.is_test) return;
  await sendMatchEmail(ident.email, {
    origin: profile.origin, destination: profile.destination, time: profile.time,
    pickupPin, etaAtPickup: m.etaAtPickup, verdict: m.verdict,
  }).catch(() => {});
}

// Shared by /api/submit (real-time, on a fresh post) and /api/inbox (on-demand refresh,
// when a user reopens the app for an already-posted profile) — scores `stored` against
// every currently-active profile on the opposite role, persists/expires notifications,
// and returns the same `matches` shape both callers send to the frontend.
async function matchAndNotify(stored) {
  const opposite = stored.role === 'taker' ? 'giver' : 'taker';
  const [oppositeProfiles, skipped, blocked] = await Promise.all([
    db.getActiveProfiles(opposite),
    db.getSkippedProfileIds(stored.id),
    db.getBlockedIdentityIds(stored.identity_id),
  ]);
  // Never pair a person with their own other profile, a pair they skipped, or
  // someone either side blocked/reported.
  const storedIsTest = await db.isTestIdentity(stored.identity_id);
  const candidates = oppositeProfiles.filter(c =>
    c.identity_id !== stored.identity_id && !skipped.has(c.id) && !blocked.has(String(c.identity_id))
    && !!c.identityIsTest === !!storedIsTest);
  const scored = await Promise.all(
    candidates.map(async candidate => {
      const [taker, giver] = stored.role === 'taker' ? [stored, candidate] : [candidate, stored];
      return { candidate, ...(await scoreRouteMatch(taker, giver)) };
    })
  );
  const rank = { 'strong match': 0, 'possible match': 1, 'weak match': 2 };
  // The app never shows weak matches, so the server never sends them: any card a
  // client receives is a real match (this is also what the inbox notifications do).
  const ranked = scored.filter(m => m.verdict !== 'weak match')
    .sort((a, b) => (rank[a.verdict] - rank[b.verdict]) || ((a.timeGapMin ?? 9999) - (b.timeGapMin ?? 9999)));

  // Real matches get a persisted PIN (Uber-style pickup confirmation) instead of ever
  // exposing either party's phone number — the taker reads their PIN aloud at pickup,
  // the giver enters it to confirm the right person boarded. Never shown: name/phone.
  // originPoint/destPoint ARE kept (needed for the map preview) — only identity fields
  // (name/phone) are the sensitive ones being withheld here.
  const top = ranked.slice(0, 3);
  // Anything previously notified for this profile that is no longer a live match in
  // this run (now weak, or pushed out of the top 3) must be expired in BOTH directions
  // - otherwise the other person's inbox keeps a stale card forever.
  const kept = new Set(top.filter(m => m.verdict !== 'weak match').map(m => m.candidate.id));
  const previouslyNotified = await db.getNotificationPartners(stored.id);
  await Promise.all(previouslyNotified.filter(pid => !kept.has(pid)).map(async pid => {
    await db.expireNotificationIfExists(stored.id, pid);
    await db.expireNotificationIfExists(pid, stored.id);
  }));

  const matches = await Promise.all(top.map(async m => {
    const candidateView = {
      id: m.candidate.id, origin: m.candidate.origin, destination: m.candidate.destination,
      originPoint: m.candidate.originPoint, destPoint: m.candidate.destPoint,
      time: m.candidate.time, days: m.candidate.days,
    };
    if (m.verdict === 'weak match') {
      await db.expireNotificationIfExists(stored.id, m.candidate.id);
      await db.expireNotificationIfExists(m.candidate.id, stored.id);
      return { ...m, candidate: candidateView };
    }
    const bucket = m.timeGapMin != null ? Math.round(m.timeGapMin / 5) * 5 : 'null';
    const fingerprint = `${m.verdict}|${bucket}`;
    const mine = await db.upsertNotificationIfChanged(stored.id, m.candidate.id, m.verdict, fingerprint, m.etaAtPickup);
    const { pickupPin } = mine;
    // Mirror — write the notification from the opposite side's perspective so the
    // matched candidate's inbox reflects the new match without waiting for the cron.
    const theirs = await db.upsertNotificationIfChanged(m.candidate.id, stored.id, m.verdict, fingerprint, m.etaAtPickup).catch(() => null);
    // Email is the fallback when push can't reach someone: only on a real change,
    // never for test accounts, and never with the other person's contact details.
    await Promise.all([
      mine.changed ? emailMatch(stored, mine.pickupPin, m) : null,
      theirs?.changed ? emailMatch(m.candidate, theirs.pickupPin, m) : null,
    ]);
    if (stored.role === 'taker') {
      // The candidate is a giver — show their vehicle (to spot the car) and this
      // taker's own pickup PIN (theirs to read aloud, never the giver's to see).
      candidateView.vehicle = m.candidate.vehicle;
      if (m.candidate.plate) candidateView.plate = m.candidate.plate;
      m.pickupPin = pickupPin;
    }
    return { ...m, candidate: candidateView };
  }));

  // A strong match needs no tap: the server confirms the best one itself, so the
  // app only ever displays what the matcher decided. A cancel is stored as a skip
  // tombstone, so a cancelled pair can never be re-confirmed here.
  if (stored.role === 'taker') {
    const strong = matches.find(m => m.verdict === 'strong match');
    if (strong) {
      const current = await db.getActiveNotifications(stored.identity_id);
      if (!current.some(n => n.takerConfirmed)) await db.takerConfirmMatch(stored.id, strong.candidate.id);
    }
  }

  await db.touchLastMatched(stored.id);
  return matches;
}

// User-controlled refresh, not just the shared nightly sweep — but cooldown-gated so
// rapid repeat inbox opens don't re-hit the Routes API for the same profile over and
// over. 5 minutes is generous enough for "I just opened the app" to feel live, without
// turning every page load into a full re-score of every opposite-role profile.
const MATCH_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

// POST { text } → parsed commute + resolved coordinates
app.post('/api/parse', rateLimit({ max: 20 }), async (req, res, next) => { try {
  const { text, region } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ ok: false, error: 'text is required' });
  const reg = (region && region.trim()) || 'Hyderabad, Telangana, India';

  const parsed = await parseCommuteWithTools(text, reg);
  if (!parsed.ok) return res.status(502).json(parsed);

  // Always runs resolvePoint(), even when the parser already returned a confident
  // point of its own — per the mandatory-Maps rule, a prior confident result is not an
  // exception to skip the check on. origin/destination are independent lookups, so run
  // them concurrently rather than paying their latency twice in a row.
  const [origin, dest] = await Promise.all([
    resolvePoint(parsed.origin, reg),
    resolvePoint(parsed.destination, reg),
  ]);

  // "Exit 19" is a junction number, not a name the model can be trusted with: the
  // OSM junction lookup knows it, so fill whichever end is still unresolved.
  let originPoint = origin.point, destPoint = dest.point;
  const exitM = /\bexit\s*(?:no\.?|number)?\s*(\d{1,2})\b/i.exec(text);
  if (exitM && (!originPoint || !destPoint)) {
    const exits = await searchExitOSM(Number(exitM[1]), reg).catch(() => []);
    if (exits.length) {
      const pt = { lat: exits[0].lat, lon: exits[0].lon, displayName: exits[0].label };
      if (!originPoint) originPoint = pt; else destPoint = pt;
    }
  }

  res.json({ ...parsed, originPoint, destPoint, originAmbiguous: origin.ambiguousOptions, destAmbiguous: dest.ambiguousOptions });
  } catch (e) { next(e); }
});

// POST { profiles: [taker, giver] } → route-aware match score. Order matters — matching
// is asymmetric, so profiles[0] is always treated as the taker (rider), profiles[1] as
// the giver (driver) whose route the taker is checked against.
app.post('/api/match', async (req, res, next) => { try {
  const { profiles } = req.body;
  if (!Array.isArray(profiles) || profiles.length !== 2) {
    return res.status(400).json({ ok: false, error: 'profiles must be [taker, giver]' });
  }
  const result = await scoreRouteMatch(profiles[0], profiles[1]);
  res.json({ ok: true, ...result });
  } catch (e) { next(e); }
});

// POST { text, role, contact } → parses + geocodes + auto-checks against the opposite
// role's postings. Persisted via lib/db.js (SQLite) — contact identity (name+phone) is
// captured server-side for dedup and notifications ONLY; it is never shown to the
// matched counterpart. What IS shown, Uber-style: the giver's vehicle description, and
// a 4-digit pickup PIN the taker reads aloud and the giver enters to confirm boarding —
// no phone numbers exchanged between two people who've never met.
app.post('/api/submit', rateLimit({ max: 20 }), async (req, res, next) => { try {
  const { text, role, region, overrides, contact, vehicle, plate, upiId } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ ok: false, error: 'text is required' });
  if (role !== 'taker' && role !== 'giver') return res.status(400).json({ ok: false, error: 'role must be "taker" or "giver"' });
  if (!contact?.phone && !contact?.email) return res.status(400).json({ ok: false, error: 'contact.phone or contact.email is required' });
  const reg = (region && region.trim()) || 'Hyderabad, Telangana, India';

  // Look the identity up WITHOUT mutating it first: a bare phone number or email
  // must never rename or touch someone else's row before the bearer token is verified.
  // Email-verified accounts are addressed by email; everything else by phone.
  let identity = contact.email ? await db.getIdentityByEmail(String(contact.email).trim().toLowerCase()) : null;
  if (!identity) identity = await db.findIdentityByPhone(contact.phone);
  if (identity) {
    // Returning device: the token is required. The client claims one through
    // POST /api/session, so a failed submit can never lock the device out.
    if (identity.secret_hash && !db.verifyIdentitySecret(identity, bearerToken(req))) {
      return res.status(401).json({ ok: false, error: 'sign-in required' });
    }
    // Name is only accepted from an authenticated owner; a secret-less legacy row
    // can be claimed later through /api/session, so don't let it be renamed here.
    await db.touchIdentity(identity.id, identity.secret_hash ? contact.name : undefined);
  } else if (contact.email) {
    // An email we don't know is never turned into a new phone identity behind the user's back.
    return res.status(401).json({ ok: false, error: 'sign in with your email again' });
  } else {
    identity = await db.getOrCreateIdentity(contact.phone, contact.name);
  }
  if (!identity) return res.status(400).json({ ok: false, error: 'invalid phone number' });

  const parsed = await parseCommuteWithTools(text, reg);
  if (!parsed.ok) return res.status(502).json(parsed);

  // Model couldn't tell which of several real places the message meant (e.g. a bare
  // "TCS" with multiple campuses in the region) — ask the user instead of guessing.
  // Nothing gets stored on the board yet; the frontend resubmits once the user picks.
  if (parsed.needsClarification) {
    return res.json({
      ok: false,
      needsClarification: true,
      field: parsed.needsClarification.field,
      options: parsed.needsClarification.options,
      error: 'multiple places matched — pick one',
    });
  }

  // When the user already picked a point from a previous needsClarification round,
  // use it directly instead of re-resolving — real bug found in testing: re-parsing
  // the same text (even with an appended text hint) just re-extracts the same bare
  // place name and re-triggers the identical ambiguity, since the model doesn't
  // reliably fold a hint into a more specific extracted string. A direct coordinate
  // override sidesteps needing the model to notice anything at all.
  // origin/destination are independent lookups — run whichever ones actually need a
  // real resolvePoint() call concurrently instead of sequentially.
  const [origin, dest] = await Promise.all([
    overrides?.origin
      ? { point: { lat: overrides.origin.lat, lon: overrides.origin.lon, displayName: overrides.origin.label }, ambiguousOptions: null }
      : resolvePoint(parsed.origin, reg),
    overrides?.destination
      ? { point: { lat: overrides.destination.lat, lon: overrides.destination.lon, displayName: overrides.destination.label }, ambiguousOptions: null }
      : resolvePoint(parsed.destination, reg),
  ]);

  // Geocoding-level ambiguity (real cross-source disagreement, e.g. "Yamjal") — same
  // handling as the parser's own needsClarification above, just caught one layer
  // later, since Google's ranking alone doesn't surface this kind of ambiguity for
  // the AI to reason about in the first place.
  if (origin.ambiguousOptions) {
    return res.json({ ok: false, needsClarification: true, field: 'origin', options: origin.ambiguousOptions, error: 'multiple places matched for your pickup — pick one' });
  }
  if (dest.ambiguousOptions) {
    return res.json({ ok: false, needsClarification: true, field: 'destination', options: dest.ambiguousOptions, error: 'multiple places matched for your drop — pick one' });
  }

  // "via" is optional and best-effort (a route hint, not a required field like
  // origin/destination) — resolve it if present, but don't block the whole
  // submission over it being ambiguous; just take the top real candidate.
  const viaPoint = parsed.via ? (await resolvePoint(parsed.via, reg)).point : null;

  const originPoint = origin.point, destPoint = dest.point;
  const profile = { ...parsed, originPoint, destPoint, viaPoint, postedAt: Date.now() };

  const missing = [];
  if (!profile.originPoint) missing.push(parsed.origin ? `couldn't locate "${parsed.origin}"` : 'no pickup point in your message');
  if (!profile.destPoint) missing.push(parsed.destination ? `couldn't locate "${parsed.destination}"` : 'no drop point in your message');
  if (missing.length) {
    return res.json({ ok: false, needsInfo: true, error: missing.join(' · '), parsed: profile });
  }

  // Persist — upsertProfile dedups on (identity, role, route_fingerprint), fixing the
  // confirmed real bug where repeated resubmissions of the same commute (paraphrased
  // differently) created multiple near-identical stored entries.
  // vehicle + plate come from the mobile app's compose dock (giver-only fields)
  if (vehicle) parsed.vehicle = vehicle;
  if (plate) parsed.plate = plate;
  // Optional UPI handle so matched riders can pay their share directly. Invalid
  // values are ignored rather than failing the whole post.
  if (upiId && role === 'giver') await db.setIdentityUpi(identity.id, upiId).catch(() => false);
  const stored = await db.upsertProfile(identity.id, { ...parsed, role }, { originPoint, destPoint, viaPoint }, reg);

  // Matching is asymmetric (taker's pickup/dropoff checked against the giver's route),
  // so which side is "new" determines argument order, not just which list to scan.
  const matches = await matchAndNotify(stored);

  // Preview of the just-submitted person's own route — lets the frontend show a map
  // even before any match exists. Best-effort only (map is a visual aid, not scoring),
  // so a routing failure here shouldn't fail the whole submit.
  const ownRoute = await getRoute(profile.originPoint, profile.destPoint).catch(() => null);

  res.json({ ok: true, identityId: identity.id, parsed: { ...profile, id: stored.id }, matches, routeCoordinates: ownRoute?.coordinates ?? null });
  } catch (e) { next(e); }
});

// Shortest sensible pickup order for a driver starting at `from`: nearest neighbour
// then 2-opt. Tiny N, and it saves the driver from planning the route by hand.
function orderStops(stops, from) {
  if (!from || stops.length < 2) return stops;
  const remaining = [...stops];
  const ordered = [];
  let cur = from;
  while (remaining.length) {
    let best = 0;
    for (let i = 1; i < remaining.length; i++) {
      if (haversineKm(cur, remaining[i]) < haversineKm(cur, remaining[best])) best = i;
    }
    const next = remaining.splice(best, 1)[0];
    ordered.push(next); cur = next;
  }
  for (let pass = 0; pass < 10; pass++) {
    let improved = false;
    for (let i = 0; i < ordered.length - 1; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const prev = i === 0 ? from : ordered[i - 1];
        const after = j + 1 < ordered.length ? ordered[j + 1] : null;
        const before = haversineKm(prev, ordered[i]) + (after ? haversineKm(ordered[j], after) : 0);
        const swapped = haversineKm(prev, ordered[j]) + (after ? haversineKm(ordered[i], after) : 0);
        if (swapped < before - 1e-9) {
          ordered.splice(i, j - i + 1, ...ordered.slice(i, j + 1).reverse());
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return ordered;
}

// GET /api/giver/pickups?profileId=X&lat=..&lon=.. → taker pickup coords for the
// giver's live map, already in the best visiting order from the driver's position.
app.get('/api/giver/pickups', requireIdentity, async (req, res, next) => { try {
  const { profileId } = req.query;
  if (!(await requireProfileOwnership(req, res, profileId))) return;
  const takers = await db.getMatchedTakersForGiver(profileId);
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  const from = Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
  const stops = takers
    .filter(t => t.origin_lat != null)
    .map(t => ({
      lat: t.origin_lat,
      lon: t.origin_lon,
      label: t.taker_name ? t.taker_name.split(' ')[0] : 'Pickup',
    }));
  res.json({ ok: true, pickups: orderStops(stops, from) });
  } catch (e) { next(e); }
});

// POST { giverProfileId, takerProfileId } → one-tap boarding confirmation for colleague carpool.
// No PIN required — known colleagues in a trusted pool don't need to verify each other
// like strangers on Uber. If a PIN IS provided (future use / edge case), still validate it.
app.post('/api/confirm-pickup', requireIdentity, async (req, res, next) => { try {
  const { giverProfileId, takerProfileId, pin } = req.body;
  if (!takerProfileId) {
    return res.status(400).json({ ok: false, error: 'giverProfileId and takerProfileId are required' });
  }
  if (!(await requireProfileOwnership(req, res, giverProfileId))) return;
  const result = await db.confirmPickup(giverProfileId, takerProfileId, pin ?? null);
  res.json(result);
  } catch (e) { next(e); }
});

// Daily re-match trigger. On Vercel this is what vercel.json's cron config actually
// calls (Vercel Cron sends a GET request with `Authorization: Bearer <CRON_SECRET>`);
// POST + X-Admin-Token is kept for local manual testing. Fails CLOSED: if no secret is
// configured in the environment, the endpoint is disabled rather than open.
function adminAuthorized(req) {
  const provided = bearerToken(req) || req.get('x-admin-token') || '';
  if (!provided) return false;
  const secrets = [process.env.CRON_SECRET, process.env.ADMIN_TOKEN].filter(Boolean);
  return secrets.some(s => safeEqual(s, provided));
}

async function handleDailyMatchTrigger(req, res, next) { try {
  if (!adminAuthorized(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const result = await runDailyMatchJob();
  res.json({ ok: true, ...result });
  } catch (e) { next(e); }
}
app.get('/api/admin/run-daily-match', handleDailyMatchTrigger);
app.post('/api/admin/run-daily-match', handleDailyMatchTrigger);

// Flag the audit/test/demo identities and park their rides. Run once, then the
// matcher and the board only ever see real people.
app.post('/api/admin/flag-test-data', async (req, res, next) => { try {
  if (!adminAuthorized(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  res.json({ ok: true, ...(await db.flagTestIdentities()) });
  } catch (e) { next(e); } });

// Pre-departure check — Vercel Cron hits this every minute.
// Only does meaningful work for givers whose scheduled time is ~5 min away; all other
// calls are a cheap SELECT that returns immediately with no push sent.
async function handlePreDepartureCheck(req, res, next) { try {
  if (!adminAuthorized(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  await runPreDepartureCheck();
  res.json({ ok: true });
  } catch (e) { next(e); }
}
app.get('/api/admin/pre-departure-check', handlePreDepartureCheck);
app.post('/api/admin/pre-departure-check', handlePreDepartureCheck);

// POST { identityId, token } — store Expo push token for native mobile notifications.
app.post('/api/push/expo-token', requireIdentity, async (req, res, next) => { try {
  const { token } = req.body;
  if (!token) return res.status(400).json({ ok: false, error: 'token required' });
  await db.upsertExpoPushToken(req.identity.id, token);
  res.json({ ok: true });
} catch (e) { next(e); } });


// Express 4 does not catch rejected async handlers — one unhandled rejection kills the
// whole process (happened live: an IPv6 EHOSTUNREACH from Nominatim took the server down).
app.use((err, req, res, next) => {
  // Log details server-side; never echo internals (or upstream provider text) to clients.
  console.error('[handler error]', err);
  res.status(500).json({ ok: false, error: 'internal server error' });
});

process.on('unhandledRejection', err => console.error('[unhandled rejection]', err));

// Table creation is async now (libsql, not the old synchronous node:sqlite) — top-
// level await works here because this file is ESM ("type": "module" in package.json).
// CREATE TABLE IF NOT EXISTS is idempotent, so re-running this on every Vercel cold
// start is harmless, just a touch of redundant overhead.
await db.init();

if (!process.env.VERCEL) {
  const port = process.env.PORT || 4100;
  app.listen(port, () => console.log(`plains-carpool prototype on http://localhost:${port}`));
  startDailyMatchJob();
  startEtaWatcher();
  // Pre-departure check every minute (local dev; on Vercel this is driven by Vercel Cron)
  setInterval(() => runPreDepartureCheck().catch(e => console.error('[pre-departure]', e)), 60_000);
}

export default app;
