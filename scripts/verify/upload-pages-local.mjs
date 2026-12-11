// Optional local rehearsal. With the repo's devDependencies installed:
// node scripts/verify/upload-pages-local.mjs --samples 5 [--root /path/to/other/checkout]
// --previous-root /path/to/old/checkout runs the cross-version R2 recovery rehearsal instead.
// --scenario name[,name...] selects a subset (e.g. to compare a baseline with a known failure).
// --wrangler /absolute/path/to/wrangler/bin/wrangler.js can reuse one locked toolchain.
// No remote target or credentials accepted. Timing excludes download and cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { root: { type: 'string' }, 'previous-root': { type: 'string' }, scenario: { type: 'string' }, wrangler: { type: 'string' }, samples: { type: 'string', default: '5' } } });
const root = resolve(values.root ?? fileURLToPath(new URL('../..', import.meta.url)));
const cli = resolve(values.wrangler ?? join(root, 'node_modules/wrangler/bin/wrangler.js'));
const n = Number(values.samples);
assert.ok(Number.isInteger(n) && n >= 1 && n <= 50, 'Use 1–50 samples per scenario.');
const { Miniflare } = createRequire(cli)('miniflare');
const dir = await mkdtemp(join(tmpdir(), 'kvault-pages-transfer-'));
const build = join(dir, 'compiled');
const origin = 'https://upload-rehearsal.invalid';
const basic = 'Basic ' + Buffer.from('fixture:local-only').toString('base64');
const mib = 1024 * 1024;
const fileType = 'application/octet-stream';
const dav = new Map(), telegram = new Map();
let messageId = 0;
let requests = 0, puts = 0;
const blocked = [];

async function outbound(req) {
  const url = new URL(req.url);
  if (url.origin === 'https://tg-fixture.invalid') {
    const method = url.pathname.split('/').pop();
    if (method === 'sendDocument') {
      const file = (await req.formData()).get('document');
      const id = ++messageId;
      telegram.set('fixture_' + id, await file.arrayBuffer());
      return Response.json({ ok: true, result: { message_id: id, document: { file_id: 'fixture_' + id, file_size: file.size } } });
    }
    if (method === 'getFile') {
      const id = url.searchParams.get('file_id');
      assert.ok(telegram.has(id));
      return Response.json({ ok: true, result: { file_id: id, file_path: 'objects/' + id } });
    }
    if (url.pathname.startsWith('/file/') && telegram.has(method)) {
      return new Response(telegram.get(method), { headers: { 'Content-Length': String(telegram.get(method).byteLength) } });
    }
    if (method === 'deleteMessages' || method === 'deleteMessage') {
      const params = await req.json();
      for (const id of params.message_ids ?? [params.message_id]) telegram.delete('fixture_' + id);
      return Response.json({ ok: true, result: true });
    }
    return new Response(null, { status: 404 });
  }
  if (url.origin !== 'https://dav-fixture.invalid') {
    blocked.push(req.method + ' ' + url.origin + url.pathname);
    return new Response(null, { status: 502 });
  }
  const key = url.pathname;
  if (req.method === 'MKCOL') return new Response(null, { status: 201 });
  if (req.method === 'PUT') {
    puts++;
    dav.set(key, await req.arrayBuffer());
    return new Response(null, { status: 201, headers: { ETag: '"fixture"' } });
  }
  if (!dav.has(key)) return new Response(null, { status: 404 });
  if (req.method === 'DELETE') {
    if (req.headers.get('If-Match') !== '"fixture"') return new Response(null, { status: 412 });
    dav.delete(key);
    return new Response(null, { status: 204 });
  }
  if (['GET', 'HEAD'].includes(req.method)) return new Response(req.method === 'GET' ? dav.get(key) : null, {
    headers: { ETag: '"fixture"', 'Content-Type': fileType, 'Content-Length': String(dav.get(key).byteLength) },
  });
  return new Response(null, { status: 405 });
}

function quantile(sorted, q) { return sorted[Math.ceil(sorted.length * q) - 1]; }
async function workerdPeakRssMiB() {
  // Linux gives process-lifetime high water, NOT the per-isolate or hosted Pages peak.
  try {
    const processes = execFileSync('ps', ['-e', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' }).trim().split('\n')
      .map(line => line.trim().split(/\s+/));
    const parents = new Map(processes.map(([pid, parent]) => [pid, parent]));
    for (const [pid, parent, name] of processes) {
      if (name !== 'workerd') continue;
      for (let id = parent; id && id !== '0'; id = parents.get(id)) {
        if (id !== String(process.pid)) continue;
        const status = await readFile('/proc/' + pid + '/status', 'utf8');
        const hwm = /^VmHWM:\s+(\d+) kB/m.exec(status);
        if (hwm) return Math.round(+hwm[1] / 1024);
        break;
      }
    }
  } catch { /* Not available on every platform. */ }
  return null;
}

function compile(root, build) {
  execFileSync(process.execPath, [cli, 'pages', 'functions', 'build', 'functions', '--outdir', build,
    '--compatibility-date', '2026-05-03', '--compatibility-flag', 'enable_request_signal'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', XDG_CONFIG_HOME: join(dir, 'config') },
  });
}
function pages(build) {
  return new Miniflare({
    modules: true, modulesRoot: build, scriptPath: join(build, 'index.js'), rootPath: dir,
    host: '127.0.0.1', cf: false, compatibilityDate: '2026-05-03', compatibilityFlags: ['enable_request_signal'],
    bindings: { BASIC_USER: 'fixture', BASIC_PASS: 'local-only', WEBDAV_BASE_URL: 'https://dav-fixture.invalid',
      WEBDAV_USERNAME: 'fixture', WEBDAV_PASSWORD: 'local-only', TG_BOT_TOKEN: '123456:fixture',
      TG_CHAT_ID: '-100123456', TG_UPLOAD_NOTIFY: 'false', TELEGRAM_METADATA_MODE: 'on', CUSTOM_BOT_API_URL: 'https://tg-fixture.invalid' },
    kvNamespaces: ['img_url'], d1Databases: ['DB'], r2Buckets: ['R2_BUCKET'],
    ...(values['previous-root'] && { kvPersist: join(dir, 'kv'), r2Persist: join(dir, 'r2'), d1Persist: join(dir, 'd1') }),
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) }, outboundService: outbound,
  });
}
let mf;
async function run() {
  compile(root, build);
  const previous = join(dir, 'old-bundle');
  if (values['previous-root']) compile(resolve(values['previous-root']), previous);
  mf = pages(values['previous-root'] ? previous : build);
  async function call(path, opts = {}) {
    assert.ok(path.startsWith('/') && !path.startsWith('//'));
    requests++;
    return mf.dispatchFetch(origin + path, { ...opts, redirect: 'manual', headers: { Authorization: basic, ...opts.headers } });
  }
  async function json(path, opts, expected = 200) {
    const res = await call(path, opts);
    const body = await res.text();
    assert.equal(res.status, expected, path.split('?')[0] + ': ' + body.slice(0, 240));
    return JSON.parse(body);
  }
  const post = (path, body) => json('/api/chunked-upload/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (values['previous-root']) {
    const sample = Buffer.alloc(9 * mib + 17, 0x41); // above the separate public cache-warming threshold
    sample.fill(0x42, 5 * mib);
    const chunks = [sample.subarray(0, 5 * mib), sample.subarray(5 * mib)];
    const digest = createHash('sha256').update(sample).digest('hex');
    const checksums = chunks.map(blob => createHash('sha256').update(blob).digest('hex'));
    const start = async tag => (await post('init', {
      uploadProtocol: 2, storageMode: 'r2', fileName: tag + '.bin', fileType, fileSize: sample.length,
      chunkSize: 5 * mib, totalChunks: 2, fileId: 'sha256-sample-v1-' + createHash('sha256').update(tag).digest('hex'),
      folderPath: 'rehearsal', shareOptions: { slug: tag },
    })).uploadId;
    const part = (id, j) => json('/api/chunked-upload/chunk?uploadId=' + encodeURIComponent(id) + '&chunkIndex=' + j, {
      method: 'POST', headers: { 'Content-Type': fileType, 'Content-Length': String(chunks[j].length), 'X-Chunk-SHA256': checksums[j] },
      body: chunks[j],
    });
    const switchBundle = async dest => { await mf.dispose(); mf = pages(dest); };
    async function verify(src, slug) {
      const res = await call(src);
      assert.equal(res.status, 200);
      assert.equal(createHash('sha256').update(new Uint8Array(await res.arrayBuffer())).digest('hex'), digest);
      assert.equal((await call('/s/' + slug)).status, 302);
      assert.equal((await call('/api/share-info?s=' + slug)).status, 200);
    }
    const files = [];
    for (const [tag, destination] of [['old-to-new', build], ['new-to-old', previous]]) {
      const id = await start(tag);
      const first = await part(id, 0);
      await switchBundle(destination);
      const status = await json('/api/chunked-upload/init?uploadId=' + encodeURIComponent(id));
      assert.equal(status.folderPath, 'rehearsal');
      assert.deepEqual(status.uploadedChunks, [0]);
      assert.equal(status.parts[0].etag, first.etag);
      const last = await part(id, 1);
      const { src } = await post('complete', { uploadId: id, parts: [first, last].map(({ partNumber, etag }) => ({ partNumber, etag })),
        partChecksums: checksums });
      await verify(src, tag);
      files.push([src, tag]);
    }
    for (const [src, tag] of files) {
      await verify(src, tag);
      await json('/api/manage/delete/' + encodeURIComponent(decodeURIComponent(src.slice('/file/'.length))), { method: 'DELETE' });
      assert.equal((await call(src)).status, 404);
    }
    assert.deepEqual(blocked, []);
    console.log('PASS local workerd: R2 old→new and new→old kept the first part, folder, credential, file SHA-256, and share slug. Fixture files deleted.');
    return;
  }
  const scenarios = [
    ['r2-negotiated-below-20MiB', 20 * mib - 1, 'negotiated', 'r2'],
    ['r2-direct-below-20MiB', 20 * mib - 1, 'direct', 'r2'],
    ['r2-chunked-above-20MiB', 20 * mib + 1, 'chunked', 'r2', 50 * mib],
    ['r2-50MiB-part-plus-tail', 50 * mib + 37, 'chunked', 'r2', 50 * mib],
    ['webdav-fixture-40MiB-assembly', 40 * mib, 'chunked', 'webdav', 20 * mib],
    ['telegram-fixture-18MiB-part', 18 * mib, 'chunked', 'telegram', 18 * mib],
    ['r2-direct-no-length', 256 * 1024, 'stream', 'r2'],
  ];
  const results = [];
  const names = values.scenario?.split(',');
  if (names) assert.ok(names.every(name => scenarios.some(([known]) => known === name)), 'Unknown scenario');
  const selected = scenarios.filter(([name]) => !names || names.includes(name));
  for (const [name, bytes, mode, backend, chunkSize] of selected) {
    const payload = Buffer.allocUnsafe(bytes);
    for (let at = 0; at < bytes; at += mib) payload.fill((0xa7 + 103 * at / mib) & 255, at, Math.min(at + mib, bytes));
    const digest = createHash('sha256').update(payload).digest('hex');
    // Probe outside the timer, just as the console loads its capabilities once.
    const raw = mode === 'negotiated' && (await json('/api/auth/check?upload=1')).uploadBootstrap?.storage?.uploadLimits?.r2?.streamDirect === true;
    const ms = [], prepareMs = [];
    let countedRequests = 0, countedPuts = 0, countedMessages = 0;
    for (let i = 0; i <= n; i++) { // one warm-up is omitted from every set
      const start = performance.now(), beforeRequests = requests, beforePuts = puts, beforeMessages = messageId;
      let src;
      if (raw) {
        const file = new File([payload], 'capacity.bin', { type: fileType });
        const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size),
          'X-R2-File': encodeURIComponent(JSON.stringify({ name: file.name, size: file.size, type: file.type, fields: { folderPath: '' } })) };
        if (i) prepareMs.push(performance.now() - start);
        const [item] = await json('/upload', { method: 'POST', headers, body: file, duplex: 'half' });
        src = item.src;
      } else if (mode === 'direct' || mode === 'stream' || mode === 'negotiated') {
        const form = new FormData();
        form.set('storageMode', backend);
        form.set('file', new File([payload], 'capacity.bin', { type: fileType }));
        const encoded = new Response(form);
        const headers = { 'Content-Type': encoded.headers.get('Content-Type') };
        const body = mode === 'stream' ? encoded.body : await encoded.arrayBuffer();
        if (mode !== 'stream') headers['Content-Length'] = String(body.byteLength);
        if (i) prepareMs.push(performance.now() - start);
        const [item] = await json('/upload', { method: 'POST', headers, body, duplex: 'half' });
        src = item.src;
      } else {
        const chunks = Math.ceil(bytes / chunkSize);
        const { uploadId } = await post('init', { fileName: 'capacity.bin', fileSize: bytes, fileType,
          storageMode: backend, fileId: 'sha256-sample-v1-' + createHash('sha256').update(digest + ':' + name + ':' + i).digest('hex'), totalChunks: chunks, chunkSize, uploadProtocol: 2 });
        const parts = [], partChecksums = [];
        for (let j = 0; j < chunks; j++) {
          const part = payload.subarray(j * chunkSize, Math.min((j + 1) * chunkSize, bytes));
          const sha256 = createHash('sha256').update(part).digest('hex');
          partChecksums.push(sha256);
          const headers = { 'Content-Type': fileType, 'Content-Length': String(part.length), 'X-Chunk-SHA256': sha256 };
          if (backend === 'telegram') {
            const attemptId = crypto.randomUUID();
            let permit;
            for (let attempt = 0; attempt < 5; attempt++) {
              permit = await post('prepare', { uploadId, chunkIndex: j, attemptId, sha256, size: part.length });
              if (permit.state !== 'wait') break;
              assert.ok(permit.retryAfterMs > 0 && permit.retryAfterMs <= 15000);
              await new Promise(resolve => setTimeout(resolve, permit.retryAfterMs));
            }
            assert.ok(permit.ticket);
            headers['X-Upload-Permit'] = permit.ticket;
            headers['X-Telegram-Upload-Attempt'] = attemptId;
          }
          const ack = await json('/api/chunked-upload/chunk?uploadId=' + encodeURIComponent(uploadId) + '&chunkIndex=' + j, {
            method: 'POST', headers, body: part,
          });
          if (backend === 'r2' || backend === 'telegram') {
            assert.ok(ack.etag && ack.partNumber === j + 1);
            parts.push({ partNumber: ack.partNumber, etag: ack.etag });
          }
        }
        ({ src } = await post('complete', { uploadId, parts, partChecksums }));
      }
      if (i) {
        ms.push(performance.now() - start);
        countedRequests += requests - beforeRequests;
        countedPuts += puts - beforePuts;
        countedMessages += messageId - beforeMessages;
      }
      assert.match(src, /^\/file\//);
      const down = await call(src);
      assert.equal(down.status, 200);
      const received = createHash('sha256');
      for await (const chunk of down.body) received.update(chunk);
      assert.equal(received.digest('hex'), digest, name + ': downloaded content');
      const id = decodeURIComponent(src.slice('/file/'.length));
      assert.equal((await json('/api/manage/delete/' + encodeURIComponent(id), { method: 'DELETE' })).success, true);
      assert.equal((await call(src)).status, 404, name + ': not served after deletion');
      if (backend === 'telegram') assert.equal(messageId - beforeMessages, 1, 'one confirmed document');
      if (backend === 'webdav') assert.equal(puts - beforePuts, 1, 'one final PUT');
      if (backend === 'telegram') assert.equal(telegram.size, 0, 'fixture messages cleaned');
      if (backend === 'webdav') assert.equal(dav.size, 0, 'fixture payload cleaned');
      if (backend === 'r2') assert.equal(await (await mf.getR2Bucket('R2_BUCKET')).head(id.replace(/^r2:/, '')), null, 'fixture payload cleaned');
    }
    ms.sort((a, b) => a - b);
    const median = quantile(ms, 0.5);
    results.push({ name, bytes, samples: n, p50Ms: Math.round(median), p95Ms: Math.round(quantile(ms, 0.95)),
      ...(prepareMs.length ? { requestBody: raw ? 'raw' : 'multipart', p50PrepareMs: Math.round(quantile(prepareMs.sort((a, b) => a - b), 0.5)) } : {}),
      medianMBps: +(bytes / 1000 / median).toFixed(2), uploadRequests: countedRequests, fixtureDavPuts: countedPuts, fixtureTelegramSends: countedMessages });
  }
  // Abandon an initialized native multipart after uploading a real part, without publishing a file.
  const { uploadId } = await post('init', { fileName: 'abort.bin', fileSize: 6 * mib, fileType, storageMode: 'r2',
    totalChunks: 2, chunkSize: 5 * mib, uploadProtocol: 2 });
  await json('/api/chunked-upload/chunk?uploadId=' + encodeURIComponent(uploadId) + '&chunkIndex=0', {
    method: 'POST', headers: { 'Content-Type': fileType, 'Content-Length': String(5 * mib) }, body: Buffer.alloc(5 * mib),
  });
  await post('abort', { uploadId });
  assert.equal((await call('/api/chunked-upload/init?uploadId=' + encodeURIComponent(uploadId))).status, 404);
  assert.equal(blocked.length, 0, 'unexpected outbound request was blocked');
  console.log(JSON.stringify({ runtime: 'local Pages bundle / workerd; no provider or production network',
    concurrency: 1, warmupsPerScenario: 1, results, cancellation: 'part uploaded, then session aborted',
    localWorkerdProcessPeakRssMiB: await workerdPeakRssMiB(), hostedIsolatePeak: null, hosted1102: null, provider429: null }, null, 2));
}
try { await run(); } finally {
  try { await mf?.dispose(); } finally { await rm(dir, { recursive: true, force: true }); }
}
