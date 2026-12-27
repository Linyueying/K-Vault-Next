import { readUploadAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import UploadEngine from '../assets/js/upload-engine.js';

const MB = 1024 * 1024;

async function simulate({ adaptive = true, link = 'scales', size = 16 * MB, count = 44, losses = {}, noAck = false, remote = false }) {
  let now = 0, peak = 0, peakBytes = 0, remotePromise, remoteStarted, remoteOverlap, endRemote;
  const failures = new Map();
  const admission = UploadEngine.createR2UploadWindow(() => now);
  const bodies = new Set(), trace = [], confirmed = new Map();
  // A fixed per-lane rate in the scales case, versus one rate shared across
  // all lanes in the bottleneck case. Parts and models are equal in all pairs.
  const plan = UploadEngine.createPlan({ size: size * count, partSize: size, totalParts: count });
  const outcome = UploadEngine.runParts(plan, {
    concurrency: adaptive ? 4 : 2,
    send(part, lane) {
      return UploadEngine.retry(() => admission.withSlot(null, ack => new Promise((resolve, reject) => {
        const { active, bytes, cap } = admission.snapshot();
        peak = Math.max(peak, active);
        peakBytes = Math.max(peakBytes, bytes);
        trace.push({ index: part.index, active, cap, at: now, remote: Boolean(endRemote) });
        bodies.add({ part, ack, resolve, reject, remaining: part.size });
      }), part.size, adaptive), {
        maxAttempts: 2,
        onFailure(error) {
          assert.ok(error.status === 429 || error.status === 503);
          assert.equal(admission.snapshot().cap, 1);
          lane.reset();
          return 'retry'; // adapter retry delay is omitted from this model
        },
      });
    },
    onConfirmed(part, receipt) { confirmed.set(part.index, receipt.partNumber); },
  });
  let finished = false;
  outcome.then(() => { finished = true; }, () => { finished = true; });
  for (let step = 0; ; step++) {
    await flush();
    if (finished) break;
    if (remote && !remotePromise && peak === 4) {
      assert.ok(admission.snapshot().active > 2);
      remotePromise = admission.withRemoteTransfer(null, () => new Promise(resolve => {
        remoteStarted = now;
        remoteOverlap = admission.snapshot().active;
        endRemote = resolve;
      }));
    }
    if (endRemote && now >= remoteStarted + 3000) { endRemote(); endRemote = null; }
    assert.ok(step < count * 3, 'simulation must progress');
    assert.ok(bodies.size, 'a queued slot must not deadlock');
    const unitRate = size / 600;
    const rate = link === 'scales' ? unitRate : 2 * unitRate / bodies.size;
    const elapsed = Math.min(...[...bodies].map(body => body.remaining / rate));
    now += elapsed;
    for (const body of bodies) body.remaining -= elapsed * rate;
    for (const body of [...bodies]) {
      if (body.remaining > 1) continue;
      bodies.delete(body);
      const failure = losses[body.part.index];
      if (failure && !failures.has(body.part.index)) {
        failures.set(body.part.index, { at: now, starts: trace.length });
        body.reject(Object.assign(new Error('synthetic retryable fault'), failure));
        continue;
      }
      if (!noAck) body.ack();
      body.resolve({ partNumber: body.part.number });
    }
  }
  const result = await outcome;
  if (endRemote) endRemote();
  await remotePromise;
  assert.equal(result.complete, true);
  assert.equal(result.confirmedBytes, size * count);
  assert.equal(confirmed.size, count);
  assert.deepEqual([...confirmed.entries()].sort((a, b) => a[0] - b[0]),
    Array.from({ length: count }, (_, index) => [index, index + 1]));
  assert.equal(admission.snapshot().bytes, 0);
  return { now, peak, peakBytes, trace, failures, remoteOverlap };
}

test('R2 probes with ACK throughput, not active requests, and stays within the page budget', async t => {
  const baseline = await simulate({ adaptive: false });
  const candidate = await simulate({});
  assert.equal(baseline.peak, 2);
  assert.equal(candidate.peak, 4);
  assert.ok(candidate.now < baseline.now * 0.9);
  assert.ok(candidate.peakBytes <= 128 * MB);
  assert.ok(candidate.trace.filter(item => item.at === 0).every(item => item.active <= 2));
  const withoutAck = await simulate({ noAck: true });
  assert.equal(withoutAck.peak, 2, 'no ACK signal means no lane increase');
  t.diagnostic(`Same synthetic 44×16 MiB: two lanes ${baseline.now} ms; adaptive ${candidate.now} ms; no real network`);
});

test('R2 backs out of an unproductive trial under a shared fixed-rate uplink', async t => {
  const baseline = await simulate({ adaptive: false, link: 'bottleneck' });
  const candidate = await simulate({ link: 'bottleneck' });
  assert.equal(candidate.peak, 3, 'sample lane 3 but do not proceed to lane 4 without a gain');
  const firstTrial = candidate.trace.findIndex(item => item.cap === 3);
  assert.ok(candidate.trace.slice(firstTrial + 1).some(item => item.cap === 2), 'return to 2 after the trial');
  assert.ok(candidate.now <= baseline.now * 1.05, 'do not regress the modeled bottleneck');
  t.diagnostic(`Same synthetic bottleneck: two lanes ${baseline.now} ms; adaptive ${candidate.now} ms`);
});

test('R2 rate limit shrinks new admissions and retry reuses the original part geometry', async () => {
  const index = 22;
  const candidate = await simulate({ losses: { [index]: { status: 429, retryAfterMs: 10_000 }, 25: { status: 503 } } });
  assert.equal(candidate.peak, 4);
  const first = candidate.failures.get(index), second = candidate.failures.get(25);
  assert.ok(first && second && second.at + 5000 < first.at + 10_000, 'later transient is shorter than the 429 wait');
  assert.equal(candidate.trace.filter(item => item.index === index).length, 2, 'resend that part exactly once');
  const after = candidate.trace.slice(first.starts).filter(item => item.at < first.at + 10_000);
  assert.ok(after.length > 0);
  assert.ok(after.every(item => item.cap === 1 && item.active === 1));
});

test('a remote transfer waits for extra browser lanes to drain and disables probing while active', async () => {
  const candidate = await simulate({ remote: true });
  assert.ok(candidate.remoteOverlap <= 2);
  assert.ok(candidate.trace.filter(item => item.remote).length > 2);
  assert.ok(candidate.trace.filter(item => item.remote).every(item => item.cap === 2 && item.active <= 2));
});

test('upload console initializes with an older engine and retains the two-slot semaphore', () => {
  const source = readUploadAppSource();
  const initialize = engine => {
    const requestedSlots = [];
    engine.createRequestSemaphore = limit => {
      requestedSlots.push(limit);
      return UploadEngine.createRequestSemaphore(limit);
    };
    let mounted = 0;
    const window = { location: new URL('https://vault.test/upload.html'), KVaultUploadEngine: engine };
    runInNewContext(source, { window, URLSearchParams, Vue: {
      reactive: value => value,
      createApp() { return { mount() { mounted += 1; } }; },
    } });
    assert.equal(mounted, 1);
    return requestedSlots;
  };
  // A truly older engine lacks both the R2 window and createFileUploader
  // (which now owns the Telegram slot), so both semaphore fallbacks engage.
  const {
    createR2UploadWindow: _missingR2Window,
    createFileUploader: _missingFileUploader,
    ...legacyEngine
  } = UploadEngine;
  assert.deepEqual(initialize(legacyEngine), [2, 1]);
  // The current engine supplies both windows itself; no fallback semaphore.
  assert.deepEqual(initialize({ ...UploadEngine }), []);
});

test('R2 byte budget vetoes extra lanes even when receipts are fast; queued abort returns its slot', async () => {
  const large = await simulate({ size: 50 * MB });
  assert.equal(large.peak, 2);
  assert.ok(large.peakBytes <= 128 * MB);

  const admission = UploadEngine.createR2UploadWindow(() => 0);
  const controller = new AbortController();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const first = admission.withSlot(null, () => blocked, MB);
  const second = admission.withSlot(null, () => blocked, MB);
  const cancelled = admission.withSlot(controller.signal, () => assert.fail('cancelled work must not start'), MB);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  release();
  await Promise.all([first, second]);
  assert.deepEqual(admission.snapshot(), { cap: 2, active: 0, bytes: 0 });
});
