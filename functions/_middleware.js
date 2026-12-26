// @ts-check
/**
 * 根级中间件 —— 阻止生产环境把源码 / 配置 / 开发产物当静态资源发出去。
 *
 * ## 为什么需要它
 *
 * Cloudflare Pages 会把部署目录里的**每一个文件**都当静态资源提供。
 * 本项目没有构建步骤，整个仓库就是发布目录，于是这些也被一并公开：
 *
 *   · `/package.json`      —— 依赖与版本，等于把 CVE 靶子清单递给攻击者
 *   · `/wrangler.toml`     —— D1 database_id、绑定名等基础设施信息
 *   · `/.env.example`      —— 环境变量清单（含管理员账密字段名）
 *   · `/migrations/*.sql`  —— 完整数据库表结构
 *   · `/docs/**`           —— 内部运维文档（含本地开发用明文凭据）
 *   · `/scripts/**`、`/functions/**`、`/demo/**`、`.git/**` —— 源码与开发产物
 *
 * 根级 `_middleware.js` 在 Pages 里匹配**所有**路径，且先于静态资源回落，
 * 因此在这里拦掉即可（见 docs：'If no Function is matched, it will fall back
 * to a static asset'）。
 *
 * ## 为什么返回 404 而不是 403
 *
 * 403 会确认「这个路径存在，只是不给你看」，反而成了 probing 的正面信号。
 * 404 让敏感文件与 genuinely 不存在的路径无法区分。
 *
 * @module _middleware
 */

/** 精确匹配（小写、已去尾斜杠） */
const BLOCKED_EXACT = new Set([
  '/package.json',
  '/package-lock.json',
  '/pnpm-lock.yaml',
  '/yarn.lock',
  '/wrangler.toml',
  '/wrangler.json',
  '/wrangler.jsonc',
  '/.env',
  '/.env.example',
  '/.env.local',
  '/.env.production',
  '/.dev.vars',
  '/.npmrc',
  '/.node-version',
  '/.nvmrc',
  '/.editorconfig',
  '/.gitignore',
  '/.gitattributes',
  '/.markdownlint.json',
  '/.prettierrc',
  // README 逐条列了七种存储后端、环境变量表与部署拓扑，34089 B，
  // 是生产实例上最大的一份「架构说明书」。开发仓库里它是文档，
  // 部署到线上就成了侦察材料。
  '/readme.md',
  '/readme-en.md',
  // Repository-only architecture/design instructions and type-check inputs.
  // Keep public pages, assets, license and security contact policy untouched.
  '/agents.md',
  '/architecture-design-spec.md',
  '/design.md',
  '/upload-system-refactor.md',
  '/tsconfig.json',
  '/tsconfig.core.json',
  // 目录本身（不带尾斜杠的请求）也要拦，否则 list 不到但直接访问仍可能命中
  '/scripts',
  '/docs',
  '/demo',
  '/migrations',
  '/functions',
  '/types',
  '/node_modules',
]);

/** 目录前缀匹配（小写、必须以 / 结尾，保证是目录边界而非字符串前缀） */
const BLOCKED_PREFIXES = [
  '/.git/',
  '/.github/',
  '/functions/',
  '/types/',
  '/migrations/',
  '/scripts/',
  '/docs/',
  '/demo/',
  '/node_modules/',
];

/**
 * 判断是否命中拦截名单。
 *
 * 比对的是**候选集合**而不是单条路径：原始值、逐层百分号解码后的值、
 * 各自再叠加去尾斜杠 / 去尾随空白点，全部参与匹配。攻击者可以任选一种
 * 形态投递，漏掉任何一种就是绕过。
 *
 * @param {string[]} paths 规范化后的路径候选
 * @returns {boolean}
 */
function isBlocked(paths) {
  for (const candidate of paths) {
    if (BLOCKED_EXACT.has(candidate)) return true;
    for (const prefix of BLOCKED_PREFIXES) {
      // 前缀一律以 / 结尾，因此只可能是目录边界，不会误伤 /scriptsfiles 这类同前缀路径
      if (candidate.startsWith(prefix)) return true;
    }
  }

  return false;
}

import { serveWorkspacePage } from './utils/workspace-page.js';
import { emitOperationalEvent } from './utils/operational-events.js';
import { requireOperationalD1 } from './utils/d1-authority.js';
import { missingRequiredBindings, missingBindingsResponse } from './utils/deployment-bindings.js';
import { resolveCorsHeaders } from './utils/cors.js';
import { getClientIp } from './utils/ratelimit.js';
import { previewAccessGuard } from './utils/auth.js';
import { collectNormalizedCandidates, normalizePathname } from './utils/path-normalize.js';
import { createFailureCooldown, retryAfterSeconds, setBoundedEntry } from './utils/public-request-limits.js';
import { isHotlinkAllowed } from './utils/hotlink.js';
import { getRuntimeConfig } from './utils/runtime-config.js';

/**
 * 全站安全响应头。
 *
 * 与 `_headers` 里的同名条目**刻意重复**：`_headers` 只作用于静态资源，
 * 这里补上 Functions 响应与被 `next()` 放行的路径，两者合起来才覆盖全站。
 *
 * 关于 CSP 里的两个 `unsafe-*`，这是当前架构的硬约束，不是偷懒：
 *   · `'unsafe-inline'` —— 六个页面共有 8 处内联 `<script>`，且大量
 *     内联 `style` / Vue 动态样式绑定。去掉它需要先给每个内联块发 nonce，
 *     属于一次前端改造。
 *   · `'unsafe-eval'` —— `assets/vendor/vue.global.prod.min.js` 是**含运行时
 *     编译器**的全量构建，模板编译走 `Function(code)()`。
 *     去掉它要换成 `vue.runtime.*` 构建并把模板预编译。
 *
 * 即便如此，CSP 仍然挡住了真正致命的几类：外部脚本加载（`script-src`
 * 只认本站）、`<base>` 劫持、表单外泄、`object`/插件内容、以及被任意站点
 * 嵌套（与 X-Frame-Options 一并防点击劫持）。
 */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // 外链带来源便于统计，但不泄露完整 URL；跨站降级为仅 origin
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // SAMEORIGIN 而非 DENY：预览页是被 index/admin/gallery/share 用 iframe
  // 嵌入的，DENY 会把站内预览一起干掉
  'X-Frame-Options': 'SAMEORIGIN',
  // 摄像头**必须**放行 —— 隔空投送的二维码扫码用 getUserMedia({video})
  'Permissions-Policy':
    'camera=(self), geolocation=(), microphone=(), payment=(), usb=(), ' +
    'serial=(), xr-spatial-tracking=(), interest-cohort=(), publickey-credentials-create=(self), publickey-credentials-get=(self)',
  // 不带 includeSubDomains：把兄弟子域一起纳入 HSTS 会在混合部署的域名上
  // 造成不可逆的副作用；确认全部子域都是 HTTPS 后再自行加上
  'Strict-Transport-Security': 'max-age=31536000',
  'Content-Security-Policy':
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob: https:; " +
    "media-src 'self' blob: https:; " +
    "font-src 'self' data:; " +
    "connect-src 'self' https:; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "form-action 'self'; " +
    "frame-ancestors 'self'",
};

/**
 * @typedef {Parameters<typeof serveWorkspacePage>[0] & {
 *   env: import('./utils/auth-sessions.js').AuthEnv & import('./utils/d1-authority.js').D1AuthorityEnv,
 *   next: (request?: Request) => Promise<Response>
 * }} SiteContext
 * @typedef {{matches: (path: string) => boolean, max: number, public?: boolean, media?: boolean,
 *   hits: Map<string, number>, windowStart: number}} SiteRateBucket
 */
const LOCAL_WINDOW_MS = 60_000;
// 路径只用于选桶。各 IP 在桶内共享额度，媒体的 Range 和缩略图批量加载有独立额度。
/** @type {SiteRateBucket[]} */
const rateBuckets = [
  { matches: (path) => path === '/api/collect' || path === '/api/collect/', max: 384, public: false },
  { matches: (path) => path === '/api/share-info', max: 60, public: true },
  { matches: (path) => path === '/s' || path.startsWith('/s/'), max: 120, public: true },
  { matches: (path) => path === '/file' || path.startsWith('/file/'), max: 600, public: true, media: true },
  { matches: (path) => path === '/thumb' || path.startsWith('/thumb/'), max: 600, public: true, media: true },
  { matches: (path) => path.startsWith('/api/') || path === '/upload', max: 600 },
].map((bucket) => ({ ...bucket, hits: new Map(), windowStart: 0 }));

const notFoundCooldown = createFailureCooldown({
  maxFailures: 12,
  windowMs: 60_000,
  cooldownMs: 60_000,
});

/** @param {SiteRateBucket} bucket @param {string} ip */
function localRateLimit(bucket, ip) {
  const now = Date.now();
  const windowStart = Math.floor(now / LOCAL_WINDOW_MS) * LOCAL_WINDOW_MS;
  if (bucket.windowStart !== windowStart) {
    bucket.hits.clear();
    bucket.windowStart = windowStart;
  }
  const count = bucket.hits.get(ip) || 0;
  if (count >= bucket.max) return windowStart + LOCAL_WINDOW_MS - now;
  setBoundedEntry(bucket.hits, ip, count + 1);
  return 0;
}

// Only these existing handlers can help an administrator establish a session or
// explicitly diagnose/recover a binding before takeover. Their own auth and
// method checks still apply. The status endpoint actively probes/sweeps storage.
const RECOVERY_METHODS = new Map([
  ['/api/admin/db-status', ['GET', 'POST']],
  ['/api/admin/d1-upgrade', ['GET', 'POST']],
  ['/api/manage/login', ['GET', 'HEAD']],
  ['/api/auth/check', ['GET']],
  ['/api/auth/login', ['POST']],
  ['/api/auth/logout', ['POST']],
  ['/api/auth/passkey', ['GET', 'POST']],
  ['/api/auth/sessions', ['GET', 'DELETE']],
]);

/** @param {Request} request @param {string[]} paths */
function needsD1Authority(request, paths) {
  return paths.some(candidate => {
    const path = candidate.replace(/\/+$/, '');
    // Only collector GET/POST can reach its stricter authority guard after
    // credential shape checks. Other methods (including OPTIONS) still require
    // the root gate. WebDAV OPTIONS has authentication and metadata I/O.
    if ((path === '/api/collect' && ['GET', 'POST'].includes(request.method)) ||
        RECOVERY_METHODS.get(path)?.includes(request.method)) return false;
    return ['/upload', '/file', '/thumb', '/s', '/mcp', '/dav', '/api'].some(base =>
      path === base || path.startsWith(base + '/'));
  });
}

/** @param {SiteContext} context @returns {Promise<Response>} */
export async function onRequest(context) {
  // 预览部署门禁必须排在**最前面**：它要在静态资源回落、业务中间件、
  // 甚至是下面的静态文件黑名单之前生效，否则 `/wrangler.toml` 之类的
  // 404 会先返回，等于承认「这个站在这个域名上存在」。
  const previewDenied = previewAccessGuard(context.request, context.env);
  if (previewDenied) return previewDenied;

  const paths = [...collectNormalizedCandidates(new URL(context.request.url).pathname)];
  if (isBlocked(paths)) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  // A deployment without either required binding cannot run any route,
  // including login, public reads, setup APIs and preflights. No business I/O.
  const missing = missingRequiredBindings(context.env);
  if (missing.length) return harden(missingBindingsResponse(context.request, paths, missing), context);

  const bucket = rateBuckets.find(({ matches }) => paths.some(matches));
  const ip = bucket ? (getClientIp(context.request) || 'unknown') : null;
  if (bucket) {
    const cooldown = bucket.public ? notFoundCooldown.retryAfter(ip) : 0;
    const delay = cooldown || localRateLimit(bucket, ip);
    if (delay) return harden(tooManyRequests(delay), context);
  }

  if (needsD1Authority(context.request, paths)) {
    try {
      await requireOperationalD1(context.env);
    } catch {
      return unavailableD1Response(context);
    }
  }
  const hotlink = bucket?.media && context.request.method !== 'OPTIONS'
    ? await getRuntimeConfig(context.env, 'hotlink')
    : null;
  if (hotlink?.enabled && !isHotlinkAllowed(context.request, hotlink.allowedOrigins)) {
    return harden(new Response('Forbidden', { status: 403 }), context, true);
  }

  try {
    // Keep previously bookmarked .html URLs on the native entry. Do not
    // change any other public document or run upload POST on an HTML alias.
    const pathname = new URL(context.request.url).pathname.replace(/\/+$/, '');
    const response = await (pathname === '/admin.html' || pathname === '/upload.html'
      ? serveWorkspacePage(context)
      : context.next());
    if (bucket?.public && response && !notFoundCooldown.retryAfter(ip)) {
      if (response.status === 404) notFoundCooldown.fail(ip);
      else if (context.request.method !== 'OPTIONS' && response.status !== 429) notFoundCooldown.reset(ip);
    }
    return await harden(response, context, hotlink?.enabled);
  } catch (error) {
    if (error?.code === 'D1_UNAVAILABLE') return unavailableD1Response(context);
    throw error;
  }
}

/** @param {SiteContext} context */
function unavailableD1Response(context) {
  emitOperationalEvent('d1_unavailable', 'request');
  const init = {
    status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-store', 'Retry-After': '30' },
  };
  return harden(context.request.method === 'HEAD' ? new Response(null, init) : Response.json({
    success: false, code: 'D1_UNAVAILABLE',
    error: '站点数据库尚未接管或暂不可用。请管理员在设置的数据库升级中检查状态；不要更换原绑定或删除旧数据。',
  }, init), context);
}

function tooManyRequests(retryAfterMs = 0) {
  return new Response('Too many requests. Please slow down.', {
    status: 429,
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      'Retry-After': retryAfterSeconds(retryAfterMs),
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * 给响应套上安全头，并顺手收敛 CORS。
 *
 * 静态资源响应的 headers 有可能是只读的，直接 `set` 会抛；
 * 这时复制一份头再构造新 Response，而不是让整条请求 500。
 * @param {Response} response
 * @param {SiteContext} context
 * @param {boolean} [hotlinkEnabled]
 */
async function harden(response, context, hotlinkEnabled = false) {
  if (!response || !response.headers) return response;

  /** @type {Record<string, string>} */
  const extra = { ...SECURITY_HEADERS };
  if (hotlinkEnabled) {
    // 仍可使用 handler 内部的字节缓存，每次对外交付都先经过 Referer 校验。
    extra['Cache-Control'] = 'private, no-store';
    extra['CDN-Cache-Control'] = 'no-store';
    extra['Cloudflare-CDN-Cache-Control'] = 'no-store';
  }

  const pathname = normalizePathname(new URL(context.request.url).pathname).replace(/\/+$/, '').toLowerCase();
  if (pathname.startsWith('/file/__kvault_internal/bundle/')) {
    extra['Referrer-Policy'] = 'no-referrer';
    extra['Cache-Control'] = 'private, no-store, no-transform, max-age=0';
  }
  if (['/collect', '/collect.html', '/collect-admin', '/collect-admin.html'].includes(pathname)) {
    extra['Content-Security-Policy'] = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";
    extra['Referrer-Policy'] = 'no-referrer';
    extra['X-Frame-Options'] = 'DENY';
    extra['Cache-Control'] = 'no-store';
  } else if (pathname === '/login' || pathname === '/login.html') {
    extra['Content-Security-Policy'] = "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'";
    extra['X-Frame-Options'] = 'DENY';
    extra['Referrer-Policy'] = 'same-origin';
    extra['Cache-Control'] = 'no-store';
  } else if (pathname === '/vault' || pathname === '/vault.html') {
    extra['Content-Security-Policy'] = "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; worker-src 'none'";
    extra['X-Frame-Options'] = 'DENY';
    extra['Referrer-Policy'] = 'no-referrer';
    extra['Cache-Control'] = 'no-store';
  } else if (response.headers.get('Content-Security-Policy') === "sandbox; default-src 'none'") {
    extra['Content-Security-Policy'] = "sandbox; default-src 'none'";
  } else if (pathname === '/preview' || pathname === '/preview.html') {
    extra['Content-Security-Policy'] += "; frame-src 'self' https://*.officeapps.live.com";
  }

  // 兜底收敛 CORS：把散落在各处写死的 `*` 拉回白名单。
  //
  // `functions/file/[[path]].js`、`api/share-info.js` 等历史代码在响应里
  // 直接写 `Access-Control-Allow-Origin: *`。逐个改要动十来处调用点（
  // 还得把 env 一层层传下去），这里改成在出口统一裁决：
  //   · 白名单含 `*` —— 尊重配置，原样保留；
  //   · 白名单含本次 Origin —— 收敛成具体 origin；
  //   · 都不含 —— 直接删掉 ACAO，浏览器自行拦截。
  // 只有真的带了 `*` 的响应才会去读一次运行时配置，其余请求零开销。
  if (response.headers.get('access-control-allow-origin') === '*') {
    const resolved = await resolveCorsHeaders(context.request, context.env).catch(() => ({}));
    const allowed = resolved['Access-Control-Allow-Origin'];
    if (allowed) {
      extra['Access-Control-Allow-Origin'] = allowed;
    } else {
      // Headers 没有 delete 语义的「不存在」值，用空串覆盖不掉，
      // 因此这一支走下面的「重建 Response」路径，把该头摘掉。
      return rebuild(response, extra, ['access-control-allow-origin']);
    }
  }

  try {
    for (const [key, value] of Object.entries(extra)) {
      response.headers.set(key, value);
    }
    return response;
  } catch {
    return rebuild(response, extra, []);
  }
}

/** 复制一份响应头后重建 Response（用于只读 headers 或需要删头的场景）
 * @param {Response} response @param {Record<string, string>} extraHeaders @param {string[]} [dropHeaders]
 */
function rebuild(response, extraHeaders, dropHeaders = []) {
  const headers = new Headers(response.headers);
  for (const key of dropHeaders) headers.delete(key);
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
