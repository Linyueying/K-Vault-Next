import assert from 'node:assert/strict';
import test from 'node:test';
import * as route from '../functions/api/chunked-upload/complete.js';
import { encodeTelegramPartRef } from '../functions/utils/chunk-state.js';
import { STAGED_COMMIT_TTL_SECONDS } from '../functions/utils/staged-upload-commit.js';
import { verifyPartReceipts } from '../functions/utils/upload-completion/contract.js';
import { prepareR2Publication } from '../functions/utils/upload-completion/native-r2.js';
import { finishPublishedCompletion } from '../functions/utils/upload-completion/receipts.js';
import { buildTelegramManifest } from '../functions/utils/upload-completion/telegram-manifest.js';

test('completion route preserves its public exports and UTF-8 metadata byte limit', () => {
  assert.deepEqual(Object.keys(route).sort(), ['KV_METADATA_SAFE_LIMIT', 'assertMetadataSizeSafe', 'onRequestPost']);
  assert.equal(route.KV_METADATA_SAFE_LIMIT, 1000);
  const exact = 'é'.repeat(499); // plus the two JSON string quotes
  assert.equal(route.assertMetadataSizeSafe(exact), 1000);
  assert.throws(() => route.assertMetadataSizeSafe(exact + 'a'), /1001 bytes > 1000/);
});

for (const [name, uploadId, storageMode] of [
  ['native S3', '53' + '1'.repeat(32), 's3'],
  ['legacy staged', 'a'.repeat(32), 'webdav'],
]) {
  test(name + ' replays the saved completion body with JSON headers after task cleanup', async () => {
    const body = { success: true, src: '/file/' + storageMode + ':demo.txt', fileName: 'demo.txt', fileSize: 3 };
    const done = { ownerId: 'alice', storageMode, body, expiresAt: Date.now() + 60_000 };
    const seen = [];
    const env = {
      BASIC_USER: 'alice', BASIC_PASS: 'test', UPLOAD_METRICS_SAMPLE_RATE: '0',
      img_url: { async get(key) { seen.push(key); return key === 'upload-done:' + uploadId ? done : null; } },
    };
    const request = new Request('https://vault.example/api/chunked-upload/complete', {
      method: 'POST', headers: { authorization: 'Basic ' + btoa('alice:test') },
      body: JSON.stringify({ uploadId }),
    });
    const response = await route.onRequestPost({ env, request });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), body);
    assert.ok(seen.includes('upload-done:' + uploadId));
  });
}

test('verification orders durable part receipts and reports zero-based repair indexes', async () => {
  const checksums = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  const parts = checksums.map((sha256, index) => ({ partNumber: index + 1, sha256 }));
  assert.deepEqual(verifyPartReceipts([parts[2], parts[0], parts[1]], checksums).parts, parts);
  const { response } = verifyPartReceipts([parts[1]], checksums);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: '部分分片的 SHA-256 回执缺失或不匹配',
    code: 'CHUNKS_INCOMPLETE', missingChunks: [0, 2], retryable: true,
  });
});

test('Telegram manifest keeps receipt order, message IDs and the short final part', () => {
  const last = { partNumber: 2, etag: encodeTelegramPartRef('part-b') };
  const first = { partNumber: 1, etag: encodeTelegramPartRef('part-a', 42), size: 4 };
  assert.deepEqual(buildTelegramManifest([last, first], 4, 2, 5), {
    nominalChunkSize: 4,
    telegramChunks: [{ i: 0, fileId: 'part-a', msgId: 42, size: 4 }, { i: 1, fileId: 'part-b', size: 1 }],
  });
});

test('R2 prepare orders the parts and checkpoints object_ready without publishing or re-reading the object', async () => {
  const uploadId = 'a'.repeat(32);
  const taskData = {
    uploadId, storageMode: 'r2', fileSize: 5, totalChunks: 2, ownerId: 'alice',
    r2Multipart: { key: 'notes.txt', uploadId: 'mp-fixture' },
  };
  const parts = [{ partNumber: 1, etag: 'p1' }, { partNumber: 2, etag: 'p2' }];
  const sequence = [];
  const env = {
    R2_BUCKET: {
      resumeMultipartUpload(key, id) {
        assert.equal(key, taskData.r2Multipart.key);
        assert.equal(id, taskData.r2Multipart.uploadId);
        return { async complete(receipts) {
          assert.deepEqual(receipts, parts);
          sequence.push('merge');
          return { key, size: 5, etag: 'object-etag' };
        } };
      },
    },
    img_url: { async put(key, value) {
      assert.equal(key, 'upload:' + uploadId);
      const saved = JSON.parse(value);
      assert.equal(saved.r2ObjectEtag, 'object-etag');
      sequence.push(saved.completionPhase);
    } },
  };
  const rollback = { file: null, metadataKey: null };
  const prepared = await prepareR2Publication(env, {
    taskData, uploadId, ownerId: 'alice', totalChunks: 2, fileSizeNum: 5,
  }, { parts: [...parts].reverse() }, rollback);
  assert.deepEqual(sequence, ['merge', 'object_ready']);
  assert.equal(prepared.responseFileKey, 'r2:notes.txt');
  assert.equal(prepared.metadataKey, 'r2:notes.txt');
  assert.deepEqual(prepared.extraMetadata, { r2Key: 'notes.txt' });
});

test('a staged publication cannot delete the task or its chunks before a durable done receipt', async () => {
  const uploadId = 'a'.repeat(32);
  const taskData = { uploadId, storageMode: 'webdav', ownerId: 'alice', fileSize: 3, fileName: 'demo.txt' };
  const writes = [], deleted = [];
  const env = { img_url: {
    async put(key, value, { expirationTtl }) {
      writes.push({ key, snapshot: JSON.parse(value), expirationTtl });
      throw new Error('receipt temporarily unavailable');
    },
    async delete(key) { deleted.push(key); },
  } };
  const response = await finishPublishedCompletion({ env }, {
    uploadId, ownerId: 'alice', storageType: 'webdav', taskData, fileSizeNum: 3, totalChunks: 1,
  }, {
    responseFileKey: 'webdav:demo.txt', metadataKey: 'webdav:demo.txt', staging: { chunkBackend: 'kv' },
  }, {}, { file: null });
  assert.deepEqual(deleted, []);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].key, 'upload-done:' + uploadId);
  assert.equal(writes[0].snapshot.body.src, '/file/webdav:demo.txt');
  assert.equal(writes[0].expirationTtl, STAGED_COMMIT_TTL_SECONDS);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('content-type'), 'application/json');
  const failure = await response.json();
  assert.equal(failure.code, 'STAGED_COMMIT_UNAVAILABLE');
  assert.equal(failure.retryable, true);
});
