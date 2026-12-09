import { createS3Client } from './s3client.js';
import { uploadToDiscord, deleteDiscordMessage } from './discord.js';
import { uploadToHuggingFace, deleteFromHuggingFace } from './huggingface.js';
import { normalizeWebDAVPath, uploadToWebDAV, deleteFromWebDAV } from './webdav.js';
import { normalizeGitHubStoragePath, uploadToGitHub, deleteFromGitHub } from './github.js';
import { MAX_IN_MEMORY_ASSEMBLY } from './chunk-limits.js';

import { canDiscardUncommittedFile } from './file-record.js';

export class BufferedProviderError extends Error {}

export function isBufferedUploadBackend(mode) {
  return ['s3', 'discord', 'huggingface', 'webdav', 'github'].includes(mode);
}

function bufferedByteLength(storage, bytes) {
  return storage === 'webdav' && bytes instanceof Blob ? bytes.size : bytes.byteLength;
}

// The caller has already admitted the body and normalized the folder. Return the
// provider's locator before committing metadata so multipart can recover/rollback.
export async function writeBufferedObject(env, storage, bytes, { fileName, extension, contentType, folderPath, staged = false, byteLength = bytes.byteLength, sha256, maxBytes = MAX_IN_MEMORY_ASSEMBLY }) {
  if (bytes instanceof ReadableStream && !['s3', 'webdav', 'github'].includes(storage)) throw new TypeError('Unsupported streamed destination');
  const size = bytes instanceof ReadableStream ? byteLength : bufferedByteLength(storage, bytes);
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new RangeError('文件超过内存拼装上限');
  const prefix = { huggingface: 'hf', webdav: 'wd' }[storage] || storage;
  const publicId = `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 12)}.${extension}`;
  const path = folderPath ? `${folderPath}/${publicId}` : publicId;
  const type = contentType || 'application/octet-stream';
  let key = `${storage}:${publicId}`;
  let fields, rollback;
  switch (storage) {
    case 's3': {
      // Older staged clients receive folder-qualified S3 keys. Direct & URL keys are flat.
      const s3Key = staged ? path : publicId;
      const { versionId } = await createS3Client(env).putObject(s3Key, bytes, {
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
      if (!r.success) throw new BufferedProviderError(r.error || 'Discord 上传失败');
      fields = { discordChannelId: r.channelId, discordMessageId: r.messageId, discordAttachmentId: r.attachmentId,
        discordUploadMode: r.mode, discordWebhookId: r.webhookId || undefined, discordSourceUrl: r.sourceUrl };
      rollback = { type: storage, channelId: r.channelId, messageId: r.messageId, mode: r.mode, webhookId: r.webhookId };
      break;
    }
    case 'huggingface': {
      const r = await uploadToHuggingFace(bytes, path, fileName, env, sha256);
      if (!r.success) throw new BufferedProviderError(r.error || 'HuggingFace 上传失败');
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
export async function rollbackBufferedObject(env, receipt) {
  try {
    switch (receipt.type) {
      case 's3': return await createS3Client(env).deleteObject(receipt.key, { versionId: receipt.versionId });
      case 'discord':
        return await deleteDiscordMessage(receipt.channelId, receipt.messageId, env, {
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
