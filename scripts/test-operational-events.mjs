import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as root } from '../functions/_middleware.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as dbStatus } from '../functions/api/admin/db-status.js';
import { onRequest as upgrade } from '../functions/api/admin/d1-upgrade.js';
import { onRequestPost as login } from '../functions/api/auth/login.js';
import { onRequestPost as chunk } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as urlTransfer } from '../functions/api/upload-from-url.js';
import { ensureSchema } from '../functions/utils/schema.js';
import { emitOperationalEvent } from '../functions/utils/operational-events.js';
import { observeUploadRequest } from '../functions/utils/upload-metrics.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { unusedKV, unusedD1 } from './fixtures/deployment-binding-shapes.mjs';

const privateUrl = 'https://source.example.test/private-file.txt?signature=fixture-signed-url-secret';
const forbidden = ['fixture-password-secret', 'fixture-token-secret', 'fixture-cookie-secret',
  'fixture-vault-plaintext', 'fixture-file-body', 'fixture-upstream-response',
  'fixture-cf-ray', 'fixture-record-id', 'fixture-object-key', privateUrl];
const privateText = forbidden.join(' ');
const validId = 'aeaeaeaeaeaeaeaeaeaeaeaeaeaeaeae';
const auth = { Authorization: 'Basic ' + btoa('fixture-admin:fixture-password-secret') };
const credentials = { BASIC_USER: 'fixture-admin', BASIC_PASS: 'fixture-password-secret' };

function capture(t) {
  const calls = [];
  for (const level of ['log','warn','error']) {
    t.mock.method(console, level, (...args) => calls.push({level, args}));
  }
  const events = () => calls.flatMap(({args}) => {
    try { return [JSON.parse(args[0])]; } catch { return []; }
  });
  const redacted = () => {
    // JSON.stringify(Error) alone drops non-enumerable message/stack, even
    // though console would display them. Reject raw objects as arguments too.
    assert.ok(calls.every(({args}) => args.length === 1 && typeof args[0] === 'string'));
    const contents = JSON.stringify(calls);
    for (const secret of [...forbidden, auth.Authorization, validId]) assert.equal(contents.includes(secret), false, secret);
  };
  return { calls, events, redacted };
}

test('operational event accepts only its exact category and scope, with no arbitrary data fields', t => {
  const log = capture(t);
  emitOperationalEvent('auth_throttled', 'login_ip', { error: new Error(privateText), url: privateUrl });
  emitOperationalEvent('unknown', 'login_ip');
  emitOperationalEvent('auth_throttled', 'schema');
  emitOperationalEvent('auth_throttled', privateText);
  emitOperationalEvent('__proto__', 'login_ip');
  emitOperationalEvent('constructor', 'login_ip');
  emitOperationalEvent({toString(){ throw new Error('no coercion'); }}, 'login_ip');
  emitOperationalEvent('auth_throttled', {toString(){ throw new Error('no coercion'); }});
  assert.deepEqual(log.events(), [{event:'auth_throttled',scope:'login_ip'}]);
  assert.equal(log.calls[0].args.length, 1);
  assert.equal(log.calls[0].level, 'warn');
  log.redacted();
});

test('throttle observation follows an actual login 429 without extracting account secrets', async t => {
  const log = capture(t);
  const request = new Request('https://vault.example.test/api/auth/login', {
    method:'POST', headers:{'Content-Type':'application/json',Cookie:'k_vault_session=fixture-cookie-secret','CF-Connecting-IP':'192.0.2.31'},
    body:JSON.stringify({username:'fixture-admin',password:'fixture-password-secret'}),
  });
  const response = await login({request,env:{...credentials,img_url:{async get(){return {count:15};}}}});
  assert.equal(response.status,429);
  assert.equal(response.headers.get('x-ratelimit-limit'),'15');
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  assert.equal((await response.json()).code,'RATE_LIMITED');
  assert.deepEqual(log.events(), [{event:'auth_throttled',scope:'login_ip'}]);
  log.redacted();
});

test('storage failure at actual chunk boundary keeps the same response and hides raw errors and IDs from logs', async t => {
  const log = capture(t);
  const request = new Request('https://vault.example.test/api/chunked-upload/chunk?uploadId='+validId+'&chunkIndex=0', {
    method:'POST',headers:{...auth,'cf-ray':'fixture-cf-ray','Content-Length':'5','X-Upload-Permit':'fixture-token-secret'},
    body:'abcde',
  });
  const response = await chunk({request, env:{...credentials,img_url:{
    async get(){throw new Error(privateText);},
  }}});
  assert.equal(response.status,500);
  // Only the log contract changes; this legacy route's response is untouched.
  assert.deepEqual(await response.json(), {error:privateText});
  assert.deepEqual(log.events()[0], {event:'chunk_failure',scope:'chunk'});
  assert.equal(log.events()[1].event,'upload_request');
  assert.equal(log.events()[1].status,500);
  log.redacted();
});

test('request timing ignores arbitrary phase labels, backend, failures and upload correlation fields', async t => {
  const log = capture(t);
  const response = await observeUploadRequest('url-chunk', async (_context, timing) => {
    timing.backend = privateUrl;
    timing.failure = privateText;
    timing.uploadId = validId;
    timing.chunkIndex = 76;
    timing.phase('storage');
    timing.phase(privateUrl);
    timing.phase('__proto__');
    return Response.json({ok:true});
  })({env:{UPLOAD_METRICS_SAMPLE_RATE:'1'},request:new Request('https://vault.example.test',{headers:{'cf-ray':'fixture-cf-ray'}})});
  assert.deepEqual(await response.json(), {ok:true});
  const [entry] = log.events();
  assert.deepEqual(Object.keys(entry), ['event','operation','status','durationMs','phases']);
  assert.deepEqual(Object.keys(entry.phases), ['setup','storage']);
  assert.equal(entry.status,200);
  log.redacted();
});

test('only the confirmed source timer (not request cancellation) emits upstream timeout', async t => {
  const log = capture(t);
  let deadline, onFetch;
  const originalTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (cb, ms, ...args) => {
    if (ms === 12_000) { deadline = cb; return 0; }
    return originalTimer(cb, ms, ...args);
  });
  t.mock.method(globalThis, 'fetch', (_url, {signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(privateText)), {once:true});
    onFetch();
  }));
  const request = signal => new Request('https://vault.example.test/api/upload-from-url', {
    signal, method:'POST', headers:{...auth,'Content-Type':'application/json'},
    body:JSON.stringify({action:'probe',url:privateUrl}),
  });
  const entered = () => new Promise(resolve => { onFetch = resolve; });
  const firstEntered = entered();
  const timed = urlTransfer({request:request(),env:{...credentials}});
  await firstEntered;
  assert.equal(typeof deadline,'function');
  deadline();
  assert.equal((await timed).status,408);
  const aborted = new AbortController();
  const secondEntered = entered();
  const cancelled = urlTransfer({request:request(aborted.signal),env:{...credentials}});
  await secondEntered;
  aborted.abort();
  assert.equal((await cancelled).status,408);
  assert.deepEqual(log.events(),[{event:'upstream_timeout',scope:'url_probe'}]);
  log.redacted();
});

test('authority and migration errors produce fixed events even when the thrown name and message are private', async t => {
  const log = capture(t);
  const fail = () => { throw Object.assign(new Error(privateText), {name:privateUrl}); };
  const response = await root({request:new Request('https://vault.example.test/file/fixture-record-id'),
    env:{KVAULT_REQUIRE_D1:'1',DB:unusedD1(),img_url:unusedKV({async get(){return null;}})},next:fail});
  assert.equal(response.status,503);
  assert.equal((await response.json()).code,'D1_UNAVAILABLE');
  const failedMigration = await ensureSchema({DB:{prepare:fail}});
  assert.deepEqual(failedMigration,{ok:false,error:privateText,applied:[]});
  const failedUpgrade = await upgrade({
    request:new Request('https://vault.example.test/api/admin/d1-upgrade', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'continue'}),
    }),env:{DB:unusedD1(),img_url:unusedKV({get:fail})},
  });
  assert.equal(failedUpgrade.status,503);
  assert.equal((await failedUpgrade.json()).phase,'unavailable');
  assert.deepEqual(log.events(),[
    {event:'d1_unavailable',scope:'request'},{event:'migration_failure',scope:'schema'},
    {event:'migration_failure',scope:'upgrade'},
  ]);
  log.redacted();
});

test('consistency event omits finding examples, locators, cursor, counts and identifiers', async t => {
  const log = capture(t);
  const {DB,_db} = makeMigratedEnv();
  t.after(() => _db.close());
  _db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1, ?, ?)').run('fixture-db',1);
  _db.prepare('INSERT INTO files(id,storage,storage_key,file_name,file_size,uploaded_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('fixture-record-id','r2','fixture-object-key','private.txt',-1,1);
  _db.exec('PRAGMA query_only=ON');
  const request = new Request('https://vault.example.test/api/admin/db-status?check=consistency&scope=records', {headers:auth});
  const env = {...credentials,DB,img_url:{async get(){return {databaseId:'fixture-db'};}}};
  const response = await admin({request,env,next:() => dbStatus({request,env})});
  const report = await response.json();
  assert.equal(response.status,200);
  assert.equal(report.checks[0].findings.abnormal_file_record,1);
  assert.equal(report.checks[0].examples.length,1);
  assert.deepEqual(log.events(),[{event:'consistency_anomaly',scope:'records'}]);
  assert.equal(JSON.stringify(log.calls).includes(report.checks[0].examples[0].locator),false);
  log.redacted();
});

test('logging sink exceptions cannot mask a handler error or mutate its response', async t => {
  const throwSink = () => { throw new Error('fixture-sink-failed'); };
  t.mock.method(console,'warn',throwSink);
  t.mock.method(console,'log',throwSink);
  assert.doesNotThrow(() => emitOperationalEvent('migration_failure','schema'));
  const expected = new Error('fixture-handler-failed');
  await assert.rejects(observeUploadRequest('chunk',async () => { throw expected; })({}), error => error===expected);
  const response = await observeUploadRequest('url-chunk',async (_context, timing) => {
    timing.failure = 'transfer_timeout';
    return new Response(null,{status:504});
  })({});
  assert.equal(response.status,504);
});
