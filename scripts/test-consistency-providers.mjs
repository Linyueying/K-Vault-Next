import assert from 'node:assert/strict';
import test from 'node:test';
import { probeConsistencyObject as probe } from '../functions/utils/data-consistency-providers.js';

const s3 = {
  S3_ENDPOINT: 'https://s3.test/service', S3_BUCKET: 'fixture', S3_REGION: 'us-east-1',
  S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'fixture-local-only',
};
const dav = {
  WEBDAV_BASE_URL: 'https://dav.test/dav', WEBDAV_ROOT_PATH: 'fixtures',
  WEBDAV_USERNAME: 'fixture', WEBDAV_PASSWORD: 'fixture-local-only', WEBDAV_BEARER_TOKEN: 'fixture-bearer',
};
const s3Node = ['https://s3.test/service', 'fixture'];
const davNode = ['https://dav.test/dav', 'fixtures', 'fixture'];
const row = (storage, extra = null, key = 'folder/file.txt', size = 8) => ({
  id: 'fixture-id', storage, storage_key: key, storage_extra: extra === null ? null : JSON.stringify(extra),
  file_size: size, file_name: 'file.txt',
});
const unverified = reason => ({ state: 'unknown', reason });

test('native R2 uses only head: exact locator is present, explicit null is missing, failures are unknown', async () => {
  const input = row('r2');
  const called = [];
  let observation;
  const env = { R2_BUCKET: { async head(key) {
    called.push(key);
    if (observation instanceof Error) throw observation;
    return observation;
  } } };
  observation = { key: input.storage_key, size: 8 };
  assert.deepEqual(await probe({ env, row: input }), { state: 'present' });
  observation = { key: input.storage_key, size: 9 };
  assert.deepEqual(await probe({ env, row: input }), unverified('provider_metadata_unverified'));
  observation = { key: input.storage_key };
  assert.deepEqual(await probe({ env, row: input }), { state: 'present' });
  observation = null;
  assert.deepEqual(await probe({ env, row: input }), { state: 'missing' });
  observation = undefined;
  assert.deepEqual(await probe({ env, row: input }), unverified('provider_metadata_unverified'));
  observation = new Error('private provider details');
  assert.deepEqual(await probe({ env, row: input }), unverified('provider_request_unverified'));
  assert.deepEqual(called, Array(6).fill(input.storage_key));
  assert.deepEqual(await probe({ env: {}, row: input }), unverified('provider_not_configured'));
});

test('R2 abort returns without waiting for a native binding that cannot be cancelled', async () => {
  const controller = new AbortController();
  let calls = 0;
  const env = { R2_BUCKET: { async head() { calls++; return new Promise(() => {}); } } };
  const observation = probe({ env, row: row('r2'), signal: controller.signal });
  controller.abort();
  assert.deepEqual(await observation, unverified('probe_aborted'));
  assert.equal(calls, 1);
  assert.deepEqual(await probe({ env, row: row('r2'), signal: controller.signal }), unverified('probe_aborted'));
  assert.equal(calls, 1, 'already aborted probe launches no new read');
});

test('native binding default deadline stops waiting even without an incoming signal', async () => {
  const keepProcessAlive = setTimeout(() => {}, 5000);
  try {
    const env = { R2_BUCKET: { async head() { return new Promise(() => {}); } } };
    assert.deepEqual(await probe({ env, row: row('r2') }), unverified('probe_timeout'));
  } finally {
    clearTimeout(keepProcessAlive);
  }
});

test('unsupported, stale/missing namespaces, ambiguous locators and malformed metadata never issue network calls', async t => {
  const transport = t.mock.method(globalThis, 'fetch', () => assert.fail('do not probe these locators'));
  for (const mode of ['telegram', 'discord', 'huggingface', 'github', 'kv', 'bad']) {
    assert.deepEqual(await probe({ env: { ...s3, ...dav }, row: row(mode) }), unverified('provider_unsupported'));
  }
  assert.deepEqual(await probe({ env: s3, row: row('s3', null, null) }), unverified('locator_unverified'));
  assert.deepEqual(await probe({
    env: { ...s3, ALLOW_UNVERIFIED_LEGACY_PURGE: 'true' },
    row: row('s3'),
  }), unverified('provider_node_unverified'));
  assert.deepEqual(await probe({
    env: s3, row: row('s3', { storageNode: ['https://alternate.test/service', 'fixture'] }),
  }), unverified('provider_node_unverified'));
  assert.deepEqual(await probe({
    env: dav, row: { ...row('webdav'), storage_extra: '{"incomplete":' },
  }), unverified('provider_node_unverified'));
  assert.deepEqual(await probe({
    env: s3, row: row('s3', { storageNode: s3Node }, '<invalid key>'),
  }), unverified('provider_configuration_unverified'));
  assert.deepEqual(await probe({
    env: dav, row: row('webdav', { storageNode: davNode, webdavEtag: 'W/"weak-etag"' }),
  }), unverified('provider_metadata_unverified'));
  assert.equal(transport.mock.callCount(), 0);
});

test('S3 uses a signed single HEAD and only trustworthy absence or positive metadata', async t => {
  let reply;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    assert.equal(req.method, 'HEAD');
    assert.equal(req.redirect, 'manual');
    assert.equal(req.body, null);
    assert.match(req.headers.get('Authorization'), /^AWS4-HMAC-SHA256 Credential=fixture\//);
    assert.ok(req.signal);
    return reply();
  });
  const check = async (status, headers, expected, versionId) => {
    reply = () => new Response(null, { status, headers });
    const extra = { storageNode: s3Node, ...(versionId ? { s3VersionId: versionId } : {}) };
    const count = requests.length;
    assert.deepEqual(await probe({ env: s3, row: row('s3', extra) }), expected);
    assert.equal(requests.length, count + 1, 'no follow, alternate credentials or retry');
    const url = new URL(requests.at(-1).url);
    assert.equal(url.origin + url.pathname, 'https://s3.test/service/fixture/folder/file.txt');
    assert.equal(url.searchParams.get('versionId'), versionId ?? null);
  };
  const body = { 'content-length': '8', etag: '"fixture-object"' };
  const explicitMissing = { 'x-amz-error-code': 'NoSuchKey', 'x-amz-request-id': 'fixture-request' };
  await check(200, body, { state: 'present' });
  await check(200, { ...body, 'x-amz-version-id': 'fixture-version' }, { state: 'present' }, 'fixture-version');
  await check(200, body, unverified('provider_version_unverified'), 'fixture-version');
  await check(200, { ...body, 'content-length': '9' }, unverified('provider_metadata_unverified'));
  await check(404, explicitMissing, { state: 'missing' });
  await check(404, explicitMissing, unverified('provider_absence_unverified'), 'fixture-version');
  await check(404, { ...explicitMissing, 'x-amz-error-code': 'NoSuchVersion' }, unverified('provider_absence_unverified'), 'fixture-version');
  await check(404, { ...explicitMissing, 'x-amz-error-code': 'NoSuchBucket' }, unverified('provider_absence_unverified'));
  await check(404, { ...explicitMissing, 'x-amz-delete-marker': 'true' }, unverified('provider_version_unverified'));
  await check(404, {}, unverified('provider_absence_unverified'));
  await check(404, { 'x-amz-error-code': 'NoSuchKey' }, unverified('provider_absence_unverified'));
  await check(403, explicitMissing, unverified('provider_access_denied'));
  await check(429, {}, unverified('provider_throttled'));
  await check(503, {}, unverified('provider_unavailable'));
  await check(307, { Location: 'https://alternate.test/filter' }, unverified('provider_redirect'));
});

test('WebDAV only verifies matching HEAD ETag and size; no credentials or fallback on redirected or masked response', async t => {
  let reply;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    assert.equal(req.url, 'https://dav.test/dav/fixtures/folder/file.txt');
    assert.equal(req.method, 'HEAD');
    assert.equal(req.headers.get('Authorization'), 'Bearer fixture-bearer');
    assert.equal(req.redirect, 'manual');
    assert.equal(req.body, null);
    return reply();
  });
  const input = row('webdav', { storageNode: davNode, webdavEtag: '"fixture-etag"' });
  const check = async (status, headers, expected) => {
    const count = requests.length;
    reply = () => new Response(null, { status, headers });
    assert.deepEqual(await probe({ env: dav, row: input }), expected);
    assert.equal(requests.length, count + 1, 'do not follow or try new credentials');
  };
  await check(200, { 'content-length': '8', etag: '"fixture-etag"' }, { state: 'present' });
  await check(200, { 'content-length': '0', etag: '"fixture-etag"' }, unverified('provider_metadata_unverified'));
  await check(200, { 'content-length': '8', etag: '"new-generation"' }, unverified('provider_metadata_unverified'));
  await check(200, { 'content-length': '8' }, unverified('provider_metadata_unverified'));
  await check(401, {}, unverified('provider_access_denied'));
  await check(404, { DAV: '1, 2' }, unverified('provider_absence_unverified'));
  await check(302, { Location: 'https://alternate.test/filter' }, unverified('provider_redirect'));
});

test('HTTP diagnostic abort bounds observation without issuing a retry', async t => {
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    calls++;
    const aborted = new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
    controller.abort();
    return aborted;
  });
  const result = await probe({
    env: dav, row: row('webdav', { storageNode: davNode, webdavEtag: '"fixture-etag"' }), signal: controller.signal,
  });
  assert.deepEqual(result, unverified('probe_aborted'));
  assert.equal(calls, 1);
});

test('discard a nonconforming HEAD body without consuming bytes', async t => {
  let reads = 0;
  let cancels = 0;
  t.mock.method(globalThis, 'fetch', (_input, init) => {
    assert.equal(init.method, 'HEAD');
    return new Response(new ReadableStream({
      pull(controller) { reads++; controller.close(); },
      cancel() { cancels++; },
    }, { highWaterMark: 0 }), { headers: { 'content-length': '8', etag: '"fixture-etag"' } });
  });
  assert.deepEqual(await probe({ env: s3, row: row('s3', { storageNode: s3Node }) }), { state: 'present' });
  assert.deepEqual(await probe({
    env: dav, row: row('webdav', { storageNode: davNode, webdavEtag: '"fixture-etag"' }),
  }), { state: 'present' });
  assert.equal(reads, 0);
  assert.equal(cancels, 2);
});
