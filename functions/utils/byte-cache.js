// @ts-check
/**
 * 字节缓存工具（下载延迟优化）
 *
 * 独立成模块的原因：`/file/<id>`（写入缓存）与上传完成（预热缓存）两侧
 * 都要用到同一套「键构造 + 体积上限」规则。两处各写一遍迟早会漂移 ——
 * 上传侧键多了一个查询参数，就会预热出一个永远命中不了的东西。
 *
 * 这里刻意**只依赖叶子模块**，避免形成 metadata-d1 ↔ file-record 那样的
 * 循环依赖。
 *
 * ============================================================================
 * 为什么没有开关
 * ============================================================================
 * 这三项（字节缓存 / TTL / 单文件上限）是常量，不读 KV、不读环境变量。
 * 理由：它们处在每个下载请求的必经之路上，做成可配置就得在热路径上多读
 * 一次配置、多一层「配置读失败该降级成什么」的兜底，而这些复杂度换来的
 * 只是一项「关掉会变慢」的选项 —— 不值。
 * 需要临时停用时改这里的常量重新部署，是分钟级操作。
 */

/**
 * 缓存时长（秒）。也是「删除后最坏情况下边缘副本残留多久」的上限 ——
 * 正常情况下删除/改名/加密码都会主动清副本（见 purgeByteCache），
 * 这个 TTL 只是兜底。
 */
export const BYTE_CACHE_TTL_SECONDS = 3600;

/**
 * 单文件进缓存的上限（字节）。
 *
 * 只缓存 8MB 以内的小文件：`storeByteCache` 要先把整份字节累积进 `chunks`
 * 数组，再 `new Blob(chunks)` 复制一次，峰值约等于文件体积的两倍。这条路径
 * 与大文件下载共用 128MB 的 isolate 内存，一旦单文件上限开到 64MB，两者相加
 * 就贴着上限跑 —— 并发或分片边界稍抖一下就是 Error 1102（大文件下载中途 502
 * 的主因之一）。
 *
 * 大文件因此完全不进这条路径：`storeByteCache` 读 `Content-Length` 直接放行，
 * 由 `R2_BUCKET.get()` 的原生流零拷贝直通客户端（Range / 206 同理，命中缓存
 * 的旧大对象也不会再被写入）。
 */
export const BYTE_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 读取字节缓存策略。
 *
 * 保留函数形态而不是让调用方直接引常量，是为了让「一次取整份策略」的
 * 用法保持一致 —— 调用方通常同时需要 TTL 与体积上限。
 *
 * @returns {{ttl: number, maxBytes: number}}
 */
export function getByteCachePolicy() {
  return { ttl: BYTE_CACHE_TTL_SECONDS, maxBytes: BYTE_CACHE_MAX_BYTES };
}

/**
 * 缓存键的版本段。
 *
 * Cache API 里的条目**不会**因为代码更新而失效 —— 换了缓存策略、修了写入
 * 逻辑，旧条目仍会按原 TTL 继续被命中。如果旧逻辑写进去的是截断的字节，
 * 表现就是「代码已经修好，用户下载还是坏的」，直到 TTL 到期为止。
 *
 * 所以每次改动缓存内容的生成方式，就把这里 +1：新键与旧键不重叠，
 * 旧条目自然过期，不需要也不可能逐个清理（键在边缘、数量未知）。
 */
const BYTE_CACHE_VERSION = 'v2';

/**
 * 构造字节缓存键。
 *
 * 键里**刻意不带查询串**：带上 `?dl=1` 会让「预览」和「下载」各存一份同样的
 * 字节，白白翻倍回源与存储。两者的差异只有 Content-Disposition，而那是在
 * 缓存之外逐请求改写的。
 * @param {string} requestUrl
 * @param {string} fileId
 * @param {string} [contentVersion]
 * @returns {Request}
 */
export function buildByteCacheKey(requestUrl, fileId, contentVersion) {
  const url = new URL(requestUrl);
  url.search = '';
  url.pathname = `/__kvault-bytecache/${BYTE_CACHE_VERSION}/${encodeURIComponent(String(fileId || ''))}`;
  if (contentVersion) url.searchParams.set('content', contentVersion);
  return new Request(url.toString(), { method: 'GET' });
}

/**
 * 与 file-record.js 的 STORAGE_PREFIXES 保持一致。
 *
 * 缓存键用的是「URL 里的那一段」，而它既可能是裸 ID（`c.png`），也可能是
 * 带存储前缀的 kvKey（`r2:c.png`）—— 上传接口回传哪种，取决于当时走的哪个
 * 存储分支。删除时手上往往只有裸 ID，所以两个方向都展开：多删几个不存在的
 * 键没有代价，漏删一个就是「删了还能下」。
 */
const KNOWN_PREFIXES = [
  'img:', 'vid:', 'aud:', 'doc:',
  'r2:', 's3:', 'webdav:', 'hf:', 'github:', 'discord:', 'telegram:',
];

/** 展开一个 ID 的所有等价缓存键形态。
 * @param {unknown} rawValue
 * @returns {string[]}
 */
function equivalentIds(rawValue) {
  const item = String(rawValue || '');
  if (!item) return [];

  const ids = new Set([item]);
  const idx = item.indexOf(':');
  const segmented = idx > 0 && idx < item.length - 1;
  if (segmented) ids.add(item.slice(idx + 1));

  const bare = segmented ? item.slice(idx + 1) : item;
  for (const prefix of KNOWN_PREFIXES) ids.add(`${prefix}${bare}`);
  return [...ids];
}

/**
 * 清除某个文件的所有字节缓存副本。
 *
 * 默认开启字节缓存之后，这一跳从「可选优化」变成「删除语义的一部分」：
 * Cache API 里的副本不会因为源对象消失而消失，最长要留一个 TTL。
 * 删除 / 改名时必须显式清掉，否则用户会看到「后台显示已删除，链接还能下」。
 *
 * 失败只记日志 —— 清理是尽力而为，不能因为边缘缓存不可用就让删除失败；
 * 残留副本仍会随 TTL 自然过期。
 *
 * @param {string} origin - 站点 origin
 * @param {string|string[]} values - 一个或多个 ID / kvKey
 * @returns {Promise<number>} 实际删掉的条数（仅用于日志与测试断言）
 */
export async function purgeByteCache(origin, values) {
  if (!origin) return 0;
  // CacheStorage.default 是 workerd 的默认缓存，TS 5.9 的 DOM lib 未声明；
  // 经 any 转换读同一属性，调用不变。
  if (typeof caches === 'undefined' || !/** @type {any} */ (caches).default) return 0;

  const inputs = Array.isArray(values) ? values : [values];
  const ids = new Set();
  for (const input of inputs) {
    for (const id of equivalentIds(input)) ids.add(id);
  }

  let purged = 0;
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const removed = await /** @type {any} */ (caches).default.delete(buildByteCacheKey(`${origin}/`, id));
        if (removed) purged += 1;
      } catch (error) {
        console.warn('byte cache purge failed:', error?.message || error);
      }
    })
  );
  return purged;
}

/**
 * 上传/分享完成后预热缓存。
 *
 * 背景：字节缓存是「首次访问付费、后续全白嫖」的模型。典型场景
 * 「上传完立刻把链接甩到群里」恰好撞在最慢的那一次上 —— 上传者自己
 * 先跑一趟，等真正有人点的时候已经是命中状态了。
 *
 * 实现上是一次自我 fetch：走完整链路（闸门照跑），能不能缓存由下载
 * 侧判定，预热不享有任何特权。
 *
 * @param {any} env - Pages 环境
 * @param {{waitUntil?: Function}} ctx - 执行上下文
 * @param {string} origin - 站点 origin（来自当前请求）
 * @param {string} fileKey - 文件 kvKey
 * @param {{size?: number}} [options] - 已知文件大小时可提前跳过注定进不了缓存的大文件
 */
export async function scheduleWarm(env, ctx, origin, fileKey, options = {}) {
  if (!origin || !fileKey || typeof ctx?.waitUntil !== 'function') return false;

  // 超过单文件上限的文件注定写不进缓存，预热只是白跑一趟完整下载
  // （对 100MB 的文件等于凭空翻一倍出网流量）。大小未知时照常预热，
  // 下载侧还有一次 Content-Length 兜底判定。
  const size = Number(options?.size);
  if (Number.isFinite(size) && size > 0 && size > BYTE_CACHE_MAX_BYTES) return false;

  try {
    const target = new URL(`/file/${encodeURIComponent(String(fileKey))}`, origin).toString();
    const job = fetch(target, {
      method: 'GET',
      headers: { 'X-KVault-Warm': '1' },
    })
      .then(async (response) => {
        // 以 O(1) 内存流式排空响应体，触发下载侧 storeByteCache 落盘；
        // 不再使用 response.arrayBuffer()，避免在上传 Worker 内额外分配整份堆缓冲。
        if (!response.body) return;
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch {
          await reader.cancel().catch(() => {});
        }
      })
      .catch((error) => console.warn('byte cache warm failed:', error?.message || error));

    ctx.waitUntil(job);
    return true;
  } catch (error) {
    console.warn('failed to schedule warm:', error?.message || error);
    return false;
  }
}
