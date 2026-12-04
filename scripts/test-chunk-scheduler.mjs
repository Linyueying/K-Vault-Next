import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ChunkScheduler = require('../assets/js/chunk-scheduler.js');

const MB = 1024 * 1024;

test('computeUploadedBytes counts the partial tail chunk exactly once and clamps at fileSize', () => {
  const chunkSize = 18 * MB;
  const fileSize = 40 * MB; // 18 + 18 + 4
  assert.equal(ChunkScheduler.computeUploadedBytes(new Set([0, 1]), chunkSize, fileSize), 36 * MB);
  assert.equal(ChunkScheduler.computeUploadedBytes(new Set([0, 1, 2]), chunkSize, fileSize), fileSize);
  // 越界 / 非法下标不计入
  assert.equal(ChunkScheduler.computeUploadedBytes(new Set([0, 9, -1, 1.5]), chunkSize, fileSize), 18 * MB);
  assert.equal(ChunkScheduler.computeUploadedBytes(null, chunkSize, fileSize), 0);
  assert.equal(ChunkScheduler.computeUploadedBytes(new Set([0]), 0, fileSize), 0);
});

test('computeProgressPercent never reports 100 before the server confirms completion', () => {
  assert.equal(ChunkScheduler.computeProgressPercent(0, 1000), 0);
  assert.equal(ChunkScheduler.computeProgressPercent(500, 1000), 50);
  assert.equal(ChunkScheduler.computeProgressPercent(1000, 1000), 99);
  assert.equal(ChunkScheduler.computeProgressPercent(9999, 1000), 99);
  assert.equal(ChunkScheduler.computeProgressPercent(-5, 1000), 0);
  assert.equal(ChunkScheduler.computeProgressPercent(NaN, 1000), 0);
  assert.equal(ChunkScheduler.computeProgressPercent(10, 0), 0);
});

test('createRequestSemaphore(1) serializes Telegram sends and keeps FIFO order', async () => {
  const withSlot = ChunkScheduler.createRequestSemaphore(1);
  const events = [];
  let active = 0;
  let peak = 0;

  const job = (id, ms) => withSlot(new AbortController().signal, async () => {
    active += 1;
    peak = Math.max(peak, active);
    events.push(`start-${id}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    events.push(`end-${id}`);
    active -= 1;
  });

  await Promise.all([job(1, 20), job(2, 1), job(3, 1)]);

  assert.equal(peak, 1, '同一时刻只允许一个 Telegram 分片在飞');
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});

test('createRequestSemaphore(limit) admits exactly `limit` concurrent callers', async () => {
  const withSlot = ChunkScheduler.createRequestSemaphore(2);
  let active = 0;
  let peak = 0;
  const release = [];
  const hold = () => new Promise((resolve) => release.push(resolve));

  const job = () => withSlot(new AbortController().signal, async () => {
    active += 1;
    peak = Math.max(peak, active);
    await hold();
    active -= 1;
  });

  const first = job();
  const second = job();
  const third = job();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(peak, 2, '前两个立即拿到名额');
  assert.equal(release.length, 2);

  release[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(release.length, 3, '第一个释放后第三个才被唤醒');

  release[1]();
  release[2]();
  await Promise.all([first, second, third]);
  assert.equal(peak, 2);
});

test('a queued caller aborted while waiting rejects and does not leak the slot', async () => {
  const withSlot = ChunkScheduler.createRequestSemaphore(1);
  const controller = new AbortController();
  let releaseFirst;
  const firstDone = withSlot(new AbortController().signal, () => new Promise((resolve) => {
    releaseFirst = resolve;
  }));

  const queued = withSlot(controller.signal, async () => 'never-runs');
  controller.abort(new Error('cancelled'));

  await assert.rejects(queued, /cancelled/);

  releaseFirst();
  await firstDone;

  // 名额必须仍然可用：取消不应把并发闸门卡死
  const after = await withSlot(new AbortController().signal, async () => 'ok');
  assert.equal(after, 'ok');
});

test('an already-aborted signal never consumes a slot', async () => {
  const withSlot = ChunkScheduler.createRequestSemaphore(1);
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));

  await assert.rejects(withSlot(controller.signal, async () => 'never-runs'), /pre-aborted/);

  let ran = false;
  await withSlot(new AbortController().signal, async () => { ran = true; });
  assert.equal(ran, true, '预取消不得占用名额');
});
