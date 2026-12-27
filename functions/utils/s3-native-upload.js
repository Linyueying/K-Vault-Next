// @ts-check
import { createS3Client } from './s3client.js';
import { listUploadedParts, recordUploadedPart } from './chunk-state.js';
import { chunkSha256, isChunkSha256, isSampledUpload } from './upload-integrity.js';
import { MAX_PART_SIZE_S3_NATIVE } from './chunk-limits.js';
import { safeNativeS3Path, supportsNativeS3, s3ProviderScope } from './s3-native-plan.js';
import { resolveSharedFile } from './share-options.js';

/**
 * S3 原生分片任务在本模块读到的字段（调用方传完整任务，只列这里读的）。
 * @typedef {object} S3NativeTask
 * @property {string} [uploadId]
 * @property {string} [storageMode]
 * @property {string} [chunkBackend]
 * @property {string} [folderPath]
 * @property {string} [extension]
 * @property {number} [chunkSize]
 * @property {number} [fileSize]
 * @property {number} [totalChunks]
 * @property {{key: string, uploadId: string, extension: string, target: string}} [s3Multipart]
 */

/**
 * 分片回执（listMultipartParts / listUploadedParts 共用的最小形状）。
 * size 只有 listUploadedParts 在 > 0 时才带（老 KV 记录可能没有）；缺失时
 * matchingReceipts 按“回执与远端不一致”处理，不会误匹配。
 * @typedef {object} S3PartReceipt
 * @property {number} partNumber
 * @property {string | null} etag
 * @property {number} [size]
 * @property {string} [sha256]
 */

/**
 * 已合并对象的头信息（headMultipartObject 的返回）。
 * @typedef {object} S3ObjectHead
 * @property {string | null} taskId
 * @property {number} length
 * @property {string | null} etag
 * @property {string | null} versionId
 */

/**
 * @typedef {object} S3NativeMultipartHandle
 * @property {ReturnType<typeof createS3Client>} client
 * @property {string} key
 * @property {string} remoteId
 */

/**
 * @param {string} id
 * @returns {boolean}
 */
export const isS3NativeId = id => /^53[a-f0-9]{32}$/.test(id || '');
/**
 * @param {string} id
 * @returns {string}
 */
export const s3NativeTaskKey = id => `s3-native-upload:${id}`;
/**
 * @param {S3NativeTask | null | undefined} task
 * @returns {boolean}
 */
export const isS3NativeTask = task => task?.storageMode === 's3' && task.chunkBackend === 's3-native' &&
  isS3NativeId(task.uploadId);

/**
 * @param {string} [folder]
 * @returns {boolean}
 */
const folderSafe = folder => !folder || safeNativeS3Path(folder, 900);
/** @typedef {{key: string, versionId: string|null, recovered?: true, response?: never} |
 * {response: Response, key?: never, versionId?: never, recovered?: never}} S3Finalization */
/**
 * @type {(...args: import('./core-contracts.js').NativeS3Problem) => Response}
 */
const protocolError = (code, status, message) => Response.json({ code, retryable: status === 503, error: message }, {
  status, ...(status === 503 ? { headers: { 'Retry-After': '1' } } : {}),
});

/**
 * @param {any} env - Pages 运行时绑定
 * @param {{folderPath?: string, fileId?: unknown, rangeSource?: unknown}} options
 * @returns {boolean}
 */
export function eligibleS3NativeTask(env, { folderPath, fileId, rangeSource }) {
  return supportsNativeS3(env) && isSampledUpload(fileId) && rangeSource === undefined &&
    // Leave space for the generated name, extension and s3: metadata key even
    // on KV-only deployments (512-byte KV key). In-flight older keys stay readable.
    (!folderPath || safeNativeS3Path(folderPath, 384));
}

/**
 * @param {string} taskId
 * @param {string | undefined} folderPath
 * @param {string} extension
 * @returns {string}
 */
function taskObjectKey(taskId, folderPath, extension) {
  return (folderPath ? folderPath + '/' : '') + `s3_${taskId}.${extension}`;
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} taskId
 * @param {string | undefined} folderPath
 * @param {string} extension
 * @param {unknown} fileType
 * @returns {Promise<{key: string, uploadId: string, target: string, extension: string}>}
 */
export async function createNativeS3Multipart(env, taskId, folderPath, extension, fileType) {
  const scope = s3ProviderScope(env);
  if (!scope || !isS3NativeId(taskId) || !folderSafe(folderPath) || !/^[a-z0-9]{1,80}$/.test(extension)) {
    throw new Error('S3 multipart task configuration unavailable');
  }
  const key = taskObjectKey(taskId, folderPath, extension);
  // No provider details or credentials are sent to the browser.
  const target = await chunkSha256(new TextEncoder().encode(scope));
  const contentType = typeof fileType === 'string' && /^[\x20-\x7e]{1,256}$/.test(fileType)
    ? fileType : 'application/octet-stream';
  const uploadId = await createS3Client(env).createMultipart(key, taskId, contentType);
  // 上面的守卫已保证 uploadId 为非空字符串（非法时抛错）；经转换告诉 tsc。
  return { key, uploadId: /** @type {string} */ (uploadId), target, extension };
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {S3NativeTask} task
 * @returns {Promise<S3NativeMultipartHandle>}
 */
async function openNativeMultipart(env, task) {
  const { s3Multipart: scope, uploadId, folderPath } = task || {};
  const target = s3ProviderScope(env);
  if (!target || !isS3NativeTask(task) || !scope?.uploadId || !folderSafe(folderPath) ||
      !/^[a-z0-9]{1,80}$/.test(scope.extension) || scope.key !== taskObjectKey(uploadId, folderPath, scope.extension) ||
      scope.target !== await chunkSha256(new TextEncoder().encode(target))) {
    throw new Error('S3 multipart task provider scope changed');
  }
  return { client: createS3Client(env), key: scope.key, remoteId: scope.uploadId };
}

/**
 * @param {S3NativeTask} task
 * @param {number} number - 分片序号（从 1 开始）
 * @returns {number}
 */
function expectedPartSize(task, number) {
  return Math.min(task.chunkSize, task.fileSize - (number - 1) * task.chunkSize);
}

/**
 * @param {{request: Request, env: any}} context
 * @param {S3NativeTask} task
 * @param {number} index - 分片下标（从 0 开始）
 * @param {number} size
 * @param {string} sha256
 * @param {{phase?: (name: string) => void}} [timing]
 * @returns {Promise<Response>}
 */
export async function sendNativeS3Part(context, task, index, size, sha256, timing) {
  const { request, env } = context;
  // FixedLengthStream 是 workerd 全局，TS 5.9 的 DOM lib 未声明；经 globalThis
  // 读同一全局，调用不变（第 1–2 批做法）。
  if (!isChunkSha256(sha256) || !request.body || size <= 0 || size > MAX_PART_SIZE_S3_NATIVE ||
      size !== expectedPartSize(task, index + 1) || typeof /** @type {any} */ (globalThis).FixedLengthStream !== 'function') {
    return protocolError('S3_PART_INVALID', 400, 'S3 分片大小或校验值无效');
  }
  const abort = new AbortController();
  try {
    const { client, key, remoteId } = await openNativeMultipart(env, task);
    const fixed = new (/** @type {any} */ (globalThis).FixedLengthStream)(size);
    const number = index + 1;
    timing?.phase('storage');
    const [etag] = await Promise.all([
      client.uploadMultipartPart(key, remoteId, number, fixed.readable, size, sha256, abort.signal),
      request.body.pipeTo(fixed.writable, { signal: abort.signal }),
    ]);
    timing?.phase('receipt');
    const part = { partNumber: number, etag, size, sha256 };
    const recorded = await recordUploadedPart(env, task.uploadId, index, part, task);
    if (!recorded.ok) return protocolError('S3_PART_RETRY', 503, 'S3 分片回执暂时无法写入，请重试');
    return Response.json({ success: true, chunkIndex: index, ...part, streamed: true });
  } catch (error) {
    abort.abort();
    if (['XAmzContentSHA256Mismatch', 'BadDigest', 'InvalidDigest', 'IncompleteBody'].includes(error?.code) ||
        /fixedlengthstream|ended prematurely|exceeded.*bytes|expected.*bytes/i.test(error?.message || '')) {
      return protocolError('CHUNK_BYTES_MISMATCH', 400, 'S3 分片长度或 SHA-256 不匹配');
    }
    // NoSuchUpload can also mean Complete consumed the ID. Don't start a new
    // transfer automatically based on this ambiguous provider observation.
    return protocolError('S3_PART_RETRY', 503, 'S3 分片状态暂不可确认，请重试');
  }
}

/**
 * @param {S3NativeTask} task
 * @param {import('./s3client.js').S3PartInfo[]} parts - 远端返回了大小与非空 ETag
 * @param {S3PartReceipt[]} receipts - 本地回执
 * @returns {(import('./s3client.js').S3PartInfo & {sha256: import('./core-contracts.js').Sha256Hex})[]}
 */
function matchingReceipts(task, parts, receipts) {
  const local = new Map(receipts.map(part => [part.partNumber, part]));
  return parts.flatMap(part => {
    const saved = local.get(part.partNumber);
    return saved && isChunkSha256(saved.sha256) && saved.etag === part.etag &&
      part.size === expectedPartSize(task, part.partNumber) && part.size === saved.size
      ? [{ ...part, sha256: saved.sha256 }] : [];
  });
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {S3NativeTask} task
 * @returns {Promise<S3PartReceipt[]>}
 */
export async function listNativeS3ResumeParts(env, task) {
  const { client, key, remoteId } = await openNativeMultipart(env, task);
  // An unreadable receipt store is not proof that S3 needs the part again.
  const receipts = await listUploadedParts(env, task.uploadId, { mergeKv: true, strict: true, totalChunks: task.totalChunks });
  try {
    const parts = await client.listMultipartParts(key, remoteId, task.totalChunks);
    return matchingReceipts(task, parts, receipts);
  } catch (error) {
    if (error?.code !== 'NoSuchUpload') throw error;
    // The remote UploadId no longer lists parts after completion. The
    // complete path must still verify the object before using these receipts.
    const head = await client.headMultipartObject(key);
    if (head?.taskId !== task.uploadId || head.length !== task.fileSize || !head.etag) throw error;
    return receipts;
  }
}

/**
 * @param {ReadableStream<Uint8Array>} body
 * @param {number} size
 * @param {string} expected
 * @returns {Promise<boolean>}
 */
async function verifyRecoveredRange(body, size, expected) {
  const reader = body.getReader();
  // crypto.DigestStream 是 workerd 的 API，TS 5.9 的 DOM lib 未声明；经转换
  // 读同一全局，调用不变（第 6 批做法）。
  const DigestStreamCtor = /** @type {any} */ (crypto).DigestStream;
  const digest = typeof DigestStreamCtor === 'function' ? new DigestStreamCtor('SHA-256') : null;
  const sink = digest?.getWriter();
  digest?.digest.catch(() => {});
  const buffer = digest ? null : new Uint8Array(size); // bounded to one part (20 MiB), never the file
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > size - offset) return false;
      if (sink) await sink.write(value);
      else buffer.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== size) return false;
    if (!sink) return await chunkSha256(buffer) === expected;
    await sink.close();
    const hashed = new Uint8Array(await digest.digest);
    return Array.from(hashed, byte => byte.toString(16).padStart(2, '0')).join('') === expected;
  } finally {
    void reader.cancel().catch(() => {});
    if (sink) void sink.abort().catch(() => {});
  }
}

/**
 * @param {Pick<ReturnType<typeof createS3Client>, 'headMultipartObject'|'getMultipartRange'>} client
 * @param {string} key
 * @param {S3NativeTask} task
 * @param {string[]} checksums
 * @returns {Promise<S3Finalization|null>}
 */
async function recoverNativeS3Object(client, key, task, checksums) {
  const head = await client.headMultipartObject(key);
  if (!head) return null;
  if (head.taskId !== task.uploadId || head.length !== task.fileSize || !head.etag) {
    return { response: protocolError('S3_COMPLETE_CONFLICT', 409, '候选上传对象不同') };
  }
  for (let i = 0; i < checksums.length; i++) {
    const start = i * task.chunkSize, size = expectedPartSize(task, i + 1);
    if (size <= 0 || size > MAX_PART_SIZE_S3_NATIVE) throw new Error('S3 range verification length invalid');
    const body = await client.getMultipartRange(key, head.versionId, head.etag, start, start + size - 1, task.fileSize);
    if (!await verifyRecoveredRange(body, size, checksums[i])) {
      return { response: protocolError('S3_COMPLETE_CONFLICT', 409, '候选上传已完成，但文件内容不同') };
    }
  }
  return { key, versionId: head.versionId, recovered: true };
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} slug
 * @param {string} fileKey
 * @returns {Promise<Response | null>}
 */
export async function nativeS3SharePending(env, slug, fileKey) {
  if (!slug) return null;
  // KV lacks compare-and-set. Do not try to repair this by overwriting a
  // possibly concurrently reassigned alias, or by rewriting file metadata.
  const resolved = await resolveSharedFile(env, slug).catch(() => null);
  if (resolved?.kvKey === fileKey && resolved.record?.metadata?.shareSlug === slug) return null;
  return protocolError('S3_SHARE_PUBLISH_PENDING', 409, 'S3 文件已保存，短链仍未确认；请在后台确认或重新保存该文件的短链后重试完成');
}

/**
 * @param {import('./s3-native-plan.js').S3Env & {DB?: unknown, img_url?: unknown}} env
 * @param {S3NativeTask} task
 * @param {string[]|null|undefined} checksums
 * @returns {Promise<S3Finalization>}
 */
export async function finalizeNativeS3(env, task, checksums) {
  const retry = () => ({ response: protocolError('S3_COMPLETE_RETRY', 503, 'S3 合并结果待确认，请重试完成') });
  if (!Array.isArray(checksums) || checksums.length !== task.totalChunks || !checksums.every(isChunkSha256)) {
    return { response: protocolError('CHUNK_SHA256_REQUIRED', 400, '缺少完整的分片 SHA-256 清单') };
  }
  try {
    const { client, key, remoteId } = await openNativeMultipart(env, task);
    let parts;
    try {
      parts = await client.listMultipartParts(key, remoteId, task.totalChunks);
    } catch (error) {
      if (error?.code !== 'NoSuchUpload') return retry();
      return await recoverNativeS3Object(client, key, task, checksums) || retry();
    }
    const receipts = await listUploadedParts(env, task.uploadId, { mergeKv: true, strict: true, totalChunks: task.totalChunks });
    const matched = new Map(matchingReceipts(task, parts, receipts).map(part => [part.partNumber, part]));
    const missingChunks = checksums.flatMap((hash, i) => matched.get(i + 1)?.sha256 === hash ? [] : [i]);
    if (missingChunks.length) return { response: Response.json({
      code: 'CHUNKS_INCOMPLETE', error: '分片校验回执不一致，需要补传', missingChunks, retryable: true,
    }, { status: 409 }) };
    try {
      const object = await client.completeMultipart(key, remoteId, checksums.map((_, i) => matched.get(i + 1)));
      return { key, versionId: object.versionId };
    } catch {
      // A broken socket or an embedded HTTP 200 Error is not evidence that no
      // object was published. No deletion, restaging or whole-file reupload.
      return await recoverNativeS3Object(client, key, task, checksums) || retry();
    }
  } catch {
    return retry();
  }
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {S3NativeTask} task
 * @returns {Promise<{alreadyCompleted: boolean}>}
 */
export async function abortNativeS3(env, task) {
  const { client, key, remoteId } = await openNativeMultipart(env, task);
  try {
    await client.abortMultipart(key, remoteId);
  } catch (error) {
    if (error?.code !== 'NoSuchUpload') throw error;
  }
  // AbortMultipartUpload cannot remove a completed object. A committed
  // object is retained, including one still waiting for metadata registration.
  const object = await client.headMultipartObject(key);
  if (!object) {
    // Some providers accept Abort while an overlapping UploadPart is still
    // settling. Keep local state for another explicit abort if the ID remains.
    try {
      await client.listMultipartParts(key, remoteId, task.totalChunks);
    } catch (error) {
      if (error?.code === 'NoSuchUpload') return { alreadyCompleted: false };
      throw error;
    }
    throw new Error('S3 multipart session still exists after abort');
  }
  if (object.taskId !== task.uploadId || object.length !== task.fileSize || !object.etag) {
    throw new Error('S3 multipart head is ambiguous after abort');
  }
  return { alreadyCompleted: true };
}
