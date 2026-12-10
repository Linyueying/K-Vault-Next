import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { VALID_STORAGES } from '../functions/utils/api-token.js';
import { PROVIDERS, QA_FOLDER, STARTER_PROVIDERS, readLiveOptions, runProviderSmoke, validateLiveToken } from './verify/provider-integration.mjs';

const origin = 'https://kvault-qa-provider.pages.dev';
const token = 'kvault_fixturetoken_fixture-secret-never-use-live';
const opts = {
  KVAULT_QA_ORIGIN: origin,
  KVAULT_QA_ALLOWED_ORIGIN: origin,
  KVAULT_QA_TOKEN: token,
  KVAULT_QA_PROVIDER_ACK: 'dedicated-test-bindings-confirmed',
  KVAULT_QA_PRIOR_FIXTURES: 'accounted-for',
};
const now = 1743450123000;
const makeTokenInfo = (patch = {}, policies = {}) => ({
  data: { token: {
    enabled: true, scopes: ['read', 'upload'], expiresAt: now + 3600000,
    policies: { folderPrefix: QA_FOLDER, allowedStorages: ['r2'], maxFileSize: 4096,
      allowedMimeTypes: ['application/octet-stream'], ...policies },
    ...patch,
  } },
});

test('provider inventory follows the seven product modes without marking unimplemented rows as covered', () => {
  assert.deepEqual(Object.keys(PROVIDERS).sort(), [...VALID_STORAGES].sort());
  assert.deepEqual([...STARTER_PROVIDERS].sort(), ['r2', 's3', 'telegram']);
  assert.equal(Object.values(PROVIDERS).filter(value => value === null).length, 4);
});

test('both live tiers require exact canonical test origin, explicit isolation and prior accounting', () => {
  for (const tier of ['scheduled', 'release']) {
    assert.deepEqual(readLiveOptions(opts, tier, 'r2'), { origin, provider: 'r2', token, tier });
  }
  for (const key of Object.keys(opts)) {
    assert.throws(() => readLiveOptions({ ...opts, [key]: undefined }, 'release', 'r2'));
  }
  for (const candidate of [
    'http://kvault-qa-provider.pages.dev', origin + '/', origin + '?x=1', 'https://www.example.com',
    'https://kvault-qa-provider.pages.dev@www.example.com', 'https://preview.kvault-qa-provider.pages.dev',
  ]) {
    assert.throws(() => readLiveOptions({ ...opts, KVAULT_QA_ORIGIN: candidate, KVAULT_QA_ALLOWED_ORIGIN: candidate }, 'release', 'r2'));
  }
  assert.throws(() => readLiveOptions(opts, 'unit', 'r2'));
  assert.throws(() => readLiveOptions(opts, 'release', 'github'));
});

test('CLI refuses to run without inputs, and does not echo its token or upstream details', () => {
  const script = fileURLToPath(new URL('./verify/provider-integration.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--tier', 'scheduled', '--provider', 'r2'], {
    env: { PATH: process.env.PATH, KVAULT_QA_TOKEN: token }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Verify isolation before enabling live smoke/);
  assert.equal(result.stdout, '');
  assert.ok(!result.stderr.includes(token));
});

test('live token is short-lived, limited to selected provider/folder/MIME/size and cannot delete or share', () => {
  assert.doesNotThrow(() => validateLiveToken(makeTokenInfo(), 'r2', now));
  for (const patch of [
    { enabled: false }, { expiresAt: null }, { expiresAt: now - 1 }, { expiresAt: now + 8 * 86_400_000 },
    { scopes: ['upload'] }, { scopes: ['upload', 'read', 'delete'] }, { scopes: ['upload', 'read', 'share'] },
  ]) {
    assert.throws(() => validateLiveToken(makeTokenInfo(patch), 'r2', now));
  }
  for (const policy of [
    { folderPrefix: 'elsewhere' }, { maxFileSize: 4097 }, { maxFileSize: null },
    { allowedStorages: null }, { allowedStorages: ['r2', 's3'] },
    { allowedMimeTypes: ['application/octet-stream', 'image/jpeg'] },
  ]) {
    assert.throws(() => validateLiveToken(makeTokenInfo({}, policy), 'r2', now));
  }
  assert.throws(() => validateLiveToken(makeTokenInfo(), 's3', now));
});

function rehearsal({ capabilities = ['r2'], tokenPatch = {}, receiptPatch = {}, listPatch = {}, downloaded, redirectAt, uploadStatus } = {}) {
  const calls = [];
  let folder;
  let file;
  let bytes;
  async function request(url, opts) {
    const target = new URL(url);
    const path = target.pathname;
    calls.push([path, opts.method ?? 'GET']);
    assert.equal(target.origin, origin);
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers.Authorization, 'Bearer ' + token);
    if (path === redirectAt) return new Response(null, { status: 307, headers: { Location: 'https://unrelated.example/' } });
    switch (path) {
      case '/api/v1/capabilities': return Response.json({ data: { storages: capabilities } });
      case '/api/v1/me': return Response.json(makeTokenInfo({ expiresAt: Date.now() + 600_000, ...tokenPatch }));
      case '/api/v1/upload': {
        if (uploadStatus) return new Response('do not log this upstream failure', { status: uploadStatus });
        assert.equal(opts.method, 'POST');
        assert.equal(opts.body.get('storage'), 'r2');
        const body = opts.body.get('file');
        bytes = Buffer.from(await body.arrayBuffer());
        folder = opts.body.get('folderPath');
        assert.match(folder, /^kvault-provider-qa\/[a-f0-9-]{36}$/);
        file = { id: 'r2:disposable-object', name: body.name, size: body.size, storage: 'r2' };
        return Response.json({ success: true, file, ...receiptPatch });
      }
      case '/api/v1/files':
        assert.equal(target.searchParams.get('folderPath'), folder);
        return Response.json({ files: [{ ...file, folderPath: folder, ...listPatch }] });
      case '/api/v1/file/r2%3Adisposable-object':
        assert.notEqual(opts.method, 'DELETE', 'live runner must never delete a file');
        return new Response(downloaded ?? bytes);
      default:
        assert.fail('Unexpected route to provider smoke.');
    }
  }
  return { calls, run: () => runProviderSmoke({ origin, token, request, provider: 'r2' }), getBytes: () => bytes };
}

test('live runner verifies index and SHA on its own fixture then reports pending reconciliation, not provider acceptance', async () => {
  const { run, calls, getBytes } = rehearsal();
  const result = await run();
  assert.equal(result.result, 'app-roundtrip-awaiting-provider-reconciliation');
  assert.equal(result.bytes, getBytes().length);
  assert.equal(result.sha256, createHash('sha256').update(getBytes()).digest('hex'));
  assert.deepEqual(calls.map(([path]) => path),
    ['/api/v1/capabilities', '/api/v1/me', '/api/v1/upload', '/api/v1/files', '/api/v1/file/r2%3Adisposable-object']);
  assert.equal(calls.filter(([, method]) => method === 'POST').length, 1);
});

test('missing provider, admin-level token and unexpected redirects fail before any write', async () => {
  for (const opts of [{ capabilities: [] }, { tokenPatch: { scopes: ['upload', 'read', 'delete'] } },
    { redirectAt: '/api/v1/me' }]) {
    const { run, calls } = rehearsal(opts);
    await assert.rejects(run, /preflight \(no-write/);
    assert.ok(calls.every(([, method]) => method === 'GET'));
  }
});

test('dedup, mismatched identity, corrupt or oversized body and uncertain write never retry or delete', async () => {
  for (const options of [
    { receiptPatch: { deduplicated: true } }, { listPatch: { folderPath: 'unrelated' } },
    { downloaded: Buffer.from('wrong content') }, { downloaded: Buffer.alloc(4096) }, { uploadStatus: 502 },
  ]) {
    const { run, calls } = rehearsal(options);
    await assert.rejects(run, error => /reconcile-before-retry/.test(error.message) && !error.message.includes('upstream'));
    assert.equal(calls.filter(([, method]) => method === 'POST').length, 1);
    assert.ok(calls.every(([, method]) => method !== 'DELETE'));
  }
});

test('automatic fixture cleanup is denied for any non-local origin even if called as a module', async () => {
  await assert.rejects(() => runProviderSmoke({ origin, provider: 'r2', token, cleanupFixture: true,
    request: () => assert.fail('must not call fixture cleanup outside local runtime') }), /local-fixture only/);
});
