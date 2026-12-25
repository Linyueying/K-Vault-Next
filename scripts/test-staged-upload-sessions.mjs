import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { verifySharePassword } from '../functions/utils/share-options.js';
import { prepareStagedPublication } from '../functions/utils/upload-completion/staged.js';
import { readExactUploadBytes } from '../functions/utils/upload-body.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as root } from '../functions/_middleware.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { onRequestGet as get, onRequestPost as init } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as chunk } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as complete } from '../functions/api/chunked-upload/complete.js';
import { onRequestPost as abort } from '../functions/api/chunked-upload/abort.js';

const bytes = new Uint8Array([19, 37, 51]);
const digest = createHash('sha256').update(bytes).digest('hex');
const fileId = 'sha256-sample-v1-' + digest;
const plan = { uploadProtocol: 2, storageMode: 'webdav', fileSize: 3, fileName: 'demo.dat', totalChunks: 1, fileId };
function fixture(t) {
  const db = makeMigratedEnv(); t.after(() => db._db.close());
  db._db.exec("INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,'fixture-id',1)");
  const entries = new Map([['config:d1-authority', { value: JSON.stringify({ databaseId: 'fixture-id' }) }]]);
  const img_url = {
    async get(k, o) { const v = entries.get(k)?.value ?? null; return v && (o === 'json' || o?.type === 'json') ? JSON.parse(v) : v; },
    async put(k, value, opts) { entries.set(k, { value, metadata: opts?.metadata, expirationTtl: opts?.expirationTtl }); },
    async getWithMetadata(k) { return entries.get(k) || { value: null, metadata: null }; },
    async delete(k) { entries.delete(k); },
    async list({ prefix }) { return { list_complete: true, keys: [...entries].filter(([k]) => k.startsWith(prefix)).map(([name,v]) => ({ name, metadata:v.metadata })) }; },
  };
  const env = { ...db, img_url, KVAULT_REQUIRE_D1: '1', UPLOAD_STAGED_SESSIONS_D1:'1', BASIC_USER: 'admin',
    BASIC_PASS: 'fixture', WEBDAV_BASE_URL: 'https://dav.invalid', WEBDAV_USERNAME:'u', WEBDAV_PASSWORD:'pwd' };
  return { env, db: db._db, entries };
}
async function call(env, handler, body, qs = '', opts = {}, waitUntil) {
  const method = handler === get ? 'GET' : 'POST';
  const headers = { Authorization: 'Basic ' + btoa(env.BASIC_USER + ':fixture'), ...opts };
  const res = await handler({ env, waitUntil, request:new Request('https://fixture.invalid/api/chunked-upload/test' + qs, {
    method, headers, ...(body !== null && {body: handler === chunk ? body : JSON.stringify(body)}),
  }) });
  const data = await res.json();
  return { ...data, status:res.status };
}
const send = (env,id) => call(env,chunk,bytes,'?uploadId='+id+'&chunkIndex=0', {
  'Content-Length':String(bytes.length), 'X-Chunk-SHA256':digest, 'Content-Type':'application/octet-stream',
});
const finish = (env,id) => call(env,complete,{uploadId:id,partChecksums:[digest]});

// Production admission + normal Basic administrator + actual upload handler.
async function rootCall(env, handler, body, qs = '', opts = {}, beforeHandler) {
  const route = new Map([[get, 'init'], [init, 'init'], [chunk, 'chunk'], [complete, 'complete']]).get(handler);
  assert.ok(route);
  const context = { env, request: new Request('https://fixture.invalid/api/chunked-upload/' + route + qs, {
    method: handler === get ? 'GET' : 'POST',
    headers: { Authorization: 'Basic ' + btoa(env.BASIC_USER + ':fixture'), ...opts },
    ...(body !== null && { body: handler === chunk ? body : JSON.stringify(body) }),
  }) };
  const res = await root({ ...context, next: async () => { await beforeHandler?.(); return handler(context); } });
  return { ...await res.json(), status: res.status };
}
const withoutFlags = env => ({ ...env, KVAULT_REQUIRE_D1: undefined, UPLOAD_STAGED_SESSIONS_D1: undefined });
const stagedCount = db => db.prepare('SELECT count(*) AS n FROM staged_upload_sessions').get().n;

// In-memory provider: receipt responses only follow a fully consumed PUT.
function mockDavWrites(t, beforeCommit = async () => {}) {
  const objects = new Map();
  let puts = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://dav.invalid');
    assert.equal(options.method, 'PUT');
    const attempt = ++puts;
    const body = new Uint8Array(await new Response(options.body).arrayBuffer());
    await beforeCommit(attempt);
    objects.set(url.pathname, body);
    return new Response(null, { status: 201, headers: { ETag: '"one"' } });
  });
  return { objects, get puts() { return puts; } };
}

test('expired staging bytes cannot publish; resending the same part completes exactly once', async t => {
  const { env, db, entries } = fixture(t);
  const provider = mockDavWrites(t);
  const { uploadId: id, status } = await call(env, init, plan);
  assert.equal(status, 200);
  assert.equal((await send(env, id)).status, 200);
  const key = 'chunk:' + id + ':0';
  assert.ok(entries.get(key)?.expirationTtl > 0);
  // Model KV expiry without sleeping or expiring the independent D1 contract.
  assert.equal(entries.delete(key), true);

  const incomplete = await finish(env, id);
  assert.equal(incomplete.status, 400);
  assert.equal(incomplete.code, 'CHUNK_MISSING');
  const phase = () => db.prepare('SELECT phase, receipt, outcome FROM staged_upload_sessions WHERE upload_id=?').get(id);
  assert.deepEqual({ ...phase() }, { phase: 'uploading', receipt: null, outcome: null });
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 0);
  assert.equal(provider.puts, 0);
  assert.deepEqual((await call(env, init, { ...plan, uploadId: id })).uploadedChunks, []);

  assert.equal((await send(env, id)).status, 200);
  const done = await finish(env, id);
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal((await finish(env, id)).src, done.src);
  assert.equal(phase().phase, 'done');
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 1);
  assert.equal(provider.puts, 1);
  assert.deepEqual([...provider.objects.values()], [bytes]);
});

test('an unavailable D1 binding cannot allocate, publish, or fall back to KV for a live task', async t => {
  const { env, db, entries } = fixture(t);
  const provider = mockDavWrites(t);
  const { uploadId: id, status } = await call(env, init, plan);
  assert.equal(status, 200);
  assert.equal((await send(env, id)).status, 200);
  const previous = [...entries];
  const row = () => db.prepare('SELECT phase, receipt, outcome FROM staged_upload_sessions WHERE upload_id=?').get(id);
  const before = row();
  const broken = { ...env, DB: { prepare() { throw new Error('fixture: D1 unreachable'); } } };
  for (const result of [await call(broken, init, plan), await finish(broken, id)]) {
    assert.equal(result.status, 503);
    assert.equal(result.code, 'STAGED_COMMIT_UNAVAILABLE');
    assert.equal(result.retryable, true);
  }
  assert.deepEqual([...entries], previous, 'D1 failure neither consumes parts nor creates shadow KV state');
  assert.deepEqual(row(), before);
  assert.equal(db.prepare('SELECT count(*) AS n FROM staged_upload_sessions').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 0);
  assert.equal(provider.puts, 0);

  const done = await finish(env, id);
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal((await finish(env, id)).src, done.src);
  assert.equal(row().phase, 'done');
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 1);
  assert.equal(provider.puts, 1);
  assert.deepEqual([...provider.objects.values()], [bytes]);
});

test('concurrent completion of one staged task stores and publishes a single result', { timeout: 5_000 }, async t => {
  const { env, db } = fixture(t);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const provider = mockDavWrites(t, async attempt => {
    if (attempt !== 1) return;
    entered.resolve();
    await resume.promise;
  });
  const { uploadId: id, status } = await call(env, init, plan);
  assert.equal(status, 200);
  assert.equal((await send(env, id)).status, 200);
  const primary = finish(env, id);
  try {
    // Fail promptly if the primary finishes instead of reaching the provider.
    await Promise.race([entered.promise, primary.then(result => assert.fail(JSON.stringify(result)))]);
    const other = await finish(env, id);
    assert.equal(other.status, 409);
    assert.equal(other.code, 'UPLOAD_RESULT_UNKNOWN');
    assert.equal(other.retryable, false);
    assert.equal(db.prepare('SELECT phase FROM staged_upload_sessions').get().phase, 'writing');
    assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 0);
    assert.equal(provider.puts, 1);
  } finally {
    resume.resolve();
    await primary;
  }
  const done = await primary;
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.deepEqual(await finish(env, id), done);
  const rows = db.prepare('SELECT kv_key, file_size FROM files').all();
  assert.equal(rows.length, 1);
  assert.equal(done.src, '/file/' + rows[0].kv_key);
  assert.equal(rows[0].file_size, bytes.byteLength);
  assert.equal(db.prepare("SELECT count(*) AS n FROM staged_upload_sessions WHERE phase='done'").get().n, 1);
  assert.equal(provider.puts, 1);
  assert.deepEqual([...provider.objects.values()], [bytes]);
});

test('opt-in staged init, primary resume, authenticated upload and terminal replay do not need a KV task/receipt', async t => {
  const {env, db, entries}=fixture(t);
  let puts=0;
  t.mock.method(globalThis,'fetch', async (_,o) => { assert.equal(o.method,'PUT');puts++;return new Response('',{status:201,headers:{ETag:'"one"'}}); });
  const first=await call(env,init,plan), id=first.uploadId;
  assert.equal(first.status,200,JSON.stringify(first)); assert.match(id,/^d1[0-9a-f]{32}$/);
  assert.ok(!entries.has('upload:'+id)); assert.ok(!entries.has('resume-map:admin:'+fileId));
  // Disabling enrollment drains this cohort; the old id and fingerprint still find the D1 contract.
  env.UPLOAD_STAGED_SESSIONS_D1='0';
  assert.equal((await call(env,init,plan)).uploadId,id);
  assert.equal((await call({...env,BASIC_USER:'other'},get,null,'?uploadId='+id)).status,403);
  assert.equal((await send(env,id)).status,200);
  const resumed=await call(env,init,{...plan,uploadId:id}); assert.deepEqual(resumed.uploadedChunks,[0]);
  assert.equal(resumed.partChecksums[0],digest);
  const done=await finish(env,id); assert.equal(done.status,200,JSON.stringify(done));
  assert.equal(puts,1); assert.ok(!entries.has('upload-done:'+id));
  assert.equal(db.prepare('SELECT phase FROM staged_upload_sessions').get().phase,'done');
  assert.equal(db.prepare('SELECT contract FROM staged_upload_sessions').get().contract,null);
  assert.equal((await finish(env,id)).src,done.src);
  assert.equal((await call(env,init,{...plan,uploadId:id,recoverCompleted:true})).result.src,done.src);
  assert.equal((await call(env,complete,{uploadId:id,partChecksums:['0'.repeat(64)]})).status,409);
  assert.equal((await call({...env,BASIC_USER:'other'},complete,{uploadId:id,partChecksums:[digest]})).status,403);
  assert.equal((await call(env,abort,{uploadId:id})).alreadyCompleted,true);
  assert.equal(puts,1);
  assert.doesNotMatch((await call(env,init,{...plan,resume:false})).uploadId,/^d1[0-9a-f]{32}$/);
});

test('authoritative D1 discovers an existing sampled session even without either enrollment flag', async t => {
  const { env, db, entries } = fixture(t);
  const provider = mockDavWrites(t);
  const original = await rootCall(env, init, plan);
  assert.equal(original.status, 200, JSON.stringify(original));
  assert.match(original.uploadId, /^d1[0-9a-f]{32}$/);
  const id = original.uploadId;
  const row = () => db.prepare('SELECT * FROM staged_upload_sessions').get();
  const before = row(), priorEntries = [...entries];
  // No upload ID is deliberately provided: a freshly reopened client has only
  // the sampled fingerprint. Enrollment and D1-required flags may both be absent.
  for (const current of [env, { ...env, UPLOAD_STAGED_SESSIONS_D1: undefined },
    { ...env, KVAULT_REQUIRE_D1: undefined }, withoutFlags(env)]) {
    const resumed = await rootCall(current, init, plan);
    assert.equal(resumed.status, 200, JSON.stringify(resumed));
    assert.equal(resumed.uploadId, id);
    assert.equal((await rootCall(current, init, { ...plan, uploadId: id })).uploadId, id);
    assert.equal(stagedCount(db), 1);
    assert.deepEqual(row(), before);
    assert.deepEqual([...entries], priorEntries, 'discovery must not allocate a shadow KV task or resume map');
    assert.equal(provider.puts, 0);
  }
  const off = withoutFlags(env);
  assert.equal((await rootCall(off, get, null, '?uploadId=' + id)).uploadId, id);
  assert.equal((await rootCall(off, chunk, bytes, '?uploadId=' + id + '&chunkIndex=0', {
    'Content-Length': String(bytes.length), 'X-Chunk-SHA256': digest, 'Content-Type': 'application/octet-stream',
  })).status, 200);
  const resumed = await rootCall(off, init, plan);
  assert.equal(resumed.uploadId, id);
  assert.deepEqual(resumed.uploadedChunks, [0]);
  assert.deepEqual((await rootCall(off, get, null, '?uploadId=' + id)).uploadedChunks, [0]);
  assert.equal(provider.puts, 0);

  const done = await rootCall(off, complete, { uploadId: id, partChecksums: [digest] });
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal((await rootCall(off, complete, { uploadId: id, partChecksums: [digest] })).src, done.src);
  assert.equal((await rootCall(off, init, { ...plan, uploadId: id, recoverCompleted: true })).result.src, done.src);
  assert.equal(stagedCount(db), 1);
  assert.equal(row().phase, 'done');
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 1);
  assert.ok(!entries.has('upload:' + id));
  assert.ok(!entries.has('resume-map:admin:' + fileId));
  assert.equal(provider.puts, 1);
  assert.deepEqual([...provider.objects.values()], [bytes]);
});

test('a failed staged fingerprint lookup without flags rejects rather than allocating another task', async t => {
  const { env, db, entries } = fixture(t);
  const provider = mockDavWrites(t);
  const { uploadId: id } = await rootCall(env, init, plan);
  assert.match(id, /^d1[0-9a-f]{32}$/);
  const before = db.prepare('SELECT * FROM staged_upload_sessions').get();
  const priorEntries = [...entries];
  let lookupFails = true;
  const prepare = env.DB.prepare;
  t.mock.method(env.DB, 'prepare', sql => {
    if (lookupFails && sql.includes('SELECT upload_id FROM staged_upload_sessions WHERE owner_id=')) {
      throw new Error('fixture unavailable fingerprint query');
    }
    return prepare(sql);
  });
  const off = withoutFlags(env);
  const failed = await rootCall(off, init, plan);
  assert.equal(failed.status, 503, JSON.stringify(failed));
  assert.equal(failed.code, 'STAGED_COMMIT_UNAVAILABLE');
  assert.equal(failed.retryable, true);
  assert.deepEqual([...entries], priorEntries);
  assert.equal(stagedCount(db), 1);
  assert.deepEqual(db.prepare('SELECT * FROM staged_upload_sessions').get(), before);
  assert.equal(provider.puts, 0);

  // Failed root identity admission also remains fail-closed without a new task.
  const bad = await rootCall({ ...off, DB: { ...off.DB, prepare() { throw new Error('fixture D1 unavailable'); } } }, init, plan);
  assert.equal(bad.status, 503);
  assert.equal(bad.code, 'D1_UNAVAILABLE');
  assert.deepEqual([...entries], priorEntries);
  lookupFails = false;
  assert.equal((await rootCall(off, init, plan)).uploadId, id);
  assert.equal(stagedCount(db), 1);
  assert.deepEqual([...entries], priorEntries);
  assert.equal(provider.puts, 0);
});

test('a concurrent authority cache invalidation must not bypass bound-D1 discovery', async t => {
  const { env, db, entries } = fixture(t);
  const provider = mockDavWrites(t);
  const original = await rootCall(env, init, plan);
  assert.equal(original.status, 200);
  assert.match(original.uploadId, /^d1[0-9a-f]{32}$/);
  const before = db.prepare('SELECT * FROM staged_upload_sessions').get();
  const priorEntries = [...entries];
  const off = withoutFlags(env);
  let hidden = false;
  const kvGet = env.img_url.get;
  t.mock.method(env.img_url, 'get', async (key, ...args) => {
    // Model temporary invisibility, not actual marker or accounting deletion.
    // The unrelated best-effort recent-task list cannot prove session absence.
    if (hidden && ['config:d1-authority', 'user-recent:admin'].includes(key)) return null;
    return kvGet(key, ...args);
  });
  const outer = await rootCall(off, init, plan, '', {}, async () => {
    // Root already admitted this request. Another valid request observes the
    // missing marker and clears the shared authority cache on failure.
    hidden = true;
    const concurrent = await rootCall(off, init, plan);
    assert.equal(concurrent.status, 503);
    assert.equal(concurrent.code, 'D1_UNAVAILABLE');
  });
  assert.equal(outer.status, 503, JSON.stringify(outer));
  assert.equal(outer.code, 'STAGED_COMMIT_UNAVAILABLE');
  assert.equal(outer.retryable, true);
  assert.deepEqual([...entries], priorEntries);
  assert.equal(stagedCount(db), 1);
  assert.deepEqual(db.prepare('SELECT * FROM staged_upload_sessions').get(), before);
  assert.equal(provider.puts, 0);

  hidden = false;
  assert.equal((await rootCall(off, init, plan)).uploadId, original.uploadId);
  assert.equal(stagedCount(db), 1);
  assert.deepEqual([...entries], priorEntries);
  assert.equal(provider.puts, 0);
});

test('confirmed absence keeps new enrollment opt-in; ordinary transfer contracts still commit metadata to D1', async t => {
  for (const [name, required, enrollment, requested, expected] of [
    ['both', '1', '1', plan, 'staged'],
    ['require-only', '1', undefined, plan, 'ordinary'],
    ['enrollment-only', undefined, '1', plan, 'refused'],
    ['neither', undefined, undefined, plan, 'ordinary'],
    ['unsampled', '1', '1', { ...plan, fileId: 'fixture-unsampled' }, 'ordinary'],
  ]) {
    await t.test(name, async t => {
      const { env, db, entries } = fixture(t);
      const provider = mockDavWrites(t);
      const current = { ...env, KVAULT_REQUIRE_D1: required, UPLOAD_STAGED_SESSIONS_D1: enrollment };
      // Warm the schema before measuring only the genuine admitted route.
      await requireOperationalD1(current);
      const queries = [], reads = [];
      const prepare = env.DB.prepare;
      const kvGet = env.img_url.get;
      t.mock.method(env.DB, 'prepare', sql => { queries.push(sql); return prepare(sql); });
      t.mock.method(env.img_url, 'get', async (...args) => { reads.push(args[0]); return kvGet(...args); });
      const priorEntries = [...entries];
      const result = await rootCall(current, init, requested);
      const counts = { queries: queries.length, reads: reads.length,
        identity: queries.filter(sql => sql.includes('SELECT database_id, ready_at, CASE')).length,
        fingerprint: queries.filter(sql => sql.includes('SELECT upload_id FROM staged_upload_sessions WHERE owner_id=')).length,
        markers: reads.filter(key => key === 'config:d1-authority' || key === 'config:d1-migration').length };
      t.diagnostic(JSON.stringify(counts));
      if (expected === 'refused') {
        assert.equal(result.status, 503, JSON.stringify(result));
        assert.equal(result.code, 'STAGED_COMMIT_UNAVAILABLE');
        assert.deepEqual([...entries], priorEntries);
        assert.equal(stagedCount(db), 0);
      } else {
        assert.equal(result.status, 200, JSON.stringify(result));
        const id = result.uploadId;
        if (expected === 'staged') {
          assert.match(id, /^d1[0-9a-f]{32}$/);
          assert.equal(stagedCount(db), 1);
          // Ordinary init accounting is still written to KV; no shadow
          // transfer contract or fingerprint mapping should be created.
          assert.ok(!entries.has('upload:' + id));
          assert.ok(!entries.has('resume-map:admin:' + requested.fileId));
        } else {
          assert.match(id, /^[0-9a-f]{32}$/);
          assert.equal(stagedCount(db), 0);
          assert.equal(JSON.parse(entries.get('upload:' + id).value).commitBackend, 'd1');
          assert.equal(entries.get('resume-map:admin:' + requested.fileId).value, id);
          assert.equal((await rootCall(current, init, requested)).uploadId, id);
        }
      }
      assert.equal(provider.puts, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 0);
      if (name === 'neither') {
        assert.equal(counts.fingerprint, 1);
        assert.equal(counts.identity, 2);
        assert.equal(counts.markers, 4);
        assert.equal((await rootCall(current, chunk, bytes, '?uploadId=' + result.uploadId + '&chunkIndex=0', {
          'Content-Length': String(bytes.length), 'X-Chunk-SHA256': digest, 'Content-Type': 'application/octet-stream',
        })).status, 200);
        const done = await rootCall(current, complete, { uploadId: result.uploadId, partChecksums: [digest] });
        assert.equal(done.status, 200, JSON.stringify(done));
        assert.equal(stagedCount(db), 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 1);
        assert.equal(provider.puts, 1);
        assert.deepEqual([...provider.objects.values()], [bytes]);
      } else if (name === 'unsampled') {
        assert.equal(counts.fingerprint, 0);
        assert.equal(counts.identity, 1);
        assert.equal(counts.markers, 2);
      }
    });
  }
});

test('durable D1 completion cleans only its staged bytes, even after disabling enrollment', async t => {
  const {env, db, entries} = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 201, headers: { ETag: '"one"' } }));
  const { uploadId: id } = await call(env, init, plan);
  assert.equal((await send(env,id)).status, 200);
  env.UPLOAD_STAGED_SESSIONS_D1 = '0';
  const chunkKey = 'chunk:' + id + ':0';
  const ownerKey = 'user-multiparts:admin';
  const sentinel = { value: JSON.stringify([{ uploadId: 'active-r2-fixture' }]), expirationTtl: 7200 };
  entries.set(ownerKey, sentinel);

  const operations = [];
  const deletionPhases = [];
  const d1Queries = [];
  const prepare = env.DB.prepare;
  t.mock.method(env.DB, 'prepare', query => {
    d1Queries.push(query);
    return prepare(query);
  });
  for (const op of ['get', 'list', 'delete', 'put']) {
    const run = env.img_url[op];
    t.mock.method(env.img_url, op, async (key, ...args) => {
      if (op === 'delete' && key === chunkKey) {
        deletionPhases.push(db.prepare('SELECT phase FROM staged_upload_sessions WHERE upload_id=?').get(id).phase);
      }
      operations.push([op, typeof key === 'string' ? key : key.prefix]);
      return run(key, ...args);
    });
  }

  // If the receipt write fails, retain the staged bytes and do not schedule cleanup.
  const jobs = [];
  const completeWithWait = () => call(env, complete, { uploadId:id, partChecksums:[digest] }, '', {}, promise => jobs.push(promise));
  db.exec("CREATE TRIGGER block_done BEFORE UPDATE OF phase ON staged_upload_sessions WHEN NEW.phase='done' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.equal((await completeWithWait()).code, 'STAGED_COMMIT_UNAVAILABLE');
  assert.equal(jobs.length, 0);
  assert.ok(entries.has(chunkKey));
  assert.ok(!operations.some(([op]) => op === 'delete'));
  db.exec('DROP TRIGGER block_done');
  operations.length = 0;
  const done = await completeWithWait();
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.ok(jobs.length > 0);
  await Promise.all(jobs);
  assert.ok(!entries.has(chunkKey));
  assert.deepEqual(deletionPhases, ['done']);
  assert.deepEqual(entries.get(ownerKey), sentinel);
  assert.deepEqual(operations.filter(([, key]) =>
    key === chunkKey || key === 'upload:' + id || key === ownerKey ||
    key?.startsWith('part-state:' + id + ':') || key === 'resume-map:admin:' + fileId
  ), [['delete', chunkKey]]);
  assert.ok(!d1Queries.some(query => /^DELETE FROM upload_parts WHERE upload_id =/.test(query)));
  assert.equal((await finish(env,id)).src, done.src);
});

test('D1 cancel and provider write compete atomically; ambiguous physical write cannot be resent',async t=>{
  const {env,db}=fixture(t);
  let puts=0, entered, finishPut;
  const begun=new Promise(r=>{entered=r;});
  const gate=new Promise(r=>{finishPut=r;});
  t.mock.method(globalThis,'fetch',async()=>{puts++; entered();await gate;throw Error('fixture: response lost');});
  const id=(await call(env,init,plan)).uploadId; assert.equal((await send(env,id)).status,200);
  const pending=finish(env,id);
  await begun;
  const cancelled=await call(env,abort,{uploadId:id});
  assert.equal(cancelled.code,'UPLOAD_RESULT_UNKNOWN'); assert.equal((await finish(env,id)).status,409);
  finishPut();assert.equal((await pending).code,'UPLOAD_RESULT_UNKNOWN');
  assert.equal((await finish(env,id)).code,'UPLOAD_RESULT_UNKNOWN');
  assert.equal(db.prepare('SELECT phase FROM staged_upload_sessions').get().phase,'writing');
  assert.equal(puts,1);
  assert.equal((await call(env,init,{...plan,uploadId:id,recoverCompleted:true})).code,'UPLOAD_RESULT_UNKNOWN');
  assert.equal((await call(env,get,null,'?uploadId='+id)).code,'UPLOAD_RESULT_UNKNOWN');
  const id2=(await call(env,init,{...plan,resume:false})).uploadId;
  assert.equal((await call(env,abort,{uploadId:id2})).canceled,true);
  assert.equal((await send(env,id2)).status,404);
  assert.equal((await finish(env,id2)).status,409);
  assert.equal(puts,1);
});

test('lost original D1 or swapped DB fails closed; old IDs still use KV; expired contracts never fall back to shadow KV',async t=>{
  const {env,db,entries}=fixture(t); const other=makeMigratedEnv();t.after(()=>other._db.close());
  const id=(await call(env,init,plan)).uploadId;
  entries.set('upload:'+id,{value:db.prepare('SELECT contract FROM staged_upload_sessions').get().contract});
  for(const DB of [null,other.DB]) {
    const wrong={...env,DB};
    assert.equal((await call(wrong,init,plan)).code,'STAGED_COMMIT_UNAVAILABLE');
    assert.equal((await call(wrong,get,null,'?uploadId='+id)).status,503);
    assert.equal((await finish(wrong,id)).status,503);
    assert.equal((await call(wrong,abort,{uploadId:id})).status,503);
  }
  assert.equal((await call(env,get,null,'?uploadId='+id)).status,200);
  db.prepare('UPDATE staged_upload_sessions SET expires_at=0 WHERE upload_id=?').run(id);
  assert.equal((await call(env,get,null,'?uploadId='+id)).status,404);
  assert.equal((await call(env,init,{...plan,uploadId:id})).code,'UPLOAD_RESULT_UNKNOWN');
  const legacy=(await call({...env,UPLOAD_STAGED_SESSIONS_D1:'0'},init,{...plan,resume:false})).uploadId;
  assert.match(legacy,/^[a-f0-9]{32}$/);
  assert.equal((await call(env,get,null,'?uploadId='+legacy)).uploadId,legacy);
});

test('a lost init response or concurrent init cannot create two active contracts; a privacy change needs an explicit restart', async t => {
  const {env,db}=fixture(t);
  const [a,b]=await Promise.all([call(env,init,plan),call(env,init,plan)]);
  const ids=[a,b].filter(r=>r.status===200).map(r=>r.uploadId);
  assert.ok(ids.length);
  assert.equal(new Set(ids).size,1);
  assert.equal((await call(env,init,plan)).uploadId,ids[0]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM staged_upload_sessions').get().n,1);
  const protectedPlan={...plan,shareOptions:{password:'sample-password'}};
  assert.equal((await call(env,init,protectedPlan)).code,'UPLOAD_CONTRACT_CHANGED');
  const fresh=await call(env,init,{...protectedPlan,resume:false});
  assert.equal(fresh.status,200); assert.notEqual(fresh.uploadId,ids[0]);
});

test('D1 stored receipt survives missing staged bytes, publication failure, post-publication edits and lost final response',async t=>{
  const {env,db,entries}=fixture(t);
  const provider = mockDavWrites(t);
  const id=(await call(env,init,plan)).uploadId;
  assert.equal((await send(env,id)).status,200);
  db.exec("CREATE TRIGGER block_file BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  const failed = await finish(env, id);
  assert.equal(failed.status, 500);
  assert.equal(failed.code, 'METADATA_WRITE_FAILED');
  assert.equal(failed.src, undefined);
  assert.equal(db.prepare('SELECT phase FROM staged_upload_sessions').get().phase,'stored');
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 0);
  assert.equal(provider.puts, 1);
  assert.deepEqual([...provider.objects.values()], [bytes]);
  const bodyKey='chunk:'+id+':0'; assert.equal(entries.delete(bodyKey),true);
  for (const req of [await call(env,init,{...plan,uploadId:id,recoverCompleted:true}),await call(env,get,null,'?uploadId='+id)]) {
    assert.equal(req.status,200); assert.deepEqual(req.uploadedChunks,[0]); assert.equal(req.partChecksums[0],digest);
  }
  assert.equal((await call(env,abort,{uploadId:id})).code,'UPLOAD_RESULT_UNKNOWN');
  db.exec("DROP TRIGGER block_file; CREATE TRIGGER block_outcome BEFORE UPDATE OF phase ON staged_upload_sessions WHEN NEW.phase='done' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.equal((await finish(env,id)).code,'STAGED_COMMIT_UNAVAILABLE');
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,1);
  db.exec("UPDATE files SET file_name='renamed-by-owner',liked=1; DROP TRIGGER block_outcome");
  const result=await finish(env,id); assert.equal(result.status,200,JSON.stringify(result));
  assert.equal(db.prepare('SELECT file_name FROM files').get().file_name,'renamed-by-owner');
  assert.equal(db.prepare('SELECT liked FROM files').get().liked,1);
  assert.equal(db.prepare('SELECT phase FROM staged_upload_sessions').get().phase,'done');
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n, 1);
  assert.deepEqual(await finish(env, id), result);
  assert.equal(provider.puts, 1);
  assert.deepEqual([...provider.objects.values()], [bytes]);
});


test('an occupied alias only permits authenticated recovery of the same staged contract',async t=>{
  const {env}=fixture(t);
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:201,headers:{ETag:'"one"'}}));
  const aliasPlan={...plan,shareOptions:{slug:'staged-demo-alias'}};
  const started=await call(env,init,aliasPlan); assert.equal(started.status,200,JSON.stringify(started));
  const id=started.uploadId;
  assert.equal((await send(env,id)).status,200);
  const done=await finish(env,id); assert.equal(done.status,200,JSON.stringify(done));
  const resumed=await call(env,init,{...aliasPlan,uploadId:id,recoverCompleted:true});
  assert.equal(resumed.result?.src,done.src,JSON.stringify(resumed));
  assert.equal((await call(env,init,{...aliasPlan,resume:false})).code,'SLUG_CONFLICT');
});


test('a password-protected D1 session stores only a salted verifier, stays protected on publication, and cannot change protection via replay',async t=>{
  const {env,db}=fixture(t);
  const valid='private-fixture-phrase';
  const protectedPlan={...plan,shareOptions:{password:valid}};
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:201,headers:{ETag:'"one"'}}));
  const {uploadId:id}=await call(env,init,protectedPlan); assert.ok(id);
  const row=db.prepare('SELECT contract FROM staged_upload_sessions WHERE upload_id=?').get(id);
  assert.ok(!row.contract.includes(valid));
  const before=JSON.parse(row.contract).stagedShareProtection;
  assert.equal(await verifySharePassword(before,valid),'ok'); assert.equal(await verifySharePassword(before,'wrong'),'invalid');
  assert.equal((await call(env,init,{...protectedPlan,uploadId:id})).uploadId,id);
  assert.equal((await call(env,init,{...plan,uploadId:id})).code,'UPLOAD_CONTRACT_CHANGED');
  assert.equal((await send(env,id)).status,200);
  const done=await finish(env,id); assert.equal(done.status,200,JSON.stringify(done));
  const published=db.prepare('SELECT share_password_salt AS sharePasswordSalt,share_password_hash AS sharePasswordHash FROM files').get();
  assert.equal(published.sharePasswordHash,before.sharePasswordHash);
  assert.equal(await verifySharePassword(published,valid),'ok'); assert.equal(await verifySharePassword(published,''),'missing');
  assert.ok(!db.prepare('SELECT outcome FROM staged_upload_sessions WHERE upload_id=?').get(id).outcome.includes(valid));
  const recovered=await call(env,init,{...protectedPlan,uploadId:id,recoverCompleted:true});
  assert.equal(recovered.result.src,done.src); assert.ok(!JSON.stringify(recovered).includes(before.sharePasswordHash));
  assert.equal((await call(env,init,{...plan,uploadId:id,recoverCompleted:true})).code,'UPLOAD_CONTRACT_CHANGED');
});

for (const storageMode of ['webdav', 's3']) {
  test(`${storageMode} staged KV chunks prefer exact native reads and store the precise payload`, t => verifyNativeStagedChunk(t, storageMode));
}

async function verifyNativeStagedChunk(t, storageMode) {
  const { env, entries } = fixture(t);
  if (storageMode === 's3') Object.assign(env, {
    S3_ENDPOINT: 'https://s3.fixture.invalid', S3_BUCKET: 'fixture', S3_REGION: 'us-east-1',
    S3_ACCESS_KEY_ID: 'fixture-id', S3_SECRET_ACCESS_KEY: 'fixture-local-only', S3_NATIVE_MULTIPART: '0',
  });
  const { uploadId, chunkBackend } = await call(env, init, { ...plan, storageMode });
  assert.equal(chunkBackend, 'kv');
  const checks = [];
  const body = {
    getReader(options) {
      assert.deepEqual(options, { mode: 'byob' });
      return {
        async readAtLeast(min, view) {
          checks.push('payload');
          assert.equal(min, bytes.length);
          assert.equal(view.byteLength, bytes.length);
          // A result backed by a wider buffer still writes only the payload.
          return { done: false, value: Uint8Array.of(0, ...bytes, 0).subarray(1, 1 + bytes.length) };
        },
        async read(view) {
          checks.push('eof');
          assert.equal(view.byteLength, 1);
          return { done: true };
        },
        releaseLock() { checks.push('released'); },
      };
    },
  };
  const request = new Request('https://fixture.invalid/api/chunked-upload/chunk?uploadId=' + uploadId + '&chunkIndex=0', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa('admin:fixture'), 'Content-Length': String(bytes.length),
      'X-Chunk-SHA256': digest, 'Content-Type': 'application/octet-stream' },
  });
  Object.defineProperty(request, 'body', { value: body });
  const res = await chunk({ env, request });
  assert.equal(res.status, 200);
  assert.deepEqual(checks, ['payload', 'eof', 'released']);
  const stored = entries.get('chunk:' + uploadId + ':0');
  assert.deepEqual(new Uint8Array(stored.value), bytes);
  assert.equal(stored.metadata.sha256, digest);
}

test('exact native upload reads preserve length checks, cancellation and stream failures', async () => {
  for (const mode of ['exact', 'short', 'long', 'errored', 'fallback']) {
    const events = [];
    const failure = new Error('fixture read interrupted');
    const body = {
      getReader(options) {
        if (!options) {
          assert.equal(mode, 'fallback');
          const fallback = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
          return fallback.getReader();
        }
        const reader = {
          async read() {
            assert.notEqual(mode, 'fallback');
            events.push('probe');
            return { done: mode !== 'long' };
          },
          async cancel() { events.push('cancel'); },
          releaseLock() { events.push('release'); },
        };
        if (mode !== 'fallback') reader.readAtLeast = async (_, view) => {
          events.push('payload');
          if (mode === 'errored') throw failure;
          view.set(bytes);
          return { done: mode === 'short', value: mode === 'short' ? view.subarray(0, 1) : view };
        };
        return reader;
      },
    };
    const promise = readExactUploadBytes(body, bytes.length, { preferNativeExact: true });
    if (mode === 'errored') {
      await assert.rejects(promise, e => e === failure);
      assert.deepEqual(events, ['payload', 'release']);
    } else if (mode === 'short' || mode === 'long') {
      assert.equal(await promise, null);
      assert.deepEqual(events, mode === 'short' ? ['payload', 'release'] : ['payload', 'probe', 'cancel', 'release']);
    } else {
      assert.deepEqual(new Uint8Array(await promise), bytes);
      assert.deepEqual(events, mode === 'exact' ? ['payload', 'probe', 'release'] : ['release']);
    }
  }
});


test('S3 staged assembly validates variable-width KV streams and publishes one replayable buffer', async t => {
  const native = ReadableStreamBYOBReader.prototype;
  const previous = Object.getOwnPropertyDescriptor(native, 'readAtLeast');
  // Model workerd's retained backing on short and empty reads with Node's
  // public BYOB reader (Node's min semantics differ when close is pending).
  Object.defineProperty(native, 'readAtLeast', { configurable:true, async value(min, view) {
    const start = view.byteOffset, capacity = view.byteLength;
    let backing = view.buffer, length = 0;
    while (length < min) {
      const { done, value } = await this.read(new Uint8Array(backing, start + length, capacity - length));
      backing = value.buffer;
      if (done) break;
      length += value.byteLength;
    }
    return { done:length===0, value:new Uint8Array(backing, start, length) };
  } });
  t.after(() => {
    if (previous) Object.defineProperty(native, 'readAtLeast', previous);
    else delete native.readAtLeast;
  });
  function source(parts, { fail = false, portable = false } = {}) {
    const list = parts.map(x => Uint8Array.from(x));
    return new ReadableStream({
      ...(portable ? {} : { type:'bytes' }),
      start(controller) {
        for (const part of list) controller.enqueue(part);
        if (!fail) controller.close();
      },
      pull(controller) {
        if (fail) controller.error(new Error('fixture late body read failure'));
      },
    });
  }
  const hashes = chunks => chunks.map(x => createHash('sha256').update(Uint8Array.from(x)).digest('hex'));
  for (const scenario of [
    { parts:[[[1,2]], [], [[3],[4,5]]], size:5, portableAt:2, verifiedParts:[[1,2],[],[3,4,5]] },
    { parts:[[[1,2,3,4,5]], []], size:5, verifiedParts:[[1,2,3,4,5],[]], atCapacity:true },
    { parts:[[[1,2]], null], size:5, code:'CHUNK_MISSING' },
    { parts:[[[1,2]], [[3]]], size:5, code:'CHUNK_TOTAL_MISMATCH' },
    { parts:[[[1,2]], [[3,4,5],[6]]], size:5, code:'CHUNK_OVERFLOW' },
    { parts:[[[1,2]], [[3,4,5],[6]]], size:5, failAt:1, code:'CHUNK_READ_RETRY' },
    { parts:[[[1,2]], [[5,4,3]]], size:5, verifiedParts:[[1,2],[3,4,5]], code:'CHUNKS_INCOMPLETE' },
  ]) {
    const { env } = fixture(t);
    Object.assign(env,{ S3_ENDPOINT:'https://s3.invalid', S3_BUCKET:'fixture', S3_REGION:'us-east-1',
      S3_ACCESS_KEY_ID:'fixture-id', S3_SECRET_ACCESS_KEY:'fixture-local-only' });
    const id = '9'.repeat(32), reads = [], puts = [], getEntry = env.img_url.get;
    t.mock.method(env.img_url, 'get', async (key, opts) => {
      if (!key.startsWith('chunk:'+id+':')) return getEntry(key, opts);
      reads.push(opts.type);
      const index = Number(key.split(':').at(-1));
      const part = scenario.parts[index];
      if (!part) return null;
      const stream = source(part,{portable:scenario.portableAt===index, fail:scenario.failAt===index});
      return opts.type === 'stream' ? stream : new Response(stream).arrayBuffer();
    });
    const fetch = t.mock.method(globalThis, 'fetch', async (_, opts) => {
      puts.push({ isArrayBuffer:opts.body instanceof ArrayBuffer, replay:opts.redirect ?? 'follow', bytes:[...new Uint8Array(opts.body)] });
      return new Response(null,{status:200,headers:{ ETag:'"fixture"' }});
    });
    try {
      const result = await prepareStagedPublication({ env, request:new Request('https://fixture.invalid') }, {
        uploadId:id, taskData:{ fileName:'payload.bin', storageMode:'s3', chunkBackend:'kv', ownerId:'admin' },
        storageType:'s3', totalChunks:scenario.parts.length, fileSizeNum:scenario.size,
        expectedChecksums:scenario.verifiedParts ? hashes(scenario.verifiedParts) : null,
        fileExtension:'bin', folderPath:'',
      });
      assert.deepEqual(reads, scenario.atCapacity ? ['stream','arrayBuffer'] : scenario.parts.map(()=>'stream'));
      if (scenario.code) {
        assert.equal((await result.json()).code,scenario.code);
        assert.deepEqual(puts,[]);
      } else {
        assert.equal(result.staging.chunkBackend,'kv');
        assert.deepEqual(puts,[{ isArrayBuffer:true,replay:'follow',bytes:[1,2,3,4,5] }]);
      }
    } finally { fetch.mock.restore(); }
  }
});
