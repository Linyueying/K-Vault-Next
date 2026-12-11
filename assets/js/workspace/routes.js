// @ts-check
/** @typedef {'home'|'files'|'settings'|'uploads'} WorkspaceView */
/** @typedef {{view: WorkspaceView, url: URL, params: URLSearchParams}} WorkspaceRoute */

/** @type {Set<string>} */
const views = new Set(['home', 'files', 'settings', 'uploads']);
const workspacePaths = new Set(['/', '/index.html', '/index']);
const legacyPaths = { home: '/', files: '/admin/files', settings: '/admin/system', uploads: '/upload' };

/**
 * Legacy document destinations are resolved locally without converting public
 * pages, static assets or API endpoints into workspace routes.
 * @param {string} path
 * @returns {{view: WorkspaceView, section?: 'files'|'shares'|'trash'|'transfers'}|null}
 */
export function legacyDocument(path) {
  const pathname = path.replace(/\/+$/, '');
  if (pathname === '/upload' || pathname === '/upload.html') return { view: 'uploads' };
  if (pathname === '/admin' || pathname === '/admin.html') return { view: 'files', section: 'files' };
  if (!pathname.startsWith('/admin/')) return null;
  let segment;
  try { segment = decodeURIComponent(pathname.split('/').pop() || ''); }
  catch { return null; }
  if (/\.[a-z0-9]+$/i.test(segment)) return null;
  if (segment === 'system' || segment === 'settings' || segment === 'storage' || segment === 'access') return { view: 'settings' };
  if (segment === 'shares' || segment === 'trash' || segment === 'transfers') return { view: 'files', section: segment };
  return { view: 'files', section: 'files' };
}

/**
 * @param {URL|string} source
 * @returns {WorkspaceRoute}
 */
export function readWorkspaceRoute(source) {
  const url = new URL(source);
  const params = new URLSearchParams(url.search);
  const legacy = legacyDocument(url.pathname);
  const candidate = params.get('view');
  const view = legacy?.view || /** @type {WorkspaceView} */ (views.has(candidate) ? candidate : 'home');
  params.delete('view');
  if (legacy?.section) params.set('section', legacy.section);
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
  let path = legacyPaths[view];
  if (view === 'files') {
    const section = query.get('section');
    if (['shares', 'trash', 'transfers'].includes(section || '')) path = '/admin/' + section;
    query.delete('section');
  }
  return path + (query.size ? '?' + query : '') + (hash.startsWith('#') ? hash : '');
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
    if (url.origin === origin) {
      if (workspacePaths.has(url.pathname)) return '/' + url.search + url.hash;
      if (legacyDocument(url.pathname)) return url.pathname + url.search + url.hash;
    }
  } catch { /* Malformed tracking link. */ }
  return '/';
}

/** @param {string} origin @param {string|null} from @returns {string} */
export function workspaceLogin(origin, from) {
  return '/login.html?redirect=' + encodeURIComponent(workspaceReturn(from, origin));
}
