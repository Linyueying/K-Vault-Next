// @ts-check
import { emitOperationalEvent } from './operational-events.js';
/**
 * D1 schema 定义与运行时自动迁移（**SQL 的唯一来源**）。
 *
 * ============================================================================
 * 为什么 SQL 放在 JS 里，而不是 migrations/*.sql
 * ============================================================================
 *
 * Cloudflare Pages Functions 运行在 Workers 环境，**没有文件系统** ——
 * 无法 `readFileSync('./migrations/0001.sql')`。想要「部署即自动建表」，
 * DDL 就必须以 JS 字符串常量的形式打进 bundle。
 *
 * 于是面临一个选择：
 *   A. SQL 在 .sql 和 .js 各写一份  → 改动时容易忘同步，两处漂移
 *   B. 只留 .sql，JS 读不到          → 自动迁移根本做不了
 *   C. **只留 .js，.sql 由脚本生成** → 单一来源，不漂移 ✅
 *
 * 本文件是 C 方案。`migrations/*.sql` 由 `scripts/gen-migrations.py` 从
 * 这里生成，**不要手工编辑**（会被覆盖）；它们只用于人工排查与本地
 * `wrangler d1 execute` 兜底。
 *
 * ============================================================================
 * 幂等性设计
 * ============================================================================
 *
 * `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` 天然幂等。
 * 但 **`ALTER TABLE ADD COLUMN` 不幂等** —— 重复执行会抛
 * `duplicate column name: xxx`。所以每个迁移除了 `statements`（执行的 SQL）
 * 还带一个 `guard`（前置检查）：
 *
 *   { id, guard: {type:'column', table:'files', column:'is_folder'}, statements: [...] }
 *
 * `column` 型 guard 用 `PRAGMA table_info()` 查列是否已存在，已存在则跳过。
 * 结构检查失败时拒绝记账；0037 逐列检查，可恢复迁移标记与结构不一致的旧库。
 *
 * ============================================================================
 * 执行时机
 * ============================================================================
 *
 * 懒迁移：数据层首次访问 D1 时调用 `ensureSchema(env)`。
 *   · 同一次 isolate 内，同一 D1 绑定只真正跑一次（module-level 缓存）
 *   · isolate 被回收后重建会重新检查 —— 这正是我们想要的，
 *     因为新部署的代码可能带了新迁移
 *   · 失败不缓存，下次请求会重试
 *
 * @module schema
 */

/**
 * D1's read-only probes. Rows are typed at their SQL projection, not by
 * guessing from the contents of a historical KV record.
 * @template {Record<string, unknown>} Row
 * @typedef {{success?: boolean, results?: Row[]}} SchemaRows
 */
/** @typedef {{all: <Row extends Record<string, unknown> = Record<string, unknown>>() => Promise<SchemaRows<Row>>}} ReadProbe */
/** @typedef {{prepare: (sql: string) => ReadProbe}} SchemaReader */
/** D1 write results may carry more fields; only an explicit false is rejected by requireWrite.
 * @typedef {{success?: boolean, meta?: unknown, results?: unknown}} MigrationReceipt
 */
/** @typedef {ReadProbe & {bind: (...values: (string|number|null)[]) => MigrationStatement,
 * first: () => Promise<Record<string, unknown>|null>, run: () => Promise<MigrationReceipt>}} MigrationStatement
 */
/** @typedef {{DB: {prepare: (sql: string) => MigrationStatement,
 * batch: (statements: MigrationStatement[]) => Promise<MigrationReceipt[]>}}} BoundMigrationEnv
 */
/** @typedef {{DB: SchemaReader}} BoundReadEnv */
/** @typedef {{name: string, type: string, pk: number, notnull: number, dflt_value: string|null}} TableColumn */
/** @typedef {{version: string, applied_at: number|null}} AppliedMigration */
/** @typedef {Partial<Record<string, boolean>>} PresenceMap */
/**
 * Missing key = not reported; a null column probe failed (false means it
 * returned and the column was absent). Skipped counts omit the whole map;
 * null in a requested map isn't a zero-row table.
 * @typedef {{enabled: true, healthy: boolean, applied: AppliedMigration[], missing: string[],
 * tables: PresenceMap, columns: Partial<Record<string, boolean|null>>, objects: PresenceMap,
 * constraints: PresenceMap, counts: Partial<Record<string, number|null>>|null, error: string|null}} BoundSchemaStatus
 */
/** @typedef {BoundSchemaStatus | {enabled: false, healthy: false, reason: string}} SchemaStatus */

/**
 * D1 是否可用（绑定名 DB）。Preserve the caller's declared binding type.
 * @template {{DB?: {prepare?: unknown}|null}} E
 * @param {E|null|undefined} env
 * @returns {env is E & {DB: NonNullable<E['DB']>}}
 */
function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

function now() {
  return Date.now();
}

// ============================================================================
// Migration 0001 — files 表
// ============================================================================

/**
 * 0001 的 DDL。
 *
 * 字段来源对照（原 KV metadata 字段 → 本表列）见迁移说明。
 * 这里只保留 DDL，注释精简——完整设计理由在生成的 .sql 文件里。
 */
const M0001_FILES = [
  `CREATE TABLE IF NOT EXISTS files (
  id                    TEXT    PRIMARY KEY,
  kv_key                TEXT,

  storage               TEXT    NOT NULL,
  storage_key           TEXT,
  storage_extra         TEXT,

  file_name             TEXT    NOT NULL,
  file_size             INTEGER NOT NULL DEFAULT 0,
  mime                  TEXT,
  folder_path           TEXT,
  uploaded_at           INTEGER NOT NULL,

  content_sha           TEXT,

  list_type             TEXT    NOT NULL DEFAULT 'None',
  label                 TEXT    NOT NULL DEFAULT 'None',
  liked                 INTEGER NOT NULL DEFAULT 0,

  share_slug            TEXT,
  share_password_salt   TEXT,
  share_password_hash   TEXT,
  share_expires_at      INTEGER,
  share_max_downloads   INTEGER NOT NULL DEFAULT 0,
  share_download_count  INTEGER NOT NULL DEFAULT 0,

  created_at            INTEGER,
  updated_at            INTEGER
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_content_sha
  ON files(content_sha)
  WHERE content_sha IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_share_slug
  ON files(share_slug)
  WHERE share_slug IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_files_uploaded_at
  ON files(uploaded_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_files_folder_time
  ON files(folder_path, uploaded_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_files_storage
  ON files(storage)`,
  `CREATE INDEX IF NOT EXISTS idx_files_file_name
  ON files(file_name)`,
];

// ============================================================================
// Migration 0002 — 文件夹标记（is_folder 列）
// ============================================================================

const M0002_FOLDER_MARKERS = [
  // ⚠️ 这条 ALTER 不幂等，靠 guard 保护（见文件头说明）
  `ALTER TABLE files ADD COLUMN is_folder INTEGER NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS idx_files_is_folder
  ON files(is_folder)
  WHERE is_folder = 1`,
];

// ============================================================================
// Migration 0003 — 合集分享
// ============================================================================

const M0003_SHARE_BUNDLES = [
  `CREATE TABLE IF NOT EXISTS bundles (
  slug                TEXT    PRIMARY KEY,
  type                TEXT    NOT NULL DEFAULT 'files',
  folder_path         TEXT,
  include_subfolders  INTEGER NOT NULL DEFAULT 0,
  expires_at          INTEGER NOT NULL DEFAULT 0,
  max_downloads       INTEGER NOT NULL DEFAULT 0,
  download_count      INTEGER NOT NULL DEFAULT 0,
  password_salt       TEXT,
  password_hash       TEXT,
  label               TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS bundle_files (
  bundle_slug         TEXT    NOT NULL,
  position            INTEGER NOT NULL DEFAULT 0,
  file_id             TEXT    NOT NULL,
  PRIMARY KEY (bundle_slug, file_id)
)`,
  `CREATE INDEX IF NOT EXISTS idx_bundles_created_at
  ON bundles(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_bundles_type
  ON bundles(type)`,
  `CREATE INDEX IF NOT EXISTS idx_bundle_files_position
  ON bundle_files(bundle_slug, position)`,
  `CREATE INDEX IF NOT EXISTS idx_bundle_files_file_id
  ON bundle_files(file_id)`,
];

// ============================================================================
// Migration 0004 — 文件大类（file_type 列）
// ============================================================================
//
// 动机：后台列表的 stats.byType 需要按 image / video / audio / document 计数。
// 这个值原本只能由 file-list.js 的 inferFileType() 在内存里按扩展名算，
// 于是每次请求都得把**全部行**取回内存再数（见 list.js 旧实现）。
//
// 把它物化成列之后，一条带 SUM(CASE WHEN ...) 的 SQL 就能一次扫描算完全部
// 统计，rows read 从 O(N²) 降到 O(N)（N 为文件数）。
//
// 判定逻辑复用 file-type.js 的 inferFileType()，与内存侧共用同一份实现，
// 保证「库里存的」和「内存算的」永远同口径。

const M0004_FILE_TYPE = [
  // ⚠️ 这条 ALTER 不幂等，靠 guard 保护（列已存在则整段跳过）
  `ALTER TABLE files ADD COLUMN file_type TEXT NOT NULL DEFAULT 'document'`,
  `CREATE INDEX IF NOT EXISTS idx_files_file_type
  ON files(file_type)`,
];

// ============================================================================
// Migration 0005 — 审计日志 / Paste / API Token
// ============================================================================
//
// 三张表一次迁移，动机相同：**它们在 KV 里都只有"写"没有"读"**。
//
//   · audit_logs —— 键名形如 [audit:时间戳:随机后缀]，随机后缀让枚举出的
//     顺序与时间无关；没有索引，想按时间倒序读一遍就只能全前缀 list() 再在
//     内存排序。换句话说，这份日志**本身就是不可读的**，写进去只是占额度。
//     落成表后 ORDER BY timestamp DESC 是一条走索引的查询。
//
//   · pastes —— 列表接口要全量 list() 再按 createdAt 排序分页，
//     与文件列表早期那个 O(N²) 问题同源。落成表后可 SQL 排序 + 分页。
//
//   · api_tokens —— 列表接口同样先全量 list() 再逐个回读本体与统计
//     （listApiTokens 是 1 次 list + N 次 get + N 次 get_stat）。
//     落成表后 1 条 SELECT 拿完。
//
//   · token_stats —— 与 api_tokens 是 1:1 的遥测，本可以并进主表。
//     但**刻意分表**：主表承载凭据（改它会影响鉴权正确性），遥测表是高频
//     采样写入（每 60 秒至多一次）。分表后遥测的 read-modify-write 不可能
//     与凭据更新互相覆盖 —— 这与 KV 版「credential 与 telemetry 分离」的
//     设计意图完全一致（见 api-token.js 顶部注释 requirement #2）。
//
// ## 为什么标识列要单独建索引
//
// api_tokens.token_id 与 pastes.paste_id 都是外部可见的短标识，需要 O(1)
// 判重。用主键即可，无需再维护 KV 侧的存在性旁挂键。
//
// ⚠️ 本注释块内**不要**出现成对的反引号 —— 它们会被 gen-migrations.py 的
//    正则误当成 SQL 语句抽出去（该脚本按反引号切分常量数组）。

const M0005_TOKENS_PASTES_AUDIT = [
  `CREATE TABLE IF NOT EXISTS api_tokens (
  token_id            TEXT    PRIMARY KEY,
  name                TEXT    NOT NULL DEFAULT '',
  scopes              TEXT,
  policies            TEXT,
  secret_hash         TEXT    NOT NULL DEFAULT '',
  secret_salt         TEXT    NOT NULL DEFAULT '',
  secret_suffix       TEXT,
  enabled             INTEGER NOT NULL DEFAULT 1,
  expires_at          INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL DEFAULT 0,
  rotated_at          INTEGER,
  updated_at          INTEGER
)`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_created_at
  ON api_tokens(created_at DESC)`,
  // 遥测表：与 api_tokens 1:1，但**刻意分表**（理由见上方注释）。
  // 字段与 KV 版 token_stat:<id> 的载荷一一对应，便于双轨切换。
  `CREATE TABLE IF NOT EXISTS token_stats (
  token_id            TEXT    PRIMARY KEY,
  request_count       INTEGER NOT NULL DEFAULT 0,
  last_used_at        INTEGER NOT NULL DEFAULT 0,
  last_success_at     INTEGER NOT NULL DEFAULT 0,
  last_failure_at     INTEGER NOT NULL DEFAULT 0,
  last_operation      TEXT,
  last_client         TEXT,
  last_touch_at       INTEGER NOT NULL DEFAULT 0,
  updated_at          INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS pastes (
  paste_id            TEXT    PRIMARY KEY,
  content             TEXT    NOT NULL DEFAULT '',
  language            TEXT    NOT NULL DEFAULT 'text',
  size                INTEGER NOT NULL DEFAULT 0,
  password_hash       TEXT,
  password_salt       TEXT,
  expires_at          INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE INDEX IF NOT EXISTS idx_pastes_created_at
  ON pastes(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_pastes_expires_at
  ON pastes(expires_at)`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  event               TEXT    NOT NULL,
  token_id            TEXT,
  operation           TEXT,
  success             INTEGER NOT NULL DEFAULT 1,
  client              TEXT,
  detail              TEXT,
  timestamp           INTEGER NOT NULL
)`,
  // 审计几乎总是"按时间倒序取最近 N 条"，时间索引是唯一必要的
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp
  ON audit_logs(timestamp DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_token
  ON audit_logs(token_id, timestamp DESC)`,
  // 清理过期数据用（180 天保留期，见 utils/audit.js）
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_event
  ON audit_logs(event, timestamp DESC)`,
];

// ============================================================================
// Migration 0006~0009 — 分享文案（标题 / 描述）
// ============================================================================
//
// 动机：分享此前只有「系统给的那一串名字」——单文件分享显示真实文件名，
// 合集显示「N 个文件的合集」。使用者无法给分享起一个给人看的标题，也无法
// 附一句说明（"2024 年会照片，原图未压缩"这类信息对访客很有价值）。
//
// 于是在两个分享实体上各加两个**纯展示用**字段：
//
//   · files.share_title / share_description   —— 单文件分享
//   · bundles.title / description             —— 合集 / 目录分享
//
// 两者都允许为空：空表示"回退到默认文案"（文件名 / 「N 个文件的合集」），
// 这样存量数据零改动即可工作，无需回填。
//
// ## 为什么拆成四条独立迁移，而不是一条迁移带四条 ALTER
//
// `ALTER TABLE ADD COLUMN` 不幂等，而 guard 目前只能检查**单个**列。
// 若塞进同一条迁移，一旦出现「files 已加列、bundles 未加列」的半应用状态
// （例如旧版本曾手工补过一列），重跑时第一条 ALTER 就会抛
// `duplicate column name`，整段迁移失败且版本不会被标记 —— 迁移将永久卡住。
// 拆开后每条自带精确 guard，任何状态下重复执行都安全。

const M0006_FILES_SHARE_TITLE = [
  `ALTER TABLE files ADD COLUMN share_title TEXT`,
];

const M0007_FILES_SHARE_DESCRIPTION = [
  `ALTER TABLE files ADD COLUMN share_description TEXT`,
];

const M0008_BUNDLES_TITLE = [
  `ALTER TABLE bundles ADD COLUMN title TEXT`,
];

const M0009_BUNDLES_DESCRIPTION = [
  `ALTER TABLE bundles ADD COLUMN description TEXT`,
];

// ============================================================================
// Migration 0010 — 隔空投送（Airdrop）
// ============================================================================

/**
 * 0010 的 DDL：会话表 + 使用统计表。
 *
 * 为什么房间状态存 D1 而不是 KV：
 *   KV 是**最终一致**的，写入后最长 60 秒才在所有边缘节点可见。隔空投送
 *   依赖双方轮询同一个房间状态来推进（已连接 / 已上传 / 已完成），用 KV
 *   会出现「发端看到已连接、收端还停在等待」的错位，功能直接不可信。
 *   D1 在同一时间内是强一致的读，代价是每次轮询一次查询，可以接受。
 *
 * 为什么会话与统计分成两张表：
 *   会话是**短生命周期**的临时状态（默认 30 分钟过期，完成后即可清理），
 *   统计是**长期留存**的审计数据（管理员要看"用了多少次、传了多少流量"）。
 *   混在一张表里，清理过期会话时会顺手把统计删掉。
 *
 * 字段说明：
 *   code           6 位数字连接码
 *   status         waiting → linked → uploading → uploaded → done，另有
 *                  failed / cancelled / expired 三个终态
 *   sender_token   发端凭证：只有持有它才能上传文件到该房间
 *   receiver_token 收端凭证：只有持有它才能下载，避免连接码被第三人猜到后
 *                  直接取走文件（连接码本身不是保密强度足够的凭据）
 *   storage_backend/ storage_key  文件落在哪个存储节点、键是什么
 *   storage_meta    节点私有附加信息（如 Telegram 的 message_id，用于完成后删除）
 *   progress       发端上传进度，收端展示"正在送达"
 */
const M0010_AIRDROP = [
  `CREATE TABLE IF NOT EXISTS airdrop_sessions (
  code              TEXT    PRIMARY KEY,
  status            TEXT    NOT NULL DEFAULT 'waiting',
  sender_token      TEXT    NOT NULL,
  receiver_token    TEXT,
  file_name         TEXT,
  file_size         INTEGER NOT NULL DEFAULT 0,
  file_type         TEXT,
  storage_backend   TEXT,
  storage_key       TEXT,
  storage_meta      TEXT,
  progress          INTEGER NOT NULL DEFAULT 0,
  error             TEXT,
  created_at        INTEGER NOT NULL,
  linked_at         INTEGER,
  uploaded_at       INTEGER,
  completed_at      INTEGER,
  expires_at        INTEGER NOT NULL
)`,

  // 过期会话的清理扫描走这个索引，避免全表扫
  `CREATE INDEX IF NOT EXISTS idx_airdrop_sessions_expires
  ON airdrop_sessions(expires_at)`,

  `CREATE INDEX IF NOT EXISTS idx_airdrop_sessions_created
  ON airdrop_sessions(created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS airdrop_stats (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  code              TEXT    NOT NULL,
  role              TEXT    NOT NULL,
  is_guest          INTEGER NOT NULL DEFAULT 0,
  file_name         TEXT,
  file_size         INTEGER NOT NULL DEFAULT 0,
  outcome           TEXT    NOT NULL,
  created_at        INTEGER NOT NULL
)`,

  `CREATE INDEX IF NOT EXISTS idx_airdrop_stats_created
  ON airdrop_stats(created_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_airdrop_stats_code
  ON airdrop_stats(code)`,
];

// 单文件模型 → 多文件清单：session 不再直接挂一个文件的字段，
// 而是用 files_json 存一组文件条目，配合 file_count / total_size 做概览。
// 旧的 storage_backend / storage_key / storage_meta / file_name / file_size
// 列保留不删（D1 不支持 DROP COLUMN，且留着无害），新逻辑一律读 files_json。
const M0011_AIRDROP_FILES = [
  `ALTER TABLE airdrop_sessions ADD COLUMN files_json   TEXT`,
  `ALTER TABLE airdrop_sessions ADD COLUMN file_count    INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE airdrop_sessions ADD COLUMN total_size    INTEGER NOT NULL DEFAULT 0`,
];

// 后台「使用记录」扩展字段：双方 IP、文件概览、完成时刻。
// 落在 airdrop_stats（持久，不会被 cleanupExpired 清理），保证历史可查。
// 注意 airdrop_sessions 过期后会被删除，IP 等历史不能只放 sessions。
const M0012_AIRDROP_STATS_DETAIL = [
  `ALTER TABLE airdrop_stats ADD COLUMN sender_ip     TEXT`,
  `ALTER TABLE airdrop_stats ADD COLUMN receiver_ip   TEXT`,
  `ALTER TABLE airdrop_stats ADD COLUMN file_count    INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE airdrop_stats ADD COLUMN total_size    INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE airdrop_stats ADD COLUMN completed_at  INTEGER`,
];

const M0015_AIRDROP_JOIN_LIMITS = [
  `CREATE TABLE IF NOT EXISTS airdrop_join_limits (
  scope       TEXT    PRIMARY KEY,
  short_start INTEGER NOT NULL,
  short_count INTEGER NOT NULL,
  long_start  INTEGER NOT NULL,
  long_count  INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_airdrop_join_limits_long_start
  ON airdrop_join_limits(long_start)`,
];

// ============================================================================
// 迁移清单（**顺序即执行顺序**）
// ============================================================================

/**
 * 每个迁移：
 *   id         - 版本标识，写入 schema_migrations 表
 *   guard      - 可选前置检查；不满足则跳过（用于不幂等的语句）
 *   statements - 要执行的 SQL 数组
 *
 * guard 目前支持：
 *   { type: 'column', table, column }  —— 列不存在才执行
 */
// ============================================================================
// Migration 0013 — 图片缩略图（附属表）
// ============================================================================

/**
 * 缩略图刻意用**独立表**，而不是给 files 加一列。
 *
 * 原因：files 表存在 `SELECT *` 的调用点（如 listSharedRecords / listFileRecords），
 * 一旦把 BLOB 挂在 files 上，这些查询就会把每行的缩略图字节一并读出来、
 * 跨网络传回来 —— 分享总览列 100 个文件就是几 MB 的无谓流量。
 * 独立表让「读元数据」与「读缩略图」彻底解耦，互不牵连。
 *
 * id 用**完整 fileKey**（如 `r2:r2_17xx.png`），与 /thumb/<fileKey> 的入参
 * 直接对应，不做裸 ID 转换，少一层可能出错的映射。
 *
 * 与 KV / R2 两个后端的关系：三者是**平级的可选存储位置**，同一时刻只有
 * 一个在写（由 config:thumb 的 backend 决定），删除时三者都会清理一遍。
 */
const M0013_FILE_THUMBS = [
  `CREATE TABLE IF NOT EXISTS file_thumbs (
  id            TEXT    PRIMARY KEY,
  thumb         BLOB    NOT NULL,
  content_type  TEXT,
  updated_at    INTEGER
)`,
];

// ============================================================================
// Migration 0014 — API v1 幂等表
// ============================================================================

/**
 * 把「同一 token + 同一 Idempotency-Key 只允许一次真实上传」变成数据库约束。
 *
 * 之前幂等快照只存 KV：并发同 key 可以各传一份（KV 无条件写），
 * 且 32 位 FNV 哈希键存在碰撞与泄露风险。本表用 (token_id, idem_key)
 * 主键做原子 INSERT 预占，processing / completed 两个状态支撑
 * 「进行中 → 完成 → 24h 内重放」的完整状态机（见 utils/idempotency.js）。
 *
 * updated_at 兼任租约：超过 15 分钟未推进的 processing 记录可被
 * 条件 UPDATE 接管，接管后旧持有者无法再 complete/release。
 */
const M0014_API_IDEMPOTENCY = [
  `CREATE TABLE IF NOT EXISTS api_idempotency (
  token_id      TEXT    NOT NULL,
  idem_key      TEXT    NOT NULL,
  request_hash  TEXT    NOT NULL,
  state         TEXT    NOT NULL,
  status        INTEGER,
  response_json TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  PRIMARY KEY(token_id, idem_key)
)`,
];

const M0016_SHOW_ENTRIES = [
  `CREATE TABLE IF NOT EXISTS show_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  file_key     TEXT    NOT NULL UNIQUE,
  published_at INTEGER NOT NULL,
  title        TEXT    NOT NULL DEFAULT '',
  caption      TEXT    NOT NULL DEFAULT ''
)`,
];

const M0017_SHOW_TAG = [
  `ALTER TABLE show_entries ADD COLUMN tag TEXT NOT NULL DEFAULT ''`,
];

/**
 * R2 分片上传的 part 状态表（取代每分片一个 KV key 的 part-state:*）。
 *
 * 收益：
 *   1. 写入从 KV（免费 1k 写/天）迁到 D1（免费 100k 写/天），10GB 200 片任务
 *      从 ~400 次 KV 写/删降至 0 次 KV 写。
 *   2. 断点续传与合并补齐从「1 次 KV list + N 次串行 KV get（数秒）」收敛为
 *      单条 SQL 查询（数毫秒）。
 *   3. 清理从 N 次 KV delete 收敛为单条 DELETE WHERE upload_id = ?。
 */
const M0018_UPLOAD_PARTS = [
  `CREATE TABLE IF NOT EXISTS upload_parts (
  upload_id   TEXT    NOT NULL,
  chunk_index INTEGER NOT NULL,
  part_number INTEGER NOT NULL,
  etag        TEXT    NOT NULL,
  size        INTEGER NOT NULL DEFAULT 0,
  uploaded_at INTEGER NOT NULL,
  expires_at  INTEGER,
  PRIMARY KEY (upload_id, chunk_index)
)`,
  `CREATE INDEX IF NOT EXISTS idx_upload_parts_expires
  ON upload_parts(expires_at)`,
];

const M0019_FILE_TRASH = [
  `ALTER TABLE files ADD COLUMN trashed_at INTEGER`,
];

const M0020_TRASH_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_files_trashed_at ON files(trashed_at DESC)
    WHERE trashed_at IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_active_content_sha ON files(content_sha)
    WHERE content_sha IS NOT NULL AND trashed_at IS NULL`,
  `DROP INDEX IF EXISTS idx_files_content_sha`,
];

// ============================================================================
// Migration 0021 — 密码库独立存储（替代借道 Pastebin，支持乐观锁 revision）
// ============================================================================

const M0021_VAULT_RECORDS = [
  `CREATE TABLE IF NOT EXISTS vault_records (
  vault_key   TEXT    PRIMARY KEY,
  revision    INTEGER NOT NULL DEFAULT 1,
  envelope    TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT,
  byte_size   INTEGER NOT NULL DEFAULT 0
)`,
];

const M0022_TELEGRAM_UPLOAD_GUARDS = [
  `CREATE TABLE IF NOT EXISTS telegram_upload_guards (
  guard_key TEXT PRIMARY KEY,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  retain_until INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_telegram_upload_guards_retention
  ON telegram_upload_guards(retain_until)`,
];

const M0023_WEBDAV_MOUNT = [
  `CREATE TABLE IF NOT EXISTS webdav_mount (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  root_path TEXT NOT NULL,
  invalidated INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE TRIGGER IF NOT EXISTS webdav_mount_on_folder_delete
  AFTER DELETE ON files
  WHEN OLD.is_folder = 1
  BEGIN
    UPDATE webdav_mount SET invalidated = 1
      WHERE id = 1 AND root_path = OLD.folder_path AND invalidated = 0;
  END`,
  `CREATE TRIGGER IF NOT EXISTS webdav_mount_on_folder_change
  AFTER UPDATE OF folder_path, is_folder, trashed_at ON files
  WHEN OLD.is_folder = 1 AND (OLD.folder_path IS NOT NEW.folder_path OR NEW.is_folder != 1 OR NEW.trashed_at IS NOT NULL)
  BEGIN
    UPDATE webdav_mount SET invalidated = 1
      WHERE id = 1 AND root_path = OLD.folder_path AND invalidated = 0;
  END`,
];

const M0024_TRASH_MIRROR = [
  `CREATE TABLE IF NOT EXISTS file_trash_mirror (
    file_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    pending INTEGER NOT NULL DEFAULT 1,
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TRIGGER IF NOT EXISTS file_trash_mirror_on_change
   AFTER UPDATE OF trashed_at ON files
   WHEN OLD.trashed_at IS NOT NEW.trashed_at
   BEGIN
     INSERT INTO file_trash_mirror (file_id) VALUES (NEW.id)
     ON CONFLICT(file_id) DO UPDATE SET version = version + 1, pending = 1;
   END`,
];

const M0025_AUTH_SESSIONS = [
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    token_digest TEXT UNIQUE NOT NULL,
    username TEXT NOT NULL,
    credential_tag TEXT NOT NULL,
    auth_method TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_account
    ON auth_sessions (username, credential_tag, last_seen_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions (expires_at)`,
];

const M0026_SESSION_PASSKEY = [
  `ALTER TABLE auth_sessions ADD COLUMN passkey_id TEXT`,
];

const M0027_PASSKEYS = [
  `CREATE TABLE IF NOT EXISTS auth_passkeys (
    id TEXT PRIMARY KEY NOT NULL,
    username TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_passkeys_account
    ON auth_passkeys (username, rp_id, created_at) WHERE revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_passkey
    ON auth_sessions (passkey_id) WHERE passkey_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS auth_passkey_transactions (
    digest TEXT PRIMARY KEY NOT NULL,
    purpose TEXT NOT NULL,
    username TEXT NOT NULL,
    origin TEXT NOT NULL,
    session_id TEXT NOT NULL,
    target TEXT NOT NULL,
    challenge TEXT NOT NULL,
    passkey_id TEXT,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_passkey_transactions_expiry
    ON auth_passkey_transactions (expires_at)`,
  `CREATE TRIGGER IF NOT EXISTS auth_passkey_revoke_sessions
    AFTER UPDATE OF revoked_at ON auth_passkeys
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      DELETE FROM auth_sessions WHERE passkey_id = NEW.id;
    END`,
];

const M0028_FOLDER_TRASH = [
  `ALTER TABLE files ADD COLUMN trash_group TEXT`,
  `ALTER TABLE files ADD COLUMN purge_started INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE files ADD COLUMN purge_payload_done INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE files ADD COLUMN purge_lease_until INTEGER NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS idx_files_purge_tombstones ON files(updated_at) WHERE purge_started = 2`,
  `CREATE INDEX IF NOT EXISTS idx_files_purge_lease ON files(purge_lease_until) WHERE purge_lease_until > 0`,
  `CREATE INDEX IF NOT EXISTS idx_files_trash_group ON files(trash_group) WHERE trash_group IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS folder_trash (
    id TEXT PRIMARY KEY,
    original_path TEXT NOT NULL,
    restore_path TEXT,
    trashed_at INTEGER NOT NULL,
    purging INTEGER NOT NULL DEFAULT 0
  )`,
  `DROP TRIGGER IF EXISTS file_trash_mirror_on_change`,
  `CREATE TRIGGER IF NOT EXISTS file_trash_mirror_on_change
   AFTER UPDATE OF trashed_at ON files
   WHEN NEW.is_folder = 0 AND OLD.trashed_at IS NOT NEW.trashed_at
   BEGIN
     INSERT INTO file_trash_mirror (file_id) VALUES (NEW.id)
     ON CONFLICT(file_id) DO UPDATE SET version = version + 1, pending = 1;
   END`,
];

const M0029_D1_AUTHORITY = [
  `CREATE TABLE IF NOT EXISTS deployment_d1_upgrade (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    database_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT '{}',
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    ready_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS deployment_d1_imported (
    source_key TEXT PRIMARY KEY
  )`,
];

const M0030_FILE_DELETION = [
  `CREATE INDEX IF NOT EXISTS idx_files_storage_reference
    ON files(storage, storage_key) WHERE is_folder = 0 AND purge_started < 2`,
  `CREATE INDEX IF NOT EXISTS idx_files_pending_payload
    ON files(storage, storage_key) WHERE purge_started = 1 AND purge_payload_done = 0`,
  `CREATE TRIGGER IF NOT EXISTS files_archive_replaced_payload
   AFTER UPDATE OF storage, storage_key ON files
   WHEN OLD.is_folder = 0 AND OLD.trashed_at IS NULL AND NEW.trashed_at IS NULL
     AND OLD.storage_key IS NOT NULL
     AND (OLD.storage IS NOT NEW.storage OR OLD.storage_key IS NOT NEW.storage_key)
     AND json_extract(NEW.storage_extra, '$.contentVersion') IS NOT NULL
   BEGIN
     INSERT INTO files (
       id, storage, storage_key, storage_extra, file_name, file_size, file_type, mime,
       folder_path, uploaded_at, trashed_at, updated_at
     ) VALUES (
       'replaced-' || lower(hex(randomblob(16))), OLD.storage, OLD.storage_key, OLD.storage_extra,
       OLD.file_name, OLD.file_size, OLD.file_type, OLD.mime, OLD.folder_path, OLD.uploaded_at,
       NEW.updated_at, NEW.updated_at
     );
   END`,
  `CREATE TRIGGER IF NOT EXISTS files_guard_purging_payload_insert
   BEFORE INSERT ON files
   WHEN NEW.is_folder = 0 AND NEW.storage_key IS NOT NULL AND EXISTS (
     SELECT 1 FROM files AS pending
      WHERE pending.is_folder = 0 AND pending.purge_started = 1 AND pending.purge_payload_done = 0
        AND ((pending.storage = NEW.storage AND pending.storage_key = NEW.storage_key)
          OR (pending.storage IN ('telegram', 'kv') AND NEW.storage IN ('telegram', 'kv') AND EXISTS (
            SELECT 1
              FROM json_tree(CASE WHEN json_valid(pending.storage_extra) THEN pending.storage_extra ELSE '{}' END) AS old_ref
              JOIN json_tree(CASE WHEN json_valid(NEW.storage_extra) THEN NEW.storage_extra ELSE '{}' END) AS new_ref
                ON CAST(new_ref.atom AS INTEGER) = CAST(old_ref.atom AS INTEGER)
             WHERE old_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND new_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND CAST(old_ref.atom AS INTEGER) > 0
          )))
   )
   BEGIN
     SELECT RAISE(ABORT, 'File storage object has a pending deletion');
   END`,
  `CREATE TRIGGER IF NOT EXISTS files_guard_purging_payload_update
   BEFORE UPDATE OF storage, storage_key ON files
   WHEN NEW.is_folder = 0 AND NEW.storage_key IS NOT NULL AND EXISTS (
     SELECT 1 FROM files AS pending
      WHERE pending.is_folder = 0 AND pending.purge_started = 1 AND pending.purge_payload_done = 0
        AND ((pending.storage = NEW.storage AND pending.storage_key = NEW.storage_key)
          OR (pending.storage IN ('telegram', 'kv') AND NEW.storage IN ('telegram', 'kv') AND EXISTS (
            SELECT 1
              FROM json_tree(CASE WHEN json_valid(pending.storage_extra) THEN pending.storage_extra ELSE '{}' END) AS old_ref
              JOIN json_tree(CASE WHEN json_valid(NEW.storage_extra) THEN NEW.storage_extra ELSE '{}' END) AS new_ref
                ON CAST(new_ref.atom AS INTEGER) = CAST(old_ref.atom AS INTEGER)
             WHERE old_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND new_ref.key IN ('telegramMessageId', 'msgId', 'messageId')
               AND CAST(old_ref.atom AS INTEGER) > 0
          )))
   )
   BEGIN
     SELECT RAISE(ABORT, 'File storage object has a pending deletion');
   END`,
  `CREATE TABLE IF NOT EXISTS airdrop_temp_cleanup (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    file_json TEXT NOT NULL,
    retry_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_airdrop_temp_cleanup_due ON airdrop_temp_cleanup(retry_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_airdrop_temp_cleanup_room ON airdrop_temp_cleanup(code, retry_at, id)`,
  `CREATE TRIGGER IF NOT EXISTS airdrop_queue_temp_cleanup
   AFTER UPDATE OF status ON airdrop_sessions
   WHEN NEW.status IN ('done', 'failed', 'cancelled', 'expired')
     AND OLD.status NOT IN ('done', 'failed', 'cancelled', 'expired')
   BEGIN
     INSERT INTO airdrop_temp_cleanup(code, file_json)
     SELECT NEW.code, value FROM json_each(CASE WHEN json_valid(NEW.files_json) THEN NEW.files_json ELSE '[]' END)
     WHERE type = 'object' AND json_extract(value, '$.key') IS NOT NULL
       AND json_extract(value, '$.backend') IN ('r2', 'telegram');
   END`,
];

const M0031_FILE_R2_MOVES = [
  `CREATE TABLE IF NOT EXISTS file_r2_moves (
    file_id TEXT PRIMARY KEY,
    source_hash TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    upload_id TEXT,
    parts TEXT NOT NULL DEFAULT '[]',
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_file_r2_moves_updated ON file_r2_moves(updated_at)`,
];

const M0032_UPLOAD_PART_SHA256 = [
  `ALTER TABLE upload_parts ADD COLUMN sha256 TEXT`,
];

const M0033_TELEGRAM_UPLOAD_COOLDOWNS = [
  `CREATE TABLE IF NOT EXISTS telegram_upload_cooldowns (
    chat_id TEXT PRIMARY KEY,
    until_ms INTEGER NOT NULL
  )`,
];

const M0034_TELEGRAM_UPLOAD_PERMITS = [
  `CREATE TABLE IF NOT EXISTS telegram_upload_sessions (
    upload_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, chat_id TEXT NOT NULL,
    file_size INTEGER NOT NULL, chunk_size INTEGER NOT NULL, total_chunks INTEGER NOT NULL,
    contract TEXT NOT NULL, remote INTEGER NOT NULL, expires_at INTEGER NOT NULL, next_index INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_telegram_sessions_expiry ON telegram_upload_sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS telegram_channel_permits (
    chat_id TEXT PRIMARY KEY, upload_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
    attempt TEXT NOT NULL, ticket TEXT NOT NULL, sha256 TEXT NOT NULL, sending INTEGER NOT NULL,
    until_ms INTEGER NOT NULL, next_start_ms INTEGER NOT NULL
  )`,
];

const M0035_FILE_REQUESTS = [
  `CREATE TABLE IF NOT EXISTS collect_bucket (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), marker TEXT NOT NULL, bucket_nonce TEXT, ready INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS collect_links (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
    folder_path TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    max_files INTEGER NOT NULL, max_file_bytes INTEGER NOT NULL, max_total_bytes INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0, target_lost INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS collect_entries (
    id TEXT PRIMARY KEY, link_id TEXT NOT NULL REFERENCES collect_links(id),
    retry_key TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL,
    object_key TEXT NOT NULL UNIQUE, r2_etag TEXT, created_at INTEGER NOT NULL, cleanup_after INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
    UNIQUE(link_id,retry_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_collect_entries_link ON collect_entries(link_id, state, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_collect_cleanup ON collect_entries(state, cleanup_after, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_collect_target ON collect_links(folder_path) WHERE target_lost=0`,
  `CREATE TRIGGER IF NOT EXISTS collect_folder_removed AFTER DELETE ON files
    WHEN OLD.is_folder=1 BEGIN
      UPDATE collect_links SET target_lost=1, revoked=1 WHERE folder_path=OLD.folder_path AND target_lost=0;
    END`,
  `CREATE TRIGGER IF NOT EXISTS collect_folder_changed AFTER UPDATE OF id, folder_path, trashed_at, is_folder ON files
    WHEN OLD.is_folder=1 AND (OLD.id IS NOT NEW.id OR OLD.folder_path IS NOT NEW.folder_path OR NEW.trashed_at IS NOT NULL OR NEW.is_folder<>1)
    BEGIN
      UPDATE collect_links SET target_lost=1, revoked=1 WHERE folder_path=OLD.folder_path AND target_lost=0;
    END`,
];

const M0036_FILE_REQUEST_MULTIPART = [
  `CREATE TABLE IF NOT EXISTS collect_multipart (
    entry_id TEXT PRIMARY KEY REFERENCES collect_entries(id),
    upload_id TEXT, op_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    touched_at INTEGER NOT NULL, init_attempts INTEGER NOT NULL DEFAULT 0,
    complete_attempts INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_collect_multipart_touch ON collect_multipart(touched_at,entry_id)`,
  `CREATE TABLE IF NOT EXISTS collect_multipart_parts (
    entry_id TEXT NOT NULL REFERENCES collect_multipart(entry_id),
    number INTEGER NOT NULL, attempt INTEGER NOT NULL, bytes INTEGER NOT NULL,
    sha256 TEXT, etag TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(entry_id,number)
  )`,
];

const COLLECT_TELEGRAM_MIGRATION = '0037_file_request_telegram';
const M0037_FILE_REQUEST_TELEGRAM = [
  `CREATE TABLE IF NOT EXISTS collect_preferences (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), backend TEXT NOT NULL CHECK(backend IN ('telegram','r2'))
  )`,
  `ALTER TABLE collect_links ADD COLUMN backend TEXT NOT NULL DEFAULT 'r2'`,
  `ALTER TABLE collect_links ADD COLUMN telegram_bot_id TEXT`,
  `ALTER TABLE collect_links ADD COLUMN telegram_chat_id TEXT`,
  `ALTER TABLE collect_multipart_parts ADD COLUMN telegram_status TEXT`,
  `ALTER TABLE collect_multipart_parts ADD COLUMN telegram_message_id INTEGER`,
  `ALTER TABLE collect_multipart_parts ADD COLUMN telegram_file_id TEXT`,
  `ALTER TABLE collect_multipart_parts ADD COLUMN telegram_sent_at INTEGER`,
  `ALTER TABLE collect_multipart_parts ADD COLUMN telegram_cleanup_after INTEGER NOT NULL DEFAULT 0`,
];

// One row owns a newly opted-in staged upload. The phase transition and physical
// receipt share a database so a cancel cannot erase an ambiguous write.
const M0038_STAGED_UPLOAD_SESSIONS = [
  `CREATE TABLE IF NOT EXISTS staged_upload_sessions (
    upload_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, resume_key TEXT NOT NULL,
    contract TEXT, phase TEXT NOT NULL CHECK(phase IN ('uploading','writing','stored','done','canceled')),
    digest TEXT, receipt TEXT, outcome TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_staged_session_resume ON staged_upload_sessions(owner_id,resume_key,created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_staged_session_expiry ON staged_upload_sessions(expires_at)`,
];

// Existing exhibits have no proof of origin. NULL deliberately means hidden,
// not "look in KV". A compatible old writer will also leave this column NULL.
const M0039_SHOW_SOURCE = [
  `ALTER TABLE show_entries ADD COLUMN source_ref TEXT`,
];

// Keep the indexed source on ordinary edits, moves within a folder tree,
// permission changes and trash/restore. Deletion, replacement or changing
// the backing object retires it, even if a later insert reuses the same ID.
// Rotate the tombstone to invalidate an in-progress administrator review.
const M0040_SHOW_SOURCE_LIFECYCLE = [
  `CREATE INDEX IF NOT EXISTS idx_show_source ON show_entries(source_ref)`,
  `CREATE TRIGGER IF NOT EXISTS show_source_deleted AFTER DELETE ON files BEGIN
    UPDATE show_entries SET source_ref='retired:' || hex(randomblob(16))
    WHERE source_ref='d1:' || OLD.id OR file_key=OLD.kv_key;
  END`,
  `CREATE TRIGGER IF NOT EXISTS show_source_inserted AFTER INSERT ON files BEGIN
    UPDATE show_entries SET source_ref='retired:' || hex(randomblob(16))
    WHERE source_ref='d1:' || NEW.id OR file_key=NEW.kv_key;
  END`,
  `CREATE TRIGGER IF NOT EXISTS show_source_changed AFTER UPDATE OF
    id, kv_key, is_folder, storage, storage_key, storage_extra, content_sha, file_size, uploaded_at, created_at ON files
    WHEN OLD.id IS NOT NEW.id OR OLD.kv_key IS NOT NEW.kv_key OR OLD.is_folder IS NOT NEW.is_folder
      OR OLD.storage IS NOT NEW.storage OR OLD.storage_key IS NOT NEW.storage_key OR OLD.storage_extra IS NOT NEW.storage_extra
      OR OLD.content_sha IS NOT NEW.content_sha OR OLD.file_size IS NOT NEW.file_size
      OR OLD.uploaded_at IS NOT NEW.uploaded_at OR OLD.created_at IS NOT NEW.created_at
    BEGIN
      UPDATE show_entries SET source_ref='retired:' || hex(randomblob(16))
      WHERE source_ref IN ('d1:' || OLD.id, 'd1:' || NEW.id) OR file_key IN (OLD.kv_key, NEW.kv_key);
    END`,
];

// Content is a lookup hint, not a file identity or an upload reservation.
// Same-content logical files are valid; continue to enforce id and share slug uniqueness.
const M0041_FILE_CONTENT_LOOKUP = [
  `CREATE INDEX IF NOT EXISTS idx_files_content_lookup ON files(content_sha, uploaded_at DESC, id)
    WHERE content_sha IS NOT NULL AND trashed_at IS NULL AND is_folder = 0`,
  `DROP INDEX IF EXISTS idx_files_active_content_sha`,
  `DROP INDEX IF EXISTS idx_files_content_sha`,
];

// Only anonymous destination admissions: separate from files, uploads and provider IDs.
// The composite primary key serves the old-day cleanup as well as subject lookups.
const M0042_GUEST_UPLOAD_QUOTA = [
  `CREATE TABLE IF NOT EXISTS guest_upload_daily (
    quota_day TEXT NOT NULL,
    subject TEXT NOT NULL,
    legacy_floor INTEGER NOT NULL CHECK (legacy_floor >= 0),
    admitted INTEGER NOT NULL CHECK (admitted >= 0),
    PRIMARY KEY (quota_day, subject)
  )`,
  `CREATE TRIGGER IF NOT EXISTS prune_guest_upload_daily AFTER INSERT ON guest_upload_daily BEGIN
    DELETE FROM guest_upload_daily WHERE rowid IN (
      SELECT rowid FROM guest_upload_daily WHERE quota_day < date(NEW.quota_day, '-1 day')
      ORDER BY quota_day, subject LIMIT 32
    );
  END`,
];

// Existing imported bundles leave the generation NULL until their first
// authorized mutation. Unlike a timestamp it cannot repeat on a recreation.
const M0043_BUNDLE_MUTATION_GENERATION = [
  `ALTER TABLE bundles ADD COLUMN mutation_generation TEXT CHECK(
    mutation_generation IS NULL OR
    (length(mutation_generation)=32 AND mutation_generation NOT GLOB '*[^0-9a-f]*'))`,
];

// A room debit and room creation are one transaction; no raw source IP is stored.
const M0044_AIRDROP_ROOM_QUOTA = [
  `CREATE TABLE IF NOT EXISTS airdrop_room_daily (
    quota_day TEXT NOT NULL,
    subject TEXT NOT NULL,
    legacy_floor INTEGER NOT NULL CHECK (legacy_floor >= 0),
    created INTEGER NOT NULL CHECK (created >= 0),
    PRIMARY KEY (quota_day, subject)
  )`,
  `CREATE TRIGGER IF NOT EXISTS prune_airdrop_room_daily AFTER INSERT ON airdrop_room_daily BEGIN
    DELETE FROM airdrop_room_daily WHERE rowid IN (
      SELECT rowid FROM airdrop_room_daily WHERE quota_day < date(NEW.quota_day, '-1 day')
      ORDER BY quota_day, subject LIMIT 32
    );
  END`,
];

// This pending sentinel is created exactly once. A missing row on an
// existing table is missing key state, not permission to generate again.
// Do not replay this DDL as an idempotent table repair.
const M0045_BUNDLE_VISITOR_KEY = [
  `CREATE TABLE bundle_visitor_key (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    state INTEGER NOT NULL CHECK(state IN (0,1)),
    database_id TEXT,
    signing_key TEXT,
    CHECK((state=0 AND database_id IS NULL AND signing_key IS NULL) OR
          (state=1 AND database_id IS NOT NULL AND length(database_id)>0 AND
           signing_key IS NOT NULL AND length(signing_key)=64 AND signing_key NOT GLOB '*[^0-9a-f]*'))
  )`,
  `INSERT INTO bundle_visitor_key(singleton,state) VALUES(1,0)`,
];

// The first index also covers folder counts. The second is normally empty:
// merge possible non-canonical paths into the ID stream for the JS matcher.
const M0046_BROWSER_FOLDER = [
  `CREATE INDEX IF NOT EXISTS idx_files_browser_folder ON files(folder_path, id)
    WHERE is_folder = 0 AND trashed_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_files_browser_legacy ON files(id)
    WHERE is_folder = 0 AND trashed_at IS NULL AND (
      (folder_path != '' AND (
        instr(folder_path, char(92)) OR instr('/' || folder_path || '/', '/' || '/')
        OR instr('/' || folder_path || '/', '/./') OR instr('/' || folder_path || '/', '/../')
        OR ('/' || folder_path || '/') GLOB ('*/[' || char(9,10,11,12,13,32,160,5760,8192) || '-' || char(8202,8232,8233,8239,8287,12288,65279) || ']*')
        OR ('/' || folder_path || '/') GLOB ('*[' || char(9,10,11,12,13,32,160,5760,8192) || '-' || char(8202,8232,8233,8239,8287,12288,65279) || ']/' || '*')
      ))
      OR instr(storage_extra, '"folderPath"') OR instr(storage_extra, '"path"') OR instr(storage_extra, char(92) || 'u')
    )`,
];

// Use the literal partial-index predicate for every seek. SQLite requires
// structural equality, including the JS trim character set at segment edges.
export const browserLegacyWhere = M0046_BROWSER_FOLDER[1].slice(M0046_BROWSER_FOLDER[1].indexOf('WHERE '));

export const MIGRATIONS = [
  { id: '0001_files', statements: M0001_FILES },
  {
    id: '0002_folder_markers',
    guard: { type: 'column', table: 'files', column: 'is_folder' },
    statements: M0002_FOLDER_MARKERS,
  },
  { id: '0003_share_bundles', statements: M0003_SHARE_BUNDLES },
  {
    id: '0004_file_type',
    guard: { type: 'column', table: 'files', column: 'file_type' },
    statements: M0004_FILE_TYPE,
  },
  { id: '0005_tokens_pastes_audit', statements: M0005_TOKENS_PASTES_AUDIT },
  {
    id: '0006_files_share_title',
    guard: { type: 'column', table: 'files', column: 'share_title' },
    statements: M0006_FILES_SHARE_TITLE,
  },
  {
    id: '0007_files_share_description',
    guard: { type: 'column', table: 'files', column: 'share_description' },
    statements: M0007_FILES_SHARE_DESCRIPTION,
  },
  {
    id: '0008_bundles_title',
    guard: { type: 'column', table: 'bundles', column: 'title' },
    statements: M0008_BUNDLES_TITLE,
  },
  {
    id: '0009_bundles_description',
    guard: { type: 'column', table: 'bundles', column: 'description' },
    statements: M0009_BUNDLES_DESCRIPTION,
  },
  // 全 CREATE TABLE / INDEX IF NOT EXISTS，天然幂等，不需要 guard
  { id: '0010_airdrop', statements: M0010_AIRDROP },
  // Reconciled below on every cold/forced migration, including an old
  // partial ALTER sequence which was already marked as applied.
  { id: '0011_airdrop_files', statements: M0011_AIRDROP_FILES },
  { id: '0012_airdrop_stats_detail', statements: M0012_AIRDROP_STATS_DETAIL },
// 纯 CREATE TABLE IF NOT EXISTS，天然幂等，不需要 guard
  { id: '0013_file_thumbs', statements: M0013_FILE_THUMBS },
  // 纯 CREATE TABLE IF NOT EXISTS，天然幂等，不需要 guard
  { id: '0014_api_idempotency', statements: M0014_API_IDEMPOTENCY },
  { id: '0015_airdrop_join_limits', statements: M0015_AIRDROP_JOIN_LIMITS },
  { id: '0016_show_entries', statements: M0016_SHOW_ENTRIES },
  {
    id: '0017_show_tag',
    guard: { type: 'column', table: 'show_entries', column: 'tag' },
    statements: M0017_SHOW_TAG,
  },
  { id: '0018_upload_parts', statements: M0018_UPLOAD_PARTS },
  {
    id: '0019_file_trash',
    guard: { type: 'column', table: 'files', column: 'trashed_at' },
    statements: M0019_FILE_TRASH,
  },
  { id: '0020_trash_indexes', statements: M0020_TRASH_INDEXES },
  { id: '0021_vault_records', statements: M0021_VAULT_RECORDS },
  { id: '0022_telegram_upload_guards', statements: M0022_TELEGRAM_UPLOAD_GUARDS },
  { id: '0023_webdav_mount', statements: M0023_WEBDAV_MOUNT },
  { id: '0024_trash_mirror', statements: M0024_TRASH_MIRROR },
  { id: '0025_auth_sessions', statements: M0025_AUTH_SESSIONS },
  {
    id: '0026_session_passkey',
    guard: { type: 'column', table: 'auth_sessions', column: 'passkey_id' },
    statements: M0026_SESSION_PASSKEY,
  },
  { id: '0027_passkeys', statements: M0027_PASSKEYS },
  {
    id: '0028_folder_trash',
    guard: { type: 'column', table: 'files', column: 'purge_lease_until' },
    statements: M0028_FOLDER_TRASH,
    atomic: true,
  },
  { id: '0029_d1_authority', statements: M0029_D1_AUTHORITY, atomic: true },
  { id: '0030_file_deletion', statements: M0030_FILE_DELETION, atomic: true },
  { id: '0031_file_r2_moves', statements: M0031_FILE_R2_MOVES, atomic: true },
  {
    id: '0032_upload_part_sha256',
    guard: { type: 'column', table: 'upload_parts', column: 'sha256' },
    statements: M0032_UPLOAD_PART_SHA256,
  },
  { id: '0033_telegram_upload_cooldowns', statements: M0033_TELEGRAM_UPLOAD_COOLDOWNS },
  { id: '0034_telegram_upload_permits', statements: M0034_TELEGRAM_UPLOAD_PERMITS },
  { id: '0035_file_requests', atomic: true, statements: M0035_FILE_REQUESTS },
  { id: '0036_file_request_multipart', atomic: true, statements: M0036_FILE_REQUEST_MULTIPART },
  { id: '0037_file_request_telegram', atomic: true, statements: M0037_FILE_REQUEST_TELEGRAM },
  { id: '0038_staged_upload_sessions', atomic: true, statements: M0038_STAGED_UPLOAD_SESSIONS },
  {
    id: '0039_show_source',
    guard: { type: 'column', table: 'show_entries', column: 'source_ref' },
    statements: M0039_SHOW_SOURCE,
  },
  { id: '0040_show_source_lifecycle', atomic: true, statements: M0040_SHOW_SOURCE_LIFECYCLE },
  { id: '0041_file_content_lookup', atomic: true, statements: M0041_FILE_CONTENT_LOOKUP },
  { id: '0042_guest_upload_quota', atomic: true, statements: M0042_GUEST_UPLOAD_QUOTA },
  { id: '0043_bundle_mutation_generation',
    guard: { type: 'column', table: 'bundles', column: 'mutation_generation' },
    atomic: true, statements: M0043_BUNDLE_MUTATION_GENERATION },
  { id: '0044_airdrop_room_quota', atomic: true, statements: M0044_AIRDROP_ROOM_QUOTA },
  { id: '0045_bundle_visitor_key', atomic: true, statements: M0045_BUNDLE_VISITOR_KEY },
  { id: '0046_browser_folder', atomic: true, statements: M0046_BROWSER_FOLDER },
];

/**
 * Read only the simple, fixed column definitions of the original migration
 * DDL. Do not maintain a second set of default values, or generate arbitrary
 * ALTER statements from the current database schema.
 * @param {string} declaration
 * @returns {{name:string,type:string,notnull:number,pk:number,defaultValue:string|null}}
 */
function airdropColumnDefinition(declaration) {
  const match = /^\s*(\w+)\s+(TEXT|INTEGER)(?:\s+(PRIMARY KEY(?: AUTOINCREMENT)?|NOT NULL(?: DEFAULT (\d+|'[^']*'))?))?\s*,?\s*$/.exec(declaration);
  if (!match) throw new Error('Unsupported historical Airdrop column definition');
  const [, name, type, clause = '', defaultValue = null] = match;
  return { name, type, notnull: clause.startsWith('NOT NULL') ? 1 : 0,
    pk: clause.startsWith('PRIMARY KEY') ? 1 : 0, defaultValue };
}

const AIRDROP_COLUMN_REPAIRS = [
  { id: '0011_airdrop_files', table: 'airdrop_sessions', baseSql: M0010_AIRDROP[0], statements: M0011_AIRDROP_FILES },
  { id: '0012_airdrop_stats_detail', table: 'airdrop_stats', baseSql: M0010_AIRDROP[3], statements: M0012_AIRDROP_STATS_DETAIL },
].map(({id, table, baseSql, statements}) => {
  if (!baseSql.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (\n`) || !baseSql.endsWith('\n)')) {
    throw new Error('Unexpected historical Airdrop table definition');
  }
  const base = baseSql.split('\n').slice(1, -1).map(airdropColumnDefinition);
  const additions = statements.map(sql => {
    const prefix = `ALTER TABLE ${table} ADD COLUMN `;
    if (!sql.startsWith(prefix)) throw new Error('Unexpected historical Airdrop ALTER');
    return { ...airdropColumnDefinition(sql.slice(prefix.length)), sql };
  });
  return { id, table, base, additions };
});

/** @typedef {typeof AIRDROP_COLUMN_REPAIRS[number]} AirdropRepair */

// ============================================================================
// 运行时自动迁移
// ============================================================================

// Cache success and single-flight independently for each D1 binding. A failed
// probe does not poison the next request or another database in this isolate.
let schemaCache = new WeakMap();

/** @param {object} db */
function migrationState(db) {
  let cached = schemaCache.get(db);
  if (!cached) schemaCache.set(db, cached = {
    ready: false, authReady: false, inFlight: null, repairing: false, authEpoch: 0,
  });
  return cached;
}

/**
 * Auth has its own complete migration chain. On an already initialized
 * site, a cold deployment need not run unrelated schema writes just to
 * validate or issue a session. Fresh/incomplete databases still use the
 * normal migration runner; this does not relax file authority checks.
 * @param {import('./auth-sessions.js').AuthEnv} env
 * @returns {Promise<boolean>}
 */
export async function ensureAuthSchema(env) {
  const db = env.DB;
  if (!db?.prepare) return false;
  const cached = migrationState(db);
  // Explicit repair keeps its barrier. An ordinary migration must not delay a
  // complete auth schema, even if a file or settings request started it first.
  if (cached.repairing && cached.inFlight) return (await cached.inFlight).ok;
  if (cached.ready || cached.authReady) return true;
  // A repair or a failed health check invalidates any older in-flight read.
  const authEpoch = cached.authEpoch;
  try {
    const row = /** @type {{present?: number}|null} */ (await db.prepare(
      `SELECT COUNT(*) AS present FROM ${META_TABLE} WHERE version IN (?, ?, ?)`
    ).bind('0025_auth_sessions', '0026_session_passkey', '0027_passkeys').first());
    if (row?.present === 3 && authEpoch === cached.authEpoch) {
      cached.authReady = true;
      return true;
    }
  } catch {
    // An older or unavailable database is handled by the existing runner.
  }
  return (await ensureSchema(env)).ok;
}


export async function ensureSchema(env, { force = false } = {}) {
  if (!isD1Enabled(env)) return { ok: false, disabled: true };
  const db = env.DB;
  const cache = migrationState(db);
  if (cache.inFlight) return cache.inFlight;
  if (cache.ready && !force) return { ok: true, skipped: true };

  cache.ready = false;
  if (force) {
    cache.repairing = true;
    cache.authReady = false;
    cache.authEpoch++;
  }
  cache.inFlight = runMigrations(env)
    .then((result) => {
      cache.ready = result.ok;
      return result;
    })
    .finally(() => { cache.inFlight = null; cache.repairing = false; });
  return cache.inFlight;
}

/**
 * 实际执行迁移。
 *
 * 用独立的 `schema_migrations` 表记录已执行版本，这样：
 *   · 已执行的跳过（省掉重复 DDL 的开销）
 *   · 新部署带来的新迁移会被自动应用
 *   · 即使 meta 表丢失（极罕见）也有 guard / IF NOT EXISTS 兜底
 *
 * @param {BoundMigrationEnv} env
 * @returns {Promise<{ok: boolean, applied?: string[], error?: string}>}
 */
async function runMigrations(env) {
  const applied = [];

  try {
    // meta 表本身也要幂等创建（必须先于版本查询建好）
    requireWrite(await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
        version     TEXT    PRIMARY KEY,
        applied_at  INTEGER
      )`
    ).run(), META_TABLE);

    const done = await env.DB.prepare(`SELECT version FROM ${META_TABLE}`).all();
    const doneSet = new Set(requireRows(done, META_TABLE).map((r) => String(r.version)));

    for (const migration of MIGRATIONS) {
      if (migration.id === COLLECT_TELEGRAM_MIGRATION) {
        if (await reconcileCollectTelegram(env, doneSet.has(migration.id))) applied.push(migration.id);
        continue;
      }
      const airdrop = AIRDROP_COLUMN_REPAIRS.find(repair => repair.id === migration.id);
      if (airdrop) {
        if (await reconcileAirdropColumns(env, airdrop, doneSet.has(migration.id))) applied.push(migration.id);
        continue;
      }
      if (doneSet.has(migration.id)) continue;
      if (migration.id === '0010_airdrop' && AIRDROP_COLUMN_REPAIRS.some(repair => doneSet.has(repair.id))) {
        // A later recorded version means 0010 was previously applied. A
        // missing 0010 marker cannot authorize rebuilding lost base tables.
        for (const repair of AIRDROP_COLUMN_REPAIRS) {
          const shape = await inspectAirdropColumns(env, repair);
          if (!shape.constraints[repair.table]) throw new Error(`D1 Airdrop base table incomplete: ${repair.table}`);
        }
      }

      // Manual schema setup/ledger restoration can leave the table present
      // without this migration marker. Preserve its existing row (or absence)
      // instead of recreating the pending sentinel and silently resetting a key.
      if (migration.id === '0045_bundle_visitor_key' &&
          (await tableInfo(env, 'bundle_visitor_key')).size) {
        await markApplied(env, migration.id);
        continue;
      }

      // guard：不幂等的语句需先确认前置条件
      if (migration.guard && !(await guardAllows(env, migration.guard))) {
        // 条件已满足 → 说明这条迁移实际已生效，只记版本不执行
        await markApplied(env, migration.id);
        continue;
      }

      if (migration.atomic) {
        await applyMigrationBatch(env, migration.id, migration.statements);
      } else {
        for (const sql of migration.statements) {
          requireWrite(await env.DB.prepare(sql).run(), migration.id);
        }
        await markApplied(env, migration.id);
      }
      applied.push(migration.id);
    }

    return { ok: true, applied };
  } catch (error) {
    // 迁移失败必须让调用方知道 —— 但数据层的调用方都会捕获并回落 KV，
    // 不会让整个请求 500。
    emitOperationalEvent('migration_failure', 'schema');
    return { ok: false, error: error?.message || String(error), applied };
  }
}

/** @param {MigrationReceipt|null|undefined} result @param {string} step */
function requireWrite(result, step) {
  if (result?.success === false) throw new Error(`D1 schema write failed: ${step}`);
}

/** @param {BoundMigrationEnv} env @param {string} version @param {string[]} statements
 * @param {{confirmed?:boolean}} [options] */
async function applyMigrationBatch(env, version, statements, { confirmed = false } = {}) {
  const results = await env.DB.batch([
    ...statements.map(sql => env.DB.prepare(sql)),
    appliedStatement(env, version),
  ]);
  if (!Array.isArray(results) || results.length !== statements.length + 1) {
    throw new Error(`D1 schema batch result invalid: ${version}`);
  }
  for (const result of results) {
    if (confirmed && result?.success !== true) throw new Error(`D1 schema batch receipt unconfirmed: ${version}`);
    requireWrite(result, version);
  }
}

/**
 * @template {Record<string, unknown>} Row
 * @param {SchemaRows<Row>|null|undefined} response
 * @param {string} probe
 * @returns {Row[]}
 */
function requireRows(response, probe) {
  if (response?.success === false || !Array.isArray(response?.results)) {
    throw new Error(`D1 schema probe failed: ${probe}`);
  }
  return response.results;
}

/** @param {BoundReadEnv} env @param {string} table @returns {Promise<Map<string, TableColumn>>} */
async function tableInfo(env, table) {
  /** @type {SchemaRows<TableColumn>} */
  const result = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  return new Map(requireRows(result, table).map((row) => [String(row.name), row]));
}

/** @param {BoundReadEnv} env @param {{table: string, column: string}} guard */
async function guardAllows(env, guard) {
  const columns = await tableInfo(env, guard.table);
  if (!columns.size) throw new Error(`D1 migration guard table missing: ${guard.table}`);
  return !columns.has(guard.column);
}

/**
 * Airdrop's original multi-column ALTER guards only examined the first
 * column. Verify every original base and added column, even if the old
 * marker exists. Existing values/definitions are never rewritten.
 * @param {BoundReadEnv} env
 * @param {AirdropRepair} repair
 */
async function inspectAirdropColumns(env, repair) {
  /** @type {SchemaRows<TableColumn>} */
  const result = await env.DB.prepare(`PRAGMA table_info(${repair.table})`).all();
  if (result?.success !== true || !Array.isArray(result.results) ||
      result.results.some(row => !row || typeof row.name !== 'string' || !row.name ||
        typeof row.type !== 'string' || !Number.isSafeInteger(row.pk) ||
        (row.notnull !== 0 && row.notnull !== 1) || (row.dflt_value !== null && typeof row.dflt_value !== 'string')) ||
      new Set(result.results.map(row => row.name)).size !== result.results.length) {
    throw new Error(`D1 Airdrop schema probe unconfirmed: ${repair.table}`);
  }
  const actual = new Map(result.results.map(row => [row.name, row]));
  /** @param {ReturnType<typeof airdropColumnDefinition>} expected */
  const matches = expected => {
    const row = actual.get(expected.name);
    return Boolean(row && row.type.toUpperCase() === expected.type &&
      row.pk === expected.pk && row.notnull === expected.notnull &&
      (row.dflt_value === expected.defaultValue ||
        (expected.defaultValue !== null && row.dflt_value === '(' + expected.defaultValue + ')')));
  };
  /** @type {PresenceMap} */
  const columns = {};
  /** @type {PresenceMap} */
  const constraints = { [repair.table]: repair.base.every(matches) };
  for (const column of repair.additions) {
    const label = `${repair.table}.${column.name}`;
    columns[label] = actual.has(column.name);
    constraints[label] = matches(column);
  }
  return { columns, constraints };
}

/** @param {AirdropRepair} repair @param {Awaited<ReturnType<typeof inspectAirdropColumns>>} shape */
function airdropRepairPlan(repair, shape) {
  if (!shape.constraints[repair.table]) {
    // A missing/damaged original table is not an additive migration. Do not
    // recreate it or infer lost historical sessions/statistics.
    throw new Error(`D1 Airdrop base table incomplete: ${repair.table}`);
  }
  const statements = [];
  for (const column of repair.additions) {
    const label = `${repair.table}.${column.name}`;
    if (!shape.columns[label]) statements.push(column.sql);
    else if (!shape.constraints[label]) throw new Error(`D1 Airdrop column definition mismatch: ${label}`);
  }
  return statements;
}

/** @param {BoundMigrationEnv} env @param {AirdropRepair} repair @param {boolean} recorded */
async function reconcileAirdropColumns(env, repair, recorded) {
  let statements = airdropRepairPlan(repair, await inspectAirdropColumns(env, repair));
  if (!statements.length && recorded) return false;
  // Reuse only the missing original ALTERs and persist the old version marker
  // in the same D1 transaction. A concurrent isolate may add a column first.
  try {
    await applyMigrationBatch(env, repair.id, statements, { confirmed: true });
  } catch (error) {
    const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
    if (!/duplicate column name/i.test(message)) throw error;
    statements = airdropRepairPlan(repair, await inspectAirdropColumns(env, repair));
    await applyMigrationBatch(env, repair.id, statements, { confirmed: true });
  }
  const [shape, marker] = await Promise.all([
    inspectAirdropColumns(env, repair),
    env.DB.prepare(`SELECT version FROM ${META_TABLE} WHERE version = ?`).bind(repair.id).first(),
  ]);
  if (airdropRepairPlan(repair, shape).length || marker?.version !== repair.id) {
    throw new Error(`D1 migration ${repair.id} missing schema or marker after apply`);
  }
  return statements.length > 0;
}

// The baseline collect tables must not be synthesized from scratch when their
// migration marker already exists: an absent table could represent lost data.
const COLLECT_BASE_COLUMNS = {
  collect_bucket: ['singleton', 'marker', 'bucket_nonce', 'ready'],
  collect_links: ['id', 'token_hash', 'title', 'folder_path', 'expires_at', 'created_at',
    'max_files', 'max_file_bytes', 'max_total_bytes', 'revoked', 'target_lost'],
  collect_entries: ['id', 'link_id', 'retry_key', 'name', 'bytes', 'object_key', 'r2_etag',
    'created_at', 'cleanup_after', 'state'],
  collect_multipart: ['entry_id', 'upload_id', 'op_token', 'lease_until', 'touched_at',
    'init_attempts', 'complete_attempts'],
  collect_multipart_parts: ['entry_id', 'number', 'attempt', 'bytes', 'sha256', 'etag', 'lease_until'],
};

const COLLECT_CONSTRAINTS = {
  collect_bucket: ['singleton INTEGER PRIMARY KEY CHECK(singleton=1)', 'ready INTEGER NOT NULL DEFAULT 0'],
  collect_links: ['id TEXT PRIMARY KEY', 'token_hash TEXT NOT NULL UNIQUE',
    'revoked INTEGER NOT NULL DEFAULT 0', 'target_lost INTEGER NOT NULL DEFAULT 0'],
  collect_entries: ['id TEXT PRIMARY KEY', 'link_id TEXT NOT NULL REFERENCES collect_links(id)',
    'object_key TEXT NOT NULL UNIQUE', 'cleanup_after INTEGER NOT NULL DEFAULT 0', 'UNIQUE(link_id,retry_key)'],
  collect_multipart: ['entry_id TEXT PRIMARY KEY REFERENCES collect_entries(id)',
    'lease_until INTEGER NOT NULL DEFAULT 0', 'init_attempts INTEGER NOT NULL DEFAULT 0',
    'complete_attempts INTEGER NOT NULL DEFAULT 0'],
  collect_multipart_parts: ['entry_id TEXT NOT NULL REFERENCES collect_multipart(entry_id)',
    'lease_until INTEGER NOT NULL DEFAULT 0', 'PRIMARY KEY(entry_id,number)'],
  collect_preferences: ['singleton INTEGER PRIMARY KEY CHECK(singleton=1)',
    "backend TEXT NOT NULL CHECK(backend IN ('telegram','r2'))"],
};

/** @param {unknown} sql */
function normalizedDdl(sql) {
  return String(sql || '').replace(/\bIF\s+NOT\s+EXISTS\b/gi, '').replace(/\s+/g, '').replace(/;$/, '').toLowerCase();
}

// Some restore tools copy rows and schema_migrations but omit triggers. A
// marker alone must not enable Show, nor should a damaged gallery stop uploads.
/** @param {BoundReadEnv} env @returns {Promise<PresenceMap>} */
export async function inspectShowSource(env) {
  /** @type {SchemaRows<{name: string, sql: string|null}>} */
  const result = await env.DB.prepare(
    "SELECT name, sql FROM sqlite_master WHERE name LIKE 'show_source_%' OR name='idx_show_source'"
  ).all();
  const actual = new Map(requireRows(result, 'show sqlite_master').map(row => [row.name, normalizedDdl(row.sql)]));
  return Object.fromEntries(M0040_SHOW_SOURCE_LIFECYCLE.map(sql => {
    const name = /^CREATE (?:INDEX|TRIGGER) IF NOT EXISTS (\w+)/.exec(sql)[1];
    return [name, actual.get(name) === normalizedDdl(sql)];
  }));
}

const COLLECT_OBJECTS = [...M0035_FILE_REQUESTS, ...M0036_FILE_REQUEST_MULTIPART].flatMap(sql => {
  const match = /^CREATE (INDEX|TRIGGER) IF NOT EXISTS (\w+)/.exec(sql);
  return match ? [{ kind: match[1].toLowerCase(), name: match[2], sql }] : [];
});
const COLLECT_TELEGRAM_COLUMNS = M0037_FILE_REQUEST_TELEGRAM.slice(1).map(sql => {
  const [, table, column, type, defaultValue] =
    /^ALTER TABLE (\w+) ADD COLUMN (\w+) (TEXT|INTEGER)(?: NOT NULL DEFAULT (.+))?$/.exec(sql);
  return { table, column, type, defaultValue, sql };
});

/** @param {TableColumn|undefined} row @param {string} type @param {string|undefined} defaultValue */
function correctTelegramColumn(row, type, defaultValue) {
  if (!row || row.type?.toUpperCase() !== type || Number(row.pk) !== 0) return false;
  if (defaultValue === undefined) return Number(row.notnull) === 0 && row.dflt_value === null;
  const value = String(row.dflt_value ?? '').trim().replace(/^\((.*)\)$/, '$1');
  return Number(row.notnull) === 1 && (value === defaultValue ||
    (defaultValue === "'r2'" && value === '"r2"'));
}

const COLLECT_TABLES = [...Object.keys(COLLECT_BASE_COLUMNS), 'collect_preferences'];
/** @param {BoundReadEnv} env */
async function inspectCollect(env) {
  const [master, ...tableRows] = await Promise.all([
    env.DB.prepare("SELECT name, type, sql FROM sqlite_master WHERE name LIKE 'collect_%' OR name LIKE 'idx_collect_%'").all(),
    ...COLLECT_TABLES.map(table => tableInfo(env, table)),
  ]);
  const byName = new Map(requireRows(master, 'collect sqlite_master').map(row => [row.name, row]));
  const tables = new Map(COLLECT_TABLES.map((table, i) => [table, tableRows[i]]));
  /** @type {PresenceMap} */
  const columns = {};
  /** @type {PresenceMap} */
  const objects = {};
  /** @type {PresenceMap} */
  const constraints = {};
  for (const [table, names] of Object.entries(COLLECT_BASE_COLUMNS)) {
    for (const column of names) columns[`${table}.${column}`] = tables.get(table).has(column);
  }
  for (const column of ['singleton', 'backend']) {
    columns[`collect_preferences.${column}`] = tables.get('collect_preferences').has(column);
  }
  for (const { table, column, type, defaultValue } of COLLECT_TELEGRAM_COLUMNS) {
    const info = tables.get(table).get(column);
    columns[`${table}.${column}`] = Boolean(info);
    constraints[`${table}.${column}`] = correctTelegramColumn(info, type, defaultValue);
  }
  for (const { kind, name, sql } of COLLECT_OBJECTS) {
    const actual = byName.get(name);
    objects[name] = actual?.type === kind && normalizedDdl(actual.sql) === normalizedDdl(sql);
  }
  for (const [table, requirements] of Object.entries(COLLECT_CONSTRAINTS)) {
    const actual = byName.get(table);
    constraints[table] = actual?.type === 'table' &&
      requirements.every(requirement => normalizedDdl(actual.sql).includes(normalizedDdl(requirement)));
  }
  return { columns, objects, constraints, preferencesPresent: byName.has('collect_preferences') };
}

/** @param {Awaited<ReturnType<typeof inspectCollect>>} shape */
function collectRepairPlan(shape) {
  const preferences = 'collect_preferences';
  const errors = [
    ...Object.keys(COLLECT_BASE_COLUMNS).filter(table => !shape.constraints[table]),
    ...Object.entries(shape.objects).filter(([, ok]) => !ok).map(([name]) => name),
  ];
  for (const [table, columns] of Object.entries(COLLECT_BASE_COLUMNS)) {
    for (const column of columns) {
      if (!shape.columns[`${table}.${column}`]) errors.push(`${table}.${column}`);
    }
  }
  const statements = [];
  if (!shape.preferencesPresent) {
    statements.push(M0037_FILE_REQUEST_TELEGRAM[0]);
  } else if (!shape.constraints[preferences] || !shape.columns[`${preferences}.singleton`] ||
      !shape.columns[`${preferences}.backend`]) {
    errors.push(preferences);
  }
  for (const { table, column, sql } of COLLECT_TELEGRAM_COLUMNS) {
    const name = `${table}.${column}`;
    if (!shape.columns[name]) statements.push(sql);
    else if (!shape.constraints[name]) errors.push(name);
  }
  if (errors.length) throw new Error(`D1 收件表结构不完整或约束不符：${errors.join(', ')}`);
  return statements;
}

/** @param {BoundMigrationEnv} env @param {boolean} recorded */
async function reconcileCollectTelegram(env, recorded) {
  const id = COLLECT_TELEGRAM_MIGRATION;
  let statements = collectRepairPlan(await inspectCollect(env));
  if (!statements.length && recorded) return false;

  // Every additive repair and its marker are a single D1 transaction. If
  // another isolate adds a column first, re-probe and make one bounded retry.
  try {
    await applyMigrationBatch(env, id, statements);
  } catch (error) {
    if (!/duplicate column name/i.test(error?.message || '')) throw error;
    statements = collectRepairPlan(await inspectCollect(env));
    await applyMigrationBatch(env, id, statements);
  }
  const [shape, marker] = await Promise.all([
    inspectCollect(env),
    env.DB.prepare(`SELECT version FROM ${META_TABLE} WHERE version = ?`).bind(id).first(),
  ]);
  if (collectRepairPlan(shape).length || marker?.version !== id) {
    throw new Error(`D1 migration ${id} missing schema or marker after apply`);
  }
  return statements.length > 0;
}

/** 记录某个迁移版本已应用。 @param {BoundMigrationEnv} env @param {string} version */
function appliedStatement(env, version) {
  return env.DB.prepare(
    `INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)
     ON CONFLICT(version) DO NOTHING`
  ).bind(version, now());
}

/** @param {BoundMigrationEnv} env @param {string} version */
async function markApplied(env, version) {
  requireWrite(await appliedStatement(env, version).run(), version);
}

// ============================================================================
// 运行状态自检
// ============================================================================

/** 版本记录表（第 0 号，由 runMigrations 无条件先建，故不进 MIGRATIONS）。 */
const META_TABLE = 'schema_migrations';

/**
 * 需要体检的表名：**从 DDL 自动提取** + 版本记录表。
 *
 * 表名来自本文件常量，不含外部输入，拼进 SQL 无注入风险。
 */
export const TABLES = (() => {
  const names = new Set([META_TABLE]);
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/i;
  for (const migration of MIGRATIONS) {
    for (const sql of migration.statements) {
      const match = re.exec(sql);
      if (match) names.add(match[1]);
    }
  }
  return [...names];
})();

/** 关键列检查项（缺了会静默降级，所以显式暴露出来）。 */
// 关键列体检清单。
// 只放「缺了会让业务静默走错分支」的列 —— 例如缺 is_folder 会把目录当成
// 普通文件；缺 file_type 会让统计口径悄悄回落到内存推断。纯粹为展示用的列
// 不加进来，避免每次加列都要改这里。
const REQUIRED_COLUMNS = [
  { table: 'files', column: 'is_folder' },
  { table: 'files', column: 'file_type' },
  // 分享文案：缺列不会报错，但用户填的标题/描述会被静默丢弃（写进 KV 却
  // 进不了 D1，而读侧 D1 优先 → 表现为"保存成功但刷新后没了"）。
  { table: 'files', column: 'share_title' },
  { table: 'files', column: 'share_description' },
  { table: 'bundles', column: 'title' },
  { table: 'bundles', column: 'description' },
  { table: 'show_entries', column: 'source_ref' },
];

/** @param {BoundReadEnv} env @param {string} table @param {string} column @returns {Promise<boolean|null>} */
async function columnExists(env, table, column) {
  try {
    return (await tableInfo(env, table)).has(column);
  } catch {
    return null; // null = 查不了，区别于 false = 确实没有
  }
}

/**
 * 只读地体检一次 D1，供运维端点 / 部署后验证使用。
 *
 * **不触发迁移**（不写任何东西）——主动修复使用 `ensureSchema(env, { force: true })`。
 *
 * @param {{DB?: SchemaReader|null}|null|undefined} env
 * @param {{counts?: boolean}} [options] counts=false 时跳过行数统计（大表更快）
 * @returns {Promise<SchemaStatus>}
 */
export async function schemaStatus(env, options = {}) {
  const withCounts = options.counts !== false;

  if (!isD1Enabled(env)) {
    return {
      enabled: false,
      healthy: false,
      reason: 'D1 未绑定（env.DB 不存在）——数据层会整体回落 KV',
    };
  }

  /** @type {BoundSchemaStatus} */
  const result = {
    enabled: true,
    healthy: false,
    applied: [],
    missing: [],
    tables: {},
    columns: {},
    objects: {},
    constraints: {},
    counts: null,
    error: null,
  };

  // 1) 已应用的迁移版本
  try {
    /** @type {SchemaRows<AppliedMigration>} */
    const res = await env.DB.prepare(
      `SELECT version, applied_at FROM ${META_TABLE} ORDER BY version`
    ).all();
    result.applied = requireRows(res, META_TABLE).map((r) => ({
      version: String(r.version),
      applied_at: r.applied_at ?? null,
    }));
  } catch (error) {
    // meta 表不存在 = 还没跑过迁移，不是错误
    const message = error?.message || String(error);
    if (!/no such table/i.test(message)) {
      result.error = `无法读取 schema_migrations: ${message}`;
    }
  }

  const appliedSet = new Set(result.applied.map((a) => a.version));
  result.missing = MIGRATIONS.filter((m) => !appliedSet.has(m.id)).map((m) => m.id);

  // 2) 表是否存在（存在则记 true，不存在记 false）
  for (const table of TABLES) {
    try {
      const rows = await env.DB.prepare(`SELECT 1 FROM ${table} LIMIT 1`).all();
      requireRows(rows, table);
      result.tables[table] = true;
    } catch (error) {
      result.tables[table] = false;
    }
  }

  // 3) 关键列
  for (const { table, column } of REQUIRED_COLUMNS) {
    result.columns[`${table}.${column}`] = await columnExists(env, table, column);
  }

  // 4) 收件表、列、约束、索引与撤销链接的触发器。
  try {
    const collection = await inspectCollect(env);
    Object.assign(result.columns, collection.columns);
    result.objects = collection.objects;
    result.constraints = collection.constraints;
  } catch (error) {
    result.error ||= `无法读取收件结构: ${error?.message || String(error)}`;
  }
  try {
    Object.assign(result.objects, await inspectShowSource(env));
  } catch (error) {
    result.error ||= `无法读取影像展来源结构: ${error?.message || String(error)}`;
  }

  // The old Airdrop migration markers alone cannot confirm all columns.
  for (const repair of AIRDROP_COLUMN_REPAIRS) {
    try {
      const shape = await inspectAirdropColumns(env, repair);
      Object.assign(result.columns, shape.columns);
      Object.assign(result.constraints, shape.constraints);
    } catch (error) {
      const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
      result.error ||= `无法读取隔空投送结构: ${message}`;
    }
  }

  // 5) 行数（可选）
  if (withCounts) {
    result.counts = {};
    for (const table of TABLES) {
      if (!result.tables[table]) {
        result.counts[table] = null;
        continue;
      }
      try {
        /** @type {SchemaRows<{n: number}>} */
        const res = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).all();
        result.counts[table] = res?.results?.[0]?.n ?? null;
      } catch (error) {
        result.counts[table] = null;
      }
    }
  }

  const allTablesExist = TABLES.every((t) => result.tables[t]);
  const shapeOk = [result.columns, result.objects, result.constraints]
    .every(fields => Object.values(fields).every(value => value === true));

  result.healthy = !result.error && result.missing.length === 0 && allTablesExist && shapeOk;
  const cached = schemaCache.get(env.DB);
  if (!result.healthy && cached) {
    cached.ready = false;
    cached.authReady = false;
    cached.authEpoch++;
  }

  return result;
}

/**
 * 仅供测试 / 手动运维：重置 module-level 缓存，强制下次重新检查。
 * 正常运行时不需要调用。
 */
export function resetSchemaCache() {
  schemaCache = new WeakMap();
}
