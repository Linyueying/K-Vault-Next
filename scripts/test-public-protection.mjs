import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest as middleware } from '../functions/_middleware.js';
import { unusedKV } from './fixtures/deployment-binding-shapes.mjs';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as file } from '../functions/file/[[path]].js';
import { onRequest as fileInfo } from '../functions/api/file-info/[[path]].js';
import { onRequest as shareInfo } from '../functions/api/share-info.js';
import { onRequest as shortlink } from '../functions/s/[slug].js';
import { onRequestDelete, onRequestGet, onRequestPost } from '../functions/api/manage/settings.js';
import { setBoundedEntry } from '../functions/utils/public-request-limits.js';
import { buildPasswordFields } from '../functions/utils/share-options.js';
import { buildBundlePasswordFields } from '../functions/utils/share-bundle.js';

const site = 'https://vault.example';
function request(path, ip, headers, options) {
  return new Request(site + path, {
    ...options,
    headers: { 'CF-Connecting-IP': ip, ...headers },
  });
}

function makeEnv(data = {}, metadata = {}) {
  const values = new Map(Object.entries(data));
  const writes = [];
  return {
    writes,
    img_url: unusedKV({
      async get(key) { return values.get(key) ?? null; },
      async getWithMetadata(key) {
        return Object.hasOwn(metadata, key) ? { value: '', metadata: metadata[key] } : null;
      },
      async put(key, value) {
        writes.push(key);
        values.set(key, JSON.parse(value));
      },
      async delete(key) {
        writes.push(key);
        values.delete(key);
      },
    }),
  };
}

function rootFixture(t, options = {}) {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const databaseId = 'public-protection-fixture';
  _db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)')
    .run(databaseId, 1700000000000);
  const env = {...makeEnv({'config:d1-authority':{databaseId}}), ...options};
  return {env, DB};
}

function setEdgeCache(t, cache) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else delete globalThis.caches;
  });
}

test('rate buckets have independent quotas, window resets and bounded memory', async (t) => {
  let now = 120_000;
  t.mock.method(Date, 'now', () => now);
  const { env, DB } = rootFixture(t,{ RATE_LIMIT_GLOBAL_MAX:'1' });
  const hit = (path) => middleware({
    env: {...env, DB},
    request: request(path, '192.0.2.1'),
    next: () => new Response(null, { status: 200 }),
  });

  for (let i = 0; i < 60; i++) {
    assert.equal((await hit('/api/share-info?s=' + i)).status, 200);
  }
  const limited = await hit('//API/%73hare-info/');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');

  for (let i = 0; i < 120; i++) assert.equal((await hit('/s/slug-' + i)).status, 200);
  assert.equal((await hit('/s/over')).status, 429);
  for (let i = 0; i < 600; i++) {
    assert.equal((await hit('/file/media')).status, 200);
    assert.equal((await hit('/thumb/media')).status, 200);
  }
  assert.equal((await hit('/thumb/over')).status, 429);
  assert.equal((await hit('/file/over')).status, 429);
  assert.equal((await hit('/api/manage/settings')).status, 200);
  now += 60_000;
  assert.equal((await hit('/api/share-info')).status, 200);

  const entries = new Map();
  for (let i = 0; i < 4097; i++) setBoundedEntry(entries, i, i);
  assert.equal(entries.size, 4096);
  assert.equal(entries.has(0), false);
  setBoundedEntry(entries, 4096, 'updated');
  assert.equal(entries.get(4096), 'updated');
  assert.equal(entries.has(1), true);
  assert.deepEqual(env.writes, []);
});

test('only wrong passwords count and public routes share file and bundle cooldowns', async (t) => {
  let now = 120_000;
  t.mock.method(Date, 'now', () => now);
  const metadata = { fileName: 'locked.png', shareSlug: 'locked', ...(await buildPasswordFields('right')) };
  const bundle = { fileIds: ['r2:locked.png'], ...(await buildBundlePasswordFields('right')) };
  const env = makeEnv({ 'share_slug:locked': 'r2:locked.png' }, {
    'r2:locked.png': metadata,
    'bundle:album': bundle,
  });
  const ip = '192.0.2.2';
  const info = (query, password, from = ip) => shareInfo({
    env,
    request: request('/api/share-info?' + query, from, password ? { 'X-Share-Password': password } : {}),
  });
  const direct = (query, password) => file({
    env,
    params: { path: 'r2:locked.png' },
    request: request('/file/r2%3Alocked.png' + query, ip, { 'X-File-Password': password }),
  });
  // A bare file ID resolves to the same stored record as the slug and the direct URL.
  const metadataInfo = (password) => fileInfo({
    env, params: { path: 'locked.png' },
    request: request('/api/file-info/locked.png', ip, password ? { 'X-Share-Password': password } : {}),
  });
  assert.equal((await metadataInfo()).status, 401);
  for (let i = 0; i < 6; i++) assert.equal((await info('s=locked')).status, 401);
  for (let i = 0; i < 4; i++) assert.equal((await direct('', 'wrong')).status, 403);
  assert.equal((await info('s=locked', 'right')).status, 200);

  assert.equal((await metadataInfo('wrong')).status, 403);
  for (let i = 0; i < 3; i++) assert.equal((await info('s=locked', 'wrong')).status, 403);
  const limited = await direct('', 'wrong');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  assert.match(limited.headers.get('Cache-Control'), /no-store/);
  assert.equal((await info('s=r2%3Alocked.png', 'right')).status, 429);
  const lockedMetadata = await metadataInfo('right');
  assert.equal(lockedMetadata.status, 429);
  assert.equal(lockedMetadata.headers.get('Retry-After'), '60');
  assert.match(lockedMetadata.headers.get('Cache-Control'), /no-store/);
  const lockedBody = await lockedMetadata.json();
  assert.equal(lockedBody.error, 'SHARE_PASSWORD_RATE_LIMITED');
  assert.equal(lockedBody.fileName, undefined);
  assert.equal((await info('s=locked')).status, 401);
  assert.equal((await info('s=locked', 'right', '192.0.2.3')).status, 200);

  // 即使成员的公开字节已缓存，合集入口也必须先验密码。
  setEdgeCache(t, { async match() { assert.fail('合集请求不应查公开字节缓存'); } });
  assert.equal((await info('b=album', 'wrong')).status, 403);
  for (let i = 0; i < 3; i++) assert.equal((await direct('?b=ALBUM', 'wrong')).status, 403);
  const bundleLimited = await info('b=ALBUM', 'wrong');
  assert.equal(bundleLimited.status, 429);
  assert.equal((await bundleLimited.json()).error, 'SHARE_PASSWORD_RATE_LIMITED');

  now += 60_000;
  assert.equal((await info('s=locked', 'right')).status, 200);
  const validMetadata = await metadataInfo('right');
  assert.equal(validMetadata.status, 200);
  const publicFields = await validMetadata.json();
  assert.equal(publicFields.fileName, 'locked.png');
  assert.equal(publicFields.key, undefined);
  assert.equal(publicFields.fileId, undefined);
  assert.equal((await info('b=album', 'wrong')).status, 403);
  assert.deepEqual(env.writes, []);
});

test('hotlink settings apply immediately to file and thumbnail deliveries', async t => {
  const { env, DB } = rootFixture(t);
  const ip = '192.0.2.4';
  const settingsPath = '/api/manage/settings';
  const save = (hotlink) => onRequestPost({
    env,
    request: request(settingsPath, ip, {}, { method: 'POST', body: JSON.stringify({ hotlink }) }),
  });
  let delivered = 0;
  const hit = (path, headers, method) => middleware({
    env: {...env, DB},
    request: request(path, ip, headers, { method }),
    next: () => {
      delivered++;
      return new Response(null, { headers: { 'Cache-Control': 'public, max-age=3600' } });
    },
  });

  const defaults = await (await onRequestGet({ env })).json();
  assert.deepEqual(defaults.hotlink, { enabled: false, allowedOrigins: [], source: 'env' });
  const external = { Referer: 'https://evil.example/embed' };
  assert.equal((await hit('/file/p.png', external)).status, 200);
  assert.equal((await save({ allowedOrigins: ['*'] })).status, 400);
  assert.equal((await save({ allowedOrigins: ['https://evil.example/path'] })).status, 400);
  const saved = await save({ enabled: true, allowedOrigins: ['https://PARTNER.example:443', 'https://partner.example/'] });
  assert.deepEqual((await saved.json()).hotlink.allowedOrigins, ['https://partner.example']);

  for (const path of ['/file/p.png', '/thumb/p.png']) {
    const before = delivered;
    const denied = await hit(path, external);
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('Cache-Control'), /no-store/);
    assert.equal((await hit(path, { Referer: 'https://vault.example.evil.example/' })).status, 403);
    assert.equal((await hit(path, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
    assert.equal(delivered, before);
    const sameOrigin = await hit(path, { Referer: site + '/share.html' }, 'HEAD');
    assert.equal(sameOrigin.status, 200);
    assert.match(sameOrigin.headers.get('Cache-Control'), /no-store/);
    assert.equal((await hit(path, { Referer: 'https://partner.example/embed' })).status, 200);
    assert.equal((await hit(path, { 'Sec-Fetch-Site': 'none' })).status, 200);
  }
  assert.equal((await hit('/api/manage/settings', external)).status, 200);
  assert.deepEqual(env.writes, ['config:hotlink']);
  await onRequestDelete({ env, request: request(settingsPath + '?group=hotlink', ip, {}, { method: 'DELETE' }) });
  assert.equal((await hit('/thumb/p.png', external)).status, 200);
  assert.deepEqual(env.writes, ['config:hotlink', 'config:hotlink']);
});

test('consecutive public 404s open an IP cooldown without affecting management', async (t) => {
  let now = 120_000;
  t.mock.method(Date, 'now', () => now);
  const {env,DB} = rootFixture(t);
  let calls = 0;
  const ip = '192.0.2.5';
  const hit = (path, status = 404, from = ip) => middleware({
    env: {...env, DB},
    request: request(path, from),
    next: () => {
      calls++;
      return new Response(null, { status });
    },
  });
  const paths = ['/file/miss', '/thumb/miss', '/s/miss/extra', '/api/share-info?s=miss'];

  for (let i = 0; i < 11; i++) assert.equal((await hit(paths[i % 4])).status, 404);
  assert.equal((await hit('/file/ok', 206)).status, 206);
  for (let i = 0; i < 12; i++) assert.equal((await hit(paths[i % 4])).status, 404);

  const before = calls;
  for (const path of paths) {
    const blocked = await hit(path);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('Retry-After'), '60');
  }
  assert.equal(calls, before);
  assert.equal((await hit('/api/manage/missing')).status, 404);
  assert.equal((await hit('/api/manage/settings', 200)).status, 200);
  assert.equal((await hit('/file/miss', 404, '192.0.2.6')).status, 404);
  now += 60_000;
  assert.equal((await hit('/api/share-info')).status, 404);
  assert.deepEqual(env.writes, []);
});

test('only existing shares receive a short edge cache entry', async (t) => {
  let now = 120_000;
  t.mock.method(Date, 'now', () => now);
  const cached = new Map();
  let edgeWrites = 0;
  setEdgeCache(t, {
    async match(key) {
      const entry = cached.get(key.url);
      return entry?.expiresAt > Date.now() ? entry.response.clone() : undefined;
    },
    async put(key, response) {
      assert.equal(response.status, 302);
      assert.equal(new URL(key.url).search, '');
      const ttl = Number(response.headers.get('Cache-Control').match(/s-maxage=(\d+)/)[1]);
      cached.set(key.url, { response, expiresAt: Date.now() + ttl * 1000 });
      edgeWrites++;
    },
  });
  const env = makeEnv({ 'bundle_slug:album': 'album', 'share_slug:demo': 'r2:edge.png' }, {
    'r2:edge.png': { fileName: 'edge.png', shareSlug: 'demo' },
    'r2:private.png': { fileName: 'private.png' },
  });
  const open = (slug, suffix = '', method = 'GET') => shortlink({
    env,
    params: { slug },
    request: request('/s/' + slug + suffix, '192.0.2.7', {}, { method }),
  });

  const redirect = await open('demo', '?password=ignored');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('Location'), site + '/share.html?s=demo');
  assert.equal(redirect.headers.get('Cache-Control'), 'public, max-age=0, s-maxage=60');
  assert.equal((await open('demo', '?other=ignored', 'HEAD')).headers.get('Location'), redirect.headers.get('Location'));
  assert.equal(edgeWrites, 1);

  const album = await open('album');
  assert.equal(album.headers.get('Location'), site + '/share.html?b=album');
  assert.match(album.headers.get('Cache-Control'), /s-maxage=60/);
  for (const slug of ['missing-public-share', 'r2:private.png', '', 'a'.repeat(129)]) {
    assert.equal((await open(slug)).headers.get('Cache-Control'), 'no-store');
  }
  assert.equal((await open('demo', '', 'POST')).headers.get('Cache-Control'), 'no-store');
  assert.equal(edgeWrites, 2);

  now += 60_000;
  assert.equal((await open('demo')).status, 302);
  assert.equal(edgeWrites, 3);
  assert.deepEqual(env.writes, []);
});
