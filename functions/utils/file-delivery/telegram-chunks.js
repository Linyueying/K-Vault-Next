// @ts-check
// Bounded Telegram manifest reads, first-slice negotiation, zero-copy delivery and cancellation.
import { parseByteLength } from '../download-length.js';
import { CHUNK_SIZE_TELEGRAM } from '../chunk-limits.js';
import { buildTelegramFileUrl, readTelegramManifest } from '../telegram.js';
import { matchesIfRange, parseSimpleRange, rangeNotSatisfiableResponse } from './conditions.js';
import { background, readDownloadRay } from './context.js';
import {
  addResponseHeaders,
  errorResponse,
  getMimeType,
  headOnlyResponse,
  isHeadRequest,
} from './responses.js';
import {
  TG_CHUNK_PATH_CACHE_OPTS,
  TG_CHUNK_STREAM_PATH_OPTS,
  isTelegramSubrequestLimit,
  parseTelegramDownloadRetryAfter,
  resolveTelegramFilePathDetailed,
  telegramDownloadBudgetError,
} from './telegram-origin.js';

// Ordinary page requests stay on the single-part passthrough path.
export const TG_DOWNLOAD_MAX_CHUNKS = 1;
const TG_DOWNLOAD_MAX_ORIGIN_PER_MULTI_CHUNK = 6;
const TG_DOWNLOAD_MAX_ORIGIN_PER_SINGLE_CHUNK = 8;
// Only the explicitly negotiated HTTP attachment can span parts. Multi-part
// reads skip the path cache and charge getFile, GET and retries to this budget.
const TG_ATTACHMENT_MAX_CHUNKS = Math.floor(48 / TG_DOWNLOAD_MAX_ORIGIN_PER_MULTI_CHUNK);

/**
 * Keep the entire attachment within the Workers Free subrequest budget, even
 * if all parts exhaust their retries. Full manifest validation still runs on read.
 * @param {unknown} parts
 * @returns {boolean}
 */
export function fitsTelegramAttachment(parts) {
  return Array.isArray(parts) && parts.length > TG_DOWNLOAD_MAX_CHUNKS && parts.length <= TG_ATTACHMENT_MAX_CHUNKS;
}

function canWarmPath(context) {
  const { request } = context;
  const site = request.headers.get('Sec-Fetch-Site');
  return typeof context.waitUntil === 'function' && !request.signal?.aborted &&
    (site === null || site === 'same-origin') && new URL(request.url).pathname.startsWith('/file/');
}

/**
 * 通用超时保护。流读取与 `reader.cancel()` 都没有 AbortSignal 参数，超时后
 * 迟到的结果仍需要善后（例如取消未消费的 body），因此保留 `onLate` 回调。
 */
async function withTimeout(promise, ms, onLate) {
  let timer;
  let expired = false;
  try {
    return await Promise.race([
      promise.then((value) => {
        if (expired) onLate?.(value);
        return value;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error('operation timeout'));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 打开单个 Telegram 分片的指定字节切片，支持 file_path 刷新、临时故障退避、429 透传与本地精准切片。
 *
 * 官方端点使用完整分片 GET。本地代理可选精确 Range。
 */
async function openTelegramChunkSlice(
  env,
  context,
  item,
  resumeOffset = 0,
  options,
  budget
) {
  const reqStart = item.sliceStart + resumeOffset;
  const reqEnd = item.sliceEnd;
  const needBytes = item.sliceLen - resumeOffset;
  if (needBytes <= 0) {
    return { ok: false, status: 500, error: 'Invalid chunk slice range' };
  }

  const multiChunk = options.multiChunk;
  const signal = options.signal;
  const cancelled = { ok: false, status: 499, phase: 'cancelled', error: 'Download cancelled' };
  if (signal?.aborted) return cancelled;
  const pathCacheOpts = {
    ...(multiChunk ? TG_CHUNK_STREAM_PATH_OPTS : TG_CHUNK_PATH_CACHE_OPTS),
    cacheRateLimit: true,
    budget,
  };

  // getFile may have other waiters. Only the byte fetch belongs to this
  // request, so leave shared path resolution alive when a reader disconnects.
  const pathStarted = Date.now();
  const resolved = await resolveTelegramFilePathDetailed(env, item.fileId, context, pathCacheOpts);
  context.__kvTgPathMs = Date.now() - pathStarted;
  if (signal?.aborted) return cancelled;
  if (!resolved.ok) return { ...resolved, phase: 'getFile' };
  let filePath = resolved.path;

  const openStarted = Date.now();
  const HEADER_TIMEOUT_MS = 25 * 1000;
  let useRange = !budget.rangeUnsupported && env.TG_FILE_RANGE === '1' &&
    (reqStart > 0 || needBytes < item.chunkSize);
  const doFetch = async (targetPath) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HEADER_TIMEOUT_MS);
    try {
      return await fetch(buildTelegramFileUrl(env, targetPath), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'Accept-Encoding': 'identity', ...(useRange ? { Range: `bytes=${reqStart}-${reqEnd}` } : {}) },
        cf: { cacheTtl: 0, cacheEverything: false },
        signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let resp;
  let upstreamStart = 0;
  let upstreamEnd = item.chunkSize - 1;
  let transientFailures = 0;
  const maxTransientFailures = multiChunk ? 2 : 3;
  const failed = (status, upstreamStatus, detail, retryAfter = 0) => ({
    ok: false, status, upstreamStatus, retryAfter, phase: 'open',
    error: `Telegram chunk ${item.chunkIndex}: ${detail}`,
  });

  while (true) {
    if (signal?.aborted) return cancelled;
    if (!budget.take()) return telegramDownloadBudgetError();
    let detail = 'upstream connection failed';
    try {
      resp = await doFetch(filePath);
    } catch (error) {
      if (isTelegramSubrequestLimit(error)) return telegramDownloadBudgetError(true);
      if (error?.name === 'AbortError') detail = 'upstream header timeout';
      resp = null;
    }
    if (signal?.aborted) {
      resp?.body?.cancel().catch(() => {});
      return cancelled;
    }

    const status = resp?.status || 0;
    const length = parseByteLength(resp?.headers.get('Content-Length'));
    const encoding = resp?.headers.get('Content-Encoding');
    const identity = !encoding || encoding.toLowerCase() === 'identity';
    if (status === 206 && resp.body && identity) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(resp.headers.get('Content-Range') || '');
      if (match && Number(match[3]) === item.chunkSize && Number(match[1]) <= reqStart &&
          Number(match[2]) >= reqEnd && Number(match[2]) < item.chunkSize &&
          (length === null || length === Number(match[2]) - Number(match[1]) + 1)) {
        upstreamStart = Number(match[1]);
        upstreamEnd = Number(match[2]);
        break;
      }
    }
    if (status === 200 && resp.body && identity && (length === null || length === item.chunkSize)) break;

    const retryAfter = parseTelegramDownloadRetryAfter(resp?.headers.get('Retry-After'));
    await resp?.body?.cancel().catch(() => {});
    if (signal?.aborted) return cancelled;
    if (status === 429) return failed(429, status, 'rate limited', retryAfter);

    if (useRange && [200, 206, 400, 416, 501, 502].includes(status)) {
      budget.rangeUnsupported = true;
      useRange = false;
      continue;
    }

    if ([400, 404, 410].includes(status) && !budget.pathRefreshed) {
      budget.pathRefreshed = true;
      const refreshed = await resolveTelegramFilePathDetailed(env, item.fileId, context, {
        ...pathCacheOpts, failedPath: filePath,
      });
      if (!refreshed.ok) return { ...refreshed, phase: 'getFile' };
      filePath = refreshed.path;
      continue;
    }

    if (status >= 400 && status < 500 && status !== 408) {
      return failed(status, status, `upstream HTTP ${status}`);
    }

    transientFailures += 1;
    if (transientFailures >= maxTransientFailures) {
      return failed(503, status, status ? `invalid or unavailable upstream response (HTTP ${status})` : detail, 2);
    }
    await new Promise((resolve) => setTimeout(resolve, 180 * transientFailures + Math.random() * 120));
  }

  context.__kvTgOpenMs = Date.now() - openStarted;
  return {
    ok: true,
    response: resp,
    skipBytes: reqStart - upstreamStart,
    needBytes,
    retried: transientFailures > 0 || budget.pathRefreshed || budget.rangeUnsupported,
    passthrough: upstreamStart === reqStart && upstreamEnd === reqEnd,
  };
}

/**
 * Telegram 虚拟分片对象的流式拼接与跨分片原生 HTTP Range 下载器。
 *
 * 特性：
 * - HEAD 零上游请求，直接由清单返回精确 Content-Length、Accept-Ranges 与分片对齐头
 * - 完整支持 Range（区间 / 开放尾部 / 后缀）+ If-Range 校验 + 416
 * - 常规请求只处理一个分片（TG_DOWNLOAD_MAX_CHUNKS = 1）：整片请求直接透传上游
 *   响应体，字节不经过 JS 堆；只有首尾需要裁切时才用 subarray 过滤（零拷贝视图）
 * - 开放式 Range 在单片末尾截断，返回真实区间的 206，客户端按 Content-Range 续传
 * - 单片 Range 请求走 L1 + Edge Cache (caches.default, 45min, 0 KV 写)
 * - Android 系统下载器的 HTTP 附件按序输出，首片在发头前打开，消费时只提前打开相邻一片。
 */
export async function handleChunkedTelegramFile(context, fileId, record, env) {
  const { request } = context;
  const metadata = record?.metadata || {};
  const fileName = metadata.fileName || fileId;
  const mimeType = metadata.collectTelegram?'application/octet-stream':getMimeType(fileName);

  const downloadId = crypto.randomUUID();
  let originRequests = 0;
  const reportFailure = (stage, failure, item = null, sentBytes = 0) => {
    const source = new URL(request.url).searchParams.get('downloadSource');
    const entry = ['home', 'share', 'admin'].includes(source) ? source : 'direct';
    console.warn('Telegram chunked download failed', {
      downloadId,
      ray: readDownloadRay(request),
      entry,
      stage,
      method: isHeadRequest(request) ? 'HEAD' : 'GET',
      range: rangeStart === null ? null : [rangeStart, rangeEnd],
      chunkIndex: item?.chunkIndex ?? null,
      sentBytes,
      status: failure.status ?? null,
      upstreamStatus: failure.upstreamStatus ?? null,
      retryAfter: failure.retryAfter ?? null,
      originRequests,
      chunkOriginRequests: item?.budget.used ?? 0,
      subrequestLimit: Boolean(failure.subrequestLimit),
      phase: failure.phase ?? stage,
    });
  };
  let rangeStart = null;
  let rangeEnd = null;
  const failureResponse = (stage, failure, item, extraHeaders) => {
    if (failure.phase === 'cancelled') return new Response(null, { status: failure.status });
    reportFailure(stage, failure, item);
    return errorResponse(`${failure.error} (ID: ${downloadId})`, failure.status, {
      'X-KVault-Download-Id': downloadId,
      'Retry-After': failure.retryAfter || null,
      ...extraHeaders,
    });
  };

  let manifest;
  try {
    manifest = readTelegramManifest(metadata);
  } catch {
    return failureResponse('manifest', { status: 500, error: 'Invalid Telegram chunk manifest' });
  }
  const { chunks, totalSize } = manifest;
  // Only the /file route can set this after checking access, opt-in and version.
  const attachment = context.__kvTelegramAttachment === true;
  const maxSpan = attachment ? TG_ATTACHMENT_MAX_CHUNKS : TG_DOWNLOAD_MAX_CHUNKS;

  const nominalChunkSize = chunks[0].size;
  const uniformChunks = chunks.every((chunk, index) =>
    index === chunks.length - 1 ? chunk.size <= nominalChunkSize : chunk.size === nominalChunkSize
  );

  const attachChunkedHeaders = (targetHeaders) => {
    targetHeaders.set('X-KVault-Storage', 'telegram-chunked');
    targetHeaders.set('X-KVault-Max-Chunk-Span', String(maxSpan));
    if (attachment) {
      targetHeaders.set('X-KVault-Telegram-Attachment', '1');
      targetHeaders.set('Content-Type', 'application/octet-stream');
      targetHeaders.set('Cache-Control', 'private, no-store');
    }
    if (uniformChunks) targetHeaders.set('X-KVault-Chunk-Size', String(nominalChunkSize));
  };

  // An explicit start may overlap path resolution with HEAD delivery. Only
  // opt-in deployments warm siblings, never more than the initial three lanes.
  if (isHeadRequest(request)) {
    const headResp = headOnlyResponse(fileName, mimeType, totalSize);
    attachChunkedHeaders(headResp.headers);
    if (env.TG_DOWNLOAD_PATH_PREFETCH === '1') headResp.headers.set('X-KVault-Path-Prefetch', '1');
    if (!uniformChunks) {
      headResp.headers.set('X-KVault-Chunk-Lengths', chunks.map((chunk) => chunk.size).join(','));
    }
    if (request.headers.get('X-KVault-Download-Start') === '1' && !request.headers.has('Range') && canWarmPath(context)) {
      const width = request.headers.get('X-KVault-Path-Prefetch');
      const lanes = env.TG_DOWNLOAD_PATH_PREFETCH === '1' && totalSize > CHUNK_SIZE_TELEGRAM &&
        /^[23]$/.test(width) ? Number(width) : 1;
      for (const chunk of chunks.slice(0, lanes)) {
        const warmContext = { request, waitUntil: task => context.waitUntil(task) };
        background(context, resolveTelegramFilePathDetailed(env, chunk.fileId, warmContext, {
          ...TG_CHUNK_PATH_CACHE_OPTS, prefetch: true,
          budget: { take: () => !request.signal?.aborted },
        }));
      }
    }
    return headResp;
  }

  const rangeHeader = request.headers.get('Range');
  const ifRangeOk = matchesIfRange(
    request.headers.get('If-Range'),
    context.__kvEntityTag,
    context.__kvLastModifiedMs
  );
  if (attachment && rangeHeader && !ifRangeOk) return errorResponse('File version changed', 412);

  rangeStart = 0;
  rangeEnd = totalSize - 1;
  let isPartial = false;

  if (rangeHeader && ifRangeOk) {
    const parsed = parseSimpleRange(rangeHeader, totalSize);
    if (parsed) {
      if (parsed.unsatisfiable) {
        return rangeNotSatisfiableResponse(totalSize);
      }
      rangeStart = parsed.start;
      rangeEnd = parsed.end;
      isPartial = true;
    } else {
      // 不支持的或无法解析的 Range。
      return rangeNotSatisfiableResponse(totalSize);
    }
  }

  // 只挑选与目标字节区间重叠的最小分片集合
  /** @type {{fileId:string,chunkIndex:number,chunkSize:number,sliceStart:number,sliceEnd:number,sliceLen:number,
   *   budget?:{used:number,pathRefreshed:boolean,rangeUnsupported:boolean,take():boolean}}[]} */
  const plan = [];
  let maxRangeEnd = null;
  for (const chunk of chunks) {
    if (chunk.end < rangeStart) continue;
    if (chunk.offset > rangeEnd) break;
    if (plan.length === maxSpan) {
      if (isPartial) {
        rangeEnd = maxRangeEnd;
        break;
      }
      const versionChanged = Boolean(rangeHeader && !ifRangeOk);
      return failureResponse('before_headers', {
        phase: versionChanged ? 'version_changed' : 'range_span',
        status: versionChanged ? 412 : 422,
        error: versionChanged ? 'File version changed; probe the file again'
          : 'Telegram download requires bounded Range requests; use the page downloader',
      }, null, {
        'Accept-Ranges': 'bytes',
        'X-KVault-Max-Chunk-Span': TG_DOWNLOAD_MAX_CHUNKS,
        'X-KVault-Max-Range-End': maxRangeEnd,
        'X-KVault-Download-Error': versionChanged ? 'version-changed' : 'range-required',
      });
    }
    maxRangeEnd = chunk.end;
    const sliceStart = Math.max(0, rangeStart - chunk.offset);
    const sliceEnd = Math.min(chunk.size - 1, rangeEnd - chunk.offset);
    plan.push({
      fileId: chunk.fileId,
      chunkIndex: chunk.i,
      chunkSize: chunk.size,
      sliceStart,
      sliceEnd,
      sliceLen: sliceEnd - sliceStart + 1,
    });
  }

  if (plan.length === 0) {
    return rangeNotSatisfiableResponse(totalSize);
  }

  const responseLength = rangeEnd - rangeStart + 1;
  const isMultiChunkPlan = plan.length > 1;
  for (const item of plan) {
    item.budget = {
      used: 0,
      pathRefreshed: false,
      rangeUnsupported: false,
      take() {
        const max = isMultiChunkPlan ? TG_DOWNLOAD_MAX_ORIGIN_PER_MULTI_CHUNK : TG_DOWNLOAD_MAX_ORIGIN_PER_SINGLE_CHUNK;
        if (this.used >= max) return false;
        this.used += 1;
        originRequests += 1;
        return true;
      },
    };
  }
  // Cancelling a response reader does not necessarily abort request.signal.
  // Only byte GETs belong to this stream. Shared getFile lookups can finish.
  const lifetime = isMultiChunkPlan ? new AbortController() : null;
  const openOpts = { multiChunk: isMultiChunkPlan, signal: lifetime && request.signal
    ? AbortSignal.any([lifetime.signal, request.signal]) : lifetime?.signal || request.signal };
  const openSlice = async (item, offset, prime = false) => {
    try {
      const opened = await openTelegramChunkSlice(env, context, item, offset, openOpts, item.budget);
      if (!prime || !opened.ok) return opened;
      // Some origins send headers well before the first byte. Read exactly
      // once and let upstream backpressure hold the rest until handoff.
      const reader = opened.response.body.getReader();
      const firstRead = reader.read();
      firstRead.catch(() => {}); // Observed by pull(), possibly after an earlier part retries.
      return { ...opened, reader, firstRead };
    } catch (error) {
      if (isTelegramSubrequestLimit(error)) return telegramDownloadBudgetError(true);
      return { ok: false, status: 503, retryAfter: 2, phase: 'open', error: 'Telegram chunk open failed' };
    }
  };
  // Open the first slice before sending headers so its error can be returned to the client.
  const firstSlice = await openSlice(plan[0], 0);
  if (!firstSlice.ok) return failureResponse('before_headers', firstSlice, plan[0]);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType);
  attachChunkedHeaders(headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('X-KVault-Download-Id', downloadId);
  headers.set('X-KVault-Tg-Open-Requests', String(originRequests));
  headers.set('Content-Length', String(responseLength));
  if (isPartial) {
    headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
  }

  if (!isMultiChunkPlan && firstSlice.passthrough) {
    const current = plan[0];
    // Only accept a small relative distance. The authorized manifest owns the
    // file ID, never the caller. Old single-lane clients still send "1".
    const distance = request.headers.get('X-KVault-Path-Prefetch');
    const next = /^[1-6]$/.test(distance) && chunks[current.chunkIndex + Number(distance)];
    if (env.TG_DOWNLOAD_PATH_PREFETCH === '1' && isPartial && next && !firstSlice.retried &&
        current.sliceLen === current.chunkSize && current.budget.used <= 2 && canWarmPath(context)) {
      // Resolve one manifest-owned path after opening the current body. Never fetch speculative bytes.
      const openRequests = originRequests;
      const warmContext = { request, waitUntil: task => context.waitUntil(task) };
      background(context, resolveTelegramFilePathDetailed(env, next.fileId, warmContext, {
        ...TG_CHUNK_PATH_CACHE_OPTS, prefetch: true,
        budget: { take: () => !request.signal?.aborted && current.budget.take() },
      }).then(result => {
        console.info('Telegram download path prefetch', {
          downloadId, originRequests: originRequests - openRequests, status: result.ok ? 200 : result.status,
        });
      }));
    }
    context.__kvTelegramPassthrough = true;
    return new Response(firstSlice.response.body, { status: isPartial ? 206 : 200, headers });
  }

  let planIdx = 0;
  let emittedForSlice = 0;
  let sliceAttempt = 0;
  const maxSliceAttempts = isMultiChunkPlan ? 3 : 4;
  let activeReader = null;
  let ahead = null;
  let skipRemaining = 0;
  let preOpenedFirst = firstSlice;
  let sentBytes = 0;
  let cancelled = false;

  const discard = async (r) => {
    if (r) {
      try {
        await withTimeout(r.cancel(), 1000);
      } catch {
        // ignore cancel errors
      }
    }
  };
  const releaseReader = () => {
    const r = activeReader;
    activeReader = null;
    return discard(r);
  };
  let onDisconnect;
  const detach = () => {
    if (onDisconnect) request.signal.removeEventListener('abort', onDisconnect);
  };
  const stop = () => {
    cancelled = true;
    detach();
    lifetime?.abort();
    // Do not wait for shared path resolution or for a late GET to settle.
    if (ahead) {
      ahead.opening.then(opened => discard(opened.reader));
      ahead = null;
    }
    const first = preOpenedFirst;
    preOpenedFirst = null;
    return Promise.all([releaseReader(), discard(first?.response?.body)]);
  };

  const stream = new ReadableStream({
    start(controller) {
      if (!lifetime || !request.signal) return;
      onDisconnect = () => {
        controller.error(new Error('Download cancelled'));
        void stop();
      };
      if (request.signal.aborted) onDisconnect();
      else request.signal.addEventListener('abort', onDisconnect, { once: true });
    },
    async pull(controller) {
      try {
        while (!cancelled) {
          if (planIdx >= plan.length) {
            detach();
            controller.close();
            return;
          }

          const item = plan[planIdx];

          let firstRead;
          if (!activeReader) {
            // Retrying the current part must not consume its neighbour.
            const prepared = ahead?.index === planIdx ? ahead.opening : null;
            const opened = preOpenedFirst || await (prepared || openSlice(item, emittedForSlice));
            preOpenedFirst = null;
            if (cancelled) {
              if (!prepared) void discard(opened.response?.body);
              return;
            }
            if (prepared) ahead = null;
            if (!opened.ok) throw opened;
            skipRemaining = opened.skipBytes;
            activeReader = opened.reader || opened.response.body.getReader();
            firstRead = opened.firstRead;
          }

          let readResult;
          try {
            // 单次读超时保护：上游卡住时不能让 pull() 永远挂着。
            readResult = await withTimeout(firstRead || activeReader.read(), 25000);
          } catch (readErr) {
            if (cancelled) return;
            await releaseReader();
            sliceAttempt += 1;
            if (sliceAttempt >= maxSliceAttempts || isTelegramSubrequestLimit(readErr)) {
              throw { phase: 'body_read', subrequestLimit: isTelegramSubrequestLimit(readErr) };
            }
            await new Promise((r) => setTimeout(r, Math.min(1000, 200 * sliceAttempt)));
            continue;
          }

          if (cancelled) return;
          const { done, value } = readResult;
          if (done) {
            await releaseReader();
            if (emittedForSlice < item.sliceLen) {
              sliceAttempt += 1;
              if (sliceAttempt >= maxSliceAttempts) {
                throw { phase: 'truncated_body' };
              }
              await new Promise((r) => setTimeout(r, Math.min(1000, 200 * sliceAttempt)));
              continue;
            }
            planIdx += 1;
            emittedForSlice = 0;
            sliceAttempt = 0;
            continue;
          }

          if (!value || value.byteLength === 0) continue;

          let view = value instanceof Uint8Array ? value : new Uint8Array(value);

          if (skipRemaining > 0) {
            if (view.byteLength <= skipRemaining) {
              skipRemaining -= view.byteLength;
              continue;
            }
            view = view.subarray(skipRemaining);
            skipRemaining = 0;
          }

          const needNow = item.sliceLen - emittedForSlice;
          if (view.byteLength > needNow) {
            view = view.subarray(0, needNow);
          }

          if (view.byteLength > 0) {
            controller.enqueue(view);
            emittedForSlice += view.byteLength;
            sentBytes += view.byteLength;

            if (!ahead && planIdx + 1 < plan.length) {
              ahead = { index: planIdx + 1, opening: openSlice(plan[planIdx + 1], 0, true) };
            }
            if (emittedForSlice >= item.sliceLen) {
              // Do not serialize the next read behind a slow cancel acknowledgement.
              const released = releaseReader();
              if (!isMultiChunkPlan) await released;
              planIdx += 1;
              emittedForSlice = 0;
              sliceAttempt = 0;
            }
            return;
          }
        }
      } catch (err) {
        if (!cancelled) {
          reportFailure('after_headers', err, plan[planIdx], sentBytes);
          controller.error(new Error(`Telegram download interrupted (ID: ${downloadId})`));
          await stop();
        }
      }
    },
    async cancel() {
      await stop();
    },
  }, isMultiChunkPlan ? { highWaterMark: 0 } : undefined);

  return new Response(stream, {
    status: isPartial ? 206 : 200,
    headers,
  });
}
