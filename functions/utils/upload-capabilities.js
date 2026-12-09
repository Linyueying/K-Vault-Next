// Declarative configuration only; no provider checks or maintenance jobs.
import { envValue } from './env-config.js';
import { hasHuggingFaceConfig } from './huggingface.js';
import { hasWebDAVConfig } from './webdav.js';
import { shouldWriteTelegramMetadata } from './telegram.js';
import { getGitHubConfig, hasGitHubConfig } from './github.js';
import {
  MAX_IN_MEMORY_ASSEMBLY, MAX_FILE_SIZE_R2, MAX_TOTAL_CHUNKS, CHUNK_SIZE_R2, CHUNK_SIZE_TELEGRAM,
  TELEGRAM_WEB_UPLOAD_LIMIT,
  TELEGRAM_CHUNKED_MAX_FILE_SIZE,
  DISCORD_UPLOAD_LIMIT,
  HUGGINGFACE_UPLOAD_LIMIT, GITHUB_CONTENTS_UPLOAD_LIMIT,
} from './chunk-limits.js';

const MB = 1024 * 1024;
const DIRECT_UPLOAD_THRESHOLD = 20 * MB;
// Browser plans and this deployment's physical adapters must agree before bytes are sent.
export function getGitHubWebUploadLimit(env) {
  return getGitHubConfig(env).mode === 'contents' ? GITHUB_CONTENTS_UPLOAD_LIMIT : MAX_IN_MEMORY_ASSEMBLY;
}

export function supportsTelegramMultipart(env) {
  return Boolean(env?.img_url && typeof env.DB?.prepare === 'function' &&
    typeof FixedLengthStream === 'function' && shouldWriteTelegramMetadata(env));
}

export function canUseTelegramUrlChunking(env) {
  const hasMetadataStore = Boolean(env?.img_url || typeof env?.DB?.prepare === 'function');
  return hasMetadataStore && shouldWriteTelegramMetadata(env);
}

export function getRangeChunkedConfig(storageMode, env) {
  if (!env?.img_url) return null;
  if (storageMode === 'telegram' && supportsTelegramMultipart(env)) {
    return {
      chunkSize: CHUNK_SIZE_TELEGRAM,
      minBytes: TELEGRAM_WEB_UPLOAD_LIMIT + 1,
      maxBytes: TELEGRAM_CHUNKED_MAX_FILE_SIZE,
    };
  }
  if (storageMode === 'r2' && env.R2_BUCKET) {
    return {
      chunkSize: CHUNK_SIZE_R2,
      minBytes: CHUNK_SIZE_R2 + 1,
      maxBytes: Math.min(MAX_FILE_SIZE_R2, MAX_TOTAL_CHUNKS * CHUNK_SIZE_R2),
    };
  }
  return null;
}

export function getRemoteUploadLimit(storageMode, env) {
  switch (storageMode) {
    case 'r2': return 250 * MB;
    case 'telegram':
      return canUseTelegramUrlChunking(env) ? 180 * MB : TELEGRAM_WEB_UPLOAD_LIMIT;
    case 'discord': return DISCORD_UPLOAD_LIMIT;
    case 'huggingface': return HUGGINGFACE_UPLOAD_LIMIT;
    case 'github':
      // Contents and Releases have different K-Vault writer budgets.
      return getGitHubWebUploadLimit(env);
    default: return MAX_IN_MEMORY_ASSEMBLY;
  }
}

/** 匿名可见的上传限额字段：只留下发给客户端的能力字段，`message` 是运维说明，不下发 */
export function publicLimit(limit = {}) {
  return {
    maxBytes: limit.maxBytes,
    directThreshold: limit.directThreshold,
    supportsChunkUpload: Boolean(limit.supportsChunkUpload),
    urlMaxBytes: limit.urlMaxBytes,
    urlSingleMaxBytes: limit.urlSingleMaxBytes,
    supportsRangeUpload: Boolean(limit.supportsRangeUpload),
    ...(limit.streamDirect ? { streamDirect: true } : {}),
  };
}

const configured = {
  telegram: env => Boolean(envValue(env, 'TG_BOT_TOKEN') && envValue(env, 'TG_CHAT_ID')),
  kv: env => Boolean(env.img_url),
  r2: env => Boolean(env.R2_BUCKET),
  s3: env => ['S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_BUCKET'].every(key => envValue(env, key)),
  discord: env => Boolean(envValue(env, 'DISCORD_WEBHOOK_URL') ||
    (envValue(env, 'DISCORD_BOT_TOKEN') && envValue(env, 'DISCORD_CHANNEL_ID'))),
  huggingface: hasHuggingFaceConfig,
  webdav: hasWebDAVConfig,
  github: hasGitHubConfig,
};

export function isUploadBackendConfigured(mode, env) {
  return Object.hasOwn(configured, mode) && configured[mode](env);
}

export function getConfiguredUploadBackends(env) {
  return Object.fromEntries(Object.entries(configured).map(([mode, check]) => [mode, check(env)]));
}

export function getUploadLimits(env = {}, { allowChunked = true } = {}) {
  // init requires both an identifiable owner and KV task state for every mode.
  // A direct-only client can still send up to its actual direct file ceiling.
  const canChunk = Boolean(allowChunked && env.img_url);
  const canChunkTelegram = canChunk && supportsTelegramMultipart(env);
  const gitHubLimit = getGitHubWebUploadLimit(env);
  const filePlan = (maxBytes, message) => ({
    maxBytes: canChunk ? maxBytes : Math.min(maxBytes, MAX_IN_MEMORY_ASSEMBLY),
    directThreshold: canChunk ? DIRECT_UPLOAD_THRESHOLD : Math.min(maxBytes, MAX_IN_MEMORY_ASSEMBLY),
    supportsChunkUpload: canChunk,
    ...(message && { message }),
  });
  const plans = {
    telegram: {
      streamDirect: typeof FixedLengthStream === 'function',
      maxBytes: canChunkTelegram ? TELEGRAM_CHUNKED_MAX_FILE_SIZE : TELEGRAM_WEB_UPLOAD_LIMIT,
      directThreshold: TELEGRAM_WEB_UPLOAD_LIMIT,
      supportsChunkUpload: canChunkTelegram,
      message: canChunkTelegram ? 'Telegram 20 MiB 以内直传，更大的文件使用 18 MiB 虚拟分片，上限 2 GiB。'
        : '当前上传方式仅支持 Telegram 单消息直传，上限 20 MiB。',
    },
    r2: filePlan(MAX_FILE_SIZE_R2),
    s3: filePlan(MAX_IN_MEMORY_ASSEMBLY, 'S3 单文件上限 40 MiB，符合条件的已启用节点可使用原生分片。'),
    discord: filePlan(DISCORD_UPLOAD_LIMIT, 'Discord 项目上限为 25 MiB，实际还受频道和供应商限制。'),
    huggingface: filePlan(HUGGINGFACE_UPLOAD_LIMIT),
    webdav: filePlan(MAX_IN_MEMORY_ASSEMBLY, 'WebDAV 单文件上限为 40 MiB。'),
    github: filePlan(gitHubLimit, `GitHub 当前模式单文件上限为 ${gitHubLimit / MB} MiB。`),
  };
  for (const [mode, plan] of Object.entries(plans)) {
    const range = allowChunked && getRangeChunkedConfig(mode, env);
    const single = getRemoteUploadLimit(mode, env);
    Object.assign(plan, {
      urlSingleMaxBytes: single,
      urlMaxBytes: Math.max(single, range?.maxBytes || 0),
      supportsRangeUpload: Boolean(range),
    });
  }
  return plans;
}
