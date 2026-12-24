// @ts-check
// R2 native metadata, bounded reads and transient retries. Only called after route access checks.
import { parseByteLength } from '../download-length.js';
import { classifyR2Error, retryR2Op } from '../r2-retry.js';
import {
  deriveLastModifiedMs,
  matchesIfRange,
  parseSimpleRange,
  rangeNotSatisfiableResponse,
} from './conditions.js';
import { addResponseHeaders, errorResponse, getMimeType, isHeadRequest } from './responses.js';

/** @typedef {import('../metadata-d1.js').FileMetadata} FileMetadata */
/** @typedef {import('../core-contracts.js').LegacyFileLookup<FileMetadata>} MetadataLookup */
/** @typedef {{offset: number, length?: number}|{suffix: number}} BucketRange */
/** @typedef {{size: number, uploaded?: Date|string|null}} ObjectHead */
/** @typedef {MetadataLookup & {R2_BUCKET?: {head: (key: string) => Promise<ObjectHead|null>,
 *   get: (key: string, options?: {range: BucketRange}) => Promise<(ObjectHead & {body: ReadableStream<Uint8Array<ArrayBuffer>>})|null>}}} R2ReadEnv */
/** @typedef {import('../core-contracts.js').FileDeliveryAdapter<R2ReadEnv, FileMetadata>} R2Reader */

const R2_READ_RETRY_OPTS = { maxAttempts: 3, baseDelayMs: 120, maxDelayMs: 800 };

function isR2RangeError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  if (status === 416) return true;
  const msg = String(error?.message || error || '');
  return /range\s*not\s*satisfiable|invalid\s*range|offset.*exceed|416/i.test(msg);
}

/** @param {Parameters<R2Reader>[0]} context @param {string} r2Key @param {Parameters<R2Reader>[2]} [record] @returns {ReturnType<R2Reader>} */
export async function handleR2File(context, r2Key, record = null) {
  const { request, env } = context;

  if (!env.R2_BUCKET) {
    return errorResponse('R2 storage not configured', 500);
  }

  if (!record?.metadata) {
    record = await getR2RecordFromKV(env, r2Key);
  }

  if (!record?.metadata) {
    return errorResponse('File not found', 404);
  }

  const fileName = record.metadata.fileName || r2Key;
  const mimeType = getMimeType(fileName);

  try {
    // HEAD 无论是否携带 Range 都只走 R2 head()（不拉对象体），带瞬态重试。
    if (isHeadRequest(request)) {
      const meta = await retryR2Op(() => env.R2_BUCKET.head(r2Key), R2_READ_RETRY_OPTS);
      if (!meta) return errorResponse('File not found in R2', 404);

      if (!context.__kvLastModifiedMs) {
        const modMs = deriveLastModifiedMs(record.metadata, meta);
        if (modMs > 0) context.__kvLastModifiedMs = modMs;
      }

      const headHeaders = new Headers();
      addResponseHeaders(headHeaders, fileName, mimeType);
      headHeaders.set('Content-Length', String(meta.size));
      return new Response(null, { status: 200, headers: headHeaders });
    }

    const rangeHeader = request.headers.get('Range');
    const ifRangeOk = matchesIfRange(
      request.headers.get('If-Range'),
      context.__kvEntityTag,
      context.__kvLastModifiedMs
    );

    let object = null;
    let responseStatus = 200;
    let contentLength = null;
    let contentRange = null;

    if (rangeHeader && ifRangeOk) {
      const parsedRaw = parseSimpleRange(rangeHeader, null);
      if (parsedRaw) {
        const rawKnown = parseByteLength(record.metadata.fileSize);
        const knownSize = rawKnown && rawKnown > 0 ? rawKnown : null;
        const obviousBad =
          (parsedRaw.start !== null && parsedRaw.end !== null && parsedRaw.start > parsedRaw.end) ||
          (knownSize !== null && parsedRaw.start !== null && parsedRaw.start >= knownSize);

        let effectiveSize = knownSize;
        if (obviousBad) {
          // 疑似越界：用 head 核对真实对象大小后再判 416，防止陈旧元数据误拒
          const head = await retryR2Op(() => env.R2_BUCKET.head(r2Key), R2_READ_RETRY_OPTS);
          if (!head) return errorResponse('File not found in R2', 404);
          effectiveSize = parseByteLength(head.size) ?? 0;
          const checked = parseSimpleRange(rangeHeader, effectiveSize);
          if (!checked || checked.unsatisfiable) {
            return rangeNotSatisfiableResponse(effectiveSize);
          }
        }

        // 单 RTT 原生 R2 Range 读取：跳过前置 head()，直接带 range 调 R2_BUCKET.get()
        /** @param {number|null} sizeHint @returns {BucketRange} */
        const buildR2Range = (sizeHint) => {
          if (parsedRaw.start === null) {
            if (sizeHint !== null && sizeHint > 0) {
              const s = Math.max(sizeHint - parsedRaw.end, 0);
              return { offset: s, length: sizeHint - s };
            }
            return { suffix: parsedRaw.end };
          }
          if (parsedRaw.end !== null) {
            const clampedEnd = sizeHint !== null && sizeHint > 0
              ? Math.min(parsedRaw.end, sizeHint - 1)
              : parsedRaw.end;
            return { offset: parsedRaw.start, length: Math.max(1, clampedEnd - parsedRaw.start + 1) };
          }
          return sizeHint !== null && sizeHint > 0
            ? { offset: parsedRaw.start, length: Math.max(1, sizeHint - parsedRaw.start) }
            : { offset: parsedRaw.start };
        };

        try {
          object = await retryR2Op(
            () => env.R2_BUCKET.get(r2Key, { range: buildR2Range(effectiveSize) }),
            R2_READ_RETRY_OPTS
          );
        } catch (rangeErr) {
          if (!isR2RangeError(rangeErr)) throw rangeErr;
          const head = await retryR2Op(() => env.R2_BUCKET.head(r2Key), R2_READ_RETRY_OPTS);
          if (!head) return errorResponse('File not found in R2', 404);
          return rangeNotSatisfiableResponse(parseByteLength(head.size) ?? 0);
        }

        if (!object) return errorResponse('File not found in R2', 404);

        const actualSize = parseByteLength(object.size) ?? effectiveSize;
        if (actualSize !== null) {
          const resolved = parseSimpleRange(rangeHeader, actualSize);
          if (!resolved || resolved.unsatisfiable) {
            if (object.body && typeof object.body.cancel === 'function') {
              object.body.cancel().catch(() => {});
            }
            return rangeNotSatisfiableResponse(actualSize);
          }

          // 若元数据 fileSize 陈旧导致实际返回区间与目标区间不一致，自动按真实大小重取一次保证字节精确
          const needsRefetch =
            effectiveSize !== null &&
            effectiveSize !== actualSize &&
            (parsedRaw.start === null || parsedRaw.end === null || parsedRaw.end >= effectiveSize);
          if (needsRefetch) {
            if (object.body && typeof object.body.cancel === 'function') {
              object.body.cancel().catch(() => {});
            }
            object = await retryR2Op(
              () =>
                env.R2_BUCKET.get(r2Key, {
                  range: { offset: resolved.start, length: resolved.end - resolved.start + 1 },
                }),
              R2_READ_RETRY_OPTS
            );
            if (!object) return errorResponse('File not found in R2', 404);
          }

          responseStatus = 206;
          contentLength = resolved.end - resolved.start + 1;
          contentRange = `bytes ${resolved.start}-${resolved.end}/${actualSize}`;
        }
      }
    }

    if (!object) {
      object = await retryR2Op(() => env.R2_BUCKET.get(r2Key), R2_READ_RETRY_OPTS);
    }

    if (!object) {
      return errorResponse('File not found in R2', 404);
    }

    if (!context.__kvLastModifiedMs) {
      const modMs = deriveLastModifiedMs(record.metadata, object);
      if (modMs > 0) context.__kvLastModifiedMs = modMs;
    }

    const headers = new Headers();
    addResponseHeaders(headers, fileName, mimeType);
    const length = parseByteLength(contentLength ?? object.size);
    if (length !== null) headers.set('Content-Length', String(length));
    if (contentRange) headers.set('Content-Range', contentRange);

    return new Response(object.body, {
      status: responseStatus,
      headers,
    });
  } catch (error) {
    if (classifyR2Error(error) === 'transient') {
      console.warn('R2 read transient failure after retries:', error?.message || error);
      return errorResponse('R2 暂时不可用，请稍后重试', 503, { 'Retry-After': '1' });
    }
    throw error;
  }
}

/** @param {MetadataLookup} env @param {string} r2Key @returns {Promise<{metadata: FileMetadata|null}|null>} */
async function getR2RecordFromKV(env, r2Key) {
  if (!env.img_url) return null;

  const candidateKeys = r2Key.startsWith('r2:') ? [r2Key, r2Key.slice(3)] : [`r2:${r2Key}`, r2Key];
  const probed = await Promise.all(
    candidateKeys.map((key) => env.img_url.getWithMetadata(key).catch(() => null))
  );
  return probed.find((record) => record?.metadata) || null;
}
