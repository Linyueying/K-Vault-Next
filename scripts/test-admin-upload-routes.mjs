import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet, onRequestPost } from '../functions/api/manage/upload/[operation].js';

import { installFixedLengthStream } from './test-utils.mjs';
installFixedLengthStream();

const origin = 'https://fixture.example.invalid';
function fixture(operation, { auth = true, creds = false, from = origin, method = 'POST', env = {} } = {}) {
  const headers = { Origin: from, ...(creds ? { Authorization: 'Basic ' + btoa('admin:fixture-password') } : {}) };
  const request = new Request(origin + '/api/manage/upload/' + operation, {
    method, headers, ...(method === 'POST' ? { body: '{"missing":"required-fields"}' } : {}),
  });
  return {
    params: { operation }, request,
    env: { BASIC_USER: 'admin', BASIC_PASS: 'fixture-password', ...env },
    data: auth ? { manageAuth: { authenticated: true } } : {},
  };
}

test('inline upload options exposes only configured public labels and numeric limits', async () => {
  const env = { img_url: {}, R2_BUCKET: {}, TG_BOT_TOKEN: '12345:fixture-secret', TG_CHAT_ID: '-100000' };
  const context = fixture('options', { method: 'GET', env });
  const response = onRequestGet(context);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json();
  assert.deepEqual(result.options.map(o => o.id), ['telegram', 'r2']);
  assert.equal(result.options[0].supportsChunkUpload, false);
  assert.equal(result.options[0].maxBytes, 20 * 1024 ** 2);
  assert.equal(result.options[1].supportsChunkUpload, true);
  assert.equal(result.options[1].maxBytes, 10 * 1024 ** 3);
  assert.match(result.options[0].label, /Telegram/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret|-100000/);
  const noKv = fixture('options', { method: 'GET', env: { ...env, img_url: undefined, DB: { prepare() {} } } });
  const directOnly = (await onRequestGet(noKv).json()).options;
  assert.deepEqual(directOnly.map(node => [node.supportsChunkUpload, node.maxBytes / 1024 ** 2]),
    [[false, 20], [false, 40]]);
  const withD1 = fixture('options', { method: 'GET', env: { ...env, DB: { prepare() {} } } });
  assert.equal((await onRequestGet(withD1).json()).options[0].supportsChunkUpload, true);
  withD1.env.TELEGRAM_METADATA_MODE = 'off';
  assert.equal((await onRequestGet(withD1).json()).options[0].maxBytes, 20 * 1024 ** 2);
});

test('each inline route requires server-verified admin identity and mutations are same-origin only', async () => {
  const options = onRequestGet(fixture('options', { method: 'GET', auth: false }));
  assert.equal(options.status, 401);
  for (const operation of ['direct', 'url', 'init', 'prepare', 'chunk', 'complete', 'abort']) {
    const anonymous = fixture(operation, { auth: false, creds: true });
    assert.equal((await onRequestPost(anonymous)).status, 401);
    assert.equal(anonymous.request.bodyUsed, false);
    const crossSite = fixture(operation, { from: 'https://other.example.invalid', creds: true });
    assert.equal((await onRequestPost(crossSite)).status, 403);
    assert.equal(crossSite.request.bodyUsed, false);
  }
  assert.equal((await onRequestPost(fixture('constructor'))).status, 404);
});

test('an expired direct request never falls through to the guest upload protocol', async () => {
  const context = fixture('direct');
  const response = await onRequestPost(context);
  assert.equal(response.status, 401);
  assert.equal(context.request.bodyUsed, false);
  assert.match(JSON.stringify(await response.json()), /重新登录/);
});

test('an expired workbench URL request is rejected before reading its source or using guest rules', async () => {
  let guestReads = 0;
  const context = fixture('url', {
    env: { GUEST_UPLOAD: 'true', img_url: { async get() { guestReads++; return null; } } },
  });
  const response = await onRequestPost(context);
  assert.equal(response.status, 401);
  assert.equal(context.request.bodyUsed, false);
  assert.equal(guestReads, 0);
  assert.equal((await response.json()).code, 'LOGIN_REQUIRED');
});
