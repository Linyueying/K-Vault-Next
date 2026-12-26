// @ts-check
import { d1Unavailable, isD1Required } from './d1-authority.js';
import { shareMutationChanged, shareResponseUnconfirmed } from './share-mutation.js';
/**
 * Share options for the browser upload path.
 *
 * `/api/v1/upload` already supports `expires_in` / `password` /
 * `max_downloads` / `slug`, but it applies them itself *after* delegating the
 * actual upload to `functions/upload.js`. The browser upload route (`POST
 * /upload`) had no way to set them at all, so files uploaded from the web UI
 * could never be time-limited, password protected, download capped, or given a
 * custom `/s/:slug` short link.
 *
 * This module holds the shared helpers so both paths write exactly the same
 * metadata shape. `functions/file/[id].js` enforces those fields on every read,
 * so nothing here needs to change the read path.
 *
 * @module share-options
 */

import { parsePositiveInt } from './api-v1.js';
import { deriveIndexId, getRecordWithKey, putRecordIndex } from './file-record.js';
import { findFileOwnerBySlug, getFileRecord, getFileRecordByShareSlug, updateShareOptions } from './metadata-d1.js';

/**
 * @typedef {import('./metadata-d1.js').FileMetadata} FileMetadata
 * @typedef {FormData | URLSearchParams | Record<string, unknown>} ShareOptionSource
 * @typedef {{ expiresIn: number, slugRaw: string, slug: string, password: string }} ShareOptions
 * @typedef {{ registerFile?: boolean, beforeKvPut?: () => void | PromiseLike<void> }} ShareWriteOptions
 * @typedef {{ expiresIn?: number | string | null, password?: string | null, slug?: string | null, title?: string | null, description?: string | null }} SharePatch
 * @typedef {{ src?: string }} UploadResponseItem
 * @typedef {UploadResponseItem | UploadResponseItem[]} UploadResponse
 * @typedef {{ get: (key: string) => Promise<string | null>, put: (key: string, value: string, options: { metadata: Record<string, unknown> }) => Promise<unknown>, delete: (key: string) => Promise<unknown> }} ShareKvBinding
 * @typedef {{ img_url?: ShareKvBinding } & Record<string, unknown>} ShareEnv
 */

export const SHARE_SLUG_KEY_PREFIX = 'share_slug:';

const MAX_EXPIRES_IN_SECONDS = 3650 * 24 * 3600;

/**
 * Normalize a user supplied short-link slug to the same alphabet the
 * `/api/v1/upload` route accepts: lowercase letters, digits, `_` and `-`, at
 * most 64 characters.
 * @param {unknown} [rawValue] - Candidate slug.
 * @returns {string} The sanitized slug, or an empty string when nothing usable remains.
 */
export function sanitizeShareSlug(rawValue = '') {
  return String(rawValue || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);
}

/**
 * @param {ShareOptionSource | null} source
 * @param {string[]} names
 * @returns {string}
 */
function readField(source, names) {
  for (const name of names) {
    let value = null;
    if (source && typeof source.get === 'function') {
      value = source.get(name);
    } else if (source && typeof source === 'object') {
      value = source[name];
    }
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const normalized = String(value).trim();
    if (normalized) return normalized;
  }
  return '';
}

/**
 * Read the share options from a FormData/URLSearchParams/plain object.
 * @param {ShareOptionSource | null} source - Parsed request body carrying the raw option fields.
 * @returns {ShareOptions} Normalized options; `slugRaw` keeps the pre-sanitization input so
 *   callers can reject a slug that contains only invalid characters.
 */
export function parseShareOptions(source) {
  const slugRaw = readField(source, ['slug', 'shareSlug']);
  return {
    expiresIn: parsePositiveInt(readField(source, ['expires_in', 'expiresIn']), {
      defaultValue: 0,
      min: 1,
      max: MAX_EXPIRES_IN_SECONDS,
    }),
    slugRaw,
    slug: sanitizeShareSlug(slugRaw),
    password: readField(source, ['password']),
  };
}

/**
 * Whether the caller actually asked for any share behaviour. Used to keep the
 * plain upload path free of extra KV reads and writes.
 * @param {ShareOptions | null} options - Result of {@link parseShareOptions}.
 */
export function hasShareOptions(options) {
  if (!options) return false;
  // `slugRaw` is included on purpose: a slug made only of invalid characters
  // yields an empty `slug`, and silently dropping it would hand the caller a
  // normal link while they believe they got a short one. Keeping it "present"
  // routes the request through validateShareOptions(), which rejects it with a
  // clear message — the same behaviour as /api/v1/upload.
  return Boolean(
    options.expiresIn || options.slug || options.slugRaw || options.password
  );
}

/**
 * Validate the parsed options before the file is uploaded, so a bad slug fails
 * fast instead of orphaning an already-stored object.
 * @param {ShareOptions | null} options - Result of {@link parseShareOptions}.
 * @returns {string | null} `null` when valid, otherwise a human readable Chinese message.
 */
export function validateShareOptions(options) {
  if (!options) return null;
  if (options.slugRaw && !options.slug) {
    return '短链标识只能包含字母、数字、下划线或短横线。';
  }
  if (options.password && options.password.length > 200) {
    return '访问密码过长（最多 200 个字符）。';
  }
  return null;
}

/**
 * 查询某个自定义短链当前被哪个文件占用。
 *
 * @param {ShareEnv} env
 * @param {string} slug
 * @returns {Promise<string>} The mapped key, or an empty string when the slug is free.
 *
 * ## D1 优先（P3 前置条件）
 *
 * 原实现只读 KV 的 `share_slug:<slug>`。这在 P3（停止 KV 双写）之后会
 * **静默失效** —— 键不再写入了，于是唯一性校验永远返回"空闲"，
 * 两个用户能拿到同一个短链，后写的覆盖先写的映射。
 *
 * 所以这里必须先接上 D1：`files.share_slug` 上有唯一索引，一次点查即可。
 * 只有 D1 未绑定或查询失败时才回落 KV。
 *
 * ⚠️ 区分「查不了」与「空闲」在这里是**正确性问题**而非性能问题：
 * findFileOwnerBySlug 用 `disabled` 标记前者，本函数据此回落 KV
 * 而不是直接返回空串 —— 否则一次 D1 抖动就会放开重复短链。
 */
export async function findShareSlugOwner(env, slug) {
  const normalized = sanitizeShareSlug(slug);
  if (!normalized) return '';

  // ---------- 路径 A：D1 ----------
  const d1 = await findFileOwnerBySlug(env, normalized);
  if (!d1.disabled) return d1.owner;
  if (await isD1Required(env)) throw d1Unavailable();

  // ---------- 路径 B：KV 兜底 ----------
  if (!env?.img_url) return '';
  try {
    const mapped = await env.img_url.get(`${SHARE_SLUG_KEY_PREFIX}${normalized}`);
    return mapped ? String(mapped) : '';
  } catch {
    return '';
  }
}

/**
 * 自定义短链优先，其次按文件 ID 查找。每次校验读取当前分享记录。
 * @param {ShareEnv} env
 * @param {string} identifier
 * @param {{ omitTelegramManifest?: boolean }} [options]
 */
export async function resolveSharedFile(env, identifier, { omitTelegramManifest = false } = {}) {
  let fileId = identifier;
  const slug = sanitizeShareSlug(identifier);
  if (slug) {
    const required = await isD1Required(env);
    const hit = await getFileRecordByShareSlug(env, slug, { strict: required, omitTelegramManifest }).catch(error => {
      if (required) throw d1Unavailable();
      throw error;
    });
    if (hit) return hit;
    if (!required) fileId = (await findShareSlugOwner(env, slug)) || identifier;
  }
  return getRecordWithKey(env, fileId, { fresh: true });
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(input)));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function randomSalt() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Merge the share options into an existing KV record and publish the custom
 * slug mapping. Mirrors `/api/v1/upload` so both routes produce identical
 * metadata that `functions/file/[id].js` can enforce.
 * @param {ShareEnv} env - Pages environment (needs the `img_url` KV binding).
 * @param {string} key - KV key of the freshly uploaded file.
 * @param {FileMetadata} originalMetadata - The metadata already stored for that key.
 * @param {ShareOptions} options - Result of {@link parseShareOptions}.
 * @param {ShareWriteOptions} [writeOptions]
 * @returns {Promise<FileMetadata>} The metadata that was written.
 * @throws When the requested slug is already taken by another file.
 */
export async function applyShareOptions(env, key, originalMetadata, options, { registerFile = false, beforeKvPut } = {}) {
  const nextMetadata = { ...(originalMetadata || {}) };
  const oldSlug = sanitizeShareSlug(originalMetadata?.shareSlug || '');

  if (options.expiresIn > 0) {
    nextMetadata.shareExpiresAt = Date.now() + options.expiresIn * 1000;
  }


  if (options.slug) {
    nextMetadata.shareSlug = options.slug;
  }

  if (options.password) {
    const salt = randomSalt();
    nextMetadata.sharePasswordSalt = salt;
    nextMetadata.sharePasswordHash = await sha256Hex(`${salt}:${options.password}`);
  }

  if (options.slug) {
    const owner = await findShareSlugOwner(env, options.slug);
    if (owner && owner !== String(key)) {
      throw new Error('自定义短链标识已被占用。');
    }
  }

  if (await isD1Required(env)) {
    if (registerFile) await putRecordIndex(env, key, { metadata: nextMetadata });
    else await writeIndexedShare(env, key, originalMetadata, nextMetadata);
    return nextMetadata;
  }

  // Cloudflare KV metadata 硬上限 1024 字节：像 Telegram 虚拟分片清单
  // （telegramChunks，最大 ~12KB）这类大字段不能塞进 KV metadata，
  // 需存入 KV value，KV metadata 仅保留轻量索引字段；D1 仍写入完整 nextMetadata。
  let kvValue = '';
  let kvMeta = nextMetadata;
  if (
    nextMetadata.telegramChunked ||
    Array.isArray(nextMetadata.telegramChunks) ||
    new TextEncoder().encode(JSON.stringify(nextMetadata)).byteLength > 1000
  ) {
    kvValue = JSON.stringify(nextMetadata);
    const { telegramChunks: _omitChunks, ...compactMeta } = nextMetadata;
    kvMeta = compactMeta;
    if (new TextEncoder().encode(JSON.stringify(kvMeta)).byteLength > 1000) {
      kvMeta = {
        TimeStamp: nextMetadata.TimeStamp,
        ListType: nextMetadata.ListType,
        Label: nextMetadata.Label,
        liked: nextMetadata.liked,
        fileName: String(nextMetadata.fileName || '').slice(0, 120),
        fileSize: nextMetadata.fileSize,
        chunked: nextMetadata.chunked,
        storageType: nextMetadata.storageType,
        ...(nextMetadata.shareSlug ? { shareSlug: nextMetadata.shareSlug } : {}),
        ...(nextMetadata.shareExpiresAt ? { shareExpiresAt: nextMetadata.shareExpiresAt } : {}),
        ...(nextMetadata.sharePasswordSalt ? { sharePasswordSalt: nextMetadata.sharePasswordSalt } : {}),
        ...(nextMetadata.sharePasswordHash ? { sharePasswordHash: nextMetadata.sharePasswordHash } : {}),
      };
    }
  }

  if (beforeKvPut) await beforeKvPut();
  await env.img_url.put(key, kvValue, { metadata: kvMeta });

  // 登记记录索引，使后续按裸 ID 的查找走快路径。与
  // `functions/api/v1/upload.js` 的 applyApiUploadMetadata() 保持完全一致
  // —— 此前这里漏了这一步，导致经分享路径写入的文件在按裸 ID 访问时
  // 退化成"逐前缀串行探测"，虽然结果正确但多花 5~10 次 KV 读。
  // 顺带把 nextMetadata 交给 D1，省掉登记时的 KV 回读。
  await putRecordIndex(env, key, { metadata: nextMetadata, preserveContentSha: !registerFile });

  if (options.slug && oldSlug && oldSlug !== options.slug) {
    try {
      await env.img_url.delete(`${SHARE_SLUG_KEY_PREFIX}${oldSlug}`);
    } catch {
      /* the stale mapping is harmless: it still resolves to this same file */
    }
  }
  if (options.slug) {
    await env.img_url.put(`${SHARE_SLUG_KEY_PREFIX}${options.slug}`, key, {
      metadata: {
        fileId: key,
        updatedAt: Date.now(),
      },
    });
  }

  return nextMetadata;
}

/**
 * Extract the KV key from an upload response payload (`[{ "src": "/file/<key>" }]`).
 * @param {UploadResponse | null} payload - Parsed upload response body.
 */
export function extractUploadKey(payload) {
  const src = Array.isArray(payload) ? payload[0]?.src : payload?.src;
  if (!src) return '';
  const stripped = String(src).replace(/^\/file\//, '');
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

/**
 * Build the share fields that upload responses hand back to the browser.
 *
 * Why this exists: the browser UI used to be the only place that knew which
 * slug it had asked for, so a page refresh — or a history entry restored from
 * localStorage — permanently lost the short link. Returning the canonical
 * summary from the server makes `/s/<slug>` recoverable from the response
 * alone, for every upload path.
 *
 * @param {FileMetadata | null} metadata - The KV metadata actually stored for the file.
 * @param {string} key - KV key of the file, used as the fallback short-link id.
 * @returns `null` when the file carries no share behaviour at all, otherwise
 *   an object whose fields mirror what `functions/file/[[path]].js` enforces.
 *   Every field is optional for callers, so older clients keep working.
 */
export function buildShareSummary(metadata, key) {
  if (!metadata) return null;

  const slug = sanitizeShareSlug(metadata.shareSlug || '');
  const expiresAt = Number(metadata.shareExpiresAt) || 0;
  const hasPassword = Boolean(metadata.sharePasswordHash);

  if (!hasActiveShare(metadata)) return null;

  // `/s/:id` intentionally also accepts a bare file id, so a file without a
  // custom slug still has a working short link.
  const shareTarget = slug || String(key || '');
  if (!shareTarget) return null;

  return {
    shareSlug: slug || '',
    sharePath: `/s/${encodeURIComponent(shareTarget)}`,
    shareExpiresAt: expiresAt || null,
    sharePasswordProtected: hasPassword,
    shareTitle: sanitizeShareText(metadata.shareTitle || '', SHARE_TEXT_LIMITS.title),
    shareDescription: sanitizeShareText(
      metadata.shareDescription || '',
      SHARE_TEXT_LIMITS.description
    ),
  };
}

/**
 * Merge the share summary into an upload response payload in place.
 * The original fields (`src`, `fileName`, `size`, ...) are never touched.
 * @param {UploadResponse | null} payload - Parsed upload response body (array or object).
 * @param {ReturnType<typeof buildShareSummary>} summary - Result of {@link buildShareSummary}.
 * @returns The original payload when no summary is applied, otherwise the updated response item.
 */
export function attachShareSummary(payload, summary) {
  if (!summary) return payload;
  const target = Array.isArray(payload) ? payload[0] : payload;
  if (!target || typeof target !== 'object') return payload;
  return Object.assign(target, summary);
}

/** Metadata keys owned by the share feature; cleared together on revoke. */
const SHARE_METADATA_FIELDS = [
  'shareSlug',
  'shareExpiresAt',
  'shareMaxDownloads',
  'shareDownloadCount',
  'sharePasswordSalt',
  'sharePasswordHash',
  'shareTitle',
  'shareDescription',
];

/**
 * @param {FileMetadata} previous
 * @param {FileMetadata} next
 * @param {boolean} [clear]
 * @returns {string[]}
 */
function changedShareFields(previous, next, clear = false) {
  return SHARE_METADATA_FIELDS.filter(field =>
    field !== 'shareDownloadCount' && (clear || previous?.[field] !== next[field]));
}

async function writeIndexedShare(env, key, previous, next, { clear = false, explicitPassword = false } = {}) {
  const patch = Object.fromEntries(changedShareFields(previous, next, clear)
    .map(field => [field, next[field] ?? null]));
  const guarded=clear || explicitPassword || Object.hasOwn(patch,'sharePasswordHash') || Object.hasOwn(patch,'sharePasswordSalt');
  const expected=guarded ? {hash:previous?.sharePasswordHash || null,salt:previous?.sharePasswordSalt || null} : undefined;
  const result = await updateShareOptions(env, deriveIndexId(key), key, patch, expected);
  if (result.changed) throw shareMutationChanged();
  if (result.conflict) throw new Error('自定义短链标识已被占用。');
  if (!result.ok) throw d1Unavailable();
}

/**
 * Read the current authoritative state after a confirmed management patch
 * and after its cache invalidation. Independent field updates may have
 * occurred concurrently; the patch's input snapshot is not a receipt for
 * those fields. Never repeat the write when this read fails.
 * @param {ShareEnv} env
 * @param {string} key
 * @param {FileMetadata} previous
 * @param {FileMetadata} written
 * @returns {Promise<FileMetadata>}
 */
export async function refreshShareMutationResponse(env, key, previous, written) {
  if (!await isD1Required(env)) return written;
  const writeConfirmed = changedShareFields(previous, written).length > 0;
  try {
    const hit = await getFileRecord(env, deriveIndexId(key), { strict: true });
    if (!hit?.record?.metadata || hit.kvKey !== key || hit.trashedAt) {
      throw new Error('Current file metadata unavailable');
    }
    return hit.record.metadata;
  } catch {
    throw shareResponseUnconfirmed(writeConfirmed);
  }
}

/** 分享标题 / 描述的字数上限（与合集侧 LIMITS 保持一致）。 */
export const SHARE_TEXT_LIMITS = { title: 200, description: 2000 };

/**
 * 归一化一段分享文案。
 *
 * 只做两件事：截断到上限、去掉首尾空白。刻意**不做** HTML 转义或字符过滤
 * —— 文案最终由前端以文本节点渲染（Vue 的 `{{ }}` 本就转义），在这里转义
 * 反而会让用户看到 `&amp;` 这类字面量。
 *
 * @param {unknown} [rawValue] - 用户输入。
 * @param {number} [maxLength] - 允许的最大字符数。
 * @returns 归一化后的字符串（空串表示"不设置"）。
 */
export function sanitizeShareText(rawValue = '', maxLength = 200) {
  const text = String(rawValue ?? '').replace(/\s+$/g, '').replace(/^\s+/g, '');
  if (!text) return '';
  return Array.from(text).slice(0, maxLength).join('');
}

/**
 * Delete the `share_slug:<slug>` mapping, but only when it still points at the
 * file being cleaned up.
 *
 * Without the ownership check a rename would delete the *new* file's mapping
 * while leaving the old one dangling. `functions/api/manage/delete/[id].js`
 * carried its own copy of this logic; both now share this implementation so
 * the two call sites cannot drift apart.
 *
 * @param {ShareEnv} env - Pages environment (needs the `img_url` KV binding).
 * @param {FileMetadata} [metadata] - Metadata of the record whose mapping should go away.
 * @param {string} [kvKey] - KV key that the mapping is expected to point at.
 */
export async function cleanupShareSlugMapping(env, metadata = {}, kvKey = '', { strict = false } = {}) {
  if (!env?.img_url || !kvKey) return;
  const slug = sanitizeShareSlug(metadata?.shareSlug || '');
  if (!slug) return;

  try {
    const mapKey = `${SHARE_SLUG_KEY_PREFIX}${slug}`;
    const mapped = await env.img_url.get(mapKey);
    if (mapped && String(mapped) === String(kvKey)) {
      await env.img_url.delete(mapKey);
    }
  } catch (error) {
    if (strict) throw error;
    console.warn('Failed to cleanup share slug mapping:', error?.message || error);
  }
}

/**
 * Strip every share field from a record and drop its short-link mapping.
 *
 * @param {ShareEnv} env - Pages environment (needs the `img_url` KV binding).
 * @param {string} key - KV key of the record to un-share.
 * @param {FileMetadata} [metadata] - Current metadata of that record.
 * @returns The metadata that was written back (share fields removed).
 */
export async function clearShareOptions(env, key, metadata = {}) {
  const nextMetadata = { ...(metadata || {}) };
  const required = await isD1Required(env);

  if (!required) await cleanupShareSlugMapping(env, nextMetadata, key);

  for (const field of SHARE_METADATA_FIELDS) {
    delete nextMetadata[field];
  }

  if (required) {
    await writeIndexedShare(env, key, metadata, nextMetadata, { clear: true });
  } else if (env?.img_url) {
    await env.img_url.put(key, '', { metadata: nextMetadata });
  }

  return nextMetadata;
}

/**
 * Verify a candidate password against the stored hash.
 *
 * @param {FileMetadata} [metadata] - KV metadata carrying `sharePasswordHash` / `sharePasswordSalt`.
 * @param {string} [password] - Password supplied by the visitor.
 * @returns `'ok'` when accepted, `'missing'` when no password was supplied,
 *   `'invalid'` when it does not match. Callers map these onto 200/401/403.
 */
export async function verifySharePassword(metadata = {}, password = '') {
  if (!metadata?.sharePasswordHash) return 'ok';
  const candidate = String(password || '');
  if (!candidate) return 'missing';

  const expected = await sha256Hex(`${String(metadata.sharePasswordSalt || '')}:${candidate}`);
  return timingSafeEqual(String(metadata.sharePasswordHash || ''), expected) ? 'ok' : 'invalid';
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Whether a record carries share configuration, including expired shares.
 * Download counts can survive a revoke and do not indicate a configured share.
 * @param {FileMetadata} [metadata] - KV metadata of the record.
 */
export function hasActiveShare(metadata = {}) {
  if (!metadata) return false;
  return Boolean(
    sanitizeShareSlug(metadata.shareSlug || '')
    || Number(metadata.shareExpiresAt) > 0
    // Historical quota-only records still identify an existing share.
    || Number(metadata.shareMaxDownloads) > 0
    || metadata.sharePasswordHash
  );
}

/**
 * Create a random password hash pair for the share password.
 * Exposed so the management endpoint can patch a password in place without
 * going through the whole {@link applyShareOptions} pipeline.
 * @param {string} password - Plaintext password.
 * @returns `{ sharePasswordSalt, sharePasswordHash }`.
 */
export async function buildPasswordFields(password) {
  const salt = randomSalt();
  return {
    sharePasswordSalt: salt,
    sharePasswordHash: await sha256Hex(`${salt}:${password}`),
  };
}

/**
 * Apply a partial patch to a record's share configuration.
 *
 * This is the write path behind `POST /api/manage/share/:id`, where the UI
 * needs field-level granularity: "change the expiry but leave the password
 * alone". {@link applyShareOptions} cannot express that — it is a create-time
 * function that only ever adds fields.
 *
 * Unspecified patch keys (`undefined`) leave the current value untouched. An
 * explicit value of `0` / `''` / `null` **clears** the field, which is how the
 * UI removes a download cap, a password or a custom slug.
 *
 * @param {ShareEnv} env - Pages environment (needs the `img_url` KV binding).
 * @param {string} key - KV key of the record.
 * @param {FileMetadata} [metadata] - Current metadata.
 * @param {SharePatch} [patch] - Partial share config; expiresIn is seconds from
 * now. A null/empty password, slug, title or description clears that field.
 * @returns {Promise<FileMetadata>} The metadata that was written.
 * @throws When the requested slug is already owned by a different file.
 */
export async function patchShareOptions(env, key, metadata = {}, patch = {}) {
  const nextMetadata = { ...(metadata || {}) };
  const oldSlug = sanitizeShareSlug(nextMetadata.shareSlug || '');

  if (Object.prototype.hasOwnProperty.call(patch, 'expiresIn')) {
    const expiresIn = Number(patch.expiresIn) || 0;
    if (expiresIn > 0) {
      nextMetadata.shareExpiresAt = Date.now() + expiresIn * 1000;
    } else {
      delete nextMetadata.shareExpiresAt;
    }
  }


  if (Object.prototype.hasOwnProperty.call(patch, 'password')) {
    const password = String(patch.password || '');
    if (password) {
      Object.assign(nextMetadata, await buildPasswordFields(password));
    } else {
      delete nextMetadata.sharePasswordSalt;
      delete nextMetadata.sharePasswordHash;
    }
  }

  // 分享文案：空串 = 清除（回退到"显示真实文件名"），与 slug / password 同语义
  if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
    const title = sanitizeShareText(patch.title, SHARE_TEXT_LIMITS.title);
    if (title) nextMetadata.shareTitle = title;
    else delete nextMetadata.shareTitle;
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
    const description = sanitizeShareText(patch.description, SHARE_TEXT_LIMITS.description);
    if (description) nextMetadata.shareDescription = description;
    else delete nextMetadata.shareDescription;
  }

  let newSlug = oldSlug;
  if (Object.prototype.hasOwnProperty.call(patch, 'slug')) {
    const requested = sanitizeShareSlug(patch.slug || '');
    if (requested) {
      const owner = await findShareSlugOwner(env, requested);
      if (owner && owner !== String(key)) {
        throw new Error('自定义短链标识已被占用。');
      }
    }
    newSlug = requested;
    if (newSlug) {
      nextMetadata.shareSlug = newSlug;
    } else {
      delete nextMetadata.shareSlug;
    }
  }

  if (await isD1Required(env)) {
    await writeIndexedShare(env, key, metadata, nextMetadata, {explicitPassword:Object.hasOwn(patch,'password')});
    return nextMetadata;
  }

  await env.img_url.put(key, '', { metadata: nextMetadata });
  // 顺带把 nextMetadata 交给 D1，省掉登记时的 KV 回读
  await putRecordIndex(env, key, { metadata: nextMetadata, preserveContentSha: true });

  // 旧 slug 的映射在「改名」与「清除 slug」两种情况下都要回收。
  if (oldSlug && oldSlug !== newSlug) {
    try {
      const mapKey = `${SHARE_SLUG_KEY_PREFIX}${oldSlug}`;
      const mapped = await env.img_url.get(mapKey);
      if (!mapped || String(mapped) === String(key)) {
        await env.img_url.delete(mapKey);
      }
    } catch {
      /* 残留映射无害：它仍指向本文件 */
    }
  }

  if (newSlug) {
    await env.img_url.put(`${SHARE_SLUG_KEY_PREFIX}${newSlug}`, key, {
      metadata: { fileId: key, updatedAt: Date.now() },
    });
  }

  return nextMetadata;
}

/**
 * Build the admin-facing record for one shared file.
 *
 * @param {FileMetadata} [metadata] - Normalized metadata of the record.
 * @param {string} [kvKey] - KV key of the record.
 * @returns A flat object safe to serialize to the admin UI.
 */
export function buildShareRecord(metadata = {}, kvKey = '') {
  const slug = sanitizeShareSlug(metadata.shareSlug || '');
  const shareTarget = slug || String(kvKey || '');

  const expiresAt = Number(metadata.shareExpiresAt) || 0;
  const expired = expiresAt > 0 && Date.now() > expiresAt;

  return {
    kvKey: String(kvKey || ''),
    id: String(kvKey || '').replace(/^[a-z]+:/, ''),
    fileName: metadata.fileName || String(kvKey || ''),
    fileSize: Number(metadata.fileSize) || 0,
    fileType: metadata.fileType || 'document',
    storageType: metadata.storageType || metadata.storage || 'telegram',
    shareSlug: slug,
    sharePath: shareTarget ? `/s/${encodeURIComponent(shareTarget)}` : '',
    shareExpiresAt: expiresAt || null,
    passwordProtected: Boolean(metadata.sharePasswordHash),
    shareTitle: String(metadata.shareTitle || ''),
    shareDescription: String(metadata.shareDescription || ''),
    createdAt: Number(metadata.TimeStamp) || null,
    active: !expired,
    expired,
  };
}

