import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest } from '../functions/file/[[path]].js';
import { BYTE_CACHE_MAX_BYTES } from '../functions/utils/byte-cache.js';
import { registerFileRecord } from '../functions/utils/file-record.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { uploadToGitHub } from '../functions/utils/github.js';
import { STORAGE_CAPABILITIES, STORAGE_MODES } from '../functions/utils/storage-capabilities.js';

// Exercise the public entry and the real adapter. D1+KV use migrated
// in-memory records and a synthetic binding; provider responses are local mocks. Keep specialized R2 and Telegram cases in
// their separate suites as well, especially Telegram virtual multipart.
const file = 'report.txt';
const bytes = '0123456789';
const updatedAt = Date.UTC(2025, 1, 3);
const cases = [
  {
    store: 'telegram', key: 'provider-contract-tg.txt', fields: { telegramFileId: 'provider-contract-tg' },
    env: { TG_BOT_TOKEN: '123456:fixture', CUSTOM_BOT_API_URL: 'https://telegram.test' },
    metadataUrl: 'https://telegram.test/bot123456:fixture/getFile?file_id=provider-contract-tg',
    metadataResult: { ok: true, result: { file_id: 'provider-contract-tg', file_path: file } },
    objectUrl: 'https://telegram.test/file/bot123456:fixture/' + file,
  },
  {
    store: 'r2', key: 'r2:' + file, fields: { r2Key: file }, env: {},
  },
  {
    store: 's3', key: 's3:' + file, fields: { s3Key: file },
    env: { S3_ENDPOINT: 'https://s3.test', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'local', S3_SECRET_ACCESS_KEY: 'local' },
    objectUrl: 'https://s3.test/fixture/' + file,
  },
  {
    store: 'discord', key: 'discord:' + file,
    fields: { discordChannelId: '10', discordMessageId: '20' }, env: { DISCORD_BOT_TOKEN: 'fixture' },
    metadataUrl: 'https://discord.com/api/v10/channels/10/messages/20',
    objectUrl: 'https://attachments.test/' + file,
  },
  {
    store: 'huggingface', key: 'hf:' + file, fields: { hfPath: file }, env: { HF_REPO: 'local/fixture' },
    objectUrl: 'https://huggingface.co/datasets/local/fixture/resolve/main/' + file,
  },
  {
    store: 'webdav', key: 'webdav:' + file, fields: { webdavPath: file },
    env: { WEBDAV_BASE_URL: 'https://dav.test/files', WEBDAV_BEARER_TOKEN: 'fixture' },
    objectUrl: 'https://dav.test/files/' + file,
  },
  {
    store: 'github', key: 'github:' + file, fields: { githubPath: file, githubMode: 'contents' },
    env: { GITHUB_API_BASE: 'https://git.test', GITHUB_REPO: 'local/fixture', GITHUB_TOKEN: 'fixture' },
    objectUrl: 'https://git.test/repos/local/fixture/contents/' + file,
  },
];

test('the common adapter suite covers all seven advertised backends', () => {
  assert.deepEqual(cases.map(c => c.store), STORAGE_MODES);
});

// The normal physical readers must consume the route's located D1 record.
// Keep the earlier compatibility-route cases while the migration is supported.
for (const [c, authoritative] of cases.flatMap(c => c.store === 'telegram' ? [[c, false]] : [[c, false], [c, true]])) {
  test(c.store + (authoritative ? ' D1+KV' : '') + ': public route serves named bytes, metadata, and a bounded Range', async t => {
    const metadata = { storageType: c.store, fileName: file, fileSize: bytes.length, updatedAt,
      ...(authoritative && { TimeStamp: updatedAt }), ...c.fields };
    let legacyReads = 0;
    const env = { ...c.env, img_url: {
      async get(key) {
        return authoritative && key === 'config:d1-authority' ? { databaseId: 'ordinary-provider-fixture' } : null;
      },
      async put() {},
      async getWithMetadata(key) {
        legacyReads++;
        return !authoritative && key === c.key ? { value: '', metadata } : { value: null, metadata: null };
      },
    } };
    if (authoritative) {
      Object.assign(env, makeMigratedEnv());
      t.after(() => env._db.close());
      env._db.exec("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'ordinary-provider-fixture','{}',1)");
      await requireOperationalD1(env);
      assert.equal((await registerFileRecord(env, c.key, metadata)).ok, true);
    }
    const serve = (method = 'GET', headers = {}, query = '') => onRequest({
      request: new Request('https://vault.test/file/' + c.key + query, { method, headers }),
      params: { path: c.key }, env,
    });

    const reads = [];
    let honorRange = true;
    if (c.store === 'r2') env.R2_BUCKET = {
      async head(key) {
        assert.equal(key, file);
        reads.push(['HEAD', null]);
        return { size: bytes.length };
      },
      async get(key, options) {
        assert.equal(key, file);
        const range = options?.range;
        if (range) assert.deepEqual(range, { offset: 2, length: 4 });
        reads.push(['GET', range ? 'bytes=2-5' : null]);
        return { size: bytes.length, body: new Blob([range ? bytes.slice(2, 6) : bytes]).stream() };
      },
    };
    const fetchMock = t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
      const req = new Request(input, init);
      if (c.metadataUrl && req.url === c.metadataUrl) {
        return Response.json(c.metadataResult || { attachments: [{ url: c.objectUrl, filename: file, size: bytes.length }] });
      }
      assert.equal(req.url, c.objectUrl);
      const range = req.headers.get('Range');
      reads.push([req.method, range]);
      assert.ok(range === null || range === 'bytes=2-5');
      const partial = range && honorRange;
      const body = partial ? bytes.slice(2, 6) : bytes;
      return new Response(req.method === 'HEAD' ? null : body, { status: partial ? 206 : 200, headers: {
        'Content-Length': String(body.length), ...(partial ? { 'Content-Range': 'bytes 2-5/10' } : {}),
      } });
    });

    const full = await serve('GET', {}, '?dl=1');
    assert.equal(full.status, 200);
    assert.match(full.headers.get('Content-Disposition'), /^attachment; filename="report\.txt"/);
    assert.equal(full.headers.get('Content-Length'), '10');
    assert.equal(full.headers.get('Content-Type'), 'text/plain');
    assert.equal(full.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(full.headers.get('Last-Modified'), new Date(updatedAt).toUTCString());
    const tag = full.headers.get('ETag');
    assert.match(tag, /^"[0-9a-f]{16}"$/);
    assert.equal(await full.text(), bytes);
    assert.deepEqual(reads, [['GET', null]]);

    const partial = await serve('GET', { Range: 'bytes=2-5', 'If-Range': tag });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 2-5/10');
    assert.equal(partial.headers.get('Content-Length'), '4');
    assert.match(partial.headers.get('Content-Disposition'), /^inline;/);
    assert.equal(await partial.text(), '2345');
    assert.deepEqual(reads.at(-1), ['GET', 'bytes=2-5']);

    const head = await serve('HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('Content-Length'), '10');
    assert.equal(head.headers.get('ETag'), tag);
    // GitHub Contents provides a GET body; the outer route still strips it for HEAD.
    if (c.store !== 'github') assert.deepEqual(reads.at(-1), ['HEAD', null]);

    const before = fetchMock.mock.callCount();
    const beforeReads = reads.length;
    const unchanged = await serve('GET', { 'If-None-Match': tag });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body, null);
    assert.equal(unchanged.headers.get('ETag'), tag);
    assert.equal(fetchMock.mock.callCount(), before, '304 makes no provider request');
    assert.equal(reads.length, beforeReads, '304 also avoids native R2 reads');

    if (STORAGE_CAPABILITIES[c.store].downloadRange.startsWith('upstream')) {
      honorRange = false;
      const fallback = await serve('GET', { Range: 'bytes=2-5' });
      assert.equal(fallback.status, 200, 'upstream 200 is not a fabricated 206');
      assert.equal(fallback.headers.get('Content-Range'), null);
      assert.equal(await fallback.text(), bytes);
      assert.deepEqual(reads.at(-1), ['GET', 'bytes=2-5']);
    }
    if (authoritative) assert.equal(legacyReads, 0, 'ordinary D1 provider reads never query a legacy file record');
  });
}

test('ordinary S3 D1+KV: normal resume selects the complete replacement when the application validator changed', async t => {
  const key = 's3:normal-resume.bin';
  const oldBytes = '0123456789';
  const newBytes = 'ABCDEFGHIJ';
  const objects = new Map([['first.bin', oldBytes], ['second.bin', newBytes]]);
  const provider = [];
  let fileReads = 0;
  let legacyReads = 0;
  const env = {
    ...makeMigratedEnv(), S3_ENDPOINT: 'https://s3.test', S3_BUCKET: 'fixture',
    S3_ACCESS_KEY_ID: 'local-fixture', S3_SECRET_ACCESS_KEY: 'local-fixture',
    img_url: {
      async get(key) { return key === 'config:d1-authority' ? { databaseId: 'ordinary-s3-resume' } : null; },
      async put() {},
      async getWithMetadata() { legacyReads++; return { value: null, metadata: null }; },
    },
  };
  t.after(() => env._db.close());
  env._db.exec("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'ordinary-s3-resume','{}',1)");
  await requireOperationalD1(env);
  const register = async (object, version) => {
    const timestamp = updatedAt + version * 2000;
    assert.equal((await registerFileRecord(env, key, {
      storageType: 's3', s3Key: object, fileName: 'normal-resume.bin', fileSize: oldBytes.length,
      TimeStamp: timestamp, updatedAt: timestamp, contentVersion: 'normal-fixture-' + version,
    })).ok, true);
  };
  await register('first.bin', 1);
  const originalPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    if (/^\s*SELECT\s+\*\s+FROM\s+files\s+WHERE\s+id\s*=\s*\?/i.test(sql)) fileReads++;
    return originalPrepare(sql);
  };
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const req = new Request(input, init);
    assert.ok(req.url.startsWith('https://s3.test/fixture/'), 'only the local synthetic S3 origin');
    const object = req.url.slice('https://s3.test/fixture/'.length);
    const content = objects.get(object);
    assert.ok(content);
    const range = req.headers.get('Range');
    assert.equal(req.headers.get('If-Range'), null, 'origin does not know the application validator');
    provider.push([req.method, object, range]);
    const headers = { 'ETag': '"origin-' + object + '"', 'Last-Modified': new Date(0).toUTCString() };
    if (req.method === 'HEAD') {
      assert.equal(range, null);
      return new Response(null, { headers: { ...headers, 'Content-Length': String(content.length) } });
    }
    assert.equal(req.method, 'GET');
    if (range) {
      assert.equal(range, 'bytes=4-');
      const body = content.slice(4);
      return new Response(body, { status: 206, headers: { ...headers,
        'Content-Range': 'bytes 4-9/10', 'Content-Length': String(body.length) } });
    }
    return new Response(content, { headers: { ...headers, 'Content-Length': String(content.length) } });
  });
  const read = async (method, headers, expectedCall) => {
    const before = [fileReads, legacyReads, provider.length];
    const response = await onRequest({
      request: new Request('https://vault.test/file/' + key, { method, headers }),
      params: { path: key }, env,
    });
    assert.deepEqual([fileReads - before[0], legacyReads - before[1], provider.length - before[2]], [1, 0, 1],
      'one file metadata SELECT, no old KV file record, one provider request');
    assert.deepEqual(provider.at(-1), expectedCall);
    return response;
  };
  const full = async (response, bytes, tag) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Range'), null);
    assert.equal(response.headers.get('Content-Length'), String(bytes.length));
    if (tag) assert.equal(response.headers.get('ETag'), tag);
    assert.equal(await response.text(), bytes);
  };
  const partial = async (response, bytes, tag) => {
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 4-9/10');
    assert.equal(response.headers.get('Content-Length'), '6');
    assert.equal(response.headers.get('ETag'), tag);
    assert.equal(await response.text(), bytes.slice(4));
  };
  const range = { Range: 'bytes=4-' };
  const first = await read('GET', {}, ['GET', 'first.bin', null]);
  const oldTag = first.headers.get('ETag');
  const oldDate = first.headers.get('Last-Modified');
  assert.match(oldTag, /^"[0-9a-f]{16}"$/);  // The provider's distinct validator was not forwarded.
  assert.equal(oldDate, new Date(updatedAt + 2000).toUTCString());
  await full(first, oldBytes, oldTag);
  await partial(await read('GET', { ...range, 'If-Range': oldTag }, ['GET', 'first.bin', 'bytes=4-']), oldBytes, oldTag);

  // A confirmed normal metadata replacement moves the stable logical file to a new object.
  await register('second.bin', 2);
  const head = await read('HEAD', range, ['HEAD', 'second.bin', null]);
  const newTag = head.headers.get('ETag');
  const newDate = head.headers.get('Last-Modified');
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('Content-Length'), '10');
  assert.equal(head.headers.get('Content-Range'), null);
  assert.notEqual(newTag, oldTag);
  assert.equal(newDate, new Date(updatedAt + 4000).toUTCString());
  for (const validator of [oldTag, oldDate, 'W/' + newTag]) {
    await full(await read('GET', { ...range, 'If-Range': validator }, ['GET', 'second.bin', null]), newBytes, newTag);
  }
  for (const headers of [range, { ...range, 'If-Range': newTag }, { ...range, 'If-Range': newDate }]) {
    await partial(await read('GET', headers, ['GET', 'second.bin', 'bytes=4-']), newBytes, newTag);
  }
  await full(await read('GET', {}, ['GET', 'second.bin', null]), newBytes, newTag);
});

function ordinaryTelegramRequest(key, size, init, rangeSetting) {
  const metadata = { storageType: 'telegram', fileName: key, fileSize: size, updatedAt, telegramFileId: key };
  const env = { TG_BOT_TOKEN: 'fixture', TG_FILE_RANGE: rangeSetting, img_url: {
    async getWithMetadata() { return { value: '', metadata }; },
    async get(id) { return id === 'tgpath:' + key ? key : null; },
  } };
  return onRequest({ env, params: { path: key }, request: new Request('https://vault.test/file/' + key, init) });
}

test('ordinary Telegram: HEAD advertises only supported ranges and explicit GET ranges still reach the origin', async t => {
  const key = 'ordinary-ranges.bin';
  let advertised;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'HEAD') return new Response(null, { headers: {
      'Content-Length': String(bytes.length), ...(advertised && { 'Accept-Ranges': advertised }),
    } });
    assert.equal(init.headers.get('Range'), 'bytes=2-5');
    return new Response(bytes.slice(2, 6), { status: 206, headers: { 'Content-Range': 'bytes 2-5/10' } });
  });
  for (const [origin, setting, expected] of [
    [null, undefined, null], ['Bytes', undefined, 'bytes'], [null, '1', 'bytes'], ['none', '1', 'none'],
  ]) {
    advertised = origin;
    const head = await ordinaryTelegramRequest(key, bytes.length, { method: 'HEAD' }, setting);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Accept-Ranges'), expected);
  }
  const response = await ordinaryTelegramRequest(key, bytes.length, { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-5/10');
  assert.equal(await response.text(), '2345');
});

test('ordinary Telegram: a large identity GET keeps the original fixed-length body', async t => {
  const size = BYTE_CACHE_MAX_BYTES + 1;
  const upstream = new Response(new Uint8Array(size).fill(23), {
    headers: { 'Content-Length': String(size), 'Content-Encoding': 'identity' },
  });
  t.mock.method(globalThis, 'fetch', async () => upstream);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: class {
    constructor() { assert.fail('large Telegram GET should not be piped through FixedLengthStream'); }
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'FixedLengthStream', original);
    else delete globalThis.FixedLengthStream;
  });
  const response = await ordinaryTelegramRequest('ordinary-large.bin', size);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Length'), String(size));
  assert.equal(response.headers.get('X-KVault-Byte-Cache'), 'BYPASS');
  assert.equal(response.body, upstream.body);
  assert.equal((await response.arrayBuffer()).byteLength, size);
});

test('ordinary Telegram: a resume with an old validator reads the complete new version', async t => {
  const key = 'report-versioned.txt';
  const versions = { first: 'abcd', second: 'WXYZ' };
  const metadata = { storageType: 'telegram', fileName: key, fileSize: 4, updatedAt, telegramFileId: 'first' };
  const env = { TG_BOT_TOKEN: 'fixture', img_url: {
    async getWithMetadata(id) { return id === key ? { value: '', metadata } : { value: null, metadata: null }; },
    async get(id) { return id === 'tgpath:' + metadata.telegramFileId ? metadata.telegramFileId : null; },
  } };
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const version = new URL(url).pathname.split('/').pop();
    const content = versions[version];
    assert.ok(content);
    const outgoing = new Headers(init.headers);
    assert.equal(outgoing.get('If-Range'), null, 'the local validator is not Telegram’s validator');
    const range = outgoing.get('Range');
    assert.ok(!range || range === 'bytes=2-3');
    reads.push([version, range]);
    return range ? new Response(content.slice(2), { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' } })
      : new Response(content, { headers: { 'Content-Length': '4' } });
  });
  const read = (headers = {}) => onRequest({
    request: new Request('https://vault.test/file/' + key, { headers }), params: { path: key }, env,
  });

  const first = await read();
  assert.equal(await first.text(), 'abcd');
  const oldTag = first.headers.get('ETag');
  const oldDate = first.headers.get('Last-Modified');
  assert.ok(oldTag && oldDate);
  metadata.telegramFileId = 'second';
  metadata.updatedAt += 1000;
  const range = { Range: 'bytes=2-3' };
  const changed = await read({ ...range, 'If-Range': oldTag });
  assert.equal(changed.status, 200);
  assert.equal(changed.headers.get('Content-Range'), null);
  assert.equal(await changed.text(), 'WXYZ');
  const newTag = changed.headers.get('ETag');
  assert.ok(newTag && newTag !== oldTag);
  for (const validator of [oldDate, 'W/' + newTag]) {
    const response = await read({ ...range, 'If-Range': validator });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'WXYZ');
  }
  for (const headers of [range, { ...range, 'If-Range': newTag }, { ...range, 'If-Range': changed.headers.get('Last-Modified') }]) {
    const response = await read(headers);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 2-3/4');
    assert.equal(await response.text(), 'YZ');
  }
  assert.deepEqual(reads, [['first', null], ['second', null], ['second', null], ['second', null],
    ...Array(3).fill(['second', 'bytes=2-3'])]);
});

test('WebDAV GET: a first terminal error is cancelled, but a failure after auth fallback still supplies the diagnostic', async t => {
  const c = cases.find(row => row.store === 'webdav');
  const metadata = { storageType: c.store, fileName: file, fileSize: bytes.length, updatedAt, ...c.fields };
  const env = { ...c.env, WEBDAV_USERNAME: 'fixture', WEBDAV_PASSWORD: 'fixture', img_url: {
    async getWithMetadata(key) { return key === c.key ? { value: '', metadata } : { value: null, metadata: null }; },
  } };
  const serve = () => onRequest({
    request: new Request('https://vault.test/file/' + c.key), params: { path: c.key }, env,
  });
  const auth = [];
  let serveError;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.url, c.objectUrl);
    assert.equal(req.method, 'GET');
    auth.push(req.headers.get('Authorization')?.split(' ')[0] || 'none');
    return serveError();
  });
  for (const status of [429, 500, 502]) {
    auth.length = 0;
    let pulls = 0, cancels = 0;
    serveError = () => new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(new TextEncoder().encode('Too many subrequests'));
        controller.close();
      },
      cancel() { cancels++; },
    }, { highWaterMark: 0 }), { status });
    const response = await serve();
    assert.equal(response.status, 502);
    assert.equal(await response.text(), 'File proxy error');
    assert.equal(response.headers.get('Retry-After'), null);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.deepEqual(auth, ['Bearer']);
    assert.equal(pulls, 0, 'do not drain an unused terminal error body');
    assert.equal(cancels, 1);
  }

  auth.length = 0;
  serveError = () => auth.length === 1
    ? new Response('not authorized', { status: 401 })
    : new Response('Too many subrequests', { status: 500 });
  const budget = await serve();
  assert.equal(budget.status, 503);
  assert.equal(await budget.text(), 'Worker request budget exhausted');
  assert.equal(budget.headers.get('Retry-After'), '2');
  assert.match(budget.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(auth, ['Bearer', 'Basic']);
});


for (const tag of ['', 'configured-release']) {
  test('GitHub legacy file GET and HEAD cannot create a missing ' + (tag || 'latest release'), async t => {
    const key = 'github:legacy.bin';
    const metadata = { storageType: 'github', githubMode: 'releases', githubAssetName: 'legacy.bin',
      fileName: 'legacy.bin', fileSize: 4 };
    const env = { GITHUB_API_BASE: 'https://github.fixture.invalid', GITHUB_REPO: 'fixture/repo',
      GITHUB_TOKEN: 'fixture', GITHUB_RELEASE_TAG: tag, img_url: {
        async getWithMetadata(id) { return id === key ? { value: '', metadata } : { value: null, metadata: null }; },
      } };
    const lookup = '/repos/fixture/repo/releases/' + (tag ? 'tags/' + tag : 'latest');
    const listed = '/repos/fixture/repo/releases/77/assets';
    const binary = '/repos/fixture/repo/releases/assets/88';
    const calls = [];
    let status;
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      const req = new Request(url, init);
      const path = new URL(req.url).pathname;
      calls.push([req.method, path]);
      assert.equal(new URL(req.url).origin, env.GITHUB_API_BASE);
      assert.equal(req.headers.get('Authorization'), 'Bearer fixture');
      if (path === lookup) return status === 200
        ? Response.json({ id: 77 }) : new Response('fixture upstream fault', { status });
      // Model the old write path without creating anything outside the test.
      if (req.method === 'POST') return Response.json({ id: 77 });
      if (path === listed) return Response.json(status === 200 ? [{ id: 88, name: 'legacy.bin', size: 4 }] : []);
      if (path === binary) {
        assert.equal(req.headers.get('Accept'), 'application/octet-stream');
        return new Response('abcd', { headers: { 'Content-Length': '4' } });
      }
      assert.fail('unexpected fixture path: ' + path);
    });
    for (const method of ['GET', 'HEAD']) {
      for (status of [404, 200, 401, 403, 503]) {
        calls.length = 0;
        const response = await onRequest({
          request: new Request('https://vault.test/file/' + key, { method }), params: { path: key }, env,
        });
        assert.equal(response.status, status === 200 || status === 404 ? status : 502);
        if (method === 'HEAD') assert.equal(response.body, null);
        else if (status === 200) assert.equal(await response.text(), 'abcd');
        else if (status !== 404) assert.equal(await response.text(), 'File proxy error');
        assert.deepEqual(calls, status === 200 ? [['GET', lookup], ['GET', listed], ['GET', binary]]
          : [['GET', lookup]], 'only successful lookup may open an asset; reads never create a release');
      }
    }
    // A recorded release ID must still resolve its own asset without consulting the latest tag.
    metadata.githubReleaseId = 77;
    status = 200;
    calls.length = 0;
    const direct = await onRequest({
      request: new Request('https://vault.test/file/' + key), params: { path: key }, env,
    });
    assert.equal(await direct.text(), 'abcd');
    assert.deepEqual(calls, [['GET', listed], ['GET', binary]]);
  });
}

test('GitHub upload may still create its configured release before writing a new asset', async t => {
  const origin = 'https://github.fixture.invalid';
  const env = { GITHUB_API_BASE: origin, GITHUB_REPO: 'fixture/repo', GITHUB_TOKEN: 'fixture',
    GITHUB_RELEASE_TAG: 'upload-release' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    assert.equal(url.origin, origin);
    calls.push([req.method, url.pathname]);
    if (url.pathname.endsWith('/tags/upload-release')) return new Response(null, { status: 404 });
    if (url.pathname.endsWith('/repos/fixture/repo/releases')) {
      assert.equal(req.method, 'POST');
      assert.equal((await req.json()).tag_name, 'upload-release');
      return Response.json({ id: 99, upload_url: origin + '/fixture-upload{?name}' });
    }
    if (url.pathname.endsWith('/releases/99/assets')) return Response.json([]);
    assert.equal(url.pathname, '/fixture-upload');
    assert.equal(url.searchParams.get('name'), 'new.bin');
    assert.equal(req.method, 'POST');
    assert.equal(await req.text(), 'test');
    return Response.json({ id: 102, name: 'new.bin' });
  });
  const result = await uploadToGitHub(new TextEncoder().encode('test').buffer, 'new.bin', 'new.bin', 'application/octet-stream', env);
  assert.equal(result.metadata.githubReleaseId, 99);
  assert.equal(result.metadata.githubAssetId, 102);
  assert.deepEqual(calls, [
    ['GET', '/repos/fixture/repo/releases/tags/upload-release'],
    ['POST', '/repos/fixture/repo/releases'],
    ['GET', '/repos/fixture/repo/releases/99/assets'],
    ['POST', '/fixture-upload'],
  ]);
});
