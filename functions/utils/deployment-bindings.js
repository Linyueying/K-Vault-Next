// @ts-check

/** @typedef {'DB'|'img_url'} RequiredBinding */
/**
 * Inspect binding interfaces, not their data. A Cloudflare text/secret with a
 * binding's name is not a database or namespace. Never query a binding here:
 * availability, migration readiness and identity belong to the existing D1
 * authority checks.
 * @param {{DB?:unknown,img_url?:unknown}|null|undefined} env
 * @returns {RequiredBinding[]}
 */
export function missingRequiredBindings(env) {
  const db = /** @type {{prepare?:unknown,batch?:unknown}|null|undefined} */ (env?.DB);
  const kv = /** @type {{get?:unknown,getWithMetadata?:unknown,put?:unknown,delete?:unknown,list?:unknown}|null|undefined} */ (env?.img_url);
  /** @type {RequiredBinding[]} */
  const missing = [];
  if (typeof db?.prepare !== 'function' || typeof db?.batch !== 'function') missing.push('DB');
  if (typeof kv?.get !== 'function' || typeof kv?.getWithMetadata !== 'function' ||
      typeof kv?.put !== 'function' || typeof kv?.delete !== 'function' || typeof kv?.list !== 'function') missing.push('img_url');
  return missing;
}

const machineRoutes = ['/api', '/file', '/thumb', '/s', '/dav', '/mcp'];
const pages = new Set(['/', ...['index', 'index2', 'admin', 'upload', 'login', 'promo', 'collect', 'collect-admin',
  'gallery', 'show', 'share', 'preview', 'vault', 'paste', 'webdav'].flatMap(page => ['/' + page, '/' + page + '.html'])]);
/** @param {Request} request @param {string[]} paths */
function isNavigation(request, paths) {
  return ['GET', 'HEAD'].includes(request.method) &&
    !paths.some(path => machineRoutes.some(base => path === base || path.startsWith(base + '/'))) &&
    (paths.some(path => pages.has(path) || path.startsWith('/admin/')) ||
      request.headers.get('Accept')?.includes('text/html'));
}

/**
 * Name only the public, documented deployment variables. Never reflect the
 * request, account/resource identifiers, credentials or upstream errors.
 * @param {Request} request @param {string[]} paths Normalized pathname candidates
 * @param {RequiredBinding[]} missing
 * @returns {Response}
 */
export function missingBindingsResponse(request, paths, missing) {
  const code = 'REQUIRED_BINDINGS_MISSING';
  const names = missing.map(name => name === 'DB' ? 'D1 数据库 / database (DB)' : 'KV 命名空间 / namespace (img_url)').join('、');
  const message = '缺少或未正确配置必需的绑定：' + missing.join('、') + '。请联系站点管理员配置 Cloudflare Pages 绑定并重新部署。';
  const headers = {
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
    'Cloudflare-CDN-Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  };
  let body;
  if (isNavigation(request, paths)) {
    headers['Content-Type'] = 'text/html; charset=utf-8';
    body = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>站点尚未配置完成 / Site setup incomplete</title><main><h1>站点尚未配置完成</h1>' +
      '<p>运行 K-Vault-Next 必须同时绑定 D1 数据库（DB）和 KV 命名空间（img_url）。</p>' +
      '<p>缺少或未正确配置：<strong>' + names + '</strong>。</p>' +
      '<p>请联系站点管理员。在 Cloudflare 控制台进入 Workers &amp; Pages → 对应 Pages 项目 → 设置 → 绑定，添加上述绑定，重新部署后刷新此页。不要删除已有资源。</p>' +
      '<section lang="en"><h2>Site setup incomplete</h2><p>Both D1 (DB) and KV (img_url) bindings are required. Missing or invalid: <strong>' + missing.join(', ') +
      '</strong>.</p><p>Ask the site administrator to configure these bindings under Workers &amp; Pages → project → Settings → Bindings, redeploy, then refresh. Keep existing resources.</p></section></main></html>';
  } else {
    const v1 = paths.some(path => path === '/api/v1' || path.startsWith('/api/v1/'));
    body = JSON.stringify({ success: false, code, missingBindings: missing,
      error: v1 ? { code, message, missingBindings: missing } : message });
  }
  return new Response(request.method === 'HEAD' ? null : body, { status: 503, headers });
}
