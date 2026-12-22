// Persistence layer — @libsql/client, pointed at either a local file (dev — same
// zero-setup experience as the earlier node:sqlite version) or a real hosted Turso
// database (production/Vercel — TURSO_DATABASE_URL + TURSO_AUTH_TOKEN set). One
// implementation for both, since Vercel serverless functions can't rely on a local
// file surviving between invocations, but the query API is identical either way.
import { createClient } from '@libsql/client';
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const url = process.env.TURSO_DATABASE_URL || `file:${process.env.DB_PATH || './data/carpool.db'}`;
if (url.startsWith('file:')) fs.mkdirSync(path.dirname(url.slice('file:'.length)), { recursive: true });

const client = createClient(process.env.TURSO_DATABASE_URL
  ? { url, authToken: process.env.TURSO_AUTH_TOKEN }
  : { url });

// Call once at boot and await it before accepting requests — table creation is now
// async (unlike node:sqlite's synchronous exec), so callers must not race it.
export async function init() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await client.execute('PRAGMA journal_mode = WAL').catch(() => {}); // no-op / unsupported on some remote Turso configs, harmless either way
      await runInit();
      return;
    } catch (err) {
      if (attempt === 2) {
        // Don't let a transient Turso blip at cold start crash the whole module load —
        // that would 500 every request hitting this container, not just DB-touching ones.
        // Each route's own try/catch already turns a real DB failure into a clean JSON
        // error; this just keeps static/config endpoints alive in the meantime.
        console.error('[db] init failed after retries, continuing without it', err);
        return;
      }
      await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
  }
}

async function runInit() {
  await client.batch([
    `CREATE TABLE IF NOT EXISTS identities (
      id TEXT PRIMARY KEY,
      phone TEXT NOT NULL UNIQUE,
      name TEXT,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL REFERENCES identities(id),
      role TEXT NOT NULL CHECK(role IN ('taker','giver')),
      origin TEXT, destination TEXT, time TEXT, date TEXT, days TEXT, via TEXT, vehicle TEXT, plate TEXT,
      origin_lat REAL, origin_lon REAL, origin_display TEXT,
      dest_lat REAL, dest_lon REAL, dest_display TEXT,
      via_lat REAL, via_lon REAL, via_display TEXT,
      region TEXT,
      route_fingerprint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
      posted_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_matched_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_profiles_active ON profiles(status, role)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_dedup
      ON profiles(identity_id, role, route_fingerprint) WHERE status = 'active'`,
    `CREATE TABLE IF NOT EXISTS saved_places (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_id TEXT NOT NULL REFERENCES identities(id),
      label TEXT NOT NULL,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(identity_id, label)
    )`,
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_id TEXT NOT NULL REFERENCES identities(id),
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_push_identity ON push_subscriptions(identity_id)`,
    `CREATE TABLE IF NOT EXISTS live_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL REFERENCES profiles(id) UNIQUE,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      eta_notified INTEGER NOT NULL DEFAULT 0,
      here_notified INTEGER NOT NULL DEFAULT 0,
      last_routes_lat REAL,
      last_routes_lon REAL
    )`,
    `CREATE TABLE IF NOT EXISTS match_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      matched_profile_id TEXT NOT NULL REFERENCES profiles(id),
      verdict TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      pickup_pin TEXT NOT NULL,
      pickup_eta_time TEXT,
      taker_confirmed INTEGER NOT NULL DEFAULT 0,
      confirmed_at INTEGER,
      first_notified_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      seen_by_user_at INTEGER,
      UNIQUE(profile_id, matched_profile_id)
    )`,
    `CREATE TABLE IF NOT EXISTS job_locks (
      name TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
  ], 'write');

  // Idempotent migrations for tables added after initial prod deploy:
  await client.execute('ALTER TABLE profiles ADD COLUMN last_matched_at INTEGER').catch(() => {});
  await client.execute('ALTER TABLE identities ADD COLUMN secret_hash TEXT').catch(() => {});
  await client.execute('ALTER TABLE profiles ADD COLUMN plate TEXT').catch(() => {});
  await client.execute('ALTER TABLE profiles ADD COLUMN last_pre_departure_notified_at INTEGER').catch(() => {});
  await client.execute('ALTER TABLE live_locations ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0').catch(() => {});
  await client.execute('ALTER TABLE live_locations ADD COLUMN here_notified INTEGER NOT NULL DEFAULT 0').catch(() => {});
  await client.execute('ALTER TABLE live_locations ADD COLUMN last_routes_lat REAL').catch(() => {});
  await client.execute('ALTER TABLE live_locations ADD COLUMN last_routes_lon REAL').catch(() => {});
  // Whether the car is actually rolling, from two consecutive fixes.
  await client.execute('ALTER TABLE live_locations ADD COLUMN motion TEXT').catch(() => {});
  await client.execute('ALTER TABLE match_notifications ADD COLUMN pickup_eta_time TEXT').catch(() => {});
  await client.execute('ALTER TABLE match_notifications ADD COLUMN taker_confirmed INTEGER NOT NULL DEFAULT 0').catch(() => {});
  // Test accounts must never be matched with real people or counted on the board.
  await client.execute('ALTER TABLE identities ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0').catch(() => {});
  await client.execute(`CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL REFERENCES identities(id),
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`).catch(() => {});
  await client.execute(`CREATE INDEX IF NOT EXISTS idx_push_identity ON push_subscriptions(identity_id)`).catch(() => {});
  await client.execute(`CREATE TABLE IF NOT EXISTS live_locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL REFERENCES profiles(id) UNIQUE,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    eta_notified INTEGER NOT NULL DEFAULT 0
  )`).catch(() => {});
  await client.execute(`CREATE TABLE IF NOT EXISTS expo_push_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL REFERENCES identities(id),
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  )`).catch(() => {});
  await client.execute(`CREATE INDEX IF NOT EXISTS idx_expo_push_identity ON expo_push_tokens(identity_id)`).catch(() => {});
  // Skips were previously not persisted, so the skipped match was recreated on the
  // next matching run. A tombstone per (profile, matched) pair makes a skip stick.
  await client.execute(`CREATE TABLE IF NOT EXISTS match_skips (
    profile_id TEXT NOT NULL REFERENCES profiles(id),
    matched_profile_id TEXT NOT NULL REFERENCES profiles(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, matched_profile_id)
  )`).catch(() => {});
  // Email sign-in: an identity can now be reached by a verified email, with the
  // phone kept as contact info. Codes live in their own short-lived table so a
  // pending code never touches the identity row.
  await client.execute('ALTER TABLE identities ADD COLUMN email TEXT').catch(() => {});
  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_identities_email ON identities(email) WHERE email IS NOT NULL').catch(() => {});
  await client.execute(`CREATE TABLE IF NOT EXISTS email_codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`).catch(() => {});
  // Drivers can receive their share over UPI directly from riders - no gateway,
  // no money flowing through the app. Shown only to matched riders.
  await client.execute('ALTER TABLE identities ADD COLUMN upi_id TEXT').catch(() => {});
  // A block is mutual by nature: once A reports B, neither may be matched with the
  // other again. Stored per identity so every profile of both people is covered.
  await client.execute(`CREATE TABLE IF NOT EXISTS blocks (
    identity_id TEXT NOT NULL REFERENCES identities(id),
    blocked_identity_id TEXT NOT NULL REFERENCES identities(id),
    reason TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (identity_id, blocked_identity_id)
  )`).catch(() => {});
  // Messages between the two people on a ride, relayed by the server so neither
  // side ever sees the other's phone number.
  await client.execute(`CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    other_profile_id TEXT NOT NULL,
    from_profile_id TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  )`).catch(() => {});
  await client.execute(`CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(profile_id, other_profile_id, created_at)`).catch(() => {});
  // Money: one Razorpay order per ride payment. The driver's share settles
  // 24 hours after the rider pays - never instantly.
  await client.execute(`CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE,
    payment_id TEXT,
    profile_id TEXT NOT NULL,
    other_profile_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'created',
    created_at INTEGER NOT NULL,
    paid_at INTEGER,
    settles_at INTEGER
  )`).catch(() => {});

  // profiles already existed in production before last_matched_at was added —
  // CREATE TABLE IF NOT EXISTS won't retroactively add a column to an existing table,
  // so this runs as its own idempotent migration (harmlessly fails with "duplicate
  // column" on every run after the first, including on a fresh DB where the column
  // above already exists).
}

async function get(sql, args = []) {
  const r = await client.execute({ sql, args });
  return r.rows[0] ?? null;
}
async function all(sql, args = []) {
  const r = await client.execute({ sql, args });
  return r.rows;
}
async function run(sql, args = []) {
  await client.execute({ sql, args });
}

// ---------- Identity ----------

function normalizePhone(phone) {
  return (phone || '').replace(/\D/g, '');
}

// Session secrets: the identity id alone is no longer enough to act as a user.
// The secret is stored only as a SHA-256 hash server-side; the plaintext token is
// handed to the client once and kept in its local storage.
function hashSecret(secret) {
  return createHash('sha256').update(String(secret)).digest('hex');
}

export async function getIdentityById(id) {
  return get('SELECT * FROM identities WHERE id = ?', [id]);
}

// Returns a fresh token if this identity has not claimed one yet, otherwise null.
export async function issueIdentitySecret(identityId) {
  const identity = await getIdentityById(identityId);
  if (!identity || identity.secret_hash) return null;
  const token = randomBytes(24).toString('base64url');
  await run('UPDATE identities SET secret_hash = ? WHERE id = ? AND secret_hash IS NULL', [hashSecret(token), identityId]);
  const updated = await getIdentityById(identityId);
  return updated?.secret_hash === hashSecret(token) ? token : null;
}

export function verifyIdentitySecret(identity, token) {
  if (!identity?.secret_hash || !token) return false;
  const expected = Buffer.from(identity.secret_hash, 'hex');
  const actual = Buffer.from(hashSecret(token), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function profileBelongsToIdentity(profileId, identityId) {
  const row = await get('SELECT identity_id FROM profiles WHERE id = ?', [profileId]);
  return row?.identity_id === identityId;
}

// Read-only lookup: callers must verify the caller owns the identity before
// touching it, so a bare phone number can never mutate somebody else's row.
export async function findIdentityByPhone(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  return get('SELECT * FROM identities WHERE phone = ?', [normalized]);
}

// Post-auth touch: only call once the caller has proven ownership.
export async function touchIdentity(id, name) {
  await run('UPDATE identities SET last_seen_at = ?, name = COALESCE(?, name) WHERE id = ?', [Date.now(), name || null, id]);
}

// ---------- Email sign-in ----------

export async function getIdentityByEmail(email) {
  return get('SELECT * FROM identities WHERE email = ?', [email]);
}

// Creates the identity for a verified email. phone stays NOT NULL in the schema,
// so email identities get a synthetic, non-dialable value there; the email column
// is what identifies them.
export async function getOrCreateIdentityByEmail(email, name) {
  const existing = await getIdentityByEmail(email);
  if (existing) {
    await run('UPDATE identities SET last_seen_at = ?, name = COALESCE(name, ?) WHERE id = ?', [Date.now(), name || null, existing.id]);
    return { ...existing, name: existing.name || name || null };
  }
  const id = randomUUID();
  const now = Date.now();
  // Same race as getOrCreateIdentity: losing an insert must fall back to the winner's row.
  await run('INSERT INTO identities (id, phone, name, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, `email:${email}`, name || null, email, now, now]).catch(() => {});
  return getIdentityByEmail(email);
}

// Attach (or correct) the contact phone on an identity - only after the email has
// been verified, so an unverified caller can never claim someone's number.
export async function setIdentityPhone(identityId, phone) {
  const normalized = normalizePhone(phone);
  if (!normalized || normalized.length < 7 || normalized.length > 15) return false;
  const taken = await get('SELECT id FROM identities WHERE phone = ? AND id != ?', [normalized, identityId]);
  if (taken) return false;
  await run('UPDATE identities SET phone = ? WHERE id = ?', [normalized, identityId]);
  return true;
}

// Email possession is the recovery factor, so verifying it rotates the device
// secret: any old device's token stops working and the new one gets the fresh token.
export async function rotateIdentitySecret(identityId) {
  const token = randomBytes(24).toString('base64url');
  await run('UPDATE identities SET secret_hash = ? WHERE id = ?', [hashSecret(token), identityId]);
  return token;
}

export async function upsertEmailCode(email, codeHash, expiresAt) {
  await run(`INSERT INTO email_codes (email, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)
             ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = excluded.created_at`,
            [email, codeHash, expiresAt, Date.now()]);
}

export async function getEmailCode(email) {
  return get('SELECT * FROM email_codes WHERE email = ?', [email]);
}

export async function bumpEmailCodeAttempts(email) {
  await run('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ?', [email]);
}

export async function deleteEmailCode(email) {
  await run('DELETE FROM email_codes WHERE email = ?', [email]);
}

export async function getOrCreateIdentity(phone, name) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  const now = Date.now();

  let existing = await get('SELECT * FROM identities WHERE phone = ?', [normalized]);
  if (!existing) {
    const id = randomUUID();
    // Race-safe: two first requests for the same number both saw "no row" and the
    // loser used to 500 on the UNIQUE constraint. The insert may lose; re-read wins.
    await run('INSERT INTO identities (id, phone, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)', [id, normalized, name || null, now, now]).catch(() => {});
    existing = await get('SELECT * FROM identities WHERE phone = ?', [normalized]);
  }
  if (!existing) return null;
  await run('UPDATE identities SET last_seen_at = ?, name = COALESCE(?, name) WHERE id = ?', [now, name || null, existing.id]);
  return { ...existing, name: name || existing.name };
}

// ---------- Profiles ----------

// Rounded resolved coordinates, not raw text — so a paraphrased resubmission of the
// SAME real commute collapses onto the same fingerprint even though the wording
// differs. This is what fixes the confirmed real bug (3 duplicate near-identical
// match cards from repeated test submissions of the same commute).
export function routeFingerprint(role, originPoint, destPoint, time, date, days) {
  const r = n => (n == null ? 'null' : Math.round(n * 1000) / 1000);
  return [role, r(originPoint?.lat), r(originPoint?.lon), r(destPoint?.lat), r(destPoint?.lon), time, date, days].join('|');
}

// Insert-or-update-if-active: a real dedup mechanism, not just a unique-index
// backstop. NOTE: unlike the earlier node:sqlite version, this find-then-write is no
// longer race-free by construction (libsql calls are async, over the network for
// Turso) — acceptable at pilot scale (one person doesn't submit the same commute
// twice in the same instant), the partial unique index remains the real backstop if
// it ever did race.
export async function upsertProfile(identityId, parsed, points, region) {
  const fingerprint = routeFingerprint(parsed.role, points.originPoint, points.destPoint, parsed.time, parsed.date, parsed.days);
  const now = Date.now();

  const existing = await get(
    `SELECT * FROM profiles WHERE identity_id = ? AND role = ? AND route_fingerprint = ? AND status = 'active'`,
    [identityId, parsed.role, fingerprint]
  );

  if (existing) {
    // Same route, but the user may have corrected details that aren't part of the
    // fingerprint (vehicle, plate, via, wording, time/date). Apply them instead of
    // silently discarding the correction.
    await run(`UPDATE profiles SET
        origin = ?, destination = ?, time = ?, date = ?, days = ?, via = ?, vehicle = ?, plate = ?,
        origin_lat = ?, origin_lon = ?, origin_display = ?,
        dest_lat = ?, dest_lon = ?, dest_display = ?,
        via_lat = ?, via_lon = ?, via_display = ?, region = ?, posted_at = ?, updated_at = ?
      WHERE id = ?`, [
      parsed.origin ?? existing.origin, parsed.destination ?? existing.destination,
      parsed.time ?? existing.time, parsed.date ?? existing.date, parsed.days ?? existing.days,
      parsed.via ?? existing.via, parsed.vehicle ?? existing.vehicle, parsed.plate ?? existing.plate,
      points.originPoint?.lat ?? existing.origin_lat, points.originPoint?.lon ?? existing.origin_lon,
      points.originPoint?.displayName ?? existing.origin_display,
      points.destPoint?.lat ?? existing.dest_lat, points.destPoint?.lon ?? existing.dest_lon,
      points.destPoint?.displayName ?? existing.dest_display,
      points.viaPoint?.lat ?? existing.via_lat, points.viaPoint?.lon ?? existing.via_lon,
      points.viaPoint?.displayName ?? existing.via_display,
      region ?? existing.region, now, now, existing.id,
    ]);
    return rowToProfile(await get('SELECT * FROM profiles WHERE id = ?', [existing.id]));
  }

  const id = randomUUID();
  await run(`
    INSERT INTO profiles (
      id, identity_id, role, origin, destination, time, date, days, via, vehicle, plate,
      origin_lat, origin_lon, origin_display, dest_lat, dest_lon, dest_display,
      via_lat, via_lon, via_display, region, route_fingerprint, status, posted_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `, [
    id, identityId, parsed.role, parsed.origin ?? null, parsed.destination ?? null, parsed.time ?? null,
    parsed.date ?? null, parsed.days ?? null, parsed.via ?? null, parsed.vehicle ?? null, parsed.plate ?? null,
    points.originPoint?.lat ?? null, points.originPoint?.lon ?? null, points.originPoint?.displayName ?? null,
    points.destPoint?.lat ?? null, points.destPoint?.lon ?? null, points.destPoint?.displayName ?? null,
    points.viaPoint?.lat ?? null, points.viaPoint?.lon ?? null, points.viaPoint?.displayName ?? null,
    region ?? null, fingerprint, now, now,
  ]);
  return rowToProfile(await get('SELECT * FROM profiles WHERE id = ?', [id]));
}

function rowToProfile(row) {
  if (!row) return null;
  return {
    ...row,
    identityIsTest: row.identity_is_test === 1 || row.identity_is_test === 1n,
    originPoint: row.origin_lat != null ? { lat: row.origin_lat, lon: row.origin_lon, displayName: row.origin_display } : null,
    destPoint: row.dest_lat != null ? { lat: row.dest_lat, lon: row.dest_lon, displayName: row.dest_display } : null,
    viaPoint: row.via_lat != null ? { lat: row.via_lat, lon: row.via_lon, displayName: row.via_display } : null,
  };
}

export async function getActiveProfiles(role) {
  const rows = await all(`SELECT profiles.*, identities.is_test AS identity_is_test
    FROM profiles JOIN identities ON identities.id = profiles.identity_id
    WHERE profiles.role = ? AND profiles.status = 'active'`, [role]);
  return rows.map(rowToProfile);
}

export async function getActiveProfilesForIdentity(identityId) {
  const rows = await all(`SELECT * FROM profiles WHERE identity_id = ? AND status = 'active'`, [identityId]);
  return rows.map(rowToProfile);
}

// Everyone else on the same road at the same hour, counted honestly: active
// profiles whose origin and destination are both within `km` of mine, whose
// time is within `windowMin`, from identities that are not test accounts.
export async function corridorCounts(mine, { km = 2, windowMin = 30 } = {}) {
  const rows = await all(`SELECT profiles.role, profiles.origin_lat, profiles.origin_lon,
      profiles.dest_lat, profiles.dest_lon, profiles.time
    FROM profiles JOIN identities ON identities.id = profiles.identity_id
    WHERE profiles.status = 'active' AND identities.is_test = 0 AND profiles.identity_id != ?`,
    [mine.identity_id]);
  const toMin = t => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t ?? '')); return m ? +m[1] * 60 + +m[2] : null; };
  const myTime = toMin(mine.time);
  const near = (aLat, aLon, bLat, bLon) => {
    if (aLat == null || bLat == null) return false;
    const k = Math.cos(aLat * Math.PI / 180);
    return Math.hypot((bLon - aLon) * k, bLat - aLat) * 111.32 <= km;
  };
  let drivers = 0, riders = 0;
  for (const r of rows) {
    if (!near(mine.origin_lat, mine.origin_lon, r.origin_lat, r.origin_lon)) continue;
    if (!near(mine.dest_lat, mine.dest_lon, r.dest_lat, r.dest_lon)) continue;
    const t = toMin(r.time);
    if (myTime != null && t != null) {
      const gap = Math.min(Math.abs(t - myTime), 1440 - Math.abs(t - myTime));
      if (gap > windowMin) continue;
    }
    if (r.role === 'giver') drivers++; else riders++;
  }
  const hhmm = mm => `${String(Math.floor((mm % 1440) / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`;
  return {
    drivers, riders,
    corridor: mine.origin && mine.destination ? `${mine.origin} → ${mine.destination}` : null,
    window: myTime != null ? `${hhmm(myTime - windowMin)}-${hhmm(myTime + windowMin)}` : null,
  };
}

// The one-off the growth doc asks for: flag the audit/test/demo identities and
// park their active rides, so the matcher and the board only see real people.
export async function flagTestIdentities() {
  const ids = (await all(`SELECT id FROM identities WHERE is_test = 0 AND (
      lower(coalesce(name, '')) LIKE '%test%' OR lower(coalesce(name, '')) LIKE '%audit%'
      OR lower(coalesce(name, '')) LIKE '%demo%')`)).map(r => r.id);
  for (const id of ids) {
    await run('UPDATE identities SET is_test = 1 WHERE id = ?', [id]);
    await run(`UPDATE profiles SET status = 'archived', updated_at = ? WHERE identity_id = ? AND status = 'active'`,
      [Date.now(), id]);
  }
  return { flagged: ids.length };
}

export async function isTestIdentity(identityId) {
  const r = await get('SELECT is_test FROM identities WHERE id = ?', [identityId]);
  return r?.is_test === 1 || r?.is_test === 1n;
}

// Erase an account and everything that hangs off it. Ordered by dependency:
// per-profile rows first, then the profiles, then the identity's own rows.
// This is what the app's "Delete account" calls - no email or phone call needed.
export async function deleteIdentity(identityId) {
  const profileIds = (await all('SELECT id FROM profiles WHERE identity_id = ?', [identityId])).map(r => r.id);
  for (const id of profileIds) {
    await run('DELETE FROM match_notifications WHERE profile_id = ? OR matched_profile_id = ?', [id, id]);
    await run('DELETE FROM match_skips WHERE profile_id = ? OR matched_profile_id = ?', [id, id]);
    await run('DELETE FROM live_locations WHERE profile_id = ?', [id]);
    await run('DELETE FROM messages WHERE profile_id = ? OR other_profile_id = ? OR from_profile_id = ?', [id, id, id]);
    await run('DELETE FROM payments WHERE profile_id = ? OR other_profile_id = ?', [id, id]);
  }
  await run('DELETE FROM profiles WHERE identity_id = ?', [identityId]);
  await run('DELETE FROM saved_places WHERE identity_id = ?', [identityId]);
  await run('DELETE FROM push_subscriptions WHERE identity_id = ?', [identityId]);
  await run('DELETE FROM expo_push_tokens WHERE identity_id = ?', [identityId]);
  await run('DELETE FROM blocks WHERE identity_id = ? OR blocked_identity_id = ?', [identityId, identityId]);
  await run('DELETE FROM identities WHERE id = ?', [identityId]);
  return { profiles: profileIds.length };
}

export async function touchLastMatched(profileId) {
  await run('UPDATE profiles SET last_matched_at = ? WHERE id = ?', [Date.now(), profileId]);
}

export async function getProfile(id) {
  return rowToProfile(await get('SELECT * FROM profiles WHERE id = ?', [id]));
}

export async function setProfileTime(id, time) {
  await run('UPDATE profiles SET time = ?, updated_at = ? WHERE id = ?', [time, Date.now(), id]);
  return getProfile(id);
}

export async function getIdentityForProfile(profileId) {
  return get(`
    SELECT identities.* FROM identities JOIN profiles ON profiles.identity_id = identities.id
    WHERE profiles.id = ?
  `, [profileId]);
}

export async function archiveExpiredProfiles(todayStr) {
  const now = Date.now();
  // Explicit date: archive once the date has passed. (The old single query compared
  // NULL date, which is never true, so date-less posts stayed active forever.)
  await run(`UPDATE profiles SET status = 'archived' WHERE status = 'active' AND date IS NOT NULL AND days IS NULL AND date < ?`, [todayStr]);
  // No date and no recurrence: a one-off post is stale after a day.
  await run(`UPDATE profiles SET status = 'archived' WHERE status = 'active' AND date IS NULL AND days IS NULL AND posted_at < ?`, [now - 24 * 60 * 60 * 1000]);
  // Recurring posts are meant to keep working every day, so give them a long leash
  // (a quarter) before requiring a repost - not forever, or a stopped commute
  // would keep matching indefinitely.
  await run(`UPDATE profiles SET status = 'archived' WHERE status = 'active' AND days IS NOT NULL AND posted_at < ?`, [now - 30 * 24 * 60 * 60 * 1000]);
}

// ---------- Match notifications (pickup PIN lives here — generated once, stable) ----------

function generatePin() {
  return String(randomInt(1000, 10000)); // 4-digit, Uber-style, cryptographically random
}

// "Only notify on change" — look up the existing row for this pair; if none exists,
// insert (this is a genuinely new match); if the fingerprint differs, update (verdict
// or ETA materially changed); if it's identical, just bump last_seen_at with no
// re-notification. Returns the row plus whether this call is what made it new/changed.
export async function upsertNotificationIfChanged(profileId, matchedProfileId, verdict, fingerprint, pickupEtaTime) {
  const now = Date.now();
  const existing = await get(
    'SELECT * FROM match_notifications WHERE profile_id = ? AND matched_profile_id = ?',
    [profileId, matchedProfileId]
  );

  if (!existing) {
    const pin = generatePin();
    // ON CONFLICT: two concurrent callers for the same pair used to both pass the
    // find-then-insert check and one INSERT hit the UNIQUE constraint (500).
    await run(`
      INSERT INTO match_notifications (profile_id, matched_profile_id, verdict, fingerprint, pickup_pin, pickup_eta_time, first_notified_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, matched_profile_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `, [profileId, matchedProfileId, verdict, fingerprint, pin, pickupEtaTime ?? null, now, now]);
    const row = await get(
      'SELECT pickup_pin, pickup_eta_time FROM match_notifications WHERE profile_id = ? AND matched_profile_id = ?',
      [profileId, matchedProfileId]
    );
    return { changed: true, pickupPin: row?.pickup_pin ?? pin, pickupEtaTime: row?.pickup_eta_time ?? pickupEtaTime };
  }

  if (existing.fingerprint !== fingerprint) {
    await run('UPDATE match_notifications SET verdict = ?, fingerprint = ?, pickup_eta_time = ?, last_seen_at = ?, seen_by_user_at = NULL WHERE id = ?',
      [verdict, fingerprint, pickupEtaTime ?? existing.pickup_eta_time, now, existing.id]);
    return { changed: true, pickupPin: existing.pickup_pin, pickupEtaTime: pickupEtaTime ?? existing.pickup_eta_time };
  }

  await run('UPDATE match_notifications SET last_seen_at = ? WHERE id = ?', [now, existing.id]);
  return { changed: false, pickupPin: existing.pickup_pin, pickupEtaTime: existing.pickup_eta_time };
}

export async function expireNotificationIfExists(profileId, matchedProfileId) {
  await run('DELETE FROM match_notifications WHERE profile_id = ? AND matched_profile_id = ?', [profileId, matchedProfileId]);
}

export async function confirmPickup(giverProfileId, takerProfileId, pin) {
  const row = await get(
    'SELECT * FROM match_notifications WHERE profile_id = ? AND matched_profile_id = ?',
    [takerProfileId, giverProfileId]
  );
  if (!row) return { ok: false, error: 'no match found' };
  // The code is required: the rider reads it aloud, the driver types it, so the
  // driver can only board the person they were matched with. A bare tap confirms
  // nothing and was the weakest link in the safety story.
  if (!pin) return { ok: false, error: 'pickup code required' };
  if (String(pin) !== String(row.pickup_pin)) return { ok: false, error: 'wrong code' };
  const now = Date.now();
  await run('UPDATE match_notifications SET confirmed_at = ? WHERE id = ?', [now, row.id]);
  return { ok: true };
}

// Same privacy rule as the real-time /api/submit response: never phone/name, and
// vehicle+PIN only surface to the taker side of a pairing (the giver has nothing of
// that shape to show — they're the one entering a code, not reading one).
// Returns ALL active match notifications for this identity — seen or unseen.
// Taker needs to see all their options to pick or skip; giver needs to see
// who's confirmed. Caller decides what to highlight (unseen vs confirmed etc.).
export async function getActiveNotifications(identityId) {
  const rows = await all(`
    SELECT
      match_notifications.id, match_notifications.verdict, match_notifications.pickup_pin,
      match_notifications.pickup_eta_time, match_notifications.first_notified_at,
      match_notifications.taker_confirmed, match_notifications.seen_by_user_at,
      match_notifications.matched_profile_id,
      profiles.id AS profile_id, profiles.role AS profile_role,
      matched.id AS matched_id, matched.origin AS matched_origin,
      matched.destination AS matched_destination, matched.vehicle AS matched_vehicle, matched.plate AS matched_plate,
      matched.origin_lat AS matched_origin_lat, matched.origin_lon AS matched_origin_lon,
      matched.dest_lat AS matched_dest_lat, matched.dest_lon AS matched_dest_lon,
      matched.time AS matched_time, matched.days AS matched_days, matched.date AS matched_date,
      mi.name AS matched_name, mi.upi_id AS matched_upi
    FROM match_notifications
    JOIN profiles ON profiles.id = match_notifications.profile_id
    JOIN profiles AS matched ON matched.id = match_notifications.matched_profile_id
    JOIN identities mi ON mi.id = matched.identity_id
    WHERE profiles.identity_id = ? AND matched.status = 'active'
    ORDER BY match_notifications.taker_confirmed DESC,
             CASE match_notifications.verdict WHEN 'strong match' THEN 0 ELSE 1 END
  `, [identityId]);

  return rows.map(r => {
    const firstName = r.matched_name ? r.matched_name.split(' ')[0] : null;
    return {
      id: r.id,
      verdict: r.verdict,
      takerConfirmed: r.taker_confirmed === 1 || r.taker_confirmed === 1n,
      isNew: !r.seen_by_user_at,
      firstNotifiedAt: r.first_notified_at,
      profileId: r.profile_id,
      profileRole: r.profile_role, // client needs it: Confirm/Skip are taker-only actions
      matchedProfileId: r.matched_profile_id,
      candidate: {
        id: r.matched_id, origin: r.matched_origin, destination: r.matched_destination, firstName,
        // the real points, so a confirmed ride can show where the pickup is
        originPoint: r.matched_origin_lat != null ? { lat: r.matched_origin_lat, lon: r.matched_origin_lon } : null,
        destPoint: r.matched_dest_lat != null ? { lat: r.matched_dest_lat, lon: r.matched_dest_lon } : null,
        time: r.matched_time ?? null, days: r.matched_days ?? null, date: r.matched_date ?? null,
      },
      // The pickup code belongs to the rider only - it is what they read aloud at
      // pickup, so the driver must never receive it from the API.
      ...(r.profile_role === 'taker'
        ? { vehicle: r.matched_vehicle, plate: r.matched_plate, pickupEtaTime: r.pickup_eta_time, pickupPin: r.pickup_pin, driverUpi: r.matched_upi ?? null }
        : {}),
    };
  });
}

export async function takerConfirmMatch(takerProfileId, giverProfileId) {
  await run(
    'UPDATE match_notifications SET taker_confirmed = 1, seen_by_user_at = ? WHERE profile_id = ? AND matched_profile_id = ?',
    [Date.now(), takerProfileId, giverProfileId]
  );
}

export async function takerCancelMatch(takerProfileId, giverProfileId) {
  // A cancel is an un-confirm plus a skip: without the tombstone the next matching
  // run would pair the rider with the same driver again.
  await run('UPDATE match_notifications SET taker_confirmed = 0 WHERE profile_id = ? AND matched_profile_id = ?',
            [takerProfileId, giverProfileId]);
  await takerSkipMatch(takerProfileId, giverProfileId);
}

export async function takerSkipMatch(takerProfileId, giverProfileId) {
  // Persist the skip as a tombstone, otherwise the very next matching run recreates
  // the same pair. Expire both directions (the taker's card and the giver's mirror).
  await run(`INSERT INTO match_skips (profile_id, matched_profile_id, created_at) VALUES (?, ?, ?)
             ON CONFLICT(profile_id, matched_profile_id) DO UPDATE SET created_at = excluded.created_at`,
            [takerProfileId, giverProfileId, Date.now()]);
  await expireNotificationIfExists(takerProfileId, giverProfileId);
  await expireNotificationIfExists(giverProfileId, takerProfileId);
}

// ---------- Saved places ----------

export async function listSavedPlaces(identityId) {
  return all('SELECT id, label, lat, lon FROM saved_places WHERE identity_id = ? ORDER BY created_at DESC', [identityId]);
}

export async function saveSavedPlace(identityId, label, lat, lon) {
  await run(`INSERT INTO saved_places (identity_id, label, lat, lon, created_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(identity_id, label) DO UPDATE SET lat = excluded.lat, lon = excluded.lon`,
            [identityId, label, lat, lon, Date.now()]);
}

export async function deleteSavedPlace(identityId, id) {
  await run('DELETE FROM saved_places WHERE identity_id = ? AND id = ?', [identityId, id]);
}

// ---------- UPI ----------

// Basic VPA shape (name@bank). Deliberately loose: PSP handles vary, but this
// rejects free text so a rider is never shown something unpayable.
export function isValidUpi(value) {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(String(value || '').trim());
}

export async function setIdentityUpi(identityId, upiId) {
  if (!isValidUpi(upiId)) return false;
  await run('UPDATE identities SET upi_id = ? WHERE id = ?', [String(upiId).trim(), identityId]);
  return true;
}

// ---------- Blocks / reports ----------

export async function blockProfileIdentity(identityId, matchedProfileId, reason) {
  const row = await get('SELECT identity_id FROM profiles WHERE id = ?', [matchedProfileId]);
  if (!row?.identity_id || row.identity_id === identityId) return false;
  await run(`INSERT INTO blocks (identity_id, blocked_identity_id, reason, created_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(identity_id, blocked_identity_id) DO UPDATE SET reason = excluded.reason`,
            [identityId, row.identity_id, reason || null, Date.now()]);
  // Drop every notification between the two people's profiles, both directions.
  await run(`DELETE FROM match_notifications
             WHERE profile_id IN (SELECT id FROM profiles WHERE identity_id IN (?, ?))
               AND matched_profile_id IN (SELECT id FROM profiles WHERE identity_id IN (?, ?))`,
            [identityId, row.identity_id, identityId, row.identity_id]);
  return true;
}

// Blocks are mutual: returns identities this person blocked AND those who blocked them.
export async function getBlockedIdentityIds(identityId) {
  const rows = await all(`SELECT blocked_identity_id AS id FROM blocks WHERE identity_id = ?
                          UNION
                          SELECT identity_id AS id FROM blocks WHERE blocked_identity_id = ?`,
                         [identityId, identityId]);
  return new Set(rows.map(r => String(r.id)));
}

// For the nightly sweep, which pairs everyone against everyone.
export async function getAllBlockedPairs() {
  const rows = await all('SELECT identity_id, blocked_identity_id FROM blocks');
  const pairs = new Set();
  for (const r of rows) {
    pairs.add(`${r.identity_id}|${r.blocked_identity_id}`);
    pairs.add(`${r.blocked_identity_id}|${r.identity_id}`);
  }
  return pairs;
}

export async function getSkippedProfileIds(profileId) {
  const rows = await all('SELECT matched_profile_id FROM match_skips WHERE profile_id = ?', [profileId]);
  return new Set(rows.map(r => r.matched_profile_id));
}

export async function getNotificationPartners(profileId) {
  const rows = await all('SELECT matched_profile_id FROM match_notifications WHERE profile_id = ?', [profileId]);
  return rows.map(r => r.matched_profile_id);
}

// Returns takers for this giver: confirmed ones first, then all if no one confirmed yet.
// "Confirmed" means the taker explicitly tapped "Confirm" — they're definitely boarding.
// If nobody confirmed, we notify all matched takers (don't block the giver's journey).
export async function getMatchedTakersForGiver(giverProfileId) {
  const rows = await all(`
    SELECT
      mn.pickup_pin, mn.pickup_eta_time, mn.taker_confirmed,
      p_taker.id AS taker_profile_id,
      p_taker.identity_id AS taker_identity_id,
      p_taker.origin, p_taker.destination,
      p_taker.origin_lat, p_taker.origin_lon,
      i.name AS taker_name
    FROM match_notifications mn
    JOIN profiles p_taker ON p_taker.id = mn.profile_id
    JOIN identities i ON i.id = p_taker.identity_id
    WHERE mn.matched_profile_id = ? AND mn.verdict IN ('strong match','possible match') AND p_taker.status = 'active'
    ORDER BY mn.taker_confirmed DESC, CASE mn.verdict WHEN 'strong match' THEN 0 ELSE 1 END
  `, [giverProfileId]);

  const confirmed = rows.filter(r => r.taker_confirmed === 1 || r.taker_confirmed === 1n);
  return confirmed.length > 0 ? confirmed : rows; // fall back to all if none confirmed
}

export async function markPreDepartureNotified(profileId) {
  await run('UPDATE profiles SET last_pre_departure_notified_at = ? WHERE id = ?', [Date.now(), profileId]);
}

// Atomic once-per-day claim: true only for the caller that wins the update.
export async function tryMarkPreDepartureNotified(profileId, sinceTs) {
  const r = await client.execute({
    sql: `UPDATE profiles SET last_pre_departure_notified_at = ?
          WHERE id = ? AND (last_pre_departure_notified_at IS NULL OR last_pre_departure_notified_at < ?)`,
    args: [Date.now(), profileId, sinceTs],
  });
  return r.rowsAffected > 0;
}

export async function ackNotifications(ids, identityId) {
  const now = Date.now();
  for (const id of ids) {
    // Only the owner of the profile the notification belongs to may mark it seen.
    await run(
      `UPDATE match_notifications SET seen_by_user_at = ?
       WHERE id = ? AND profile_id IN (SELECT id FROM profiles WHERE identity_id = ?)`,
      [now, id, identityId]
    );
  }
}

// ---------- Push subscriptions ----------

export async function upsertPushSubscription(identityId, endpoint, p256dh, auth) {
  const now = Date.now();
  // Rebind on conflict: a device that switches users must receive push for the
  // current identity, not the previous one.
  await run(
    `INSERT INTO push_subscriptions (identity_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET identity_id = excluded.identity_id,
       p256dh = excluded.p256dh, auth = excluded.auth`,
    [identityId, endpoint, p256dh, auth, now]
  );
}

export async function getPushSubscriptionsForIdentity(identityId) {
  return all('SELECT * FROM push_subscriptions WHERE identity_id = ?', [identityId]);
}

export async function deletePushSubscription(endpoint) {
  await run('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
}

// ---------- Live location ----------

export async function upsertLiveLocation(profileId, lat, lon) {
  const now = Date.now();
  // A new journey after a stopped one must start clean: reset started_at and the
  // notified flags, otherwise the 2h auto-expire kills the trip instantly and
  // "arriving/here" pushes never fire again.
  await client.execute({
    sql: `INSERT INTO live_locations (profile_id, lat, lon, updated_at, started_at, active, eta_notified, here_notified)
          VALUES (?, ?, ?, ?, ?, 1, 0, 0)
          ON CONFLICT(profile_id) DO UPDATE SET lat=excluded.lat, lon=excluded.lon, updated_at=excluded.updated_at, active=1,
            started_at=CASE WHEN live_locations.active=0 OR live_locations.started_at=0 THEN excluded.started_at ELSE live_locations.started_at END,
            eta_notified=CASE WHEN live_locations.active=0 THEN 0 ELSE live_locations.eta_notified END,
            here_notified=CASE WHEN live_locations.active=0 THEN 0 ELSE live_locations.here_notified END,
            last_routes_lat=CASE WHEN live_locations.active=0 THEN NULL ELSE live_locations.last_routes_lat END,
            last_routes_lon=CASE WHEN live_locations.active=0 THEN NULL ELSE live_locations.last_routes_lon END`,
    args: [profileId, lat, lon, now, now],
  });
}

export async function markLastRoutesPosition(profileId, lat, lon) {
  await run('UPDATE live_locations SET last_routes_lat = ?, last_routes_lon = ? WHERE profile_id = ?', [lat, lon, profileId]);
}

export async function markEtaNotified(profileId) {
  await run('UPDATE live_locations SET eta_notified = 1 WHERE profile_id = ?', [profileId]);
}

// Atomic claim: returns true only for the caller that flips the flag, so two
// concurrent watchers (timer + GPS post + another lambda) can't double-send.
export async function tryMarkEtaNotified(profileId) {
  const r = await client.execute({
    sql: 'UPDATE live_locations SET eta_notified = 1 WHERE profile_id = ? AND eta_notified = 0',
    args: [profileId],
  });
  return r.rowsAffected > 0;
}

export async function tryMarkHereNotified(profileId) {
  const r = await client.execute({
    sql: 'UPDATE live_locations SET here_notified = 1 WHERE profile_id = ? AND here_notified = 0',
    args: [profileId],
  });
  return r.rowsAffected > 0;
}

export async function markHereNotified(profileId) {
  await run('UPDATE live_locations SET here_notified = 1 WHERE profile_id = ?', [profileId]);
}

export async function stopLiveLocation(profileId) {
  // Delete rather than deactivate: guarantees the next journey starts from a clean row.
  await run('DELETE FROM live_locations WHERE profile_id = ?', [profileId]);
}

export async function getLiveLocation(profileId) {
  return get('SELECT lat, lon, updated_at, motion FROM live_locations WHERE profile_id = ? AND active = 1', [profileId]);
}

export async function setLiveMotion(profileId, motion) {
  await run('UPDATE live_locations SET motion = ? WHERE profile_id = ?', [motion, profileId]);
}

// The confirmed pair, either way round - a rider may read the driver's car state.
export async function confirmedMatchBetween(a, b) {
  return get(`SELECT profile_id, matched_profile_id FROM match_notifications
    WHERE taker_confirmed = 1 AND ((profile_id = ? AND matched_profile_id = ?) OR (profile_id = ? AND matched_profile_id = ?))`,
    [a, b, b, a]);
}

// Returns the best active match for a giver (the taker they're heading to)
export async function getBestMatchForGiver(giverProfileId) {
  // taker's match_notification row has this giver as matched_profile_id
  const row = await get(`
    SELECT mn.pickup_pin, mn.verdict,
           p_taker.identity_id AS taker_identity_id,
           p_taker.id AS taker_profile_id,
           p_taker.origin_lat, p_taker.origin_lon, p_taker.origin_display,
           p_taker.dest_lat, p_taker.dest_lon, p_taker.dest_display,
           p_taker.origin, p_taker.destination
    FROM match_notifications mn
    JOIN profiles p_taker ON p_taker.id = mn.profile_id
    WHERE mn.matched_profile_id = ? AND mn.verdict IN ('strong match','possible match')
    ORDER BY CASE mn.verdict WHEN 'strong match' THEN 0 ELSE 1 END
    LIMIT 1
  `, [giverProfileId]);
  if (!row) return null;
  return {
    pickupPin: row.pickup_pin,
    takerIdentityId: row.taker_identity_id,
    takerProfile: {
      id: row.taker_profile_id,
      origin: row.origin,
      destination: row.destination,
      originPoint: row.origin_lat != null ? { lat: row.origin_lat, lon: row.origin_lon, displayName: row.origin_display } : null,
      destPoint: row.dest_lat != null ? { lat: row.dest_lat, lon: row.dest_lon, displayName: row.dest_display } : null,
    },
  };
}

export async function getActiveLiveLocations() {
  // Auto-expire after 2 hours from started_at — system takes care, giver doesn't need to tap stop
  const autoExpire = Date.now() - 2 * 60 * 60 * 1000;
  await run('UPDATE live_locations SET active = 0 WHERE active = 1 AND started_at > 0 AND started_at < ?', [autoExpire]);

  // Also expire stale locations not updated in 10 min (app closed without stopping)
  const staleThreshold = Date.now() - 10 * 60 * 1000;
  const rows = await all(
    'SELECT ll.*, p.* FROM live_locations ll JOIN profiles p ON p.id = ll.profile_id WHERE ll.active = 1 AND ll.updated_at > ?',
    [staleThreshold]
  );
  return rows.map(r => ({
    profileId: r.profile_id,
    lat: r.lat,
    lon: r.lon,
    updatedAt: r.updated_at,
    etaNotified:  r.eta_notified  === 1 || r.eta_notified  === 1n,
    hereNotified: r.here_notified === 1 || r.here_notified === 1n,
    lastRoutesLat: r.last_routes_lat,
    lastRoutesLon: r.last_routes_lon,
    profile: rowToProfile(r),
  }));
}

export async function upsertExpoPushToken(identityId, token) {
  await run(
    'INSERT INTO expo_push_tokens (identity_id, token, created_at) VALUES (?, ?, ?) ON CONFLICT(token) DO NOTHING',
    [identityId, token, Date.now()]
  );
}

export async function getExpoPushTokensForIdentity(identityId) {
  const rows = await all('SELECT token FROM expo_push_tokens WHERE identity_id = ?', [identityId]);
  return rows.map(r => r.token);
}

// ---------- Job locks ----------
// Cross-instance lease so overlapping cron/admin/inbox runs can't double-send
// pushes or fight over the same rows. Returns a holder token, or null if taken.
export async function acquireJobLock(name, ttlMs = 10 * 60 * 1000) {
  const holder = randomUUID();
  const now = Date.now();
  await run(
    `INSERT INTO job_locks (name, holder, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
     WHERE job_locks.expires_at < ?
     `, [name, holder, now + ttlMs, now]);
  const row = await get('SELECT holder FROM job_locks WHERE name = ?', [name]);
  return row?.holder === holder ? holder : null;
}

export async function releaseJobLock(name, holder) {
  await run('DELETE FROM job_locks WHERE name = ? AND holder = ?', [name, holder]);
}

// ---------- Messages ----------
export async function addMessage(fromProfileId, toProfileId, body) {
  const id = randomUUID();
  const now = Date.now();
  await run(`INSERT INTO messages (id, profile_id, other_profile_id, from_profile_id, body, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [id, fromProfileId, toProfileId, fromProfileId, body, now]);
  return { id, fromProfileId, body, createdAt: now };
}

export async function listMessages(profileId, otherProfileId, since = 0) {
  const rows = await all(`SELECT id, from_profile_id, body, created_at FROM messages
    WHERE ((profile_id = ? AND other_profile_id = ?) OR (profile_id = ? AND other_profile_id = ?))
      AND created_at > ?
    ORDER BY created_at ASC LIMIT 200`,
    [profileId, otherProfileId, otherProfileId, profileId, since]);
  return rows.map(r => ({ id: r.id, fromProfileId: r.from_profile_id, body: r.body, createdAt: r.created_at }));
}

// ---------- Payments ----------
export async function createPayment(orderId, profileId, otherProfileId, amountPaise) {
  await run(`INSERT INTO payments (id, order_id, profile_id, other_profile_id, amount, status, created_at)
             VALUES (?, ?, ?, ?, ?, 'created', ?)`,
            [randomUUID(), orderId, profileId, otherProfileId, amountPaise, Date.now()]);
}

export async function getPayment(orderId) {
  const r = await get('SELECT order_id, profile_id, other_profile_id, amount, status, paid_at, settles_at FROM payments WHERE order_id = ?', [orderId]);
  return r ? { orderId: r.order_id, profileId: r.profile_id, otherProfileId: r.other_profile_id,
    amount: r.amount, status: r.status, paidAt: r.paid_at, settlesAt: r.settles_at } : null;
}

// A ride can only be paid once: the first paid order for a pair wins.
export async function paidPaymentBetween(profileId, otherProfileId) {
  const r = await get(`SELECT order_id, status, paid_at, settles_at FROM payments
    WHERE profile_id = ? AND other_profile_id = ? AND status = 'paid'
    ORDER BY paid_at DESC LIMIT 1`, [profileId, otherProfileId]);
  return r ? { orderId: r.order_id, status: r.status, paidAt: r.paid_at, settlesAt: r.settles_at } : null;
}

export async function markPaymentPaid(orderId, paymentId, settlesAt) {
  const now = Date.now();
  await run(`UPDATE payments SET payment_id = ?, status = 'paid', paid_at = ?, settles_at = ?
             WHERE order_id = ? AND status = 'created'`, [paymentId, now, settlesAt, orderId]);
  return getPayment(orderId);
}
