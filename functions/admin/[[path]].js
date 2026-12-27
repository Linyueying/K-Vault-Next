// @ts-check
import { serveWorkspacePage } from '../utils/workspace-page.js';

// Keep the browser URL (including legacy query arguments) while serving the
// native application. The static-asset and non-navigation rules stay the same.
/** 带扩展名的路径段（如 `foo.js`、`logo.png`）视为静态资源，不接管。 */
const HAS_EXTENSION = /\.[a-z0-9]+$/i;

/**
 * 从请求路径里取 `/admin/` 之后的剩余段。
 *
 * 不用 `params.path`：catch-all 在不同 wrangler / Pages 版本下，
 * 对「单段」「多段」「带点号」的取值形态并不一致（数组 / 字符串 / 已解码），
 * 而这里要的只是「有没有扩展名」这一个判断，直接从 pathname 取最稳。
 * @param {Request} request
 */
function adminSubPath(request) {
  try {
    const pathname = new URL(request.url).pathname;
    return decodeURIComponent(pathname.replace(/^\/admin\/?/, '')).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** @param {Parameters<typeof serveWorkspacePage>[0] & {next: (request?: Request) => Promise<Response>}} context */
export async function onRequest(context) {
  const { request } = context;

  // 只有导航类请求才交给工作台。POST/PUT/DELETE 落到这里说明
  // 是打错的接口地址，返回一个 200 的 HTML 只会让人更难排查。
  const method = String(request.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return context.next();
  }

  // `/admin/anything.js` 这类请求本意是取资源，不是导航。直接 404，
  // 不把它伪装成 200 的 HTML —— 否则调试时会被一个「看起来正常」的
  // 响应误导（拿 .js 的路径却收到 HTML）。
  const subPath = adminSubPath(request);
  if (subPath === null || HAS_EXTENSION.test(subPath)) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }

  return serveWorkspacePage(context);
}
