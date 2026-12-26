import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('root denies non-runtime architecture and type materials before binding or static lookup, without blocking public neighbors', async () => {
  businessCalls = 0;
  let fallbackCalls = 0;
  const next = () => {fallbackCalls++; return new Response('synthetic static asset');};
  const blocked = [
    '/AGENTS.md', '/architecture-design-spec.md', '/design.md', '/upload-system-refactor.md',
    '/tsconfig.json', '/tsconfig.core.json', '/types', '/types/workspace-classic.d.ts',
    '//%2541gents.md', '/Architecture-Design-Spec.MD/', '/%74sconfig.core.json', '//TyPeS/%77orkspace-classic.d.ts', '/types/',
  ];
  for (const env of [{DB:db,img_url:kv}, {}, {DB:db}, {img_url:kv}]) {
    for (const path of blocked) {
      for(const method of ['GET','HEAD']){
        const response = await onRequest({env,request:request(path,method),next});
        assert.equal(response.status,404,path+' '+method);
        assert.equal(response.headers.get('cache-control'),'no-store');
        assert.equal(response.headers.get('set-cookie'),null);
        if(method==='GET')assert.equal(await response.text(),'Not Found');
      }
    }
  }
  assert.equal(fallbackCalls,0,'private developer material must not reach the asset fallback');
  const publicPaths=['/LICENSE','/NOTICE','/SECURITY.md','/index.html','/assets/js/native-workspace/state.mjs',
    '/assets/css/design-system.css','/types-overview.html','/design.md.backup','/typesetter/demo.d.ts'];
  for(const path of publicPaths){
    const response=await onRequest({env:{DB:db,img_url:kv},request:request(path),next});
    assert.equal(response.status,200,path);
    assert.equal(await response.text(),'synthetic static asset');
  }
  assert.equal(fallbackCalls,publicPaths.length,'legal content and exact-name neighbors retain normal fallback');
  assert.equal(businessCalls,0,'static denial must not probe even correctly bound databases');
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

test('D1 setup dry-run gives truthful deployment and recovery steps without invoking Wrangler or changing data',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'kvault-setup-guidance-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const cliDir=join(dir,'node_modules','.bin');
  await mkdir(cliDir,{recursive:true});
  await mkdir(join(dir,'migrations'));
  // Any invocation of the local CLI is a test failure, not a network request.
  await writeFile(join(cliDir,'wrangler'),'#!/bin/sh\nprintf invoked > "$PWD/wrangler-invoked"\nexit 99\n',{mode:0o755});
  const toml='[[d1_databases]]\nbinding = "DB"\ndatabase_id = "old-fixture-value"\n';
  const migration='-- disposable fixture, never execute\nSELECT 1;\n';
  await writeFile(join(dir,'wrangler.toml'),toml);
  await writeFile(join(dir,'migrations','0001_fixture.sql'),migration);
  const script=fileURLToPath(new URL('./setup-d1.sh',import.meta.url));
  const env={PATH:process.env.PATH||'/usr/bin:/bin'};
  const help=execFileSync('bash',[script,'--help'],{cwd:dir,env,encoding:'utf8'});
  assert.match(help,/--apply/);
  assert.match(help,/--dry-run/);
  assert.match(help,/接管/);
  const result=execFileSync('bash',[script,'--id','00000000-0000-4000-8000-000000000001','--apply','--dry-run'],{cwd:dir,env,encoding:'utf8'});
  assert.match(result,/dry-run：将执行 migrations\/0001_fixture.sql/);
  assert.match(result,/dry-run：仅列出 SQL，未执行远程迁移/);
  assert.match(result,/DB.*img_url|img_url.*DB/);
  assert.match(result,/REQUIRED_BINDINGS_MISSING/);
  assert.match(result,/D1_UNAVAILABLE/);
  assert.match(result,/设置 → 系统维护 → 数据库维护/);
  assert.match(result,/upgrade\.phase.*ready/);
  assert.match(result,/GET \/api\/admin\/db-status\?counts=0.*只读/);
  assert.match(result,/POST \/api\/admin\/db-status\?apply=1&counts=0/);
  assert.match(result,/Content-Type: application\/json/);
  assert.doesNotMatch(result,/未命中 D1 时会回落 KV|加 \?apply=1 再访问一次|迁移执行完毕/);
  assert.equal(await readFile(join(dir,'wrangler.toml'),'utf8'),toml);
  assert.equal(await readFile(join(dir,'migrations','0001_fixture.sql'),'utf8'),migration);
  await assert.rejects(access(join(dir,'wrangler-invoked')),{code:'ENOENT'});
});
