// @ts-check
import { abortUnmergedR2, findR2Publication, isFencedR2Id, matchesR2TaskObject, unavailableR2Publication } from '../r2-publication.js';
import { chunkTaskExpiration, deletePartStates, listUploadedParts } from '../chunk-state.js';
import { computeExpectedChunkSize } from '../upload-task.js';
import { r2PartReceiptOptions, r2ReceiptUnavailable } from '../r2-upload-part.js';
import { classifyR2Error, retryR2Op } from '../r2-retry.js';
import { chunkSha256, chunkStreamSha256 } from '../upload-integrity.js';
import { isD1Enabled } from '../metadata-d1.js';
import { contentChangedResponse, jsonResponse, verifyPartReceipts } from './contract.js';
import { removePendingMultipart } from './cleanup.js';

// 【修复 P1-5】R2 head 校验重试配置
const R2_HEAD_MAX_RETRIES = 3;
const R2_HEAD_RETRY_BASE_DELAY_MS = 300;

/** @typedef {import('../core-contracts.js').R2FileLocator} R2FileLocator */
/** @typedef {import('../r2-publication.js').R2ObjectHead} R2ObjectHead */
/** @typedef {import('../chunk-state.js').PartReceipt} PartReceipt */
/** @typedef {Pick<PartReceipt, 'partNumber'|'etag'>} NativePart */
/** @typedef {import('./contract.js').PreparedPublication<R2FileLocator> & {storedMetadata: import('../metadata-d1.js').FileMetadata|null|undefined, r2Completed: true}} PreparedR2 */
/** @typedef {Omit<import('../r2-publication.js').R2PublicationTask, 'r2Multipart'> & {
 *   r2Multipart?: {key: string, uploadId: string}, uploadedParts?: PartReceipt[], completionPhase?: string, r2PartReceiptStore?: 'd1'
 * }} R2Task */
/** @typedef {R2Task & {r2Multipart: {key: string, uploadId: string}}} LocatedTask */
/** @typedef {import('./contract.js').PreparationJob<R2Task>} R2Job */
/** @typedef {NonNullable<ReturnType<typeof chunkTaskExpiration>>} TaskExpiry */
/** @typedef {{head: (key: string) => Promise<R2ObjectHead|null>,
 *   resumeMultipartUpload: (key: string, id: string) => {complete: (parts: NativePart[]) => Promise<R2ObjectHead|void>, abort: () => Promise<void>},
 *   get: (key: string, options: {range: {offset: number, length: number}, onlyIf?: {etagMatches: string}}) => Promise<{body?: ReadableStream<Uint8Array>, arrayBuffer(): Promise<ArrayBuffer>}|null>
 * }} CompletionBucket */
/** @typedef {{R2_BUCKET?: CompletionBucket, DB?: unknown, img_url: import('./cleanup.js').CompletionCleanupKv & {put: (key: string, value: string, expiry: TaskExpiry) => Promise<unknown>}}} R2Bindings */

// A known object_ready phase never completes the multipart again. Keep the
// rollback descriptor visible to the route as soon as an object is recognized.
/**
 * @param {R2Bindings} env
 * @param {R2Job} job
 * @param {{parts?: unknown}|null} body Untrusted client suggestions never override persisted proofs.
 * @param {{file: {type: 'r2', key: string}|null, metadataKey: string|null}} rollback
 * @returns {Promise<Response|PreparedR2>}
 */
export async function prepareR2Publication(env, job, body, rollback) {
  const { uploadId, taskData, totalChunks, expectedChecksums, completionSha256 } = job;
  if (isFencedR2Id(uploadId) && isD1Enabled(env)) return unavailableR2Publication();
  if (!env.R2_BUCKET) {
    return jsonResponse({ error: 'R2 未配置，无法完成上传' }, 500);
  }
  if (!hasMultipartLocator(taskData)) {
    return jsonResponse(
      { error: 'R2 multipart 任务信息不完整，无法完成合并' },
      500
    );
  }

  // ---- 相位判定：object_ready 表示对象已合并，重入时跳过 complete ----
  // 上一轮已在 mp.complete() 成功后把相位写回任务 KV；此后无论 head
  // 校验还是元数据写入失败，重试都不应再次调用 mp.complete()
  // （uploadId 已失效，二次调用必然抛错并误触发 abort）。
  const completionPhase = taskData.completionPhase || 'uploading';
  let recoveringPublication = completionPhase === 'object_ready';
  let verifiedR2Object = null;
  let verifiedParts;
  /** @type {PartReceipt[]|undefined} */
  let storedParts;
  if (completionPhase !== 'object_ready') {
    try {
      const options = await r2PartReceiptOptions(env, taskData);
      if (expectedChecksums || options.requireD1) {
        storedParts = await listUploadedParts(env, uploadId, { ...options, mergeKv: Boolean(expectedChecksums), strict: true, totalChunks });
      }
    } catch { return r2ReceiptUnavailable('complete'); }
    if (taskData.r2PartReceiptStore === 'd1') {
      // The client's ETags are only hints: a new pinned task requires the
      // server's complete receipts even for clients without a checksum list.
      const byNumber = new Map((storedParts || []).map(part => [part.partNumber, part]));
      const missingChunks = [];
      for (let i = 0; i < totalChunks; i++) {
        if (byNumber.get(i + 1)?.size !== computeExpectedChunkSize(taskData, i, totalChunks, Number(taskData.fileSize))) missingChunks.push(i);
      }
      if (missingChunks.length) return jsonResponse({ error: '部分分片尚未确认，请重试原任务的缺失分片。', code: 'CHUNKS_INCOMPLETE', missingChunks, retryable: true }, 409);
      verifiedParts = storedParts;
    }
    if (expectedChecksums) {
      const verification = verifyPartReceipts(storedParts || [], expectedChecksums);
      if (verification.response) return verification.response;
      verifiedParts = verification.parts;
    }
  }
  if (completionPhase === 'object_ready') {
    if (expectedChecksums && taskData.completionSha256 !== completionSha256) return contentChangedResponse();
    rollback.file = {
      type: 'r2',
      key: taskData.r2Multipart.key,
    };
    console.log(`Complete: resume from object_ready phase for uploadId=${uploadId}`);
  } else {
    const parts = await resolveR2Parts(env, job, body, verifiedParts, storedParts);
    if (parts instanceof Response) return parts;
    const merged = await completeR2Parts(env, job, parts);
    if (merged instanceof Response) return merged;
    verifiedR2Object = merged.object;
    recoveringPublication = merged.recovered;
    rollback.file = {
      type: 'r2',
      key: taskData.r2Multipart.key,
    };
    if (expectedChecksums) taskData.completionSha256 = completionSha256;
    if (verifiedR2Object?.etag) taskData.r2ObjectEtag = verifiedR2Object.etag;
    await persistTaskPhase(env, uploadId, taskData, 'object_ready').catch(
      (e) => console.warn('persistTaskPhase(object_ready) failed:', e)
    );
  }

  const head = await verifyR2Head(env, taskData, expectedChecksums, completionPhase, verifiedR2Object);
  if (head instanceof Response) return head;
  if (head.etag) taskData.r2ObjectEtag = head.etag;
  const metadataKey = `r2:${taskData.r2Multipart.key}`;
  rollback.metadataKey = metadataKey;
  let storedMetadata = null;
  if (recoveringPublication) {
    const published = await findR2Publication(env, taskData, completionSha256);
    if (published.conflict) {
      return r2ConflictResponse();
    }
    storedMetadata = published.metadata;
  }
  return {
    responseFileKey: metadataKey, metadataKey, extraMetadata: { r2Key: taskData.r2Multipart.key },
    storedMetadata, r2Completed: true,
  };
}

/** @param {R2Task} task @returns {task is LocatedTask} */
function hasMultipartLocator(task) {
  return Boolean(task.r2Multipart && task.r2Multipart.key && task.r2Multipart.uploadId);
}

// Fill a short client list from persisted receipts before validating its shape.
async function resolveR2Parts(env, { uploadId, taskData, totalChunks }, body, verifiedParts, storedParts) {
  let rawParts = verifiedParts || (
    Array.isArray(body?.parts) && body.parts.length
      ? body.parts
      : Array.isArray(taskData.uploadedParts)
        ? taskData.uploadedParts
        : []);

  if (rawParts.length < totalChunks) {
    const serverParts = storedParts ?? await listUploadedParts(env, uploadId);
    if (serverParts.length) {
      rawParts = mergeParts(serverParts, rawParts);
      console.log(
        `Complete: merged ${serverParts.length} server-side part(s) for uploadId=${uploadId}`
      );
    }
  }

  const parts = rawParts
    .filter(
      (p) =>
        p &&
        Number.isInteger(p.partNumber) &&
        p.partNumber > 0 &&
        typeof p.etag === 'string' &&
        p.etag.length > 0
    )
    .map((p) => ({ partNumber: p.partNumber, etag: p.etag }))
    .sort((a, b) => a.partNumber - b.partNumber);

  const uniquePartNumbers = new Set(parts.map((p) => p.partNumber));
  if (parts.length !== totalChunks || uniquePartNumbers.size !== totalChunks) {
    return jsonResponse(
      {
        error:
          `分片信息不完整或重复：预期 ${totalChunks} 个，` +
          `实际有效 ${parts.length} 个，去重后 ${uniquePartNumbers.size} 个`,
      },
      400
    );
  }

  for (let i = 1; i <= totalChunks; i++) {
    if (!uniquePartNumbers.has(i)) {
      return jsonResponse({ error: `缺少 partNumber ${i}` }, 400);
    }
  }
  return parts;
}

async function completeR2Parts(env, { uploadId, ownerId, taskData, totalChunks, fileSizeNum, expectedChecksums }, parts) {
  let verifiedR2Object = null;
  let recoveringPublication = false;
  const mp = env.R2_BUCKET.resumeMultipartUpload(
    taskData.r2Multipart.key,
    taskData.r2Multipart.uploadId
  );

  // ---- 执行 complete ----
  try {
    const object = await mp.complete(parts);
    // Workers R2 resolves complete() with persisted object metadata.
    // Older adapters/incomplete metadata and conflicting sizes still
    // require an authoritative head; an exception always recovers by head.
    if (object?.key === taskData.r2Multipart.key &&
        Number.isSafeInteger(object.size) && object.size === fileSizeNum &&
        typeof object.etag === 'string' && object.etag.trim()) verifiedR2Object = object;
  } catch (err) {
    console.error('R2 multipart complete error:', err);

    let headObj = null;
    let headErr = null;
    try {
      headObj = await retryR2Op(
        () => env.R2_BUCKET.head(taskData.r2Multipart.key),
        { maxAttempts: 2, baseDelayMs: 200, maxDelayMs: 800 }
      );
    } catch (e) {
      headErr = e;
    }

    if (headErr) {
      console.error(
        'R2 head after complete error failed, preserving task for retry:',
        headErr
      );
      return jsonResponse(
        {
          error: `R2 合并结果暂无法确认，请稍后重试: ${err.message || err}`,
          code: 'R2_COMPLETE_RETRY',
        },
        503
      );
    }

    if (matchesR2TaskObject(headObj, taskData)) {
      if (expectedChecksums) {
        try {
          if (!await verifyRecoveredR2Object(env.R2_BUCKET, taskData, expectedChecksums, headObj.etag)) {
            return contentChangedResponse();
          }
        } catch {
          return jsonResponse({ error: 'R2 合并结果暂无法校验', code: 'R2_COMPLETE_RETRY', retryable: true }, 503);
        }
      }
      console.warn(
        `Complete: mp.complete threw but object exists with matching size, ` +
          `treating as merged (uploadId=${uploadId})`
      );
      verifiedR2Object = headObj;
      recoveringPublication = true;
    } else if (headObj) {
      // This may be a replacement under the same key. Never delete,
      // abort or publish something that cannot be tied to this session.
      return r2ConflictResponse();
    } else {
      const errKind = classifyR2Error(err);
      // 瞬态 R2 合并失败且对象尚不存在：不贸然 abort（保留已传好的全部分片，客户端重试 complete 即可）
      if (errKind === 'transient') {
        console.warn(
          `Complete transient failure with no object yet, preserving parts for retry (uploadId=${uploadId})`
        );
        return jsonResponse(
          {
            error: `R2 合并暂时失败，请稍后重试: ${err.message || err}`,
            code: 'R2_COMPLETE_RETRY',
          },
          503
        );
      }
      // Even after a definitive multipart error, another isolate may
      // have completed between the HEAD and our cleanup. Reconcile again.
      try {
        const { retained } = await abortUnmergedR2(env.R2_BUCKET, taskData.r2Multipart.key, taskData.r2Multipart.uploadId);
        if (retained) return r2ConflictResponse();
        await Promise.allSettled([
          removePendingMultipart(env, ownerId, uploadId),
          deletePartStates(env, uploadId, totalChunks),
        ]);
      } catch (abortErr) {
        console.warn('R2 multipart cleanup unconfirmed:', abortErr?.message);
        if (errKind !== 'expired' || classifyR2Error(abortErr) !== 'expired') return r2ConflictResponse();
      }
      return jsonResponse(
        {
          error: `R2 合并失败: ${err.message || err}`,
          code: errKind === 'expired' ? 'R2_UPLOAD_EXPIRED' : 'R2_COMPLETE_FAILED',
        },
        errKind === 'expired' ? 404 : 500
      );
    }
  }
  return { object: verifiedR2Object, recovered: recoveringPublication };
}

async function verifyR2Head(env, taskData, expectedChecksums, completionPhase, verifiedR2Object) {
  let headObj = verifiedR2Object;
  let headErr = null;
  if (!headObj) {
    try {
      headObj = await retryR2Op(
        () => env.R2_BUCKET.head(taskData.r2Multipart.key),
        {
          maxAttempts: R2_HEAD_MAX_RETRIES,
          baseDelayMs: R2_HEAD_RETRY_BASE_DELAY_MS,
          maxDelayMs: 1800,
          onRetry: (err, attempt, delayMs) => {
            console.warn(
              `R2 head retry ${attempt}/${R2_HEAD_MAX_RETRIES} (wait=${delayMs}ms):`,
              err?.message || err
            );
          },
        }
      );
    } catch (err) {
      headErr = err;
    }
  }

  if (headErr) {
    console.error(
      'R2 head failed after retries, preserving object for retry:',
      headErr
    );
    return jsonResponse(
      {
        error: `R2 校验暂时失败，请稍后重试: ${headErr.message || headErr}`,
        code: 'R2_HEAD_RETRY',
      },
      503
    );
  }

  if (!headObj || !matchesR2TaskObject(headObj, taskData)) return r2ConflictResponse();
  // An old object_ready task may predate storing ETag. Check its actual
  // bytes on this legacy recovery path, not on the ordinary success path.
  if (completionPhase === 'object_ready' && expectedChecksums && !taskData.r2ObjectEtag &&
      !await verifyRecoveredR2Object(env.R2_BUCKET, taskData, expectedChecksums, headObj.etag)) {
    return r2ConflictResponse();
  }
  return headObj;
}

/**
 * @param {CompletionBucket} bucket
 * @param {LocatedTask & {chunkSize: number, fileSize: number}} task
 * @param {string[]} expected
 * @param {string|undefined} etag
 * @returns {Promise<boolean>}
 */
async function verifyRecoveredR2Object(bucket, task, expected, etag) {
  // R2 may complete a request whose response was lost. A size-only HEAD
  // cannot identify which candidate won; verify the object only on this path.
  for (let i = 0; i < expected.length; i++) {
    const offset = i * task.chunkSize;
    const length = Math.min(task.chunkSize, task.fileSize - offset);
    const part = await bucket.get(task.r2Multipart.key, {
      range: { offset, length },
      ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
    });
    if (!part?.body) return false;
    const actual = typeof (/** @type {Crypto & {DigestStream?: unknown}} */ (crypto)).DigestStream === 'function'
      ? await chunkStreamSha256(part.body)
      : await chunkSha256(await part.arrayBuffer());
    if (actual !== expected[i]) return false;
  }
  return true;
}

function r2ConflictResponse() {
  return jsonResponse({ error: '目标对象或文件登记与当前任务不一致；已保留恢复凭据，请先核对原文件。', code: 'UPLOAD_RESULT_UNKNOWN', retryable: false }, 409);
}

/**
 * 合并两份 part 清单，按 partNumber 去重。
 *
 * 服务端持久化的 etag 优先 —— 它是 R2 / Telegram 真实返回值的落库记录，
 * 比前端传来的更可信（前端可能带着过期快照）。
 *
 * @param {Array<{partNumber:number, etag:string, size?:number}>} authoritative 优先采信
 * @param {Array<{partNumber:number, etag:string, size?:number}>} supplement 仅补充缺失项
 */
function mergeParts(authoritative, supplement) {
  const merged = [];
  const seen = new Set();

  const take = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || !Number.isInteger(item?.partNumber)) continue;
      if (typeof item.etag !== 'string' || !item.etag) continue;
      if (seen.has(item.partNumber)) continue;
      seen.add(item.partNumber);
      const sizeNum = Number(item.size);
      merged.push({
        partNumber: item.partNumber,
        etag: item.etag,
        ...(Number.isInteger(sizeNum) && sizeNum > 0 ? { size: sizeNum } : {}),
      });
    }
  };

  take(authoritative);
  take(supplement);

  return merged.sort((a, b) => a.partNumber - b.partNumber);
}

/**
 * 把完成相位写回任务 KV（uploading → object_ready）。
 *
 * 保留任务原有到期时间，避免完成重试延长 R2 任务寿命。
 * 写失败由调用方兜底：重入时回到 complete-错误分支的 head 判定，
 * 不会造成数据损坏，只是多一次探测。
 */
async function persistTaskPhase(env, uploadId, taskData, phase) {
  if (!env?.img_url || !uploadId) return;
  await env.img_url.put(
    `upload:${uploadId}`,
    JSON.stringify({ ...taskData, completionPhase: phase }),
    chunkTaskExpiration(taskData)
  );
}
