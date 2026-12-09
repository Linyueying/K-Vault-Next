import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { onRequestGet as authCheck } from '../functions/api/auth/check.js';
import { onRequestGet as v1Capabilities } from '../functions/api/v1/capabilities.js';
import { onRequestGet as diagnostics } from '../functions/api/status.js';
import { getConfiguredUploadBackends, getUploadLimits, publicLimit } from '../functions/utils/upload-capabilities.js';

import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { installFixedLengthStream } from './test-utils.mjs';

installFixedLengthStream();
test.beforeEach(() => invalidateRuntimeConfigCache());

const origin = 'https://upload-startup-fixture.invalid';
const authPath = '/api/auth/check';
const bootPath = authPath + '?upload=1';
const owner = { Authorization: 'Basic ' + btoa('fixture-owner:fixture-password') };
const air = { enabled: true, guestAllowed: false, guestReceiveAllowed: true, nodes: [{ key: 'telegram' }] };
const disabled = { enabled: false, maxFileSize: 0, dailyLimit: 0 };
const enabled = { enabled: true, maxFileSize: 1000000, dailyLimit: 7 };

function request(path = bootPath, headers = {}) {
  return new Request(origin + path, { headers });
}
function fixture(overrides) {
  const providerAttempts = [], reads = [];
  const env = {
    BASIC_USER: 'fixture-owner', BASIC_PASS: 'fixture-password', GUEST_UPLOAD: 'true',
    GUEST_MAX_FILE_SIZE: String(enabled.maxFileSize), GUEST_DAILY_LIMIT: String(enabled.dailyLimit),
    TG_BOT_TOKEN: 'offline-fixture-token', TG_CHAT_ID: 'offline-fixture-channel',
    R2_BUCKET: {
      async list() { providerAttempts.push('r2.list'); return { objects: [] }; },
      async put() { throw Error('not part of bootstrap'); },
    },
    img_url: {
      async get(key) { reads.push(key); return null; },
      async list() { providerAttempts.push('kv.list'); return { keys: [] }; },
    },
    ...overrides,
  };
  return { env, providerAttempts, reads };
}

test('owner upload snapshot supplies the supported configured nodes and unchanged limits without probing providers', async t => {
  const fx = fixture();
  t.mock.method(globalThis, 'fetch', async () => { fx.providerAttempts.push('fetch'); throw Error('provider call blocked'); });
  let waitUntil = 0;
  const response = await authCheck({ request: request(bootPath, owner), env: fx.env, waitUntil() { waitUntil++; } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Vary'), /Cookie/);
  const body = await response.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.authRequired, true);
  const { version, status, storage } = body.uploadBootstrap;
  assert.deepEqual([version, status], [1, 200]);
  const configured = getConfiguredUploadBackends(fx.env), limits = getUploadLimits(fx.env);
  for (const key of ['telegram', 'r2', 's3', 'discord', 'huggingface', 'github']) {
    assert.deepEqual(storage[key], { configured: configured[key] });
    assert.deepEqual(storage.uploadLimits[key], limits[key]);
  }
  assert.equal(storage.r2.configured, true);
  assert.deepEqual(storage.guestUpload, enabled);
  assert.ok(!('capabilities' in storage));
  assert.ok(!('webdavServer' in storage));
  assert.deepEqual(fx.providerAttempts, []);
  assert.ok(!fx.reads.includes('config:webdav'));
  assert.equal(waitUntil, 0);
});

test('file capabilities match task admission for the current deployment and role', async () => {
  const MiB = 1024 ** 2;
  const fx = fixture({ GITHUB_REPO: 'fixture/files', GITHUB_TOKEN: 'fixture', GITHUB_MODE: 'contents',
    DB: { prepare() { throw Error('capability lookup must not probe D1'); } }, DISCORD_BOT_TOKEN: 'fixture' });
  const take = async (headers = owner) => (await (await authCheck({ request: request(bootPath, headers), env: fx.env })).json())
    .uploadBootstrap.storage;
  const ready = await take();
  assert.equal(ready.uploadLimits.github.maxBytes, 20 * MiB);
  assert.equal(ready.uploadLimits.telegram.maxBytes, 2 * 1024 * MiB);
  assert.equal(ready.uploadLimits.telegram.supportsChunkUpload, true);
  assert.equal(ready.uploadLimits.telegram.urlMaxBytes, 2 * 1024 * MiB);
  assert.equal(ready.uploadLimits.telegram.urlSingleMaxBytes, 180 * MiB);
  assert.equal(ready.uploadLimits.telegram.supportsRangeUpload, true);
  assert.equal(ready.uploadLimits.github.urlMaxBytes, 20 * MiB);
  const fixed = globalThis.FixedLengthStream;
  try {
    delete globalThis.FixedLengthStream;
    const unsupported = (await take()).uploadLimits.telegram;
    assert.equal(unsupported.supportsChunkUpload, false);
    assert.equal(unsupported.supportsRangeUpload, false);
    assert.equal(unsupported.urlSingleMaxBytes, 180 * MiB, 'single-request Telegram uses a different writer');
  } finally { globalThis.FixedLengthStream = fixed; }
  assert.equal(ready.discord.configured, false, 'a Discord bot upload also needs a target channel');
  fx.env.DISCORD_CHANNEL_ID = 'test';
  fx.env.GITHUB_MODE = 'releases';
  fx.env.TELEGRAM_METADATA_MODE = 'off';
  const off = await take();
  assert.equal(off.uploadLimits.github.maxBytes, 40 * MiB);
  assert.equal(off.uploadLimits.telegram.maxBytes, 20 * MiB);
  assert.equal(off.uploadLimits.telegram.supportsChunkUpload, false);
  assert.equal(off.uploadLimits.telegram.supportsRangeUpload, false);
  assert.equal(off.uploadLimits.telegram.urlMaxBytes, 20 * MiB);
  assert.equal(off.discord.configured, true);
  delete fx.env.TELEGRAM_METADATA_MODE;
  const signedOut = await take({});
  assert.equal(signedOut.uploadLimits.telegram.supportsChunkUpload, false);
  const open = fixture({ BASIC_PASS: undefined, BASIC_USER: undefined, DB: fx.env.DB });
  const openCaps = (await (await authCheck({ request: request(), env: open.env })).json()).uploadBootstrap.storage.uploadLimits;
  assert.equal(openCaps.r2.maxBytes, 40 * MiB, 'an anonymous visitor cannot own an init session');
  assert.equal(openCaps.r2.directThreshold, 40 * MiB);
  assert.equal(openCaps.r2.supportsChunkUpload, false);
  assert.equal(openCaps.r2.supportsRangeUpload, false);
  assert.equal(openCaps.r2.urlMaxBytes, 250 * MiB);
  assert.equal(openCaps.telegram.urlMaxBytes, 180 * MiB);
});

test('public v1 size ceilings distinguish direct files, multipart envelopes and remote imports', async () => {
  const { data } = await (await v1Capabilities({ env: { R2_BUCKET: {}, S3_ENDPOINT: 'https://example.invalid',
    S3_BUCKET: 'x', S3_ACCESS_KEY_ID: 'x', WEBDAV_BASE_URL: 'https://example.invalid',
    WEBDAV_USERNAME: 'fixture', DISCORD_BOT_TOKEN: 'fixture', TG_Bot_Token: 'fixture', TG_Chat_ID: 'fixture' } })).json();
  assert.deepEqual(data.storages, ['telegram', 'r2']);
  assert.equal(data.maxUploadSize, 40 * 1024 ** 2);
  assert.equal(data.maxUploadFormBytes, 41 * 1024 ** 2);
  assert.equal(data.maxImportSize, 100 * 1024 ** 2);
  assert.ok(data.imageTypes.includes('image/bmp') && data.imageTypes.includes('image/x-icon'));
});

test('plain auth remains legacy-shaped and explicit diagnostics still contact providers', async t => {
  const fx = fixture();
  const account = await authCheck({ request: request(authPath, owner), env: fx.env });
  assert.equal(Object.hasOwn(await account.json(), 'uploadBootstrap'), false);
  t.mock.method(globalThis, 'fetch', async input => {
    assert.match(new URL(input).pathname, /\/getMe$/);
    fx.providerAttempts.push('telegram.getMe');
    return Response.json({ ok: true, result: { username: 'mock_connection_user' } });
  });
  const state = await diagnostics({ request: request('/api/status', owner), env: fx.env });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).telegram.connected, true);
  assert.ok(fx.providerAttempts.includes('r2.list'));
  assert.ok(fx.providerAttempts.includes('telegram.getMe'));
});

test('a signed-out private response exposes no owner storage or diagnostic view; AirDrop receive still works', async t => {
  const blocked = fixture({ GUEST_UPLOAD: 'false' });
  const fx = fixture();
  t.mock.method(globalThis, 'fetch', async () => assert.fail('startup must not contact storage providers'));
  const guest = await (await authCheck({ request: request(), env: fx.env })).json();
  assert.deepEqual(guest.airdrop.nodes.map(node => node.key), ['r2', 'telegram']);
  assert.equal(guest.airdrop.guestReceiveAllowed, true);
  assert.equal(Object.hasOwn(guest.airdrop, 'ttlMinutes'), false);
  assert.equal(guest.authenticated, false);
  assert.equal(Object.hasOwn(guest, 'guestUpload'), false);
  assert.deepEqual(guest.uploadBootstrap, {
    version: 1, status: 200, storage: { guestUpload: enabled, uploadLimits: { telegram: publicLimit(getUploadLimits(fx.env, { allowChunked: false }).telegram) } },
  });
  invalidateRuntimeConfigCache(); // A second deployment fixture shares this test process.
  const denied = await (await authCheck({ request: request(), env: blocked.env })).json();
  assert.deepEqual(denied.uploadBootstrap, { version: 1, status: 401, storage: null });
  assert.equal(denied.airdrop.guestReceiveAllowed, true);
  assert.deepEqual(fx.providerAttempts, []);
  assert.deepEqual(blocked.providerAttempts, []);
});

test('open instances receive public limit fields only, even with public diagnostics enabled', async t => {
  const fx = fixture({ BASIC_USER: undefined, BASIC_PASS: undefined, PUBLIC_STATUS_DIAGNOSTICS: 'true' });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('startup must not probe on an open instance'));
  const body = await (await authCheck({ request: request(), env: fx.env })).json();
  assert.deepEqual([body.authRequired, body.authenticated], [false, true]);
  assert.deepEqual(body.uploadBootstrap.storage.uploadLimits.telegram, publicLimit(getUploadLimits(fx.env, { allowChunked: false }).telegram));
  assert.equal(body.uploadBootstrap.storage.r2.configured, true);
  assert.deepEqual(fx.providerAttempts, []);
});

test('an unavailable session does not return upload capabilities or accept a synthetic fallback identity', async t => {
  const fx = fixture();
  fx.env.img_url.get = async key => {
    if (key.startsWith('session:v2:')) throw Error('synthetic session read failure');
    return null;
  };
  t.mock.method(console, 'error', () => {});
  const response = await authCheck({
    request: request(bootPath, { ...owner, Cookie: 'k_vault_session=' + '0'.repeat(64) }), env: fx.env,
  });
  assert.equal(response.status, 503);
  assert.equal(Object.hasOwn(await response.json(), 'uploadBootstrap'), false);
});

const read = filename => readFileSync(new URL('../' + filename, import.meta.url), 'utf8');
function mount({ fetch, location = '/upload.html', preference } = {}) {
  const preferences = new Map(preference ? [['storageMode', preference]] : []);
  const records = [], calls = [];
  const url = new URL(location, origin);
  let component;
  const context = {
    location: url, document: { location: url }, URL, URLSearchParams, performance,
    localStorage: { getItem: key => preferences.get(key) ?? null, setItem(key, value) { preferences.set(key, value); } },
    Vue: { reactive: obj => obj, createApp(options) { component = options; return { mount() {} }; } },
    async fetch(path, init) {
      assert.equal(init.credentials, 'include');
      calls.push(path);
      return fetch(path, init);
    },
  };
  context.window = context;
  runInNewContext(read('assets/js/upload-engine.js'), context);
  runInNewContext(read('assets/js/index.js'), context);
  const app = Object.assign(component.data(), component.methods, {
    showToast(...notice) { records.push(notice); }, pulseNodeSettle() {}, $nextTick(fn) { fn(); },
  });
  app.$refs = { fileInput: { click() { records.push('picker'); } } };
  return { app, preferences, records, calls };
}

function boot({ telegram = true, r2 = true, status = 200, authRequired = true, authenticated = true, ...extra } = {}) {
  const uploadBootstrap = status === 401
    ? { version: 1, status, storage: null }
    : { version: 1, status, storage: { guestUpload: authRequired ? disabled : enabled,
      telegram: { configured: telegram }, r2: { configured: r2 }, uploadLimits: getUploadLimits() } };
  return { authenticated, authRequired, airdrop: air, uploadBootstrap, ...extra };
}
function fixtureReply(body) {
  return path => {
    assert.equal(path, bootPath);
    return Response.json(body);
  };
}
test('an eligible saved backend and private directory become usable after one authenticated request', async () => {
  const h = mount({ fetch: fixtureReply(boot()), preference: 'r2', location: '/upload?folder=fixture' });
  assert.equal(h.app.guardUploadAllowed(), false);
  await h.app.checkAuth();
  assert.deepEqual(h.calls, [bootPath]);
  assert.equal(h.app.storageState, 'ready');
  assert.equal(h.app.storageMode, 'r2');
  assert.equal(h.app.folderPath, 'fixture');
  assert.equal(h.app.guardUploadAllowed(), true);
  h.app.triggerUpload();
  assert.equal(h.records.at(-1), 'picker');
  assert.equal(h.preferences.get('storageMode'), 'r2');
});

test('a fresh R2-only session defaults to R2 but a saved unavailable node requires explicit selection', async () => {
  const h = mount({ fetch: fixtureReply(boot({ telegram: false })) });
  await h.app.checkAuth();
  assert.equal(h.app.isStorageAvailable('telegram'), false);
  assert.equal(h.app.storageMode, 'r2');
  assert.ok(h.app.guardUploadAllowed());
  assert.equal(h.preferences.has('storageMode'), false);

  const saved = mount({ fetch: fixtureReply(boot({ telegram: false })), preference: 'telegram' });
  await saved.app.checkAuth();
  assert.equal(saved.app.storageState, 'unavailable');
  assert.equal(saved.app.storageMode, 'telegram');
  assert.equal(saved.preferences.get('storageMode'), 'telegram');
  assert.equal(saved.app.guardUploadAllowed(), false);
  saved.app.setStorageMode('telegram');
  assert.equal(saved.app.guardUploadAllowed(), false);
  saved.app.setStorageMode('r2');
  assert.equal(saved.app.guardUploadAllowed(), true);
  assert.equal(saved.preferences.get('storageMode'), 'r2');
});

test('no eligible backends block upload without rewriting the saved node', async () => {
  const h = mount({ fetch: fixtureReply(boot({ telegram: false, r2: false })), preference: 'r2' });
  await h.app.checkAuth();
  assert.equal(h.app.storageState, 'unavailable');
  assert.match(h.app.uploadNodeMessage, /尚未配置/);
  assert.equal(h.app.guardUploadAllowed(), false);
  assert.equal(h.preferences.get('storageMode'), 'r2');
  assert.equal(h.app.airdropCapabilityLoaded, true);
});

test('guest role retains its rules and a signed-out private folder never starts a guest upload', async () => {
  const publicBody = boot({ authRequired: false, telegram: false });
  const h = mount({ fetch: fixtureReply(publicBody) });
  await h.app.checkAuth();
  assert.equal(h.app.isGuest, true);
  assert.equal(h.app.storageMode, 'r2');
  assert.equal(h.app.effectiveUploadLimit('r2'), enabled.maxFileSize);

  const privateBody = { authRequired: true, authenticated: false, airdrop: air,
    uploadBootstrap: { version: 1, status: 200,
      storage: { guestUpload: enabled, uploadLimits: { telegram: publicLimit(getUploadLimits().telegram) } } } };
  const locked = mount({ fetch: fixtureReply(privateBody), location: '/upload?folder=private' });
  await locked.app.checkAuth();
  assert.match(locked.app.uploadAccessMessage, /指定目录/);
  assert.equal(locked.app.guardUploadAllowed(), false);
  assert.deepEqual(locked.calls, [bootPath]);
  assert.equal(locked.app.airdropCapability.guestReceiveAllowed, true);

  const permitted = mount({ fetch: fixtureReply(privateBody) });
  await permitted.app.checkAuth();
  assert.equal(permitted.app.guardUploadAllowed(), true);
  assert.equal(permitted.app.storageMode, 'telegram');
  const denied = mount({ fetch: fixtureReply(boot({ authenticated: false, status: 401 })) });
  await denied.app.checkAuth();
  assert.equal(denied.app.guardUploadAllowed(), false);
  assert.equal(denied.app.storageState, 'unavailable');
});

test('only a valid completed old auth response without the bootstrap falls back to status', async () => {
  const h = mount({ preference: 'r2', fetch: path => path === bootPath
    ? Response.json({ authenticated: true, authRequired: true })
    : Response.json({ r2: { configured: true } }) });
  await h.app.checkAuth();
  assert.deepEqual(h.calls, [bootPath, '/api/status']);
  assert.equal(h.app.storageMode, 'r2');
  assert.equal(h.app.guardUploadAllowed(), true);

  for (const response of [
    () => Response.json(boot(), { status: 503 }),
    () => Response.json(boot(), { status: 401 }),
    () => Response.json(boot({ uploadBootstrap: null })),
    () => Response.json(boot({ uploadBootstrap: { version: 2, status: 200, storage: {} } })),
    () => Response.json(boot({ uploadBootstrap: { version: 1, status: 200, storage: {} } })),
    () => Response.json({ authRequired: 'true', authenticated: false }),
  ]) {
    const blocked = mount({ preference: 'r2', fetch: path => { assert.equal(path, bootPath); return response(); } });
    await blocked.app.checkAuth();
    assert.deepEqual(blocked.calls, [bootPath]);
    assert.equal(blocked.app.storageState, 'error');
    assert.equal(blocked.app.guardUploadAllowed(), false);
    assert.equal(blocked.preferences.get('storageMode'), 'r2');
  }
});

test('versioned configured nodes require complete valid limits, including Telegram for private guests', async () => {
  const candidate = (patch) => {
    const body = boot();
    Object.assign(body.uploadBootstrap.storage, patch);
    return body;
  };
  const limits = getUploadLimits();
  for (const body of [
    candidate({ uploadLimits: {} }),
    candidate({ uploadLimits: { ...limits, r2: { ...limits.r2, maxBytes: 1 } } }),
    candidate({ uploadLimits: { ...limits, telegram: { ...limits.telegram, streamDirect: 'true' } } }),
    candidate({ s3: { enabled: true } }),
    { authenticated: false, authRequired: true, uploadBootstrap: {
      version: 1, status: 200, storage: { guestUpload: enabled, uploadLimits: {} },
    } },
  ]) {
    const h = mount({ fetch: fixtureReply(body), preference: 'r2' });
    await h.app.checkAuth();
    assert.deepEqual(h.calls, [bootPath]);
    assert.equal(h.app.storageState, 'error');
    assert.equal(h.app.guardUploadAllowed(), false);
    assert.equal(h.preferences.get('storageMode'), 'r2');
  }
});
