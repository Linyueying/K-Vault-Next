// Compile the actual Pages functions; all storage is disposable. Every worker
// fetch outside these in-process fixtures is intercepted and rejected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiToken } from '../../functions/utils/api-token.js';
import { detectConfiguredStorages } from '../../functions/api/v1/capabilities.js';
import { PROVIDERS, QA_FOLDER, STARTER_PROVIDERS, runProviderSmoke } from './provider-integration.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cli = resolve(process.env.KVAULT_WRANGLER_CLI || join(root, 'node_modules/wrangler/bin/wrangler.js'));
const { Miniflare } = createRequire(cli)('miniflare');
const fixture = await mkdtemp(join(tmpdir(), 'kvault-provider-fixture-'));
const build = join(fixture, 'compiled');
const origin = 'https://kvault-provider-fixture.invalid';
const tgOrigin = 'https://telegram-fixture.invalid';
const s3Origin = 'https://s3-fixture.invalid';
const S3_BUCKET = 'fixture-only-bucket';
const siteUser = 'fixture', sitePassword = 'disposable-only';
const mime = 'application/octet-stream';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const messages = new Map();
const s3 = new Map();
const counts = { s3: { put: 0, get: 0, delete: 0 }, telegram: { put: 0, get: 0, delete: 0 } };
let unexpectedOutbound = 0;

async function outbound(req) {
  const url = new URL(req.url);
  if (url.origin === tgOrigin) {
    const method = url.pathname.split('/').pop();
    if (method === 'sendDocument' && req.method === 'POST') {
      const form = await req.formData();
      const file = form.get('document');
      assert.ok(file && file.name?.startsWith('kvault-qa-'));
      const id = ++counts.telegram.put;
      messages.set(`fixture_${id}`, Buffer.from(await file.arrayBuffer()));
      return Response.json({ ok: true, result: { message_id: id, document: { file_id: `fixture_${id}`, file_size: file.size } } });
    }
    if (method === 'getFile') {
      const id = url.searchParams.get('file_id');
      assert.ok(messages.has(id), 'local fixture: Telegram lookup must name its own message');
      return Response.json({ ok: true, result: { file_id: id, file_path: 'objects/' + id } });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/file/') && messages.has(method)) {
      const bytes = messages.get(method);
      counts.telegram.get++;
      return new Response(bytes, { headers: { 'Content-Length': String(bytes.length), 'Content-Type': mime } });
    }
    if (req.method === 'POST' && ['deleteMessages', 'deleteMessage'].includes(method)) {
      const body = await req.json();
      const ids = body.message_ids ?? [body.message_id];
      assert.equal(ids.length, 1);
      assert.ok(messages.delete(`fixture_${ids[0]}`), 'local fixture: Telegram cleanup must name its own message');
      counts.telegram.delete++;
      return Response.json({ ok: true, result: true });
    }
  }
  if (url.origin === s3Origin && url.pathname.startsWith('/' + S3_BUCKET + '/')) {
    assert.match(req.headers.get('Authorization') || '', /^AWS4-HMAC-SHA256 /);
    const key = url.pathname;
    if (req.method === 'PUT') {
      assert.equal(s3.has(key), false);
      const bytes = Buffer.from(await req.arrayBuffer());
      assert.equal(req.headers.get('x-amz-content-sha256'), sha(bytes));
      s3.set(key, bytes);
      counts.s3.put++;
      return new Response(null, { status: 200, headers: { ETag: '"fixture-object"' } });
    }
    const bytes = s3.get(key);
    if (!bytes) return new Response(null, { status: 404 });
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'GET') counts.s3.get++;
      return new Response(req.method === 'GET' ? bytes : null,
        { headers: { 'Content-Length': String(bytes.length), 'Content-Type': mime, ETag: '"fixture-object"' } });
    }
    if (req.method === 'DELETE') {
      assert.ok(s3.delete(key));
      counts.s3.delete++;
      return new Response(null, { status: 204 });
    }
  }
  unexpectedOutbound++;
  return new Response(null, { status: 502 });
}

// A schema alone is not authority in the current product. Exercise the
// ordinary, authenticated database maintenance endpoint in this empty local
// dual-binding fixture; never manufacture an authority marker.
async function activateFixture(worker) {
  const path = origin + '/api/admin/d1-upgrade';
  const authorization = 'Basic ' + Buffer.from(siteUser + ':' + sitePassword).toString('base64');
  async function upgrade(action) {
    const response = await worker.dispatchFetch(path, {
      method: action ? 'POST' : 'GET', redirect: 'manual',
      headers: { Authorization: authorization, Origin: origin,
        ...(action && { 'Content-Type': 'application/json' }) },
      ...(action && { body: JSON.stringify({ action }) }),
    });
    const state = await response.json();
    assert.equal(response.status, 200, 'local D1 maintenance response');
    return state;
  }
  const prior = await upgrade();
  assert.equal(prior.phase, 'idle', 'every provider run starts with an empty, untaken-over fixture');
  let state = await upgrade('start');
  assert.equal(state.phase, 'checking');
  for (let batch = 0; batch < 40 && state.phase === 'checking'; batch++) {
    state = await upgrade('continue');
  }
  assert.equal(state.phase, 'ready');
  const confirmed = await upgrade();
  assert.equal(confirmed.phase, 'ready');
  assert.equal(confirmed.cleanup.phase, 'idle', 'provider fixtures never run legacy cleanup');
  assert.equal(unexpectedOutbound, 0);
  console.log('PASS local Pages: explicit D1 takeover completed before provider round-trips');
}

let worker;
try {
  execFileSync(process.execPath, [cli, 'pages', 'functions', 'build', 'functions', '--outdir', build,
    '--compatibility-date', '2026-05-03', '--compatibility-flag', 'enable_request_signal'], {
    cwd: root, stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: fixture, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_CF_FETCH_ENABLED: 'false',
      XDG_CONFIG_HOME: join(fixture, 'config') },
  });
  worker = new Miniflare({
    modules: true, modulesRoot: build, scriptPath: join(build, 'index.js'), rootPath: fixture,
    host: '127.0.0.1', cf: false, compatibilityDate: '2026-05-03', compatibilityFlags: ['enable_request_signal'],
    bindings: {
      BASIC_USER: siteUser, BASIC_PASS: sitePassword,
      TG_BOT_TOKEN: '123456:fixture', TG_CHAT_ID: '-100123456', TG_UPLOAD_NOTIFY: 'false',
      TELEGRAM_METADATA_MODE: 'on', CUSTOM_BOT_API_URL: tgOrigin,
      S3_ENDPOINT: s3Origin, S3_BUCKET, S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'disposable-only',
    },
    kvNamespaces: ['img_url'], d1Databases: ['DB'], r2Buckets: ['R2_BUCKET'],
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) }, outboundService: outbound,
  });
  await activateFixture(worker);
  const bindings = await worker.getBindings();
  assert.deepEqual(detectConfiguredStorages(bindings).sort(), [...STARTER_PROVIDERS].sort());
  const request = async (input, { signal: _signal, ...options }) => {
    assert.equal(new URL(input).origin, origin);
    // Encode FormData with Node before passing it into Miniflare's Undici instance.
    const encoded = new Request(input, options);
    return worker.dispatchFetch(input, {
      method: encoded.method, headers: Object.fromEntries(encoded.headers), redirect: 'manual',
      ...(encoded.body && { body: await encoded.arrayBuffer() }),
    });
  };
  const bucket = await worker.getR2Bucket('R2_BUCKET');
  let localR2ObjectsBeforeCleanup = 0;
  for (const provider of STARTER_PROVIDERS) {
    const expiry = Date.now() + 600_000;
    const { token } = await createApiToken({ name: 'disposable provider fixture', scopes: ['upload', 'read', 'delete'],
      expiresAt: { expiresAtMs: expiry }, policies: { allowedStorages: [provider], allowedMimeTypes: [mime],
        maxFileSize: 4096, folderPrefix: QA_FOLDER } }, bindings);
    const probeRequest = async (input, init) => {
      if (provider === 'r2' && init.method === 'DELETE') {
        localR2ObjectsBeforeCleanup = (await bucket.list()).objects.length;
      }
      return request(input, init);
    };
    const result = await runProviderSmoke({ origin, provider, token, request: probeRequest, cleanupFixture: true });
    // Verify provider-side fixture absence, not only the application's DELETE response.
    if (provider === 'r2') {
      assert.equal(localR2ObjectsBeforeCleanup, 1);
      assert.equal((await bucket.list()).objects.length, 0);
    }
    if (provider === 'telegram') assert.equal(messages.size, 0);
    if (provider === 's3') assert.equal(s3.size, 0);
    if (provider !== 'r2') {
      assert.equal(counts[provider].put, 1);
      assert.ok(counts[provider].get >= 1);
      assert.equal(counts[provider].delete, 1);
    }
    assert.equal(unexpectedOutbound, 0);
    console.log('PASS local Pages:', PROVIDERS[provider], JSON.stringify(result));
  }
} catch (error) {
  // Everything in this runner is synthetic; show nested failures for local diagnosis.
  console.error(error);
  process.exitCode = 1;
} finally {
  try { await worker?.dispose(); } finally { await rm(fixture, { recursive: true, force: true }); }
}
