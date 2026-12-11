// @ts-check
import {resolvePageRoute} from '../../assets/js/single/routes.js';

/** @typedef {import('../../assets/js/single/routes.js').PageRoute} PageRoute */
/** @typedef {{request:Request,env:{ASSETS?:{fetch:(req:Request)=>Promise<Response>}}, next?:(req?:Request)=>Promise<Response>}} PageContext */

/** @param {Request} request @returns {boolean} */
export function isPageRead(request) { return request.method === 'GET' || request.method === 'HEAD'; }

/** @param {Request} request @returns {Response} */
export function pageNotFound(request) {
  return new Response(request.method === 'HEAD' ? null : 'Not Found', {
    status:404, headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'},
  });
}

/** @param {PageContext} context @param {Request} request @returns {Promise<Response>} */
async function fromAssets(context, request) {
  if (context.env?.ASSETS?.fetch) return context.env.ASSETS.fetch(request);
  if (context.next) return context.next(request);
  return new Response(null, {status:503,headers:{'Cache-Control':'no-store'}});
}

/**
 * Fetch the single shared asset via its pretty URL. /index.html would return a
 * canonical redirect from Pages. Do not forward query, cookies, authorization or
 * referrer. Middleware still applies the *original* request path's security policy.
 * @param {PageContext} context @param {PageRoute} route @returns {Promise<Response>}
 */
export async function servePageEntry(context, route) {
  const {request} = context;
  if (!isPageRead(request)) return new Response(null, {status:405, headers:{Allow:'GET, HEAD'}});
  const headers = new Headers();
  for (const key of ['If-None-Match','If-Modified-Since']) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  const root = new Request(new URL('/', request.url), {method:request.method,headers});
  const response = await fromAssets(context, root);
  // Never redirect a dedicated layout to the root's broader document policy.
  if (response.status >= 300 && response.status < 400 && response.status !== 304) return pageNotFound(request);
  return response;
}

/** @param {Response} response @returns {boolean} */
function isFallback(response) {
  return response.status >= 300 && response.status < 400 && response.status !== 304 ||
    response.ok && /^text\/html(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '');
}

/**
 * Without a second 404.html Pages silently returns index.html on static misses.
 * Only run on the static fallback: file delivery, APIs, shortlinks and protocols
 * may legitimately respond with HTML or redirects and never pass through here.
 * Verify conditional hits with a HEAD, not by downloading the candidate twice.
 * @param {PageContext} context @returns {Promise<Response>}
 */
export async function serveStaticOr404(context) {
  const {request} = context;
  const response = await fromAssets(context, request);
  if (!isPageRead(request)) return response;
  if (isFallback(response)) return pageNotFound(request);
  if (response.status === 304) {
    const headers = new Headers(request.headers);
    for (const key of ['If-None-Match','If-Modified-Since','If-Match','If-Unmodified-Since','If-Range','Range']) headers.delete(key);
    const probe = await fromAssets(context, new Request(request.url, {method:'HEAD',headers}));
    if (!probe.ok || isFallback(probe)) return pageNotFound(request);
  }
  return response;
}

/**
 * The fallback is considered only after more specific Functions. Registered but
 * not yet migrated documents still go through Pages' own legacy asset handling.
 * @param {PageContext} context @returns {Promise<Response>}
 */
export async function handlePageFallback(context) {
  const route = resolvePageRoute(new URL(context.request.url).pathname);
  if (route) {
    if (route.kind === 'workspace') return servePageEntry(context, route);
    return fromAssets(context, context.request);
  }
  return serveStaticOr404(context);
}
