import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/_middleware.js';
import { missingRequiredBindings } from '../functions/utils/deployment-bindings.js';

const code = 'REQUIRED_BINDINGS_MISSING';
const absent = ['DB', 'img_url'];
let businessCalls = 0;
const forbidden = () => { businessCalls++; assert.fail('A missing-binding response must not enter the business layer'); };
const db = { prepare: forbidden, batch: forbidden };
const kv = { get: forbidden, getWithMetadata: forbidden, put: forbidden, delete: forbidden, list: forbidden };
const request = (path, method = 'GET', host = 'https://deployment-fixture.test') => new Request(host + path, {
  method, headers: { Cookie: 'secret-fixture=never-reflect', Authorization: 'Basic fixture-only', Origin: 'https://other.test',
    Accept: 'text/html,application/json' },
});
const pagePaths = ['/', '/index.html', '/login', '/admin/files', '/admin.html', '/upload', '/upload.html',
  '/promo.html', '/collect', '/collect-admin.html', '/share.html', '/show', '/preview.html', '/vault.html', '/webdav.html'];
const apiPaths = [
  ['/api/auth/check?upload=1'], ['/api/auth/login', 'POST'], ['/api/auth/logout', 'POST'], ['/api/auth/passkey', 'POST'],
  ['/api/manage/login'], ['/api/status'], ['/api/admin/db-status'], ['/api/admin/d1-upgrade', 'POST'],
  ['/api/manage/list'], ['/upload', 'POST'], ['/api/manage/upload/direct', 'POST'],
  ['/api/chunked-upload/complete', 'POST'], ['/api/upload-from-url', 'POST'],
  ['/file/private-fixture'], ['/thumb/private-fixture'], ['/api/share-info?s=private'], ['/s/private'],
  ['/api/show'], ['/api/collect', 'POST'], ['/api/airdrop/download'], ['/mcp', 'POST'], ['/dav/a', 'PROPFIND'],
  ['/api/telegram/webhook', 'POST'], ['/api/v1/files'], ['//API/%76%31/files'],
  ['/api/collect', 'OPTIONS'], ['/api/v1/files', 'OPTIONS'], ['/mcp', 'OPTIONS'], ['/dav', 'OPTIONS'],
];
const common = { BASIC_USER: 'synthetic-user', BASIC_PASS: 'synthetic-secret', R2_BUCKET: { get: forbidden, put: forbidden }, ASSETS: { fetch: forbidden } };
function verify(response) {
  assert.equal(response.status, 503);
  for (const header of ['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control']) assert.equal(response.headers.get(header), 'no-store');
  for (const header of ['set-cookie', 'location', 'access-control-allow-origin']) assert.equal(response.headers.get(header), null);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}

test('missing or improperly typed deployment bindings are detected without touching data', () => {
  assert.deepEqual(missingRequiredBindings({}), absent);
  assert.deepEqual(missingRequiredBindings({DB: db}), ['img_url']);
  assert.deepEqual(missingRequiredBindings({img_url: kv}), ['DB']);
  assert.deepEqual(missingRequiredBindings({DB: db, img_url: kv}), []);
  assert.deepEqual(missingRequiredBindings({DB: 'db-id', img_url: 'kv-id'}), absent);
  assert.deepEqual(missingRequiredBindings({DB: {prepare: forbidden}, img_url: {get: forbidden, put: forbidden, list: forbidden, delete: forbidden}}), absent);
});

test('every missing binding combination blocks actual root entry paths, no business reads/writes, no cookies', async t => {
  businessCalls = 0;
  t.mock.method(globalThis, 'fetch', forbidden);
  for (const [bindings, expected] of [[{}, absent], [{DB:db}, ['img_url']], [{img_url:kv}, ['DB']],
    [{DB:'not-binding',img_url:'not-binding'}, absent]]) {
    const env = {...common, ...bindings};
    for (const path of pagePaths) {
      const page = await onRequest({env, request:request(path), next:forbidden});
      verify(page);
      assert.match(page.headers.get('content-type'), /^text\/html/);
      const body = await page.text();
      assert.match(body, /站点尚未配置完成/);
      assert.match(body, /Site setup incomplete/);
      assert.match(body, /重新部署/);
      assert.ok(body.includes('Missing or invalid: <strong>' + expected.join(', ') + '</strong>'));
      assert.doesNotMatch(body, /<script|<form|never-reflect|synthetic-secret|not-binding/);
      const head = await onRequest({env, request:request(path, 'HEAD'), next:forbidden});
      verify(head);
      assert.equal(head.body, null);
      assert.match(head.headers.get('content-type'), /^text\/html/);
    }
    for (const [path, method = 'GET'] of apiPaths) {
      const response = await onRequest({env, request:request(path, method), next:forbidden});
      verify(response);
      assert.match(response.headers.get('content-type'), /^application\/json/);
      const body = await response.text();
      assert.doesNotMatch(body, /never-reflect|private-fixture|synthetic-secret|not-binding/);
      const payload = JSON.parse(body);
      assert.equal(payload.success, false);
      assert.equal(payload.code, code);
      assert.deepEqual(payload.missingBindings, expected);
      if (path.includes('/api/v1') || path.startsWith('//API/')) {
        assert.equal(payload.error.code, code);
        assert.deepEqual(payload.error.missingBindings, expected);
      }
    }
    const mediaHead = await onRequest({env, request:request('/file/private-fixture','HEAD'), next:forbidden});
    verify(mediaHead);
    assert.equal(mediaHead.body,null);
  }
  assert.equal(businessCalls,0,'even caught errors must not attempt I/O or call next');
});

test('the preview admission guard and private source denial precede binding diagnosis', async () => {
  const env = {};
  const preview = await onRequest({env,request:request('/wrangler.toml','GET','https://deadbeef.preview-fixture.pages.dev'),next:forbidden});
  assert.equal(preview.status,403);
  assert.equal((await preview.json()).code,'PREVIEW_AUTH_NOT_CONFIGURED');
  for (const path of ['/wrangler.toml','//%77rangler.toml','/migrations/0001_files.sql','/docs/readme.md','/functions/_middleware.js']) {
    const response = await onRequest({env,request:request(path),next:forbidden});
    assert.equal(response.status,404);
    assert.equal(await response.text(),'Not Found');
  }
});

test('both binding objects present preserve setup entry and distinguish existing authority failure', async () => {
  const env = {DB:db, img_url:kv};
  const setup = ['/','/login','/api/auth/check','/api/admin/d1-upgrade','/api/admin/db-status'];
  for (const path of setup) {
    const response = await onRequest({env,request:request(path),next:() => new Response('setup or downstream authentication')});
    assert.equal(response.status,200);
    assert.equal(await response.text(),'setup or downstream authentication');
  }
  const failing = { DB:db, img_url:{...kv,get:async()=>({databaseId:'fixture-db'})} };
  const response = await onRequest({env:failing,request:request('/api/manage/list'),next:forbidden});
  assert.equal(response.status,503);
  assert.equal((await response.json()).code,'D1_UNAVAILABLE');
});
