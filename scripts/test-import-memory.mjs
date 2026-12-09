// Route-level regression tests. No real origin, storage or token is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { onRequestPost } from '../functions/api/v1/import.js';
import { base64RequestBody } from '../functions/utils/upload-byte-stream.js';

const env = {
  S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
  WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'test', WEBDAV_PASSWORD: 'test',
  GITHUB_REPO: 'test/images', GITHUB_TOKEN: 'fixture', GITHUB_BRANCH: 'fixture',
  HF_REPO: 'test/images', HF_TOKEN: 'fixture',
};
function image(size) {
  const a = Uint8Array.from({ length: size }, (_, i) => i % 251);
  a.set([137,80,78,71,13,10,26,10]); return a;
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function source(bytes, headers = {}, step = 1703, cancel) {
  let offset = 0;
  return new Response(new ReadableStream({
    pull(c) {
      if (offset === bytes.length) { c.close(); return; }
      const part = bytes.subarray(offset, offset + step);
      c.enqueue(part);
      offset += part.length;
    }, cancel,
  }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'image/png', ...headers } });
}
function run(storage, bindings = {}, token, extra) {
  return onRequestPost({
    request: new Request('https://vault.example/api/v1/import', {
      method: 'POST', body: JSON.stringify({ storage, url: 'https://origin.example/photo.png', ...extra }),
    }),
    env: { ...env, ...bindings }, data: { apiToken: token || { id: 'fixture' } },
  });
}

// Exercise the Workers incremental digest branch as well as Node's native
// subtle.digest fallback. Never replace native DigestStream outside this test.
function installDigest(t) {
  if (crypto.DigestStream) return;
  class DigestStream extends WritableStream {
    constructor(algorithm) {
      const hash = createHash(algorithm.toLowerCase().replace('-', ''));
      let resolve, reject;
      const digest = new Promise((a, b) => { resolve=a; reject=b; });
      super({
        write(value) { hash.update(value); },
        close() { const b=hash.digest(); resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); },
        abort(error) { reject(error); },
      });
      this.digest = digest;
    }
  }
  Object.defineProperty(crypto, 'DigestStream', { value: DigestStream, configurable: true });
  t.after(() => { delete crypto.DigestStream; });
}

for (const storage of ['r2','s3','webdav','github']) {
  test('v1 import sends an unknown-length source once to binary ' + storage, async t => {
    installDigest(t);
    const bytes = image(1024 * 1024 + 741), sha = digest(bytes);
    let sourceReads = 0, writes = 0;
    async function consume(body) {
      writes++;
      assert.ok(body instanceof ReadableStream);
      const hash = createHash('sha256'); let total = 0, largest = 0;
      for await (const block of body) { hash.update(block); total += block.byteLength; largest = Math.max(largest, block.byteLength); }
      assert.equal(total, bytes.length);
      assert.equal(hash.digest('hex'), sha);
      assert.ok(largest <= 64 * 1024);
    }
    t.mock.method(globalThis, 'fetch', async (target, options) => {
      const url = new URL(target);
      if (url.hostname === 'origin.example') { sourceReads++; return source(bytes); }
      if (url.pathname.endsWith('/releases/latest')) return Response.json({ id: 7, upload_url: 'https://uploads.example/asset{?name}' });
      if (url.pathname.endsWith('/releases/7/assets')) return Response.json([]);
      const headers = new Headers(options.headers);
      assert.equal(headers.get('Content-Length'), String(bytes.length));
      assert.equal(options.redirect, 'manual');
      if (storage === 's3') assert.equal(headers.get('x-amz-content-sha256'), sha);
      await consume(options.body);
      return storage === 'github' ? Response.json({ id: 1, name: 'fixture' }) : new Response(null, { status: 201 });
    });
    const res = await run(storage, { R2_BUCKET: { async put(key, body) { await consume(body); } } });
    const info = await res.json();
    assert.equal(res.status, 201, JSON.stringify(info));
    assert.equal(info.data.file.size, bytes.length);
    assert.equal(info.data.file.sha256, sha);
    assert.equal(writes, 1);
    assert.equal(sourceReads, 1);
  });
}

for (const storage of ['github','huggingface']) {
  test('v1 import streams byte-exact ' + storage + ' base64 JSON with a known UTF-8 length', async t => {
    const bytes = image(3 * 8192 * 4 + 1), name = 'a「字」"b.png';
    let writes = 0;
    t.mock.method(globalThis, 'fetch', async (target, options = {}) => {
      const url = new URL(target);
      if (url.hostname === 'origin.example') return source(bytes, { 'Content-Length': String(bytes.length) }, 1571);
      if (url.pathname.includes('/preupload/')) return Response.json({ files: [] });
      if (!options.method) return new Response(null, { status: 404 });
      writes++;
      assert.equal(options.redirect, 'manual');
      assert.ok(options.body instanceof ReadableStream);
      const text = await new Response(options.body).text();
      assert.equal(new Headers(options.headers).get('Content-Length'), String(Buffer.byteLength(text)));
      const lines = text.split('\n').map(line => JSON.parse(line));
      const content = storage === 'github' ? lines[0].content : lines[1].value.content;
      assert.equal(content, Buffer.from(bytes).toString('base64'));
      if (storage === 'github') assert.equal(lines[0].branch, env.GITHUB_BRANCH);
      else { assert.equal(lines[0].value.summary, 'Upload ' + name); assert.equal(lines[1].value.encoding, 'base64'); }
      return Response.json({ content: { sha: 'fixture' }, commitOid: 'fixture' });
    });
    const res = await run(storage, { GITHUB_MODE:'contents' }, undefined, { fileName:name });
    const info = await res.json();
    assert.equal(res.status, 201, JSON.stringify(info));
    assert.equal(info.data.file.sha256, digest(bytes));
    assert.equal(writes, 1);
  });
}

test('base64 chunk boundaries preserve triplets, view offsets and non-ASCII framing', async () => {
  for (const length of [24575,24576,24577,49151,49152,49153]) {
    const backing = image(length + 4), bytes = backing.subarray(3, length + 3);
    const { body, length: size } = base64RequestBody(bytes, '{"名":"', '"}');
    const text = await new Response(body).text();
    assert.equal(Buffer.byteLength(text), size);
    assert.equal(JSON.parse(text)['名'], Buffer.from(bytes).toString('base64'));
  }
});

test('encoded lengths are not decoded lengths; identity lengths must be exact', async t => {
  const bytes=image(32);
  let headers, writes=0;
  t.mock.method(globalThis, 'fetch', async () => source(bytes, headers));
  const bucket = { R2_BUCKET: { async put() { writes++; } } };
  for (const length of [31,33]) {
    headers = { 'Content-Length': String(length) };
    const res = await run('r2', bucket);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'IMPORT_UPSTREAM_ERROR');
  }
  assert.equal(writes, 0);
  headers = { 'Content-Length': '24', 'Content-Encoding':'gzip' };
  const res = await run('r2', bucket);
  assert.equal(res.status, 201);
  assert.equal((await res.json()).data.file.sha256, digest(bytes));
  assert.equal(writes, 1);
});

test('import cancels at the actual budget and never contacts a destination', async t => {
  installDigest(t);
  const bytes=image(100);
  let cancelled=false,writes=0, sourceReads=0;
  t.mock.method(globalThis, 'fetch', async () => {
    sourceReads++; return source(bytes, {}, 8, () => { cancelled=true; });
  });
  const res = await run('r2',{R2_BUCKET:{async put(){writes++;}}},{id:'fixture',policies:{maxFileSize:20}});
  assert.equal(res.status,413);
  assert.equal((await res.json()).error.code, 'IMPORT_TOO_LARGE');
  assert.deepEqual([cancelled,writes,sourceReads],[true,0,1]);
});

test('GitHub Contents rejects an oversized declared import before consuming it', async t => {
  let cancelled=false,pulls=0;
  t.mock.method(globalThis,'fetch',async () => new Response(new ReadableStream({
    pull(c){pulls++;c.close();},cancel(){cancelled=true;},
  },{highWaterMark:0}), {headers:{'Content-Length': String(20*1024*1024+1)}}));
  const res=await run('github',{GITHUB_MODE:'contents'});
  assert.equal(res.status,413);
  assert.equal((await res.json()).error.code, 'IMPORT_TOO_LARGE');
  assert.deepEqual([cancelled,pulls],[true,0]);
});
