import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequestPost as initUpload } from '../functions/api/chunked-upload/init.js';
import { onRequestGet as v1Capabilities } from '../functions/api/v1/capabilities.js';
import { VALID_STORAGES } from '../functions/utils/api-token.js';
import { isBufferedUploadBackend } from '../functions/utils/buffered-upload.js';
import { purgeTrashFile, storageReferences } from '../functions/utils/purge-trash-file.js';
import { storageNode } from '../functions/utils/storage-location.js';
import { STORAGE_CAPABILITIES, STORAGE_MODES } from '../functions/utils/storage-capabilities.js';
import { getConfiguredUploadBackends, getRangeChunkedConfig, getUploadLimits } from '../functions/utils/upload-capabilities.js';

const MiB = 1024 * 1024;
const fixture = {
  BASIC_USER: 'fixture', BASIC_PASS: 'local-only',
  TG_BOT_TOKEN: '123456:fixture', TG_CHAT_ID: '-1002345',
  img_url: { async get() { return null; }, async getWithMetadata() { return { value: null, metadata: null }; } },
  R2_BUCKET: {},
  S3_ENDPOINT: 'https://s3.test', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'local-only',
  DISCORD_BOT_TOKEN: 'fixture', DISCORD_CHANNEL_ID: '1000',
  HF_REPO: 'example/fixture', HF_TOKEN: 'fixture',
  WEBDAV_BASE_URL: 'https://dav.test/files', WEBDAV_BEARER_TOKEN: 'fixture',
  GITHUB_REPO: 'example/fixture', GITHUB_TOKEN: 'fixture',
};
const expected = [
  ['telegram', 20, 2048, 'virtual-telegram', 'chat-messages', 'upstream-single-edge-virtual'],
  ['r2', 40, 10240, 'native-r2', 'bucket-object', 'edge-single'],
  ['s3', 40, 256, 'staged-or-native-s3', 'version-aware-object', 'upstream'],
  ['discord', 25, 25, 'kv-staged', 'channel-message', 'upstream'],
  ['huggingface', 35, 35, 'kv-staged', 'repository-commit', 'upstream'],
  ['webdav', 40, 40, 'kv-staged', 'etag-aware-path', 'upstream'],
  ['github', 40, 40, 'kv-staged', 'contents-or-asset', 'upstream'],
];

test('public v1 storage inventory remains configured-only and retains its original shape', async () => {
  const advertise = async env => (await (await v1Capabilities({ env })).json()).data;
  const modes = expected.map(([mode]) => mode);
  assert.deepEqual(STORAGE_MODES, modes);
  assert.deepEqual(VALID_STORAGES, modes, 'token policy uses the same names and order');
  assert.equal(getConfiguredUploadBackends(fixture).kv, true, 'legacy KV is internal only');
  assert.deepEqual(await advertise(fixture), {
    apiVersion: 'v1', upload: true, importFromUrl: true,
    maxUploadSize: 40 * MiB, maxUploadFormBytes: 41 * MiB, maxImportSize: 100 * MiB,
    storages: modes, imageTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif', 'image/bmp', 'image/x-icon'],
  });
  assert.deepEqual((await advertise({ img_url: fixture.img_url, R2_BUCKET: {} })).storages, ['r2']);
  assert.deepEqual((await advertise({ img_url: fixture.img_url })).storages, []);
});

test('seven direct ceilings remain independent of native, virtual or staged multipart budgets', () => {
  const plans = getUploadLimits(fixture, { allowChunked: false });
  for (const [mode, directMiB, multipartMiB, multipart, deletion, downloadRange] of expected) {
    const declared = STORAGE_CAPABILITIES[mode];
    assert.equal(Object.isFrozen(declared), true);
    assert.equal(declared.directMaxBytes, directMiB * MiB);
    assert.equal(declared.multipartMaxBytes, multipartMiB * MiB);
    assert.equal(declared.multipart, multipart);
    assert.equal(isBufferedUploadBackend(mode), ['kv-staged', 'staged-or-native-s3'].includes(multipart));
    assert.equal(declared.deletion, deletion);
    assert.equal(declared.downloadRange, downloadRange);
    assert.equal(typeof declared.uploadBody, 'string');
    assert.equal(typeof declared.resume, 'string');
    assert.equal(typeof declared.retry, 'string');
    assert.equal(plans[mode].maxBytes, declared.directMaxBytes);
    assert.equal(plans[mode].supportsChunkUpload, false);
    assert.equal(plans[mode].supportsRangeUpload, false, 'upload source Range is not the download Range capability');
  }
  assert.equal(getUploadLimits({ ...fixture, GITHUB_MODE: 'contents' }, { allowChunked: false }).github.maxBytes,
    STORAGE_CAPABILITIES.github.contentsMaxBytes);
});

test('deployment upload plans do not advertise unavailable native/virtual variants', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  t.after(() => original ? Object.defineProperty(globalThis, 'FixedLengthStream', original) : delete globalThis.FixedLengthStream);
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: class FixtureFixedLengthStream {} });
  const env = { ...fixture, DB: { prepare() { assert.fail('capability checks must not query D1'); } }, S3_NATIVE_MULTIPART: 'true' };
  const plan = getUploadLimits(env);
  assert.equal(plan.telegram.maxBytes, STORAGE_CAPABILITIES.telegram.multipartMaxBytes);
  assert.equal(plan.telegram.streamDirect, true);
  assert.deepEqual(getRangeChunkedConfig('telegram', env), { chunkSize: 18 * MiB, minBytes: 20 * MiB + 1, maxBytes: 2048 * MiB });
  assert.equal(plan.r2.maxBytes, STORAGE_CAPABILITIES.r2.multipartMaxBytes);
  assert.deepEqual(getRangeChunkedConfig('r2', env), { chunkSize: 50 * MiB, minBytes: 50 * MiB + 1, maxBytes: 10240 * MiB });
  assert.deepEqual(plan.s3.nativeMultipart, { maxBytes: 256 * MiB, minPartBytes: 5 * MiB, maxPartBytes: 20 * MiB, maxParts: 32 });
  assert.equal(plan.s3.stagedMaxBytes, STORAGE_CAPABILITIES.s3.stagedMaxBytes);
  assert.equal(plan.s3.supportsRangeUpload, false);
  assert.equal(plan.github.maxBytes, 40 * MiB);
  assert.equal(getUploadLimits({ ...env, GITHUB_MODE: 'contents' }).github.maxBytes, 20 * MiB);

  for (const bindings of [{ ...env, DB: undefined }, { ...env, TELEGRAM_METADATA_MODE: 'off' }]) {
    assert.equal(getUploadLimits(bindings).telegram.supportsChunkUpload, false);
    assert.equal(getUploadLimits(bindings).telegram.maxBytes, 20 * MiB);
    assert.equal(getRangeChunkedConfig('telegram', bindings), null);
  }
  for (const bindings of [{ ...env, S3_NATIVE_MULTIPART: 'false' }, { ...env, S3_ENDPOINT: 'http://s3.test' },
    { ...env, img_url: undefined }]) {
    assert.equal(getUploadLimits(bindings).s3.nativeMultipart, undefined);
    assert.equal(getUploadLimits(bindings).s3.maxBytes, 40 * MiB);
  }
});

test('actual init rejects oversized plans for all seven backends without accepting bytes', async () => {
  const capCodes = {
    telegram: 'TELEGRAM_FILE_TOO_LARGE',
    s3: 'S3_FILE_TOO_LARGE',
    discord: 'DISCORD_FILE_TOO_LARGE',
    huggingface: 'HUGGINGFACE_FILE_TOO_LARGE',
    webdav: 'IN_MEMORY_ASSEMBLY_LIMIT_EXCEEDED',
    github: 'GITHUB_FILE_TOO_LARGE',
  };
  for (const [mode, , multipartMiB] of expected) {
    const response = await initUpload({
      env: fixture,
      request: new Request('https://vault.test/api/chunked-upload/init', {
        method: 'POST', headers: { Authorization: 'Basic ' + btoa('fixture:local-only'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'contract.bin', fileSize: multipartMiB * MiB + 1, fileType: 'application/octet-stream',
          uploadProtocol: 2, storageMode: mode, totalChunks: 1 }),
      }),
    });
    const error = await response.json();
    assert.equal(response.status, 413, mode + ': ' + JSON.stringify(error));
    if (capCodes[mode]) assert.equal(error.code, capCodes[mode]);
    else assert.match(error.error, /10240/);
  }
});

test('all seven purge adapters keep shared/unproven locators, then use the exact confirmed test target', async t => {
  const resource = 'synthetic-file.bin';
  const targets = {
    telegram: { metadata: { telegramChatId: fixture.TG_CHAT_ID, telegramMessageId: 7 },
      method: 'POST', url: 'https://tg.test/bot123456:fixture/deleteMessage',
      check: async req => assert.deepEqual(await req.json(), { chat_id: fixture.TG_CHAT_ID, message_id: 7 }),
      reply: () => Response.json({ ok: true, result: true }) },
    r2: { metadata: { r2Key: resource } },
    s3: { metadata: { s3Key: resource, s3VersionId: 'fixture-version' },
      method: 'DELETE', url: 'https://s3.test/fixture/synthetic-file.bin?versionId=fixture-version' },
    discord: { metadata: { discordChannelId: '1000', discordMessageId: '7', discordUploadMode: 'bot' },
      method: 'DELETE', url: 'https://discord.com/api/v10/channels/1000/messages/7' },
    huggingface: { metadata: { hfPath: resource },
      method: 'POST', url: 'https://huggingface.co/api/datasets/example/fixture/commit/main',
      check: async req => {
        const lines = (await req.text()).split('\n').map(line => JSON.parse(line));
        assert.deepEqual(lines.at(-1), { key: 'deletedFile', value: { path: resource } });
      } },
    webdav: { metadata: { webdavPath: resource, webdavEtag: '"fixture-etag"' },
      method: 'DELETE', url: 'https://dav.test/files/synthetic-file.bin',
      check: req => assert.equal(req.headers.get('If-Match'), '"fixture-etag"') },
    github: { metadata: { githubStorageKey: resource, githubMode: 'releases', githubAssetId: 7 },
      method: 'DELETE', url: 'https://git.test/repos/example/fixture/releases/assets/7' },
  };
  const env = { ...fixture, CUSTOM_BOT_API_URL: 'https://tg.test', GITHUB_API_BASE: 'https://git.test' };
  let target, requests;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    requests++;
    const req = new Request(input, init);
    assert.equal(req.method, target.method);
    assert.equal(req.url, target.url);
    await target.check?.(req);
    return target.reply ? target.reply() : new Response(null, { status: 204 });
  });
  env.R2_BUCKET = {
    async delete(key) {
      requests++;
      assert.equal(key, resource);
    },
  };
  for (const mode of STORAGE_MODES) {
    target = targets[mode];
    requests = 0;
    const metadata = { ...target.metadata, storageNode: storageNode(env, mode) };
    const key = mode + ':test';
    const locations = storageReferences(key, metadata, mode);
    assert.equal(locations.length, 1);

    const shared = await purgeTrashFile(env, mode, metadata, { key, protectedObjects: new Set(locations) });
    if (mode === 'telegram') assert.equal(shared.shared, 1);
    if (mode === 'telegram') {
      const refused = await purgeTrashFile(env, mode, metadata, { key, verifiedObjects: new Set() });
      assert.equal(refused.reason, 'ownership');
      assert.equal(refused.unconfirmed, 1);
    } else {
      await assert.rejects(purgeTrashFile(env, mode, metadata, { key, verifiedObjects: new Set() }), /原对象身份/);
    }
    assert.equal(requests, 0, mode + ': no deletion with shared or unverified references');

    const result = await purgeTrashFile(env, mode, metadata, { key, verifiedObjects: new Set(locations) });
    if (mode === 'telegram') assert.equal(result.confirmed, 1);
    assert.equal(requests, 1, mode + ': exactly one confirmed adapter operation');
  }
});
