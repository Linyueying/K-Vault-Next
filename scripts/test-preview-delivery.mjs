import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { onRequest as file } from '../functions/file/[[path]].js';
import { onRequest as thumb } from '../functions/thumb/[[path]].js';
import { clearRecordCacheMemory } from '../functions/utils/record-cache.js';
import '../assets/js/preview-read.js';

const { readTextPrefix, INITIAL_BYTES } = globalThis.KVaultPreviewRead;
const origin = 'https://preview.test';

test('preview HEAD uses authorized metadata and does not call storage or populate byte cache', async () => {
  clearRecordCacheMemory();
  const id = 'r2:preview.txt';
  const base = { fileName: '文档.txt', fileSize: 200000, storageType: 'r2', r2Key: 'preview.txt', contentVersion: 'test-v1' };
  const metadata = {
    ...base, telegramChunked: true, // Stale upload hint left on an ordinary R2 file.
    shareMaxDownloads: 2, sharePasswordSalt: 'salt',
    sharePasswordHash: createHash('sha256').update('salt:example-password').digest('hex'),
  };
  const env = {
    img_url: {
      async get() { return null; },
      async getWithMetadata() { return { value: '', metadata }; },
      async put() { assert.fail('Protected preview HEAD must not write to KV'); },
    },
    R2_BUCKET: {
      async head() { assert.fail('Preview HEAD must not probe storage'); },
      async get() { assert.fail('Preview HEAD must not request storage bytes'); },
    },
  };
  const head = query => file({
    env, params: { path: id }, request: new Request(origin + '/file/' + id + '?preview=1' + query, { method: 'HEAD' }),
  });

  assert.equal((await head('')).status, 401);
  assert.equal((await head('&password=wrong')).status, 403);
  assert.equal((await head('&b=unknown&password=example-password')).status, 404);
  const description = await head('&password=example-password');
  assert.equal(description.status, 200);
  assert.equal(description.body, null);
  assert.equal(description.headers.get('Content-Length'), '200000');
  assert.match(description.headers.get('Content-Type'), /^text\/plain/);
  assert.match(description.headers.get('Content-Disposition'), /%E6%96%87%E6%A1%A3/);
  assert.match(description.headers.get('Cache-Control'), /^private, no-store/);
  assert.match(description.headers.get('Server-Timing'), /metadata;dur=/);
  assert.doesNotMatch(description.headers.get('Server-Timing'), /storage;dur=/);
  assert.equal(description.headers.get('Accept-Ranges'), null);
  assert.equal(description.headers.get('X-KVault-Download-Mode'), 'native');
  assert.equal((await head('&password=example-password')).headers.get('ETag'), description.headers.get('ETag'));
  metadata.shareDownloadCount = 2;
  assert.equal((await head('&password=example-password')).status, 200);
  metadata.shareExpiresAt = Date.now() - 1;
  const expired = await head('&password=example-password');
  assert.equal(expired.status, 410);
  assert.equal(expired.headers.get('Content-Disposition'), null);
  assert.equal(expired.headers.get('X-KVault-Download-Mode'), null);
});

test('a Telegram preview description identifies the transfer without claiming a validated layout', async () => {
  const id = 'telegram:preview.bin';
  const env = { img_url: { async getWithMetadata() {
    return { value: '', metadata: { storageType: 'telegram', telegramChunked: true, fileSize: 9, fileName: 'preview.bin' } };
  } } };
  const response = await file({ env, params: { path: id },
    request: new Request(origin + '/file/' + id + '?preview=1', { method: 'HEAD' }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-KVault-Download-Mode'), 'telegram-chunked');
  for (const key of ['Accept-Ranges', 'X-KVault-Chunk-Size', 'X-KVault-Chunk-Lengths']) assert.equal(response.headers.get(key), null);
});

test('thumbnail-only mode does not redirect to the original file when a thumbnail is missing', async () => {
  const request = new Request(origin + '/thumb/missing.png?thumbOnly=1');
  const response = await thumb({ env: {}, request, params: { path: 'missing.png' } });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('Location'), null);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('an upstream 200 that ignores Range is capped and canceled without a partial UTF-8 character', async () => {
  const encoder = new TextEncoder();
  let canceled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('a'.repeat(INITIAL_BYTES - 1) + '界' + 'z'.repeat(20)));
    },
    cancel() { canceled = true; },
  }));
  const result = await readTextPrefix(response, INITIAL_BYTES);
  assert.equal(result.text, 'a'.repeat(INITIAL_BYTES - 1));
  assert.equal(result.truncated, true);
  assert.equal(canceled, true);
});

test('short, empty and partial Range bodies preserve their real completion status', async () => {
  const complete = await readTextPrefix(new Response('一行', {
    status: 206, headers: { 'Content-Range': 'bytes 0-5/6' },
  }), INITIAL_BYTES);
  assert.deepEqual(complete, { text: '一行', truncated: false, total: 6 });

  const partial = await readTextPrefix(new Response('一行', {
    status: 206, headers: { 'Content-Range': 'bytes 0-5/18' },
  }), INITIAL_BYTES);
  assert.deepEqual(partial, { text: '一行', truncated: true, total: 18 });
  await assert.rejects(readTextPrefix(new Response('other', {
    status: 206, headers: { 'Content-Range': 'bytes 4-8/18' },
  }), INITIAL_BYTES), /读取范围/);
  assert.deepEqual(await readTextPrefix(new Response(''), INITIAL_BYTES), { text: '', truncated: false, total: null });
});
