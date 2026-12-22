import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchEmailText, sendMatchEmail, normalizeEmail } from '../lib/mail.js';

test('the match email carries the route and PIN, never the other person', () => {
  const text = matchEmailText({
    origin: 'Bongloor', destination: 'Turkayamjal', time: '08:20',
    pickupPin: '4829', etaAtPickup: '08:34', verdict: 'strong match',
  });
  assert.match(text, /Bongloor → Turkayamjal · 08:20/);
  assert.match(text, /Boarding PIN: 4829/);
  assert.match(text, /Pickup ETA: 08:34/);
  assert.doesNotMatch(text, /phone|@|Aditya/i);
});

test('no mail provider is not an error - it is a quiet no-send', async () => {
  process.env.MAIL_PROVIDER = 'console';
  const r = await sendMatchEmail('rider@example.com', { origin: 'A', destination: 'B' });
  assert.deepEqual(r, { sent: false });
});

test('a malformed address is refused, not repaired', () => {
  assert.equal(normalizeEmail('not-an-email'), null);
});
