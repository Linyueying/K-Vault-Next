// @ts-check
import { chunkDataKey, chunkObjectKey, resolveChunkBackend } from '../chunk-state.js';
import { MAX_IN_MEMORY_ASSEMBLY } from '../chunk-limits.js';
import { getGitHubConfig } from '../github.js';
import { isBufferedUploadBackend, writeBufferedObject } from '../buffered-upload.js';
import { isUploadBackendConfigured } from '../upload-capabilities.js';
import { finalizeStagedWrite, recoverStagedPublication } from '../staged-upload-commit.js';
import { sizedByteStream } from '../upload-byte-stream.js';
import { chunkSha256 } from '../upload-integrity.js';
import { envValue } from '../env-config.js';
import {
  buildTelegramBotApiUrl, buildTelegramDirectId, buildTelegramDirectLink, getTelegramUploadMethodAndField,
  pickTelegramFileId, shouldUseSignedTelegramLinks, SIGNED_LINK_SECRET_MISSING_MESSAGE,
} from '../telegram.js';
import { cleanupUploadTask } from './cleanup.js';
import { formatBytes, integrityRepairResponse, jsonResponse } from './contract.js';

// Validate all staged bytes before the first provider write. A recovered
// receipt takes the publication path without resending the provider body.
/**
 * @returns {Promise<Response | (import('./publication.js').PublishableCompletion & {
 *   staging:{chunkBackend:string}, telegramNoticePayload?:Parameters<typeof import('../telegram.js').sendTelegramUploadNotice>[0]
 * })>} A terminal failure/replay or an object ready for metadata publication.
 */
export async function prepareStagedPublication(context, job) {
  const {
    uploadId, taskData, storageType, totalChunks, fileSizeNum, expectedChecksums, completionSha256, fileExtension, folderPath,
  } = job;
  const { env, request } = context;
  let responseFileKey, metadataKey, storedMetadata, telegramNoticePayload;
  const extraMetadata = {};
  const chunkBackend = resolveChunkBackend(taskData, env);

  // ---- 内存拼装上限（分片已完整，出错则清理分片） ----
  if (fileSizeNum > MAX_IN_MEMORY_ASSEMBLY) {
    await cleanupUploadTask(uploadId, totalChunks, chunkBackend, env).catch(
      (e) => console.error('Cleanup on MAX_IN_MEMORY_ASSEMBLY failed:', e)
    );
    return jsonResponse(
      {
        error:
          `该存储节点分片合并需要内存拼装，文件 ${formatBytes(fileSizeNum)} ` +
          `超过上限 ${formatBytes(MAX_IN_MEMORY_ASSEMBLY)}，请使用 R2 或减小文件。`,
      },
      413
    );
  }

  // These adapters accept a bounded, known-length request stream. Validate
  // every part BEFORE claiming or starting the irreversible provider write;
  // keep the verified pieces but avoid a second contiguous file allocation.
  const streamParts = typeof FixedLengthStream === 'function' &&
    (storageType === 'webdav' || (storageType === 'github' && getGitHubConfig(env).mode === 'releases'));
  const nativeKv = storageType === 's3' && chunkBackend === 'kv' &&
    typeof ReadableStreamBYOBReader === 'function' &&
    typeof ReadableStreamBYOBReader.prototype.readAtLeast === 'function';
  const assemble = () => assembleStagedChunks(env, uploadId, totalChunks, chunkBackend, fileSizeNum, expectedChecksums, streamParts, nativeKv);

  if (isBufferedUploadBackend(storageType)) {
    const result = await finalizeStagedWrite(env, { ...taskData, uploadId }, completionSha256, () => {
      if (!isUploadBackendConfigured(storageType, env)) {
        return { response: jsonResponse({ error: `${storageType} 未配置，无法完成上传` }, 500) };
      }
      return assemble();
    }, async bytes => {
      const body = streamParts ? verifiedPartStream(bytes, fileSizeNum) : bytes;
      try {
        const { key, fields } = await writeBufferedObject(env, storageType, body, {
          fileName: taskData.fileName, extension: fileExtension, contentType: taskData.fileType,
          folderPath, staged: true, byteLength: fileSizeNum,
        });
        return { key, fields };
      } finally {
        // Provider setup (e.g. MKCOL) may fail before consuming the stream.
        if (streamParts && !body.locked) void body.cancel().catch(() => {});
      }
    });
    if (result.response) return result.response;
    responseFileKey = metadataKey = result.receipt.key;
    Object.assign(extraMetadata, result.receipt.fields);
    if (result.recovered) {
      const published = await recoverStagedPublication(env, taskData, result.receipt, completionSha256);
      if (published.response) return published.response;
      storedMetadata = published.metadata;
    }
  } else if (storageType === 'telegram') {
    // Historical v2 tasks stored raw chunks before the virtual manifest
    // protocol. Their one final Telegram POST needs the same durable fence.
    const outcome = await finalizeStagedWrite(env, { ...taskData, uploadId }, completionSha256, assemble, async bytes => {
      const file = new File([bytes], taskData.fileName, { type: taskData.fileType || 'application/octet-stream' });
      const sent = await uploadToTelegram(file, env);
      if (!sent.success) throw new Error('unconfirmed Telegram send');
      return { key: `${sent.fileId}.${fileExtension}`, fields: {
        telegramFileId: sent.fileId, telegramMessageId: sent.messageId,
      } };
    });
    if (outcome.response) return outcome.response;
    const result = { fileId: outcome.receipt.fields.telegramFileId, messageId: outcome.receipt.fields.telegramMessageId };
    metadataKey = outcome.receipt.key;
    taskData.telegramMessageId = result.messageId || taskData.telegramMessageId;
    if (outcome.recovered) {
      const published = await recoverStagedPublication(env, taskData, outcome.receipt, completionSha256);
      if (published.response) return published.response;
      storedMetadata = published.metadata;
    }
    responseFileKey = await buildTelegramDirectId(
      result.fileId,
      fileExtension,
      taskData.fileName,
      taskData.fileType,
      taskData.fileSize,
      taskData.telegramMessageId,
      env
    );
    // 未配置密钥时返回 null（fail-closed），必须在写元数据之前拦掉
    if (!responseFileKey) {
      return jsonResponse(
        {
          error: SIGNED_LINK_SECRET_MISSING_MESSAGE,
          code: "SIGNED_LINK_SECRET_NOT_CONFIGURED",
        },
        503
      );
    }
    extraMetadata.signedLink = shouldUseSignedTelegramLinks(env);
    extraMetadata.telegramFileId = result.fileId;
    if (!outcome.recovered) telegramNoticePayload = {
      replyToMessageId: taskData.telegramMessageId || undefined,
      directLink: buildTelegramDirectLink(
        env,
        responseFileKey,
        new URL(request.url).origin
      ),
      fileId: result.fileId,
      messageId: taskData.telegramMessageId || undefined,
      fileName: taskData.fileName,
      fileSize: taskData.fileSize,
    };
  } else {
    return jsonResponse(
      { error: `不支持的存储类型：${storageType}` },
      400
    );
  }
  return { responseFileKey, metadataKey, extraMetadata, storedMetadata, telegramNoticePayload, staging: { chunkBackend } };
}

/** @param {Uint8Array<ArrayBuffer>[]} parts @param {number} length */
function verifiedPartStream(parts, length) {
  function* consume() {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      parts[i] = null;
      // Do not enqueue a whole 20 MiB part into a stream adapter at once.
      for (let at = 0; at < part.length; at += 256 * 1024) yield part.subarray(at, at + 256 * 1024);
    }
  }
  return sizedByteStream(consume(), length);
}

async function assembleStagedChunks(env, uploadId, totalChunks, chunkBackend, fileSizeNum, expectedChecksums, streamParts, nativeKv) {
  const parts = streamParts ? [] : null;
  let completeBuffer = streamParts ? null : new Uint8Array(fileSizeNum);
  let offset = 0;

  for (let i = 0; i < totalChunks; i++) {
    let chunkData, direct;
    try {
      if (nativeKv && offset < fileSizeNum) {
        const source = await env.img_url.get(chunkDataKey(uploadId, i), { type: 'stream' });
        if (source?.getReader) {
          const reader = nativePartReader(source);
          if (reader) direct = await readPartInto(reader, completeBuffer, offset);
          else chunkData = await new Response(source).arrayBuffer();
        } else {
          chunkData = source;
        }
      } else {
        chunkData = await readChunkData(uploadId, i, chunkBackend, env);
      }
    } catch (err) {
      console.error(`readChunkData ${i} error:`, err);
      return { response: jsonResponse(
        { error: `读取分片 ${i} 暂时失败，请稍后重试`, code: 'CHUNK_READ_RETRY' },
        503
      ) };
    }
    if (!direct && !chunkData) {
      return { response: jsonResponse(
        { error: `分片 ${i} 数据缺失`, code: 'CHUNK_MISSING' },
        400
      ) };
    }
    if (direct) completeBuffer = direct.target;
    const bytes = direct ? completeBuffer.subarray(offset, offset + direct.length)
      : ArrayBuffer.isView(chunkData)
        ? new Uint8Array(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength) : new Uint8Array(chunkData);
    if (direct?.overflow || offset + bytes.byteLength > fileSizeNum) {
      return { response: jsonResponse(
        { error: `分片 ${i} 超出声明文件大小`, code: 'CHUNK_OVERFLOW' },
        400
      ) };
    }
    if (expectedChecksums && await chunkSha256(bytes) !== expectedChecksums[i]) {
      return { response: integrityRepairResponse([i]) };
    }
    if (parts) parts.push(bytes);
    else if (!direct) completeBuffer.set(bytes, offset);
    offset += bytes.byteLength;
  }

  if (offset !== fileSizeNum) {
    return { response: jsonResponse(
      {
        error: `分片实际总大小 ${offset} 与声明 ${fileSizeNum} 不一致`,
        code: 'CHUNK_TOTAL_MISMATCH',
      },
      400
    ) };
  }
  return { buffer: parts || completeBuffer.buffer };
}

function nativePartReader(stream) {
  let reader;
  try { reader = stream.getReader({ mode: 'byob' }); }
  catch (err) { if (err instanceof TypeError) return null; throw err; }
  if (typeof reader.readAtLeast === 'function') return reader;
  reader.releaseLock();
  return null;
}

/**
 * @param {ReadableStreamBYOBReader} reader
 * @param {Uint8Array<ArrayBuffer>} target
 * @param {number} offset
 * @returns {Promise<{target:Uint8Array<ArrayBuffer>,length:number,overflow:boolean}>}
 */
async function readPartInto(reader, target, offset) {
  let ended = false;
  try {
    const capacity = target.byteLength;
    const remaining = capacity - offset;
    const { value } = await reader.readAtLeast(remaining, target.subarray(offset));
    // BYOB transfers the whole backing, including all previously verified parts.
    if (!value || value.buffer.byteLength !== capacity) throw new TypeError('KV BYOB did not return its backing buffer');
    const next = new Uint8Array(value.buffer);
    const length = value.byteLength;
    let overflow = false;
    if (length === remaining) {
      // Keep the assembled buffer out of the EOF probe. Drain an overlong part
      // so that a subsequent read error still takes precedence over overflow.
      const tail = await reader.read(new Uint8Array(1));
      overflow = !tail.done;
      if (overflow) {
        let scratch = new Uint8Array(64 * 1024);
        for (;;) {
          const step = await reader.read(scratch);
          if (step.done) break;
          scratch = new Uint8Array(step.value.buffer);
        }
      }
    }
    ended = true;
    return { target: next, length, overflow };
  } finally {
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readChunkData(uploadId, chunkIndex, chunkBackend, env) {
  if (chunkBackend === 'r2') {
    if (!env.R2_BUCKET) return null;
    const object = await env.R2_BUCKET.get(chunkObjectKey(uploadId, chunkIndex));
    if (!object) return null;
    return await object.arrayBuffer();
  }
  return await env.img_url.get(chunkDataKey(uploadId, chunkIndex), {
    type: 'arrayBuffer',
  });
}

async function uploadToTelegram(file, env) {
  const formData = new FormData();
  formData.append('chat_id', envValue(env, 'TG_CHAT_ID'));

  const { method: apiEndpoint, field } = getTelegramUploadMethodAndField(
    file.type
  );
  formData.append(field, file);

  try {
    const response = await fetch(buildTelegramBotApiUrl(env, apiEndpoint), {
      method: 'POST',
      body: formData,
    });
    const data = await response.json();

    if (!response.ok || !data.ok) {
      if (apiEndpoint === 'sendAudio' && response.status === 400 && data?.ok === false) {
        const docFormData = new FormData();
        docFormData.append('chat_id', envValue(env, 'TG_CHAT_ID'));
        docFormData.append('document', file);

        const docResponse = await fetch(
          buildTelegramBotApiUrl(env, 'sendDocument'),
          {
            method: 'POST',
            body: docFormData,
          }
        );
        const docData = await docResponse.json();
        if (docResponse.ok && docData.ok) {
          const fileId = pickTelegramFileId(docData);
          if (!fileId)
            return {
              success: false,
              error: 'Telegram 已接收文件，但未返回可用的文件 ID',
            };
          return {
            success: true,
            fileId,
            messageId: docData?.result?.message_id,
          };
        }
      }
      return { success: false, error: data.description || '上传失败' };
    }

    const fileId = pickTelegramFileId(data);
    if (!fileId)
      return {
        success: false,
        error: 'Telegram 已接收文件，但未返回可用的文件 ID',
      };
    return {
      success: true,
      fileId,
      messageId: data?.result?.message_id,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}
