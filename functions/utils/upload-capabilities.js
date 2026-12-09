// Declarative configuration only; no provider checks or maintenance jobs.
import { envValue } from './env-config.js';
import { hasHuggingFaceConfig } from './huggingface.js';
import { hasWebDAVConfig } from './webdav.js';
import { hasGitHubConfig } from './github.js';
import {
  MAX_IN_MEMORY_ASSEMBLY, MAX_FILE_SIZE_R2,
  TELEGRAM_WEB_UPLOAD_LIMIT,
  TELEGRAM_CHUNKED_MAX_FILE_SIZE,
  DISCORD_UPLOAD_LIMIT,
  HUGGINGFACE_UPLOAD_LIMIT,
} from './chunk-limits.js';

const MB = 1024 * 1024;
const DIRECT_UPLOAD_THRESHOLD = 20 * MB;
// 非 R2 存储（S3 / WebDAV / GitHub）走 KV 中转 + 内存拼装，
// 上限由 chunk-limits.js 的 MAX_IN_MEMORY_ASSEMBLY 统一约束
const NON_R2_UPLOAD_LIMIT = MAX_IN_MEMORY_ASSEMBLY;

/** 匿名可见的上传限额字段：只留下发给客户端的能力字段，`message` 是运维说明，不下发 */
export function publicLimit(limit = {}) {
  return {
    maxBytes: limit.maxBytes,
    directThreshold: limit.directThreshold,
    supportsChunkUpload: Boolean(limit.supportsChunkUpload),
    ...(limit.streamDirect ? { streamDirect: true } : {}),
  };
}

const configured = {
  telegram: env => Boolean(envValue(env, 'TG_BOT_TOKEN') && envValue(env, 'TG_CHAT_ID')),
  kv: env => Boolean(env.img_url),
  r2: env => Boolean(env.R2_BUCKET),
  s3: env => Boolean(env.S3_ENDPOINT && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY && env.S3_BUCKET),
  discord: env => Boolean(env.DISCORD_WEBHOOK_URL || env.DISCORD_BOT_TOKEN),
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

export function getUploadLimits() {
  return {
    telegram: {
      streamDirect: typeof FixedLengthStream === "function",
      maxBytes: TELEGRAM_CHUNKED_MAX_FILE_SIZE, // 2GB（18MB 虚拟分片直传，免中转服务器）
      directThreshold: TELEGRAM_WEB_UPLOAD_LIMIT, // 20MB 以内直传，超过自动切 18MB 虚拟分片
      supportsChunkUpload: true,
      message: 'Telegram 20MB 以内直传，超过 20MB 自动启用 18MB 虚拟分片直传（单文件上限 2GB，流式拼接与断点续传下载）。',
    },
    r2: {
      maxBytes: MAX_FILE_SIZE_R2, // 10GB
      directThreshold: DIRECT_UPLOAD_THRESHOLD,
      supportsChunkUpload: true,
    },
    s3: {
      maxBytes: NON_R2_UPLOAD_LIMIT, // 40MB
      directThreshold: DIRECT_UPLOAD_THRESHOLD,
      supportsChunkUpload: true,
      message: 'S3 走 KV 中转分片上传，单文件上限 40MB。需要传大文件请选 R2（10GB）。',
    },
    discord: {
      maxBytes: DISCORD_UPLOAD_LIMIT, // 25MB
      directThreshold: DIRECT_UPLOAD_THRESHOLD,
      supportsChunkUpload: true,
      message: 'Discord 上传上限受服务器加成影响，K-Vault 默认按 25MB 保守处理。',
    },
    huggingface: {
      maxBytes: HUGGINGFACE_UPLOAD_LIMIT, // 35MB
      directThreshold: DIRECT_UPLOAD_THRESHOLD,
      supportsChunkUpload: true,
    },
    webdav: {
      maxBytes: NON_R2_UPLOAD_LIMIT, // 40MB
      directThreshold: DIRECT_UPLOAD_THRESHOLD,
      supportsChunkUpload: true,
      message: 'WebDAV 走 KV 中转分片上传，单文件上限 40MB。需要传大文件请选 R2（10GB）。',
    },
    github: {
      maxBytes: NON_R2_UPLOAD_LIMIT, // 40MB
      directThreshold: DIRECT_UPLOAD_THRESHOLD,
      supportsChunkUpload: true,
      message: 'GitHub 走 KV 中转分片上传，单文件上限 40MB。需要传大文件请选 R2（10GB）。',
    },
  };
}
