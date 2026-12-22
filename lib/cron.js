// Daily automation for recurring commuters — the actual point of this whole feature:
// a "weekdays" giver/taker shouldn't have to manually repost every single day. This
// job re-runs the SAME scoreRouteMatch already used at submit time against everyone
// currently active, and only persists a notification when something actually changed
// (new match, verdict/ETA shift, or a previously-real match dropping away) — "only
// notify on change," per the user's explicit answer when this was scoped.
//
// Never touches the AI parser — only re-scores already-resolved coordinates, so it
// doesn't compete with the documented Gemini 20/day quota fragility.
import cron from 'node-cron';
import * as db from './db.js';
import { scoreRouteMatch } from './match.js';
import { datesCompatible } from './recurrence.js';
import { sendPush, sendExpoPush } from './push.js';
import { sendMatchEmail } from './mail.js';

// Parse "8:30", "9 AM", "09:00", "9:00 am" etc → minutes-since-midnight, or null
function parseTimeToMinutes(str) {
  if (!str) return null;
  const m = str.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2] || '0', 10);
  const ampm = m[3]?.toLowerCase();
  if (ampm === 'pm' && h !== 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return h * 60 + min;
}

function nowISTMinutes() {
  const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  return ist.getHours() * 60 + ist.getMinutes();
}

// Fires ~5 min before each giver's scheduled departure time.
// Called every minute via Vercel Cron (or the local server's 1-min interval).
// Pushes to the giver: "You leave in 5 min" — they tap it to confirm and start sharing.
// Takers are NOT notified here; that happens when the giver confirms departure
// (via /api/location/start which now notifies all matched takers).
export async function runPreDepartureCheck() {
  const nowMin = nowISTMinutes();
  const todayStr = todayIST();
  const givers = await db.getActiveProfiles('giver');

  for (const giver of givers) {
    const depMin = parseTimeToMinutes(giver.time);
    if (depMin == null) continue;

    // Only on days this giver actually drives: a "mon,wed" or one-off giver used to
    // get "time to leave" every single day.
    if (!datesCompatible({ date: todayStr }, giver).ok) continue;

    // Fire when current time is within the [depTime-6, depTime-4] window (1-min cron can fire anywhere in depTime-5±30s)
    const diff = depMin - nowMin;
    if (diff < 4 || diff > 6) continue;

    // Only once per day — don't re-send if already notified today
    const alreadyNotified = giver.last_pre_departure_notified_at &&
      new Date(giver.last_pre_departure_notified_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) === todayStr;
    if (alreadyNotified) continue;

    const giverIdentity = await db.getIdentityForProfile(giver.id);
    if (!giverIdentity) continue;

    // Atomic claim before pushing, so overlapping triggers can't double-send.
    if (!(await db.tryMarkPreDepartureNotified(giver.id, istDayStartMs()))) continue;

    await pushToIdentity(giverIdentity.id, {
      title: 'Time to leave in ~5 min',
      body: 'Your carpool is scheduled. Tap to confirm you\'re leaving and start GPS.',
      tag: `depart-${giver.id}`,
      requireInteraction: true,
      actions: [{ action: 'start', title: "I'm Leaving" }],
      payload: { type: 'pre_departure', giverProfileId: giver.id },
    });

    console.log(`[pre-departure] notified giver ${giver.id} (leaves at ${giver.time})`);
  }
}

async function pushToIdentity(identityId, msg) {
  const [subs, expoTokens] = await Promise.all([
    db.getPushSubscriptionsForIdentity(identityId),
    db.getExpoPushTokensForIdentity(identityId),
  ]);
  for (const sub of subs) {
    const r = await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, msg);
    if (!r.ok && r.status === 410) await db.deletePushSubscription(sub.endpoint);
  }
  for (const token of expoTokens) {
    await sendExpoPush(token, msg).catch(() => {});
  }
}

// kept for callers that already have subs resolved
async function pushToSubs(subs, msg) {
  for (const sub of subs) {
    const r = await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, msg);
    if (!r.ok && r.status === 410) await db.deletePushSubscription(sub.endpoint);
  }
}

async function emailMatch(profile, pickupPin, m) {
  const ident = await db.getIdentityForProfile(profile.id).catch(() => null);
  if (!ident?.email || ident.is_test) return;
  await sendMatchEmail(ident.email, {
    origin: profile.origin, destination: profile.destination, time: profile.time,
    pickupPin, etaAtPickup: m.etaAtPickup, verdict: m.verdict,
  }).catch(() => {});
}

async function pushMatchNotification(taker, giver, verdict, pickupPin, etaAtPickup) {
  const takerIdentity = await db.getIdentityForProfile(taker.id);
  const giverIdentity = await db.getIdentityForProfile(giver.id);

  const label = verdict === 'strong match' ? 'Strong match' : 'Possible match';
  const etaStr = etaAtPickup ? ` Pickup ~${etaAtPickup}.` : '';

  const giverFirstName = giverIdentity?.name?.split(' ')[0] ?? 'Your driver';
  const takerFirstName = takerIdentity?.name?.split(' ')[0] ?? 'A rider';

  if (takerIdentity) {
    await pushToIdentity(takerIdentity.id, {
      title: `${label} — ${giverFirstName} is driving`,
      body: `${giver.origin} → ${giver.destination}.${etaStr}`,
      tag: `match-${taker.id}-${giver.id}`,
      requireInteraction: true,
      actions: [
        { action: 'confirm', title: 'Confirm ✓' },
        { action: 'skip',    title: 'Skip' },
      ],
      payload: {
        type: 'match', role: 'taker',
        takerProfileId: taker.id, giverProfileId: giver.id,
      },
    });
  }

  if (giverIdentity) {
    await pushToIdentity(giverIdentity.id, {
      title: `${label} — ${takerFirstName} needs a ride`,
      body: `${taker.origin} → ${taker.destination}`,
      tag: `match-${giver.id}-${taker.id}`,
      payload: { type: 'match', role: 'giver', takerProfileId: taker.id },
    });
  }
}

function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

// Epoch ms of the current IST midnight (IST = UTC+5:30).
function istDayStartMs() {
  const [y, m, d] = todayIST().split('-').map(Number);
  return Date.UTC(y, m - 1, d) - 330 * 60 * 1000;
}

export async function runDailyMatchJob() {
  // One run at a time across instances (Vercel cron + inbox refresh + admin trigger
  // can otherwise overlap and double-send pushes).
  const lock = await db.acquireJobLock('daily-match');
  if (!lock) {
    console.log('[daily match job] already running elsewhere — skipping this trigger');
    return { skipped: true };
  }
  try {
    const today = todayIST();
    await db.archiveExpiredProfiles(today);

    const takers = await db.getActiveProfiles('taker');
    const givers = await db.getActiveProfiles('giver');
    let changedCount = 0;

    // Bounded concurrency: each pair can make several routing calls, and a
    // sequential O(N×M) sweep blows the serverless time budget at tiny scale.
    // Never pair a person with their own other profile (same identity, other role),
    // or with anyone either side has blocked/reported.
    const blockedPairs = await db.getAllBlockedPairs();
    const pairs = [];
    for (const taker of takers) for (const giver of givers) {
      if (taker.identity_id === giver.identity_id) continue;
      if (!!taker.identityIsTest !== !!giver.identityIsTest) continue; // never pair a real person with a test account
      if (blockedPairs.has(`${taker.identity_id}|${giver.identity_id}`)) continue;
      pairs.push([taker, giver]);
    }
    const CONCURRENCY = 4;

    for (let i = 0; i < pairs.length; i += CONCURRENCY) {
      await Promise.all(pairs.slice(i, i + CONCURRENCY).map(async ([taker, giver]) => {
        try {
          const result = await scoreRouteMatch(taker, giver);

          if (result.verdict === 'weak match') {
            await db.expireNotificationIfExists(taker.id, giver.id);
            await db.expireNotificationIfExists(giver.id, taker.id);
            return;
          }

          const bucket = result.timeGapMin != null ? Math.round(result.timeGapMin / 5) * 5 : 'null';
          const fingerprint = `${result.verdict}|${bucket}`;

          // Mirrored — both sides of a real match care that it exists/changed.
          const forTaker = await db.upsertNotificationIfChanged(taker.id, giver.id, result.verdict, fingerprint, result.etaAtPickup);
          const forGiver = await db.upsertNotificationIfChanged(giver.id, taker.id, result.verdict, fingerprint, result.etaAtPickup);
          if (forTaker.changed || forGiver.changed) {
            changedCount++;
            await pushMatchNotification(taker, giver, result.verdict, forTaker.pickupPin, result.etaAtPickup).catch(() => {});
            // Email reaches the people push can't (no FCM credentials, no app open).
            await Promise.all([
              forTaker.changed ? emailMatch(taker, forTaker.pickupPin, result) : null,
              forGiver.changed ? emailMatch(giver, forGiver.pickupPin, result) : null,
            ]);
          }
        } catch (e) {
          console.error('[daily match job] pair failed', taker.id, giver.id, e?.message);
        }
      }));
    }

    // Keep the on-demand refresh cooldown (server.js's matchAndNotify/MATCH_REFRESH_COOLDOWN_MS)
    // consistent with this batch pass — otherwise someone opening the app right after a
    // cron run would immediately trigger a redundant re-score of work just done seconds ago.
    await Promise.all([...takers, ...givers].map(p => db.touchLastMatched(p.id)));

    console.log(`[daily match job] ${today}: ${takers.length} takers × ${givers.length} givers scored, ${changedCount} notifications changed`);
    return { takers: takers.length, givers: givers.length, changed: changedCount };
  } finally {
    await db.releaseJobLock('daily-match', lock).catch(() => {});
  }
}

// In-process scheduling only makes sense on a persistent server (local dev) — on
// Vercel, each request runs in a fresh, possibly-stateless container, so an
// in-memory cron timer would never reliably fire. Vercel Cron (vercel.json) hits
// POST /api/admin/run-daily-match instead; process.env.VERCEL is set automatically
// in that environment, so this just no-ops there rather than doing nothing useful.
export function startDailyMatchJob() {
  if (process.env.VERCEL) {
    console.log('[daily match job] running on Vercel — scheduling delegated to Vercel Cron, see vercel.json');
    return;
  }
  if (process.env.ENABLE_CRON === 'false') {
    console.log('[daily match job] disabled via ENABLE_CRON=false');
    return;
  }
  const schedule = process.env.DAILY_MATCH_CRON || '0 6 * * *';
  const timezone = process.env.MATCH_TZ || 'Asia/Kolkata';
  cron.schedule(schedule, () => {
    runDailyMatchJob().catch(e => console.error('[daily match job] failed', e));
  }, { timezone });
  console.log(`[daily match job] scheduled: "${schedule}" (${timezone})`);
}
