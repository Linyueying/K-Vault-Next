import { inferStorageType } from './file-list.js';
import { createS3Client } from './s3client.js';
import { deleteDiscordMessage } from './discord.js';
import { deleteGitHubFile } from './github.js';
import { deleteHuggingFaceFile } from './huggingface.js';
import { deleteWebDAVFile } from './webdav.js';
import { deleteTelegramMessagesBatch } from './telegram.js';
import { envValue } from './env-config.js';

function objectLocator(storage, key, metadata) {
  switch (storage) {
    case 'r2': return metadata.r2Key || (key.startsWith('r2:') ? key.slice(3) : '');
    case 's3': return metadata.s3Key || (key.startsWith('s3:') ? key.slice(3) : '');
    case 'discord': return metadata.discordMessageId ? `${metadata.discordChannelId || ''}:${metadata.discordMessageId}` : '';
    case 'github': return metadata.githubStorageKey || (key.startsWith('github:') ? key.slice(7) : '');
    case 'huggingface': return metadata.hfPath || (key.startsWith('hf:') ? key.slice(3) : '');
    case 'webdav': return metadata.webdavPath || metadata.path || (key.startsWith('webdav:') ? key.slice(7) : '');
    default: return '';
  }
}

export function isTelegramStorage(storage) {
  return storage === 'telegram' || storage === 'kv';
}

function telegramMessageId(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function telegramChunkId(chunk) {
  return telegramMessageId(chunk?.msgId) || telegramMessageId(chunk?.messageId);
}

export function telegramMessageIds(metadata) {
  const chunks = Array.isArray(metadata.telegramChunks) ? metadata.telegramChunks : [];
  return [...new Set([telegramMessageId(metadata.telegramMessageId), ...chunks.map(telegramChunkId)].filter(Boolean))];
}

export function storageReferences(key, metadata, storage = inferStorageType(key, metadata)) {
  if (isTelegramStorage(storage)) return telegramMessageIds(metadata).map(id => 'telegram:' + id);
  const location = objectLocator(storage, key, metadata);
  return location ? [storage + ':' + location] : [];
}

async function purgeTelegram(env, metadata, protectedObjects, verifiedObjects) {
  const ids = telegramMessageIds(metadata);
  const chunks = metadata.telegramChunks;
  const eligible = ids.filter(id => !protectedObjects.has('telegram:' + id));
  const result = {
    confirmed: 0, unconfirmed: eligible.length, shared: ids.length - eligible.length,
    incomplete: !ids.length || Boolean((metadata.telegramChunked || chunks != null) &&
      (!Array.isArray(chunks) || !chunks.length || !chunks.every(telegramChunkId))),
  };
  if (!eligible.length) return result;
  if (verifiedObjects && eligible.some(id => !verifiedObjects.has('telegram:' + id))) {
    return { ...result, reason: 'ownership' };
  }
  const chat = envValue(env, 'TG_CHAT_ID');
  if (!chat || !envValue(env, 'TG_BOT_TOKEN')) return { ...result, reason: 'configuration' };
  if (metadata.telegramChatId && String(metadata.telegramChatId) !== String(chat)) {
    return { ...result, reason: 'channel' };
  }
  // 有界尽力清理，给本次请求的项目记录清理留出时间和子请求配额。
  try {
    const reasons = new Set();
    const signal = AbortSignal.timeout(8000);
    const batch = eligible.slice(0, 400);
    const { deleted, truncated } = await deleteTelegramMessagesBatch(env, batch, {
      missingIsSuccess: true, maxFallbackMessages: 12, signal,
      onSingleFailure(status, description = '') {
        if (status === 429) reasons.add('rateLimit');
        else if (status === 401 || status === 403 || /not enough rights/i.test(description)) reasons.add('permission');
        else if (/message can.t be deleted|message cannot be deleted/i.test(description)) reasons.add('rejected');
      },
    });
    if (truncated || batch.length < eligible.length) reasons.add('attemptLimit');
    if (signal.aborted && deleted < eligible.length) reasons.add('timeout');
    return {
      ...result, confirmed: deleted, unconfirmed: eligible.length - deleted,
      ...(reasons.size ? { reasons: [...reasons] } : {}),
    };
  } catch {
    return result;
  }
}

export async function purgeTrashFile(env, storage, metadata, {
  key = '', protectedObjects = new Set(), verifiedObjects,
} = {}) {
  if (isTelegramStorage(storage)) return purgeTelegram(env, metadata, protectedObjects, verifiedObjects);
  const location = objectLocator(storage, key, metadata);
  if (location && protectedObjects.has(storage + ':' + location)) return;

  switch (storage) {
    case 'r2':
      if (!env.R2_BUCKET || !location) break;
      await env.R2_BUCKET.delete(location);
      return;
    case 's3':
      if (!location) break;
      await createS3Client(env).deleteObject(location);
      return;
    case 'discord':
      if (metadata.discordChannelId && metadata.discordMessageId &&
          await deleteDiscordMessage(metadata.discordChannelId, metadata.discordMessageId, env, { missingIsSuccess: true })) return;
      break;
    case 'github':
      if (location && await deleteGitHubFile(location, metadata, env)) return;
      break;
    case 'huggingface':
      if (location && await deleteHuggingFaceFile(location, env)) return;
      break;
    case 'webdav':
      if (location && await deleteWebDAVFile(location, env)) return;
      break;
  }
  throw new Error('存储节点未确认删除。项目仍保留在回收站，可重试。');
}
