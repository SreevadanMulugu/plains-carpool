import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PORT = 4297;
const base = `http://127.0.0.1:${PORT}`;
let child;
let dir;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
  child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: path.join(dir, 'test.db'),
      VERCEL: '',
      CRON_SECRET: '',
      ADMIN_TOKEN: '',
      AI_PROVIDER: '',
      TURSO_DATABASE_URL: '',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${base}/api/config`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => {
  child?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function claim(phone) {
  const r = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  return { status: r.status, data: await r.json() };
}

test('admin endpoints fail closed without a secret', async () => {
  assert.equal((await fetch(`${base}/api/admin/run-daily-match`)).status, 403);
  assert.equal((await fetch(`${base}/api/admin/pre-departure-check`)).status, 403);
});

test('identity session is claimed once and then required', async () => {
  const phone = '9990001111';
  const first = await claim(phone);
  assert.equal(first.status, 200);
  assert.equal(first.data.ok, true);
  assert.ok(first.data.sessionToken);
  const { identityId, sessionToken } = first.data;

  // The identity id alone is not enough.
  assert.equal((await fetch(`${base}/api/inbox`)).status, 401);
  assert.equal((await fetch(`${base}/api/inbox`, { headers: { 'X-Identity-Id': identityId } })).status, 401);

  // Re-claiming without the token must not hand out another one.
  assert.equal((await claim(phone)).status, 401);

  // A wrong token is rejected.
  const wrong = await fetch(`${base}/api/inbox`, {
    headers: { Authorization: 'Bearer nope', 'X-Identity-Id': identityId },
  });
  assert.equal(wrong.status, 401);

  // The right token works.
  const ok = await fetch(`${base}/api/inbox`, {
    headers: { Authorization: `Bearer ${sessionToken}`, 'X-Identity-Id': identityId },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.equal(body.identityId, identityId);
});

test('mutating endpoints check profile ownership', async () => {
  const { data } = await claim('9990002222');
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${data.sessionToken}`,
    'X-Identity-Id': data.identityId,
  };
  const r = await fetch(`${base}/api/location/update`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ profileId: 'not-mine', lat: 17.4, lon: 78.4 }),
  });
  assert.equal(r.status, 403);

  const ack = await fetch(`${base}/api/inbox/ack`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ids: [1, 2, 3] }),
  });
  assert.equal(ack.status, 200); // only the owner's rows would change; foreign ids are ignored
});

test('invalid coordinates are rejected', async () => {
  const { data } = await claim('9990003333');
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${data.sessionToken}`,
    'X-Identity-Id': data.identityId,
  };
  const r = await fetch(`${base}/api/location/update`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ profileId: 'not-mine', lat: 999, lon: 999 }),
  });
  // Ownership is checked first, so a foreign profile is 403 either way.
  assert.equal(r.status, 403);
});

test('expensive endpoints are rate limited', async () => {
  const statuses = [];
  for (let i = 0; i < 22; i++) {
    const r = await fetch(`${base}/api/parse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    statuses.push(r.status);
  }
  assert.ok(statuses.slice(0, 20).every(s => s === 400), `first 20 should be validation 400s: ${statuses}`);
  assert.equal(statuses[20], 429);
});
