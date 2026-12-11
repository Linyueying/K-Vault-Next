import './test-operational-events.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { onRequestPost } from '../functions/api/upload-metrics.js';
import { observeUploadRequest } from '../functions/utils/upload-metrics.js';

test('client aggregates retries and storage confirmation, reporting only once at terminal state', async () => {
  const requests = [];
  let now = 15;
  const window = {};
  runInNewContext(readFileSync(new URL('../assets/js/upload-metrics.js', import.meta.url), 'utf8'), {
    window,
    performance: { now: () => now },
    fetch: async (url, options) => requests.push({ url, ...options }),
  });
  const metrics = window.KVaultUploadMetrics;
  const task = { size: 100, targetMode: 'r2', metricsQueuedAt: 5 };
  metrics.start(task, 'file');
  await metrics.measure(task, 'initMs', async () => { now = 20; });
  const interrupted = metrics.request(task, 'part-0', 100);
  interrupted.progress(40);
  now = 30;
  interrupted.finish();
  metrics.start(task, 'file'); // Retry or resume keeps the in-memory aggregate.
  const final = metrics.request(task, 'part-0', 100);
  now = 35;
  final.sent();
  now = 50;
  final.finish();
  metrics.confirmed(task, 100);
  assert.equal(requests.length, 0);
  metrics.finish(task, 'complete');
  metrics.finish(task, 'abort');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/upload-metrics');
  assert.equal(requests[0].keepalive, true);
  assert.deepEqual(JSON.parse(requests[0].body), {
    source: 'file', backend: 'r2', outcome: 'complete', sizeBytes: 100, resumed: false, lastByteToLinkMs: 15,
    elapsedMs: 45, queueMs: 10, initMs: 5, firstSendMs: 15, transferMs: 15,
    confirmMs: 15, confirmedBytes: 100, newlyConfirmedBytes: 100, sentBytes: 140, retriedBytes: 100,
  });
});

test('metrics endpoint accepts only a bounded same-origin report and logs allowlisted fields', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const request = (body, origin = 'https://example.test') => new Request('https://example.test/api/upload-metrics', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body,
  });
  assert.equal((await onRequestPost({ request: request('{}', 'https://other.test') })).status, 403);
  assert.equal((await onRequestPost({ request: request('x'.repeat(2049)) })).status, 413);
  assert.equal((await onRequestPost({ request: request('{"outcome":"unknown"}') })).status, 400);
  assert.equal(log.mock.callCount(), 0);
  const report = { outcome: 'failed', source: 'url', backend: 'telegram', elapsedMs: 32, prepareMs: 4.3, permitWaitMs: 8.2, fileName: 'secret.txt', url: 'https://private.test' };
  assert.equal((await onRequestPost({ request: request(JSON.stringify(report)) })).status, 204);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
    event: 'upload_client', outcome: 'failed', source: 'url', backend: 'telegram', elapsedMs: 32, prepareMs: 4, permitWaitMs: 8,
  });
});

test('request observations separate storage and receipt without consuming the response', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const log = t.mock.method(console, 'log', () => {});
  const response = await observeUploadRequest('chunk', async (context, timing) => {
    timing.backend = 'telegram';
    timing.phase('storage');
    timing.phase('receipt');
    timing.failure = 'receipt_write';
    return Response.json({ error: 'retry' }, { status: 503 });
  })({
    request: new Request('https://example.test/api/chunked-upload/chunk', {
      headers: { 'cf-ray': 'test-ray' },
    }),
  });
  assert.deepEqual(await response.json(), { error: 'retry' });
  const [entry] = log.mock.calls;
  const data = JSON.parse(entry.arguments[0]);
  assert.equal(data.status, 503);
  assert.equal(data.failure, 'receipt_write');
  assert.deepEqual(Object.keys(data.phases), ['setup', 'storage', 'receipt']);
});

test('admin resume groups only sanitized phase durations; logical file size is not new throughput', async t => {
  const parse = t.mock.method(console, 'log', () => {});
  const url = 'https://vault.test/api/upload-metrics';
  const report = {source: 'admin', backend: 'r2', outcome: 'complete', resumed: true,
    sizeBytes: 512000000, confirmedBytes: 512000000, newlyConfirmedBytes: 12,
    elapsedMs: 1000, hashMs: 1.6, hashQueueMs: 2.6, resumeVerifyMs: 8, lastByteToLinkMs: 4,
    fileName: 'secret', uploadId: 'hidden', keys: ['not logged'], sharePassword: 'no'};
  const response = await onRequestPost({request: new Request(url, {method: 'POST', headers: {
    Origin: 'https://vault.test', 'Content-Type':'application/json'}, body: JSON.stringify(report)})});
  assert.equal(response.status, 204);
  const logged = JSON.parse(parse.mock.calls[0].arguments[0]);
  assert.equal(logged.newlyConfirmedBytes * 1000 / logged.elapsedMs, 12);
  assert.deepEqual([logged.source, logged.resumed, logged.hashMs, logged.hashQueueMs, logged.resumeVerifyMs, logged.lastByteToLinkMs],
    ['admin',true,2,3,8,4]);
  for (const secret of ['fileName','uploadId','keys','sharePassword']) assert.equal(Object.hasOwn(logged, secret), false);
});
