// Fixes a real, confirmed gap: `days` (recurring weekdays, e.g. "weekdays") is parsed
// by the AI and stored on every profile, but was never read anywhere in matching —
// only exact `date` string equality was checked, so a recurring "I do this every
// weekday" giver and a one-off "tomorrow" taker on a compatible day were treated as a
// hard date mismatch instead of being reconciled.
//
// Same discipline as the rest of this codebase (ai.js, exit-table.js): if the
// free-text `days` value can't be confidently parsed, return null rather than guess —
// callers then fall back to the existing exact-date comparison rather than risk a
// false reconciliation.

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function parseDaysToWeekdaySet(daysStr) {
  if (!daysStr) return null;
  const s = daysStr.toLowerCase().trim();

  // Only an explicit Mon–Fri range counts as weekdays; "monday and friday" or
  // "mon, wed, fri" must not be squashed into Mon–Fri.
  if (/^(weekdays?|working days?)$/.test(s) || /^mon(day)?\s*(-|to|through|–)\s*fri(day)?$/.test(s)) return [1, 2, 3, 4, 5];
  if (/^(weekends?|sat.*sun)$/.test(s)) return [0, 6];
  if (/^(daily|every ?day|all days?)$/.test(s)) return [0, 1, 2, 3, 4, 5, 6];

  const found = DAY_NAMES
    .map((name, i) => (s.includes(name) || s.includes(name.slice(0, 3)) ? i : null))
    .filter(i => i !== null);
  if (found.length) return found;

  return null; // unparseable — don't guess, let the caller fall back to exact-date comparison
}

export function weekdayOfDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(`${dateStr}T00:00:00Z`); // UTC-safe parse, avoids local-timezone off-by-one
  if (Number.isNaN(d.getTime())) return null;
  return d.getUTCDay();
}

// Same return shape as the old inline check this replaces: { ok: true } or
// { ok: false, reason: <string used as a match flag> }.
export function datesCompatible(taker, giver) {
  const takerDays = parseDaysToWeekdaySet(taker.days);
  const giverDays = parseDaysToWeekdaySet(giver.days);

  if (takerDays && giverDays) {
    return takerDays.some(d => giverDays.includes(d))
      ? { ok: true }
      : { ok: false, reason: `recurring days don't overlap (${taker.days} vs ${giver.days})` };
  }
  if (giverDays && taker.date) {
    const weekday = weekdayOfDate(taker.date);
    if (weekday == null) return { ok: true }; // unparseable date format: don't treat it as a hard mismatch
    return giverDays.includes(weekday)
      ? { ok: true }
      : { ok: false, reason: `giver only drives ${giver.days}, ${taker.date} isn't one of those days` };
  }
  if (takerDays && giver.date) {
    const weekday = weekdayOfDate(giver.date);
    if (weekday == null) return { ok: true };
    return takerDays.includes(weekday)
      ? { ok: true }
      : { ok: false, reason: `you're recurring ${taker.days}, giver's ${giver.date} isn't one of those days` };
  }
  if (taker.date && giver.date && taker.date !== giver.date) {
    return { ok: false, reason: `different dates (${taker.date} vs ${giver.date})` }; // unchanged existing behavior
  }
  return { ok: true };
}
