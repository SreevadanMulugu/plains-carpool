import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Separate port + DB from api.test.js so test files can run in parallel.
const PORT = 4298;
const base = `http://127.0.0.1:${PORT}`;
let child;
let dir;
let db;
let owner;          // { identity, token, profileId }
let stranger;       // identity with no profiles

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pc-endpoints-'));
  const dbPath = path.join(dir, 'test.db');
  child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: dbPath,
      VERCEL: '',
      CRON_SECRET: '',
      ADMIN_TOKEN: '',
      AI_PROVIDER: '',
      TURSO_DATABASE_URL: '',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`${base}/api/config`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  // The test process inspects the same DB (WAL allows concurrent readers/writers).
  process.env.DB_PATH = dbPath;
  delete process.env.TURSO_DATABASE_URL;
  db = await import('../lib/db.js');
  await db.init();

  const identity = await db.getOrCreateIdentity('7770001111', 'Owner');
  const token = await db.issueIdentitySecret(identity.id);
  const profile = await db.upsertProfile(identity.id, {
    role: 'giver', time: '09:00', origin: 'Gachibowli', destination: 'HITEC City',
  }, {
    originPoint: { lat: 17.44, lon: 78.34, displayName: 'Gachibowli' },
    destPoint: { lat: 17.45, lon: 78.38, displayName: 'HITEC City' },
  }, 'Hyderabad, Telangana, India');
  owner = { identity, token, profileId: profile.id };

  const strangerIdentity = await db.getOrCreateIdentity('7770002222', 'Stranger');
  const strangerToken = await db.issueIdentitySecret(strangerIdentity.id);
  stranger = { identity: strangerIdentity, token: strangerToken };
});

after(() => {
  child?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function headers(who, extra = {}) {
  return {
    ...extra,
    ...(who ? { Authorization: `Bearer ${who.token}`, 'X-Identity-Id': who.identity.id } : {}),
  };
}

async function req(method, url, { who = null, body, raw } = {}) {
  const r = await fetch(base + url, {
    method,
    headers: headers(who, body || raw ? { 'Content-Type': 'application/json' } : {}),
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

test('static app routes are served', async () => {
  for (const p of ['/', '/app', '/manifest.json', '/sw.js', '/app.js', '/download']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
  }
});

test('config exposes only public keys', async () => {
  const { status, json } = await req('GET', '/api/config');
  assert.equal(status, 200);
  assert.ok(!('vapidPrivateKey' in json));
});

test('session endpoint validation matrix', async () => {
  assert.equal((await req('POST', '/api/session', { body: {} })).status, 400);
  assert.equal((await req('POST', '/api/session', { body: { identityId: 'nope' } })).status, 404);
  const ok = await req('POST', '/api/session', { who: owner, body: { identityId: owner.identity.id } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  const bad = await req('POST', '/api/session', { body: { identityId: owner.identity.id } });
  assert.equal(bad.status, 401);
});

test('every identity endpoint rejects unauthenticated calls', async () => {
  const cases = [
    ['GET', '/api/inbox'],
    ['POST', '/api/inbox/ack', { ids: [] }],
    ['POST', '/api/push/subscribe', { subscription: { endpoint: 'x' } }],
    ['POST', '/api/push/expo-token', { token: 'x' }],
    ['POST', '/api/location/start', { profileId: owner.profileId }],
    ['POST', '/api/location/update', { profileId: owner.profileId, lat: 1, lon: 1 }],
    ['POST', '/api/location/stop', { profileId: owner.profileId }],
    ['GET', `/api/giver/pickups?profileId=${owner.profileId}`],
    ['GET', `/api/location/eta?profileId=${owner.profileId}`],
    ['POST', '/api/confirm-pickup', { giverProfileId: owner.profileId, takerProfileId: 'x' }],
    ['POST', '/api/match/taker-confirm', { takerProfileId: 'x', giverProfileId: 'y' }],
    ['POST', '/api/match/taker-skip', { takerProfileId: 'x', giverProfileId: 'y' }],
    ['POST', '/api/profile/time', { profileId: owner.profileId, time: '09:30' }],
    ['POST', '/api/match/block', { matchedProfileId: 'x' }],
  ];
  for (const [method, url, body] of cases) {
    const { status } = await req(method, url, { body });
    assert.equal(status, 401, `${method} ${url}`);
  }
});

test('foreign profiles are rejected with 403', async () => {
  const cases = [
    ['POST', '/api/location/start', { profileId: owner.profileId }],
    ['POST', '/api/location/update', { profileId: owner.profileId, lat: 1, lon: 1 }],
    ['POST', '/api/location/stop', { profileId: owner.profileId }],
    ['GET', `/api/giver/pickups?profileId=${owner.profileId}`],
    ['GET', `/api/location/eta?profileId=${owner.profileId}`],
    ['POST', '/api/confirm-pickup', { giverProfileId: owner.profileId, takerProfileId: 'x' }],
    ['POST', '/api/match/taker-confirm', { takerProfileId: owner.profileId, giverProfileId: 'y' }],
    ['POST', '/api/match/taker-skip', { takerProfileId: owner.profileId, giverProfileId: 'y' }],
    ['POST', '/api/profile/time', { profileId: owner.profileId, time: '09:30' }],
  ];
  for (const [method, url, body] of cases) {
    const { status } = await req(method, url, { who: stranger, body });
    assert.equal(status, 403, `${method} ${url}`);
  }
});

test('owner can drive the full journey lifecycle', async () => {
  const start = await req('POST', '/api/location/start', { who: owner, body: { profileId: owner.profileId, lat: 17.44, lon: 78.34 } });
  assert.equal(start.status, 200);

  assert.equal((await req('POST', '/api/location/update', { who: owner, body: { profileId: owner.profileId, lat: 17.441, lon: 78.341 } })).status, 200);

  const eta = await req('GET', `/api/location/eta?profileId=${owner.profileId}`, { who: owner });
  assert.equal(eta.status, 200);
  assert.equal(eta.json.ok, true);

  assert.equal((await req('GET', `/api/giver/pickups?profileId=${owner.profileId}`, { who: owner })).status, 200);
  assert.equal((await req('POST', '/api/location/stop', { who: owner, body: { profileId: owner.profileId } })).status, 200);
});

test('invalid coordinates and payloads are validation errors', async () => {
  assert.equal((await req('POST', '/api/location/update', { who: owner, body: { profileId: owner.profileId } })).status, 400);
  assert.equal((await req('POST', '/api/location/update', { who: owner, body: { profileId: owner.profileId, lat: 'x', lon: 1 } })).status, 400);
  assert.equal((await req('POST', '/api/location/update', { who: owner, body: { profileId: owner.profileId, lat: 999, lon: 1 } })).status, 400);
});

test('push registration and ack work for the owner', async () => {
  const sub = await req('POST', '/api/push/subscribe', {
    who: owner,
    body: { subscription: { endpoint: 'https://example.com/push/1', keys: { p256dh: 'k', auth: 'a' } } },
  });
  assert.equal(sub.status, 200);
  assert.equal((await req('POST', '/api/push/expo-token', { who: owner, body: { token: 'ExpoPushToken[test]' } })).status, 200);
  assert.equal((await req('POST', '/api/inbox/ack', { who: owner, body: { ids: [1] } })).status, 200);
  assert.equal((await req('POST', '/api/inbox/ack', { who: owner, body: { ids: 'nope' } })).status, 400);
});

test('inbox returns the owner identity', async () => {
  const { status, json } = await req('GET', '/api/inbox', { who: owner });
  assert.equal(status, 200);
  assert.equal(json.identityId, owner.identity.id);
  assert.ok(Array.isArray(json.notifications));
});

test('submit validates input and requires a session once claimed', async () => {
  assert.equal((await req('POST', '/api/submit', { body: {} })).status, 400);
  assert.equal((await req('POST', '/api/submit', { body: { text: 'x', role: 'nope', contact: { phone: '1' } } })).status, 400);
  assert.equal((await req('POST', '/api/submit', { body: { text: 'x', role: 'taker' } })).status, 400);
  const locked = await req('POST', '/api/submit', {
    body: { text: 'leaving now', role: 'taker', contact: { phone: owner.identity.phone } },
  });
  assert.equal(locked.status, 401);
});

test('parse validates input', async () => {
  assert.equal((await req('POST', '/api/parse', { body: {} })).status, 400);
  assert.equal((await req('POST', '/api/match', { body: { profiles: [] } })).status, 400);
});

test('admin endpoints stay closed', async () => {
  assert.equal((await req('GET', '/api/admin/run-daily-match')).status, 403);
  assert.equal((await req('POST', '/api/admin/run-daily-match', { body: {} })).status, 403);
  assert.equal((await req('GET', '/api/admin/pre-departure-check')).status, 403);
});

test('a bare phone number cannot rename someone else\'s identity', async () => {
  const before = await db.getIdentityById(owner.identity.id);
  const { status } = await req('POST', '/api/submit', {
    body: { text: 'leaving now', role: 'taker', contact: { phone: owner.identity.phone, name: 'Hijacked' } },
  });
  assert.equal(status, 401);
  const after = await db.getIdentityById(owner.identity.id);
  assert.equal(after.name, before.name);
});

test('your own two profiles never match each other', async () => {
  const taker = await db.upsertProfile(owner.identity.id, {
    role: 'taker', time: '09:00', origin: 'Gachibowli', destination: 'HITEC City',
  }, {
    originPoint: { lat: 17.44, lon: 78.34, displayName: 'Gachibowli' },
    destPoint: { lat: 17.45, lon: 78.38, displayName: 'HITEC City' },
  }, 'Hyderabad, Telangana, India');
  const { json } = await req('GET', '/api/inbox', { who: owner });
  const ownIds = new Set([owner.profileId, taker.id]);
  const selfMatches = (json.notifications ?? []).filter(n => ownIds.has(n.matched_profile_id));
  assert.deepEqual(selfMatches, []);
});

test('a skipped match stays gone', async () => {
  const giver = await db.upsertProfile(stranger.identity.id, {
    role: 'giver', time: '09:05', origin: 'Kondapur', destination: 'HITEC City',
  }, {
    originPoint: { lat: 17.46, lon: 78.35, displayName: 'Kondapur' },
    destPoint: { lat: 17.45, lon: 78.38, displayName: 'HITEC City' },
  }, 'Hyderabad, Telangana, India');
  const taker = await db.upsertProfile(owner.identity.id, {
    role: 'taker', time: '09:05', origin: 'Kondapur', destination: 'HITEC City',
  }, {
    originPoint: { lat: 17.46, lon: 78.35, displayName: 'Kondapur' },
    destPoint: { lat: 17.45, lon: 78.38, displayName: 'HITEC City' },
  }, 'Hyderabad, Telangana, India');

  await req('GET', '/api/inbox', { who: owner }); // scores the new taker profile
  const skipped = await req('POST', '/api/match/taker-skip', {
    who: owner, body: { takerProfileId: taker.id, giverProfileId: giver.id },
  });
  assert.equal(skipped.status, 200);
  const { json } = await req('GET', '/api/inbox', { who: owner });
  assert.equal((json.notifications ?? []).filter(n => n.matched_profile_id === giver.id).length, 0);
});

test('owner can correct the departure time on their profile', async () => {
  const { status, json } = await req('POST', '/api/profile/time', {
    who: owner, body: { profileId: owner.profileId, time: '09:45' },
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.profile.time, '09:45');
  assert.equal((await req('POST', '/api/profile/time', { who: owner, body: { profileId: owner.profileId } })).status, 400);
});

test('the board counts real people on your road, never test accounts', async () => {
  const me = await db.getOrCreateIdentity('7770006666', 'Board Owner');
  const who = { identity: me, token: await db.issueIdentitySecret(me.id) };
  const at = d => ({ originPoint: { lat: 17.45 + d, lon: 78.39 }, destPoint: { lat: 17.46 + d, lon: 78.36 } });
  const seed = async (phone, name, role, time, d = 0.001) => {
    const id = await db.getOrCreateIdentity(phone, name);
    await db.upsertProfile(id.id, { role, time, origin: 'Madhapur', destination: 'Kondapur' }, at(d), 'Hyderabad, Telangana, India');
    return id;
  };
  await db.upsertProfile(me.id, { role: 'giver', time: '14:00', origin: 'Madhapur', destination: 'Kondapur' },
    at(0), 'Hyderabad, Telangana, India');
  await seed('7770003333', 'Nearby Rider', 'giver', '14:10');
  await seed('7770004444', 'Late Rider', 'taker', '16:30');        // same road, wrong hour
  const fake = await seed('7770005555', 'Test Account', 'giver', '14:05'); // a test driver

  // the one-off flags the test identity and parks its ride
  const flagged = await db.flagTestIdentities();
  assert.ok(flagged.flagged >= 1);
  assert.equal((await db.getActiveProfilesForIdentity(fake.id)).length, 0);

  const r = await req('GET', '/api/board/mine', { who });
  assert.equal(r.status, 200);
  assert.equal(r.json.drivers, 1); // the nearby real driver - not the test one
  assert.equal(r.json.riders, 0);  // the rider two hours later is not on this hour
  assert.ok(String(r.json.corridor).includes('Madhapur'));
});

test('deleting an account erases it and everything on it', async () => {
  const id = await db.getOrCreateIdentity('7770007777', 'Leaver');
  const who = { identity: id, token: await db.issueIdentitySecret(id.id) };
  await db.upsertProfile(id.id, { role: 'taker', time: '09:00', origin: 'Madhapur', destination: 'Kondapur' },
    { originPoint: { lat: 17.45, lon: 78.39 }, destPoint: { lat: 17.46, lon: 78.36 } }, 'Hyderabad, Telangana, India');
  await db.saveSavedPlace(id.id, 'Home', 17.45, 78.39);

  const r = await req('DELETE', '/api/account', { who });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);

  assert.equal(await db.getIdentityById(id.id), null);
  assert.equal((await db.getActiveProfilesForIdentity(id.id)).length, 0);
  assert.deepEqual(await db.listSavedPlaces(id.id), []);
  // the session that deleted it no longer works
  const after = await req('GET', '/api/inbox', { who });
  assert.equal(after.status, 401);
});
