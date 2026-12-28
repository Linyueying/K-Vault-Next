// @ts-check
/**
 * 运行时配置存储 —— 通用分组版
 *
 * Cloudflare Pages 的环境变量只能在 Dashboard 修改、且改完必须重新部署。
 * 为了让后台（admin.html）能直接调节这类高频开关，这里提供一层
 * 「KV 优先、环境变量兜底」的配置读取：
 *
 *   1. KV 中保存了该分组配置  → 以 KV 为准（后台保存即时生效，无需重新部署）
 *   2. KV 中没有（从未在后台保存过）→ 回退到环境变量（保持既有部署行为不变）
 *
 * 存储形态：每个分组一个 KV key（`config:<group>`）存一份 JSON，整组读写，
 * 避免多 key 分散导致部分字段写入失败时出现「半新半旧」的配置。
 *
 * 已接入分组（新增分组只需在 GROUPS 里加一条 { key, fromEnv, normalize }）：
 *   - guest    访客上传开关 / 单文件大小 / 每日上限
 *   - cors     API CORS 允许的来源白名单
 *   - hotlink  公开文件和缩略图的 Referer 防盗链
 *   - upload   分片上传暂存后端（auto / r2 / kv）
 *   - download Telegram 分片实时下载实验入口（仅后台显式开启，默认关闭）
 *   - storage  存储回滚模式（是否继续把文件元数据写进 KV）
 *   - branding 站点品牌（网站显示名 siteName / 浏览器标题 siteTitle）
 *   - airdrop  / webdav / mcp / thumb  各自的主题配置
 *
 * ============================================================================
 * storage 组：为什么它是一个「回滚模式」而不是「迁移开关」
 * ============================================================================
 *
 * D1 已经接管全部读侧（getRecordWithKey / 短链解析 / 统计 / 令牌 / Paste
 * / 审计），KV 上的文件元数据写入退化为**纯冗余的双写**。理论上可以直接删掉，
 * 但那样做是不可逆的代码改动 —— 一旦线上 D1 出问题，没有退路。
 *
 * storage 组把这件事变成**运行时可切换**的：
 *
 *   writeKvLegacy = true （默认）→ 维持双写，行为与迁移前逐字节一致
 *   writeKvLegacy = false        → 跳过 KV 元数据写入，D1 成为唯一数据源
 *
 * 默认必须是 true：这样合入本改动**不会改变任何现网行为**，停写是运维
 * 在后台主动做出的、可随时撤销的决定。任何时候把开关拨回 true，KV 立刻
 * 重新开始接收写入（无需重新部署，也不用回滚代码）。
 *
 * 注意这里**只管文件元数据记录**（`img_url.put(kvKey, '', {metadata})`
 * 这一类）。登录态 session、限流计数、分片上传暂存、幂等重放缓存这些
 * KV 键各有独立语义，不随本开关启停 —— 详见 utils/file-record.js 的
 * shouldWriteKvLegacy()。
 */

import { MAX_HOTLINK_ORIGINS, normalizeHotlinkOrigin } from './hotlink.js';

/** 访客上传配置在 KV 中的 key（保持旧导出名兼容） */
export const GUEST_CONFIG_KEY = 'config:guest';

/** 存储策略配置在 KV 中的 key */
export const STORAGE_CONFIG_KEY = 'config:storage';

/** 站点品牌配置在 KV 中的 key（网站名 / 网站标题） */
export const BRANDING_CONFIG_KEY = 'config:branding';

/** 隔空投送配置在 KV 中的 key */
export const AIRDROP_CONFIG_KEY = 'config:airdrop';

/**
 * WebDAV **服务端**配置在 KV 中的 key。
 *
 * ⚠️ 与 utils/webdav.js 的 **客户端** 配置（WEBDAV_BASE_URL / WEBDAV_USERNAME
 * / WEBDAV_PASSWORD / WEBDAV_BEARER_TOKEN / WEBDAV_ROOT_PATH）**完全无关**：
 *
 *   · 客户端配置 —— 本项目把文件「上传到别人的 WebDAV」时用
 *   · 服务端配置（本组）—— 让别人把「本项目当 WebDAV 网盘挂载」时用
 *
 * 两者名字相近但正交，故环境变量一律加 `WEBDAV_SERVER_` 前缀以避免误配。
 */
export const WEBDAV_CONFIG_KEY = 'config:webdav';

/**
 * MCP 端点配置。
 *
 * 存的是「开关 + 工具级禁用清单」：`{ enabled, disabledTools }`。
 * 之所以存**禁用**清单而不是「启用」清单：
 *   将来 tools.js 新增工具时，存量部署的配置里没有这个新工具的名字。
 *   若存启用清单，新工具会因为「不在白名单里」而被**静默禁用** ——
 *   管理员升级后会发现「新功能怎么用不了」。
 *   存禁用清单则相反：新工具默认可用，语义与「默认开启、按需关停」
 *   的直觉一致，也不会让升级变成一次语义回归。
 */
export const MCP_CONFIG_KEY = 'config:mcp';

/**
 * 图片缩略图配置。
 *
 * 存 `{ enabled, maxEdge, quality, backend }`。缩略图是**纯增强**能力：
 * 生成或读取失败一律回退原图，不产生任何功能性依赖，因此默认开启。
 * 附属对象的键名约定见 utils/thumb-store.js。
 */
export const THUMB_CONFIG_KEY = 'config:thumb';

/**
 * Show 公开影像展配置。
 *
 * 存 `{ enabled, style, title, eyebrow, intro, pageSize, showShareButton,
 * showTagFilter, showCaptions, allowDownload }`。
 */
export const SHOW_CONFIG_KEY = 'config:show';

export const SHOW_STYLES = ['journal', 'gallery', 'filmstrip'];
export const DEFAULT_SHOW_ENABLED = true;
export const DEFAULT_SHOW_STYLE = 'journal';
export const DEFAULT_SHOW_TITLE = 'Show';
export const DEFAULT_SHOW_EYEBROW = '影像手记';
export const DEFAULT_SHOW_INTRO = '用照片和视频记录值得分享的片刻。';
export const DEFAULT_SHOW_PAGE_SIZE = 12;
export const MIN_SHOW_PAGE_SIZE = 6;
export const MAX_SHOW_PAGE_SIZE = 36;
export const DEFAULT_SHOW_SHARE_BUTTON = true;
export const DEFAULT_SHOW_TAG_FILTER = true;
export const DEFAULT_SHOW_CAPTIONS = true;
export const DEFAULT_SHOW_ALLOW_DOWNLOAD = false;

/**
 * 登录态保持时间配置。
 *
 * 存 `{ rememberHours }`：登录页勾选「保持登录状态」时的会话有效期（小时）。
 * 默认 24 小时（1 天），支持环境变量 SESSION_TTL_HOURS 基线与后台在线调整。
 */
export const SESSION_CONFIG_KEY = 'config:session';
export const DEFAULT_SESSION_REMEMBER_HOURS = 24;
export const MIN_SESSION_REMEMBER_HOURS = 1;
export const MAX_SESSION_REMEMBER_HOURS = 8760;

/**
 * 所有配置组的名字，供后台设置接口遍历。
 *
 * 注意这里**没有 perf 组**：下载链路的四项加速（Telegram 路径缓存、
 * 记录定位缓存、公开文件字节缓存、上传后预热）全部是无条件启用的常量，
 * 既不进 KV、也不进环境变量，见 utils/byte-cache.js 与 utils/record-cache.js。
 *
 * 为什么连逃生舱都不留：这四项的共同特征是「关掉只会变慢，不会更正确」，
 * 而它们又恰好是每个下载请求都要走的一跳 —— 一旦做成可配置，就得在热路径上
 * 多读一次配置、多一层判定，还要为「配置读失败该降级成什么」写一堆兜底。
 * 用固定值时这些都是纯粹的延迟与维护成本。真出问题就改常量重新部署，
 * 那是分钟级操作；而把开关留给用户，等于把「默认该不该开」这个决策
 * 推给了绝大多数并不想配置它的人。
 */
export const CONFIG_GROUPS = ['guest', 'cors', 'hotlink', 'upload', 'download', 'storage', 'branding', 'airdrop', 'webdav', 'mcp', 'thumb', 'show', 'office', 'session'];

const DEFAULT_GUEST_MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const DEFAULT_GUEST_DAILY_LIMIT = 10;

// ── 隔空投送默认值 ──────────────────────────────────────────
// 单文件上限对齐直传上限（100MB）：Cloudflare Pages Functions 的请求体就
// 是这么大，设再高也不会被接受，反而会在前端给出误导性的承诺。
export const DEFAULT_AIRDROP_MAX_FILE_SIZE = 100 * 1024 * 1024;
export const DEFAULT_AIRDROP_DAILY_LIMIT = 50;
// 房间存活 5 分钟，从建房间那一刻起算（expires_at = created_at + 5min）。
// 这是一条硬上限：投送是"两个人同时在线、面对面几秒钟就完成"的操作，
// 5 分钟足够走完全流程（等配对 → 选文件 → 传输），超时说明对方已经走了。
// 定得比 30 分钟短，是为了让"挂着不动"的房间尽快失效 —— 房间过期后
// 两端都会停止轮询，不再产生 D1 读，这对免费额度是实打实的保护。
// 仍可用 AIRDROP_TTL_MINUTES 覆盖，或后台在线调整。
export const DEFAULT_AIRDROP_TTL_MINUTES = 5;
// 访客作为**接收端**默认放行，与 guestAllowed（访客发起，默认关闭）方向相反。
// 理由：接收端本来就是"拿走文件"的一方，授权用户开好房间、把码给对方，
// 对方能不能收就是这次投递的全部意义；而接收不消耗中转节点的"发起"额度，
// 也不扩大攻击面（下载由 192bit 的 receiver_token 鉴权，码只负责找到房间）。
export const DEFAULT_AIRDROP_GUEST_RECEIVE_ALLOWED = true;
// 使用记录（airdrop_stats）保留条数上限：超过就自动删除最旧的。
// airdrop_sessions 会在 TTL 后被 clean 掉，但 airdrop_stats 是**持久历史**，
// 不清理会无限增长、持续占用 D1 免费额度（行数 + 索引体积）。
// 这一条是"自动清除"的阈值，后台可在线调整；设成 0 表示不自动清理。
export const DEFAULT_AIRDROP_STATS_RETENTION = 500;
// 保留条数的上限：再大就没有"自动清理"的意义了，也防止误填一个天文数字。
export const MAX_AIRDROP_STATS_RETENTION = 100000;

// ── WebDAV 服务端默认值 ──────────────────────────────────────
// 默认**关闭**：对外暴露一个可写入的网盘挂载点，默认必须收窄开放面，
// 由管理员在后台显式开启（与 guest.enabled / airdrop.guestAllowed 同源）。
export const DEFAULT_WEBDAV_ENABLED = false;
// 默认后端 = telegram：它是本项目中唯一「无需额外凭据即可写入、且下载走
// /file/ 代理」的后端，作为零配置默认最稳。管理员可在后台切换。
export const DEFAULT_WEBDAV_BACKEND = 'telegram';
// 只读默认关闭：完整读写才有"当网盘挂载"的意义，由管理员按需收紧。
export const DEFAULT_WEBDAV_READONLY = false;
/** WebDAV 服务端允许的存储后端（与 storageOptions 保持一致）。 */
export const WEBDAV_BACKENDS = ['telegram', 'r2', 's3', 'discord', 'huggingface', 'github'];

// ── MCP 端点默认值 ──────────────────────────────────────────
// 默认**关闭**：MCP 会把站点的上传 / 读取 / 删除能力以标准协议暴露给
// 任意 Agent，默认必须收窄开放面，由管理员在后台显式开启
// （与 guest.enabled / DEFAULT_WEBDAV_ENABLED 同源）。
export const DEFAULT_MCP_ENABLED = false;

// ── 图片缩略图默认值 ────────────────────────────────────────
// 默认**开启**，与 guest.enabled / webdav.enabled / mcp.enabled 的「默认关闭」
// 刻意相反：那三者新增的是**网络面**（须 fail-closed），而缩略图只是同一份
// 内容的小尺寸替代，既不扩大暴露面，失败也只是回退原图。
export const DEFAULT_THUMB_ENABLED = true;
// 缩略图最长边（像素）。400 对列表卡片足够，成品通常 < 40KB。
export const DEFAULT_THUMB_MAX_EDGE = 400;
// webp 质量。0.72 是「肉眼无损、体积合适」的经验拐点。
export const DEFAULT_THUMB_QUALITY = 0.72;
// 默认后端 **kv**：KV 是唯一「所有部署必然绑定」的存储（img_url 必需），
// 所以默认值永远可用，用户不必先配别的东西才能用上缩略图。
// 想省 KV 写额度的部署可显式切到 d1 / r2（后台可改，即时生效）。
export const DEFAULT_THUMB_BACKEND = 'kv';

/**
 * 缩略图允许的后端取值 —— 三者平级，由用户显式指定，**不做自动降级**。
 *
 *   kv   默认；所有部署都有，但 KV 写额度最紧（免费 1k 写/天）
 *   d1   写额度大 100 倍（免费 100k 行/天），代价是读走单 primary、延迟高于边缘
 *   r2   对象存储，读在边缘、写额度最大，适合图片量大的部署
 *
 * 未绑定的后端一律不可选 —— 后台按实际可用性渲染下拉项（见 settings.js
 * 下发的 `thumb.available`）。
 */
/** @typedef {'kv' | 'd1' | 'r2'} ThumbBackend */
/** @type {readonly ThumbBackend[]} */
export const THUMB_BACKENDS = ['kv', 'd1', 'r2'];

/**
 * MCP 工具白名单 —— 这里**必须**与 functions/mcp/tools.js 的
 * TOOL_DEFINITIONS 保持同源。
 *
 * 为什么不从 tools.js import：
 *   本文件是「配置层」，被 /api/manage/**、中间件等大量路径引用；
 *   tools.js 会连带拉起 handlers.js → api/v1/** 的整条路由依赖链。
 *   为了一个常量把整条链拖进配置层不划算，因此这里只保留**名字**，
 *   并在 scripts/check_functions.py 与 test-mcp.mjs 里断言两边一致
 *   ——名字对不上会立刻测挂，而不是等到线上「关了没生效」。
 */
export const MCP_TOOL_IDS = [
  'kvault_capabilities',
  'kvault_token_info',
  'kvault_upload_file',
  'kvault_import_url',
  'kvault_list_files',
  'kvault_get_file_info',
  'kvault_get_file',
  'kvault_manage_share',
  'kvault_delete_file',
  'kvault_create_paste',
  'kvault_list_pastes'
];

/**
 * 进程内短 TTL 缓存。
 *
 * ============================================================================
 * 为什么是 30 秒（而不是更长或更短）
 * ============================================================================
 *
 * 这些配置在每个 API 请求 / 每次上传时都会被读一次，若每次都回源 KV
 * 会带来读放大。但**缓存只在同 isolate 内连续请求时才有用**：
 * 请求间隔 ≥ TTL 的话，每次请求进来缓存都已过期，等于没有缓存。
 *
 * 实测口径（scripts/bench-p6-config.mjs）：
 *   · 访客上传间隔约 30s → 5s 与 30s **回源次数相同**，这个场景不省
 *   · CORS 预检间隔约 2s → 5s 合并 2.5x 请求，30s 合并 15x
 *
 * 也就是说收益只出现在秒级间隔的高频路径上。而代价是**跨 isolate 的
 * 配置生效延迟**：后台改完开关，最坏 30 秒后其他 isolate 才看到。
 *
 * 之所以敢拉长，是因为 `saveRuntimeConfig` / `resetRuntimeConfig`
 * **主动删缓存**，所以「后台改完即时生效」在同 isolate 内始终成立；
 * 跨 isolate 的那点延迟用户感知不到（改配置本就是低频人工操作）。
 *
 * 如果将来发现某个配置组的变更必须全局即时生效，正确做法是给那一组
 * 单独设 TTL，而不是把全局 TTL 调回 5s —— 那会让高频路径重新读放大。
 */
const CACHE_TTL_MS = 30000;
const configCache = new Map(); // group -> { ts, value, source }

/**
 * ============================================================================
 * 「分组配置镜像」缓存 —— 让写入侧零 KV 读就能判断回滚模式
 * ============================================================================
 *
 * 为什么需要它：
 *
 * 回滚模式的判定点在**写路径**（每个上传请求都要问一次「要不要写 KV」）。
 * 而写路径本身就是一个 KV 写额度稀缺的地方 —— 如果为了判断「能不能写 KV」
 * 先多做一次 KV 读，那就是用读额度换写额度，账面上并不划算。
 *
 * 解决办法：`getRuntimeConfig(env,'storage')` 既然已经把整组配置读回来了，
 * 就**顺手把结果挂在这个索引键上**。之后任何拿得到 env 的代码，只要索引键的
 * 值里带 `writeKvLegacy`，就可以直接读它、跳过 KV 往返（命中率 100%，
 * 因为热路径上 storage 组配置总是先被 settings 页或前一个请求填过）。
 *
 * 这里存的是**群组配置的镜像**（`{...value}`），而不是群组名的一对一映射 ——
 * 目的是让判定函数在镜像未命中时能安全地退回 `getRuntimeConfig` 回源，
 * 而不用猜组名。
 *
 * 索引键的**值**不参与业务语义（KV 里真实存的一直是 img_url 上的
 * `config:storage`），它只是同一份数据在本进程内的另一份引用。
 * 因此镜像丢失没有任何正确性影响，只是多一次回源。
 */
const GROUP_INDEX_KEY = 'config:__index__';

/** @typedef {{ _map?: WeakMap<object, string>, _seq?: number }} BindingIdentityCache */

/**
 * 取某个 KV 绑定对象的稳定身份。
 *
 * 为什么镜像必须按绑定区分：
 *
 * `configCache` 是**模块级单例**，同一进程里所有 env 共用。生产环境下
 * 一个 isolate 只服务一个部署，env 恒定，看不出问题；但测试里每个用例
 * 会 new 一个 KV 替身，此时"A 用例缓存的 storage 配置"会被"B 用例"读到，
 * 表现为「B 明明没关开关，却被判定成已关闭」—— 这类串味测试最难排查。
 *
 * 更值得警惕的是**跨绑定复用**这个可能性本身：只要存在两个不同的
 * KV 绑定（多环境、多租户、或将来引入第二份 KV），共用缓存就会让
 * 「A 的配置」泄漏成「B 的配置」。写路径的开关判定一旦泄漏，后果是
 * 该写的不写（或不该写的写），属于静默错配。
 *
 * 因此这里用绑定对象身份做缓存分区，而不是假设"进程内只有一个部署"。
 * @param {{ img_url?: object }} [env]
 */
function bindingId(env) {
  const kv = env?.img_url;
  if (!kv) return 'none';
  // 注意：WeakMap 没有 size 属性（`map.size` 是 undefined，
  // `undefined + 1` 会得到 NaN），因此必须自己维护单调计数器 ——
  // 否则所有绑定都会被命名成同一个 "kv:NaN"，分区形同虚设。
  const map = (/** @type {typeof bindingId & BindingIdentityCache} */ (bindingId))._map || ((/** @type {typeof bindingId & BindingIdentityCache} */ (bindingId))._map = new WeakMap());
  if (!map.has(kv)) {
    const n = ((/** @type {typeof bindingId & BindingIdentityCache} */ (bindingId))._seq || 0) + 1;
    (/** @type {typeof bindingId & BindingIdentityCache} */ (bindingId))._seq = n;
    map.set(kv, `kv:${n}`);
  }
  return map.get(kv);
}

/** 把某一组配置镜像到索引键上，供零 KV 读判定使用 */
function mirrorGroupConfig(group, value, source, env) {
  const id = bindingId(env);
  const key = `${GROUP_INDEX_KEY}@${id}`;
  configCache.set(key, {
    ts: Date.now(),
    value: { [group]: { ...value, source } },
    source
  });
}

/** 读取已镜像的某组配置（未命中/过期返回 null） */
function readMirroredGroupConfig(group, env) {
  const key = `${GROUP_INDEX_KEY}@${bindingId(env)}`;
  const entry = configCache.get(key);
  if (!entry || Date.now() - entry.ts >= CACHE_TTL_MS) return null;
  const mirrored = entry.value?.[group];
  return mirrored && typeof mirrored === 'object' ? mirrored : null;
}

/** 清掉某 KD 绑定下所有分组镜像 */
function clearMirrorsFor(env) {
  const suffix = `@${bindingId(env)}`;
  for (const key of [...configCache.keys()]) {
    if (key.startsWith(GROUP_INDEX_KEY) && key.endsWith(suffix)) configCache.delete(key);
  }
}

function toPositiveInt(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 解析非负整数。与 toPositiveInt 的唯一区别：**接受 0**。
 * 用于"保留条数"这类 0 有明确语义（=不自动清理）的字段。
 */
function toNonNegativeInt(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 解析逗号分隔的来源白名单（CORS） */
export function parseOriginsFromString(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * These are config groups, not provider IDs or upload task states. A legacy
 * metadata-write switch cannot select a storage adapter.
 * @typedef {{chunkBackend: 'kv'|'r2'|'auto'}} UploadConfig
 * @typedef {{telegramLiveEnabled: boolean}} DownloadConfig
 * @typedef {{writeKvLegacy: boolean}} StorageConfig
 * @typedef {{upload: UploadConfig, download: DownloadConfig, storage: StorageConfig}} TransferConfigs
 * @typedef {{CHUNK_BACKEND?: unknown, KV_LEGACY_WRITE?: unknown, img_url?: {get?: (key: string, options: {type: 'json'}) => Promise<unknown>}}} ConfigReadEnv
 */
/**
 * @template {object} T
 * @typedef {{key: string, cache?: boolean, fromEnv: (env: ConfigReadEnv) => T,
 *   normalize: (raw: Partial<Record<keyof T, unknown>>, base: T) => T}} TransferConfigGroup
 */

/**
 * 分片暂存后端归一化：非 r2/kv 一律回落 auto（有 R2 就用 R2）。
 * @param {unknown} raw
 * @returns {UploadConfig['chunkBackend']}
 */
function normalizeChunkBackend(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return mode === 'kv' || mode === 'r2' ? mode : 'auto';
}

/** 各字段的环境变量兜底名 */
const GUEST_ENV_MAP = {
  enabled: 'GUEST_UPLOAD',
  maxFileSize: 'GUEST_MAX_FILE_SIZE',
  dailyLimit: 'GUEST_DAILY_LIMIT'
};

/**
 * 布尔值宽松解析。
 *
 * 环境变量只有字符串，KV 里却可能是真布尔。历史上 guest.enabled 用的是
 * `String(v) === 'true'`（即只认字面量 'true'），这里保持同样的严格度：
 * 不把 '1' / 'yes' 当 true，避免出现「写了 1 以为开了其实没开」。
 * @param {unknown} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return fallback;
}

const GROUPS = {
  guest: {
    key: GUEST_CONFIG_KEY,
    fromEnv: (env) => ({
      enabled: String(env?.[GUEST_ENV_MAP.enabled] || '') === 'true',
      maxFileSize: toPositiveInt(env?.[GUEST_ENV_MAP.maxFileSize], DEFAULT_GUEST_MAX_FILE_SIZE),
      dailyLimit: toPositiveInt(env?.[GUEST_ENV_MAP.dailyLimit], DEFAULT_GUEST_DAILY_LIMIT)
    }),
    normalize: (raw, base) => normalizeGuestConfig(raw, base)
  },
  cors: {
    key: 'config:cors',
    fromEnv: (env) => ({ origins: parseOriginsFromString(env?.API_CORS_ORIGINS) }),
    normalize: (raw, base) => ({
      origins: Array.isArray(raw?.origins)
        ? raw.origins.map((item) => String(item).trim()).filter(Boolean)
        : (base?.origins ?? [])
    })
  },
  hotlink: {
    key: 'config:hotlink',
    fromEnv: () => ({ enabled: false, allowedOrigins: [] }),
    normalize: (raw, base) => ({
      enabled: toBool(raw?.enabled, base.enabled),
      allowedOrigins: Array.isArray(raw?.allowedOrigins)
        ? [...new Set(raw.allowedOrigins.slice(0, MAX_HOTLINK_ORIGINS).map(normalizeHotlinkOrigin).filter(Boolean))]
        : base.allowedOrigins
    })
  },
  upload: /** @satisfies {TransferConfigGroup<UploadConfig>} */ ({
    key: 'config:upload',
    fromEnv: (env) => ({ chunkBackend: normalizeChunkBackend(env?.CHUNK_BACKEND) }),
    normalize: (raw, base) => ({
      chunkBackend: normalizeChunkBackend(raw?.chunkBackend ?? base?.chunkBackend)
    })
  }),
  download: /** @satisfies {TransferConfigGroup<DownloadConfig>} */ ({
    key: 'config:download',
    // 仅在决定是否提供/启动新实验任务时读取；不要用进程内旧值放行新任务。
    cache: false,
    fromEnv: () => ({ telegramLiveEnabled: false }),
    normalize: (raw) => ({ telegramLiveEnabled: raw?.telegramLiveEnabled === true })
  }),
  storage: /** @satisfies {TransferConfigGroup<StorageConfig>} */ ({
    key: STORAGE_CONFIG_KEY,
    // 环境变量基线：缺省即 true（保持双写），只有显式写 'false' 才停写。
    fromEnv: (env) => ({
      writeKvLegacy: toBool(env?.KV_LEGACY_WRITE, true)
    }),
    normalize: (raw, base) => normalizeStorageConfig(raw, base)
  }),
  branding: {
    key: BRANDING_CONFIG_KEY,
    // 环境变量基线：缺省即 K-Vault-NEXT。SITE_NAME 是站点对外显示名
    // （如原「一云」），SITE_TITLE 是浏览器标签标题。
    /** @param {BrandingBaselineEnv|null} [env] @returns {BrandingDisplayConfig} */
    fromEnv: (env) => ({
      siteName: String(env?.SITE_NAME ?? '').trim() || 'K-Vault-NEXT',
      siteTitle: String(env?.SITE_TITLE ?? '').trim() || 'K-Vault-NEXT'
    }),
    /** @param {unknown} raw @param {BrandingDisplayConfig|null} [base] @returns {BrandingDisplayConfig} */
    normalize: (raw, base) => normalizeBrandingConfig(raw, base)
  },
  airdrop: {
    key: AIRDROP_CONFIG_KEY,
    // 环境变量基线。enabled 与 guestAllowed 都按「显式写 false 才关」处理：
    // 缺省开启，因为这是部署方主动在后台关的东西，不该因为没配变量就不可用。
    fromEnv: (env) => ({
      enabled: String(env?.AIRDROP_ENABLED ?? 'true') !== 'false',
      // 访客默认不可用：隔空投送是匿名传输，默认的开放面必须收窄，
      // 由管理员在后台显式放开（与 guest.enabled 默认关闭同源）。
      guestAllowed: String(env?.AIRDROP_GUEST_ALLOWED ?? 'false') === 'true',
      // 访客作为接收端：默认**开启**（与上一条方向相反，勿写反）。
      // 用显式 'false' 才关，缺省即 true。
      guestReceiveAllowed: toBool(env?.AIRDROP_GUEST_RECEIVE_ALLOWED, DEFAULT_AIRDROP_GUEST_RECEIVE_ALLOWED),
      maxFileSize: toPositiveInt(env?.AIRDROP_MAX_FILE_SIZE, DEFAULT_AIRDROP_MAX_FILE_SIZE),
      dailyLimit: toPositiveInt(env?.AIRDROP_DAILY_LIMIT, DEFAULT_AIRDROP_DAILY_LIMIT),
      ttlMinutes: toPositiveInt(env?.AIRDROP_TTL_MINUTES, DEFAULT_AIRDROP_TTL_MINUTES),
      // 允许显式设为 0（=不自动清理），所以这里不能用 toPositiveInt（它会把 0 当无效值）
      statsRetention: toNonNegativeInt(env?.AIRDROP_STATS_RETENTION, DEFAULT_AIRDROP_STATS_RETENTION)
    }),
    normalize: (raw, base) => normalizeAirdropConfig(raw, base)
  },
  webdav: {
    key: WEBDAV_CONFIG_KEY,
    // 环境变量基线。enabled 缺省 false（显式 'true' 才开），与 guest 组同源。
    fromEnv: (env) => ({
      enabled: String(env?.WEBDAV_SERVER_ENABLED ?? 'false') === 'true',
      username: String(env?.WEBDAV_SERVER_USERNAME ?? '').trim(),
      password: String(env?.WEBDAV_SERVER_PASSWORD ?? ''),
      readOnly: toBool(env?.WEBDAV_SERVER_READONLY, DEFAULT_WEBDAV_READONLY),
      backend: normalizeWebdavBackend(env?.WEBDAV_SERVER_BACKEND)
    }),
    normalize: (raw, base) => normalizeWebdavServerConfig(raw, base)
  },
  mcp: {
    key: MCP_CONFIG_KEY,
    // 环境变量基线。enabled 缺省 false（显式 'true' 才开），与 guest / webdav 同源。
    // 工具级禁用清单**没有**环境变量形态：它天然是"多值集合"，用逗号分隔的
    // 字符串表达既难读又难校验，索性只允许在后台维护，环境变量只管总开关。
    fromEnv: (env) => ({
      enabled: String(env?.MCP_ENABLED ?? 'false') === 'true',
      disabledTools: []
    }),
    normalize: (raw, base) => normalizeMcpConfig(raw, base)
  },
  thumb: {
    key: THUMB_CONFIG_KEY,
    // 环境变量基线。enabled 缺省 true（显式写 'false' 才关），与 airdrop
    // 组的「缺省开启」同源；理由见 DEFAULT_THUMB_ENABLED 上方注释。
    /** @param {ThumbBaselineEnv|null} [env] @returns {ThumbConfig} */
    fromEnv: (env) => ({
      enabled: toBool(env?.THUMB_ENABLED, DEFAULT_THUMB_ENABLED),
      maxEdge: normalizeThumbMaxEdge(env?.THUMB_MAX_EDGE, DEFAULT_THUMB_MAX_EDGE),
      quality: normalizeThumbQuality(env?.THUMB_QUALITY, DEFAULT_THUMB_QUALITY),
      backend: normalizeThumbBackend(env?.THUMB_BACKEND)
    }),
    /** @param {unknown} raw @param {ThumbConfig} [base] @returns {ThumbConfig} */
    normalize: (raw, base) => normalizeThumbConfig(raw, base)
  },
  office: {
    key: 'config:office',
    fromEnv: () => ({ enabled: false }),
    normalize: (raw) => ({ enabled: raw?.enabled === true })
  },
  show: {
    key: SHOW_CONFIG_KEY,
    fromEnv: (env) => ({
      enabled: toBool(env?.SHOW_ENABLED, DEFAULT_SHOW_ENABLED),
      style: normalizeShowStyle(env?.SHOW_STYLE, DEFAULT_SHOW_STYLE),
      title: cleanShowText(env?.SHOW_TITLE, 40, DEFAULT_SHOW_TITLE),
      eyebrow: cleanShowText(env?.SHOW_EYEBROW, 40, DEFAULT_SHOW_EYEBROW),
      intro: cleanShowText(env?.SHOW_INTRO, 160, DEFAULT_SHOW_INTRO),
      pageSize: normalizeShowPageSize(env?.SHOW_PAGE_SIZE, DEFAULT_SHOW_PAGE_SIZE),
      showShareButton: toBool(env?.SHOW_SHARE_BUTTON, DEFAULT_SHOW_SHARE_BUTTON),
      showTagFilter: toBool(env?.SHOW_TAG_FILTER, DEFAULT_SHOW_TAG_FILTER),
      showCaptions: toBool(env?.SHOW_CAPTIONS, DEFAULT_SHOW_CAPTIONS),
      allowDownload: toBool(env?.SHOW_ALLOW_DOWNLOAD, DEFAULT_SHOW_ALLOW_DOWNLOAD)
    }),
    normalize: (raw, base) => normalizeShowConfig(raw, base)
  },
  session: {
    key: SESSION_CONFIG_KEY,
    fromEnv: (env) => ({
      rememberHours: normalizeSessionRememberHours(env?.SESSION_TTL_HOURS, DEFAULT_SESSION_REMEMBER_HOURS)
    }),
    normalize: (raw, base) => normalizeSessionConfig(raw, base)
  }
};

export function normalizeSessionRememberHours(val, fallback = DEFAULT_SESSION_REMEMBER_HOURS) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_SESSION_REMEMBER_HOURS, Math.max(MIN_SESSION_REMEMBER_HOURS, n));
}

export function normalizeSessionConfig(raw, fallback) {
  const base = fallback || { rememberHours: DEFAULT_SESSION_REMEMBER_HOURS };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    rememberHours: normalizeSessionRememberHours(raw.rememberHours, base.rememberHours)
  };
}

export function readSessionConfigFromEnv(env) {
  return GROUPS.session.fromEnv(env);
}

export async function getSessionConfig(env) {
  return getRuntimeConfig(env, 'session');
}

/**
 * @template T
 * @param {unknown} val
 * @param {number} maxLen
 * @param {T} fallback
 * @returns {string|T}
 */
function cleanShowText(val, maxLen, fallback) {
  const s = typeof val === 'string' ? val.trim() : '';
  return s ? s.slice(0, maxLen) : fallback;
}

/** @param {unknown} val */
export function normalizeShowStyle(val, fallback = DEFAULT_SHOW_STYLE) {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return SHOW_STYLES.includes(s) ? s : fallback;
}

export function normalizeShowPageSize(val, fallback = DEFAULT_SHOW_PAGE_SIZE) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded < MIN_SHOW_PAGE_SIZE || rounded > MAX_SHOW_PAGE_SIZE) return fallback;
  return rounded;
}

export function normalizeShowConfig(raw, fallback) {
  const base = fallback || {
    enabled: DEFAULT_SHOW_ENABLED,
    style: DEFAULT_SHOW_STYLE,
    title: DEFAULT_SHOW_TITLE,
    eyebrow: DEFAULT_SHOW_EYEBROW,
    intro: DEFAULT_SHOW_INTRO,
    pageSize: DEFAULT_SHOW_PAGE_SIZE,
    showShareButton: DEFAULT_SHOW_SHARE_BUTTON,
    showTagFilter: DEFAULT_SHOW_TAG_FILTER,
    showCaptions: DEFAULT_SHOW_CAPTIONS,
    allowDownload: DEFAULT_SHOW_ALLOW_DOWNLOAD
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: toBool(raw.enabled, base.enabled),
    style: normalizeShowStyle(raw.style, base.style),
    title: cleanShowText(raw.title, 40, base.title),
    eyebrow: cleanShowText(raw.eyebrow, 40, base.eyebrow),
    intro: cleanShowText(raw.intro, 160, base.intro),
    pageSize: normalizeShowPageSize(raw.pageSize, base.pageSize),
    showShareButton: toBool(raw.showShareButton, base.showShareButton),
    showTagFilter: toBool(raw.showTagFilter, base.showTagFilter),
    showCaptions: toBool(raw.showCaptions, base.showCaptions),
    allowDownload: toBool(raw.allowDownload, base.allowDownload)
  };
}

export function readShowConfigFromEnv(env) {
  return GROUPS.show.fromEnv(env);
}

/** 归一化一份访客配置，保证字段类型与取值范围可控 */
export function normalizeGuestConfig(raw, fallback) {
  const base = fallback || {
    enabled: false,
    maxFileSize: DEFAULT_GUEST_MAX_FILE_SIZE,
    dailyLimit: DEFAULT_GUEST_DAILY_LIMIT
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    maxFileSize: toPositiveInt(raw.maxFileSize, base.maxFileSize),
    dailyLimit: toPositiveInt(raw.dailyLimit, base.dailyLimit)
  };
}

/** 从环境变量读取访客配置（部署期设定的基线） */
export function readGuestConfigFromEnv(env) {
  return GROUPS.guest.fromEnv(env);
}

/**
 * 归一化存储策略。
 *
 * `writeKvLegacy` 未传入时**保持 base 原值**（与 updateFileMetadataFields
 * 的「只改显式传入的字段」同源），这样后台只提交 `{storage:{writeKvLegacy}}`
 * 一个字段时不会顺手把未来新增的字段抹掉。
 * @param {{writeKvLegacy?: unknown}|null|undefined} raw
 * @param {StorageConfig|null} [fallback]
 * @returns {StorageConfig}
 */
export function normalizeStorageConfig(raw, fallback) {
  const base = fallback || { writeKvLegacy: true };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    writeKvLegacy: toBool(raw.writeKvLegacy, toBool(base.writeKvLegacy, true))
  };
}

/** @typedef {Readonly<{SITE_NAME?: unknown, SITE_TITLE?: unknown}>} BrandingBaselineEnv */
/** @typedef {{siteName: string, siteTitle: string}} BrandingDisplayConfig */
/** @typedef {Partial<Record<keyof BrandingDisplayConfig, unknown>>} RawBrandingConfig */

/**
 * 归一化站点品牌配置。
 *
 * 规则：
 *   · 两个字段都是**字符串**，前后空白会被 trim。
 *   · 空串 / 纯空白 / 非字符串 → 回落 base（环境变量基线，缺省 K-Vault-NEXT）。
 *     这样后台把输入框清空 = "恢复默认"，而不是写进一个空名字。
 *   · 超长会被截断到 120 字符，避免把异常长字符串塞进 KV 与页面 <title>。
 * @param {unknown} raw
 * @param {BrandingDisplayConfig|null} [fallback] 已归一化的显示基线
 * @returns {BrandingDisplayConfig}
 */
export function normalizeBrandingConfig(raw, fallback) {
  const base = fallback || { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' };
  if (!raw || typeof raw !== 'object') return { ...base };
  /** @param {unknown} v @param {unknown} d @returns {string} */
  const clean = (v, d) => {
    const s = typeof v === 'string' ? v.trim() : '';
    return s ? s.slice(0, 120) : (typeof d === 'string' && d.trim() ? d : 'K-Vault-NEXT');
  };
  return {
    siteName: clean((/** @type {RawBrandingConfig} */ (raw)).siteName, base.siteName),
    siteTitle: clean((/** @type {RawBrandingConfig} */ (raw)).siteTitle, base.siteTitle)
  };
}

/** 从环境变量读取存储策略（部署期设定的基线，缺省 true）
 * @param {ConfigReadEnv} env
 * @returns {StorageConfig}
 */
export function readStorageConfigFromEnv(env) {
  return GROUPS.storage.fromEnv(env);
}

/** 从环境变量读取站点品牌（部署期设定的基线，缺省 K-Vault-NEXT）
 * @param {BrandingBaselineEnv|null} [env]
 * @returns {BrandingDisplayConfig}
 */
export function readBrandingConfigFromEnv(env) {
  return GROUPS.branding.fromEnv(env);
}

/**
 * 归一化隔空投送配置。
 *
 * 布尔字段沿用 toBool 的严格度（只认真布尔与字面量 'true'/'false'），
 * 数值字段由 toPositiveInt 收敛到正整数，避免出现「上限设成 0 等于不限」。
 *
 * ⚠️ guestReceiveAllowed 的 fallback **必须取 base 值**（base 已由 fromEnv
 * 兜成 true）。绝不能写成 `toBool(raw.guestReceiveAllowed, false)` ——
 * 那样已存在的 config:airdrop KV 记录（其中没有这个新字段）会被静默降级为
 * false，直接复现「访客收不了文件」的原始缺陷，且方向与设计意图相反。
 */
export function normalizeAirdropConfig(raw, fallback) {
  const base = fallback || {
    enabled: true,
    guestAllowed: false,
    guestReceiveAllowed: DEFAULT_AIRDROP_GUEST_RECEIVE_ALLOWED,
    maxFileSize: DEFAULT_AIRDROP_MAX_FILE_SIZE,
    dailyLimit: DEFAULT_AIRDROP_DAILY_LIMIT,
    ttlMinutes: DEFAULT_AIRDROP_TTL_MINUTES,
    statsRetention: DEFAULT_AIRDROP_STATS_RETENTION
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: toBool(raw.enabled, base.enabled),
    guestAllowed: toBool(raw.guestAllowed, base.guestAllowed),
    // fallback 取 base（缺省 true），不是字面量 false —— 见上方说明
    guestReceiveAllowed: toBool(raw.guestReceiveAllowed, base.guestReceiveAllowed),
    maxFileSize: toPositiveInt(raw.maxFileSize, base.maxFileSize),
    dailyLimit: toPositiveInt(raw.dailyLimit, base.dailyLimit),
    ttlMinutes: toPositiveInt(raw.ttlMinutes, base.ttlMinutes),
    // 0 是合法值（=不自动清理），故用 toNonNegativeInt 而非 toPositiveInt
    statsRetention: toNonNegativeInt(raw.statsRetention, base.statsRetention)
  };
}

/** 从环境变量读取隔空投送配置（部署期设定的基线） */
export function readAirdropConfigFromEnv(env) {
  return GROUPS.airdrop.fromEnv(env);
}

/**
 * 归一化 WebDAV 服务端后台选择。
 * 未知 / 空值一律回落 telegram（默认后端）。
 */
export function normalizeWebdavBackend(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return WEBDAV_BACKENDS.includes(mode) ? mode : DEFAULT_WEBDAV_BACKEND;
}

/**
 * 归一化 WebDAV 服务端配置。
 *
 * 规则：
 *   · enabled / readOnly —— 严格布尔（只认真布尔与 'true'/'false'）。
 *   · username —— trim 后截断到 64 字符。
 *   · password —— 原样保留（**不做 trim**：密码首尾空格是合法字符），
 *     截断到 128 字符。
 *   · backend  —— 白名单收敛（见 normalizeWebdavBackend）。
 *
 * ⚠️ password 的 fallback 必须取 base 值，而不是空串：
 *    后台保存时若只改开关、密码框留空，前端会传空串表示"不修改"。
 *    归一化层若把空串当成新密码写入，就会**静默清空密码**，导致所有
 *    已挂载的客户端立刻 401。因此这里把「空串」解释为"保持原值"。
 *    （真正要清空密码的正确做法是关闭 WebDAV 服务端。）
 */
export function normalizeWebdavServerConfig(raw, fallback) {
  const base = fallback || {
    enabled: DEFAULT_WEBDAV_ENABLED,
    username: '',
    password: '',
    readOnly: DEFAULT_WEBDAV_READONLY,
    backend: DEFAULT_WEBDAV_BACKEND
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: toBool(raw.enabled, base.enabled),
    username: String(raw.username ?? base.username ?? '').trim().slice(0, 64),
    // 空串 = 保持原值（见上方说明），非空才覆盖
    password: (() => {
      const raw_password = raw.password;
      if (typeof raw_password === 'string' && raw_password.length > 0) {
        return raw_password.slice(0, 128);
      }
      return String(base.password ?? '');
    })(),
    readOnly: toBool(raw.readOnly, base.readOnly),
    backend: normalizeWebdavBackend(raw.backend ?? base.backend)
  };
}

/** 从环境变量读取 WebDAV 服务端配置（部署期设定的基线） */
export function readWebdavServerConfigFromEnv(env) {
  return GROUPS.webdav.fromEnv(env);
}

/**
 * 归一化 MCP 配置。
 *
 * 规则：
 *   · enabled       —— 严格布尔（只认真布尔与 'true'/'false'）。
 *   · disabledTools —— 必须落在 MCP_TOOL_IDS 白名单内的去重数组。
 *     未知名字一律**丢弃**而不是保留：名单里留着当前版本不存在的工具名，
 *     只会让后台显示一个"幽灵开关"，且将来真加了同名工具时会被它意外关掉。
 *     去重是为了避免前端重复提交把清单撑大（KV 值会无意义地变长）。
 *
 * ⚠️ disabledTools 缺省取 base（而不是空数组）：
 *     后台保存时若只切总开关、不带工具清单，前端可能不传该字段。
 *     此时必须**保持已保存的清单**，否则会静默清空所有工具级禁用设置。
 *     真正要清空清单的正确做法是显式传空数组 []。
 *     这与 webdav.password 的「空串 = 保持原值」是同一类取舍。
 */
export function normalizeMcpConfig(raw, fallback) {
  const base = fallback || {
    enabled: DEFAULT_MCP_ENABLED,
    disabledTools: []
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: toBool(raw.enabled, base.enabled),
    disabledTools: normalizeMcpDisabledTools(raw.disabledTools, base.disabledTools)
  };
}

/**
 * 归一化缩略图后端取值。
 *
 * 未知取值一律回落到**默认值 kv**（而不是报错）：后台面板写脏一个值不该让
 * 整站缩略图失效，而 KV 是唯一必然可用的后端，回落到它最安全。
 * 注意：早期版本出现过的 `auto` 也会因不在白名单内而被归一成 `kv`。
 *
 * @param {unknown} raw
 * @returns {ThumbBackend}
 */
export function normalizeThumbBackend(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  return (/** @type {readonly string[]} */ (THUMB_BACKENDS)).includes(value) ? /** @type {ThumbBackend} */ (value) : DEFAULT_THUMB_BACKEND;
}

/**
 * 归一化缩略图最长边。
 *
 * 夹逼到 [64, 2048]：下界保证缩略图并非毫无意义的糊图，上界防止
 * 误填天文数字导致「缩略图比原图还大」。非法值回落 fallback。
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function normalizeThumbMaxEdge(raw, fallback) {
  const num = Math.round(Number(raw));
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(Math.max(num, 64), 2048);
}

/**
 * 归一化 webp 质量，夹逼到 [0.1, 1]。
 * 0.1 以下画质已无意义；1 表示无损编码（体积大但可用）。
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function normalizeThumbQuality(raw, fallback) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(Math.max(num, 0.1), 1);
}

/** @typedef {Readonly<{THUMB_ENABLED?: unknown, THUMB_MAX_EDGE?: unknown,
 * THUMB_QUALITY?: unknown, THUMB_BACKEND?: unknown}>} ThumbBaselineEnv */
/** @typedef {{ enabled: boolean, maxEdge: number, quality: number, backend: ThumbBackend }} ThumbConfig */
/** @typedef {Partial<Record<keyof ThumbConfig, unknown>>} RawThumbConfig */

/**
 * 归一化一份缩略图配置，保证字段类型与取值范围可控。
 *
 * @param {unknown} raw
 * @param {ThumbConfig} [fallback]
 * @returns {ThumbConfig}
 */
export function normalizeThumbConfig(raw, fallback) {
  const base = fallback || {
    enabled: DEFAULT_THUMB_ENABLED,
    maxEdge: DEFAULT_THUMB_MAX_EDGE,
    quality: DEFAULT_THUMB_QUALITY,
    backend: DEFAULT_THUMB_BACKEND
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: toBool((/** @type {RawThumbConfig} */ (raw)).enabled, base.enabled),
    maxEdge: normalizeThumbMaxEdge((/** @type {RawThumbConfig} */ (raw)).maxEdge, base.maxEdge),
    quality: normalizeThumbQuality((/** @type {RawThumbConfig} */ (raw)).quality, base.quality),
    backend: normalizeThumbBackend((/** @type {RawThumbConfig} */ (raw)).backend ?? base.backend)
  };
}

/**
 * 归一化 MCP 工具禁用清单。
 *
 * @param {unknown} raw         - 待归一化的值
 * @param {string[]} [fallback] - raw 不是数组时回落到该值（缺省空数组）
 */
function normalizeMcpDisabledTools(raw, fallback) {
  // 非数组时回落到 fallback —— 但**仍要走一遍过滤**：fallback 可能来自
  // 手写进 KV 的值，不能假设它已经干净过。统一从下面这个列表收敛。
  const source = Array.isArray(raw)
    ? raw
    : (Array.isArray(fallback) ? fallback : []);
  const seen = new Set();
  const result = [];
  for (const item of source) {
    const name = String(item ?? '').trim();
    if (!name) continue;
    // 未知工具名直接丢弃（见 normalizeMcpConfig 的说明）
    if (!MCP_TOOL_IDS.includes(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/** 从环境变量读取 MCP 配置（部署期设定的基线；工具清单恒为空） */
export function readMcpConfigFromEnv(env) {
  return GROUPS.mcp.fromEnv(env);
}

/**
 * 读取 MCP 配置（KV 覆盖 > 环境变量基线）。
 *
 * 与 airdrop / webdav 组同理：**不读镜像缓存** —— /mcp 的每个请求都要拿
 * 最新的开关与工具清单（管理员刚关掉就该立刻 404），多一次 KV 读的代价
 * 远小于放行一个本应被拒绝的请求。
 */
export async function getMcpConfig(env) {
  return getRuntimeConfig(env, 'mcp');
}

/** 从环境变量读取缩略图配置（部署期基线）
 * @param {ThumbBaselineEnv|null} [env]
 * @returns {ThumbConfig}
 */
export function readThumbConfigFromEnv(env) {
  return GROUPS.thumb.fromEnv(env);
}

/**
 * 读取缩略图配置（KV 覆盖 > 环境变量基线）。
 *
 * 与 airdrop / webdav / mcp 不同，这里**可以**吃 getRuntimeConfig 的
 * 30 秒进程内缓存：缩略图开关不需要「每请求回源」级别的实时性 ——
 * 关掉它最坏的结果是多显示一段时间的缩略图，不涉及任何放行/拒绝判定。
 * 缓存同时把上传路径上的配置读取开销摊到接近于零。
 */
export async function getThumbConfig(env) {
  return getRuntimeConfig(env, 'thumb');
}

/*
 * 注：MCP 开关曾有过一对「同步读内存镜像」的函数
 * （readMcpEnabledSync / readMcpDisabledToolsSync），供中间件在鉴权前
 * 零 KV 往返地判断开关。该方案已废弃并删除，原因见 functions/mcp/protocol.js
 * 中 isMcpEnabled 的说明：内存镜像只在保存配置的那个 isolate、且仅 30 秒内
 * 有效，过期后回退到未配置的环境变量 → 生产环境表现为「后台开着 MCP，
 * 过一会儿访问 /mcp 却永久 404」。现在统一改为异步回源 getMcpConfig。
 *
 * readMirroredGroupConfig / mirrorGroupConfig 本身仍保留 —— 存储回滚模式
 * （shouldWriteKvLegacy 等）继续依赖它，不在本次改动范围。
 */

/**
 * 读取 WebDAV 服务端配置（KV 覆盖 > 环境变量基线）。
 *
 * 与 airdrop 组同理：**不读镜像缓存** —— WebDAV 的每个请求都要拿最新的
 * 开关与凭据（管理员刚关掉 / 改了密码就该立刻生效），多一次 KV 读的代价
 * 远小于放行一个本应被拒绝的挂载请求。
 */
export async function getWebdavServerConfig(env) {
  return getRuntimeConfig(env, 'webdav');
}

/**
 * 读取隔空投送配置（KV 覆盖 > 环境变量基线）。
 *
 * 与 guest 组不同，这里**不读镜像缓存**：隔空投送的每个请求都要拿最新的
 * 开关（管理员刚关掉就不该再放行），多一次 KV 读的代价远小于放行一个
 * 本应被拒绝的匿名传输。
 */
export async function getAirdropConfig(env) {
  return getRuntimeConfig(env, 'airdrop');
}

/**
 * @template {keyof TransferConfigs} G
 * @overload
 * @param {ConfigReadEnv} env
 * @param {G} group
 * @returns {Promise<TransferConfigs[G] & {source: 'kv'|'env'}>}
 */
/**
 * @overload
 * @param {object} env
 * @param {string} group
 * @returns {Promise<object>}
 */
/**
 * 读取任意配置组：KV 覆盖 > 环境变量基线。
 *
 * @param {ConfigReadEnv} env - Pages 环境（需要 img_url KV 绑定）
 * @param {string} group - 分组名（见 CONFIG_GROUPS）
 * @returns {Promise<object>} 配置值并附带 `source: 'kv' | 'env'`
 */
export async function getRuntimeConfig(env, group) {
  const def = GROUPS[group];
  if (!def) throw new Error(`未知的配置组: ${group}`);

  const fromEnv = def.fromEnv(env);
  if (!env?.img_url?.get) {
    return { ...fromEnv, source: 'env' };
  }

  const cacheable = def.cache !== false;
  const cached = cacheable && configCache.get(group);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { ...cached.value, source: cached.source };
  }

  let value = fromEnv;
  let source = 'env';
  try {
    const stored = await env.img_url.get(def.key, { type: 'json' });
    if (stored && typeof stored === 'object') {
      value = def.normalize(stored, fromEnv);
      source = 'kv';
    }
  } catch (e) {
    // KV 读取异常时回退环境变量：配置读取失败不该让整个站点不可用，
    // 真正的上传门禁另有 fail-closed 保护。
    console.error('Runtime config read error:', e);
  }

  if (cacheable) {
    configCache.set(group, { ts: Date.now(), value, source });
    mirrorGroupConfig(group, value, source, env);
  }
  return { ...value, source };
}

/**
 * 写入任意配置组到 KV（整组覆盖），并立即失效进程内缓存。
 *
 * 注意：不写 `expirationTtl`，配置需要长期有效。
 */
export async function saveRuntimeConfig(env, group, patch) {
  const def = GROUPS[group];
  if (!def) throw new Error(`未知的配置组: ${group}`);
  if (!env?.img_url?.put) {
    throw new Error('缺少 KV 绑定 img_url，无法保存运行时配置。');
  }

  const current = await getRuntimeConfig(env, group);
  const { source: _ignored, ...currentValue } = current;
  const next = def.normalize(patch, currentValue);
  await env.img_url.put(def.key, JSON.stringify(next));
  configCache.delete(group);
  // 保存后立刻刷新镜像，避免同 isolate 内后续写路径仍按旧值判定。
  if (def.cache !== false) mirrorGroupConfig(group, next, 'kv', env);
  return next;
}

/** 清除某组的 KV 覆盖，回退到环境变量基线 */
export async function resetRuntimeConfig(env, group) {
  const def = GROUPS[group];
  if (!def) throw new Error(`未知的配置组: ${group}`);
  if (env?.img_url?.delete) {
    await env.img_url.delete(def.key);
  }
  configCache.delete(group);
  const baseline = def.fromEnv(env);
  if (def.cache !== false) mirrorGroupConfig(group, baseline, 'env', env);
  return baseline;
}

/**
 * 仅失效进程内缓存，**不触碰 KV**。
 *
 * 与 resetRuntimeConfig 的区别：reset 会删 KV 键（回退到 env 基线），
 * 而本函数只把缓存丢掉，下次读会重新回源 KV 取到真实值。
 *
 * 存在理由：测试需要让每个用例从"干净缓存"开始，但又不能删掉预置的
 * KV 数据。生产代码也可以用它来在已知外部变更后强制刷新。
 *
 * @param {string} [group] - 省略则失效全部组
 * @param {object} [env]   - 省略则失效**所有绑定**的同名分组镜像
 */
export function invalidateRuntimeConfigCache(group, env) {
  if (group == null) {
    configCache.clear();
    return;
  }
  configCache.delete(group);

  // 镜像里也存着该组的副本，必须一起丢；否则下次判定会读到过期值。
  // 镜像按绑定分区（见 bindingId），所以要么精确丢某个绑定的，
  // 要么把所有绑定的都丢。
  if (env) {
    const suffix = `@${bindingId(env)}`;
    for (const key of [...configCache.keys()]) {
      if (!key.startsWith(GROUP_INDEX_KEY) || !key.endsWith(suffix)) continue;
      const entry = configCache.get(key);
      const nextValue = { ...entry.value };
      delete nextValue[group];
      if (Object.keys(nextValue).length === 0) configCache.delete(key);
      else entry.value = nextValue;
    }
    return;
  }

  for (const key of [...configCache.keys()]) {
    if (!key.startsWith(GROUP_INDEX_KEY)) continue;
    const entry = configCache.get(key);
    const nextValue = { ...entry.value };
    delete nextValue[group];
    if (Object.keys(nextValue).length === 0) configCache.delete(key);
    else entry.value = nextValue;
  }
}

/* ---------------- 分组便捷入口（保持旧签名兼容） ---------------- */

/** 访客上传配置（含 source 标记） */
export async function getGuestConfigResolved(env) {
  return getRuntimeConfig(env, 'guest');
}

export async function saveGuestConfig(env, config) {
  return saveRuntimeConfig(env, 'guest', config);
}

export async function resetGuestConfig(env) {
  return resetRuntimeConfig(env, 'guest');
}

/** CORS 允许的来源列表（含 source 标记） */
export async function getCorsConfigResolved(env) {
  return getRuntimeConfig(env, 'cors');
}

/** 分片上传暂存后端（含 source 标记）
 * @param {ConfigReadEnv} env
 * @returns {Promise<UploadConfig & {source: 'kv'|'env'}>} */
export async function getUploadConfigResolved(env) {
  return getRuntimeConfig(env, 'upload');
}

/** 存储回滚模式配置（含 source 标记）
 * @param {ConfigReadEnv} env
 * @returns {Promise<StorageConfig & {source: 'kv'|'env'}>} */
export async function getStorageConfigResolved(env) {
  return getRuntimeConfig(env, 'storage');
}

/** 站点品牌配置（含 source 标记） */
export async function getBrandingConfigResolved(env) {
  return getRuntimeConfig(env, 'branding');
}

/** MCP 端点配置（含 source 标记） */
export async function getMcpConfigResolved(env) {
  return getRuntimeConfig(env, 'mcp');
}

/** Show 公开影像展配置（含 source 标记） */
export async function getShowConfigResolved(env) {
  return getRuntimeConfig(env, 'show');
}

/**
 * 判定是否继续把文件元数据写进 KV（回滚模式）。
 *
 * 默认 true —— 任何读取异常、缺绑定、未知分组都**倾向于保持双写**：
 * 多写一次 KV 只是浪费额度，而错误地停写会让文件记录只剩 D1 一份，
 * 属于「宁可保守」的取舍。
 *
 * @param {ConfigReadEnv} env
 * @returns {Promise<boolean>}
 */
export async function shouldWriteKvLegacy(env) {
  try {
    const cfg = await getStorageConfigResolved(env);
    return toBool(cfg?.writeKvLegacy, true);
  } catch (e) {
    console.error('shouldWriteKvLegacy read error, defaulting to true:', e);
    return true;
  }
}

/**
 * 同步版本的判定 —— **零 KV 往返**。
 *
 * 命中「分组配置镜像」时直接返回，供写路径在每次上传时无成本地判断；
 * 未命中（镜像为空，例如本 isolate 还没读过任何运行时配置）返回 null，
 * 由调用方决定是 `await shouldWriteKvLegacy()` 回源，还是保守起来先写。
 *
 * 之所以不直接在这里 `await`：本函数的调用点都在
 * `env.img_url.put(...)` 的位置，调用方往往手里已经有 metadata、
 * 希望一次性决定写不写；把「异步回源」和「同步判定」拆成两个函数，
 * 调用方就能显式表达自己的取舍（常见做法是 `?? await ...`）。
 *
 * @param {ConfigReadEnv} env
 * @returns {boolean|null}
 */
export function shouldWriteKvLegacySync(env) {
  const mirrored = readMirroredGroupConfig('storage', env);
  if (mirrored) return toBool(mirrored.writeKvLegacy, true);
  // 未命中镜像：环境变量基线是免费且即时的，可以先用它兜一层。
  // 只有「基线存在且明确说了 false」时才可能返回 false —— 否则返回 null
  // 让调用方回源，避免在 KV 覆盖已关闭的情况下误判成「继续写」。
  const envValue = env?.KV_LEGACY_WRITE;
  if (envValue === 'false' || envValue === false) return false;
  return null;
}
