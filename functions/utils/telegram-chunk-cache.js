import { CHUNK_SIZE_TELEGRAM } from './chunk-limits.js';

const PREFIX = '__kvault_internal/tg-chunks/';
const SLOTS = PREFIX + 'v2/';
const SLOT_COUNT = 128;
const slotKeys = new Set(Array.from({ length: SLOT_COUNT }, (_, i) => SLOTS + i));
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const sweeps = new WeakMap();
let activeCapture = false;

export const telegramCacheLimits = Object.freeze({
  slots: SLOT_COUNT,
  maxBytes: SLOT_COUNT * CHUNK_SIZE_TELEGRAM,
  ttlDays: TTL_MS / 86400000,
});

// The slot name bounds the number of objects across all isolates. R2 returns
// the metadata and bytes of one object version together, even during overwrite.
function slotFor(digest) {
  return SLOTS + (parseInt(digest.slice(0, 2), 16) % SLOT_COUNT);
}

async function sweep(bucket, state) {
  const cutoff = new Date(Date.now() - TTL_MS);
  const slots = await bucket.list({ prefix: SLOTS, limit: SLOT_COUNT });
  const expired = slots.objects.filter(obj => slotKeys.has(obj.key) && obj.size > 0 && obj.uploaded < cutoff);
  // R2 delete has no precondition. Replace expired data with zero bytes only
  // if the object is still old, so a concurrent refill keeps its payload.
  await Promise.all(expired.slice(0, 8).map(obj =>
    bucket.put(obj.key, new Uint8Array(0), { onlyIf: { uploadedBefore: cutoff } })
  ));

  // v1 used unbounded immutable keys. Retire one page at a time and only
  // touch keys produced by the old writer. The v2 writer never reuses these.
  const legacy = PREFIX + 'v1/';
  const page = await bucket.list({ prefix: legacy, limit: 128, cursor: state.cursor });
  const keys = page.objects.map(obj => obj.key)
    .filter(key => key.startsWith(legacy) && /^[0-9a-f]{64}$/.test(key.slice(legacy.length)));
  if (keys.length) await bucket.delete(keys);
  state.cursor = page.truncated ? page.cursor : undefined;
}

function maintain(context, bucket) {
  if (typeof context.waitUntil !== 'function') return;
  let state = sweeps.get(bucket);
  if (!state) {
    state = { next: 0, cursor: undefined };
    sweeps.set(bucket, state);
  }
  if (Date.now() < state.next) return;
  state.next = Date.now() + SWEEP_INTERVAL_MS;
  context.waitUntil(sweep(bucket, state).catch(() => {}));
}

// Discard a late result if the cache misses its deadline. Binding get() has
// no AbortSignal parameter, and an unread late body still needs cancellation.
export async function withCacheDeadline(promise, ms, onLate) {
  let timer;
  let expired = false;
  try {
    return await Promise.race([
      promise.then(value => {
        if (expired) onLate?.(value);
        return value;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('cache timeout')); }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function discardObject(obj) {
  obj?.body?.cancel().catch(() => {});
}

export async function readTelegramChunk(context, digest, size, offset, length) {
  const bucket = context.env.TG_CACHE_BUCKET;
  maintain(context, bucket);
  const obj = await withCacheDeadline(bucket.get(slotFor(digest), { range: { offset, length } }), 500, discardObject);
  const uploaded = obj?.uploaded instanceof Date ? obj.uploaded.getTime() : NaN;
  if (obj?.body && obj.size === size && obj.customMetadata?.chunk === digest &&
      Number.isFinite(uploaded) && uploaded > Date.now() - TTL_MS && uploaded <= Date.now() &&
      obj.range?.offset === offset && obj.range?.length === length) {
    return obj.body;
  }
  discardObject(obj);
  return null;
}

// 捕获进 R2 的单个分片上限。
//
// 捕获必须先把整片字节复制进 `new Uint8Array(size)`，18MB 的 Telegram 分片
// 就是一次 18MB 的堆分配 + 18MB 的 set() 拷贝，与下载流共用 128MB isolate，
// 是 1102 的隐患。下载链路现在一次只处理一个分片、整片直接透传，捕获已无
// 收益，因此只对 ≤4MB 的小块开放；更大的分片一律跳过。
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

export function captureTelegramChunk(context, digest, size) {
  if (!digest || activeCapture || size <= 0 || size > MAX_CAPTURE_BYTES ||
      size > CHUNK_SIZE_TELEGRAM || typeof context.waitUntil !== 'function') return null;
  let bytes;
  try {
    bytes = new Uint8Array(size);
  } catch {
    return null;
  }
  activeCapture = true;
  let offset = 0;
  let writing = false;
  return {
    append(view) {
      bytes.set(view, offset);
      offset += view.byteLength;
      if (offset !== size) return;
      writing = true;
      const job = Promise.resolve().then(() => context.env.TG_CACHE_BUCKET.put(slotFor(digest), bytes, {
        customMetadata: { chunk: digest },
      })).catch(() => {}).finally(() => { activeCapture = false; });
      try { context.waitUntil(job); } catch { /* Cache writes are best effort. */ }
    },
    discard() {
      if (!writing) activeCapture = false;
    },
  };
}
