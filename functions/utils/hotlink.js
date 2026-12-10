// @ts-check
export const MAX_HOTLINK_ORIGINS = 32;

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeHotlinkOrigin(value) {
  if (typeof value !== 'string') return '';
  const input = value.trim();
  if (input.length > 300 || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(input)) return '';
  try {
    return new URL(input).origin;
  } catch {
    return '';
  }
}

/**
 * @param {Request} request
 * @param {string[]} allowedOrigins
 * @returns {boolean}
 */
export function isHotlinkAllowed(request, allowedOrigins) {
  const referer = request.headers.get('Referer');
  if (!referer) {
    // 地址栏、命令行和本站无 Referer 请求仍可用。浏览器声明跨源时，即使隐藏了 Referer 也要检查。
    const site = request.headers.get('Sec-Fetch-Site');
    return site !== 'cross-site' && site !== 'same-site';
  }

  try {
    const source = new URL(referer);
    if (source.protocol !== 'https:' && source.protocol !== 'http:') return false;
    return source.origin === new URL(request.url).origin || allowedOrigins.includes(source.origin);
  } catch {
    return false;
  }
}
