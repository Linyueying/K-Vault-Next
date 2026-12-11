// @ts-check
import {resolvePageRoute} from '../../assets/js/single/routes.js';
import {isPageRead, pageNotFound, servePageEntry} from '../utils/page-entry.js';

/**
 * Serve only registered admin documents; /admin/missing(.js) is not a router.
 * @param {import('../utils/page-entry.js').PageContext} context @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const route = resolvePageRoute(new URL(context.request.url).pathname);
  if (!isPageRead(context.request)) return context.next();
  return route?.id === 'admin' ? servePageEntry(context, route) : pageNotFound(context.request);
}
