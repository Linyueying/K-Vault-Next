import { collectTelegramEnv } from './collect-telegram-storage.js';
import { canDeleteFromStorageNode } from './storage-location.js';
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

export function telegramStorageReference(metadata,id) {
  const scoped=metadata.collectTelegram;
  return scoped?'telegram:collect:'+String(scoped.botId)+':'+String(scoped.chatId)+':'+id:'telegram:'+id;
}
export function storageReferences(key, metadata, storage = inferStorageType(key, metadata)) {
  if (isTelegramStorage(storage)) return telegramMessageIds(metadata).map(id => telegramStorageReference(metadata,id));
  const location = objectLocator(storage, key, metadata);
  return location ? [storage + ':' + location] : [];
}

async function purgeTelegram(env, metadata, protectedObjects, verifiedObjects, completedMessages) {
  const ids = telegramMessageIds(metadata);
  const chunks = metadata.telegramChunks;
  const eligible = ids.filter(id => !protectedObjects.has(telegramStorageReference(metadata,id)));
  const alreadyDone = eligible.filter(id => completedMessages.has(id));
  const remaining = eligible.filter(id => !completedMessages.has(id));
  const result = {
    confirmed: alreadyDone.length, unconfirmed: remaining.length, shared: ids.length - eligible.length,
    incomplete: !ids.length || Boolean((metadata.telegramChunked || chunks != null) &&
      (!Array.isArray(chunks) || !chunks.length || !chunks.every(telegramChunkId))),
  };
  if (!remaining.length) return result;
  if (verifiedObjects && remaining.some(id => !verifiedObjects.has(telegramStorageReference(metadata,id)))) {
    return { ...result, reason: 'ownership' };
  }
  const scoped=metadata.collectTelegram?collectTelegramEnv(env,metadata.collectTelegram):env;
  if(!scoped)return {...result,reason:'channel'};
  const chat = envValue(scoped, 'TG_CHAT_ID');
  if (!chat || !envValue(scoped, 'TG_BOT_TOKEN')) return { ...result, reason: 'configuration' };
  if ((!metadata.telegramChatId && envValue(env, 'ALLOW_UNVERIFIED_LEGACY_PURGE').toLowerCase() !== 'true') ||
      (metadata.telegramChatId && String(metadata.telegramChatId) !== String(chat))) {
    return { ...result, reason: 'channel' };
  }
  // 有界尽力清理，给本次请求的项目记录清理留出时间和子请求配额。
  try {
    const reasons = new Set();
    const signal = AbortSignal.timeout(8000);
    const scope=Boolean(metadata.collectTelegram);
    const cursor=Number(metadata.trashTelegramCleanup?.nextMessageCursor)||0;
    const sorted=scope?remaining.slice().sort((left,right)=>left-right):remaining;
    const start=scope?sorted.findIndex(id=>id>cursor):-1;
    const ordered=start<0?sorted:sorted.slice(start).concat(sorted.slice(0,start));
    const batch = ordered.slice(0,scope?12:400);
    const { deleted, truncated, pendingMessageIds } = await deleteTelegramMessagesBatch(scoped, batch, {
      missingIsSuccess: true, maxFallbackMessages: 12, includePending: true, signal,
      requireSingleConfirmation:Boolean(metadata.collectTelegram),
      onSingleFailure(status, description = '') {
        if (status === 429) reasons.add('rateLimit');
        else if (status === 401 || status === 403 || /not enough rights/i.test(description)) reasons.add('permission');
        else if (/message can.t be deleted|message cannot be deleted/i.test(description)) reasons.add('rejected');
      },
    });
    if (truncated || batch.length < remaining.length) reasons.add('attemptLimit');
    if (signal.aborted && deleted < remaining.length) reasons.add('timeout');
    const pending = new Set(pendingMessageIds);
    for (const id of batch) if (!pending.has(id)) completedMessages.add(id);
    return {
      ...result, confirmed: alreadyDone.length + deleted, unconfirmed: remaining.length - deleted,
      ...(reasons.size ? { reasons: [...reasons] } : {}),
      ...(scope && batch.length ? {nextMessageCursor:batch.at(-1)} : {}),
    };
  } catch {
    return result;
  }
}

export async function purgeTrashFile(env, storage, metadata, {
  key = '', protectedObjects = new Set(), verifiedObjects, completedMessages = new Set(),
} = {}) {
  if (isTelegramStorage(storage)) return purgeTelegram(env, metadata, protectedObjects, verifiedObjects, completedMessages);
  const location = objectLocator(storage, key, metadata);
  if (!canDeleteFromStorageNode(env, storage, metadata)) {
    throw new Error('无法确认原存储节点，已保留清理任务。');
  }
  const reference = storage + ':' + location;
  if (location && protectedObjects.has(reference)) return;
  if (verifiedObjects && !verifiedObjects.has(reference)) {
    throw new Error('无法确认原对象身份，已保留清理任务。');
  }

  switch (storage) {
    case 'r2':
      if (!env.R2_BUCKET || !location) break;
      await env.R2_BUCKET.delete(location);
      return;
    case 's3':
      if (!location) break;
      await createS3Client(env).deleteObject(location, { versionId: metadata.s3VersionId });
      return;
    case 'discord':
      if (metadata.discordChannelId && metadata.discordMessageId &&
          await deleteDiscordMessage(metadata.discordChannelId, metadata.discordMessageId, env, { missingIsSuccess: true, mode: metadata.discordUploadMode, webhookId: metadata.discordWebhookId })) return;
      break;
    case 'github':
      if (metadata.githubMode === 'contents' && (!metadata.githubSha || !metadata.githubBranch) &&
          envValue(env, 'ALLOW_UNVERIFIED_LEGACY_PURGE').toLowerCase() !== 'true') break;
      if (location && await deleteGitHubFile(location, metadata, env)) return;
      break;
    case 'huggingface':
      if (location && await deleteHuggingFaceFile(location, env)) return;
      break;
    case 'webdav':
      if (location && await deleteWebDAVFile(location, env, { etag: metadata.webdavEtag })) return;
      break;
  }
  throw new Error('存储节点未确认删除。项目仍保留在回收站，可重试。');
}
