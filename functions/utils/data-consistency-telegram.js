// @ts-check
import { MAX_TOTAL_CHUNKS } from './chunk-limits.js';
import { collectTelegramConfig } from './collect-telegram-storage.js';
import { envValue } from './env-config.js';
import { getTelegramApiBase, readTelegramManifest } from './telegram.js';
import { telegramRetryAfter } from './telegram-cooldown.js';

/** @typedef {{storage: string, kv_key?: string|null, storage_key?: string|null, storage_extra?: string|null, file_size?: number}} TelegramRow */
/** @typedef {{state: 'present'|'sampled'|'unknown'|'index_issue', reason?: string, retryAfter?: number}} TelegramProbe */
/** @typedef {{botId: string, token: string}} ProbeBot */
/** @typedef {{fileId: string, size: number}} ProbePart */

const BOT_API = 'https://api.telegram.org';
const PROBE_TIMEOUT_MS = 1800;
const MAX_METADATA_BYTES = 8192;
const MAX_INDEX_BYTES = 256 * 1024;
const MAX_COOLDOWN_BOTS = 64;
// Memory only, keyed by the Bot's numeric identity, not its Token or file IDs.
/** @type {Map<string, number>} */
const cooldowns = new Map();
let overflowUntil = 0;

/** @param {string} reason @returns {TelegramProbe} */
function unknown(reason) {
  return { state: 'unknown', reason };
}

/** @returns {TelegramProbe} */
function invalidManifest() {
  return { state: 'index_issue', reason: 'telegram_manifest_invalid' };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isFileId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isFileSize(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function indexedNumber(value) {
  return typeof value === 'number' || (typeof value === 'string' && /^\d{1,16}$/.test(value))
    ? Number(value) : NaN;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function identityString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

/**
 * Use explicit recorded identity when available. Older ordinary files used the
 * configured default Bot for reads; only a positive reply under that Bot can
 * establish current resolvability, never loss. Collect is always pinned.
 * @param {Record<string, unknown>} env
 * @param {Record<string, unknown>} metadata
 * @returns {ProbeBot | TelegramProbe}
 */
function probeBot(env, metadata) {
  const token = envValue(env, 'TG_BOT_TOKEN');
  const botId = /^([1-9]\d{2,15}):[A-Za-z0-9_-]{16,128}$/.exec(token)?.[1];
  if (!botId) return unknown('provider_not_configured');
  if (Object.hasOwn(metadata, 'collectTelegram')) {
    const pinned = metadata.collectTelegram;
    const configured = collectTelegramConfig(env);
    if (!object(pinned) || !configured || configured.botId !== identityString(pinned.botId) ||
        configured.chatId !== identityString(pinned.chatId) ||
        (metadata.telegramChatId != null && configured.chatId !== identityString(metadata.telegramChatId))) {
      return unknown('provider_node_unverified');
    }
  } else {
    // Respect deployments configured to read via a private Bot API. This
    // checker neither sends credentials to custom origins nor bypasses them.
    const webdavBase = envValue(env, 'TG_API_BASE').trim().replace(/\/+$/, '');
    if (getTelegramApiBase(env) !== BOT_API || (webdavBase && webdavBase !== BOT_API)) {
      return unknown('provider_configuration_unverified');
    }
  }
  // getFile is scoped to the Bot and file_id, not the chat. Ordinary records
  // can originate from any chat accepted by the webhook when it indexed them.
  if (metadata.telegramBotId != null && identityString(metadata.telegramBotId) !== botId) {
    return unknown('provider_node_unverified');
  }
  return { token, botId };
}

/**
 * @param {string} botId
 * @returns {number}
 */
function cooldownSeconds(botId) {
  return Math.max(0, Math.min(3600, Math.ceil((Math.max(overflowUntil, cooldowns.get(botId) ?? 0) - Date.now()) / 1000)));
}

/** @param {number} retryAfter @returns {TelegramProbe} */
function throttled(retryAfter) {
  return { state: 'unknown', reason: 'provider_throttled', retryAfter: Math.max(1, retryAfter) };
}

/**
 * @param {string} botId
 * @param {number} seconds - Already normalized by the shared Telegram parser.
 */
function rememberCooldown(botId, seconds) {
  const now = Date.now();
  const until = now + seconds * 1000;
  if (!cooldowns.has(botId) && cooldowns.size >= MAX_COOLDOWN_BOTS) {
    for (const [key, deadline] of cooldowns) if (deadline <= now) cooldowns.delete(key);
    if (cooldowns.size >= MAX_COOLDOWN_BOTS) {
      // Do not silently evict an active limit.
      overflowUntil = Math.max(overflowUntil, until);
      return;
    }
  }
  cooldowns.set(botId, Math.max(cooldowns.get(botId) ?? 0, until));
}

/**
 * @param {Response} response
 * @returns {Promise<unknown>}
 */
async function boundedJson(response) {
  const length = response.headers.get('content-length');
  if (length !== null && /^\d+$/.test(length) && Number(length) > MAX_METADATA_BYTES) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let received = 0;
  let body = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_METADATA_BYTES) return null;
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * @param {ProbeBot} bot
 * @param {ProbePart} part
 * @param {AbortSignal} signal
 * @returns {Promise<TelegramProbe>}
 */
async function getFileMetadata(bot, part, signal) {
  signal.throwIfAborted();
  const remaining = cooldownSeconds(bot.botId);
  if (remaining) return throttled(remaining);
  const url = new URL('/bot' + bot.token + '/getFile', BOT_API);
  url.searchParams.set('file_id', part.fileId);
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    cache: 'no-store',
    headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
    signal,
  });
  if (response.status === 429) {
    // Set the header/default limit before reading JSON; it remains if the
    // body is malformed or the request deadline expires.
    rememberCooldown(bot.botId, telegramRetryAfter(response, null));
    const reply = await boundedJson(response);
    rememberCooldown(bot.botId, telegramRetryAfter(response, reply));
    return throttled(cooldownSeconds(bot.botId));
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    if (response.status >= 300 && response.status < 400) return unknown('provider_redirect');
    if (response.status === 401 || response.status === 403) return unknown('provider_access_denied');
    if (response.status >= 500) return unknown('provider_unavailable');
    return unknown('provider_status_unverified');
  }
  const payload = await boundedJson(response);
  signal.throwIfAborted();
  if (object(payload) && payload.ok === false && payload.error_code === 429) {
    rememberCooldown(bot.botId, telegramRetryAfter(response, payload));
    return throttled(cooldownSeconds(bot.botId));
  }
  const result = object(payload) && payload.ok === true && object(payload.result) ? payload.result : null;
  // A provider path is never used to fetch bytes or returned to the caller.
  // Require a plausible metadata reply, not merely an HTTP 200.
  if (!result || result.file_id !== part.fileId || result.file_size !== part.size ||
      typeof result.file_path !== 'string' ||
      !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*){0,5}$/.test(result.file_path) ||
      result.file_path.length > 1024) return unknown('provider_metadata_unverified');
  return { state: 'present' };
}

/**
 * @param {Record<string, unknown>} metadata
 * @param {number} fileSize
 * @returns {{parts: ProbePart[], count: number}|TelegramProbe}
 */
function sampleParts(metadata, fileSize) {
  const manifest = metadata.telegramChunks;
  if (!Array.isArray(manifest) || manifest.length === 0) return invalidManifest();
  if (manifest.length > MAX_TOTAL_CHUNKS) return unknown('provider_metadata_unverified');
  if (manifest.some(part => !object(part) || !isFileId(part.fileId) ||
      !Number.isSafeInteger(indexedNumber(part.i)) || !Number.isSafeInteger(indexedNumber(part.size)))) {
    return invalidManifest();
  }
  // Legacy rows can lack the logical size. Do not call the provider or
  // infer loss just because that independent confirmation is unavailable.
  if (fileSize <= 0) return unknown('provider_metadata_unverified');
  try {
    const { chunks } = readTelegramManifest({ telegramChunks: manifest, fileSize });
    const ends = chunks.length === 1 ? chunks : [chunks[0], chunks[chunks.length - 1]];
    return { parts: ends.map(({ fileId, size }) => ({ fileId, size })), count: chunks.length };
  } catch {
    return invalidManifest();
  }
}

/**
 * The historical ordinary Telegram writer used `<fileId>.<ext>` as its
 * entire unprefixed KV key; D1 kept that same locator when no separate
 * storage key existed. Unlike the delivery route, a health check does not
 * strip prefixes, guess from the public ID, or use DAV/virtual path syntax.
 * @param {TelegramRow} row
 * @param {Record<string, unknown>} metadata
 * @returns {string|null}
 */
function legacyOrdinaryFileId(row, metadata) {
  if (row.storage !== 'telegram' || typeof row.kv_key !== 'string' || row.kv_key !== row.storage_key) return null;
  const incompatible = ['telegramFileId', 'telegramChunked', 'telegramChunks', 'telegramChunkSize', 'collectTelegram',
    'movedFromTelegram', 'storageNode', 'webdavEtag', 'githubMode', 'discordMessageId', 's3VersionId'];
  if (incompatible.some(field => Object.hasOwn(metadata, field))) return null;
  const match = /^([A-Za-z0-9_-]{32,512})\.[a-z0-9]{1,10}$/.exec(row.kv_key);
  if (!match || match[0] !== row.kv_key || /^(?:tgs_|tg_|telegram_|collect[-_])/i.test(match[1])) return null;
  return match[1];
}

/**
 * Whether the protected D1 row identifies a Telegram source strongly enough to
 * offer the existing move operation. This is local metadata, not a live probe.
 * Never infer Telegram merely from KV storage, an ambiguous key or missing metadata.
 * @param {TelegramRow} row @returns {boolean}
 */
export function hasTelegramMigrationLocator(row) {
  if (!['telegram', 'kv'].includes(row.storage) || !isFileSize(row.file_size)) return false;
  let metadata = {};
  if (row.storage_extra !== null && row.storage_extra !== undefined) {
    if (typeof row.storage_extra !== 'string' || row.storage_extra.length > MAX_INDEX_BYTES) return false;
    try { metadata = JSON.parse(row.storage_extra); } catch { return false; }
  }
  if (!object(metadata)) return false;
  if (metadata.telegramChunked === true) return 'parts' in sampleParts(metadata, row.file_size);
  if (metadata.telegramChunks != null) return false;
  const locator = Object.hasOwn(metadata, 'telegramFileId') ? metadata.telegramFileId : legacyOrdinaryFileId(row, metadata);
  return isFileId(locator);
}

/**
 * A fresh Telegram metadata check. Never use media, caches, alternate credentials, D1/KV
 * or create new requests from a returned path. Telegram rejection does not
 * distinguish missing files from access, Bot identity or provider failure.
 * @param {{env: Record<string, unknown>, row: TelegramRow, signal?: AbortSignal}} options
 * @returns {Promise<TelegramProbe>}
 */
export async function probeTelegramConsistency({ env, row, signal }) {
  if (signal?.aborted) return unknown('probe_aborted');
  if (row.storage !== 'telegram' && row.storage !== 'kv') return unknown('provider_unsupported');
  let metadata;
  if (row.storage_extra === null) {
    metadata = {};
  } else if (typeof row.storage_extra === 'string' && row.storage_extra.length <= MAX_INDEX_BYTES) {
    try {
      metadata = JSON.parse(row.storage_extra);
    } catch {
      return unknown('locator_unverified');
    }
  }
  if (!object(metadata) || !isFileSize(row.file_size)) return unknown('locator_unverified');

  /** @type {{parts: ProbePart[], count: number}|TelegramProbe} */
  let selection;
  if (metadata.telegramChunked === true) selection = sampleParts(metadata, row.file_size);
  else {
    const fileId = Object.hasOwn(metadata, 'telegramFileId')
      ? metadata.telegramFileId : legacyOrdinaryFileId(row, metadata);
    if (metadata.telegramChunks != null || !isFileId(fileId)) return unknown('locator_unverified');
    selection = { parts: [{ fileId, size: row.file_size }], count: 1 };
  }
  if ('state' in selection) return selection;
  const selected = selection;
  const bot = probeBot(env, metadata);
  if ('state' in bot) return bot;
  const authorizedBot = bot;

  const deadline = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  /** @type {(() => void)|undefined} */
  let onAbort;
  try {
    requestSignal.throwIfAborted();
    /** @type {Promise<never>} */
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(requestSignal.reason);
      requestSignal.addEventListener('abort', onAbort, { once: true });
    });
    /** @returns {Promise<TelegramProbe>} */
    async function lookup() {
      for (const part of selected.parts) {
        const result = await getFileMetadata(authorizedBot, part, requestSignal);
        if (result.state !== 'present') return result;
      }
      return selected.count <= 2
        ? { state: 'present' } : { state: 'sampled', reason: 'telegram_manifest_sampled' };
    }
    return await Promise.race([cancelled, lookup()]);
  } catch {
    // If the 429 body stalls, the header/default cooldown has already been
    // recorded. Preserve the retry checkpoint even if the page budget aborts.
    const remaining = cooldownSeconds(authorizedBot.botId);
    if (remaining) return throttled(remaining);
    if (signal?.aborted) return unknown('probe_aborted');
    if (deadline.aborted) return unknown('probe_timeout');
    return unknown('provider_request_unverified');
  } finally {
    if (onAbort) requestSignal.removeEventListener('abort', onAbort);
  }
}
