/**
 * Telegram 虚拟分片对象存储（方案一）端到端测试。
 *
 * 运行：node scripts/test-telegram-chunked.mjs
 *
 * 覆盖：
 *  1. status.js 限额暴露（2GB / 20MB 直传阈值 / supportsChunkUpload）
 *  2. init.js 校验（>2GB 拒绝、关闭元数据持久化拒绝、18MB 分片上限与自定义分片）
 *  3. chunk.js 直传 sendDocument（零 KV/R2 暂存、D1 upload_parts 持久化、429 FloodWait Retry-After）
 *  4. 服务端级断点续传（跳过已传分片）
 *  5. complete.js 零字节 Manifest 写入（D1 + KV value，KV metadata < 1024B，纯 KV 读回补全，分享设置兼容）
 *  6. file/[[path]].js 流式拼接与跨分片原生 Range（HEAD 零上游请求、完整 GET SHA-256 校验、
 *     跨片/边界/开放/后缀 Range、If-Range、416、上游忽略 Range 返回 200 的本地切片兜底、
 *     分片 file_path 过期自愈）
 *  7. manage/delete/[id].js 级联批量删除所有 Telegram 分片消息
 *  8. abort.js 取消任务时清理已上传的 Telegram 分片消息与 upload_parts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { installFixedLengthStream, openMigratedDb } from './test-utils.mjs';
import './test-telegram-prehash-init.mjs';

import { onRequestPost as directUpload } from '../functions/upload.js';
import { onRequestGet as statusGet } from '../functions/api/status.js';
import { onRequestPost as initPost, onRequestGet as initGet } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as preparePost } from '../functions/api/chunked-upload/prepare.js';
import { onRequestPost as urlChunkPost } from '../functions/api/chunked-upload/url-chunk.js';
import { onRequestPost as chunkPostRaw } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as completePostRaw } from '../functions/api/chunked-upload/complete.js';
import { onRequestPost as abortPost } from '../functions/api/chunked-upload/abort.js';
import { onRequest as deleteRequest } from '../functions/api/manage/delete/[id].js';
import {
  onRequest as fileRequest,
  buildTgPathEdgeCacheKey,
  clearTgFilePathMemoryCache,
} from '../functions/file/[[path]].js';
import { onRequestGet as getSettings, onRequestPost as saveSettings } from '../functions/api/manage/settings.js';
import { getRecordWithKey } from '../functions/utils/file-record.js';
import { applyShareOptions } from '../functions/utils/share-options.js';
import { ensureSchema, resetSchemaCache } from '../functions/utils/schema.js';
import { deleteTelegramMessagesBatch, parseSignedTelegramFileId } from '../functions/utils/telegram.js';
import { prepareTelegramPart, waitForTelegramHandoff } from '../functions/utils/telegram-permit.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
import {
  CHUNK_SIZE_TELEGRAM,
  TELEGRAM_WEB_UPLOAD_LIMIT,
  TELEGRAM_CHUNKED_MAX_FILE_SIZE,
} from '../functions/utils/chunk-limits.js';

// This route suite is offline. Unmocked diagnostics must never reach a bot,
// even if a new route implementation starts a background fetch.
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error('Offline Telegram test: no provider fetch'); }; });
test.after(() => { globalThis.fetch = originalFetch; });

const MB = 1024 * 1024;

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function makeDeterministicBuffer(size) {
  const buf = new Uint8Array(size);
  let x = 0x9e3779b9;
  for (let i = 0; i < size; i += 1) {
    x = (Math.imul(x ^ (x >>> 16), 0x85ebca6b) + i) >>> 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

function createMockKV() {
  const store = new Map();
  const kv = {
    store,
    putKeys: [],
    async get(key, opts) {
      const entry = store.get(key);
      if (!entry) return null;
      const type = typeof opts === 'string' ? opts : opts?.type;
      if (type === 'json') {
        return typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value;
      }
      if (type === 'arrayBuffer') {
        if (entry.value instanceof ArrayBuffer) return entry.value;
        if (ArrayBuffer.isView(entry.value)) {
          return entry.value.buffer.slice(entry.value.byteOffset, entry.value.byteOffset + entry.value.byteLength);
        }
        return new TextEncoder().encode(String(entry.value)).buffer;
      }
      return entry.value;
    },
    async getWithMetadata(key) {
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null };
      return { value: entry.value, metadata: entry.metadata || null };
    },
    async put(key, value, opts = {}) {
      if (opts?.metadata !== undefined) {
        const metaBytes = new TextEncoder().encode(JSON.stringify(opts.metadata)).byteLength;
        if (metaBytes > 1024) {
          throw new Error(`KV metadata exceeded 1024 bytes (${metaBytes} bytes) for key ${key}`);
        }
      }
      kv.putKeys.push(key);
      store.set(key, { value, metadata: opts?.metadata ?? null });
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [];
      for (const [name, entry] of store.entries()) {
        if (!prefix || name.startsWith(prefix)) {
          keys.push({ name, metadata: entry.metadata || undefined });
        }
      }
      return { keys, list_complete: true };
    },
  };
  return kv;
}

function createMockD1(sqlite = new DatabaseSync(':memory:')) {
  return {
    sqlite,
    prepare(sql) {
      const prepare = () => sqlite.prepare(sql);
      let bound = [];
      const runner = {
        sql,
        bind(...args) {
          bound = args;
          return runner;
        },
        execute() {
          const stmt = prepare();
          if (/^\s*SELECT\b/i.test(sql)) return { success: true, results: stmt.all(...bound) };
          if (/\bRETURNING\b/i.test(sql)) {
            const results = stmt.all(...bound);
            return { success: true, results, meta: sqlite.prepare('SELECT changes() AS changes').get() };
          }
          const info = stmt.run(...bound);
          return { success: true, meta: { changes: info.changes } };
        },
        async run() { return this.execute(); },
        async first(col) {
          const row = prepare().get(...bound);
          if (!row) return null;
          return col ? row[col] : row;
        },
        async all() {
          const results = prepare().all(...bound);
          return { success: true, results };
        },
      };
      return runner;
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 1 };
    },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = stmts.map(stmt => stmt.execute());
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function createMockTelegramServer() {
  let nextMsgId = 1000;
  const files = new Map(); // fileId -> { bytes: Uint8Array, msgId, pathVersion }
  const deletedMsgIds = [];
  const stats = {
    sendDocumentCalls: 0,
    getFileCalls: 0,
    fileDownloadCalls: 0,
    downloadedFileIds: [],
    requestedRanges: [],
    deleteMessageCalls: 0,
    deleteMessagesCalls: 0,
  };
  let inject429Once = null; // { retryAfter: number }
  let injectSendTimeoutOnce = false;
  let injectGetFile502Once = false;
  let injectGetFile429Once = null; // { retryAfter: number }
  let injectFileDownload503Once = false;
  let ignoreRangeHeader = false;
  let rejectUpstreamRange = false;
  let wrongContentRange = false;
  let disableBatchDelete = false;
  const stalePaths = new Set();

  const mockFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;

    // 1. sendDocument
    if (url.includes('/sendDocument')) {
      stats.sendDocumentCalls += 1;
      if (injectSendTimeoutOnce) {
        injectSendTimeoutOnce = false;
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (inject429Once) {
        const ra = inject429Once.retryAfter;
        inject429Once = null;
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: `Too Many Requests: retry after ${ra}`,
            parameters: { retry_after: ra },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // 新版上传用原始 multipart 流（FixedLengthStream），不再构造 FormData。
      const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
      const body = init.body;
      let bytes;
      if (body && typeof body.get === 'function') {
        bytes = new Uint8Array(await body.get('document').arrayBuffer());
      } else {
        const raw = new Uint8Array(await new Response(body).arrayBuffer());
        const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(headers.get('Content-Type') || '');
        const boundary = boundaryMatch ? String(boundaryMatch[1] || boundaryMatch[2]).trim() : '';
        if (boundary) {
          const latin = Buffer.from(raw).toString('latin1');
          const markerAt = latin.indexOf('name="document"');
          const headerEnd = markerAt >= 0 ? latin.indexOf('\r\n\r\n', markerAt) : -1;
          const start = headerEnd >= 0 ? headerEnd + 4 : 0;
          const tail = `\r\n--${boundary}`;
          const tailAt = latin.indexOf(tail, start);
          bytes = raw.subarray(start, tailAt >= 0 ? tailAt : raw.byteLength);
        } else {
          bytes = raw;
        }
      }
      const msgId = ++nextMsgId;
      const fileId = `BQAC_MOCK_${msgId}`;
      files.set(fileId, { bytes, msgId, pathVersion: 1 });

      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            message_id: msgId,
            document: {
              file_id: fileId,
              file_size: bytes.byteLength,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 2. getFile
    if (url.includes('/getFile')) {
      stats.getFileCalls += 1;
      if (injectGetFile429Once) {
        const ra = injectGetFile429Once.retryAfter;
        injectGetFile429Once = null;
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: `Too Many Requests: retry after ${ra}`,
            parameters: { retry_after: ra },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (injectGetFile502Once) {
        injectGetFile502Once = false;
        return new Response(JSON.stringify({ ok: false, description: 'Bad Gateway' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const parsed = new URL(url);
      const fileId = parsed.searchParams.get('file_id');
      const entry = files.get(fileId);
      if (!entry) {
        return new Response(JSON.stringify({ ok: false, description: 'file not found' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const filePath = `documents/${fileId}_v${entry.pathVersion}.bin`;
      return new Response(
        JSON.stringify({
          ok: true,
          result: { file_id: fileId, file_path: filePath },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 3. file download: /file/bot<token>/<filePath>
    const fileMatch = url.match(/\/file\/bot[^/]+\/(.+)$/);
    if (fileMatch) {
      const reqPath = fileMatch[1];
      if (stalePaths.has(reqPath)) {
        stalePaths.delete(reqPath);
        return new Response('File path expired', { status: 404 });
      }
      if (injectFileDownload503Once) {
        injectFileDownload503Once = false;
        return new Response('Telegram CDN temporary 503', { status: 503 });
      }

      const idMatch = reqPath.match(/documents\/([^/]+)_v(\d+)\.bin$/);
      if (!idMatch) return new Response('Not found', { status: 404 });
      const fileId = idMatch[1];
      const entry = files.get(fileId);
      if (!entry) return new Response('Not found', { status: 404 });

      stats.fileDownloadCalls += 1;
      stats.downloadedFileIds.push(fileId);

      const headersObj = new Headers(init.headers || {});
      const rangeHeader = headersObj.get('Range');
      stats.requestedRanges.push(rangeHeader);
      const data = entry.bytes;

      if (rangeHeader && rejectUpstreamRange) {
        return new Response('Upstream rejected Range header', { status: 502 });
      }

      if (rangeHeader && !ignoreRangeHeader) {
        const m = rangeHeader.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = Math.min(parseInt(m[2], 10), data.byteLength - 1);
          const slice = data.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice.byteLength),
              'Content-Range': wrongContentRange ? 'bytes 0-0/1' : `bytes ${start}-${end}/${data.byteLength}`,
              'Accept-Ranges': 'bytes',
            },
          });
        }
      }

      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.byteLength),
        },
      });
    }

    // 4a. deleteMessages (Bot API 7.0 batch delete up to 100 IDs)
    if (url.includes('/deleteMessages')) {
      stats.deleteMessagesCalls += 1;
      if (disableBatchDelete) {
        return new Response(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const payload = JSON.parse(String(init.body || '{}'));
      const ids = Array.isArray(payload.message_ids) ? payload.message_ids : [];
      for (const id of ids) deletedMsgIds.push(id);
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 4b. deleteMessage
    if (url.includes('/deleteMessage')) {
      stats.deleteMessageCalls += 1;
      const payload = JSON.parse(String(init.body || '{}'));
      deletedMsgIds.push(payload.message_id);
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected fetch URL in mock Telegram server: ${url}`);
  };

  return {
    files,
    deletedMsgIds,
    stats,
    mockFetch,
    setInject429Once(retryAfter) {
      inject429Once = { retryAfter };
    },
    setInjectSendTimeoutOnce() {
      injectSendTimeoutOnce = true;
    },
    setInjectGetFile502Once() {
      injectGetFile502Once = true;
    },
    setInjectGetFile429Once(retryAfter) {
      injectGetFile429Once = { retryAfter };
    },
    setInjectFileDownload503Once() {
      injectFileDownload503Once = true;
    },
    setWrongContentRange(flag) { wrongContentRange = flag; },
    setIgnoreRangeHeader(flag) {
      ignoreRangeHeader = Boolean(flag);
    },
    setRejectUpstreamRange(flag) {
      rejectUpstreamRange = Boolean(flag);
    },
    setDisableBatchDelete(flag) {
      disableBatchDelete = Boolean(flag);
    },
    expireCurrentPath(fileId) {
      const entry = files.get(fileId);
      if (!entry) return;
      stalePaths.add(`documents/${fileId}_v${entry.pathVersion}.bin`);
      entry.pathVersion += 1;
    },
    resetDownloadStats() {
      stats.getFileCalls = 0;
      stats.fileDownloadCalls = 0;
      stats.downloadedFileIds = [];
      stats.requestedRanges = [];
    },
  };
}

// 上传链路依赖 workerd 的 FixedLengthStream；Node 里用等价垫片补上。
installFixedLengthStream();

const AUTH_HEADER = `Basic ${Buffer.from('admin:pass123').toString('base64')}`;

function makeEnv({ d1 = true, writeTgMeta = true } = {}) {
  const kv = createMockKV();
  const db = d1 ? createMockD1() : null;
  if (db) resetSchemaCache();
  const env = {
    img_url: kv,
    ...(db ? { DB: db } : {}),
    BASIC_USER: 'admin',
    BASIC_PASS: 'pass123',
    CUSTOM_BOT_API_URL: 'https://telegram-fixture.invalid',
    TG_BOT_TOKEN: '123456:MOCK_BOT_TOKEN',
    TG_CHAT_ID: '-100999888777',
    TELEGRAM_METADATA_MODE: writeTgMeta ? 'on' : 'off',
    KV_LEGACY_WRITE: 'true',
  };
  return { env, kv, db };
}

function clearCooldown(env) {
  return env.DB.prepare('DELETE FROM telegram_upload_cooldowns').run();
}

function makeContext(request, env, params = {}) {
  const pendingWaitUntil = [];
  return {
    request,
    env,
    params,
    waitUntil(p) {
      pendingWaitUntil.push(Promise.resolve(p).catch(() => {}));
    },
    async flush() {
      await Promise.all(pendingWaitUntil.splice(0));
    },
  };
}

// 采样校验任务在 complete 时必须回传完整的分片 SHA-256 清单。
async function completePost(context) {
  const { request } = context;
  if (request.method === 'POST' && request.url.includes('/chunked-upload/complete') && context.env?.DB?.prepare) {
    const body = await request.clone().json().catch(() => null);
    if (body?.uploadId && !Array.isArray(body.partChecksums)) {
      const rows = await context.env.DB.prepare(
        'SELECT sha256 FROM upload_parts WHERE upload_id=? ORDER BY chunk_index'
      ).bind(body.uploadId).all();
      const partChecksums = (rows.results || []).map((row) => row.sha256);
      if (partChecksums.length && partChecksums.every(Boolean)) {
        context = {
          ...context,
          request: new Request(request, { body: JSON.stringify({ ...body, partChecksums }) }),
        };
      }
    }
  }
  return completePostRaw(context);
}

// Telegram 分片采用「发送许可证」协议：每个分片必须先拿到 chat 级 permit。
// 测试直接落库一张有效票，省去逐片 3.2s 的串行等待。
async function chunkPost(context) {
  const { request } = context;
  const url = new URL(request.url);
  const uploadId = url.searchParams.get('uploadId');
  const chunkIndex = Number(url.searchParams.get('chunkIndex'));
  if (uploadId && Number.isInteger(chunkIndex) && request.method === 'POST' && context.env?.DB?.prepare) {
    let session = null;
    try {
      session = await context.env.DB.prepare(
        'SELECT chat_id,next_index FROM telegram_upload_sessions WHERE upload_id=?'
      ).bind(uploadId).first();
    } catch { session = null; }
    if (session && Number(session.next_index) === chunkIndex) {
      const bytes = new Uint8Array(await request.clone().arrayBuffer());
      const sha = crypto.createHash('sha256').update(bytes).digest('hex');
      const ticket = crypto.randomUUID();
      await context.env.DB.prepare(`INSERT OR REPLACE INTO telegram_channel_permits
        (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
        VALUES (?,?,?,?,?,?,0,?,0)`).bind(
        session.chat_id, uploadId, chunkIndex, crypto.randomUUID(), ticket, sha, Date.now() + 15000
      ).run();
      const headers = new Headers(request.headers);
      headers.set('X-Upload-Permit', ticket);
      if (!headers.has('X-Chunk-SHA256')) headers.set('X-Chunk-SHA256', sha);
      context = { ...context, request: new Request(request, { headers }) };
    }
  }
  return chunkPostRaw(context);
}

const SAMPLE_FILE_ID = /^sha256-sample-v1-[a-f0-9]{64}$/;
function sampledFileId(seed) {
  const value = String(seed || '');
  if (SAMPLE_FILE_ID.test(value)) return value;
  return 'sha256-sample-v1-' + crypto.createHash('sha256').update(value).digest('hex');
}

function authedRequest(url, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', AUTH_HEADER);
  // 分片上传协议 v2：init 必须声明 uploadProtocol，Telegram 分片还要求
  // 逐片校验客户端的 sampled fileId。
  let body = init.body;
  if (typeof url === 'string' && url.includes('/chunked-upload/init') && typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object') {
        if (parsed.uploadProtocol === undefined) parsed.uploadProtocol = 2;
        if (parsed.storageMode === 'telegram') {
          parsed.fileId = sampledFileId(parsed.fileId || `${parsed.fileName}:${parsed.fileSize}`);
        }
        body = JSON.stringify(parsed);
      }
    } catch { /* 非 JSON 请求体保持原样 */ }
  }
  // sampled 任务逐片校验 SHA-256
  if (typeof url === 'string' && url.includes('/chunked-upload/chunk') &&
      body && (body instanceof Uint8Array || Buffer.isBuffer(body)) && !headers.has('X-Chunk-SHA256')) {
    headers.set('X-Chunk-SHA256', crypto.createHash('sha256').update(body).digest('hex'));
  }
  return new Request(url, { ...init, headers, ...(body !== init.body ? { body } : {}) });
}

test('status.js exposes 2GB Telegram virtual chunked limits', async () => {
  const { env } = makeEnv();
  const ctx = makeContext(authedRequest('https://vault.test/api/status'), env);
  const res = await statusGet(ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.uploadLimits.telegram.maxBytes, TELEGRAM_CHUNKED_MAX_FILE_SIZE);
  assert.equal(body.uploadLimits.telegram.directThreshold, TELEGRAM_WEB_UPLOAD_LIMIT);
  assert.equal(body.uploadLimits.telegram.supportsChunkUpload, true);
});

test('init.js validates Telegram chunked limits and metadata requirement', async () => {
  // 1. >2GB rejected with 413
  {
    const { env } = makeEnv();
    const res = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'huge.mkv',
            fileSize: TELEGRAM_CHUNKED_MAX_FILE_SIZE + 1,
            totalChunks: Math.ceil((TELEGRAM_CHUNKED_MAX_FILE_SIZE + 1) / CHUNK_SIZE_TELEGRAM),
            storageMode: 'telegram',
            chunkSize: CHUNK_SIZE_TELEGRAM,
          }),
        }),
        env
      )
    );
    assert.equal(res.status, 413);
    const data = await res.json();
    assert.equal(data.code, 'TELEGRAM_FILE_TOO_LARGE');
  }

  // 2. >20MB with TELEGRAM_METADATA_MODE=off rejected with 409
  {
    const { env } = makeEnv({ writeTgMeta: false });
    const res = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'movie.mp4',
            fileSize: 40 * MB,
            totalChunks: 3,
            storageMode: 'telegram',
            chunkSize: CHUNK_SIZE_TELEGRAM,
          }),
        }),
        env
      )
    );
    assert.equal(res.status, 409);
    const data = await res.json();
    assert.equal(data.code, 'TELEGRAM_METADATA_REQUIRED');
  }

  // 3. 40MB accepted with chunkBackend='telegram', chunkSize=18MB, totalChunks=3
  {
    const { env } = makeEnv();
    await ensureSchema(env);
    const res = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'movie.mp4',
            fileSize: 40 * MB,
            totalChunks: 3,
            storageMode: 'telegram',
            chunkSize: CHUNK_SIZE_TELEGRAM,
          }),
        }),
        env
      )
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.chunkBackend, 'telegram');
    assert.equal(data.telegramChunked, true);
    assert.equal(data.chunkSize, CHUNK_SIZE_TELEGRAM);
    assert.equal(data.totalChunks, 3);
  }
});

test('Telegram virtual chunked E2E: upload, 429 FloodWait, resume, zero-copy complete, streaming + cross-chunk Range + self-healing + cascade delete', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env, kv } = makeEnv({ d1: true });
    await ensureSchema(env);

    // 3 chunks: 1MB + 1MB + 512KB = 2,621,440 bytes
    const chunkSize = 1 * MB;
    const totalSize = 2 * MB + 512 * 1024;
    const payload = makeDeterministicBuffer(totalSize);
    const expectedHash = sha256(payload);
    const clientFileId = 'fp-tg-chunked-e2e-001';

    // ---- Step 1: init ----
    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'archive.bin',
            fileSize: totalSize,
            totalChunks: 3,
            fileType: 'application/octet-stream',
            storageMode: 'telegram',
            chunkSize,
            fileId: clientFileId,
          }),
        }),
        env
      )
    );
    assert.equal(initRes.status, 200);
    const initData = await initRes.json();
    assert.equal(initData.chunkBackend, 'telegram');
    assert.equal(initData.totalChunks, 3);
    const uploadId = initData.uploadId;

    // ---- Step 2: upload chunks 0 & 1 directly to Telegram ----
    for (let i = 0; i < 2; i += 1) {
      const slice = payload.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, totalSize));
      const cRes = await chunkPost(
        makeContext(
          authedRequest(
            `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${i}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(slice.byteLength),
              },
              body: slice,
            }
          ),
          env
        )
      );
      assert.equal(cRes.status, 200);
      const cData = await cRes.json();
      assert.equal(cData.success, true);
      assert.equal(cData.partNumber, i + 1);
      assert.equal(cData.size, slice.byteLength);
      assert.ok(cData.etag.startsWith('tg:'));
    }

    // Verify ZERO KV staging chunks written
    assert.equal(
      kv.putKeys.some((k) => k.startsWith('chunk:')),
      false,
      'Telegram virtual chunks must never stage bytes into KV'
    );

    // ---- Step 3: simulate Telegram 429 FloodWait on chunk 2 ----
    tg.setInject429Once(7);
    const slice2 = payload.subarray(2 * chunkSize, totalSize);
    const rateRes = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=2`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice2.byteLength),
            },
            body: slice2,
          }
        ),
        env
      )
    );
    assert.equal(rateRes.status, 429);
    assert.equal(rateRes.headers.get('Retry-After'), '7');
    const rateBody = await rateRes.json();
    assert.equal(rateBody.code, 'TG_RATE_LIMITED');
    assert.equal(rateBody.retryable, true);

    // 清掉频道级冷却，模拟客户端按 Retry-After 等待结束
    await clearCooldown(env);

    // ---- Step 4: server-side resume via init.js skips chunks 0 & 1 ----
    const resumeRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'archive.bin',
            fileSize: totalSize,
            totalChunks: 3,
            fileType: 'application/octet-stream',
            storageMode: 'telegram',
            chunkSize,
            fileId: clientFileId,
          }),
        }),
        env
      )
    );
    assert.equal(resumeRes.status, 200);
    const resumeData = await resumeRes.json();
    assert.equal(resumeData.resumed, true);
    assert.equal(resumeData.uploadId, uploadId);
    assert.deepEqual(resumeData.uploadedChunks, [0, 1]);
    assert.equal(resumeData.uploadedParts.length, 2);

    // ---- Step 5: upload chunk 2 after cooldown elapses & complete (zero-copy manifest) ----
    const c2Res = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=2`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice2.byteLength),
            },
            body: slice2,
          }
        ),
        env
      )
    );
    assert.equal(c2Res.status, 200);

    const completeCtx = makeContext(
      authedRequest('https://vault.test/api/chunked-upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId }),
      }),
      env
    );
    const completeRes = await completePost(completeCtx);
    await completeCtx.flush();
    assert.equal(completeRes.status, 200);
    const completeData = await completeRes.json();
    assert.equal(completeData.success, true);
    assert.ok(completeData.src.startsWith('/file/telegram:tg_'));
    assert.equal(tg.stats.getFileCalls, 0, 'complete.js must not download any bytes from Telegram');
    assert.equal(tg.stats.fileDownloadCalls, 0);

    const fileKey = completeData.src.replace(/^\/file\//, '');

    // Verify D1 record AND pure-KV hydration both return full telegramChunks
    const d1Lookup = await getRecordWithKey(env, fileKey, { forceAll: true });
    assert.equal(d1Lookup.record?.metadata?.telegramChunked, true);
    assert.equal(d1Lookup.record?.metadata?.telegramChunks?.length, 3);
    const chunkFileIds = d1Lookup.record.metadata.telegramChunks.map((c) => c.fileId);

    const kvOnlyEnv = { ...env };
    delete kvOnlyEnv.DB;
    const kvLookup = await getRecordWithKey(kvOnlyEnv, fileKey, { forceAll: true });
    assert.equal(kvLookup.record?.metadata?.telegramChunked, true);
    assert.equal(kvLookup.record?.metadata?.telegramChunks?.length, 3);

    // ---- Step 6: HEAD request makes ZERO Telegram API calls ----
    tg.resetDownloadStats();
    const headCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, { method: 'HEAD' }),
      env,
      { path: [fileKey] }
    );
    const headRes = await fileRequest(headCtx);
    await headCtx.flush();
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Length'), String(totalSize));
    assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
    const etag = headRes.headers.get('ETag');
    assert.ok(etag);
    assert.equal(tg.stats.getFileCalls, 0);
    assert.equal(tg.stats.fileDownloadCalls, 0);

    // ---- Step 7: 完整 GET（非浏览器导航）要求分段 Range，且不触发任何上游请求 ----
    tg.resetDownloadStats();
    const fullCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`),
      env,
      { path: [fileKey] }
    );
    const fullRes = await fileRequest(fullCtx);
    assert.equal(fullRes.status, 422);
    assert.equal(fullRes.headers.get('X-KVault-Download-Error'), 'range-required');
    assert.equal(fullRes.headers.get('X-KVault-Max-Range-End'), String(chunkSize - 1));
    await fullRes.text();
    await fullCtx.flush();
    assert.equal(tg.stats.fileDownloadCalls, 0, 'bounded-range rejection must not touch Telegram');

    // ---- Step 8: 跨片 Range 在首片末尾截断，客户端按 Content-Range 续传 ----
    const rStart = chunkSize - 500;
    const rEnd = chunkSize + 700;
    const cross1Ctx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${rStart}-${rEnd}`, 'If-Range': etag },
      }),
      env,
      { path: [fileKey] }
    );
    const cross1Res = await fileRequest(cross1Ctx);
    assert.equal(cross1Res.status, 206);
    assert.equal(cross1Res.headers.get('Content-Range'), `bytes ${rStart}-${chunkSize - 1}/${totalSize}`);
    assert.equal(cross1Res.headers.get('Content-Length'), String(chunkSize - rStart));
    const cross1Bytes = new Uint8Array(await cross1Res.arrayBuffer());
    await cross1Ctx.flush();
    assert.deepEqual(cross1Bytes, payload.subarray(rStart, chunkSize));
    assert.deepEqual(tg.stats.downloadedFileIds, [chunkFileIds[0]]);

    // 单片范围：整片请求走透传，部分切片按字节精确裁切。
    const checkSlice = async (start, end) => {
      const ctx = makeContext(new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${start}-${end}` },
      }), env, { path: [fileKey] });
      const response = await fileRequest(ctx);
      assert.equal(response.status, 206);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), payload.subarray(start, end + 1));
      await ctx.flush();
    };
    await checkSlice(0, chunkSize - 1);
    tg.resetDownloadStats();
    await checkSlice(chunkSize - 81, chunkSize - 1);
    assert.equal(tg.stats.fileDownloadCalls, 1, 'every request reads its own chunk from the origin');
    tg.resetDownloadStats();
    env.TG_FILE_RANGE = '1';
    tg.setRejectUpstreamRange(true);
    await checkSlice(chunkSize - 81, chunkSize - 1);
    assert.deepEqual(tg.stats.requestedRanges, [`bytes=${chunkSize - 81}-${chunkSize - 1}`, null]);
    tg.setRejectUpstreamRange(false);
    tg.resetDownloadStats();
    tg.setWrongContentRange(true);
    await checkSlice(chunkSize - 81, chunkSize - 1);
    assert.deepEqual(tg.stats.requestedRanges, [`bytes=${chunkSize - 81}-${chunkSize - 1}`, null]);
    tg.setWrongContentRange(false);
    delete env.TG_FILE_RANGE;

    // ---- Step 9: 跨 3 片的 Range 同样只返回首片剩余区间 ----
    const r3Start = chunkSize - 123;
    const r3End = 2 * chunkSize + 456;
    const cross3Ctx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${r3Start}-${r3End}` },
      }),
      env,
      { path: [fileKey] }
    );
    const cross3Res = await fileRequest(cross3Ctx);
    assert.equal(cross3Res.status, 206);
    assert.equal(cross3Res.headers.get('Content-Range'), `bytes ${r3Start}-${chunkSize - 1}/${totalSize}`);
    const cross3Bytes = new Uint8Array(await cross3Res.arrayBuffer());
    await cross3Ctx.flush();
    assert.deepEqual(cross3Bytes, payload.subarray(r3Start, chunkSize));

    // ---- Step 10: 后缀 Range 与开放式 Range（均落在单片内） ----
    const suffixCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: 'bytes=-1000' },
      }),
      env,
      { path: [fileKey] }
    );
    const suffixRes = await fileRequest(suffixCtx);
    assert.equal(suffixRes.status, 206);
    assert.equal(
      suffixRes.headers.get('Content-Range'),
      `bytes ${totalSize - 1000}-${totalSize - 1}/${totalSize}`
    );
    assert.deepEqual(
      new Uint8Array(await suffixRes.arrayBuffer()),
      payload.subarray(totalSize - 1000)
    );
    await suffixCtx.flush();

    const openStart = 2 * chunkSize + 100;
    const openCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${openStart}-` },
      }),
      env,
      { path: [fileKey] }
    );
    const openRes = await fileRequest(openCtx);
    assert.equal(openRes.status, 206);
    assert.equal(openRes.headers.get('Content-Range'), `bytes ${openStart}-${totalSize - 1}/${totalSize}`);
    assert.deepEqual(
      new Uint8Array(await openRes.arrayBuffer()),
      payload.subarray(openStart)
    );
    await openCtx.flush();

    // ---- Step 11: If-Range 失效返回 412；越界 Range 返回 416 ----
    const mismatchCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: 'bytes=0-99', 'If-Range': '"stale-etag"' },
      }),
      env,
      { path: [fileKey] }
    );
    const mismatchRes = await fileRequest(mismatchCtx);
    assert.equal(mismatchRes.status, 412);
    assert.equal(mismatchRes.headers.get('X-KVault-Download-Error'), 'version-changed');
    await mismatchRes.text();
    await mismatchCtx.flush();

    const oobCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${totalSize + 10}-` },
      }),
      env,
      { path: [fileKey] }
    );
    const oobRes = await fileRequest(oobCtx);
    assert.equal(oobRes.status, 416);
    assert.equal(oobRes.headers.get('Content-Range'), `bytes */${totalSize}`);

    // ---- Step 12: 上游忽略 Range 返回 200 时本地裁切（单片内） ----
    tg.setIgnoreRangeHeader(true);
    const defStart = chunkSize - 1000;
    const defEnd = chunkSize - 1;
    const defCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${defStart}-${defEnd}` },
      }),
      env,
      { path: [fileKey] }
    );
    const defRes = await fileRequest(defCtx);
    assert.equal(defRes.status, 206);
    const defBytes = new Uint8Array(await defRes.arrayBuffer());
    await defCtx.flush();
    assert.deepEqual(defBytes, payload.subarray(defStart, defEnd + 1));
    tg.setIgnoreRangeHeader(false);

    // ---- Step 13: 单片 file_path 过期后的自愈（定位到第 2 片内） ----
    tg.expireCurrentPath(chunkFileIds[1]);
    const healCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${chunkSize + 10}-${chunkSize + 20}` },
      }),
      env,
      { path: [fileKey] }
    );
    const healRes = await fileRequest(healCtx);
    assert.equal(healRes.status, 206);
    const healBytes = new Uint8Array(await healRes.arrayBuffer());
    await healCtx.flush();
    assert.deepEqual(healBytes, payload.subarray(chunkSize + 10, chunkSize + 21));

    // ---- Step 14: applyShareOptions works even with a 114-chunk (2GB) manifest (>1KB) ----
    const bigManifestMeta = {
      ...d1Lookup.record.metadata,
      telegramChunks: Array.from({ length: 114 }, (_, idx) => ({
        i: idx,
        fileId: `BQAC_BIG_${idx}_${'x'.repeat(30)}`,
        msgId: 5000 + idx,
        size: CHUNK_SIZE_TELEGRAM,
      })),
    };
    const sharedMeta = await applyShareOptions(env, fileKey, bigManifestMeta, {
      slug: 'tg-big-share',
      expiresIn: 3600,
      password: 'secret',
    });
    assert.equal(sharedMeta.shareSlug, 'tg-big-share');
    assert.equal(sharedMeta.telegramChunks.length, 114);
    // Restore 3-chunk metadata before cascade delete test
    await env.img_url.put(fileKey, JSON.stringify(d1Lookup.record.metadata), {
      metadata: {
        TimeStamp: Date.now(),
        fileName: 'archive.bin',
        fileSize: totalSize,
        storageType: 'telegram',
        chunked: true,
      },
    });
    // Also update D1 back to 3 chunks so delete/[id].js sees exact 3 msgIds
    const { registerFileRecord } = await import('../functions/utils/file-record.js');
    await registerFileRecord(env, fileKey, d1Lookup.record.metadata);

    // ---- Step 15: Cascade delete deletes all 3 Telegram messages ----
    const expectedMsgIds = d1Lookup.record.metadata.telegramChunks.map((c) => c.msgId);
    const delCtx = makeContext(
      authedRequest(`https://vault.test/api/manage/delete/${encodeURIComponent(fileKey)}`, {
        method: 'DELETE',
      }),
      env,
      { id: fileKey }
    );
    const delRes = await deleteRequest(delCtx);
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.success, true);
    assert.equal(delData.telegramDeleted, true);
    assert.equal(delData.telegramDeletedChunks, 3);
    assert.equal(delData.telegramTotalChunks, 3);
    assert.deepEqual([...tg.deletedMsgIds].sort((a, b) => a - b), [...expectedMsgIds].sort((a, b) => a - b));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('abort.js cleans up uploaded Telegram chunk messages and part states', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env } = makeEnv({ d1: true });
    await ensureSchema(env);

    const chunkSize = 1 * MB;
    const totalSize = 3 * MB;
    const payload = makeDeterministicBuffer(totalSize);

    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'cancel-me.bin',
            fileSize: totalSize,
            totalChunks: 3,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-cancel-001',
          }),
        }),
        env
      )
    );
    assert.equal(initRes.status, 200);
    const { uploadId } = await initRes.json();

    // Upload 2 of 3 chunks
    for (let i = 0; i < 2; i += 1) {
      const slice = payload.subarray(i * chunkSize, (i + 1) * chunkSize);
      const res = await chunkPost(
        makeContext(
          authedRequest(
            `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${i}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(slice.byteLength),
              },
              body: slice,
            }
          ),
          env
        )
      );
      assert.equal(res.status, 200);
    }

    assert.equal(tg.files.size, 2);

    // Abort upload
    const abortRes = await abortPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/abort', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId }),
        }),
        env
      )
    );
    assert.equal(abortRes.status, 200);
    const abortData = await abortRes.json();
    assert.equal(abortData.ok, true);
    assert.equal(abortData.deletedTelegramChunks, 2);
    assert.equal(tg.deletedMsgIds.length, 2);

    // Task & upload_parts cleaned
    const remainingTask = await env.img_url.get(`upload:${uploadId}`);
    assert.equal(remainingTask, null);
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM upload_parts WHERE upload_id = ?')
      .bind(uploadId)
      .first();
    assert.equal(Number(row.c), 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('chunk.js passes through real Telegram 429 retry_after up to 3600s without premature truncation', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env } = makeEnv({ d1: true });
    await ensureSchema(env);
    const chunkSize = 1 * MB;
    const totalSize = 2 * MB;
    const payload = makeDeterministicBuffer(totalSize);

    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'long-floodwait.bin',
            fileSize: totalSize,
            totalChunks: 2,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-floodwait-001',
          }),
        }),
        env
      )
    );
    assert.equal(initRes.status, 200);
    const { uploadId } = await initRes.json();

    const slice0 = payload.subarray(0, chunkSize);

    // 95s FloodWait passes through intact
    tg.setInject429Once(95);
    const res95 = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice0.byteLength),
            },
            body: slice0,
          }
        ),
        env
      )
    );
    assert.equal(res95.status, 429);
    assert.equal(res95.headers.get('Retry-After'), '95');
    const body95 = await res95.json();
    assert.equal(body95.code, 'TG_RATE_LIMITED');
    assert.equal(body95.retryAfter, 95);

    // 260s FloodWait passes through intact (not truncated to 180s)
    await clearCooldown(env);
    tg.setInject429Once(260);
    const res260 = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice0.byteLength),
            },
            body: slice0,
          }
        ),
        env
      )
    );
    assert.equal(res260.status, 429);
    assert.equal(res260.headers.get('Retry-After'), '260');
    const body260 = await res260.json();
    assert.equal(body260.retryAfter, 260);

    // >3600s FloodWait is bounded at 3600s
    await clearCooldown(env);
    tg.setInject429Once(4000);
    const resCap = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice0.byteLength),
            },
            body: slice0,
          }
        ),
        env
      )
    );
    assert.equal(resCap.status, 429);
    assert.equal(resCap.headers.get('Retry-After'), '3600');
    const bodyCap = await resCap.json();
    assert.equal(bodyCap.retryAfter, 3600);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('chunk.js idempotently reuses already-persisted Telegram chunks without duplicate sendDocument', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env } = makeEnv({ d1: true });
    await ensureSchema(env);
    const chunkSize = 1 * MB;
    const totalSize = 2 * MB;
    const payload = makeDeterministicBuffer(totalSize);

    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'idempotent.bin',
            fileSize: totalSize,
            totalChunks: 2,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-idem-001',
          }),
        }),
        env
      )
    );
    assert.equal(initRes.status, 200);
    const { uploadId } = await initRes.json();

    const slice0 = payload.subarray(0, chunkSize);
    const first = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(slice0.byteLength),
            },
            body: slice0,
          }
        ),
        env
      )
    );
    assert.equal(first.status, 200);
    const firstData = await first.json();
    assert.equal(tg.stats.sendDocumentCalls, 1);

    // 重发同一分片（模拟 200 响应丢失）：prepare 直接返回已落库回执，不再发 sendDocument
    const dup = await preparePost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/prepare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId,
            chunkIndex: 0,
            attemptId: crypto.randomUUID(),
            size: slice0.byteLength,
            sha256: crypto.createHash('sha256').update(slice0).digest('hex'),
          }),
        }),
        env
      )
    );
    assert.equal(dup.status, 200);
    const dupData = await dup.json();
    assert.equal(dupData.state, 'confirmed');
    assert.equal(dupData.reused, true);
    assert.equal(dupData.etag, firstData.etag);
    assert.equal(tg.stats.sendDocumentCalls, 1, 'Duplicate chunk upload must NOT call sendDocument a second time');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('file/[[path]].js exposes chunk-alignment headers and recovers from same-path 503 + getFile 502', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env } = makeEnv({ d1: true });
    await ensureSchema(env);
    const chunkSize = 1 * MB;
    const totalSize = 3 * MB;
    const payload = makeDeterministicBuffer(totalSize);
    const expectedHash = sha256(payload);

    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'stream-resilient.bin',
            fileSize: totalSize,
            totalChunks: 3,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-dl-resilient-001',
          }),
        }),
        env
      )
    );
    assert.equal(initRes.status, 200);
    const { uploadId } = await initRes.json();

    const parts = [];
    for (let i = 0; i < 3; i += 1) {
      const slice = payload.subarray(i * chunkSize, (i + 1) * chunkSize);
      const res = await chunkPost(
        makeContext(
          authedRequest(
            `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${i}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(slice.byteLength),
              },
              body: slice,
            }
          ),
          env
        )
      );
      assert.equal(res.status, 200);
      const d = await res.json();
      parts.push({ partNumber: d.partNumber, etag: d.etag });
    }

    const compRes = await completePost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId, parts }),
        }),
        env
      )
    );
    assert.equal(compRes.status, 200);
    const compData = await compRes.json();
    const fileKey = compData.src.replace(/^\/file\//, '');

    // 1) HEAD exposes chunk alignment headers with zero Telegram calls
    tg.resetDownloadStats();
    const headRes = await fileRequest(
      makeContext(new Request(`https://vault.test/file/${encodeURIComponent(fileKey)}`, { method: 'HEAD' }), env, { path: fileKey })
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('X-KVault-Storage'), 'telegram-chunked');
    assert.equal(headRes.headers.get('X-KVault-Chunk-Size'), String(chunkSize));
    assert.equal(headRes.headers.get('Content-Length'), String(totalSize));
    assert.equal(tg.stats.getFileCalls, 0);

    // 2) Inject transient getFile 502 AND file download 503 on the first chunk request
    tg.setInjectGetFile502Once();
    tg.setInjectFileDownload503Once();
    const rangeHeaders = { Range: `bytes=0-${chunkSize - 1}` };
    const getRes = await fileRequest(
      makeContext(new Request(`https://vault.test/file/${encodeURIComponent(fileKey)}`, { headers: rangeHeaders }), env, { path: fileKey })
    );
    assert.equal(getRes.status, 206);
    assert.equal(getRes.headers.get('X-KVault-Storage'), 'telegram-chunked');
    assert.equal(getRes.headers.get('X-KVault-Chunk-Size'), String(chunkSize));
    assert.equal(getRes.headers.get('Content-Range'), `bytes 0-${chunkSize - 1}/${totalSize}`);
    const downloaded = new Uint8Array(await getRes.arrayBuffer());
    assert.equal(downloaded.byteLength, chunkSize);
    assert.equal(sha256(downloaded), sha256(payload.subarray(0, chunkSize)), 'Chunk bytes must match after 502+503 recovery');

    // 3) Mid-stream cancel cleans up the upstream stream cleanly without throwing
    const cancelRes = await fileRequest(
      makeContext(new Request(`https://vault.test/file/${encodeURIComponent(fileKey)}`, { headers: rangeHeaders }), env, { path: fileKey })
    );
    assert.equal(cancelRes.status, 206);
    const reader = cancelRes.body.getReader();
    const firstChunkRead = await reader.read();
    assert.equal(firstChunkRead.done, false);
    await reader.cancel();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('deleteTelegramMessagesBatch deletes 114 chunks in 2 subrequests via deleteMessages and falls back safely on 404', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env } = makeEnv({ d1: false });
    const ids114 = Array.from({ length: 114 }, (_, idx) => 8000 + idx);

    // 1) Bot API 7.0 deleteMessages: 114 IDs -> 2 subrequests (100 + 14), 0 deleteMessage calls
    const batchRes = await deleteTelegramMessagesBatch(env, ids114);
    assert.equal(batchRes.total, 114);
    assert.equal(batchRes.deleted, 114);
    assert.equal(batchRes.method, 'batch');
    assert.equal(batchRes.truncated, false);
    assert.equal(tg.stats.deleteMessagesCalls, 2, '114 messages must be deleted in exactly 2 deleteMessages subrequests');
    assert.equal(tg.stats.deleteMessageCalls, 0);
    assert.equal(tg.deletedMsgIds.length, 114);

    // 2) Fallback when deleteMessages is unsupported (404): bounded single-message calls <= 36
    tg.deletedMsgIds.length = 0;
    tg.stats.deleteMessagesCalls = 0;
    tg.stats.deleteMessageCalls = 0;
    tg.setDisableBatchDelete(true);

    const fbRes = await deleteTelegramMessagesBatch(env, ids114, { maxFallbackMessages: 36 });
    assert.equal(fbRes.total, 114);
    assert.equal(fbRes.deleted, 36);
    assert.equal(fbRes.method, 'fallback');
    assert.equal(fbRes.truncated, true);
    assert.equal(tg.stats.deleteMessagesCalls, 1, 'Should probe deleteMessages once then switch to bounded fallback');
    assert.equal(tg.stats.deleteMessageCalls, 36, 'Fallback must respect maxFallbackMessages budget');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('chunk.js enforces shared server-side 429 cooldown through D1 with no cooldown writes on normal path', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  globalThis.fetch = tg.mockFetch;

  try {
    const { env, kv } = makeEnv({ d1: true });
    await ensureSchema(env);
    const chunkSize = 1 * MB;
    const totalSize = 2 * MB;
    const payload = makeDeterministicBuffer(totalSize);
    const slice0 = payload.subarray(0, chunkSize);

    const initA = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'shared-a.bin',
            fileSize: totalSize,
            totalChunks: 2,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-shared-a',
          }),
        }),
        env
      )
    );
    const { uploadId: uploadA } = await initA.json();

    const initB = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'shared-b.bin',
            fileSize: totalSize,
            totalChunks: 2,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-shared-b',
          }),
        }),
        env
      )
    );
    const { uploadId: uploadB } = await initB.json();

    // A successful upload creates neither a D1 cooldown row nor a KV cooldown key.
    const okRes = await chunkPost(
      makeContext(
        authedRequest(`https://vault.test/api/chunked-upload/chunk?uploadId=${uploadA}&chunkIndex=0`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice0.byteLength),
          },
          body: slice0,
        }),
        env
      )
    );
    assert.equal(okRes.status, 200);
    const readCooldown = () => env.DB.prepare(
      'SELECT until_ms FROM telegram_upload_cooldowns WHERE chat_id = ?'
    ).bind(env.TG_CHAT_ID).first();
    assert.equal(await readCooldown(), null);
    assert.equal(
      kv.putKeys.some((k) => k.startsWith('tg-cooldown:')),
      false,
      'Normal successful upload must write 0 tg-cooldown KV keys'
    );

    // 2) Upload A hits 429 (15s) -> Upload B immediately short-circuits with shared 429 and 0 extra sendDocument calls
    const sendCallsBefore = tg.stats.sendDocumentCalls;
    tg.setInject429Once(15);
    const slice1 = payload.subarray(chunkSize, totalSize);
    const rA = await chunkPost(
      makeContext(
        authedRequest(`https://vault.test/api/chunked-upload/chunk?uploadId=${uploadA}&chunkIndex=1`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice1.byteLength),
          },
          body: slice1,
        }),
        env
      )
    );
    assert.equal(rA.status, 429);
    assert.equal(tg.stats.sendDocumentCalls, sendCallsBefore + 1);
    assert.ok((await readCooldown()).until_ms > Date.now());
    assert.equal(kv.putKeys.some((k) => k.startsWith('tg-cooldown:')), false);

    // 上传 B 立刻申请发送许可 → 频道级冷却生效，直接返回 wait/cooldown，零 sendDocument
    const prepB = await preparePost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/prepare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId: uploadB,
            chunkIndex: 0,
            attemptId: crypto.randomUUID(),
            size: slice0.byteLength,
            sha256: crypto.createHash('sha256').update(slice0).digest('hex'),
          }),
        }),
        env
      )
    );
    assert.equal(prepB.status, 200);
    const bodyB = await prepB.json();
    assert.equal(bodyB.state, 'wait');
    assert.equal(bodyB.reason, 'cooldown');
    assert.ok(bodyB.retryAt > Date.now());
    assert.equal(
      tg.stats.sendDocumentCalls,
      sendCallsBefore + 1,
      'Short-circuited upload B must make ZERO Telegram sendDocument calls'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('chunked Telegram download caches chunk file_path in Edge Cache (caches.default) with zero KV tgpath writes/deletes', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  globalThis.fetch = tg.mockFetch;

  // Mock Cloudflare caches.default (distinguishing __kvault-tgpath entries from full-file byte cache)
  const edgeStore = new Map();
  let tgPathEdgePuts = 0;
  let tgPathEdgeMatches = 0;
  let tgPathEdgeDeletes = 0;
  const isTgPathKey = (k) => String(k).includes('/__kvault-tgpath/');
  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const entry = edgeStore.get(key);
        if (!entry) return undefined;
        if (isTgPathKey(key)) tgPathEdgeMatches += 1;
        return entry.clone();
      },
      async put(req, resp) {
        const key = typeof req === 'string' ? req : req.url;
        if (isTgPathKey(key)) tgPathEdgePuts += 1;
        edgeStore.set(key, resp.clone());
      },
      async delete(req) {
        const key = typeof req === 'string' ? req : req.url;
        if (isTgPathKey(key)) tgPathEdgeDeletes += 1;
        return edgeStore.delete(key);
      },
    },
  };

  try {
    const { env, kv } = makeEnv({ d1: true });
    await ensureSchema(env);
    const kvDeletedKeys = [];
    const origKvDelete = kv.delete.bind(kv);
    kv.delete = async (key) => {
      kvDeletedKeys.push(key);
      return origKvDelete(key);
    };

    const chunkSize = 1 * MB;
    const totalSize = 3 * MB;
    const payload = makeDeterministicBuffer(totalSize);

    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'edge-cache-zero-kv.bin',
            fileSize: totalSize,
            totalChunks: 3,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-edge-tgpath-001',
          }),
        }),
        env
      )
    );
    const { uploadId } = await initRes.json();

    const parts = [];
    for (let i = 0; i < 3; i += 1) {
      const slice = payload.subarray(i * chunkSize, (i + 1) * chunkSize);
      const res = await chunkPost(
        makeContext(
          authedRequest(
            `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${i}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(slice.byteLength),
              },
              body: slice,
            }
          ),
          env
        )
      );
      const d = await res.json();
      parts.push({ partNumber: d.partNumber, etag: d.etag });
    }

    const compCtx = makeContext(
      authedRequest('https://vault.test/api/chunked-upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId, parts }),
      }),
      env
    );
    const compRes = await completePost(compCtx);
    await compCtx.flush();
    const { src } = await compRes.json();
    const fileKey = src.replace(/^\/file\//, '');
    const recordLookup = await getRecordWithKey(env, fileKey, { forceAll: true });
    const chunkFileIds = recordLookup.record.metadata.telegramChunks.map((c) => c.fileId);

    const fetchChunkRange = async (idx) => {
      const start = idx * chunkSize;
      const end = Math.min(totalSize - 1, start + chunkSize - 1);
      const ctx = makeContext(
        new Request(`https://vault.test/file/${fileKey}`, {
          headers: { Range: `bytes=${start}-${end}` },
        }),
        env,
        { path: [fileKey] }
      );
      const res = await fileRequest(ctx);
      assert.equal(res.status, 206);
      const bytes = new Uint8Array(await res.arrayBuffer());
      await ctx.flush();
      assert.deepEqual(bytes, payload.subarray(start, end + 1));
    };

    // Clear KV tracking before download
    kv.putKeys.length = 0;
    kvDeletedKeys.length = 0;
    clearTgFilePathMemoryCache();
    tg.resetDownloadStats();

    // 1) Cold Range download (all 3 chunks): populates Edge Cache with 3 tgpath entries, writes ZERO tgpath: keys to KV
    for (let i = 0; i < 3; i += 1) {
      await fetchChunkRange(i);
    }
    assert.equal(tg.stats.getFileCalls, 3);
    assert.equal(
      kv.putKeys.some((k) => k.startsWith('tgpath:')),
      false,
      'Cold chunked Telegram download must write ZERO tgpath: keys to KV'
    );
    assert.equal(tgPathEdgePuts, 3, `Expected 3 __kvault-tgpath edge cache puts, got ${tgPathEdgePuts}`);
    for (const fid of chunkFileIds) {
      const k = buildTgPathEdgeCacheKey(`https://vault.test/file/${fileKey}`, fid).url;
      assert.ok(edgeStore.has(k), `Edge cache should contain tgpath for ${fid}`);
      assert.equal(edgeStore.get(k).headers.get('Cache-Control'), 'public, max-age=2700');
    }

    // 2) Simulate new isolate (clear L1 memory): warm Range download hits caches.default with ZERO getFile calls & ZERO KV writes
    clearTgFilePathMemoryCache();
    kv.putKeys.length = 0;
    tg.resetDownloadStats();
    tgPathEdgeMatches = 0;

    for (let i = 0; i < 3; i += 1) {
      await fetchChunkRange(i);
    }
    assert.equal(tg.stats.getFileCalls, 0, 'Cross-isolate download must hit Edge Cache with 0 getFile calls');
    assert.equal(tgPathEdgeMatches, 3, `Expected 3 __kvault-tgpath edge cache hits, got ${tgPathEdgeMatches}`);
    assert.equal(kv.putKeys.some((k) => k.startsWith('tgpath:')), false);

    // 3) Expired path self-healing: evicts stale entry from Edge Cache with ZERO KV deletes
    clearTgFilePathMemoryCache();
    kvDeletedKeys.length = 0;
    tgPathEdgeDeletes = 0;
    tg.resetDownloadStats();
    tg.expireCurrentPath(chunkFileIds[1]);

    await fetchChunkRange(1);
    assert.equal(tg.stats.getFileCalls, 1, 'Only expired chunk 1 should call getFile once');
    assert.equal(tgPathEdgeDeletes, 1, 'Stale chunk path must be evicted from Edge Cache');
    assert.equal(
      kvDeletedKeys.some((k) => k.startsWith('tgpath:')),
      false,
      'Chunk path invalidation must issue ZERO KV deletes'
    );
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});

test('chunked Telegram download handles last-1% resume without upstream Range, propagates getFile 429, and avoids Edge Cache subrequests on multi-chunk streams', async () => {
  const tg = createMockTelegramServer();
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  globalThis.fetch = tg.mockFetch;

  let tgPathEdgeOps = 0;
  const isTgPathKey = (k) => String(k).includes('/__kvault-tgpath/');
  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        if (isTgPathKey(key)) tgPathEdgeOps += 1;
        return undefined;
      },
      async put(req) {
        const key = typeof req === 'string' ? req : req.url;
        if (isTgPathKey(key)) tgPathEdgeOps += 1;
      },
      async delete(req) {
        const key = typeof req === 'string' ? req : req.url;
        if (isTgPathKey(key)) tgPathEdgeOps += 1;
        return true;
      },
    },
  };

  try {
    const { env } = makeEnv({ d1: true });
    await ensureSchema(env);
    const chunkSize = 1 * MB;
    const totalSize = 2 * MB + 500_000;
    const payload = makeDeterministicBuffer(totalSize);

    const initRes = await initPost(
      makeContext(
        authedRequest('https://vault.test/api/chunked-upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: 'last-one-percent.bin',
            fileSize: totalSize,
            totalChunks: 3,
            storageMode: 'telegram',
            chunkSize,
            fileId: 'fp-last-one-pct',
          }),
        }),
        env
      )
    );
    const { uploadId } = await initRes.json();

    const parts = [];
    for (let i = 0; i < 3; i += 1) {
      const start = i * chunkSize;
      const end = Math.min(totalSize, start + chunkSize);
      const slice = payload.subarray(start, end);
      const res = await chunkPost(
        makeContext(
          authedRequest(
            `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${i}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(slice.byteLength),
              },
              body: slice,
            }
          ),
          env
        )
      );
      const d = await res.json();
      parts.push({ partNumber: d.partNumber, etag: d.etag });
    }

    const compCtx = makeContext(
      authedRequest('https://vault.test/api/chunked-upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId, parts }),
      }),
      env
    );
    const compRes = await completePost(compCtx);
    await compCtx.flush();
    const { src } = await compRes.json();
    const fileKey = src.replace(/^\/file\//, '');

    // 1) Last 1% resume inside final chunk: must NOT send Range to Telegram (rejectUpstreamRange=true returns 502 if Range is sent!)
    tg.setRejectUpstreamRange(true);
    clearTgFilePathMemoryCache();
    const last1PctStart = totalSize - 25_000;
    const tailCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${last1PctStart}-` },
      }),
      env,
      { path: [fileKey] }
    );
    const tailRes = await fileRequest(tailCtx);
    assert.equal(tailRes.status, 206, 'Last-1% mid-chunk resume must succeed with 206 even when Telegram rejects upstream Range');
    assert.equal(tailRes.headers.get('Content-Range'), `bytes ${last1PctStart}-${totalSize - 1}/${totalSize}`);
    assert.equal(tailRes.headers.get('Content-Length'), '25000');
    const tailBytes = new Uint8Array(await tailRes.arrayBuffer());
    await tailCtx.flush();
    assert.deepEqual(tailBytes, payload.subarray(last1PctStart));
    tg.setRejectUpstreamRange(false);

    // 2) getFile 429 must propagate real 429 + Retry-After (NOT opaque 502!) with 0 extra retries
    clearTgFilePathMemoryCache();
    tg.resetDownloadStats();
    tg.setInjectGetFile429Once(25);
    const rlCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`, {
        headers: { Range: `bytes=${last1PctStart}-` },
      }),
      env,
      { path: [fileKey] }
    );
    const rlRes = await fileRequest(rlCtx);
    assert.equal(rlRes.status, 429, 'getFile 429 must return HTTP 429 instead of masking as 502');
    assert.equal(rlRes.headers.get('Retry-After'), '25');
    assert.equal(tg.stats.getFileCalls, 1, 'Long getFile 429 must fail fast without burning retry subrequests');

    // 3) 多片整包 GET 在发头前就被拒绝：不产生任何 upstream / Edge Cache 子请求
    clearTgFilePathMemoryCache();
    tgPathEdgeOps = 0;
    tg.resetDownloadStats();
    const fullCtx = makeContext(
      new Request(`https://vault.test/file/${fileKey}`),
      env,
      { path: [fileKey] }
    );
    const fullRes = await fileRequest(fullCtx);
    assert.equal(fullRes.status, 422);
    assert.equal(fullRes.headers.get('X-KVault-Download-Error'), 'range-required');
    await fullRes.text();
    await fullCtx.flush();
    assert.equal(tg.stats.fileDownloadCalls, 0);
    assert.equal(tgPathEdgeOps, 0, 'Bounded-range rejection must NOT burn caches.default subrequests on __kvault-tgpath');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});






async function lifecycleRequest(env, path, handler, body) {
  const context = makeContext(authedRequest(`https://vault.test/api/chunked-upload/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
  const response = await handler(context);
  await context.flush();
  return { status: response.status, body: await response.json() };
}

async function startLifecycleUpload(env, totalChunks = 2, fileId = '0123456789abcdef0123456789abcdef') {
  const result = await lifecycleRequest(env, 'init', initPost, {
    fileName: 'lifecycle.bin',
    fileSize: totalChunks * MB,
    chunkSize: MB,
    totalChunks,
    storageMode: 'telegram',
    fileId,
  });
  assert.equal(result.status, 200);
  return result.body.uploadId;
}

async function uploadLifecyclePart(env, uploadId, chunkIndex) {
  const context = makeContext(authedRequest(
    `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${chunkIndex}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(MB) },
      body: new Uint8Array(MB),
    },
  ), env);
  const response = await chunkPost(context);
  await context.flush();
  return { status: response.status, body: await response.json() };
}

test('prepare batches admission and live slot read; replay and invalid input need no reservation write', async t => {
  const { env, db } = makeEnv();
  t.after(() => db.sqlite.close());
  const a = await startLifecycleUpload(env);
  const b = await startLifecycleUpload(env, 2, 'another-prepare-fixture');
  assert.notEqual(a, b);
  const payload = new Uint8Array(MB);
  const digest = sha256(payload);
  const input = { uploadId: a, chunkIndex: 0, size: MB, sha256: digest, attemptId: crypto.randomUUID() };
  const competing = { ...input, uploadId: b, attemptId: crypto.randomUUID() };
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const originalPrepare = db.prepare.bind(db);
  const originalBatch = db.batch.bind(db);
  const calls = [];
  t.mock.method(db, 'prepare', (sql) => {
    const stmt = originalPrepare(sql);
    const first = stmt.first;
    stmt.first = (...args) => { calls.push('first'); return first(...args); };
    return stmt;
  });
  t.mock.method(db, 'batch', (statements) => {
    calls.push(`batch:${statements.length}`);
    return originalBatch(statements);
  });
  const ask = (body) => lifecycleRequest(env, 'prepare', preparePost, body);
  const owner = db.sqlite.prepare('SELECT owner_id FROM telegram_upload_sessions WHERE upload_id=?').get(a).owner_id;

  assert.equal((await prepareTelegramPart(env, owner + '-wrong', input)).status, 404);
  assert.equal((await ask({ ...input, size: 1 })).status, 400);
  assert.equal((await ask({ ...input, chunkIndex: 1 })).body.code, 'TG_OUT_OF_ORDER');
  assert.deepEqual(calls.splice(0), ['first', 'first', 'first', 'first']); // includes owner-scoped retained-witness lookup on miss
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM telegram_channel_permits').get().n, 0);

  const [one, two] = await Promise.all([ask(input), ask(competing)]);
  assert.deepEqual([one.body.state, two.body.state].sort(), ['send', 'wait']);
  assert.equal([one, two].find(reply => reply.body.state === 'wait').body.reason, 'channel');
  assert.deepEqual(calls.splice(0).sort(), ['batch:2', 'batch:2', 'first', 'first']);
  const [grant, selected] = one.body.state === 'send' ? [one, input] : [two, competing];
  assert.equal((await ask(selected)).body.ticket, grant.body.ticket, 'retry of lost prepare reuses the same lease');
  assert.deepEqual(calls.splice(0), ['first', 'batch:2']);

  db.sqlite.prepare('INSERT INTO telegram_upload_cooldowns (chat_id, until_ms) VALUES (?,?)')
    .run(env.TG_CHAT_ID, now + 27000);
  const cooled = await ask(selected);
  assert.equal(cooled.body.state, 'wait');
  assert.equal(cooled.body.reason, 'cooldown');
  assert.equal(cooled.body.retryAfterMs, 27000);
  assert.deepEqual(calls.splice(0), ['first', 'batch:2']);
  assert.equal(db.sqlite.prepare('SELECT ticket FROM telegram_channel_permits').get().ticket, grant.body.ticket);
  db.sqlite.exec('DELETE FROM telegram_upload_cooldowns');

  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const sent = await uploadLifecyclePart(env, selected.uploadId, 0);
  assert.equal(sent.status, 200);
  calls.length = 0;
  const replay = await ask(selected);
  assert.deepEqual(replay.body, {
    state: 'confirmed', partNumber: 1, etag: sent.body.etag, size: MB,
    sha256: digest, success: true, reused: true,
  });
  assert.equal((await ask({ ...selected, sha256: 'a'.repeat(64) })).body.code, 'UPLOAD_CONTENT_CHANGED');
  assert.deepEqual(calls, ['first', 'first']);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('a failed permit batch read rolls back its write and the same prepare can safely retry', async t => {
  const { env, db } = makeEnv();
  t.after(() => db.sqlite.close());
  const uploadId = await startLifecycleUpload(env);
  const input = { uploadId, chunkIndex: 0, size: MB, sha256: 'a'.repeat(64), attemptId: crypto.randomUUID() };
  const prepare = db.prepare.bind(db);
  let fail = true;
  t.mock.method(db, 'prepare', (sql) => {
    const stmt = prepare(sql);
    if (/^SELECT p\.\*,COALESCE/.test(sql)) {
      const execute = stmt.execute.bind(stmt);
      stmt.execute = () => {
        if (fail) { fail = false; throw new Error('synthetic D1 failure during batch readback'); }
        return execute();
      };
    }
    return stmt;
  });
  const first = await lifecycleRequest(env, 'prepare', preparePost, input);
  assert.equal(first.status, 503);
  assert.equal(first.body.code, 'D1_UNAVAILABLE');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM telegram_channel_permits').get().n, 0);
  const next = await lifecycleRequest(env, 'prepare', preparePost, input);
  assert.equal(next.body.state, 'send');
  assert.equal(db.sqlite.prepare('SELECT ticket FROM telegram_channel_permits').get().ticket, next.body.ticket);
});

test('Telegram receipt reports the remaining channel spacing, but the next part still needs a permit', async t => {
  const {env} = makeEnv({d1: true});
  const uploadId = await startLifecycleUpload(env);
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const payload = new Uint8Array(MB);
  const digest = sha256(payload);
  const ask = chunkIndex => lifecycleRequest(env, 'prepare', preparePost, {
    uploadId, chunkIndex, attemptId: crypto.randomUUID(), size: MB, sha256: digest,
  });
  async function send(chunkIndex, ticket) {
    const ctx = makeContext(authedRequest(
      `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${chunkIndex}`, {
        method: 'POST',
        headers: {'Content-Type':'application/octet-stream','Content-Length':String(MB),'X-Chunk-SHA256':digest,
          ...(ticket ? {'X-Upload-Permit':ticket} : {})},
        body: payload,
      }), env);
    const response = await chunkPostRaw(ctx);
    await ctx.flush();
    return {status:response.status, body:await response.json()};
  }
  const first = await ask(0);
  assert.equal(first.body.state, 'send');
  const receipt = await send(0, first.body.ticket);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.nextPrepareWaitMs, 3200);
  assert.equal(receipt.body.ticket, undefined);
  assert.equal((await ask(1)).body.state, 'wait');
  t.mock.timers.tick(receipt.body.nextPrepareWaitMs);
  const second = await ask(1);
  assert.equal(second.body.state, 'send');
  const unlicensed = await send(1);
  assert.equal(unlicensed.status, 409);
  assert.equal(unlicensed.body.code, 'PREPARE_REQUIRED');
  const final = await send(1, second.body.ticket);
  assert.equal(final.status, 200);
  assert.equal(final.body.nextPrepareWaitMs, undefined);
});

test('a Telegram transfer longer than the spacing window adds no wait', async t => {
  const {env} = makeEnv({d1: true});
  const uploadId = await startLifecycleUpload(env);
  const telegram = createMockTelegramServer();
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  t.mock.method(globalThis, 'fetch', (input, options) => {
    if (String(input).includes('/sendDocument')) t.mock.timers.tick(3500);
    return telegram.mockFetch(input, options);
  });
  const result = await uploadLifecyclePart(env, uploadId, 0);
  assert.equal(result.status, 200);
  assert.equal(result.body.nextPrepareWaitMs, 0);
  const next = await lifecycleRequest(env, 'prepare', preparePost, {
    uploadId, chunkIndex:1, attemptId:crypto.randomUUID(), size:MB, sha256:sha256(new Uint8Array(MB)),
  });
  assert.equal(next.body.state, 'send');
});

test('Telegram carried permit survives a lost receipt and still checks the channel cooldown', async t => {
  const { env } = makeEnv();
  const uploadId = await startLifecycleUpload(env);
  const telegram = createMockTelegramServer();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', (url, options) => {
    t.mock.timers.tick(3500);
    return telegram.mockFetch(url, options);
  });
  const payload = new Uint8Array(MB);
  const hash = sha256(payload);
  const attemptId = crypto.randomUUID();
  const prepare = i => lifecycleRequest(env, 'prepare', preparePost, {
    uploadId, chunkIndex: i, attemptId, size: MB, sha256: hash,
  });
  const send = (index, ticket) => chunkPostRaw(makeContext(authedRequest(
    `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${index}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(MB),
        'X-Upload-Permit': ticket, 'X-Chunk-SHA256': hash, 'X-Telegram-Next-Part': hash }, body: payload,
    }), env));
  const first = await prepare(0);
  const receipt = await (await send(0, first.body.ticket)).json();
  assert.equal(receipt.nextPermit.chunkIndex, 1);
  assert.equal((await prepare(0)).body.reused, true);
  assert.equal((await prepare(1)).body.ticket, receipt.nextPermit.ticket);
  await env.DB.prepare('INSERT INTO telegram_upload_cooldowns VALUES (?,?)')
    .bind(env.TG_CHAT_ID, Date.now() + 1000).run();
  assert.equal((await send(1, receipt.nextPermit.ticket)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  t.mock.timers.tick(1001);
  assert.equal((await send(1, receipt.nextPermit.ticket)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
});

// Exercise the public handlers without chunkPost's test-only automatic permit.
function localPermitFixture(t, transferMs = 3500, apis = ['Date']) {
  const { env } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.timers.enable({ apis, now: Date.now() });
  t.mock.method(globalThis, 'fetch', (...args) => {
    t.mock.timers.tick(transferMs);
    return telegram.mockFetch(...args);
  });
  const payload = new Uint8Array(MB), hash = sha256(payload);
  const begin = () => startLifecycleUpload(env);
  const prepare = (uploadId, chunkIndex, attemptId) => lifecycleRequest(env, 'prepare', preparePost,
    { uploadId, chunkIndex, attemptId, size: MB, sha256: hash });
  async function send(uploadId, index, ticket, attemptId, { signal, paced = false, pipeline = false, next = hash } = {}) {
    const ctx = makeContext(authedRequest(
      `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${index}`, {
        method: 'POST', headers: {
          'Content-Type': 'application/octet-stream', 'Content-Length': String(MB),
          'X-Chunk-SHA256': hash, ...(ticket ? { 'X-Upload-Permit': ticket } : {}),
          ...(next ? { 'X-Telegram-Next-Part': next } : {}),
          ...(pipeline ? { 'X-Telegram-Pipeline': '1' } : {}),
          ...(attemptId ? { 'X-Telegram-Upload-Attempt': attemptId } : {}),
          ...(paced ? { 'X-Telegram-Paced-Permit': '1' } : {}),
        }, body: payload, signal,
      }), env);
    const response = await chunkPostRaw(ctx);
    await ctx.flush();
    return { status: response.status, body: await response.json() };
  }
  return { env, telegram, begin, prepare, send };
}

function initWithFirstPermit(env, firstAttemptId, extra = {}) {
  return lifecycleRequest(env, 'init', initPost, {
    fileName: 'first.bin', fileSize: 2 * MB, chunkSize: MB, totalChunks: 2,
    storageMode: 'telegram', firstAttemptId, ...extra,
  });
}

test('Telegram pipeline accepts an early local body but forwards only after the previous receipt', async t => {
  const { env, telegram, send } = localPermitFixture(t);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit, telegramPipeline } } = await initWithFirstPermit(env, attempt);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const upstream = telegram.mockFetch;
  telegram.mockFetch = async (...args) => {
    const response = await upstream(...args);
    started.resolve();
    await release.promise;
    return response;
  };
  const opt = { pipeline: true, paced: true };
  const first = send(uploadId, 0, firstPermit.ticket, attempt, opt);
  await started.promise;
  const early = send(uploadId, 1, null, attempt, opt);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  assert.equal(env.DB.sqlite.prepare('SELECT next_index FROM telegram_upload_sessions').get().next_index, 0);
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await early).status, 200);
  assert.equal(telegramPipeline, true);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
  assert.equal(env.DB.sqlite.prepare('SELECT next_index FROM telegram_upload_sessions').get().next_index, 2);
  assert.equal((await send(uploadId, 1, null, attempt, opt)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
});

// Model a previous local body already forwarded, with its provider receipt
// delayed. Real SQLite drives the handoff and actual part route; the clock is
// deterministic, and no provider call may leave this offline fixture.
for (const [receiptAt,expected,pollDelay=0,failPoll=0] of [
  [0,200],[3000,200],[4100,200],[7500,200],[9000,200],[11000,200],[12100,503],
  [9000,200,100],[11700,409,340],[3000,500,0,3],
]) {
  test('Telegram pipeline bounded late handoff at '+receiptAt+'ms, D1 '+pollDelay+'ms, fault '+failPoll, async t => {
    const {env,telegram,send}=localPermitFixture(t,0,['Date','setTimeout']);
    t.after(()=>env.DB.sqlite.close());
    assert.equal((await ensureSchema(env)).ok,true);
    const marker='pipeline-late-fixture-'+receiptAt;
    env.DB.sqlite.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES(1,?,?)').run(marker,Date.now());
    await env.img_url.put('config:d1-authority',JSON.stringify({databaseId:marker,activatedAt:Date.now()}));
    await requireOperationalD1(env);
    const attempt=crypto.randomUUID();
    const {body:{uploadId,firstPermit}}=await initWithFirstPermit(env,attempt);
    assert.ok(firstPermit?.ticket);
    const opt={pipeline:true,paced:true};
    const started=Promise.withResolvers(), release=Promise.withResolvers();
    const upstream=telegram.mockFetch;
    let began, secondDispatchAt;
    telegram.mockFetch=async(...args)=>{
      if(String(args[0]).includes('/sendDocument')&&telegram.stats.sendDocumentCalls===1) secondDispatchAt=Date.now()-began;
      const reply=await upstream(...args);
      if(telegram.stats.sendDocumentCalls===1){
        started.resolve();
        await release.promise;
      }
      return reply;
    };
    const first=send(uploadId,0,firstPermit.ticket,attempt,opt);
    await started.promise;
    // The sender's channel spacing is already over when the next browser
    // body arrives. This isolates the receipt polling budget itself.
    t.mock.timers.tick(3200);
    began=Date.now();
    const polls=[];
    const dbPrepare=env.DB.prepare.bind(env.DB);
    t.mock.method(env.DB,'prepare',sql=>{
      const stmt=dbPrepare(sql);
      if(sql.startsWith('SELECT p.chunk_index,p.sending,p.ticket,p.sha256,p.until_ms,p.next_start_ms')){
        const read=stmt.first.bind(stmt);
        stmt.first=async(...args)=>{
          const query=polls.push(Date.now()-began);
          if(pollDelay)await new Promise(resolve=>setTimeout(resolve,pollDelay));
          if(query===failPoll)throw Error('fixture D1 handoff read unavailable');
          return read(...args);
        };
      }
      return stmt;
    });
    let earlyReply, firstReply, settledAt;
    const early=send(uploadId,1,null,attempt,opt).then(r=>{earlyReply=r;settledAt=Date.now()-began;return r;});
    try {
      for(let elapsed=0;elapsed<=12400;elapsed+=20){
        if(elapsed===receiptAt){release.resolve();firstReply=await first;}
        // Let a real SQLite read/receipt transaction finish before ticking.
        await new Promise(resolve=>setImmediate(resolve));
        if(earlyReply&&firstReply&&elapsed>=(polls.at(-1)||0)+pollDelay)break;
        t.mock.timers.tick(20);
      }
      if(!firstReply){release.resolve();firstReply=await first;}
      assert.equal(firstReply.status,200);
      assert.ok(earlyReply,'hand-off must settle within its bounded clock');
      const detail=JSON.stringify({receiptAt,pollDelay,failPoll,polls,settledAt,secondDispatchAt,status:earlyReply.status,code:earlyReply.body.code,sends:telegram.stats.sendDocumentCalls});
      console.log('synthetic handoff timing:',detail);
      assert.equal(earlyReply.status,expected,detail);
      assert.ok(polls.length<=12,detail);
      assert.ok(polls.every(at=>at>=0&&at<12000),detail);
      if(expected===200)assert.ok(secondDispatchAt>=receiptAt&&secondDispatchAt<12000,detail);
      else assert.ok(settledAt<=12000,detail);
      if(receiptAt===3000&&expected===200)assert.deepEqual(polls,[0,80,240,560,1200,2200,3200],detail);
      const receipts=env.DB.sqlite.prepare('SELECT chunk_index,size FROM upload_parts WHERE upload_id=? ORDER BY chunk_index').all(uploadId);
      assert.deepEqual(receipts.map(row=>[row.chunk_index,row.size]),expected===200?[[0,MB],[1,MB]]:[[0,MB]],detail);
      assert.equal(telegram.stats.sendDocumentCalls,expected===200?2:1,detail);
      if(expected===503)assert.equal(earlyReply.body.code,'TG_TASK_BUSY',detail);
      if(expected===409)assert.equal(earlyReply.body.code,'PREPARE_REQUIRED',detail);
      if(expected===500)assert.match(earlyReply.body.error,/fixture D1 handoff read unavailable/);
    } finally {
      release.resolve();
      await Promise.allSettled([first,early]);
    }
  });
}

for (const stop of ['abort','deadline']) {
  test('Telegram pipeline pending D1 read ignores late rejection on '+stop, async t => {
    t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
    const clock=Date.now();
    const ctrl=new AbortController(), pending=Promise.withResolvers();
    let reads=0;
    const db={prepare(){return {bind(){return {first(){reads++;return pending.promise;}};}};}};
    const waiting=waitForTelegramHandoff(db,{
      uploadId:'local-fixture',ownerId:'local-owner',telegramChatId:'local-chat',
    },1,'a'.repeat(64),crypto.randomUUID(),ctrl.signal);
    assert.equal(reads,1);
    assert.equal(getEventListeners(ctrl.signal,'abort').length,1);
    if(stop==='abort')ctrl.abort();
    else t.mock.timers.tick(12000);
    assert.equal(await waiting,null);
    assert.equal(Date.now()-clock,stop==='abort'?0:12000);
    assert.equal(getEventListeners(ctrl.signal,'abort').length,0);
    // The read-only D1 statement cannot be cancelled natively. Its late
    // rejection must already have a handler, and no new poll can be started.
    pending.reject(Error('fixture late D1 rejection'));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,1);
  });
}

test('Telegram pipeline picks up an already available handoff with the task read', async t => {
  const {env,telegram,send}=localPermitFixture(t);
  const attempt=crypto.randomUUID();
  const {body:{uploadId,firstPermit}}=await initWithFirstPermit(env,attempt);
  const pipeline={pipeline:true,paced:true};
  const first=await send(uploadId,0,firstPermit.ticket,attempt,pipeline);
  assert.ok(first.body.nextPermit);
  const dbPrepare=env.DB.prepare.bind(env.DB);
  let reads=0;
  t.mock.method(env.DB,'prepare',sql=>{
    const stmt=dbPrepare(sql);
    if(sql.includes('telegram_upload_sessions') && sql.startsWith('SELECT')){
      const read=stmt.first.bind(stmt);
      stmt.first=async(...args)=>{reads++;return read(...args);};
    }
    return stmt;
  });
  const second=await send(uploadId,1,null,attempt,pipeline);
  assert.equal(second.status,200);
  assert.equal(telegram.stats.sendDocumentCalls,2);
  assert.equal(reads,1,'no second lookup for a ready handoff');
});

test('Telegram pipeline respects spacing, cancellation, live cooldown and single consumption', async t => {
  const { env, telegram, send } = localPermitFixture(t, 1000, ['Date','setTimeout']);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, attempt);
  const opt = { pipeline: true, paced: true };
  const first = await send(uploadId, 0, firstPermit.ticket, attempt, { ...opt, next: null });
  assert.equal(first.body.nextPermit.waitMs, 2200);
  assert.equal((await send(uploadId, 1, null, crypto.randomUUID(), opt)).status, 409);
  const ctrl = new AbortController();
  const paused = send(uploadId, 1, null, attempt, { ...opt, signal: ctrl.signal });
  const queued = send(uploadId, 1, null, attempt, opt);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2199);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  ctrl.abort();
  assert.equal((await paused).status, 409);
  await env.DB.prepare('INSERT INTO telegram_upload_cooldowns VALUES (?,?)')
    .bind(env.TG_CHAT_ID, Date.now() + 500).run();
  t.mock.timers.tick(1);
  assert.equal((await queued).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  t.mock.timers.tick(500);
  const race = await Promise.all([send(uploadId, 1, null, attempt, opt), send(uploadId, 1, null, attempt, opt)]);
  assert.equal(race.filter(r => r.status === 200).length, 1);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
});

test('Telegram pipeline rejects mismatched handoffs and cannot borrow a normal prepare ticket', async t => {
  const { env, telegram, send, prepare } = localPermitFixture(t);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, attempt);
  const opt = { pipeline: true, paced: true };
  const first = await send(uploadId, 0, firstPermit.ticket, attempt, { ...opt, next: 'a'.repeat(64) });
  assert.ok(first.body.nextPermit);
  assert.equal((await send(uploadId, 1, null, attempt, opt)).status, 409);
  const other = crypto.randomUUID();
  const normal = await prepare(uploadId, 1, other);
  assert.equal(normal.body.state, 'send');
  assert.equal((await send(uploadId, 1, null, other, opt)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  assert.equal((await send(uploadId, 1, normal.body.ticket, other)).status, 200);
});

test('Telegram pipeline never advances or retries when a provider outcome is unknown', async t => {
  const { env, telegram, send } = localPermitFixture(t);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, attempt);
  const opt = { pipeline: true, paced: true };
  telegram.setInjectSendTimeoutOnce();
  const first = await send(uploadId, 0, firstPermit.ticket, attempt, opt);
  assert.equal(first.body.code, 'TG_RESULT_UNKNOWN');
  const next = await send(uploadId, 1, null, attempt, opt);
  assert.equal(next.body.code, 'TG_RESULT_UNKNOWN');
  assert.equal(next.body.chunkIndex, 0);
  assert.equal(next.body.retryable, false);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('Telegram init first permit binds one local attempt, checks live cooldown and sends once', async t => {
  const { env, telegram, send, prepare } = localPermitFixture(t, 1000);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, attempt);
  assert.equal(firstPermit?.chunkIndex, 0);
  assert.ok(firstPermit.validForMs > 1000 && firstPermit.validForMs <= 15000);
  const { ticket } = firstPermit;
  assert.equal((await send(uploadId, 0, ticket)).status, 409);
  assert.equal((await send(uploadId, 0, ticket, crypto.randomUUID())).status, 409);
  await env.DB.prepare('INSERT INTO telegram_upload_cooldowns VALUES (?,?)').bind(env.TG_CHAT_ID, Date.now() + 500).run();
  assert.equal((await send(uploadId, 0, ticket, attempt)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 0);
  t.mock.timers.tick(501);
  const replies = await Promise.all([send(uploadId, 0, ticket, attempt), send(uploadId, 0, ticket, attempt)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.ok(replies.find(r => r.status === 200).body.nextPrepareWaitMs > 0);
  assert.equal((await prepare(uploadId, 0, attempt)).body.reused, true);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('Telegram init first permit is optional and can be replaced immediately by prepare', async t => {
  const { env, send, prepare } = localPermitFixture(t);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, attempt);
  assert.ok(firstPermit?.ticket);
  const resumed = await initWithFirstPermit(env, crypto.randomUUID(), { uploadId });
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.firstPermit, undefined);
  assert.equal(resumed.body.telegramPipeline, true);
  const other = await initWithFirstPermit(env, crypto.randomUUID(), { fileName: 'other.bin' });
  assert.equal(other.status, 200);
  assert.equal(other.body.firstPermit, undefined);
  const normal = await prepare(uploadId, 0, attempt);
  assert.equal(normal.body.state, 'send');
  assert.notEqual(normal.body.ticket, firstPermit.ticket);
  assert.equal((await send(uploadId, 0, firstPermit.ticket, attempt)).status, 409);
  assert.equal((await send(uploadId, 0, normal.body.ticket, attempt)).status, 200);
});

test('Telegram init first permit lost acknowledgement falls back without blocking the upload', async t => {
  const { env, prepare } = localPermitFixture(t);
  const statement = env.DB.prepare.bind(env.DB);
  let lost = false;
  t.mock.method(env.DB, 'prepare', sql => {
    const stmt = statement(sql);
    if (sql.startsWith('INSERT INTO telegram_channel_permits')) {
      const run = stmt.run.bind(stmt);
      stmt.run = async () => {
        await run();
        lost = true;
        throw new Error('lost offer acknowledgement');
      };
    }
    return stmt;
  });
  const attempt = crypto.randomUUID();
  const { status, body } = await initWithFirstPermit(env, attempt);
  assert.ok(lost);
  assert.equal(status, 200);
  assert.equal(body.firstPermit, undefined);
  assert.equal((await prepare(body.uploadId, 0, attempt)).body.state, 'send');
});

test('Telegram init first permit requires opt-in and leaves competing tasks on prepare', async t => {
  const { env, prepare } = localPermitFixture(t);
  const legacy = await initWithFirstPermit(env, undefined);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.firstPermit, undefined);
  const other = await initWithFirstPermit(env, crypto.randomUUID(), { fileName: 'other.bin' });
  assert.equal(other.status, 200);
  assert.equal(other.body.firstPermit, undefined);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM telegram_channel_permits').first('n'), 0);
  assert.equal((await prepare(legacy.body.uploadId, 0, crypto.randomUUID())).body.state, 'send');
});

test('Telegram init first permit cancellation releases the slot and prevents late dispatch', async t => {
  const { env, telegram, send } = localPermitFixture(t);
  const attempt = crypto.randomUUID();
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, attempt);
  assert.equal((await lifecycleRequest(env, 'abort', abortPost, { uploadId })).status, 200);
  assert.notEqual((await send(uploadId, 0, firstPermit.ticket, attempt)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 0);
  const next = await initWithFirstPermit(env, crypto.randomUUID(), { fileName: 'next.bin' });
  assert.ok(next.body.firstPermit?.ticket);
});

test('a paced first permit carries the last file’s remaining interval without advancing the channel', async t => {
  const { env, telegram, send } = localPermitFixture(t, 800);
  const previous = crypto.randomUUID(), next = crypto.randomUUID();
  const single = { fileSize: MB, totalChunks: 1 };
  const first = await initWithFirstPermit(env, previous, single);
  assert.equal((await send(first.body.uploadId, 0, first.body.firstPermit.ticket, previous)).status, 200);
  const { body: { uploadId, firstPermit } } = await initWithFirstPermit(env, next, {
    ...single, fileName: 'following.bin', pacedFirstPermit: true,
  });
  assert.equal(firstPermit?.waitMs, 2400);
  t.mock.timers.tick(2399);
  assert.equal((await send(uploadId, 0, firstPermit.ticket, next)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  t.mock.timers.tick(1);
  assert.equal((await send(uploadId, 0, firstPermit.ticket, next)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
  const { body } = await initWithFirstPermit(env, crypto.randomUUID(), { ...single, fileName:'legacy.bin' });
  assert.equal(body.firstPermit, undefined);
});

test('Telegram init first permit cannot reserve a cooling channel', async t => {
  const { env, prepare } = localPermitFixture(t);
  await ensureSchema(env);
  await env.DB.prepare('INSERT INTO telegram_upload_cooldowns VALUES (?,?)').bind(env.TG_CHAT_ID, Date.now() + 5000).run();
  const attempt = crypto.randomUUID();
  const { status, body } = await initWithFirstPermit(env, attempt);
  assert.equal(status, 200);
  assert.equal(body.firstPermit, undefined);
  assert.equal((await prepare(body.uploadId, 0, attempt)).body.reason, 'cooldown');
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM telegram_channel_permits').first('n'), 0);
});

// Use one server clock for the reservation, buffered browser ingress and Telegram transfer.
for (const [ingressMs, remainingMs] of [[1000, 1200], [2100, 100], [2200, 0], [20000, 0]]) {
  test(`local Telegram pacing counts ${ingressMs}ms of ingress and 1000ms of forwarding`, async t => {
    const { begin, prepare, send } = localPermitFixture(t, 1000);
    const id = await begin(), attempt = crypto.randomUUID();
    const first = await prepare(id, 0, attempt);
    t.mock.timers.tick(ingressMs);
    const receipt = await send(id, 0, first.body.ticket, attempt);
    assert.equal(receipt.status, 200);
    assert.equal(receipt.body.nextPrepareWaitMs, remainingMs);
    if (remainingMs) {
      assert.equal(receipt.body.nextPermit, undefined);
      const wait = await prepare(id, 1, attempt);
      assert.equal(wait.body.state, 'wait');
      assert.equal(wait.body.retryAfterMs, remainingMs);
      t.mock.timers.tick(remainingMs);
    }
    const next = await prepare(id, 1, attempt);
    assert.equal(next.body.state, 'send');
    if (!remainingMs) assert.equal(receipt.body.nextPermit.ticket, next.body.ticket);
    assert.equal((await send(id, 1, next.body.ticket, attempt)).status, 200);
  });
}

test('Telegram paced handoff respects consecutive spacing windows, replay and live cooldown', async t => {
  const { env, telegram, prepare, send } = localPermitFixture(t, 1000);
  const id = await startLifecycleUpload(env, 3), attempt = crypto.randomUUID();
  const first = await prepare(id, 0, attempt);
  const a = await send(id, 0, first.body.ticket, attempt, { paced: true });
  assert.equal(a.body.nextPermit?.waitMs, 2200);
  const ticket = a.body.nextPermit.ticket;
  assert.equal((await send(id, 1, ticket, attempt)).body.code, 'PREPARE_REQUIRED');
  const wait = await prepare(id, 1, attempt);
  assert.equal(wait.body.state, 'wait');
  assert.equal(wait.body.retryAfterMs, 2200);
  t.mock.timers.tick(2200);
  assert.equal((await prepare(id, 1, attempt)).body.ticket, ticket);
  const b = await send(id, 1, ticket, attempt, { paced: true });
  assert.equal(b.body.nextPermit?.waitMs, 2200, 'previous wait cannot count towards the following interval');
  assert.equal((await prepare(id, 1, attempt)).body.reused, true);
  t.mock.timers.tick(2200);
  await env.DB.prepare('INSERT INTO telegram_upload_cooldowns VALUES (?,?)').bind(env.TG_CHAT_ID, Date.now() + 500).run();
  assert.equal((await send(id, 2, b.body.nextPermit.ticket, attempt)).body.code, 'PREPARE_REQUIRED');
  assert.equal(telegram.stats.sendDocumentCalls, 2);
  t.mock.timers.tick(501);
  assert.equal((await send(id, 2, b.body.nextPermit.ticket, attempt)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 3);
});

test('Telegram paced handoff leaves the next slot open to competing uploads', async t => {
  const { env, begin, prepare, send } = localPermitFixture(t, 1000);
  const id = await begin(), attempt = crypto.randomUUID();
  const other = await startLifecycleUpload(env, 2, 'competing-upload');
  const first = await prepare(id, 0, attempt);
  const a = await send(id, 0, first.body.ticket, attempt, { paced: true });
  assert.equal(a.status, 200);
  assert.equal(a.body.nextPermit, undefined);
  t.mock.timers.tick(2200);
  assert.equal((await prepare(other, 0, crypto.randomUUID())).body.state, 'send');
});

test('delayed ingress after a valid Telegram prepare completes the first and carried parts without resending bytes', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const uploadId = await begin(), attempt = crypto.randomUUID();
  const first = await prepare(uploadId, 0, attempt);
  t.mock.timers.tick(20_000); // browser has sent the Blob; a buffering proxy only now reaches the Worker
  const expired = await send(uploadId, 0, first.body.ticket); // legacy/unknown attempts still fail closed
  assert.equal(expired.body.code, 'PREPARE_REQUIRED');
  assert.equal((await send(uploadId, 0, first.body.ticket, crypto.randomUUID())).body.code, 'PREPARE_REQUIRED');
  assert.equal(telegram.stats.sendDocumentCalls, 0);
  const duplicates = await Promise.all([send(uploadId, 0, first.body.ticket, attempt),
    send(uploadId, 0, first.body.ticket, attempt)]);
  assert.deepEqual(duplicates.map(r => r.status).sort(), [200, 409]);
  const ack = duplicates.find(r => r.status === 200);
  assert.equal(ack.body.partNumber, 1);
  assert.ok(ack.body.nextPermit?.ticket);
  assert.equal((await prepare(uploadId, 0, attempt)).body.reused, true); // lost receipt
  assert.equal((await send(uploadId, 0, first.body.ticket, attempt)).status, 409); // no replay
  t.mock.timers.tick(20_000);
  await env.DB.prepare('INSERT INTO telegram_upload_cooldowns VALUES (?,?)')
    .bind(env.TG_CHAT_ID, Date.now() + 1000).run();
  assert.equal((await send(uploadId, 1, ack.body.nextPermit.ticket, attempt)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  t.mock.timers.tick(1001);
  assert.equal((await send(uploadId, 1, ack.body.nextPermit.ticket, attempt)).status, 200);
  assert.equal((await lifecycleRequest(env, 'complete', completePost, { uploadId })).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
});

test('delayed Telegram ingress cannot take a superseded reservation or renew after the request deadline', async t => {
  const { telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), one = crypto.randomUUID(), two = crypto.randomUUID();
  const stale = await prepare(id, 0, one);
  t.mock.timers.tick(20_000);
  const fresh = await prepare(id, 0, two);
  assert.notEqual(fresh.body.ticket, stale.body.ticket);
  assert.equal((await send(id, 0, stale.body.ticket, one)).body.code, 'PREPARE_REQUIRED');
  t.mock.timers.tick(305_000);
  assert.equal((await send(id, 0, fresh.body.ticket, two)).body.code, 'PREPARE_REQUIRED');
  assert.equal(telegram.stats.sendDocumentCalls, 0);
});

test('Telegram saves the pending reply after a client disconnects with the multipart body fully sent', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const first = await prepare(id, 0, attempt);
  const client = new AbortController();
  const upstream = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const reply = await upstream(url, init);
    await new Promise(setImmediate); // let the multipart writer finish close()
    client.abort();
    init.signal.throwIfAborted();
    return reply;
  }, { times: 1 });

  const result = await send(id, 0, first.body.ticket, attempt, { signal: client.signal, paced: true });
  assert.equal(result.status, 200);
  assert.equal(result.body.nextPermit, undefined, 'do not reserve the channel for a disconnected client');
  const replay = await prepare(id, 0, crypto.randomUUID());
  assert.equal(replay.body.state, 'confirmed');
  assert.equal(replay.body.etag, result.body.etag);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  assert.equal(telegram.files.size, 1);
  assert.equal(await env.DB.prepare('SELECT until_ms FROM telegram_channel_permits').first('until_ms'), 0);
});

test('Telegram recovers from a transient D1 fence release failure after FloodWait', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const first = await prepare(id, 0, attempt);
  const dbPrepare = env.DB.prepare.bind(env.DB);
  let failed = false;
  t.mock.method(env.DB, 'prepare', sql => {
    const statement = dbPrepare(sql);
    if (sql.startsWith('DELETE FROM telegram_upload_guards WHERE guard_key=? AND lease_token=?') && !failed) {
      statement.execute = () => {
        failed = true;
        throw new Error('temporary D1 outage');
      };
    }
    return statement;
  });
  telegram.setInject429Once(15);
  const limited = await send(id, 0, first.body.ticket, attempt);
  assert.equal(limited.status, 429);
  assert.ok(failed);
  assert.equal((await prepare(id, 0, attempt)).body.reason, 'cooldown');
  t.mock.timers.tick(15_001);
  const next = await prepare(id, 0, attempt);
  assert.equal(next.body.state, 'send');
  assert.equal((await send(id, 0, next.body.ticket, attempt)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
  assert.equal(telegram.files.size, 1);
});

// Inject receipt failures only after dispatch, never into admission or cleanup.
function mockReceiptBatch(t, db, inject, remaining = 1) {
  const batch = db.batch.bind(db);
  t.mock.method(db, 'batch', statements => {
    if (remaining > 0 && statements[0].sql.startsWith('INSERT INTO upload_parts')) {
      remaining--;
      return inject(statements);
    }
    return batch(statements);
  });
}

test('a lost D1 batch acknowledgement reuses the exact committed Telegram receipt without resending', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const first = await prepare(id, 0, attempt);
  const realBatch = env.DB.batch.bind(env.DB);
  mockReceiptBatch(t, env.DB, async statements => {
    await realBatch(statements);
    throw new Error('simulated lost acknowledgement after commit');
  });
  const result = await send(id, 0, first.body.ticket, attempt);
  assert.equal(result.status, 200);
  assert.equal(result.body.partNumber, 1);
  const retry = await prepare(id, 0, attempt);
  assert.equal(retry.body.reused, true);
  assert.equal(retry.body.etag, result.body.etag);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('a temporary D1 failure retries the receipt and keeps the carried permit without sending Telegram bytes again', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const first = await prepare(id, 0, attempt);
  mockReceiptBatch(t, env.DB, async () => { throw new Error('simulated batch rejection'); });
  const result = await send(id, 0, first.body.ticket, attempt);
  assert.equal(result.status, 200);
  assert.equal((await prepare(id, 0, attempt)).body.etag, result.body.etag);
  assert.equal((await prepare(id, 1, attempt)).body.ticket, result.body.nextPermit.ticket);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('an ambiguous receipt commit and failed first readback preserve the original next ticket', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const first = await prepare(id, 0, attempt);
  const batch = env.DB.batch.bind(env.DB);
  const dbPrepare = env.DB.prepare.bind(env.DB);
  let originalTicket;
  let failReadback = true;
  mockReceiptBatch(t, env.DB, async statements => {
    await batch(statements);
    originalTicket = (await dbPrepare('SELECT ticket FROM telegram_channel_permits WHERE chat_id=?')
      .bind(env.TG_CHAT_ID).first()).ticket;
    throw new Error('lost batch acknowledgement');
  });
  t.mock.method(env.DB, 'prepare', sql => {
    if (failReadback && sql.startsWith('SELECT 1 FROM upload_parts p')) {
      failReadback = false;
      throw new Error('readback unavailable');
    }
    return dbPrepare(sql);
  });
  const result = await send(id, 0, first.body.ticket, attempt);
  assert.equal(result.status, 200);
  assert.equal(result.body.nextPermit, undefined);
  assert.notEqual(originalTicket, first.body.ticket);
  assert.equal((await prepare(id, 1, attempt)).body.ticket, originalTicket);
  assert.equal((await prepare(id, 0, attempt)).body.etag, result.body.etag);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

for (const expired of [false, true]) {
  test(`a ${expired ? 'lease expiring during' : 'persistent failure of'} D1 receipt recovery stops without resending`, async t => {
    const { env, telegram, begin, prepare, send } = localPermitFixture(t);
    const id = await begin(), attempt = crypto.randomUUID();
    const first = await prepare(id, 0, attempt);
    const batch = env.DB.batch.bind(env.DB);
    let writes = 0;
    mockReceiptBatch(t, env.DB, async statements => {
      writes++;
      if (expired && writes === 2) return batch(statements);
      if (expired) t.mock.timers.tick(270_001);
      throw new Error('simulated batch rejection');
    }, 2);
    const result = await send(id, 0, first.body.ticket, attempt);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'TG_RESULT_UNKNOWN');
    assert.equal(result.body.retryable, false);
    assert.equal(telegram.stats.sendDocumentCalls, 1);
    assert.equal(writes, 2);
    const session = await env.DB.prepare('SELECT next_index FROM telegram_upload_sessions WHERE upload_id=?').bind(id).first();
    assert.equal(session.next_index, 0);
  });
}

test('Telegram streams direct bytes and shares FloodWait with multipart clients', async t => {
  const { env } = makeEnv({ writeTgMeta: false });
  // This transport/cooldown test intentionally omits metadata; use the
  // supported signed-only receipt mode, not an unregistered unsigned ID.
  env.TELEGRAM_LINK_MODE = 'signed';
  env.TG_UPLOAD_NOTIFY = "0";
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const payload = new Uint8Array([0, 255, 13, 10]);
  const raw = () => directUpload(makeContext(authedRequest('https://vault.test/upload', {
    method: 'POST', body: payload, headers: { 'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length), 'X-Telegram-File': encodeURIComponent(JSON.stringify({
        name: '归档.bin', size: payload.length, type: 'application/octet-stream', fields: {},
      })) },
  }), env));
  const first = await raw();
  assert.equal(first.status, 200);
  const published = (await first.json())[0];
  assert.match(published.src, /^\/file\/tgs_/);
  const signed = await parseSignedTelegramFileId(published.src.slice('/file/'.length), env);
  assert.equal(signed.fileId, telegram.files.keys().next().value);
  assert.equal(signed.fileSize, payload.length);
  assert.deepEqual([...telegram.files.values().next().value.bytes], [...payload]);
  telegram.setInject429Once(25);
  assert.equal((await raw()).headers.get('Retry-After'), '25');
  const form = new FormData();
  form.append('file', new Blob([payload]), 'archive.bin');
  const blocked = await directUpload(makeContext(authedRequest('https://vault.test/upload', { method: 'POST', body: form }), env));
  assert.equal(blocked.status, 429);
  assert.equal(telegram.stats.sendDocumentCalls, 2);
});

test('admin direct retry proof requires a pre-send cooldown or an unambiguous Telegram refusal', async t => {
  const { env } = makeEnv();
  const request = (stream = false) => {
    const form = new FormData();
    form.append('file', new Blob(['abc']), 'test.bin');
    return directUpload(makeContext(authedRequest('https://vault.test/api/manage/upload/direct', {
      method:'POST', body:stream ? new Uint8Array(3) : form,
      ...(stream ? {headers:{'Content-Length':'3','Content-Type':'application/octet-stream',
        'X-Telegram-File':encodeURIComponent(JSON.stringify({name:'test.bin',size:3,type:'application/octet-stream',fields:{}}))}} : {}),
    }), env), { adminOnly:true });
  };
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let answer = { ok:false, error_code:429, parameters:{retry_after:8} };
  const send = t.mock.method(globalThis,'fetch',async () => Response.json(answer,{status:429}));
  for (const shared of [false,true]) {
    const response = await request(!shared);
    assert.equal(response.status,429);
    assert.equal(response.headers.get('Retry-After'),'8');
    const body = await response.json();
    assert.equal(body.directRejected,true);
    assert.equal(body.cooldownSource==='shared',shared);
  }
  assert.equal(send.mock.callCount(),1);
  t.mock.timers.tick(8100);
  answer = { ...answer, result:{ message_id:12 } };
  const ambiguous = await (await request()).json();
  assert.equal(ambiguous.code,'TG_RESULT_UNKNOWN');
  assert.equal(ambiguous.directRejected,undefined);
  assert.equal(send.mock.callCount(),2);
  for (const call of send.mock.calls) assert.equal(call.arguments[1].redirect,'manual');
});

test('Telegram retains an early FloodWait body before aborting the outgoing stream', async (t) => {
  const { env } = makeEnv();
  const uploadId = await startLifecycleUpload(env);
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise(setImmediate);
        signal.throwIfAborted();
        controller.enqueue(new TextEncoder().encode('{"ok":false,"parameters":{"retry_after":95}}'));
        controller.close();
      },
    });
    return new Response(body, { status: 429 });
  });

  const result = await uploadLifecyclePart(env, uploadId, 0);
  assert.equal(result.status, 429);
  assert.equal(result.body.retryAfter, 95);
  assert.equal(result.body.nextPrepareWaitMs, undefined);

  const permit = await lifecycleRequest(env, 'prepare', preparePost, {
    uploadId, chunkIndex: 0, attemptId: crypto.randomUUID(), size: MB, sha256: sha256(new Uint8Array(MB)),
  });
  assert.equal(permit.body.reason, 'cooldown');
  assert.ok(permit.body.retryAfterMs > 90_000 && permit.body.retryAfterMs <= 95_000);
});

test('Telegram preserves Retry-After when persisting the channel cooldown fails', async (t) => {
  const { env, db } = makeEnv();
  const uploadId = await startLifecycleUpload(env);
  const telegram = createMockTelegramServer();
  telegram.setInject429Once(95);
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', sql => {
    if (sql.startsWith('INSERT INTO telegram_upload_cooldowns')) throw new Error('D1 temporarily unavailable');
    return prepare(sql);
  });

  const result = await uploadLifecyclePart(env, uploadId, 0);
  assert.equal(result.status, 429);
  assert.equal(result.body.retryAfter, 95);
});

test('Telegram retries a failed session lookup without replacing the saved upload', async (t) => {
  const { env, db } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const input = {
    fileName: 'resume-after-outage.bin', fileSize: 2 * MB, totalChunks: 2,
    chunkSize: MB, storageMode: 'telegram', fileId: 'resume-after-outage',
  };
  const { body: { uploadId } } = await lifecycleRequest(env, 'init', initPost, input);
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 200);

  const prepare = db.prepare.bind(db);
  let failLookup = true;
  t.mock.method(db, 'prepare', sql => {
    if (failLookup && sql.startsWith('SELECT contract,expires_at FROM telegram_upload_sessions')) {
      failLookup = false;
      throw new Error('D1 temporarily unavailable');
    }
    return prepare(sql);
  });
  const unavailable = await lifecycleRequest(env, 'init', initPost, input);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.code, 'TG_RESUME_RETRY');
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM telegram_upload_sessions').get().count, 1);

  const resumed = await lifecycleRequest(env, 'init', initPost, input);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.uploadId, uploadId);
  assert.deepEqual(resumed.body.uploadedChunks, [0]);
});

test('Telegram keeps a mismatched upstream size out of the upload receipts', async (t) => {
  const { env } = makeEnv();
  const uploadId = await startLifecycleUpload(env);
  const telegram = createMockTelegramServer();
  let wrongSize = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await telegram.mockFetch(url, options);
    if (!wrongSize) return response;
    const data = await response.json();
    data.result.document.file_size -= 1;
    return Response.json(data);
  });

  const failed = await uploadLifecyclePart(env, uploadId, 0);
  assert.equal(failed.status, 409);
  assert.equal(failed.body.code, 'TG_RESULT_UNKNOWN');
  const session = await env.DB.prepare('SELECT next_index FROM telegram_upload_sessions WHERE upload_id=?').bind(uploadId).first();
  assert.equal(session.next_index, 0);

  wrongSize = false;
  const probe = await lifecycleRequest(env, 'prepare', preparePost, { uploadId, chunkIndex: 0,
    attemptId: crypto.randomUUID(), size: MB, sha256: sha256(new Uint8Array(MB)) });
  assert.equal(probe.body.code, 'TG_RESULT_UNKNOWN');
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 409, 'a stale/forced ticket cannot send again');
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('Telegram requires a stored receipt before confirming a part', async (t) => {
  const { env, kv } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const uploadId = await startLifecycleUpload(env);

  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 200);
  const chunkSha = crypto.createHash('sha256').update(new Uint8Array(MB)).digest('hex');

  // 只落库了 1/2 片：即使携带完整的 2 片 SHA-256 清单，complete 也必须返回 409 CHUNKS_INCOMPLETE
  const incomplete = await lifecycleRequest(env, 'complete', completePost, {
    uploadId,
    partChecksums: [chunkSha, chunkSha],
  });
  assert.equal(incomplete.status, 409);
  assert.equal(incomplete.body.code, 'CHUNKS_INCOMPLETE');
  assert.deepEqual(incomplete.body.missingChunks, [1]);

  assert.equal((await uploadLifecyclePart(env, uploadId, 1)).status, 200);
  assert.equal((await lifecycleRequest(env, 'complete', completePost, { uploadId })).status, 200);
  assert.equal(await kv.get(`part-state:${uploadId}:1`), null);
});

test('Telegram completion is single-writer and replays the committed result', async (t) => {
  const { env, kv } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const uploadId = await startLifecycleUpload(env);
  for (const index of [0, 1]) {
    assert.equal((await uploadLifecyclePart(env, uploadId, index)).status, 200);
  }

  const put = kv.put;
  let entered;
  let unblock;
  const enteredCommit = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { unblock = resolve; });
  t.mock.method(kv, 'put', async (key, ...args) => {
    if (key.startsWith('telegram:tg_')) {
      entered();
      await blocked;
    }
    return put(key, ...args);
  });

  const first = lifecycleRequest(env, 'complete', completePost, { uploadId });
  await enteredCommit;
  try {
    const concurrent = await lifecycleRequest(env, 'complete', completePost, { uploadId });
    assert.equal(concurrent.body.code, 'TG_TASK_BUSY');
    const abort = await lifecycleRequest(env, 'abort', abortPost, { uploadId });
    assert.equal(abort.body.code, 'TG_TASK_BUSY');
  } finally {
    unblock();
  }

  const committed = await first;
  assert.equal(committed.status, 200);
  assert.equal(kv.putKeys.filter((key) => key.startsWith('telegram:tg_')).length, 1);
  // 事后重放：init 带 recoverCompleted 直接取回同一份结果，不重复写文件
  const recovery = await lifecycleRequest(env, 'init', initPost, {
    uploadId, fileName: 'lifecycle.bin', fileSize: 2 * MB, chunkSize: MB, totalChunks: 2,
    storageMode: 'telegram', fileId: '0123456789abcdef0123456789abcdef', recoverCompleted: true,
  });
  assert.deepEqual(recovery.body.result, committed.body);
  assert.equal((await lifecycleRequest(env, 'abort', abortPost, { uploadId })).body.alreadyCompleted, true);
  assert.equal(telegram.deletedMsgIds.length, 0);
});

test('Telegram cancellation waits for a dispatched part and keeps failed deletions recoverable', async (t) => {
  const { env, kv } = makeEnv();
  const telegram = createMockTelegramServer();
  let entered;
  let unblock;
  const sending = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { unblock = resolve; });
  let delaySend = false;
  let rejectDeletion = true;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input);
    if (url.includes('/sendDocument') && delaySend) {
      entered();
      await blocked;
    }
    if (url.includes('/deleteMessage') && rejectDeletion) {
      return Response.json({ ok: false, description: 'mock permission denied' }, { status: 403 });
    }
    return telegram.mockFetch(input, options);
  });
  const uploadId = await startLifecycleUpload(env);
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 200);

  delaySend = true;
  const late = uploadLifecyclePart(env, uploadId, 1);
  await sending;
  try {
    const canceled = await lifecycleRequest(env, 'abort', abortPost, { uploadId });
    assert.equal(canceled.status, 503);
    assert.equal(canceled.body.code, 'TG_TASK_BUSY');
  } finally {
    unblock();
  }

  assert.equal((await late).status, 200);
  const canceled = await lifecycleRequest(env, 'abort', abortPost, { uploadId });
  assert.equal(canceled.status, 200);
  assert.equal(canceled.body.cleanupPending, true);
  assert.ok(await kv.get(`tg-upload-cleanup:task:${uploadId}`));
  rejectDeletion = false;
  const retry = await lifecycleRequest(env, 'abort', abortPost, { uploadId });
  assert.equal(retry.body.cleanupPending, false);
  assert.equal(telegram.deletedMsgIds.length, 2);
});

test('Telegram expiration sweeps fragments after the D1 session expires', async (t) => {
  const { env } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const uploadId = await startLifecycleUpload(env);
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 200);

  // 会话过期：登记一条到期清理任务，由巡扫负责回收频道里的分片消息
  const row = await env.DB.prepare('SELECT contract FROM telegram_upload_sessions WHERE upload_id=?')
    .bind(uploadId).first();
  await env.DB.prepare('UPDATE telegram_upload_sessions SET expires_at=unixepoch()-60 WHERE upload_id=?')
    .bind(uploadId).run();
  assert.ok(row?.contract);
  const { readTelegramUploadJournal, sweepTelegramUploads } = await import('../functions/utils/telegram-upload-state.js');
  await sweepTelegramUploads(env);
  // 过期会话会被重新登记为清理任务，后续巡扫据回执删除频道分片
  const journal = await readTelegramUploadJournal(env, uploadId);
  assert.ok(journal, 'expired D1 session must be re-journaled for cleanup');
  assert.equal(journal.totalChunks, 2);
});

test('D1 Telegram cancellation deletes uploaded fragments and clears the cleanup journal', async (t) => {
  const { env, kv } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const uploadId = await startLifecycleUpload(env);
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 200);

  const canceled = await lifecycleRequest(env, 'abort', abortPost, { uploadId });
  assert.equal(canceled.status, 200);
  assert.equal(canceled.body.cleanupPending, false);
  const { sweepTelegramUploads } = await import('../functions/utils/telegram-upload-state.js');
  await sweepTelegramUploads(env);
  assert.equal(telegram.deletedMsgIds.length, 1);
  assert.equal(await kv.get(`tg-upload-cleanup:task:${uploadId}`), null);
});

test('chunk.js streams Telegram multipart body via FixedLengthStream with O(1) memory and validates exact byte length', async (t) => {
  const origFetch = globalThis.fetch;
  const origFixedLengthStream = globalThis.FixedLengthStream;

  class MockFixedLengthStream extends TransformStream {
    constructor(expectedLength) {
      let seen = 0;
      super({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > expectedLength) {
            throw new Error(`FixedLengthStream exceeded ${expectedLength} bytes`);
          }
          controller.enqueue(chunk);
        },
        flush() {
          if (seen !== expectedLength) {
            throw new Error(`FixedLengthStream ended prematurely: ${seen} !== ${expectedLength}`);
          }
        },
      });
    }
  }

  let capturedContentType = '';
  let capturedContentLength = 0;
  let capturedPayload = null;
  let sendSignal;
  let nextMsgId = 9000;

  globalThis.FixedLengthStream = MockFixedLengthStream;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (!url.includes('/sendDocument')) {
      throw new Error(`Unexpected fetch URL: ${url}`);
    }
    sendSignal = init.signal;
    capturedContentType = init.headers?.['Content-Type'] || '';
    capturedContentLength = Number(init.headers?.['Content-Length'] || 0);
    // Parse raw streamed multipart/form-data via Request.formData()
    const rawReq = new Request('https://mock.local/upload', {
      method: 'POST',
      headers: { 'Content-Type': capturedContentType },
      body: init.body,
      duplex: 'half',
    });
    const rawBytes = new Uint8Array(await rawReq.clone().arrayBuffer());
    init.signal.throwIfAborted();
    assert.equal(rawBytes.byteLength, capturedContentLength, 'Streamed multipart byte length must match Content-Length');
    const fd = await rawReq.formData();
    assert.equal(fd.get('chat_id'), '-100999888777');
    const doc = fd.get('document');
    capturedPayload = new Uint8Array(await doc.arrayBuffer());
    const msgId = ++nextMsgId;
    return Response.json({
      ok: true,
      result: {
        message_id: msgId,
        document: { file_id: `BQAC_STREAM_${msgId}`, file_size: capturedPayload.byteLength },
      },
    });
  };

  try {
    const { env } = makeEnv({ d1: true });
    await ensureSchema(env);
    const chunkSize = 1 * MB;
    const payload = makeDeterministicBuffer(chunkSize);
    const uploadId = await startLifecycleUpload(env, 1);

    const res = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(chunkSize),
            },
            body: payload,
          }
        ),
        env
      )
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(capturedContentType.startsWith('multipart/form-data; boundary='));
    assert.equal(sha256(capturedPayload), sha256(payload), 'Streamed multipart payload must match input bytes exactly');

    // A truncated stream after dispatch cannot prove that the remote side discarded it.
    const init2 = await lifecycleRequest(env, 'init', initPost, {
      fileName: 'truncated.bin',
      fileSize: chunkSize,
      chunkSize,
      totalChunks: 1,
      storageMode: 'telegram',
      fileId: 'truncated-stream-test-0002',
      resume: false,
    });
    assert.equal(init2.status, 200);
    const uploadId2 = init2.body.uploadId;
    const truncatedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(payload.subarray(0, 1024));
        controller.close();
      },
    });
    const badRes = await chunkPost(
      makeContext(
        authedRequest(
          `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId2}&chunkIndex=0`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(chunkSize),
            },
            body: truncatedStream,
            duplex: 'half',
          }
        ),
        env
      )
    );
    assert.equal(badRes.status, 409);
    const badBody = await badRes.json();
    assert.equal(badBody.code, 'TG_RESULT_UNKNOWN');
    assert.equal(badBody.causeCode, 'CHUNK_BYTES_MISMATCH');

    // Each read takes 35s, so the stream is still making progress after two minutes.
    const slowEnv = makeEnv({ d1: true }).env;
    const slowId = await startLifecycleUpload(slowEnv, 1);
    sendSignal = null;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    let offset = 0;
    const slowStream = new ReadableStream({
      pull(controller) {
        t.mock.timers.tick(35_000);
        const end = Math.min(offset + 256 * 1024, payload.byteLength);
        controller.enqueue(payload.subarray(offset, end));
        offset = end;
        if (offset === payload.byteLength) controller.close();
      },
    }, { highWaterMark: 0 });
    const slowRes = await uploadChunkWithSignal(slowEnv, slowId, 0, undefined, payload, slowStream);
    assert.equal(offset, payload.byteLength);
    assert.equal(slowRes.status, 200);
    assert.equal(sha256(capturedPayload), sha256(payload));
  } finally {
    globalThis.fetch = origFetch;
    if (origFixedLengthStream === undefined) delete globalThis.FixedLengthStream;
    else globalThis.FixedLengthStream = origFixedLengthStream;
  }
});

test('prepare serializes the channel, and a client disconnect aborts the upstream send', async (t) => {
  const { env } = makeEnv({ d1: true });
  await ensureSchema(env);
  const telegram = createMockTelegramServer();

  let upstreamAborted = false;
  let holdSend = false;
  let releaseHold = null;
  let enteredSend = null;
  const sendEntered = new Promise((r) => { enteredSend = r; });

  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/sendDocument') && holdSend) {
      enteredSend();
      return await new Promise((resolve, reject) => {
        releaseHold = () => resolve(telegram.mockFetch(input, init));
        if (init.signal) {
          init.signal.addEventListener('abort', () => {
            upstreamAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        }
      });
    }
    return telegram.mockFetch(input, init);
  });

  const uploadId = await startLifecycleUpload(env, 2);
  const sha0 = crypto.createHash('sha256').update(new Uint8Array(MB)).digest('hex');

  // 1) 频道被别的上传占用 -> prepare 返回 wait/channel，不消耗 sendDocument
  await env.DB.prepare(`INSERT OR REPLACE INTO telegram_channel_permits
    (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
    VALUES (?,?,?,?,?,?,1,?,?)`).bind(
    String(env.TG_CHAT_ID), 'other-upload', 0, crypto.randomUUID(), crypto.randomUUID(),
    'a'.repeat(64), Date.now() + 15000, Date.now() + 3200
  ).run();
  const busy = await preparePost(makeContext(
    authedRequest('https://vault.test/api/chunked-upload/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId, chunkIndex: 0, attemptId: crypto.randomUUID(), size: MB, sha256: sha0 }),
    }),
    env
  ));
  assert.equal(busy.status, 200);
  const busyBody = await busy.json();
  assert.equal(busyBody.state, 'wait');
  assert.equal(busyBody.reason, 'channel');
  assert.ok(busyBody.retryAt > Date.now());

  // 2) 先确认 chunk 0，让会话推进到 chunk 1
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 200);

  // 3) 客户端断开：上游 fetch 被 abort，但不等于 Telegram 未收到。
  holdSend = true;
  const clientCtrl = new AbortController();
  const inFlight = uploadChunkWithSignal(env, uploadId, 1, clientCtrl.signal);
  await sendEntered;
  clientCtrl.abort();
  const abortedRes = await inFlight;
  assert.equal(upstreamAborted, true, 'Upstream Telegram fetch must be aborted when the client disconnects');
  assert.equal(abortedRes.status, 409);
  assert.equal((await abortedRes.json()).code, 'TG_RESULT_UNKNOWN');

  // 4) 结果未知时保留分片证据，即使伪造了一张新测试票也不重复发送。
  holdSend = false;
  const resumed = await uploadLifecyclePart(env, uploadId, 1);
  assert.equal(resumed.status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 1); // only the original first part

});

async function uploadChunkWithSignal(env, uploadId, chunkIndex, signal, bytes = new Uint8Array(MB), body = bytes) {
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const ticket = crypto.randomUUID();
  await env.DB.prepare(`INSERT OR REPLACE INTO telegram_channel_permits
    (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
    VALUES (?,?,?,?,?,?,0,?,0)`).bind(
    String(env.TG_CHAT_ID), uploadId, chunkIndex, crypto.randomUUID(), ticket, sha, Date.now() + 15000
  ).run();
  const ctx = makeContext(authedRequest(
    `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${chunkIndex}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(MB),
        'X-Upload-Permit': ticket,
        'X-Chunk-SHA256': sha,
      },
      body,
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      signal,
    }
  ), env);
  return chunkPostRaw(ctx);
}

test('Telegram fences a sent part when the upstream stalls before returning a receipt', async (t) => {
  const { env } = makeEnv();
  const uploadId = await startLifecycleUpload(env);
  const telegram = createMockTelegramServer();
  let acknowledged = false;
  let requestDrained;
  const drained = new Promise(resolve => { requestDrained = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (acknowledged) return telegram.mockFetch(url, init);
    await new Response(init.body).arrayBuffer();
    requestDrained();
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  });

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const uploading = uploadChunkWithSignal(env, uploadId, 0);
  await drained;
  await new Promise(setImmediate);
  t.mock.timers.tick(45_000);
  const response = await uploading;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'TG_RESULT_UNKNOWN');

  acknowledged = true;
  assert.equal((await uploadLifecyclePart(env, uploadId, 0)).status, 409);
  assert.equal(telegram.stats.sendDocumentCalls, 0); // not sent again via the fallback mock

});

test('Telegram resume recovers all uploaded chunks from D1 receipts', async (t) => {
  const { env, kv } = makeEnv();
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);

  const uploadId = await startLifecycleUpload(env, 4);
  for (const idx of [0, 1, 2]) {
    assert.equal((await uploadLifecyclePart(env, uploadId, idx)).status, 200);
  }

  // Even if kv.list() returns empty (eventual consistency), D1 upload_parts receipts remain authoritative.
  const origList = kv.list.bind(kv);
  t.mock.method(kv, 'list', async (opts) => {
    if (String(opts?.prefix || '').startsWith('part-state:')) {
      return { keys: [], list_complete: true };
    }
    return origList(opts);
  });

  const resumed = await lifecycleRequest(env, 'init', initPost, {
    uploadId,
    fileName: 'lifecycle.bin',
    fileSize: 4 * MB,
    chunkSize: MB,
    totalChunks: 4,
    storageMode: 'telegram',
    fileId: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.resumed, true);
  assert.deepEqual(
    resumed.body.uploadedChunks,
    [0, 1, 2],
    'Resume must recover all uploaded parts from D1 receipts independent of kv.list()'
  );
  assert.equal(resumed.body.parts.length, 3);
});

test('Telegram pause/resume supersedes unconsumed reservations and reclaims orphaned mid-body sending leases without bypassing pacing or cooldown', async (t) => {
  const { env, db } = makeEnv();
  t.after(() => db.sqlite.close());
  const telegram = createMockTelegramServer();
  t.mock.method(globalThis, 'fetch', telegram.mockFetch);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });

  const uploadId = await startLifecycleUpload(env, 3, 'pause-resume-fixture');
  const otherUploadId = await startLifecycleUpload(env, 2, 'other-upload-fixture');
  const payload = new Uint8Array(MB);
  const hash = sha256(payload);
  const ask = (body) => lifecycleRequest(env, 'prepare', preparePost, body);

  // 1) Unconsumed reservation (sending=0) from an earlier attempt is immediately superseded on resume,
  //    while a competing upload still waits for the channel.
  const firstAttempt = crypto.randomUUID();
  const reserved = await ask({ uploadId, chunkIndex: 0, attemptId: firstAttempt, size: MB, sha256: hash });
  assert.equal(reserved.body.state, 'send');
  const competing = await ask({ uploadId: otherUploadId, chunkIndex: 0, attemptId: crypto.randomUUID(), size: MB, sha256: hash });
  assert.equal(competing.body.state, 'wait');
  assert.equal(competing.body.reason, 'channel');

  const secondAttempt = crypto.randomUUID();
  const superseded = await ask({ uploadId, chunkIndex: 0, attemptId: secondAttempt, size: MB, sha256: hash });
  assert.equal(superseded.body.state, 'send');
  assert.notEqual(superseded.body.ticket, reserved.body.ticket);

  // 2) Simulate an orphaned sending=1 lease (270s) left behind when Cloudflare aborted a mid-body chunk.
  const orphanedAttempt = secondAttempt;
  const orphanedTicket = superseded.body.ticket;
  const paceEnd = Date.now() + 3200;
  db.sqlite.prepare(
    `UPDATE telegram_channel_permits SET sending=1, until_ms=?, next_start_ms=? WHERE chat_id=?`
  ).run(Date.now() + 270_000, paceEnd, String(env.TG_CHAT_ID));

  // Wrong attemptId or competing uploadId must NOT reclaim the sending lease.
  const resumeAttempt = crypto.randomUUID();
  const wrongAttempt = await ask({
    uploadId, chunkIndex: 0, attemptId: resumeAttempt, size: MB, sha256: hash,
    abortedAttempt: { attemptId: crypto.randomUUID(), chunkIndex: 0, allowSending: true },
  });
  assert.equal(wrongAttempt.body.state, 'wait');
  assert.equal(wrongAttempt.body.retryAfterMs, 5000);

  const otherClaim = await ask({
    uploadId: otherUploadId, chunkIndex: 0, attemptId: crypto.randomUUID(), size: MB, sha256: hash,
    abortedAttempt: { attemptId: orphanedAttempt, chunkIndex: 0, allowSending: true },
  });
  assert.equal(otherClaim.body.state, 'wait');
  assert.equal(otherClaim.body.retryAfterMs, 5000);

  // Matching abortedAttempt inside the 3.2s spacing window waits ONLY for remaining pacing (not 5s).
  t.mock.timers.tick(1000);
  const paced = await ask({
    uploadId, chunkIndex: 0, attemptId: resumeAttempt, size: MB, sha256: hash,
    abortedAttempt: { attemptId: orphanedAttempt, chunkIndex: 0, allowSending: true },
  });
  assert.equal(paced.body.state, 'wait');
  assert.equal(paced.body.reason, 'channel');
  assert.equal(paced.body.retryAfterMs, 2200);

  // Active 429 cooldown still blocks reclamation.
  t.mock.timers.tick(2200);
  db.sqlite.prepare('INSERT INTO telegram_upload_cooldowns (chat_id, until_ms) VALUES (?,?)')
    .run(String(env.TG_CHAT_ID), Date.now() + 9000);
  const cooled = await ask({
    uploadId, chunkIndex: 0, attemptId: resumeAttempt, size: MB, sha256: hash,
    abortedAttempt: { attemptId: orphanedAttempt, chunkIndex: 0, allowSending: true },
  });
  assert.equal(cooled.body.state, 'wait');
  assert.equal(cooled.body.reason, 'cooldown');
  assert.equal(cooled.body.retryAfterMs, 9000);
  db.sqlite.exec('DELETE FROM telegram_upload_cooldowns');

  // Once pacing & cooldown are clear, matching abortedAttempt reclaims the 270s sending lease immediately.
  const reclaimed = await ask({
    uploadId, chunkIndex: 0, attemptId: resumeAttempt, size: MB, sha256: hash,
    abortedAttempt: { attemptId: orphanedAttempt, chunkIndex: 0, allowSending: true },
  });
  assert.equal(reclaimed.body.state, 'send');
  assert.notEqual(reclaimed.body.ticket, orphanedTicket);

  // The superseded orphaned ticket can no longer consume or send.
  const staleSend = await chunkPostRaw(makeContext(authedRequest(
    `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(MB),
        'X-Upload-Permit': orphanedTicket, 'X-Chunk-SHA256': hash,
        'X-Telegram-Upload-Attempt': orphanedAttempt,
      },
      body: payload,
    }), env));
  assert.equal(staleSend.status, 409);
  assert.equal((await staleSend.json()).code, 'PREPARE_REQUIRED');

  // Resumed ticket succeeds cleanly.
  const freshSend = await chunkPostRaw(makeContext(authedRequest(
    `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(MB),
        'X-Upload-Permit': reclaimed.body.ticket, 'X-Chunk-SHA256': hash,
        'X-Telegram-Upload-Attempt': resumeAttempt,
      },
      body: payload,
    }), env));
  assert.equal(freshSend.status, 200);
  assert.equal((await freshSend.json()).success, true);

  // 3) Remote sessions (remote=1) must NOT reclaim sending=1 via allowSending.
  db.sqlite.prepare(`UPDATE telegram_upload_sessions SET remote=1 WHERE upload_id=?`).run(uploadId);
  const remoteOrphanAttempt = crypto.randomUUID();
  db.sqlite.prepare(
    `INSERT OR REPLACE INTO telegram_channel_permits
     (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
     VALUES (?,?,?,?,?,?,1,?,0)`
  ).run(String(env.TG_CHAT_ID), uploadId, 1, remoteOrphanAttempt, crypto.randomUUID(), '', Date.now() + 270_000);
  const remoteBlocked = await ask({
    uploadId, chunkIndex: 1, attemptId: crypto.randomUUID(), size: MB, sha256: '',
    abortedAttempt: { attemptId: remoteOrphanAttempt, chunkIndex: 1, allowSending: true },
  });
  assert.equal(remoteBlocked.body.state, 'wait');
  assert.equal(remoteBlocked.body.retryAfterMs, 5000);
});

test('Telegram transfer pre-registers waitUntil and aborts upstream fetch when incoming body errors without request.signal abort', async (t) => {
  const { env, db } = makeEnv();
  t.after(() => db.sqlite.close());
  const uploadId = await startLifecycleUpload(env, 2, 'body-disconnect-fixture');
  const hash = sha256(new Uint8Array(MB));
  const ticket = crypto.randomUUID();
  db.sqlite.prepare(
    `INSERT OR REPLACE INTO telegram_channel_permits
     (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
     VALUES (?,?,?,?,?,?,0,?,0)`
  ).run(String(env.TG_CHAT_ID), uploadId, 0, crypto.randomUUID(), ticket, hash, Date.now() + 15000);

  let upstreamAborted = false;
  let waitUntilBeforeFetch = 0;
  let streamController;
  const incomingBody = new ReadableStream({
    start(c) {
      streamController = c;
      c.enqueue(new Uint8Array(1024));
    },
  });

  const waitUntilJobs = [];
  const ctx = makeContext(authedRequest(
    `https://vault.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(MB),
        'X-Upload-Permit': ticket, 'X-Chunk-SHA256': hash,
      },
      body: incomingBody,
      duplex: 'half',
    }), env);
  const origWaitUntil = ctx.waitUntil;
  ctx.waitUntil = (p) => { waitUntilJobs.push(p); return origWaitUntil(p); };

  let fetchStarted;
  const started = new Promise((r) => { fetchStarted = r; });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    waitUntilBeforeFetch = waitUntilJobs.length;
    fetchStarted();
    const reader = init.body.getReader();
    reader.read().catch(() => {});
    return await new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        upstreamAborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  });

  const pending = chunkPostRaw(ctx);
  await started;
  assert.ok(waitUntilBeforeFetch >= 1, 'transferTelegramPart must register waitUntil before outbound streaming starts');
  // Error the incoming body WITHOUT aborting request.signal (simulates edge disconnect).
  streamController.error(new TypeError('Network connection lost'));
  const res = await pending;
  await ctx.flush();
  assert.equal(upstreamAborted, true, 'Upstream Telegram fetch must abort promptly when incoming body errors');
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'TG_RESULT_UNKNOWN');
  const slot = db.sqlite.prepare('SELECT until_ms FROM telegram_channel_permits WHERE chat_id=?')
    .get(String(env.TG_CHAT_ID));
  assert.equal(slot.until_ms, 0, 'D1 permit must be released after body stream disconnect');
});

test('abort.js releases an orphaned Telegram sending permit so another upload is not blocked', async (t) => {
  const { env, db } = makeEnv();
  t.after(() => db.sqlite.close());
  const canceledId = await startLifecycleUpload(env, 2, 'abort-release-fixture');
  const nextId = await startLifecycleUpload(env, 2, 'after-abort-fixture');
  const hash = sha256(new Uint8Array(MB));
  db.sqlite.prepare(
    `INSERT OR REPLACE INTO telegram_channel_permits
     (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
     VALUES (?,?,?,?,?,?,1,?,0)`
  ).run(String(env.TG_CHAT_ID), canceledId, 0, crypto.randomUUID(), crypto.randomUUID(), hash, Date.now() + 270_000);

  const aborted = await lifecycleRequest(env, 'abort', abortPost, { uploadId: canceledId });
  assert.equal(aborted.status, 200);
  const nextPermit = await lifecycleRequest(env, 'prepare', preparePost, {
    uploadId: nextId, chunkIndex: 0, attemptId: crypto.randomUUID(), size: MB, sha256: hash,
  });
  assert.equal(nextPermit.body.state, 'send');
});


for (const incident of ['lost reply', 'gateway 502', '307 redirect', '2xx without locator']) {
  test(`Telegram ${incident}: do not dispatch that part twice, even after another upload takes the channel`, async t => {
    const { env, telegram, begin, prepare, send } = localPermitFixture(t);
    const id = await begin(), attempt = crypto.randomUUID();
    const nextId = await startLifecycleUpload(env, 2, 'unrelated-' + incident);
    const { body: lease } = await prepare(id, 0, attempt);
    const localUpstream = globalThis.fetch;
    const stored = t.mock.method(globalThis, 'fetch', async (...args) => {
      const affirmative = await localUpstream(...args);
      assert.equal(affirmative.status, 200); // physical fixture write already happened
      assert.equal(args[1].redirect, 'manual');
      if (incident === '307 redirect') return Response.redirect('https://unused.invalid', 307);
      if (incident === 'lost reply') throw new TypeError('mock transport lost');
      return incident === 'gateway 502' ? new Response('mock gateway', { status: 502 }) : Response.json({ ok: true, result: {} });
    }, { times: 1 });
    const outcome = await send(id, 0, lease.ticket, attempt);
    assert.equal(outcome.status, 409);
    assert.equal(outcome.body.code, 'TG_RESULT_UNKNOWN');
    assert.equal(outcome.body.retryable, false);
    assert.equal(outcome.body.uploadId, id);
    assert.equal(stored.mock.callCount(), 1);
    assert.equal(telegram.files.size, 1);

    const other = crypto.randomUUID();
    const grant = await prepare(nextId, 0, other);
    assert.equal(grant.body.state, 'send');
    assert.equal((await send(nextId, 0, grant.body.ticket, other)).status, 200);
    t.mock.timers.tick(300_001); // channel lease expiry must not expire the part witness
    const again = await prepare(id, 0, crypto.randomUUID());
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'TG_RESULT_UNKNOWN');
    assert.equal((await send(id, 0, lease.ticket, attempt)).body.code, 'TG_RESULT_UNKNOWN');
    const status = async () => (await initGet(makeContext(authedRequest(
      'https://vault.test/api/chunked-upload/init?uploadId=' + id), env))).json();
    assert.equal((await status()).code, 'TG_RESULT_UNKNOWN');
    const localHash = sha256(new Uint8Array(MB));
    const complete = () => lifecycleRequest(env, 'complete', completePost, { uploadId: id, partChecksums: [localHash, localHash] });
    assert.equal((await complete()).body.code, 'TG_RESULT_UNKNOWN');
    // The wrong owner learns neither the part number nor the remote message name.
    const otherOwner = await prepareTelegramPart(env, 'not-the-owner', { uploadId: id, chunkIndex: 0,
      size: MB, sha256: localHash, attemptId: crypto.randomUUID() });
    assert.equal(otherOwner.status, 404);
    assert.equal((await otherOwner.json()).code, 'UPLOAD_EXPIRED');
    const cancel = await lifecycleRequest(env, 'abort', abortPost, { uploadId: id });
    assert.equal(cancel.body.code, 'TG_RESULT_UNKNOWN');
    assert.equal(telegram.stats.sendDocumentCalls, 2); // one real write per distinct upload

    for (const oldId of [id, undefined]) {
      const fresh = await lifecycleRequest(env, 'init', initPost, { uploadId: oldId, resume: false, fileName: 'lifecycle.bin',
        fileSize: 2 * MB, chunkSize: MB, totalChunks: 2, storageMode: 'telegram', fileId: '0123456789abcdef0123456789abcdef' });
      assert.equal(fresh.body.code, 'TG_RESULT_UNKNOWN', 'fresh-plan requests cannot bypass known pending writes');
      assert.equal(fresh.body.uploadId, id);
    }

    // Even loss/expiry of the contract must not let an old checkpoint re-init.
    await env.DB.prepare('DELETE FROM telegram_upload_sessions WHERE upload_id=?').bind(id).run();
    for (const reply of [
      await status(),
      (await prepare(id, 0, crypto.randomUUID())).body,
      (await send(id, 0, lease.ticket, attempt)).body,
      (await lifecycleRequest(env, 'url-chunk', urlChunkPost, { uploadId: id, chunkIndex: 0,
        url: 'https://range-fixture.invalid/file', validator: '"v1"' })).body,
      (await complete()).body,
      (await lifecycleRequest(env, 'abort', abortPost, { uploadId: id })).body,
    ]) assert.equal(reply.code, 'TG_RESULT_UNKNOWN');
    const resume = await lifecycleRequest(env, 'init', initPost, {
      uploadId: id, fileName: 'lifecycle.bin', fileSize: 2 * MB, chunkSize: MB, totalChunks: 2,
      storageMode: 'telegram', fileId: '0123456789abcdef0123456789abcdef',
    });
    assert.equal(resume.body.code, 'TG_RESULT_UNKNOWN');
    assert.equal(telegram.stats.sendDocumentCalls, 2);
    assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM telegram_upload_sessions').first('n'), 1);
  });
}

test('local Telegram dispatch batches permit consumption and send guard before streaming', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const { body: lease } = await prepare(id, 0, attempt);
  const calls = [];
  const db = env.DB, realPrepare = db.prepare.bind(db), batch = db.batch.bind(db);
  t.mock.method(db, 'prepare', sql => {
    const stmt = realPrepare(sql);
    for (const op of ['first', 'run', 'all']) {
      const execute = stmt[op].bind(stmt);
      stmt[op] = (...args) => { calls.push(op); return execute(...args); };
    }
    return stmt;
  });
  t.mock.method(db, 'batch', statements => {
    calls.push('batch:' + statements.length);
    return batch(statements);
  });
  const original = globalThis.fetch;
  let beforeSend;
  t.mock.method(globalThis, 'fetch', (...args) => {
    beforeSend = calls.slice();
    return original(...args);
  });
  assert.equal((await send(id, 0, lease.ticket, attempt)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
  assert.deepEqual(beforeSend, ['first', 'batch:2']);
  assert.deepEqual(calls, ['first', 'batch:2', 'batch:5']);
});

test('lost local Telegram dispatch acknowledgement clears only its own unsent guard', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const { body: lease } = await prepare(id, 0, attempt);
  const batch = env.DB.batch.bind(env.DB);
  t.mock.method(env.DB, 'batch', async statements => {
    const result = await batch(statements);
    if (statements[0].sql.startsWith('UPDATE telegram_channel_permits')) throw new Error('admission acknowledgement lost');
    return result;
  }, { times: 1 });
  const reply = await send(id, 0, lease.ticket, attempt);
  assert.equal(reply.status, 503);
  assert.equal(reply.body.code, 'TG_PART_RETRY');
  assert.equal(telegram.stats.sendDocumentCalls, 0);
  t.mock.timers.tick(3200);
  const next = await prepare(id, 0, attempt);
  assert.equal(next.body.state, 'send');
  assert.equal((await send(id, 0, next.body.ticket, attempt)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('Telegram fence unavailable before dispatch: source can retry with no Telegram write', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const lease = await prepare(id, 0, attempt);
  const normal = env.DB.prepare.bind(env.DB);
  let rejectFence = true;
  t.mock.method(env.DB, 'prepare', sql => {
    if (rejectFence && sql.includes('INSERT INTO telegram_upload_guards(guard_key,lease_token,outcome,retain_until)')) {
      rejectFence = false;
      throw new Error('fixture D1 refused to arm');
    }
    return normal(sql);
  });
  const first = await send(id, 0, lease.body.ticket, attempt);
  assert.equal(first.status, 503);
  assert.equal(first.body.code, 'TG_PART_RETRY');
  assert.equal(telegram.stats.sendDocumentCalls, 0);
  t.mock.timers.tick(3201);
  const next = await prepare(id, 0, attempt);
  assert.equal(next.body.state, 'send');
  assert.equal((await send(id, 0, next.body.ticket, attempt)).status, 200);
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});

test('Telegram active send fence cannot be reclaimed via browser pause or elapsed channel lease', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const grant = await prepare(id, 0, attempt);
  let release, started;
  const hold = new Promise(resolve => { release = resolve; });
  const sending = new Promise(resolve => { started = resolve; });
  const localUpstream = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const affirmative = await localUpstream(...args);
    started(); await hold; return affirmative;
  }, { times: 1 });
  const upload = send(id, 0, grant.body.ticket, attempt);
  await sending;
  try {
    // A request arriving after dispatch must see the live sender. Even if D1
    // loses the duplicate's acknowledgement, it cannot clear the winner's guard.
    const duplicate = await send(id, 0, grant.body.ticket, attempt);
    assert.equal(duplicate.status, 503);
    assert.equal(duplicate.body.code, 'TG_TASK_BUSY');
    const batch = env.DB.batch.bind(env.DB);
    t.mock.method(env.DB, 'batch', async statements => {
      await batch(statements);
      throw new Error('duplicate acknowledgement lost');
    }, { times: 1 });
    assert.equal((await send(id, 0, grant.body.ticket, attempt)).body.code, 'TG_PART_RETRY');
    const retry = () => lifecycleRequest(env, 'prepare', preparePost, {
      uploadId: id, chunkIndex: 0, attemptId: crypto.randomUUID(), size: MB, sha256: sha256(new Uint8Array(MB)),
      abortedAttempt: { attemptId: attempt, chunkIndex: 0, allowSending: true },
    });
    assert.equal((await retry()).body.state, 'wait');
    t.mock.timers.tick(270_001);
    assert.equal((await retry()).body.code, 'TG_RESULT_UNKNOWN');
  } finally { release(); }
  // Fenced receipt can't commit after lease expiry, and can't unlock the witness.
  assert.equal((await upload).body.code, 'TG_RESULT_UNKNOWN');
  assert.equal((await prepare(id, 0, crypto.randomUUID())).body.code, 'TG_RESULT_UNKNOWN');
  assert.equal(telegram.stats.sendDocumentCalls, 1);
});


test('Telegram verified 4xx rejection may retry after correction, not after contradictory upstream responses', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const grant = await prepare(id, 0, attempt);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error_code: 400, description: 'invalid argument' }, { status: 400 }), { times: 1 });
  const response = await send(id, 0, grant.body.ticket, attempt);
  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'TG_PART_FAILED');
  assert.equal(telegram.stats.sendDocumentCalls, 0);
  t.mock.timers.tick(3201);
  const second = await prepare(id, 0, attempt);
  assert.equal(second.body.state, 'send');
  assert.equal((await send(id, 0, second.body.ticket, attempt)).status, 200);

  const next = await prepare(id, 1, attempt);
  assert.equal(next.body.state, 'send');
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: false, error_code: 400, result: { message_id: 999 },
  }, { status: 400 }), { times: 1 });
  assert.equal((await send(id, 1, next.body.ticket, attempt)).body.code, 'TG_RESULT_UNKNOWN');
  assert.equal((await prepare(id, 1, crypto.randomUUID())).body.code, 'TG_RESULT_UNKNOWN');
  const { keys } = await env.img_url.list({ prefix: 'tg-upload-cleanup:message:' });
  assert.equal(keys.length, 0, 'contradictory reply must not authorize deleting a message');
  assert.equal((await prepare(id, 0, crypto.randomUUID())).body.reused, true, 'prior trusted receipt remains replayable');
});

test('Telegram orphan cleanup only unlocks the matching send after exact message deletion is confirmed', async t => {
  const { env, telegram, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const lease = await prepare(id, 0, attempt);
  const localUpstream = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const ok = await localUpstream(...args);
    const malformed = await ok.json();
    malformed.result.document.file_size += 1;
    return Response.json(malformed);
  }, { times: 1 });
  assert.equal((await send(id, 0, lease.body.ticket, attempt)).body.code, 'TG_RESULT_UNKNOWN');
  assert.equal((await prepare(id, 0, attempt)).body.code, 'TG_RESULT_UNKNOWN');
  const { sweepTelegramUploads } = await import('../functions/utils/telegram-upload-state.js');
  t.mock.timers.tick(121_000);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ok: false, description: 'no permission'}, { status: 403 }), { times: 1 });
  await sweepTelegramUploads(env);
  assert.equal((await prepare(id, 0, attempt)).body.code, 'TG_RESULT_UNKNOWN');
  t.mock.timers.tick(61_000);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, result: false }), { times: 1 });
  await sweepTelegramUploads(env);
  assert.equal((await prepare(id, 0, attempt)).body.code, 'TG_RESULT_UNKNOWN', 'malformed delete receipt is not proof of absence');
  t.mock.timers.tick(61_000);
  await sweepTelegramUploads(env);
  assert.equal(telegram.deletedMsgIds.length, 1);
  const next = await prepare(id, 0, attempt);
  assert.equal(next.body.state, 'send');
  assert.equal((await send(id, 0, next.body.ticket, attempt)).status, 200);
});

test('Telegram expiry sweeper retains unknown send evidence; expiry does not imply a successful cancel', async t => {
  const { env, begin, prepare, send } = localPermitFixture(t);
  const id = await begin(), attempt = crypto.randomUUID();
  const lease = await prepare(id, 0, attempt);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('mock reply lost'); }, { times: 1 });
  assert.equal((await send(id, 0, lease.body.ticket, attempt)).body.code, 'TG_RESULT_UNKNOWN');
  const expires = await env.DB.prepare('SELECT expires_at FROM telegram_upload_sessions WHERE upload_id=?').bind(id).first('expires_at');
  t.mock.timers.tick(Math.max(0, expires * 1000 - Date.now()) + 61_000);
  const { readTelegramUploadOutcome, sweepTelegramUploads } = await import('../functions/utils/telegram-upload-state.js');
  await sweepTelegramUploads(env);
  assert.equal(await readTelegramUploadOutcome(env, id), null);
  assert.ok(await env.DB.prepare('SELECT 1 FROM telegram_upload_sessions WHERE upload_id=?').bind(id).first());
  assert.equal((await lifecycleRequest(env, 'abort', abortPost, { uploadId: id })).body.code, 'TG_RESULT_UNKNOWN');
});


let tinyManifestFixtureNumber=0;

// Tiny single-part files can still select the ordinary v2 virtual Telegram
// plan. Use migrated SQLite with the same returning/batch semantics as the
// route suite, mandatory operational bindings, real Basic authentication,
// actual prepare permits and a synthetic provider (never a real send).
async function tinyOperationalManifestFixture(t,{mode='on',signed=false,unknown=false}={}){
  const {onRequest:site}=await import('../functions/_middleware.js');
  const sqlite=openMigratedDb(),db=createMockD1(sqlite),kv=createMockKV();
  resetSchemaCache();
  t.after(()=>sqlite.close());
  const n=++tinyManifestFixtureNumber,marker='tiny-manifest-fixture-'+n;
  sqlite.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES(1,?,?)').run(marker,Date.now());
  await kv.put('config:d1-authority',JSON.stringify({databaseId:marker,activatedAt:Date.now()}));
  const env={img_url:kv,DB:db,BASIC_USER:'admin',BASIC_PASS:'pass123',KV_LEGACY_WRITE:'false',
    CUSTOM_BOT_API_URL:'https://telegram-fixture.invalid',TG_BOT_TOKEN:'fixture-only',TG_CHAT_ID:'fixture-chat',
    TG_UPLOAD_NOTIFY:'false',TELEGRAM_METADATA_MODE:mode,TELEGRAM_LINK_MODE:signed?'signed':'plain',
    FILE_URL_SECRET:'local-synthetic-fixture'};
  const tg=createMockTelegramServer();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(new URL(url).hostname,'telegram-fixture.invalid');
    const reply=await tg.mockFetch(url,options);
    if(unknown&&String(url).endsWith('/sendDocument')){
      const payload=await reply.json();
      assert.ok(payload.result.document.file_id,'the synthetic provider really stored the bytes');
      // Simulate an otherwise successful provider response missing its file ID,
      // not permission to discard the already dispatched original operation.
      delete payload.result.document.file_id;
      return Response.json(payload);
    }
    return reply;
  });
  const payload=new TextEncoder().encode('local tiny virtual Telegram multipart');
  const hash=sha256(payload);
  const plan={fileName:'tiny.bin',fileSize:payload.length,chunkSize:MB,totalChunks:1,
    storageMode:'telegram',fileType:'application/octet-stream',folderPath:'docs',fileId:'sha256-sample-v1-'+hash,uploadProtocol:2};
  async function post(path,handler,body,{query='',headers={}}={}){
    const request=authedRequest('https://vault.test/api/chunked-upload/'+path+query,{
      method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':`203.0.113.${170+n}`,...headers},
      body:body instanceof Uint8Array?body:JSON.stringify(body),
    });
    const ctx=makeContext(request,env);
    ctx.next=()=>handler(ctx);
    const response=await site(ctx);
    await ctx.flush();
    return {status:response.status,headers:response.headers,body:await response.json()};
  }
  const begin=(extra={})=>post('init',initPost,{...plan,...extra});
  const prepare=(uploadId,attempt=crypto.randomUUID())=>post('prepare',preparePost,
    {uploadId,chunkIndex:0,attemptId:attempt,size:payload.length,sha256:hash});
  async function send(uploadId){
    const attempt=crypto.randomUUID(),offered=await prepare(uploadId,attempt);
    assert.equal(offered.status,200,JSON.stringify(offered.body));
    assert.equal(offered.body.state,'send');
    return post('chunk',chunkPostRaw,payload,{query:'?uploadId='+uploadId+'&chunkIndex=0',headers:{
      'Content-Type':'application/octet-stream','Content-Length':String(payload.length),'X-Upload-Permit':offered.body.ticket,
      'X-Chunk-SHA256':hash,'X-Telegram-Upload-Attempt':attempt,
    }});
  }
  const complete=uploadId=>post('complete',completePostRaw,{uploadId,partChecksums:[hash]});
  const abort=uploadId=>post('abort',abortPost,{uploadId});
  const count=table=>sqlite.prepare('SELECT count(*) n FROM '+table).get().n;
  const parts=uploadId=>sqlite.prepare('SELECT * FROM upload_parts WHERE upload_id=? ORDER BY chunk_index').all(uploadId);
  const sessions=()=>sqlite.prepare('SELECT upload_id,next_index FROM telegram_upload_sessions ORDER BY upload_id').all();
  const rows=()=>sqlite.prepare('SELECT * FROM files WHERE is_folder=0 ORDER BY kv_key').all();
  return {env,sqlite,kv,tg,payload,hash,begin,prepare,send,complete,abort,count,parts,sessions,rows};
}

test('new tiny virtual Telegram plans require persistent metadata even with signed links',async t=>{
  for(const [signed,remote] of [[false,false],[true,false],[false,true],[true,true]]) await t.test(`signed=${signed}, remote=${remote}`,async t=>{
    const f=await tinyOperationalManifestFixture(t,{mode:'off',signed});
    const before=[...f.kv.store.keys()],beforeWrites=[...f.kv.putKeys];
    const result=await f.begin({firstAttemptId:crypto.randomUUID(),
      ...(remote?{rangeSource:{url:'https://origin.example/tiny.bin',validator:'"tiny-fixture-source"'}}:{})});
    assert.equal(result.status,409,JSON.stringify(result.body));
    assert.equal(result.headers.get('Cache-Control'),'no-store');
    assert.equal(result.body.code,'TELEGRAM_METADATA_REQUIRED');
    assert.equal(result.body.retryable,false);
    assert.equal(f.tg.stats.sendDocumentCalls,0);
    assert.equal(f.count('telegram_upload_sessions'),0);
    assert.equal(f.count('telegram_channel_permits'),0);
    assert.equal(f.count('upload_parts'),0);
    assert.equal(f.rows().length,0);
    assert.deepEqual([...f.kv.store.keys()],before,'no new task, resume map or cleanup journal');
    assert.deepEqual(f.kv.putKeys,beforeWrites,'no task/quota/permit KV write');
  });
});

test('old tiny Telegram task retains its actual part and completes the original ID after restoring metadata',async t=>{
  const f=await tinyOperationalManifestFixture(t);
  const plan=await f.begin();
  assert.equal(plan.status,200,JSON.stringify(plan.body));
  assert.equal(plan.body.telegramChunked,true);
  const id=plan.body.uploadId;
  const part=await f.send(id);
  assert.equal(part.status,200,JSON.stringify(part.body));
  assert.equal(part.body.success,true);
  assert.equal(f.tg.stats.sendDocumentCalls,1);
  assert.deepEqual([...f.tg.files.values()][0].bytes,f.payload);
  const saved=f.parts(id);
  assert.equal(saved.length,1);
  f.env.TELEGRAM_METADATA_MODE='off';
  // A lookup of the existing contract, not permission to start another task.
  const resumed=await f.begin({uploadId:id});
  assert.equal(resumed.status,200,JSON.stringify(resumed.body));
  assert.equal(resumed.body.uploadId,id);
  assert.equal(resumed.body.resumed,true);
  assert.deepEqual(resumed.body.uploadedChunks,[0]);
  assert.equal(resumed.body.parts[0].etag,part.body.etag);
  const confirmed=await f.prepare(id);
  assert.equal(confirmed.status,200);
  assert.equal(confirmed.body.state,'confirmed');
  assert.equal(confirmed.body.reused,true);
  assert.equal(confirmed.body.etag,part.body.etag);
  const fresh=await f.begin({uploadId:id,resume:false});
  assert.equal(fresh.status,409,'a new plan cannot replace the old confirmed part while metadata is disabled');
  assert.equal(fresh.body.code,'TELEGRAM_METADATA_REQUIRED');
  assert.deepEqual(f.parts(id),saved);
  assert.deepEqual(f.sessions().map(r=>r.upload_id),[id]);
  const blocked=await f.complete(id);
  assert.equal(blocked.status,409);
  assert.equal(blocked.body.code,'TELEGRAM_METADATA_REQUIRED');
  assert.deepEqual(f.parts(id),saved);
  assert.equal(f.rows().length,0);
  assert.equal(f.tg.stats.sendDocumentCalls,1);
  assert.deepEqual(f.sessions().map(r=>r.upload_id),[id]);
  // Restore the original configured manifest requirement. Completion uses
  // the confirmed receipt, not another upload or another Telegram send.
  f.env.TELEGRAM_METADATA_MODE='on';
  const done=await f.complete(id);
  assert.equal(done.status,200,JSON.stringify(done.body));
  assert.equal(f.rows().length,1);
  const row=f.rows()[0],metadata=JSON.parse(row.storage_extra);
  assert.equal(row.kv_key,done.body.src.slice('/file/'.length));
  assert.equal(row.file_size,f.payload.length);
  assert.equal(metadata.telegramChunks.length,1);
  assert.equal(metadata.telegramChunks[0].size,f.payload.length);
  assert.equal(metadata.telegramChunks[0].fileId,[...f.tg.files.keys()][0]);
  assert.equal(f.tg.stats.sendDocumentCalls,1);
  assert.equal(f.parts(id).length,0);
  assert.equal(f.sessions().length,0);
  f.env.TELEGRAM_METADATA_MODE='off';
  const recovered=await f.begin({uploadId:id,recoverCompleted:true,resumeOnly:true});
  assert.equal(recovered.status,200,JSON.stringify(recovered.body));
  assert.equal(recovered.body.completed,true);
  assert.deepEqual(recovered.body.result,done.body);
  const replay=await f.complete(id);
  assert.equal(replay.status,200);
  assert.deepEqual(replay.body,done.body);
  const abort=await f.abort(id);
  assert.equal(abort.status,200);
  assert.equal(abort.body.alreadyCompleted,true);
  assert.equal(f.tg.deletedMsgIds.length,0);
  assert.equal(f.tg.stats.sendDocumentCalls,1);
});

test('explicit cancellation of a known old virtual task remains available with metadata off',async t=>{
  const f=await tinyOperationalManifestFixture(t);
  const plan=await f.begin();
  assert.equal(plan.status,200);
  const id=plan.body.uploadId;
  const part=await f.send(id);
  assert.equal(part.status,200);
  const msgId=[...f.tg.files.values()][0].msgId;
  f.env.TELEGRAM_METADATA_MODE='off';
  // Direct, user-authorized cancellation of the original synthetic task only.
  const removed=await f.abort(id);
  assert.equal(removed.status,200,JSON.stringify(removed.body));
  assert.equal(removed.body.ok,true);
  assert.equal(removed.body.cleanupPending,false);
  assert.equal(removed.body.deletedTelegramChunks,1);
  assert.deepEqual(f.tg.deletedMsgIds,[msgId]);
  assert.equal(f.tg.stats.sendDocumentCalls,1);
  assert.equal(f.parts(id).length,0);
  assert.equal(f.sessions().length,0);
  assert.equal(f.rows().length,0);
});

test('metadata-off new-plan rejection never supersedes an old unconfirmed Telegram send',async t=>{
  const f=await tinyOperationalManifestFixture(t,{unknown:true});
  const plan=await f.begin();
  assert.equal(plan.status,200);
  const id=plan.body.uploadId;
  const part=await f.send(id);
  assert.equal(part.status,409);
  assert.equal(part.body.code,'TG_RESULT_UNKNOWN');
  assert.equal(f.tg.stats.sendDocumentCalls,1);
  assert.equal(f.tg.files.size,1);
  f.env.TELEGRAM_METADATA_MODE='off';
  for(const extra of [{uploadId:id},{uploadId:id,resume:false},{uploadId:id,resumeOnly:true}]){
    const resumed=await f.begin(extra);
    assert.equal(resumed.status,409,JSON.stringify(resumed.body));
    assert.equal(resumed.body.code,'TG_RESULT_UNKNOWN');
    assert.equal(resumed.body.uploadId,id);
  }
  const cancelled=await f.abort(id);
  assert.equal(cancelled.status,409);
  assert.equal(cancelled.body.code,'TG_RESULT_UNKNOWN');
  assert.equal(f.tg.stats.sendDocumentCalls,1);
  assert.equal(f.tg.deletedMsgIds.length,0);
  assert.deepEqual(f.sessions().map(r=>r.upload_id),[id]);
  assert.equal(f.rows().length,0);
});

test('metadata-off resumeOnly miss retains unknown original-task response instead of starting a new virtual plan',async t=>{
  const f=await tinyOperationalManifestFixture(t,{mode:'off'});
  const result=await f.begin({uploadId:'74'+crypto.randomUUID().replaceAll('-',''),resumeOnly:true});
  assert.equal(result.status,409);
  assert.equal(result.body.code,'UPLOAD_RESULT_UNKNOWN');
  assert.equal(f.sessions().length,0);
  assert.equal(f.count('telegram_channel_permits'),0);
  assert.equal(f.tg.stats.sendDocumentCalls,0);
});
