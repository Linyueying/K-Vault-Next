// @ts-check
/** @typedef {'home'|'files'|'settings'|'uploads'} WorkspaceView */
/** @typedef {{view: WorkspaceView, url: URL, params: URLSearchParams}} WorkspaceRoute */

/** @type {Set<string>} */
const views = new Set(['home', 'files', 'settings', 'uploads']);
const workspacePaths = new Set(['/', '/index.html', '/index']);
const legacyPaths = { home: '/', files: '/admin/files', settings: '/admin/settings', uploads: '/upload' };

/**
 * The root workbench has an opt-in query router until the original routes are cut over.
 * @param {URL|string} source
 * @returns {WorkspaceRoute}
 */
export function readWorkspaceRoute(source) {
  const url = new URL(source);
  const params = new URLSearchParams(url.search);
  const candidate = params.get('view');
  const view = /** @type {WorkspaceView} */ (views.has(candidate) ? candidate : 'home');
  params.delete('view');
  return { view, url, params };
}

/**
 * @param {WorkspaceView} view
 * @param {URLSearchParams} [params]
 * @param {string} [hash]
 * @returns {string}
 */
export function workspaceHref(view, params, hash = '') {
  const query = new URLSearchParams(params);
  query.delete('view');
  if (view !== 'home') query.set('view', view);
  return '/' + (query.size ? '?' + query : '') + (hash.startsWith('#') ? hash : '');
}

/** @param {WorkspaceRoute} route @returns {string} */
export function legacyHref(route) {
  return legacyPaths[route.view] + (route.params.size ? '?' + route.params : '') + route.url.hash;
}

/**
 * Return only a same-origin workspace location. Ignore absolute, cyclic or unrelated
 * public input rather than turning a promo URL into a general redirect broker.
 * @param {string|null} value
 * @param {string} origin
 * @returns {string}
 */
export function workspaceReturn(value, origin) {
  if (!value || value[0] !== '/' || value[1] === '/' || value.includes('\\')) return '/';
  try {
    const url = new URL(value, origin);
    if (url.origin === origin && workspacePaths.has(url.pathname)) {
      return '/' + url.search + url.hash;
    }
  } catch { /* Malformed tracking link. */ }
  return '/';
}

/** @param {string} origin @param {string|null} from @returns {string} */
export function workspaceLogin(origin, from) {
  return '/login.html?redirect=' + encodeURIComponent(workspaceReturn(from, origin));
}
