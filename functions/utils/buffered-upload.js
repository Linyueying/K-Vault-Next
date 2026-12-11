// @ts-check
import { createS3Client } from './s3client.js';
import { uploadToDiscord, deleteDiscordMessage } from './discord.js';
import { uploadToHuggingFace, deleteFromHuggingFace } from './huggingface.js';
import { normalizeWebDAVPath, uploadToWebDAV, deleteFromWebDAV } from './webdav.js';
import { normalizeGitHubStoragePath, uploadToGitHub, deleteFromGitHub } from './github.js';
import { MAX_IN_MEMORY_ASSEMBLY } from './chunk-limits.js';

import { canDiscardUncommittedFile } from './file-record.js';

/**
 * Backends that buffer the whole object in memory before writing it.
 * @typedef {'s3' | 'discord' | 'huggingface' | 'webdav' | 'github'} BufferedStorageBackend
 */

/**
 * Body shapes the buffered providers accept: byte arrays, a Blob/File
 * (WebDAV takes the File itself), or a stream (only s3/webdav/github,
 * which must also be given `byteLength`).
 * @typedef {Uint8Array<ArrayBufferLike> | ArrayBuffer | Blob | ReadableStream<Uint8Array<ArrayBuffer>>} BufferedBody
 */

/**
 * @typedef {object} BufferedWriteOptions
 * @property {string} fileName
 * @property {string} extension
 * @property {string} [contentType]
 * @property {string} [folderPath]
 * @property {boolean} [staged]
 * @property {number} [byteLength] - Declared length for stream bodies
 * @property {string} [sha256]
 * @property {number} [maxBytes]
 */

/**
 * Provider locator kept for rollback; only the fields of the used backend
 * are present.
 * @typedef {object} BufferedRollback
 * @property {BufferedStorageBackend} type
 * @property {string} [key]
 * @property {string | null} [versionId] - S3 putObject 的 x-amz-version-id 可能为 null
 * @property {string} [channelId]
 * @property {string} [messageId]
 * @property {string} [mode]
 * @property {string | null} [webhookId] - Discord webhook 上传返回的 webhookId 可能为 null
 * @property {string} [path]
 * @property {string} [etag]
 * @property {string} [storageKey]
 * @property {any} [metadata]
 */

/**
 * @typedef {object} BufferedWriteResult
 * @property {string} key
 * @property {Record<string, any>} fields
 * @property {BufferedRollback} rollback
 */

export class BufferedProviderError extends Error {}

/**
 * @param {string} mode
 * @returns {mode is BufferedStorageBackend}
 */
export function isBufferedUploadBackend(mode) {
  return ['s3', 'discord', 'huggingface', 'webdav', 'github'].includes(mode);
}

/**
 * @param {BufferedStorageBackend} storage
 * @param {BufferedBody} bytes
 * @returns {number | undefined} Byte length; undefined for streams (callers pass byteLength separately)
 */
function bufferedByteLength(storage, bytes) {
  // Blob has `size`, not `byteLength`; streams have neither, and reading a
  // missing property is undefined, not a throw — the caller falls back.
  return storage === 'webdav' && bytes instanceof Blob ? bytes.size : /** @type {any} */ (bytes).byteLength;
}

// The caller has already admitted the body and normalized the folder. Return the
// provider's locator before committing metadata so multipart can recover/rollback.
/**
 * @param {any} env - Pages environment (passed through to the providers)
 * @param {BufferedStorageBackend} storage
 * @param {BufferedBody} bytes
 * @param {BufferedWriteOptions} options
 * @returns {Promise<BufferedWriteResult>}
 */
export async function writeBufferedObject(env, storage, bytes, { fileName, extension, contentType, folderPath, staged = false, byteLength = /** @type {any} */ (bytes).byteLength, sha256, maxBytes = MAX_IN_MEMORY_ASSEMBLY }) {
  if (bytes instanceof ReadableStream && !['s3', 'webdav', 'github'].includes(storage)) throw new TypeError('Unsupported streamed destination');
  const size = bytes instanceof ReadableStream ? byteLength : bufferedByteLength(storage, bytes);
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new RangeError('文件超过内存拼装上限');
  const prefix = { huggingface: 'hf', webdav: 'wd' }[storage] || storage;
  const publicId = `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 12)}.${extension}`;
  const path = folderPath ? `${folderPath}/${publicId}` : publicId;
  const type = contentType || 'application/octet-stream';
  let key = `${storage}:${publicId}`;
  /** @type {Record<string, any>} */
  let fields;
  /** @type {BufferedRollback} */
  let rollback;
  switch (storage) {
    case 's3': {
      // Older staged clients receive folder-qualified S3 keys. Direct & URL keys are flat.
      const s3Key = staged ? path : publicId;
      // BufferedBody 的 Uint8Array<ArrayBufferLike> 在 TS 5.9 的 DOM 库里
      // 不可赋给 BodyInit（只接受 Uint8Array<ArrayBuffer>）；运行时 fetch
      // 接受任意 Uint8Array，在此转换。转换须在调用点做，putObject 内的
      // fetch init 保持简写形态（见 s3client.js 注释，架构守卫指纹）。
      const { versionId } = await createS3Client(env).putObject(s3Key, /** @type {BodyInit} */ (bytes), {
        contentType: type, contentLength: size, sha256,
        metadata: { filename: encodeURIComponent(fileName), uploadtime: String(Date.now()) },
      });
      key = `s3:${s3Key}`;
      fields = { s3Key, s3VersionId: versionId || undefined };
      rollback = { type: storage, key: s3Key, versionId };
      break;
    }
    case 'discord': {
      const r = await uploadToDiscord(bytes, fileName, type, env);
      // success 是 true/false 字面量联合；strictNullChecks 关时真值判断
      // 不收窄 else 分支，须用 === false 显式比较（discord.js 同）。
      if (r.success === false) throw new BufferedProviderError(r.error || 'Discord 上传失败');
      fields = { discordChannelId: r.channelId, discordMessageId: r.messageId, discordAttachmentId: r.attachmentId,
        discordUploadMode: r.mode, discordWebhookId: r.webhookId || undefined, discordSourceUrl: r.sourceUrl };
      rollback = { type: storage, channelId: r.channelId, messageId: r.messageId, mode: r.mode, webhookId: r.webhookId };
      break;
    }
    case 'huggingface': {
      // uploadToHuggingFace 的类型约定是 ArrayBuffer；经 writeBufferedObject
      // 流入的也可能是 Uint8Array（upload-from-url 的 content 就是
      // bufferRemoteFile 拼的 Uint8Array），被调方只用 new Uint8Array /
      // slice / fetch body，三者在 Uint8Array 上同样成立；ReadableStream
      // 在此前已被拒绝（不支持的流式目标会抛错）。在此转为约定的
      // ArrayBuffer 类型，同一值，调用不变。
      const r = await uploadToHuggingFace(/** @type {ArrayBuffer} */ (bytes), path, fileName, env, sha256);
      // success 是 true/false 字面量联合；strictNullChecks 关时真值判断
      // 不收窄 else 分支，须用 === false 显式比较（第 9 批做法）。
      if (r.success === false) throw new BufferedProviderError(r.error || 'HuggingFace 上传失败');
      key = `hf:${publicId}`;
      fields = { hfPath: path };
      rollback = { type: storage, path };
      break;
    }
    case 'webdav': {
      const r = await uploadToWebDAV(bytes, path, type, env, size);
      fields = { webdavPath: normalizeWebDAVPath(r.path || path), webdavEtag: r.etag || undefined };
      rollback = { type: storage, path: fields.webdavPath, etag: r.etag };
      break;
    }
    case 'github': {
      const r = await uploadToGitHub(bytes, normalizeGitHubStoragePath(path), fileName, type, env, size);
      fields = { ...r.metadata, githubStorageKey: normalizeGitHubStoragePath(r.storagePath || path) };
      rollback = { type: storage, storageKey: fields.githubStorageKey, metadata: r.metadata };
      break;
    }
    default: throw new Error('不支持的上传节点');
  }
  return { key, fields, rollback };
}

/**
 * @param {any} env - Pages environment
 * @param {BufferedStorageBackend} storage
 * @param {BufferedBody} bytes
 * @param {BufferedWriteOptions} file
 * @param {(env: any, key: string, metadata: Record<string, any>) => Promise<any>} writeMetadata
 * @returns {Promise<Record<string, any>>}
 */
export async function saveBufferedUpload(env, storage, bytes, file, writeMetadata) {
  const { key, fields, rollback } = await writeBufferedObject(env, storage, bytes, file);
  let share;
  if (env.img_url) {
    try {
      share = await writeMetadata(env, key, {
        TimeStamp: Date.now(), ListType: 'None', Label: 'None', liked: false,
        fileName: file.fileName, fileSize: bufferedByteLength(storage, bytes) ?? file.byteLength, storageType: storage,
        ...(file.folderPath ? { folderPath: file.folderPath } : {}), ...fields,
      });
    } catch (error) {
      if (await canDiscardUncommittedFile(env, key)) await rollbackBufferedObject(env, rollback);
      throw error;
    }
  }
  return { src: `/file/${key}`, ...share };
}

// A locator includes a version/ETag when the provider supports conditional deletion.
/**
 * @param {any} env - Pages environment
 * @param {BufferedRollback} receipt
 * @returns {Promise<unknown>}
 */
export async function rollbackBufferedObject(env, receipt) {
  try {
    switch (receipt.type) {
      case 's3': return await createS3Client(env).deleteObject(receipt.key, { versionId: receipt.versionId });
      case 'discord':
        // discord 模式的 rollback 一定带 channelId/messageId（writeBufferedObject
        // 的 discord 分支从上传结果里取，两者都是必填字符串）；options 已在
        // discord.js 标注，不再需要 any 转换。
        return await deleteDiscordMessage(/** @type {string} */ (receipt.channelId), /** @type {string} */ (receipt.messageId), env, {
          missingIsSuccess: true, mode: receipt.mode, webhookId: receipt.webhookId,
        });
      case 'huggingface': return await deleteFromHuggingFace(receipt.path, env);
      case 'webdav': return await deleteFromWebDAV(receipt.path, env, { etag: receipt.etag });
      case 'github': return await deleteFromGitHub(receipt.storageKey, receipt.metadata, env);
    }
  } catch {
    console.warn('Upload rollback could not be confirmed:', receipt.type);
  }
}
