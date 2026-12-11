// @ts-check
// Shared by Pages and the browser. Keys are literal paths, never module specifiers.
/**
 * @typedef {{kind:'workspace', id:'home'|'admin'|'upload', tab?:string} |
 *           {kind:'document', id:string, tab?:never}} PageLayout
 * @typedef {PageLayout & {pathname:string}} PageRoute
 */

/** @type {Map<string,PageLayout>} */
const routes = new Map();

/** @param {string} name @param {PageLayout} layout */
function register(name, layout) {
  const route = Object.freeze(layout);
  for (const path of ['/' + name, '/' + name + '.html']) routes.set(path, route);
}
register('index', {id:'home', kind:'workspace', tab:'home'});
routes.set('/', routes.get('/index'));
register('upload', {id:'upload', kind:'workspace'});
register('admin', {id:'admin', kind:'workspace', tab:'files'});
for (const section of ['files', 'shares', 'trash', 'transfers', 'system', 'storage', 'access']) {
  routes.set('/admin/' + section, Object.freeze({
    id: 'admin', kind: 'workspace', tab: ['system','storage','access'].includes(section) ? 'system' : section,
  }));
}
for (const name of [
  'login', 'share', 'show', 'promo', 'webdav', 'gallery',
  'collect', 'collect-admin', 'preview', 'vault', 'paste', 'index2',
]) register(name, {id:name, kind:'document'});

/**
 * Resolve an exact, same-origin URL pathname. A single trailing slash is a Pages
 * bookmark alias. Reject unknown, nested, mixed-case and encoded variants;
 * never turn input into a script URL. Query and fragment belong to the layout.
 * @param {string} pathname Already parsed by URL; caller owns the origin check.
 * @returns {PageRoute|null}
 */
export function resolvePageRoute(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname.includes('//')) return null;
  const key = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const route = routes.get(key);
  return route ? { ...route, pathname } : null;
}
