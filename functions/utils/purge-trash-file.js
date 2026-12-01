import { inferStorageType } from './file-list.js';
import { createS3Client } from './s3client.js';
import { deleteDiscordMessage } from './discord.js';
import { deleteGitHubFile } from './github.js';
import { deleteHuggingFaceFile } from './huggingface.js';
import { deleteTelegramMessagesBatch } from './telegram.js';
import { deleteWebDAVFile } from './webdav.js';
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

function telegramMessageId(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function telegramChunkId(chunk) {
  return telegramMessageId(chunk?.msgId) || telegramMessageId(chunk?.messageId);
}

function telegramIds(metadata) {
  const chunks = Array.isArray(metadata.telegramChunks) ? metadata.telegramChunks : [];
  return [...new Set([telegramMessageId(metadata.telegramMessageId), ...chunks.map(telegramChunkId)].filter(Boolean))];
}

export function hasTelegramTrashLocator(metadata) {
  const chunks = metadata.telegramChunks;
  if (metadata.telegramChunked || chunks != null) {
    return Array.isArray(chunks) && chunks.length > 0 && chunks.every(telegramChunkId);
  }
  return Boolean(telegramMessageId(metadata.telegramMessageId));
}

export function canRecoverTelegramTrashLocator(indexed, stored) {
  if (!hasTelegramTrashLocator(stored) ||
      (indexed.telegramFileId && stored.telegramFileId && indexed.telegramFileId !== stored.telegramFileId) ||
      (indexed.telegramChatId && stored.telegramChatId && String(indexed.telegramChatId) !== String(stored.telegramChatId)) ||
      (indexed.telegramChunked && !Array.isArray(stored.telegramChunks))) return false;
  if (Array.isArray(indexed.telegramChunks)) {
    const storedChunks = stored.telegramChunks;
    if (storedChunks?.length !== indexed.telegramChunks.length ||
        indexed.telegramChunks.some((chunk, i) => chunk?.fileId && chunk.fileId !== storedChunks[i]?.fileId)) return false;
  }
  const storedIds = new Set(telegramIds(stored));
  return telegramIds(indexed).every(id => storedIds.has(id));
}

function telegramPurgeError(reason, remaining, retryAfter) {
  const prefix = `Telegram 仍有 ${remaining.length} 条消息待确认清理。`;
  switch (reason) {
    case 'configuration': return prefix + '请配置 Telegram Bot Token 和频道 ID 后继续。';
    case 'chat_not_found': return prefix + '请核对原存储频道和当前频道配置，并确认 Bot 可访问原频道。';
    case 'permission': return prefix + '请检查 Bot Token 和原存储频道中的消息删除权限。';
    case 'rate_limit': return prefix + (retryAfter
      ? `Telegram 限流，请等待 ${retryAfter} 秒后继续。` : 'Telegram 限流，请稍后继续。');
    case 'unavailable': return prefix + '暂时无法连接 Telegram 或其服务异常，请稍后继续。';
    case 'cannot_delete': {
      const ids = remaining.slice(0, 5).join('、') + (remaining.length > 5 ? '等' : '');
      return prefix + `Telegram 拒绝删除这些消息（可能超过 Bot 的删除时限）。请在原频道手动清理后继续（消息 ID ${ids}）。`;
    }
    default: return prefix + 'Telegram 未确认删除，请检查原频道中的消息状态后继续。';
  }
}

export function storageReferences(key, metadata, storage = inferStorageType(key, metadata)) {
  if (storage === 'telegram' || storage === 'kv') return telegramIds(metadata).map(id => 'telegram:' + id);
  const location = objectLocator(storage, key, metadata);
  return location ? [storage + ':' + location] : [];
}

export async function purgeTrashFile(env, storage, metadata, {
  key = '', protectedObjects = new Set(), telegramPending,
} = {}) {
  if (storage === 'kv') storage = 'telegram';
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
    case 'telegram': {
      if (!hasTelegramTrashLocator(metadata)) {
        return { status: 409, error: 'Telegram 记录缺少有效的消息 ID，无法确认清理；项目仍留在回收站。' };
      }
      const chatId = String(envValue(env, 'TG_CHAT_ID') || '');
      const originalChatId = metadata.telegramChatId || telegramPending?.chatId;
      if (chatId && originalChatId && String(originalChatId) !== chatId) {
        return { status: 409, error: '当前 Telegram 频道与原存储频道不匹配，请恢复原频道配置后继续。' };
      }
      const references = telegramIds(metadata);
      const eligible = references.filter(id => !protectedObjects.has('telegram:' + id));
      const candidates = new Set(eligible);
      const readQueue = queue => [...new Set(queue.map(telegramMessageId).filter(id => candidates.has(id)))];
      // 旧版本续删状态只包含待删除的 ID 数组。
      const queue = Array.isArray(telegramPending) ? telegramPending : telegramPending?.remaining;
      const deferred = Array.isArray(telegramPending?.deferred) ? readQueue(telegramPending.deferred) : [];
      const ids = Array.isArray(queue) ? readQueue(queue) : eligible;
      if (!ids.length && deferred.length) {
        return {
          telegramPending: { remaining: deferred, chatId: originalChatId || chatId },
          status: 409, error: telegramPurgeError(telegramPending.reason, deferred),
        };
      }
      if (!ids.length) return;
      const batch = ids.slice(0, 100);
      const result = await deleteTelegramMessagesBatch(env, batch, {
        missingIsSuccess: true, includePending: true, includeFailures: true, maxFallbackMessages: 12,
      });
      const failures = result.failures;
      const blocked = failures.find(({ reason }) =>
        ['configuration', 'chat_not_found', 'permission', 'rate_limit', 'unavailable'].includes(reason));
      const pending = [...result.pendingMessageIds, ...ids.slice(batch.length)];
      if (blocked) {
        const remaining = [...pending, ...deferred];
        return {
          telegramPending: { remaining, chatId: originalChatId || chatId },
          status: blocked.reason === 'rate_limit' ? 429 : 502,
          error: telegramPurgeError(blocked.reason, remaining, blocked.retryAfter),
        };
      }
      const refused = new Set(failures.map(({ messageId }) => messageId));
      const remaining = pending.filter(id => !refused.has(id));
      const deferredIds = [...deferred, ...pending.filter(id => refused.has(id))];
      const reason = failures.some(failure => failure.reason === 'cannot_delete')
        ? 'cannot_delete' : telegramPending?.reason || 'rejected';
      if (remaining.length) return { telegramPending: { remaining, deferred: deferredIds, reason, chatId } };
      if (deferredIds.length) return {
        telegramPending: { remaining: deferredIds, chatId },
        status: 409, error: telegramPurgeError(reason, deferredIds),
      };
      return;
    }
  }
  throw new Error('存储节点未确认删除。项目仍保留在回收站，可重试。');
}
