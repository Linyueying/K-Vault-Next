import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import './test-consistency-telegram-api.mjs';
import './test-consistency-targets.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { onRequest as rootMiddleware } from '../functions/_middleware.js';
import { onRequest as adminMiddleware } from '../functions/api/admin/_middleware.js';
import { onRequest as handler } from '../functions/api/admin/db-status.js';
import { createSession } from '../functions/utils/auth-sessions.js';
import { makeMigratedEnv, ROOT } from './test-utils.mjs';
import { unusedKV, unusedD1 } from './fixtures/deployment-binding-shapes.mjs';

const base = 'https://consistency.test/api/admin/db-status';
const route = base + '?check=consistency';
const basic = 'Basic ' + btoa('diagnostics:fixture-only');
const old = Date.now() - 5 * 86400_000;
const keyFor = suffix => `r2_${old}_${suffix}.txt`;

function fixture(t, { authority = 'fixture-db', databaseId = 'fixture-db', withR2 = true } = {}) {
  const migrated = makeMigratedEnv();
  const db = migrated._db;
  t.after(() => db.close());
  db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1, ?, ?)').run(databaseId, old);
  let writes = 0;
  const reads = { head: [], list: [], kv: [] };
  const objects = new Map();
  const legacy = new Map();
  const rejectWrite = () => { writes++; throw new Error('report attempted write'); };
  const env = { ...migrated, BASIC_USER: 'diagnostics', BASIC_PASS: 'fixture-only',
    img_url: unusedKV({
      async get(key) { return key === 'config:d1-authority' && authority ? { databaseId: authority } : null; },
      async getWithMetadata(key, type) {
        assert.equal(type, 'stream');
        reads.kv.push(key);
        return { value: legacy.has(key) ? new ReadableStream().pipeThrough(new TransformStream()) : null,
          metadata: legacy.get(key) };
      },
      put: rejectWrite, delete: rejectWrite,
    }),
    ...(withR2 ? { R2_BUCKET: {
      async head(key) { reads.head.push(key); return objects.get(key) ?? null; },
      async list(query) {
        assert.equal(query.prefix, 'r2_');
        assert.equal(query.limit, 6);
        assert.deepEqual(query.include, ['customMetadata']);
        reads.list.push(query);
        const array = [...objects.values()].filter(entry => entry.key.startsWith(query.prefix));
        const offset = query.cursor ? Number(query.cursor.slice(1)) : 0;
        return { objects: array.slice(offset, offset + query.limit), truncated: offset + query.limit < array.length,
          cursor: 'p' + (offset + query.limit) };
      },
      get: rejectWrite, put: rejectWrite, delete: rejectWrite,
    } } : {}),
  };
  const putFile = (id, key, { size = 1, storage = 'r2', purging = 0, updatedAt = old } = {}) => {
    db.prepare(`INSERT INTO files(id,storage,storage_key,file_name,file_size,uploaded_at,updated_at,purge_started)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, storage, key, 'private-filename.txt', size, old, updatedAt, purging);
  };
  const putObject = (key, { written = old, name = 'private-name.txt', revision = 'version-1', uploadId } = {}) => {
    objects.set(key, { key, version: revision, etag: 'fixture', uploaded: new Date(written),
      customMetadata: { fileName: name, uploadTime: String(written), ...(uploadId ? {uploadId} : {}) } });
  };
  return { env, db, reads, putFile, putObject, legacy, readOnly() { db.exec('PRAGMA query_only=ON'); }, writes: () => writes };
}

function call(env, suffix = '', { auth = basic, extra = {}, method = 'GET' } = {}) {
  const request = new Request(route + suffix, {
    method, headers: { ...(auth ? { Authorization: auth } : {}), ...extra },
  });
  const context = { env, request };
  return rootMiddleware({ ...context, next: () => adminMiddleware({ ...context, next: () => handler(context) }) });
}

const checksByScope = report => Object.fromEntries(report.checks.map(check => [check.scope, check]));

test('consistency uses the real authenticated, no-store, same-origin GET chain; no writes or lazy schema setup', async t => {
  const f = fixture(t);
  const token = await createSession(f.env.BASIC_USER, f.env, new Request(base), { durationMs: 60_000 });
  assert.ok(token);
  f.readOnly();
  const guest = await call(f.env, '', {auth: null});
  assert.equal(guest.status, 401);
  const notConfigured = await call({...f.env, BASIC_PASS: ''});
  assert.equal(notConfigured.status, 503);
  const foreign = await call(f.env, '', {extra: {Origin: 'https://unrelated.test'}});
  assert.equal(foreign.status, 403);
  const crossed = await call(f.env, '', {extra: {'Sec-Fetch-Site': 'cross-site'}});
  assert.equal(crossed.status, 403);
  const write = await call(f.env, '', {method: 'POST'});
  assert.equal(write.status, 405);
  const invalidCombo = await call(f.env, '&apply=1', {method: 'POST', extra: {'Content-Type': 'application/json'}});
  assert.equal(invalidCombo.status, 400);
  const unsafeCursor = await call(f.env, '&scope=records&after=not-a-number');
  assert.equal(unsafeCursor.status, 400);
  assert.deepEqual(f.reads, { head: [], list: [], kv: [] }, 'rejected requests must not probe storage');
  const response = await call(f.env, '', {auth: null, extra: {Cookie: 'k_vault_session=' + token}});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(response.headers.get('cloudflare-cdn-cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal((await response.json()).checks.length, 4);
  assert.equal((await call(f.env)).status, 200, 'explicit admin Basic also works');
  let sawOrdinaryCookieCheck = false;
  const tracked = { ...f.env, DB: unusedD1({prepare(sql) {
    if (/FROM auth_sessions/.test(sql)) sawOrdinaryCookieCheck = true;
    return f.env.DB.prepare(sql);
  }}) };
  assert.equal((await call(tracked, '', {extra: {Cookie: 'k_vault_session=' + token}})).status, 200);
  assert.equal(sawOrdinaryCookieCheck, true, 'the consistency report does not use Basic-first recovery');
  assert.equal(f.writes(), 0);
});

test('reports the authorized file names for confirmed record issues without exposing raw references or unrelated scope labels', async t => {
  const f = fixture(t);
  f.putFile('confirmed-file', keyFor('file'));
  f.putObject(keyFor('file'));
  f.putFile('stale-record', keyFor('stale'));
  f.putFile('abnormal', null, {size: -1});
  f.putFile('purge-running', keyFor('purge'), {purging: 1});
  f.putFile('s3-record', 'remote-path', {storage: 's3'});
  f.putFile('recent-record', keyFor('recent'), {updatedAt: Date.now()});
  f.putObject(keyFor('orphan'));
  f.putObject(keyFor('moved'));
  f.putObject(keyFor('kv'));
  f.putObject(keyFor('new'), {written: Date.now()});
  f.putObject(keyFor('multi'), {uploadId: 'ongoing-fixture'});
  f.db.prepare('INSERT INTO file_r2_moves(file_id,source_hash,object_key,updated_at) VALUES (?,?,?,?)')
    .run('move-file', 'hash', keyFor('moved'), old);
  f.legacy.set('r2:' + keyFor('kv'), { r2Key: keyFor('kv') });
  const session = f.db.prepare('INSERT INTO staged_upload_sessions(upload_id,owner_id,resume_key,phase,created_at,expires_at) VALUES (?, ?, ?, ?, ?, ?)');
  session.run('expired-session', 'private-owner', 'private-resume', 'stored', old, 1000);
  session.run('completed-session', 'private-owner', 'private-resume', 'done', old, 1000);
  session.run('current-session', 'private-owner', 'private-resume', 'uploading', old, Math.floor(Date.now()/1000)+60);
  const part = f.db.prepare('INSERT INTO upload_parts(upload_id,chunk_index,part_number,etag,uploaded_at,expires_at) VALUES (?, ?, ?, ?, ?, ?)');
  part.run('private-part', 0, 1, 'private-etag', old, 1000);
  part.run('private-part', 1, 2, 'private-etag', old, 0);
  f.readOnly();
  const response = await call(f.env);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /private-owner|private-resume|private-part|private-etag|private-name|pending|expired-session|stale-record|r2_\d+/);
  const { records, objects, sessions, parts } = checksByScope(JSON.parse(body));
  assert.deepEqual(records.findings, { indexed_r2_object_missing: 1, abnormal_file_record: 1, missing_r2_object_key: 1 });
  assert.deepEqual(records.problemFiles.map(item => item.name), ['private-filename.txt','private-filename.txt']);
  for (const check of [objects,sessions,parts]) assert.equal('problemFiles' in check,false);
  assert.equal(records.verified, 2);
  assert.equal(records.notChecked, 4, 'in-flight purge, unverified provider, missing key and fresh record are not evidence');
  assert.equal(records.scanned, records.verified + records.notChecked);
  assert.deepEqual(sessions.findings, { expired_active_session: 1 });
  assert.deepEqual(parts.findings, { expired_part: 1, abnormal_expiry: 1 });
  assert.deepEqual(objects.findings, { unreferenced_r2_object: 1 });
  assert.equal(objects.notChecked, 2);
  assert.match(objects.examples[0].locator, /^[a-f\d]{16}$/);
  assert.deepEqual(f.reads.head.sort(), [keyFor('file'),keyFor('orphan'),keyFor('stale')].sort());
  assert.equal(f.writes(), 0);
});

test('available pages are bounded, independently continued, and do not re-run other checks', async t => {
  const f = fixture(t);
  for (let i = 0; i < 26; i++) f.putFile('file-' + i, null, {size: -1, storage: 'github'});
  for (let i = 0; i < 10; i++) f.putObject(keyFor('obj' + i));
  f.readOnly();
  let report = checksByScope(await (await call(f.env)).json());
  assert.equal(report.records.scanned, 12);
  assert.equal(report.records.coverage, 'partial');
  assert.equal(report.records.findings.abnormal_file_record, 12);
  assert.equal(report.records.examples.length, 8);
  assert.equal(report.objects.scanned, 6);
  assert.equal(report.objects.next, 'p6');
  const lastExample = report.records.examples[0].locator;
  const next = await (await call(f.env, '&scope=records&after=' + report.records.next)).json();
  assert.equal(next.checks.length, 1);
  assert.equal(next.checks[0].scanned, 12);
  assert.notEqual(next.checks[0].examples[0].locator, lastExample);
  assert.equal(f.reads.list.length, 1);
  const last = await (await call(f.env, '&scope=records&after=' + next.checks[0].next)).json();
  assert.equal(last.checks[0].scanned, 2);
  assert.equal(last.checks[0].next, null);
  const tail = await (await call(f.env, '&scope=objects&after=' + report.objects.next)).json();
  assert.equal(tail.checks[0].scanned, 4);
  assert.equal(tail.checks[0].next, null);
  assert.equal(f.reads.list.length, 2);
});

test('authority mismatch, unavailable providers and changed object versions do not masquerade as absence', async t => {
  const wrong = fixture(t, {databaseId: 'different-fixture-db'});
  wrong.readOnly();
  const mismatch = await (await call(wrong.env)).json();
  assert.ok(mismatch.checks.every(item => item.coverage === 'not_checked' && item.reason === 'd1_binding_mismatch'));
  assert.equal(wrong.reads.list.length, 0);

  const f = fixture(t);
  f.putFile('possibly-missing', keyFor('error'));
  f.putObject(keyFor('race'));
  const head = f.env.R2_BUCKET.head;
  f.env.R2_BUCKET.head = async key => {
    if (key === keyFor('error')) throw new Error('private-provider-detail');
    const obj = await head(key);
    return obj && {...obj, version: 'changed-after-list'};
  };
  f.readOnly();
  const body = await (await call(f.env)).text();
  assert.doesNotMatch(body, /private-provider-detail/);
  const report = checksByScope(JSON.parse(body));
  assert.deepEqual(report.records.findings, {});
  assert.deepEqual(report.objects.findings, {});
  assert.equal(report.records.coverage, 'partial');
  assert.equal(report.objects.coverage, 'partial');

  f.env.R2_BUCKET.list = async () => { throw new Error('private-provider-detail'); };
  const unavailable = checksByScope(await (await call(f.env)).json());
  assert.equal(unavailable.objects.coverage, 'unavailable');
  assert.equal(unavailable.records.coverage, 'partial');
  const notBound = checksByScope(await (await call({ ...f.env, R2_BUCKET: undefined })).json());
  assert.equal(notBound.objects.reason, 'r2_not_bound');
  const withoutD1 = {...f.env, DB: undefined};
  const blocked = await call(withoutD1);
  assert.equal(blocked.status,503);
  assert.deepEqual((await blocked.json()).missingBindings,['DB']);
  // The underlying report still distinguishes an absent database when called
  // in isolation, but the deployed management chain never admits that request.
  const missingD1 = checksByScope(await (await handler({env:withoutD1,request:new Request(route)})).json());
  assert.equal(missingD1.objects.reason,'d1_not_bound');
});

test('rechecks the reference after a concurrent move or publication change', async t => {
  const f = fixture(t);
  const lost = keyFor('old');
  const newObject = keyFor('commit');
  f.putFile('moved-in-parallel', lost);
  f.putObject(newObject);
  const head = f.env.R2_BUCKET.head;
  f.env.R2_BUCKET.head = async key => {
    if (key === lost) {
      f.db.prepare('UPDATE files SET storage_key=? WHERE id=?').run('different-key', 'moved-in-parallel');
      return null;
    }
    const object = await head(key);
    if (key === newObject) f.putFile('published-in-parallel', key);
    return object;
  };
  const report = checksByScope(await (await call(f.env)).json());
  assert.equal(report.records.notChecked, 1);
  assert.deepEqual(report.records.findings, {});
  assert.deepEqual(report.objects.findings, {});
});

test('browser: real admin read-only report handles retry, coverage and paging on desktop and narrow screen',
  {skip: !process.env.KVAULT_FIRST_PAINT_BROWSER}, async () => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const origin = 'http://127.0.0.1:49531';
  const types = { '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
  const empty = scope => ({ scope, coverage:'complete', scanned: 0, notChecked: 0, findings: {}, examples: [], next: null });
  const pending = {...empty('records'), coverage:'partial', scanned:12, notChecked:2,
    findings:{ indexed_r2_object_missing:1 }, examples:[{kind:'indexed_r2_object_missing',locator:'0123456789abcdef'}], next:'12'};
  try {
    for (const width of [1280, 360]) {
      const page = await browser.newPage({viewport:{width, height:850}});
      const calls = [];
      await page.route('**/*', async request => {
        const u = new URL(request.request().url());
        if (u.origin !== origin) return request.abort();
        if (u.pathname === '/api/admin/db-status' && u.searchParams.has('check')) {
          calls.push([request.request().method(), u.searchParams.get('scope'), u.searchParams.get('after')]);
          if (calls.length === 1) return request.fulfill({status: 503, json:{}});
          return request.fulfill({json:{success:true, checkedAt:Date.now(),
            checks: calls.length === 2 ? [pending, empty('sessions'), empty('parts'),
              {...empty('objects'), coverage:'not_checked', reason:'r2_not_bound'}] : [empty('records')]}});
        }
        if (u.pathname === '/api/auth/check') return request.fulfill({json:{authenticated:true, authRequired:true}});
        if (u.pathname === '/api/admin/d1-upgrade') return request.fulfill({json:{phase:'ready'}});
        if (u.pathname === '/api/manage/settings') return request.fulfill({json:{success:true}});
        if (u.pathname.startsWith('/api/')) return request.fulfill({status:404, json:{}});
        const filename = workspaceFixtureFile(u.pathname);
        if (!filename.includes('..') && (filename.startsWith('/assets/') || ['/index.html','/admin.html'].includes(filename))) {
          try { return await request.fulfill({body:historicDocumentBytes(filename) ?? readFileSync(path.join(ROOT, filename)),
            contentType:types[path.extname(filename)] || 'application/octet-stream'}); } catch {}
        }
        return request.fulfill({status:404});
      });
      try {
        await page.goto(origin + '/admin/system#maintenance-settings');
        const panel = page.getByRole('region', {name:'数据一致性检查'});
        const button = panel.getByRole('button', {name:'运行只读检查'});
        await button.waitFor();
        assert.equal(calls.length, 0, 'entering the page must not scan');
        await button.click();
        await panel.getByRole('alert').waitFor();
        await panel.getByRole('button',{name:'重试检查'}).click();
        await panel.getByText('发现需要核对的问题',{exact:true}).waitFor();
        await panel.getByText('展开详情',{exact:true}).click();
        await panel.getByText('当前 R2 绑定找不到索引所指对象（1）', {exact:true}).waitFor();
        await panel.getByText('未绑定可读取的 R2。',{exact:true}).waitFor();
        await panel.getByText('查看样本定位编号',{exact:true}).click();
        assert.equal(await panel.getByText('0123456789abcdef',{exact:true}).isVisible(), true);
        assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
        await panel.getByText('此范围无后续页',{exact:true}).first().waitFor();
        assert.equal(await panel.getByRole('button', {name:'继续检查'}).count(), 0);
        assert.deepEqual(calls, [['GET','all',null], ['GET','all',null], ['GET','records','12']]);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
