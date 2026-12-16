import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDaysToWeekdaySet, datesCompatible, weekdayOfDate } from '../lib/recurrence.js';

test('weekday ranges only when explicitly a range', () => {
  assert.deepEqual(parseDaysToWeekdaySet('weekdays'), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDaysToWeekdaySet('mon-fri'), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDaysToWeekdaySet('monday to friday'), [1, 2, 3, 4, 5]);
});

test('listed days are not squashed into a range', () => {
  assert.deepEqual(parseDaysToWeekdaySet('monday and friday'), [1, 5]);
  assert.deepEqual(parseDaysToWeekdaySet('mon, wed, fri'), [1, 3, 5]);
});

test('weekends and daily', () => {
  assert.deepEqual(parseDaysToWeekdaySet('weekends'), [0, 6]);
  assert.deepEqual(parseDaysToWeekdaySet('daily'), [0, 1, 2, 3, 4, 5, 6]);
});

test('unparseable days return null, never a guess', () => {
  assert.equal(parseDaysToWeekdaySet('someday'), null);
  assert.equal(parseDaysToWeekdaySet(''), null);
});

test('weekdayOfDate is UTC-safe and rejects junk', () => {
  assert.equal(weekdayOfDate('2026-12-16'), 3); // Wednesday
  assert.equal(weekdayOfDate('16/12/2026'), null);
  assert.equal(weekdayOfDate(null), null);
});

test('unparseable date is not a hard mismatch', () => {
  assert.deepEqual(datesCompatible({ days: 'weekdays', date: null }, { date: '16/12/2026' }), { ok: true });
});

test('recurring days must overlap', () => {
  const r = datesCompatible({ days: 'mon, tue' }, { days: 'fri' });
  assert.equal(r.ok, false);
  assert.deepEqual(datesCompatible({ days: 'mon, tue' }, { days: 'tue' }), { ok: true });
});
