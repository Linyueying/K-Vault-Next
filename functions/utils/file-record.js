// @ts-check
import { d1Unavailable, isD1Required } from './d1-authority.js';
/**
 * 文件记录定位工具 — 公共底座（D1 优先，KV 兜底）
 *
 * ============================================================================
 * 架构（A 方案：全新部署，D1 为元数据主源）
 * ============================================================================
 *
 *   D1 `files` 表  ── 第一条数据源（上传时写入，见 registerFileRecord）
 *   KV  `img_url`  ── 非 D1 权威兼容模式的兜底；权威模式不回落 KV
 *
 * 读取顺序：非 D1 权威兼容模式下，D1 → miss → KV 前缀探测；
 *           D1 权威模式下，D1 miss 即未命中，D1 不可用时抛错。
 * 写入顺序：非 D1 权威兼容模式保留调用方既有的 KV 写入及 D1 登记顺序；
 *           D1 权威模式不写 KV；D1 不可用或登记失败不降级到 KV。
 *
 * ============================================================================
 * 为什么保留 KV 探测回落
 * ============================================================================
 *   1. 非 D1 权威兼容模式下，D1 未绑定（env.DB 不存在）时仍可读写旧 KV
 *      记录；已启用 D1 权威模式时，缺少 D1 绑定不恢复旧 KV 读写。
 *   2. 非 D1 权威兼容模式下，D1 登记失败时调用方先前写入的 KV 记录仍可
 *      被回落读取；D1 权威模式不把写入失败视为降级到 KV 的许可。
 *
 * ============================================================================
 * 与历史版本的接口兼容
 * ============================================================================
 * 下列导出函数保留现有生产调用的接口及返回值形状。
 *
 *   getRecordWithKey(env, fileId, opts)   → { record, kvKey }
 *   putRecordIndex(env, kvKey, opts)      → 登记回执 | undefined
 *   deleteRecordIndex(env, fileId)        → void
 *
 * 语义变化（有意为之）：
 *   · putRecordIndex 在 D1 模式登记显式提供的完整元数据并返回回执；
 *     不通过旧 KV 副本补全。D1 权威模式不可用时抛错。
 *   · deleteRecordIndex 是 no-op；D1 主键即索引，不再需要 idxt: 旁挂键。
 */

import {
  isD1Enabled,
  getFileRecord,
  rowToRecord,
  getFileRecordsByIds,
  putFileRecord,
  deleteFileRecord,
  listFileRecords,
  listFolderMarkers,
  folderFileCounts,
  upsertFolderMarker,
  deleteFolderMarkers,
  moveFolderTree,
  clearFolderPath,
} from './metadata-d1.js';
import { shouldWriteKvLegacySync } from './runtime-config.js';
import {
  forgetRecordCache,
  lookupRecordCache,
  writeRecordCache,
} from './record-cache.js';

/** @typedef {import('./metadata-d1.js').D1FileRow} D1FileRow */
/** @typedef {import('./metadata-d1.js').FileMetadata} FileMetadata */
/** @typedef {import('./metadata-d1.js').FileWriteOptions} FileWriteOptions */
/** @typedef {{name: string, metadata: FileMetadata, bundleRow?: number}} ListedFile */
/** @typedef {{metadata: FileMetadata, value?: unknown}} FileRecord */
/** @typedef {{record: FileRecord|null, kvKey: string, trashedAt?: number}} FileLookup */
/** @typedef {{metadata: FileMetadata|null, value?: unknown}} RawKvFileRecord */
/** @typedef {{ok: boolean, error?: string}} FileRegistrationResult */

/**
 * @typedef {object} FileLookupOptions
 * @property {string[]} [prefixes] Candidate prefix order; the first KV hit with metadata wins.
 * @property {boolean} [forceAll] Bypass cache reads and expand every prefix on KV fallback; D1 still runs first.
 * @property {boolean} [skipIndex] Skip the D1 authority check/query; combine with fresh to bypass cached records.
 * @property {boolean} [strictIndex] Surface D1 query failures instead of treating them as misses.
 * @property {boolean} [fresh] Skip cache reads and metadata-cache writes; a final miss can still write the negative cache.
 * @property {boolean} [includeTrashed] Include the original record on a tombstone hit.
 * @property {(info: {indexed: boolean, kvKey: string}) => void} [onIndexHit]
 * @property {Promise<unknown>[]} [background] Cache writes that the caller can defer via waitUntil.
 */

/**
 * 存储前缀列表。顺序与调用点原有实现保持一致（v1/upload.js 另有顺序，
 * 通过 buildCandidateKeys 的 prefixes 参数传入，不在此处强行统一）。
 */
export const STORAGE_PREFIXES = [
  'img:',
  'vid:',
  'aud:',
  'doc:',
  'r2:',
  's3:',
  'discord:',
  'hf:',
  'webdav:',
  'github:',
  'telegram:',
  '',
];

// ============================================================================
// 回滚模式：KV 元数据写入的统一闸门
// ============================================================================

/**
 * 写入文件元数据到 KV —— 受「存储回滚模式」开关控制。
 *
 * ============================================================================
 * 为什么需要这个函数（而不是在 9 个写入点各自 if 一下）
 * ============================================================================
 *
 * 全部上传 / 改名 / 移动 / 删除路径都是同一个动作：
 *
 *     await env.img_url.put(kvKey, '', { metadata });
 *
 * 如果让每个调用点各自写 `if (await shouldWriteKvLegacy(env)) {...}`，
 * 就会有两个问题：
 *
 *   1. **判定方式漂移**。总有人会写成 `if (env.KV_LEGACY_WRITE)`，
 *      从而完全绕过后台开关 —— 这类「以为关了其实没关」的回归极难发现。
 *   2. **每次多一次 KV 读**。`shouldWriteKvLegacy` 是异步的（要回源 KV
 *      读 `config:storage`），而它要保护的正是稀缺的 KV 额度。
 *      用读额度换写额度，账面上不划算。
 *
 * 这里同时解决两者：判定收敛到唯一一处，且优先走
 * `shouldWriteKvLegacySync()` 的**分组配置镜像**（零 KV 往返）。
 * 只有镜像未命中（本 isolate 还没读过任何运行时配置）才回源一次。
 *
 * ============================================================================
 * 与 `putRecordIndex` 的兼容写入契约
 * ============================================================================
 *
 * 本次不调整各调用方既有写入次序。本函数返回是否写入 KV；
 * D1 登记始终由调用方显式提供完整 metadata，不回读旧 KV 副本。
 *
 * @param {any} env
 * @param {string} kvKey
 * @param {object} metadata
 * @returns {Promise<boolean>} 是否真的写了 KV（false = 回滚模式已关闭）
 */
export async function putKvFileMetadata(env, kvKey, metadata, value = '') {
  if (!env?.img_url?.put || !kvKey) return false;

  // 先试零成本判定；未命中镜像才付一次 KV 读。
  // 明确关闭时直接返回：无论 D1 权威标记如何，这里都不会写 KV，
  // 所以不必为一个纯控制面探针再付一次 KV 读。
  const mirrored = shouldWriteKvLegacySync(env);
  if (mirrored === false) return false;
  if (await isD1Required(env)) return false;
  /** @type {boolean|null} */
  let allow = mirrored;
  if (allow === null) {
    try {
      const { shouldWriteKvLegacy } = await import('./runtime-config.js');
      allow = await shouldWriteKvLegacy(env);
    } catch (e) {
      // 判定失败 → 保守起来继续写（多花额度比丢记录安全）
      console.warn('putKvFileMetadata: fallback to write, reason:', e?.message || e);
      allow = true;
    }
  }

  if (!allow) {
    // 明确关闭：**不再写 KV**。D1 是唯一数据源，这是用户的显式选择。
    // 不在这里 "顺手写一次兜底" —— 那会让开关失去意义，也会让监控里
    // 的 KV 写量分不清是开关没生效还是 D1 在抖动。
    return false;
  }

  const kvValue = typeof value === 'string' ? value : '';
  await env.img_url.put(kvKey, kvValue, { metadata });

  // 元数据刚变（多为分享设置改动）：作废记录快路径缓存，
  // 否则「已改密码」在 TTL 内不生效。
  await forgetRecordCache(env, String(kvKey)).catch(() => {});

  return true;
}

/** Legacy keys used only by file purge and migration cleanup. */
export const DOWNLOAD_COUNT_PREFIX = 'dlc:';

/**
 * 判断 ID 是否已经带有已知存储前缀。
 * @param {string} fileId
 * @param {string[]} prefixes
 * @returns {boolean}
 */
export function hasStoragePrefix(fileId, prefixes = STORAGE_PREFIXES) {
  const value = String(fileId || '');
  return prefixes.some((prefix) => prefix && value.startsWith(prefix));
}

/**
 * 构造候选 key 列表（保留调用方原有的前缀顺序语义）。
 * @param {string} fileId
 * @param {{prefixes?: string[], forceAll?: boolean}} options
 * @returns {string[]}
 */
export function buildCandidateKeys(fileId, options = {}) {
  const value = String(fileId || '');
  const prefixes = Array.isArray(options.prefixes) ? options.prefixes : STORAGE_PREFIXES;
  const forceAll = options.forceAll === true;

  if (!forceAll && hasStoragePrefix(value, prefixes)) {
    return [value];
  }
  return prefixes.map((prefix) => `${prefix}${value}`);
}

/**
 * 从实际 kvKey 反推索引用的"裸 ID"。
 * 带前缀则剥离前缀；无前缀（如 Telegram 的 `${fileId}.${ext}`）原样返回。
 * @param {string} kvKey
 * @param {string[]} prefixes
 * @returns {string}
 */
export function deriveIndexId(kvKey, prefixes = STORAGE_PREFIXES) {
  const value = String(kvKey || '');
  for (const prefix of prefixes) {
    if (prefix && value.startsWith(prefix)) {
      return value.slice(prefix.length);
    }
  }
  return value;
}

// ============================================================================
// 列表侧
// ============================================================================

/**
 * 把 D1 行转成与 KV `getWithMetadata` 逐字段同形的 `{ name, metadata }`。
 *
 * **为什么必须同形**：`file-list.js` 的 `normalizeKey(key)` 读 `key.name` 与
 * `key.metadata.*`；`share-options.js` 的 `buildShareRecord(metadata, kvKey)`
 * 也读 `metadata.*` + kvKey。只要这里形状对齐，所有下游（列表、分享总览、
 * 合集成员）就能在 D1 / KV 两种数据源上跑同一套代码，零分支。
 *
 * @param {D1FileRow} row - D1 files 表行
 * @returns {ListedFile}
 */
export function d1FileToKey(row) {
  const kvKey = row.kv_key || '';
  const id = row.id || deriveIndexId(kvKey);

  // storage_key 是存储内的对象名；KV metadata 缺它会定位不到文件，
  // 故此处必须回填（与原 rowToRecord 的字段命名保持一致）。
  const storage = String(row.storage || 'telegram').toLowerCase();
  const storageFields = {};
  if (row.storage_key) {
    if (storage === 'r2') storageFields.r2Key = row.storage_key;
    else if (storage === 's3') storageFields.s3Key = row.storage_key;
    else if (storage === 'huggingface') storageFields.hfPath = row.storage_key;
    else if (storage === 'webdav') storageFields.webdavPath = row.storage_key;
    else if (storage === 'github') storageFields.githubStorageKey = row.storage_key;
  }

  let extra = {};
  if (row.storage_extra) {
    try {
      extra = JSON.parse(row.storage_extra) || {};
    } catch {
      /* 脏数据忽略 */
    }
  }

  /** @type {FileMetadata} */
  const metadata = {
    fileName: row.file_name,
    fileSize: Number(row.file_size) || 0,
    TimeStamp: row.uploaded_at,
    storageType: storage,
    storage,
    folderPath: row.folder_path || '',
    ListType: row.list_type || 'None',
    Label: row.label || 'None',
    liked: Boolean(row.liked),
    ...storageFields,
    ...extra,
  };

  if (row.share_slug) metadata.shareSlug = row.share_slug;
  if (row.share_password_salt) metadata.sharePasswordSalt = row.share_password_salt;
  if (row.share_password_hash) metadata.sharePasswordHash = row.share_password_hash;
  if (row.share_expires_at) metadata.shareExpiresAt = row.share_expires_at;
  if (row.share_max_downloads) metadata.shareMaxDownloads = row.share_max_downloads;
  // Keep list display aligned with rowToRecord; persisted text takes
  // precedence over legacy storage_extra, with its existing empty fallback.
  if (row.share_title) metadata.shareTitle = row.share_title;
  if (row.share_description) metadata.shareDescription = row.share_description;

  // `name` 必须是 kvKey：下游 buildShareRecord / 下载定位都依赖它，
  // 回退到裸 ID 会让分享链接指不到文件。
  return { name: kvKey || id, metadata };
}

/**
 * 【新函数】列出一页文件（D1 优先，未绑定返回 disabled 让调用方回落 KV）。
 *
 * 返回体刻意保持中立：不套 `normalizeKey`，因为归一化（storageType /
 * fileType / folderPath 推导）是 `file-list.js` 的职责，放在数据层会造成
 * 两处规则漂移 —— 正是 `file-list.js` 文件头注释里担心的那种幽灵条目。
 *
 * @param {any} env
 * @param {{
 *   storage?: string,
 *   prefix?: string,
 *   folderPath?: string,
 *   limit?: number,
 *   offset?: number,
 *   sort?: string,
 *   requireD1?: boolean
 * }} options
 * @returns {Promise<{files: ListedFile[], total: number, disabled?: boolean, error?: string}>}
 */
export async function listRecordsPage(env, options = {}) {
  if (!isD1Enabled(env)) {
    if (options.requireD1) throw d1Unavailable();
    return { files: [], total: 0, disabled: true };
  }

  const page = await listFileRecords(env, options);
  if (page.error !== undefined || page.disabled) {
    if (options.requireD1 || await isD1Required(env)) throw d1Unavailable();
    // 查询失败也回落 KV —— 宁可慢一点列出文件，也不能让面板空白
    return { files: [], total: 0, disabled: true, error: page.error };
  }

  return {
    files: (page.rows || []).map(d1FileToKey),
    total: page.total || 0,
  };
}

/**
 * 【新函数】不限量拉取全部文件（供统计 / 文件夹树 / 分享总览使用）。
 *
 * 内部按 200 一批翻页（D1 单次 LIMIT 上限），避免一次查询拉爆内存。
 * D1 未绑定时返回 `{ disabled: true }`，调用方回落 `listAllKeys`。
 *
 * @param {any} env
 * @param {{storage?: string, folderPath?: string, sort?: string, batchSize?: number, requireD1?: boolean}} options
 * @returns {Promise<{files: ListedFile[], total: number, disabled?: boolean, error?: string}>}
 */
export async function listAllRecords(env, options = {}) {
  if (!isD1Enabled(env)) {
    if (options.requireD1) throw d1Unavailable();
    return { files: [], total: 0, disabled: true };
  }

  const batchSize = Math.min(Math.max(Number(options.batchSize) || 200, 1), 200);
  const files = [];
  let offset = 0;
  let total = null;

  // 上限保护：即使数据异常也不会无限循环
  for (let guard = 0; guard < 10000; guard += 1) {
    // 注意：这里直接调 listFileRecords（返回原始行），不能走 listRecordsPage ——
    // 后者也会转换形状，套两层会让 offset 推进与 raw 行数脱钩。
    const page = await listFileRecords(env, { ...options, limit: batchSize, offset });
    if (page.error !== undefined || page.disabled) {
      if (options.requireD1 || await isD1Required(env)) throw d1Unavailable();
      return { files: [], total: 0, disabled: true, error: page.error };
    }
    if (total === null) total = page.total || 0;

    const rows = page.rows || [];
    if (!rows.length) break;

    files.push(...rows.map(d1FileToKey));
    offset += rows.length;
    if (offset >= (page.total || 0)) break;
  }

  return { files, total: total || files.length };
}

// ============================================================================
// 写入侧
// ============================================================================

/**
 * 登记一条文件记录到 D1（主源）。
 *
 * 【新函数】供各上传点在写完 KV 元数据后调用。拿完整 metadata 直接入库，
 * 不回读 KV（零额外读）。
 *
 * @param {any} env
 * @param {string} kvKey - 实际 KV key（如 `r2:xxx.png`）
 * @param {FileMetadata} metadata - 与 KV metadata 同结构
 * @param {FileWriteOptions & {indexId?: string, prefixes?: string[]}} [options]
 * @returns {Promise<FileRegistrationResult>}
 */
export async function registerFileRecord(env, kvKey, metadata, options = {}) {
  if (!isD1Enabled(env) || !kvKey || !metadata) {
    return { ok: false, error: 'd1-disabled' };
  }
  const prefixes = Array.isArray(options.prefixes) ? options.prefixes : STORAGE_PREFIXES;
  const id = options.indexId !== undefined
    ? String(options.indexId)
    : deriveIndexId(kvKey, prefixes);

  if (!id) return { ok: false, error: 'empty-id' };
  return putFileRecord(env, id, kvKey, metadata, options);
}

/**
 * 登记调用方显式提供的文件元数据。
 * 兼容模式缺 D1 时仍为 no-op；普通部署有 D1 绑定时必须确认单行登记，
 * 不因标记暂不可见而降级，强制模式缺 D1 也抛错。
 * 不再从旧 KV 副本回读隐式登记：副本可能属于已删除的文件，或缺少
 * D1 中最新的分享设置。维护迁移读取旧记录不经过这个隐式入口。
 *
 * @param {any} env
 * @param {string} kvKey
 * @param {FileWriteOptions & {prefixes?: string[], id?: string, indexId?: string, metadata: FileMetadata}} options
 * @returns {Promise<FileRegistrationResult|undefined>} D1 登记回执或兼容模式的 no-op。
 */
export async function putRecordIndex(env, kvKey, options) {
  if (!kvKey) return;
  if (!options?.metadata) throw new TypeError('putRecordIndex requires explicit metadata');

  // 记录刚登记/更新 → 该 ID 的「不存在」结论立即作废，
  // 免得负缓存把一次 15 秒窗口内的新上传钉成 404。
  forgetNotFound(String(kvKey));

  // 同理作废记录快路径缓存：元数据刚变（可能是新登记，可能是改了分享设置），
  // 旧副本必须立刻失效，否则下载会在 TTL 内读到过期元数据。
  await forgetRecordCache(env, [String(kvKey), options?.id]).catch(() => {});

  // A bound D1 remains the registration authority even if the cached
  // admission marker becomes temporarily invisible during a provider write.
  // Missing D1 still respects the original flag/authority fence.
  const required = isD1Enabled(env) || await isD1Required(env);
  if (!isD1Enabled(env)) {
    if (required) throw d1Unavailable();
    return;
  }

  const result = await registerFileRecord(env, kvKey, options.metadata, { ...options, requireConfirmed: required });
  if (required && !result.ok) throw d1Unavailable();
  return result;
}

/**
 * 【兼容函数】删除索引键。D1 模式下 no-op（索引即主键）。
 * @param {any} env
 * @param {string} fileId
 * @returns {Promise<void>} 兼容空操作，不删除文件记录。
 */
export async function deleteRecordIndex(env, fileId) {
  // 兼容层：D1 无独立索引，无需清理。
  // 真正删除记录由 deleteFileRecord 完成（见 manage/delete）。
  return;
}

/**
 * 【新函数】删除 D1 中的文件记录（含计数，随行删除）。
 * @param {any} env
 * @param {string} id - 裸 ID
 * @param {{expectedLocation?: import('./metadata-d1.js').FileLocation}} [options] 可传预期位置，用于条件删除。
 * @returns {Promise<boolean>}
 */
export async function removeFileRecord(env, id, options) {
  const removed = await deleteFileRecord(env, id, options);
  // 删除必须同步失效 —— 否则缓存副本会让已删文件在 TTL 内继续可下载。
  await forgetRecordCache(env, String(id || '')).catch(() => {});
  return removed;
}

// ============================================================================
// 读取侧
// ============================================================================

// ============================================================================
// 未命中负缓存（isolate 内存）
// ============================================================================
// 为什么不用 KV 存负缓存：KV 写入额度有限（免费版 1000 次/天），
// 而「不存在的 ID」几乎无穷多 —— 把负路径写进 KV 等于把放大攻击
// 从「KV 读」转移到更稀缺的「KV 写」。isolate 内存天然按 isolate 收敛，
// 且进程回收即清空，不需要额外清理逻辑。
//
// 上限刻意压得很小：它只服务于「同一个失效链接被反复访问」这类热点，
// 随机 ID 扫站不会命中，也不该被缓存占用内存。
const NOT_FOUND_TTL_MS = 15 * 1000;
const NOT_FOUND_MAX_ENTRIES = 256;
const notFoundCache = new Map(); // fileId -> expiresAt

/** 该 ID 是否刚被确认不存在。 */
function isNotFoundCached(value) {
  if (!value) return false;
  const expiresAt = notFoundCache.get(value);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  notFoundCache.delete(value);
  return false;
}

/** 让某个 ID 的负缓存结论失效（写入 / 删除后立即调用）。 */
function forgetNotFound(value) {
  if (!value) return;
  notFoundCache.delete(value);
  // 带前缀的键可能对应裸 ID 的探测结果（如 `r2:x.jpg` ← `x.jpg`），
  // 这里顺带清掉按前缀剥离后的形态，避免刚写的记录在裸 ID 路径被挡住。
  const idx = String(value).indexOf(':');
  if (idx > 0 && idx < String(value).length - 1) {
    notFoundCache.delete(String(value).slice(idx + 1));
  }
}

/** 记下「这个 ID 不存在」。 */
function rememberNotFound(value) {
  if (!value) return;
  if (notFoundCache.size >= NOT_FOUND_MAX_ENTRIES) {
    // Map 保持插入顺序，第一个即最旧 —— 淘汰它维持上限
    const oldest = notFoundCache.keys().next().value;
    if (oldest !== undefined) notFoundCache.delete(oldest);
  }
  notFoundCache.set(value, Date.now() + NOT_FOUND_TTL_MS);
}

/**
 * 合并 KV value 中保存的完整 JSON 元数据到 record.metadata。
 *
 * Cloudflare KV metadata 硬上限 1024 字节，分片上传（尤其是 Telegram 虚拟分片
 * 清单 `telegramChunks`）会把完整元数据 JSON 存入 KV value，KV metadata 仅放
 * 轻量索引字段。这里把 value 中的完整字段作为底稿、metadata 覆盖其上（保留后续
 * 改名/点赞/分享设置的最新值），让纯 KV 环境与 D1 环境读取到完全同形的 metadata。
 * @param {RawKvFileRecord|null} record
 * @returns {RawKvFileRecord|null} 未识别到 JSON 或无元数据时原样返回。
 */
export function hydrateKvRecord(record) {
  if (!record || !record.metadata) return record;
  if (typeof record.value !== 'string' || !record.value.startsWith('{')) return record;
  try {
    const parsed = JSON.parse(record.value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        ...record,
        metadata: { ...parsed, ...record.metadata },
      };
    }
  } catch {
    // 非 JSON payload，保持原样
  }
  return record;
}

function trashLookup(hit, trashedAt, options) {
  return { record: options.includeTrashed ? hit.record : null, kvKey: hit.kvKey, trashedAt };
}

/**
 * Invalidate both the prefixed key and its derived bare ID after a mutation.
 * @param {Parameters<typeof forgetRecordCache>[0]} env Cache bindings from the current Pages request.
 * @param {string} kvKey
 * @returns {Promise<void>}
 */
export async function invalidateFileLookup(env, kvKey) {
  const id = deriveIndexId(kvKey);
  forgetNotFound(kvKey);
  await forgetRecordCache(env, [kvKey, id]);
}

/**
 * A failed upload response may have arrived after its file record committed.
 * @param {Parameters<typeof getRecordWithKey>[0]} env
 * @param {string} key Provider-qualified metadata key.
 * @returns {Promise<boolean>} False on lookup failure, an existing record, a tombstone, or no key.
 */
export async function canDiscardUncommittedFile(env, key) {
  if (!key) return false;
  try {
    const result = await getRecordWithKey(env, key, { fresh: true, strictIndex: true, includeTrashed: true });
    return !result.record && !result.trashedAt;
  } catch {
    return false;
  }
}

// Snapshot bundle members do not use the compatibility KV fallback once D1
// is authoritative. Read fresh rows together and replay the original order.
export async function tryReadAuthoritativeBundleMembers(env, fileIds) {
  if (!isD1Enabled(env) || fileIds.length < 2 || fileIds.length > 100) return null;
  try {
    if (!(await isD1Required(env))) return null;
    const ids = fileIds.map(fileId => deriveIndexId(fileId));
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    const hits = uniqueIds.length ? await getFileRecordsByIds(env, uniqueIds) : new Map();
    return ids.map(id => {
      const hit = hits.get(id);
      return hit && !hit.trashedAt ? hit : { record: null };
    });
  } catch {
    // Preserve the sequential lookup's individual failure and fallback behavior.
    return null;
  }
}

/**
 * 带 D1 优先的记录定位。
 *
 * 行为契约（**返回值形状与历史版本逐字段一致**）：
 *   - 默认先查 D1；非权威兼容模式未命中或未绑定 D1 时才回落 KV 前缀探测
 *   - D1 权威模式未命中不回落 KV，D1 不可用时抛错；显式 skipIndex 选项保留既有绕过语义
 *   - 找不到    → 返回 { record: null, kvKey: fileId }
 *
 * @param {any} env Pages runtime bindings, including the compatibility KV fallback.
 * @param {string} fileId
 * @param {FileLookupOptions} [options]
 * @returns {Promise<FileLookup>}
 */
export async function getRecordWithKey(env, fileId, options = {}) {
  const value = String(fileId || '');
  const authoritative = !options.skipIndex && await isD1Required(env);
  if (authoritative && !isD1Enabled(env)) throw d1Unavailable();
  const prefixes = Array.isArray(options.prefixes) ? options.prefixes : STORAGE_PREFIXES;

  // ---------- 路径 0：未命中负缓存（isolate 内存） ----------
  // 一个不存在的裸 ID 会被展开成约 11 个 KV 候选键并发探测 —— 也就是说
  // 扫站/旧链接反复刷新这类「负路径」比正常下载更贵。这里给「确定不存在」
  // 的 ID 一个很短的记忆窗口，让重复请求退化成 O(1)。
  //
  // TTL 刻意只有 15 秒：它是**优化**而非权威判定，窗口过长会让
  // 「刚上传完立刻访问」之类的边界出现假 404。
  if (!authoritative && !options.forceAll && !options.fresh && !options.includeTrashed && isNotFoundCached(value)) {
    if (typeof options.onIndexHit === 'function') {
      options.onIndexHit({ indexed: false, kvKey: value });
    }
    return { record: null, kvKey: value };
  }

  // ---------- 路径 0.5：记录快路径缓存（延迟优化 P0-2） ----------
  // 命中即省掉一次 D1 跨洋 SELECT —— 这正是「点了之后很久才开始下」里
  // 最先该砍掉的一跳。forceAll 表示调用方要**权威结果**，一律跳过。
  //
  // 注意：只有「无密码 / 无有效期」的记录会被缓存
  // （判定见 record-cache.js 的 isCacheableRecord），受保护文件的闸门
  // 永远走真实数据源，不存在陈旧读取绕过权限的可能。
  if (!authoritative && !options.forceAll && !options.fresh && !options.includeTrashed) {
    const cached = await lookupRecordCache(env, value);
    if (cached?.record?.metadata) {
      if (typeof options.onIndexHit === 'function') {
        options.onIndexHit({ indexed: true, kvKey: cached.kvKey });
      }
      return cached;
    }
  }

  // ---------- 路径 A：D1 优先 ----------
  if (isD1Enabled(env) && !options.skipIndex) {
    const id = deriveIndexId(value, prefixes);
    const hit = await getFileRecord(env, id, { strict: authoritative || options.strictIndex === true }).catch(error => {
      if (authoritative) throw d1Unavailable();
      throw error;
    });
    if (hit) {
      if (hit.trashedAt) return trashLookup(hit, hit.trashedAt, options);
      if (!authoritative && !options.fresh && !options.includeTrashed) await writeRecordCache(env, value, hit, options.background);
      if (typeof options.onIndexHit === 'function') {
        options.onIndexHit({ indexed: true, kvKey: hit.kvKey });
      }
      return hit;
    }
    if (authoritative) return { record: null, kvKey: value };
  }

  if (!env?.img_url) {
    // 没有 KV 兜底可查，D1 又未命中 → 确实不存在
    rememberNotFound(value);
    return { record: null, kvKey: value };
  }

  // ---------- 路径 B：带前缀，直查 KV ----------
  if (hasStoragePrefix(value, prefixes) && !options.forceAll) {
    const record = hydrateKvRecord(await env.img_url.getWithMetadata(value));
    if (record?.metadata) {
      if (record.metadata.trashedAt) {
        return trashLookup({ record, kvKey: value }, record.metadata.trashedAt, options);
      }
      if (!options.fresh && !options.includeTrashed) await writeRecordCache(env, value, { record, kvKey: value }, options.background);
      return { record, kvKey: value };
    }
    return { record: null, kvKey: value };
  }

  // ---------- 路径 C：裸 ID，并发探测 KV ----------
  // 候选集合与命中优先级沿用原有语义与顺序；并发只改变等待方式。
  const candidateKeys = buildCandidateKeys(value, {
    prefixes,
    forceAll: options.forceAll === true,
  });
  const probed = await Promise.all(
    candidateKeys.map((key) => env.img_url.getWithMetadata(key).catch(() => null))
  );

  const hitIndex = probed.findIndex((record) => record?.metadata);
  if (hitIndex !== -1) {
    const key = candidateKeys[hitIndex];
    const hitRecord = hydrateKvRecord(probed[hitIndex]);
    if (hitRecord.metadata.trashedAt) {
      return trashLookup({ record: hitRecord, kvKey: key }, hitRecord.metadata.trashedAt, options);
    }
    if (!options.fresh && !options.includeTrashed) {
      await writeRecordCache(env, value, { record: hitRecord, kvKey: key }, options.background);
    }
    if (typeof options.onIndexHit === 'function') {
      options.onIndexHit({ indexed: false, kvKey: key });
    }
    return { record: hitRecord, kvKey: key };
  }

  // 全候选键均未命中 → 该 ID 确实不存在，记入负缓存
  rememberNotFound(value);
  if (typeof options.onIndexHit === 'function') {
    options.onIndexHit({ indexed: false, kvKey: value });
  }
  return { record: null, kvKey: value };
}

// ============================================================================
// 下载计数
// ============================================================================

/**
 * 取文件夹统计（D1 版，直接给出 buildFolderNodes 所需的 folders 映射）。
 * @param {any} env
 * @param {Parameters<typeof folderFileCounts>[1]} [options] - 可选存储筛选、标记批量读取及成功回执校验
 * @returns {ReturnType<typeof folderFileCounts>}
 */
export async function listFolderStats(env, options = {}) {
  if (!isD1Enabled(env)) return { folders: {}, disabled: true };
  return folderFileCounts(env, options);
}

/**
 * 取文件夹标记列表（用于判断目录是否存在、是否有子目录）。
 * @param {any} env
 * @param {{requireConfirmed?:boolean}} [options]
 * @returns {ReturnType<typeof listFolderMarkers>}
 */
export async function listMarkers(env, options = {}) {
  if (!isD1Enabled(env)) return { folders: [], disabled: true };
  return listFolderMarkers(env, options);
}

/**
 * 新建 / 更新文件夹标记。
 * @returns {Promise<Awaited<ReturnType<typeof upsertFolderMarker>> & {disabled?: boolean}>} D1 不可用时标为 disabled。
 */
export async function ensureFolderMarker(env, path) {
  if (!isD1Enabled(env) || !path) return { ok: false, disabled: true };
  return upsertFolderMarker(env, path);
}

/** 删除文件夹标记（可选递归删子目录标记）。 */
export async function removeFolderMarkers(env, path, recursive = false) {
  if (!isD1Enabled(env) || !path) return { count: 0, disabled: true };
  const count = await deleteFolderMarkers(env, path, recursive);
  return { count };
}

/**
 * 移动 / 重命名目录树（文件 + 标记一并改写 folder_path）。
 * @returns {Promise<Awaited<ReturnType<typeof moveFolderTree>> & {disabled?: boolean}>} D1 不可用时调用方回落 KV 逐条改写。
 */
export async function moveFolder(env, sourcePath, targetPath) {
  if (!isD1Enabled(env) || !sourcePath || !targetPath) {
    return { disabled: true, updatedFiles: 0, updatedMarkers: 0 };
  }
  return moveFolderTree(env, sourcePath, targetPath);
}

/** 把目录（含子目录）内文件的 folder_path 置空（移回根目录，不删文件）。 */
export async function clearFolder(env, path, recursive = false) {
  if (!isD1Enabled(env) || !path) return { count: 0, disabled: true };
  const count = await clearFolderPath(env, path, recursive);
  return { count };
}

/**
 * 判断目录下是否还有文件或子目录（用于非递归删除的前置校验）。
 * @returns D1 不可用时 `{disabled:true}`
 */
export async function folderHasContent(env, path) {
  if (!isD1Enabled(env) || !path) return { disabled: true };

  try {
    // 与 KV 的 startsWith 及 D1 的目录标记删除一致：大小写、% 和 _ 均按字面量匹配。
    const prefix = path + '/';

    const files = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM files
        WHERE is_folder = 0 AND trashed_at IS NULL
          AND (folder_path = ? OR instr(folder_path, ?) = 1)`
    ).bind(path, prefix).first();

    const childMarkers = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM files
        WHERE is_folder = 1 AND trashed_at IS NULL
          AND instr(folder_path, ?) = 1`
    ).bind(prefix).first();

    return {
      hasFiles: (files?.n || 0) > 0,
      hasChildFolders: (childMarkers?.n || 0) > 0,
    };
  } catch (error) {
    console.warn('D1 folderHasContent failed:', error?.message || error);
    return { disabled: true, error: error?.message };
  }
}

/** 转义 LIKE 特殊字符。 */
function escapeLikePath(value) {
  return String(value).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

/**
 * Verify the authoritative share-list row before d1FileToKey applies its
 * tolerant legacy defaults. A broken receipt may not become a new/empty share.
 * @param {unknown} value
 * @returns {value is D1FileRow}
 */
function isSharedRecordRow(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = /** @type {Record<string, unknown>} */ (value);
  if (typeof row.id !== 'string' || !row.id ||
      typeof row.file_name !== 'string' || !row.file_name ||
      typeof row.storage !== 'string' || !row.storage ||
      typeof row.file_size !== 'number' || !Number.isSafeInteger(row.file_size) || row.file_size < 0 ||
      typeof row.uploaded_at !== 'number' || !Number.isSafeInteger(row.uploaded_at) ||
      row.is_folder !== 0 || row.trashed_at !== null ||
      typeof row.share_max_downloads !== 'number' || !Number.isSafeInteger(row.share_max_downloads) || row.share_max_downloads < 0 ||
      (row.share_expires_at !== null && (typeof row.share_expires_at !== 'number' || !Number.isSafeInteger(row.share_expires_at)))) {
    return false;
  }
  if (!['kv_key','storage_key','storage_extra','folder_path','share_slug','share_password_salt',
    'share_password_hash','share_title','share_description'].every(key => row[key] === null || typeof row[key] === 'string')) {
    return false;
  }
  // Retain the existing SQL scope including historical quota-only shares.
  return row.share_slug !== null || row.share_password_hash !== null ||
    (typeof row.share_expires_at === 'number' && row.share_expires_at > 0) || row.share_max_downloads > 0;
}

/**
 * 列出所有「已开启分享」的文件记录（D1 版）。
 * @param {any} env
 * @returns {Promise<{files: ListedFile[], disabled?: boolean, error?: string}>}
 */
export async function listSharedRecords(env) {
  const required = await isD1Required(env).catch(() => { throw d1Unavailable(); });
  if (!isD1Enabled(env)) {
    if (required) throw d1Unavailable();
    return { files: [], disabled: true };
  }

  try {
    // 与 share-options.js 的 hasActiveShare 语义保持一致：
    // A legacy cap can be the only marker of an existing share.
    const rows = await env.DB.prepare(
      `SELECT * FROM files
        WHERE is_folder = 0 AND trashed_at IS NULL
          AND file_name IS NOT NULL AND file_name != ''
          AND (
            share_slug IS NOT NULL
            OR share_password_hash IS NOT NULL
            OR (share_expires_at IS NOT NULL AND share_expires_at > 0)
            OR (share_max_downloads IS NOT NULL AND share_max_downloads > 0)
          )
        ORDER BY uploaded_at DESC`
    ).all();

    if (rows?.success !== true || !Array.isArray(rows.results) ||
        rows.results.some(row => !isSharedRecordRow(row)) ||
        new Set(rows.results.map(row => row.id)).size !== rows.results.length) {
      throw d1Unavailable();
    }
    return { files: rows.results.map(d1FileToKey) };
  } catch (error) {
    if (required || await isD1Required(env).catch(() => { throw d1Unavailable(); })) throw d1Unavailable();
    console.warn('D1 listSharedRecords unavailable before cutover');
    return { files: [], disabled: true, error: 'Share index unavailable' };
  }
}

/** Validate the real administrative folder-member projection, before its display defaults.
 * @param {unknown} value @returns {value is D1FileRow} */
function isFolderListingRow(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = /** @type {Record<string,unknown>} */ (value);
  return typeof row.id === 'string' && !!row.id && typeof row.file_name === 'string' && !!row.file_name &&
    typeof row.storage === 'string' && !!row.storage && typeof row.file_size === 'number' &&
    Number.isSafeInteger(row.file_size) && row.file_size >= 0 && typeof row.uploaded_at === 'number' &&
    Number.isSafeInteger(row.uploaded_at) && row.is_folder === 0 && row.trashed_at === null &&
    ['kv_key','mime','storage_key','storage_extra','folder_path'].every(key =>
      row[key] === null || typeof row[key] === 'string');
}

/**
 * 【新函数】按目录列举文件（D1 版，供「实时文件夹分享」使用）。
 *
 * 语义与 KV 版的 `listFolderMembersLive` 的过滤逻辑严格对齐：
 *   · folderPath === ''  → 根目录（folder_path 为 NULL），includeSubfolders
 *     为真时涵盖全部文件
 *   · 否则               → 精确匹配该目录，或（勾选时）匹配其所有子目录
 *
 * 返回的每条都经 `d1FileToKey` 转换，形状与 KV `getWithMetadata` 一致，
 * 调用方无需区分数据源。
 *
 * @param {any} env
 * @param {string} folderPath - 已归一化的目录路径（'' 表示根目录）
 * @param {boolean} includeSubfolders
 * @param {{confirmed?:boolean, memberHints?:boolean, memberRow?:number}} [options] Confirmed management receipts or scoped folder member lookup.
 * @returns {Promise<{files: ListedFile[], member?:FileLookup, disabled?: boolean, error?: string}>}
 */
export async function listRecordsInFolder(env, folderPath, includeSubfolders = false, options = {}) {
  const { confirmed = false, memberHints = false, memberRow } = options;
  const scoped = memberHints || memberRow !== undefined;
  if (!isD1Enabled(env)) {
    if (confirmed || memberRow !== undefined) throw d1Unavailable();
    return { files: [], disabled: true };
  }
  // A scoped public URL uses the same confirmed reads as ordinary management.
  // Old direct no-DB compatibility tools keep their historical listing shape.
  const mustConfirm = confirmed || scoped;
  if (memberRow !== undefined && (!Number.isSafeInteger(memberRow) || memberRow <= 0)) throw d1Unavailable();

  const normalized = String(folderPath || '');
  const columns = scoped ? 'files.*, rowid AS bundle_row' : '*';
  let sql = `SELECT ${columns} FROM files
              WHERE is_folder = 0 AND trashed_at IS NULL
                AND file_name IS NOT NULL AND file_name != ''`;
  const params = [];

  if (normalized === '') {
    // 根目录：仅当不勾选子目录时限定 folder_path 为空
    if (!includeSubfolders) {
      sql += ' AND (folder_path IS NULL OR folder_path = \'\')';
    }
    // 勾选子目录时不加条件 —— 涵盖全部文件
  } else if (includeSubfolders) {
    if (scoped) {
      sql += " AND (folder_path = ? OR folder_path LIKE ? ESCAPE '\\')";
      params.push(normalized, escapeLikePath(normalized) + '/%');
      // SQLite LIKE folds ASCII case. Public folder access must not include a differently cased sibling.
      sql += ' AND (folder_path = ? OR substr(folder_path,1,length(?)) = ? COLLATE BINARY)';
      params.push(normalized,normalized + '/',normalized + '/');
    } else {
      // Management creation receipts and member lists both describe the
      // literal directory tree, not a case-folded sibling. In BINARY order
      // '/' and '0' are adjacent, so this range is the literal prefix boundary.
      sql += ' AND (folder_path = ? COLLATE BINARY OR (folder_path >= ? COLLATE BINARY AND folder_path < ? COLLATE BINARY))';
      params.push(normalized, normalized + '/', normalized + '0');
    }
  } else {
    sql += ' AND folder_path = ?';
    params.push(normalized);
  }

  if (memberRow !== undefined) {
    sql += ' AND rowid = ?';
    params.push(memberRow);
  } else {
    sql += ' ORDER BY uploaded_at DESC';
  }

  try {
    const rows = await env.DB.prepare(sql).bind(...params).all();
    if (mustConfirm && (rows?.success !== true || !Array.isArray(rows.results) ||
        rows.results.some(row => !isFolderListingRow(row)) ||
        new Set(rows.results.map(row => row.id)).size !== rows.results.length)) throw d1Unavailable();
    if (scoped && (rows.results.some(row => !Number.isSafeInteger(row.bundle_row) || row.bundle_row <= 0) ||
        new Set(rows.results.map(row => row.bundle_row)).size !== rows.results.length)) throw d1Unavailable();
    if (memberRow !== undefined) {
      if (rows.results.length > 1) throw d1Unavailable();
      const row = rows.results[0];
      if (!row) return {files:[]};
      if (row.bundle_row !== memberRow) throw d1Unavailable();
      return {files:[],member:{kvKey:row.kv_key || row.id,record:rowToRecord(row)}};
    }
    return { files: (rows?.results || []).map(row => {
      const entry = d1FileToKey(row);
      if (memberHints) entry.bundleRow = row.bundle_row;
      return entry;
    }) };
  } catch (error) {
    if (mustConfirm || await isD1Required(env)) throw d1Unavailable();
    console.warn('D1 listRecordsInFolder failed:', error?.message || error);
    return { files: [], disabled: true, error: error?.message };
  }
}

/**
 * @typedef {Omit<import('./d1-authority.js').D1Statement,'bind'> & {
 *   bind:(...params:(string|number)[])=>SnapshotStatement,
 *   all:()=>Promise<unknown>
 * }} SnapshotStatement
 * @typedef {Omit<import('./d1-authority.js').D1AuthorityEnv,'DB'> & {
 *   DB?:{prepare:(sql:string)=>SnapshotStatement}
 * }} SnapshotEnv
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isSnapshotObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Read the complete, bounded member selection for a fixed folder share.
 * The count and ordered key page use a single SQLite statement (one read
 * snapshot), including an explicit count row when the directory is empty.
 * Do not use the live listing: its payload and order serve a different API.
 *
 * @param {SnapshotEnv} env
 * @param {string} folderPath Normalized directory path.
 * @param {boolean} includeSubfolders
 * @param {number} limit Maximum members accepted by the caller.
 * @param {{requireD1?:boolean}} [options] A bound ordinary route pins the D1 selection source.
 * @returns {Promise<{total:number,fileIds:string[]}|null>} null only for a historical direct tool before D1 takeover.
 */
export async function listAuthoritativeFolderSnapshotKeys(env, folderPath, includeSubfolders, limit, { requireD1 = false } = {}) {
  try {
    if (!requireD1 && !(await isD1Required(env))) return null;
    if (!isD1Enabled(env) || !Number.isSafeInteger(limit) || limit < 1) throw d1Unavailable();

    /** @type {string[]} */
    const params = [];
    let filter = '';
    if (!folderPath) {
      if (!includeSubfolders) filter = " AND (folder_path IS NULL OR folder_path = '')";
    } else if (includeSubfolders) {
      // BINARY lexical interval for the literal '<folder>/' prefix. '/' is
      // immediately before '0'; unlike LIKE, this preserves case, '%' and '_'.
      filter = ' AND (folder_path = ? OR (folder_path >= ? AND folder_path < ?))';
      params.push(folderPath, folderPath + '/', folderPath + '0');
    } else {
      filter = ' AND folder_path = ?';
      params.push(folderPath);
    }
    const scope = `FROM files WHERE is_folder = 0 AND trashed_at IS NULL
                  AND file_name IS NOT NULL AND file_name != ''${filter}`;
    // Keep the count and top-N scans separate inside the statement so SQLite
    // need not materialize all matching keys before applying the page limit.
    const result = await env.DB.prepare(
      `WITH totals AS (
         SELECT COUNT(*) AS snapshot_total ${scope}
       ), page AS (
         SELECT id, COALESCE(NULLIF(kv_key, ''), id) AS file_key, folder_path
         ${scope} ORDER BY file_key COLLATE BINARY, id COLLATE BINARY LIMIT ?
       )
       SELECT snapshot_total, page.id, page.file_key, page.folder_path
       FROM totals LEFT JOIN page ON 1 = 1
       ORDER BY page.file_key COLLATE BINARY, page.id COLLATE BINARY`
    ).bind(...params, ...params, limit).all();

    if (!isSnapshotObject(result) || result.success !== true || !Array.isArray(result.results)) {
      throw d1Unavailable();
    }
    /** @type {unknown[]} */
    const rows = result.results;
    const head = rows[0];
    if (!isSnapshotObject(head)) throw d1Unavailable();
    const total = head.snapshot_total;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
        rows.length !== Math.max(1, Math.min(total, limit))) throw d1Unavailable();
    if (total === 0) {
      if (head.id !== null || head.file_key !== null || head.folder_path !== null) throw d1Unavailable();
      return { total, fileIds: [] };
    }

    /** @type {string[]} */
    const fileIds = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const row of rows) {
      if (!isSnapshotObject(row) || row.snapshot_total !== total ||
          typeof row.id !== 'string' || !row.id || typeof row.file_key !== 'string' || !row.file_key ||
          deriveIndexId(row.file_key) !== row.id || seen.has(row.file_key) ||
          (row.folder_path !== null && typeof row.folder_path !== 'string')) throw d1Unavailable();
      const path = typeof row.folder_path === 'string' ? row.folder_path : '';
      const matches = folderPath === ''
        ? includeSubfolders || path === ''
        : path === folderPath || (includeSubfolders && path.startsWith(folderPath + '/'));
      if (!matches) throw d1Unavailable();
      seen.add(row.file_key);
      fileIds.push(row.file_key);
    }

    // A caller must reject total > limit; never pass a partial selection
    // off as the set to persist.
    return { total, fileIds: total <= limit ? fileIds : [] };
  } catch {
    throw d1Unavailable();
  }
}
