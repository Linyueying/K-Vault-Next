import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest } from '../functions/_middleware.js';
import { makeMigratedEnv } from './test-utils.mjs';

const authorityKey = 'config:d1-authority';
const maintenanceKey = 'config:d1-migration';

function fixture(t) {
  const env = makeMigratedEnv();
  t.after(() => env._db.close());
  const records = new Map();
  const reads = [];
  const kv = {
    async get(key, format) {
      reads.push(key);
      const raw = records.get(key) ?? null;
      return format === 'json' ? JSON.parse(raw) : raw;
    },
  };
  return { db: env.DB, kv, records, reads };
}

function request(env, path = '/file/local-cutover-fixture') {
  return onRequest({
    request: new Request('https://example.test' + path),
    env,
    next: async () => new Response('business handler reached'),
  });
}

async function assertBlocked(env, path) {
  const response = await request(env, path);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).code, 'D1_UNAVAILABLE');
}

test('healthy wrong D1 cannot bypass a visible maintenance marker when authority is stale', async t => {
  const { db, kv, records, reads } = fixture(t);
  // The bound DB already has schema but has never owned this namespace.
  const env = { DB: db, img_url: kv };
  assert.equal((await request(env)).status, 200); // Warm the negative authority cache before migration starts.
  records.set(maintenanceKey, 'original-db');
  await assertBlocked(env);
  await assertBlocked(env, '/api/share-info?s=fixture');
  assert.equal(reads.filter(key => key === authorityKey).length, 1);
  assert.ok(reads.includes(maintenanceKey));

  // The diagnostic route must remain available to an operator.
  assert.equal((await request(env, '/api/admin/d1-upgrade')).status, 200);
  records.delete(maintenanceKey);
  assert.equal((await request(env)).status, 200);
});

test('pure KV still works before cutover but not while its maintenance marker is visible', async t => {
  const { kv, records } = fixture(t);
  const env = { img_url: kv };
  assert.equal((await request(env)).status, 200);
  records.set(maintenanceKey, 'original-db');
  await assertBlocked(env);
  records.delete(maintenanceKey);
  assert.equal((await request(env)).status, 200);
});

test('D1-required mode blocks fallback even when neither marker is visible', async t => {
  const { db, kv } = fixture(t);
  await assertBlocked({ DB: db, img_url: kv, KVAULT_REQUIRE_D1: '1' });
});
