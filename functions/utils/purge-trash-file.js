// @ts-check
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

/** @typedef {import('./collect-telegram-storage.js').TelegramIdentity} TelegramIdentity */

/**
 * 回收站清理实际读取的文件元数据字段（均为可选：旧记录与不同后端只带其中一部分）。
 * @typedef {object} PurgeFileMetadata
 * @property {string} [r2Key]
 * @property {string} [s3Key]
 * @property {string} [s3VersionId]
 * @property {string} [discordMessageId]
 * @property {string} [discordChannelId]
 * @property {string} [discordUploadMode]
 * @property {string} [discordWebhookId]
 * @property {string} [githubStorageKey]
 * @property {string} [githubMode]
 * @property {string} [githubSha]
 * @property {string} [githubBranch]
 * @property {string} [githubRepo]
 * @property {string} [hfPath]
 * @property {string} [webdavPath]
 * @property {string} [webdavEtag]
 * @property {string} [path]
 * @property {Array<{msgId?: string | number, messageId?: string | number}>} [telegramChunks]
 * @property {string | number} [telegramMessageId]
 * @property {boolean} [telegramChunked]
 * @property {string | number} [telegramChatId]
 * @property {TelegramIdentity} [collectTelegram]
 * @property {{nextMessageCursor?: number}} [trashTelegramCleanup]
 * @property {unknown} [storageNode]
 */

/**
 * deleteTelegramMessagesBatch 的返回形态（本模块只用这几个字段）。
 * @typedef {object} TelegramBatchDeleteResult
 * @property {number} deleted
 * @property {number} total
 * @property {string} method
 * @property {boolean} truncated
 * @property {Array<string | number>} [pendingMessageIds]
 */

/**
 * Telegram 回收站清理结果。
 * @typedef {object} PurgeTelegramResult
 * @property {number} confirmed - 已确认删除的消息数
 * @property {number} unconfirmed - 未确认的消息数
 * @property {number} shared - 因被其他记录共享而跳过的消息数
 * @property {boolean} incomplete - 消息清单是否不完整（无法断定已删干净）
 * @property {string} [reason]
 * @property {string[]} [reasons]
 * @property {number} [nextMessageCursor]
 */

/**
 * purgeTrashFile 的可选参数。
 * @typedef {object} PurgeOptions
 * @property {string} [key]
 * @property {Set<string>} [protectedObjects]
 * @property {Set<string>} [verifiedObjects]
 * @property {Set<number>} [completedMessages]
 */

/**
 * 按后端从元数据或 key 前缀算出原对象定位符（r2/s3 的对象键、discord 的
 * `channel:message`、github/hf/webdav 的路径）；算不出为空串。
 * @param {string} storage
 * @param {string} key
 * @param {PurgeFileMetadata} metadata
 * @returns {string}
 */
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

/**
 * 是否为 Telegram 系存储（telegram 与旧 kv 标签都走 Telegram 消息删除）。
 * @param {string} storage
 * @returns {boolean}
 */
export function isTelegramStorage(storage) {
  return storage === 'telegram' || storage === 'kv';
}

/**
 * 把一个消息 id 归一化为正安全整数；非法值返回 null。
 * @param {unknown} value
 * @returns {number | null}
 */
function telegramMessageId(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 取一个分片 chunk 的消息 id（兼容 msgId / messageId 两种字段名）。
 * @param {{msgId?: string | number, messageId?: string | number} | null | undefined} chunk
 * @returns {number | null}
 */
function telegramChunkId(chunk) {
  return telegramMessageId(chunk?.msgId) || telegramMessageId(chunk?.messageId);
}

/**
 * 该记录关联的全部 Telegram 消息 id（主消息 + 分片，去重）。
 * @param {PurgeFileMetadata} metadata
 * @returns {number[]}
 */
export function telegramMessageIds(metadata) {
  const chunks = Array.isArray(metadata.telegramChunks) ? metadata.telegramChunks : [];
  return [...new Set([telegramMessageId(metadata.telegramMessageId), ...chunks.map(telegramChunkId)].filter(Boolean))];
}

/**
 * 一条 Telegram 消息的保护引用（收件链接的按 Bot+聊天加作用域前缀）。
 * @param {PurgeFileMetadata} metadata
 * @param {number} id
 * @returns {string}
 */
export function telegramStorageReference(metadata,id) {
  const scoped=metadata.collectTelegram;
  return scoped?'telegram:collect:'+String(scoped.botId)+':'+String(scoped.chatId)+':'+id:'telegram:'+id;
}
/**
 * 该记录在原存储上的全部保护引用（Telegram 系为消息引用，其余为 `后端:定位符`）。
 * @param {string} key
 * @param {PurgeFileMetadata} metadata
 * @param {string} [storage]
 * @returns {string[]}
 */
export function storageReferences(key, metadata, storage = inferStorageType(key, metadata)) {
  if (isTelegramStorage(storage)) return telegramMessageIds(metadata).map(id => telegramStorageReference(metadata,id));
  const location = objectLocator(storage, key, metadata);
  return location ? [storage + ':' + location] : [];
}

/**
 * 清理一条 Telegram 记录的消息（有界尽力：只删未完成且未被保护的消息；
 * 归属或配置校验不过时返回 reason 而不抛错，调用方可据此保留清理任务）。
 * @param {any} env - Pages 运行时绑定
 * @param {PurgeFileMetadata} metadata
 * @param {Set<string>} protectedObjects
 * @param {Set<string> | undefined} verifiedObjects
 * @param {Set<number>} completedMessages
 * @returns {Promise<PurgeTelegramResult>}
 */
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
    // deleteTelegramMessagesBatch 未标注解，tsc 从实现推断的返回并集里只有
    // 部分分支带 pendingMessageIds；本调用恒传 includePending: true，
    // 故按实际返回形态转换，pendingMessageIds 仍标为可选。
    const { deleted, truncated, pendingMessageIds } = /** @type {TelegramBatchDeleteResult} */ (await deleteTelegramMessagesBatch(scoped, batch, {
      missingIsSuccess: true, maxFallbackMessages: 12, includePending: true, signal,
      requireSingleConfirmation:Boolean(metadata.collectTelegram),
      /**
       * @param {number} status
       * @param {string} [description]
       */
      onSingleFailure(status, description = '') {
        if (status === 429) reasons.add('rateLimit');
        else if (status === 401 || status === 403 || /not enough rights/i.test(description)) reasons.add('permission');
        else if (/message can.t be deleted|message cannot be deleted/i.test(description)) reasons.add('rejected');
      },
    }));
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

/**
 * 清理回收站里一条记录的原存储对象。
 *
 * Telegram 系返回清理结果；其余后端成功时返回 undefined，未能确认删除时
 * 抛错（调用方保留清理任务可重试）。受保护对象直接跳过（返回 undefined），
 * 未通过归属校验时同样抛错。
 * @param {any} env - Pages 运行时绑定
 * @param {string} storage
 * @param {PurgeFileMetadata} metadata
 * @param {PurgeOptions} [options]
 * @returns {Promise<PurgeTelegramResult | undefined>}
 */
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
      // discord.js 未给 deleteDiscordMessage 的 options 标类型，tsc 从
      // 其解构默认值只推断出 { missingIsSuccess?: boolean }；mode /
      // webhookId 在被调方内解构并实际使用（第 6 批已核实）。经 any 传入
      // 同一对象，调用不变，待 discord.js 标注时去掉转换。
      if (metadata.discordChannelId && metadata.discordMessageId &&
          await deleteDiscordMessage(metadata.discordChannelId, metadata.discordMessageId, env, /** @type {any} */ ({ missingIsSuccess: true, mode: metadata.discordUploadMode, webhookId: metadata.discordWebhookId }))) return;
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
