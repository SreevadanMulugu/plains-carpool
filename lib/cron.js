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

function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

export async function runDailyMatchJob() {
  const today = todayIST();
  await db.archiveExpiredProfiles(today);

  const takers = await db.getActiveProfiles('taker');
  const givers = await db.getActiveProfiles('giver');
  let changedCount = 0;

  for (const taker of takers) {
    for (const giver of givers) {
      const result = await scoreRouteMatch(taker, giver);

      if (result.verdict === 'weak match') {
        await db.expireNotificationIfExists(taker.id, giver.id);
        await db.expireNotificationIfExists(giver.id, taker.id);
        continue;
      }

      const bucket = result.timeGapMin != null ? Math.round(result.timeGapMin / 5) * 5 : 'null';
      const fingerprint = `${result.verdict}|${bucket}`;

      // Mirrored — both sides of a real match care that it exists/changed.
      const forTaker = await db.upsertNotificationIfChanged(taker.id, giver.id, result.verdict, fingerprint);
      const forGiver = await db.upsertNotificationIfChanged(giver.id, taker.id, result.verdict, fingerprint);
      if (forTaker.changed || forGiver.changed) changedCount++;
    }
  }

  // Keep the on-demand refresh cooldown (server.js's matchAndNotify/MATCH_REFRESH_COOLDOWN_MS)
  // consistent with this batch pass — otherwise someone opening the app right after a
  // cron run would immediately trigger a redundant re-score of work just done seconds ago.
  await Promise.all([...takers, ...givers].map(p => db.touchLastMatched(p.id)));

  console.log(`[daily match job] ${today}: ${takers.length} takers × ${givers.length} givers scored, ${changedCount} notifications changed`);
  return { takers: takers.length, givers: givers.length, changed: changedCount };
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
