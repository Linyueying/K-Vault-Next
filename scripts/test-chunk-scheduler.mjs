import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ChunkScheduler = require('../assets/js/chunk-scheduler.js');

const MB = 1024 * 1024;
const CHUNK_18MB = 18 * MB;

test('Telegram scheduler paces 62 chunks (~1.1GB, past 590MB) within <=18 dispatches/60s and transitions smoothly to single-lane steady state', () => {
  let now = 100000;
  const pending = Array.from({ length: 62 }, (_, i) => i);
  const scheduler = ChunkScheduler.createChunkScheduler({
    isTelegramChunked: true,
    pending,
    maxWorkers: 2,
    now: () => now,
    random: () => 0.5,
  });

  const dispatchTimes = [];
  const completed = [];

  while (!scheduler.isEmpty()) {
    const decision = scheduler.nextDispatchDecision(now);
    if (!decision.ready) {
      now += decision.waitMs;
      continue;
    }
    const taken = scheduler.takeNextReady(now);
    assert.equal(taken.done, false);
    assert.ok(taken.entry);

    scheduler.markDispatched(now);
    dispatchTimes.push(now);

    // Simulate fast network: 18MB chunk uploads in 900ms (previously blasted 33 chunks in <40s and hit 590MB cliff)
    now += 900;
    scheduler.markSettled();
    scheduler.recordSuccess({ reused: false }, now);
    completed.push(taken.entry.index);
  }

  assert.equal(completed.length, 62);
  const finalState = scheduler.getState(now);
  assert.equal(finalState.steadyMode, true);
  assert.equal(finalState.activeLimit, 1);

  // Verify initial burst (first 6 chunks) respects >= 1200ms stagger
  for (let i = 1; i < ChunkScheduler.TG_BURST_ALLOWANCE; i += 1) {
    const gap = dispatchTimes[i] - dispatchTimes[i - 1];
    assert.ok(gap >= ChunkScheduler.TG_BURST_MIN_GAP_MS, `Burst gap #${i} was ${gap}ms`);
  }

  // Verify steady-state pacing after burst (>= 3200ms Start-to-Start)
  for (let i = ChunkScheduler.TG_BURST_ALLOWANCE + 1; i < dispatchTimes.length; i += 1) {
    const gap = dispatchTimes[i] - dispatchTimes[i - 1];
    assert.ok(gap >= ChunkScheduler.TG_PACING_STEPS[0], `Steady gap #${i} was ${gap}ms`);
  }

  // Verify sliding 60s window NEVER exceeds 18 dispatches across all 62 chunks (including chunk 32-34 ~ 590MB)
  for (let i = 0; i < dispatchTimes.length; i += 1) {
    const t = dispatchTimes[i];
    const inWindow = dispatchTimes.filter((x) => x > t - ChunkScheduler.TG_WINDOW_MS && x <= t).length;
    assert.ok(
      inWindow <= ChunkScheduler.TG_WINDOW_LIMIT,
      `Dispatches in 60s window at chunk ${i} (${inWindow}) exceeded limit ${ChunkScheduler.TG_WINDOW_LIMIT}`
    );
  }
});

test('Telegram scheduler defers TG_PART_BUSY to back of queue so other chunks proceed, and activates pacing on 503 server busy', () => {
  let now = 500000;
  const scheduler = ChunkScheduler.createChunkScheduler({
    isTelegramChunked: true,
    pending: [30, 31, 32, 33],
    maxWorkers: 2,
    now: () => now,
    random: () => 0.2,
  });

  // Dispatch chunk 30 -> returns 503 TG_PART_BUSY with Retry-After: 5s
  assert.equal(scheduler.nextDispatchDecision(now).ready, true);
  const first = scheduler.takeNextReady(now).entry;
  assert.equal(first.index, 30);
  scheduler.markDispatched(now);
  now += 200;
  scheduler.markSettled();

  const busyOutcome = scheduler.handleFailure(first, { status: 503, code: 'TG_PART_BUSY', retryAfterMs: 5000 }, now);
  assert.equal(busyOutcome.action, 'requeue');
  assert.equal(busyOutcome.kind, 'part_busy');
  assert.equal(scheduler.getState(now).steadyMode, true);
  assert.equal(scheduler.getState(now).activeLimit, 1);

  // Advance past Start-to-Start pacing (3200ms) while chunk 30 is still deferred (5000ms+) -> chunk 31 must run NEXT!
  now += 3300;
  assert.equal(scheduler.nextDispatchDecision(now).ready, true);
  const second = scheduler.takeNextReady(now).entry;
  assert.equal(second.index, 31, 'Deferred busy chunk 30 must allow chunk 31 to make progress');

  // Chunk 31 hits 503 TG_PART_RETRY ("服务端繁忙") -> must trigger shared server_busy cooldown and step up pacingStep
  scheduler.markDispatched(now);
  now += 500;
  scheduler.markSettled();
  const prevStep = scheduler.getState(now).pacingStep;
  const serverErrOutcome = scheduler.handleFailure(second, { status: 503, code: 'TG_PART_RETRY' }, now);
  assert.equal(serverErrOutcome.action, 'requeue');
  assert.equal(serverErrOutcome.kind, 'server_busy');
  const stAfter503 = scheduler.getState(now);
  assert.equal(stAfter503.cooldownReason, 'server_busy');
  assert.ok(stAfter503.cooldownRemainMs >= 1500);
  assert.equal(stAfter503.pacingStep, prevStep + 1);
  assert.equal(scheduler.nextDispatchDecision(now).reason, 'server_busy');

  // Reused chunk success must NOT consume Telegram sliding-window quota
  now += stAfter503.cooldownRemainMs + 100;
  const beforeWindow = scheduler.getState(now).windowCount;
  const third = scheduler.takeNextReady(now).entry;
  scheduler.markDispatched(now);
  scheduler.markSettled();
  scheduler.recordSuccess({ reused: true }, now);
  assert.equal(scheduler.getState(now).windowCount, beforeWindow, 'Reused chunk must not consume sendDocument window quota');
  assert.ok(third);
});

test('Telegram scheduler recovers pacing step after sustained clean streak and handles 429 long cooldown gracefully', () => {
  let now = 800000;
  const pending = Array.from({ length: 15 }, (_, i) => i);
  const scheduler = ChunkScheduler.createChunkScheduler({
    isTelegramChunked: true,
    pending,
    maxWorkers: 2,
    now: () => now,
    random: () => 0.1,
  });

  // Trigger a short 429 -> steps up pacingStep and puts chunk at front
  const e0 = scheduler.takeNextReady(now).entry;
  scheduler.markDispatched(now);
  scheduler.markSettled();
  const rl = scheduler.handleFailure(e0, { status: 429, code: 'TG_RATE_LIMITED', retryAfterMs: 12000 }, now);
  assert.equal(rl.action, 'requeue');
  assert.equal(rl.kind, 'rate_limit');
  assert.equal(scheduler.getState(now).pacingStep, 1);

  now += rl.waitMs + 10;
  const resumedFirst = scheduler.takeNextReady(now).entry;
  assert.equal(resumedFirst.index, 0, '429 must keep chunk 0 at front of queue');
  scheduler.markDispatched(now);
  scheduler.markSettled();
  scheduler.recordSuccess({ reused: false }, now);

  // 9 more clean chunks (total 10 = TG_RECOVERY_STREAK) -> pacingStep relaxes from 1 back to 0
  for (let k = 1; k < ChunkScheduler.TG_RECOVERY_STREAK; k += 1) {
    const dec = scheduler.nextDispatchDecision(now);
    if (!dec.ready) now += dec.waitMs;
    const e = scheduler.takeNextReady(now).entry;
    scheduler.markDispatched(now);
    now += 1000;
    scheduler.markSettled();
    scheduler.recordSuccess({ reused: false }, now);
  }
  assert.equal(scheduler.getState(now).pacingStep, 0, 'Pacing step should step down after clean streak');

  // Long 429 (>300s) must fail gracefully with longCooldown flag
  const dec = scheduler.nextDispatchDecision(now);
  if (!dec.ready) now += dec.waitMs;
  const eLong = scheduler.takeNextReady(now).entry;
  scheduler.markDispatched(now);
  scheduler.markSettled();
  const longOutcome = scheduler.handleFailure(eLong, { status: 429, code: 'TG_RATE_LIMITED', retryAfterMs: 420000 }, now);
  assert.equal(longOutcome.action, 'fail');
  assert.equal(longOutcome.longCooldown, true);
});

test('resolveResumedChunks preserves progress after pause/resume and never resets progress bar to zero on next chunk', () => {
  const fileSize = 60 * CHUNK_18MB; // 1080 MB (60 chunks)
  const localDone = Array.from({ length: 33 }, (_, i) => i); // 594 MB uploaded before pause
  const localParts = localDone.map((i) => ({
    partNumber: i + 1,
    etag: `tg:{"f":"FILE_${i}","m":${1000 + i}}`,
  }));

  // Case 1: Normal resume where server returns all 33 chunks
  const r1 = ChunkScheduler.resolveResumedChunks({
    isFreshTask: false,
    serverResumed: true,
    isTelegramChunked: true,
    totalChunks: 60,
    chunkSize: CHUNK_18MB,
    fileSize,
    serverDone: localDone,
    localDone,
    serverParts: localParts,
    localParts,
  });
  assert.equal(r1.doneSet.size, 33);
  assert.equal(r1.uploadedBase, 33 * CHUNK_18MB);
  const progressBeforeNext = ChunkScheduler.computeProgressPercent(r1.uploadedBase, fileSize);
  assert.equal(progressBeforeNext, 54);
  // Uploading 1 more chunk advances monotonically (54% -> 56%), never resets to 0%
  const progressAfterOneChunk = ChunkScheduler.computeProgressPercent(r1.uploadedBase + CHUNK_18MB, fileSize);
  assert.equal(progressAfterOneChunk, 56);

  // Case 2: KV eventual consistency returns empty serverDone on SAME resumed uploadId -> verified localParts preserve progress!
  const r2 = ChunkScheduler.resolveResumedChunks({
    isFreshTask: false,
    serverResumed: true,
    isTelegramChunked: true,
    totalChunks: 60,
    chunkSize: CHUNK_18MB,
    fileSize,
    serverDone: [],
    localDone,
    serverParts: [],
    localParts,
  });
  assert.equal(r2.doneSet.size, 33);
  assert.equal(r2.uploadedBase, 33 * CHUNK_18MB);
  assert.equal(ChunkScheduler.computeProgressPercent(r2.uploadedBase, fileSize), 54);
  assert.equal(ChunkScheduler.computeProgressPercent(r2.uploadedBase + CHUNK_18MB, fileSize), 56);

  // Case 3: complete.js CHUNKS_INCOMPLETE reports missingChunks: [12] -> only chunk 12 excluded, 32 chunks preserved!
  const r3 = ChunkScheduler.resolveResumedChunks({
    isFreshTask: false,
    serverResumed: true,
    isTelegramChunked: true,
    totalChunks: 60,
    chunkSize: CHUNK_18MB,
    fileSize,
    serverDone: localDone.filter((i) => i !== 12),
    localDone,
    serverParts: localParts.filter((p) => p.partNumber !== 13),
    localParts,
    missingChunks: [12],
  });
  assert.equal(r3.doneSet.size, 32);
  assert.equal(r3.doneSet.has(12), false);
  assert.equal(r3.collectedParts.some((p) => p.partNumber === 13), false);
  assert.equal(ChunkScheduler.computeProgressPercent(r3.uploadedBase, fileSize), 53);

  // Case 4: Genuine fresh task (new uploadId) starts cleanly from serverDone
  const r4 = ChunkScheduler.resolveResumedChunks({
    isFreshTask: true,
    serverResumed: false,
    isTelegramChunked: true,
    totalChunks: 60,
    chunkSize: CHUNK_18MB,
    fileSize,
    serverDone: [],
    localDone,
    serverParts: [],
    localParts,
  });
  assert.equal(r4.doneSet.size, 0);
  assert.equal(r4.uploadedBase, 0);
});
