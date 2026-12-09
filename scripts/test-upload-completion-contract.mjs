import assert from 'node:assert/strict';
import test from 'node:test';
import * as route from '../functions/api/chunked-upload/complete.js';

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
