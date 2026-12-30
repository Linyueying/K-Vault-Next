import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearTgFilePathMemoryCache, onRequest } from '../functions/file/[[path]].js';
import { onRequest as readShareInfo } from '../functions/api/share-info.js';
import { registerFileRecord } from '../functions/utils/file-record.js';
import { buildPasswordFields } from '../functions/utils/share-options.js';
import { buildBundlePasswordFields, writeBundle } from '../functions/utils/share-bundle.js';
import { makeMigratedEnv } from './test-utils.mjs';

// These fixtures use local SQLite and mocked Telegram responses only. They do
// not exercise an Android browser, a live Telegram account, or production data.
const password = 'local test +/&?=only';
const bytes = Uint8Array.from({ length: 12 }, (_, index) => index);

async function protectedDownload(t, kind) {
  clearTgFilePathMemoryCache();
  const records = new Map();
  const env = {
    ...makeMigratedEnv(), FILE_URL_SECRET: 'local-only-test-signing-secret', TG_BOT_TOKEN: '12345:LOCAL_DOWNLOAD_TEST',
    img_url: {
      async get(key) { return records.get(key)?.value ?? null; },
      async getWithMetadata(key) { return records.get(key) ?? null; },
      async put(key, value, options = {}) { records.set(key, { value, metadata: options.metadata ?? null }); },
      async delete(key) { records.delete(key); },
    },
  };
  t.after(() => env._db.close());
  const key = `telegram:protected-${kind}.bin`;
  const chunks = [0, 1, 2].map(index => ({
    i: index, fileId: `protected-${kind}-${index}`, size: 4,
  }));
  const originBodies = [];
  const origin = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.equal(options.redirect, 'manual');
    assert.equal(url.searchParams.has('password'), false, 'share credentials must not reach Telegram');
    assert.equal(url.searchParams.has('b'), false);
    const sent = new Headers(options.headers);
    for (const name of ['Cookie','X-Share-Password','X-File-Password','X-KVault-Share-Password','X-KVault-File-Password']) assert.equal(sent.has(name),false);
    if (url.pathname.endsWith('/getFile')) {
      const id = url.searchParams.get('file_id');
      assert.ok(chunks.some(chunk => chunk.fileId === id), 'unexpected upstream file lookup');
      return Response.json({ ok: true, result: { file_path: `fixture/${id}.bin` } });
    }
    const chunk = chunks.find(part => url.pathname.endsWith(`/fixture/${part.fileId}.bin`));
    assert.ok(chunk, 'unexpected upstream request');
    const range = new Headers(options.headers).get('Range');
    originBodies.push({ id: chunk.fileId, range });
    const part = bytes.slice(chunk.i * 4, chunk.i * 4 + 4);
    if (range) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(match, 'upstream slices must also have finite bounds');
      const start = Number(match[1]), end = Number(match[2]);
      assert.ok(start >= 0 && end >= start && end < part.length);
      return new Response(part.slice(start, end + 1), { status: 206, headers: {
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${part.length}`,
      } });
    }
    // A whole physical chunk is bounded to four bytes; it is not the complete
    // virtual file and must never cause the other chunks to be fetched here.
    return new Response(part, { headers: { 'Content-Length': String(part.length) } });
  });
  t.mock.method(console, 'warn', () => {});
  await registerFileRecord(env, key, {
    fileName: `protected-${kind}.bin`, storageType: 'telegram', fileSize: bytes.length,
    telegramChunked: true, telegramChunks: chunks,
    ...(kind === 'single' ? await buildPasswordFields(password) : {}),
  });
  let address = new URL(`https://vault.test/file/${encodeURIComponent(key)}`);
  address.searchParams.set('dl', '1');
  address.searchParams.set('downloadSource', 'share');
  let cookie='';
  if (kind === 'bundle' || kind === 'scoped') {
    await writeBundle(env, {
      slug: 'protected-download-bundle', type: 'files', fileIds: [key],
      ...(await buildBundlePasswordFields(password)),
    });
    if (kind === 'scoped') {
      const result = await readShareInfo({env,request:new Request('https://vault.test/api/share-info?b=protected-download-bundle',{headers:{'X-Share-Password':password}})});
      assert.equal(result.status,200);
      cookie=result.headers.get('Set-Cookie').split(';')[0];
      const member = (await result.json()).files[0];
      assert.equal(member.telegramChunked, true);
      address=new URL(member.fileUrl,address);
      address.searchParams.set('dl','1');
      address.searchParams.set('downloadSource','share');
    } else address.searchParams.set('b', 'protected-download-bundle');
    const record = env._db.prepare('SELECT share_password_hash FROM files WHERE kv_key = ?').get(key);
    assert.ok(!record.share_password_hash, 'the bundle gate must protect an otherwise public member');
  }
  async function request({ method = 'GET', credential = password, headers = {} } = {}) {
    const url = new URL(address);
    if (kind === 'scoped') {
      if (credential === password) headers = {...headers,Cookie:cookie};
      else if (credential !== null) headers = {...headers,'X-Share-Password':credential};
    } else if (credential !== null) url.searchParams.set('password', credential);
    const background = [];
    const response = await onRequest({
      env, params: { path: kind === 'scoped' ? url.pathname.slice('/file/'.length).split('/') : key },
      request: new Request(url, { method, headers }),
      waitUntil(promise) { background.push(promise); },
    });
    await Promise.all(background);
    return response;
  }
  return { request, origin, originBodies, chunks, env };
}

for (const kind of ['single', 'bundle', 'scoped']) {
  test(`protected ${kind} Telegram startup only warms the authorized first path`, async t => {
    const { request, origin, originBodies, env } = await protectedDownload(t, kind);
    env.TG_DOWNLOAD_PATH_PREFETCH = '1';
    const headers = { 'X-KVault-Download-Start': '1' };
    const probe = extra => request({ method: 'HEAD', headers, ...extra });
    assert.equal((await probe({ credential: null })).status, 401);
    const plain = await request({ method: 'HEAD' });
    const etag = plain.headers.get('ETag');
    assert.equal((await probe({ headers: { ...headers, 'If-None-Match': etag } })).status, 304);
    assert.equal((await probe({ headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
    assert.equal(origin.mock.callCount(), 0);
    const start = await probe();
    assert.equal(start.status, 200);
    assert.equal(start.body, null);
    assert.equal(start.headers.get('ETag'), etag);
    assert.equal(origin.mock.callCount(), 1);
    assert.deepEqual(originBodies, []);
    const range = { Range: 'bytes=0-3', 'If-Range': etag, 'X-KVault-Path-Prefetch': '2' };
    assert.equal((await request({ credential: null, headers: range })).status, 401);
    assert.equal(origin.mock.callCount(), 1);
    const part = await request({ headers: { ...range, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(part.status, 206);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(0, 4));
    assert.equal(origin.mock.callCount(), 2);
    t.mock.method(console, 'info', () => {});
    const authorized = await request({ headers: range });
    assert.deepEqual(new Uint8Array(await authorized.arrayBuffer()), bytes.slice(0, 4));
    assert.equal(origin.mock.callCount(), 4, 'one body and a single new path');
    assert.equal(originBodies.length, 2);
    const next = { Range: 'bytes=8-11', 'If-Range': etag };
    assert.equal((await request({ credential: null, headers: next })).status, 401);
    assert.equal(origin.mock.callCount(), 4, 'a warmed path does not authorize a later Range');
    assert.deepEqual(new Uint8Array(await (await request({ headers: next })).arrayBuffer()), bytes.slice(8));
    assert.equal(origin.mock.callCount(), 5, 'the third part reuses its warmed path');
  });

  test(`protected ${kind} Telegram download authenticates HEAD and every bounded GET`, async t => {
    const fixture = await protectedDownload(t, kind);
    const { request, origin, originBodies, chunks } = fixture;
    async function assertDenied() {
      const before = origin.mock.callCount();
      for (const method of ['HEAD', 'GET']) {
        for (const [credential, status] of [[null, 401], ['wrong-local-password', 403]]) {
          const response = await request({ method, credential, headers: { Range: 'bytes=4-7' } });
          assert.equal(response.status, status, `${method} must require the ${kind} password`);
          if (method === 'HEAD') assert.equal(response.body, null);
          else await response.arrayBuffer();
        }
      }
      assert.equal(origin.mock.callCount(), before, 'denied requests must not contact Telegram');
    }
    await assertDenied();

    const head = await request({ method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('Content-Length'), '12');
    assert.equal(head.headers.get('X-KVault-Storage'), 'telegram-chunked');
    assert.equal(head.headers.get('X-KVault-Max-Chunk-Span'), '1');
    assert.equal(head.headers.get('X-KVault-Chunk-Size'), '4');
    const etag = head.headers.get('ETag');
    assert.match(etag, /^"[a-f0-9]+"$/);
    assert.equal(origin.mock.callCount(), 0, 'authorized HEAD must use local metadata only');

    const downloaded = [];
    for (let start = 0; start < bytes.length; start += 4) {
      const response = await request({ headers: { Range: `bytes=${start}-${start + 3}`, 'If-Range': etag } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Range'), `bytes ${start}-${start + 3}/12`);
      assert.equal(response.headers.get('Content-Length'), '4');
      assert.match(response.headers.get('Content-Disposition'), /^attachment;/);
      downloaded.push(...new Uint8Array(await response.arrayBuffer()));
    }
    assert.deepEqual(downloaded, [...bytes]);
    assert.deepEqual(originBodies.map(part => part.id), chunks.map(part => part.fileId));
    await assertDenied(); // Cached upstream paths must not bypass the share gates.
  });

  test(`protected ${kind} Telegram download retains full, invalid and wide Range limits`, async t => {
    const { request, origin, originBodies, chunks } = await protectedDownload(t, kind);
    const etag = (await request({ method: 'HEAD' })).headers.get('ETag');
    const full = await request();
    assert.equal(full.status, 422);
    assert.equal(full.headers.get('X-KVault-Download-Error'), 'range-required');
    assert.equal(full.headers.get('X-KVault-Max-Range-End'), '3');
    await full.arrayBuffer();
    for (const range of ['bytes=0-1,4-5', 'bytes=invalid', 'bytes=12-13']) {
      const response = await request({ headers: { Range: range } });
      assert.equal(response.status, 416, range);
      assert.equal(response.headers.get('Content-Range'), 'bytes */12');
      await response.arrayBuffer();
    }
    const stale = await request({ headers: { Range: 'bytes=4-7', 'If-Range': '"stale-version"' } });
    assert.equal(stale.status, 412);
    assert.equal(stale.headers.get('X-KVault-Download-Error'), 'version-changed');
    await stale.arrayBuffer();
    assert.equal(origin.mock.callCount(), 0, 'rejected ranges must not open any upstream body');

    // Both finite wide ranges and open-ended ranges are clamped to one physical
    // chunk, preserving the server's existing contract instead of relaxing it.
    for (const range of ['bytes=0-11', 'bytes=0-']) {
      const before = originBodies.length;
      const response = await request({ headers: { Range: range, 'If-Range': etag } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Range'), 'bytes 0-3/12');
      assert.equal(response.headers.get('Content-Length'), '4');
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 1, 2, 3]);
      assert.equal(originBodies.length, before + 1, 'a wide virtual range must fetch only one chunk');
      assert.equal(originBodies.at(-1).id, chunks[0].fileId);
    }
  });
}


// The deployment gate was healthy, then a per-file D1 query failed. Model that
// actual post-gate race, not a KV-only environment or a schema-migration error.
async function authoritativeReadFixture(t) {
  const { requireOperationalD1 } = await import('../functions/utils/d1-authority.js');
  const env = makeMigratedEnv();
  t.after(() => env._db.close());
  const key = 'r2:authority-read.png';
  const metadata = { storageType: 'r2', r2Key: 'authority-read.png', fileName: 'authority-read.png',
    fileSize: 4, shareSlug: 'authority-read', TimeStamp: Date.UTC(2026, 1, 1) };
  const stale = { value: '', metadata: { ...metadata, fileName: 'stale-kv-name.png' } };
  const calls = { kvMetadata: 0, cache: 0, provider: 0, d1: 0 };
  const databaseId = 'authority-read-fixture';
  const authority = { databaseId, activatedAt: Date.UTC(2026, 1, 1) };
  env._db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES(1,?,?)')
    .run(databaseId, authority.activatedAt);
  env.img_url = {
    async get(id, format) {
      if (id === 'config:d1-authority') return format === 'json' ? authority : JSON.stringify(authority);
      if (id === 'config:d1-migration') return databaseId;
      if (id.startsWith('reccache:')) {
        calls.kvMetadata++;
        return { record: stale, kvKey: key };
      }
      return null;
    },
    async getWithMetadata() { calls.kvMetadata++; return stale; },
    async delete() {},
    async put() {},
  };
  env.R2_BUCKET = {
    async head() { calls.provider++; return { size: 4 }; },
    async get() { calls.provider++; return { size: 4, body: new Blob(['r2!!']).stream() }; },
  };
  env.TG_BOT_TOKEN = '12345:fixture-only';
  env.FILE_URL_SECRET = 'fixture-only-local-signature';
  env.TELEGRAM_METADATA_MODE = 'off';
  await registerFileRecord(env, key, metadata);
  await requireOperationalD1(env);
  const prepare = env.DB.prepare.bind(env.DB);
  let fail = true;
  t.mock.method(env.DB, 'prepare', sql => {
    if (/SELECT \* FROM files WHERE id = \? LIMIT 1/.test(sql)) {
      calls.d1++;
      if (fail) throw new Error('fixture internal database diagnostic');
    }
    return prepare(sql);
  });
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'caches', old);
    else delete globalThis.caches;
    clearTgFilePathMemoryCache();
  });
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match() { calls.cache++; return new Response('edge', { headers: { 'Content-Length': '4' } }); },
    async put() { assert.fail('an existing edge fixture must never be overwritten'); },
  } } });
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    calls.provider++;
    if (new URL(url).pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: 'fixture/signed.bin' } });
    }
    return new Response('tg!!', { headers: { 'Content-Length': '4' } });
  });
  function request(handler, route, id = key, init = {}) {
    return handler({ env, params: { path: id }, request: new Request('https://vault.test/' + route + '/' + id, init) });
  }
  return { env, key, calls, fetch, request, recover() { fail = false; } };
}

test('authoritative D1 lookup failure returns retryable 503 before file GET, HEAD, Range or edge cache', async t => {
  const f = await authoritativeReadFixture(t);
  t.mock.method(console, 'error', () => {});
  for (const init of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=1-2' } }]) {
    const response = await f.request(onRequest, 'file', f.key, init);
    assert.equal(response.status, 503, 'D1 failure is not provider 502 or file not found');
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.equal(response.headers.get('Retry-After'), '30');
    if (init.method === 'HEAD') assert.equal(response.body, null);
    else {
      const message = await response.text();
      assert.match(message, /D1/);
      assert.doesNotMatch(message, /fixture internal/);
    }
  }
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 0, provider: 0, d1: 3 });
  f.recover();
  const missing = await f.request(onRequest, 'file', 'r2:missing-authority-read.png');
  assert.equal(missing.status, 404, 'a genuine D1 miss cannot serve the stale KV or edge fixture');
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 0, provider: 0, d1: 4 });
  const healthy = await f.request(onRequest, 'file');
  assert.equal(healthy.status, 200);
  assert.equal(await healthy.text(), 'edge');
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 1, provider: 0, d1: 5 });
});

test('ordinary file-info distinguishes an authoritative D1 failure from a genuine miss', async t => {
  const f = await authoritativeReadFixture(t);
  const { onRequest: fileInfo } = await import('../functions/api/file-info/[[path]].js');
  t.mock.method(console, 'error', () => {});
  const response = await f.request(fileInfo, 'api/file-info');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '30');
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  const payload = await response.json();
  assert.equal(payload.error, 'D1_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(payload), /fixture internal|stale-kv/);
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 0, provider: 0, d1: 1 });
  f.recover();
  const missing = await f.request(fileInfo, 'api/file-info', 'r2:missing-authority-read.png');
  assert.equal(missing.status, 404);
  const healthy = await f.request(fileInfo, 'api/file-info');
  assert.equal(healthy.status, 200);
  const visible = await healthy.json();
  assert.equal(visible.fileName, 'authority-read.png');
  assert.equal(visible.key, undefined);
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 0, provider: 0, d1: 3 });
});

test('signed-only Telegram links preserve their genuine D1-miss contract but not a failed lookup', async t => {
  const f = await authoritativeReadFixture(t);
  const { createSignedTelegramFileId } = await import('../functions/utils/telegram.js');
  t.mock.method(console, 'error', () => {});
  const signed = await createSignedTelegramFileId({ fileId: 'fixture-signed-only', fileExtension: 'bin',
    fileName: 'fixture-signed-only.bin', fileSize: 4 }, f.env);
  const response = await f.request(onRequest, 'file', signed);
  assert.equal(response.status, 503);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 0, provider: 0, d1: 1 });
  f.recover();
  const healthy = await f.request(onRequest, 'file', signed);
  assert.equal(healthy.status, 200);
  assert.equal(await healthy.text(), 'tg!!');
  assert.equal(f.fetch.mock.callCount(), 2, 'signed metadata-off still resolves and reads Telegram bytes');
  assert.deepEqual(f.calls, { kvMetadata: 0, cache: 0, provider: 2, d1: 2 });
});
