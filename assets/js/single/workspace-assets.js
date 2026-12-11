// @ts-check
// A given classic script (notably the transfer registry) may execute only once per document.
const scripts = new Map();
const styles = new Map();
let active = '';
// Original cascade: vendor base → shared tokens → view sheets → shared control overrides.
const cascade = ['all.min.css','glass.css','design-system.css','theme.css','transfer-console.css','passkey.css',
  'index.css','airdrop.css','quick-look.css','admin.css','product-controls.css','home.css','workspace.css'];
/** @param {string} href @returns {number} Original stylesheet precedence, independent of load order. */
export function styleRank(href) { return cascade.indexOf(href.split('?')[0].split('/').pop()); }
/** @param {string} src @returns {string} Same-origin resource identity, independent of cache-busting query. */
function key(src) {
  const url = new URL(src, document.baseURI);
  if (url.origin !== location.origin || !url.pathname.startsWith('/assets/')) throw Error('无效工作区资源');
  return url.pathname;
}
/** @param {string} src @returns {Promise<void>} Ordered classic scripts start downloading together. */
export function loadScript(src) {
  const id = key(src);
  if (scripts.has(id)) return scripts.get(id);
  const script = document.createElement('script');
  script.async = false;
  script.src = src;
  const ready = new Promise((resolve, reject) => {
    script.onload = () => resolve();
    script.onerror = () => { scripts.delete(id); script.remove(); reject(Error('无法加载工作区脚本')); };
  });
  scripts.set(id, ready);
  document.head.append(script);
  return ready;
}
/** @param {any} item @returns {void} */
function applyStyle(item) {
  item.link.media = !item.views.size || item.views.has(active) ? 'all' : 'not all';
}
/** @param {string} view @returns {void} Keep previous view overrides out of this view's CSS cascade. */
export function setViewStyles(view) {
  active = view;
  for (const item of styles.values()) applyStyle(item);
}
/** @param {string} href @param {string} [view] @returns {Promise<void>} Styles stay cached across tabs. */
export function loadStyle(href, view) {
  const id = key(href);
  const known = styles.get(id);
  if (known) {
    if (view && !known.global) known.views.add(view);
    else if (!view) { known.global = true; known.views.clear(); }
    applyStyle(known); return known.ready;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet'; link.href = href;
  const rank = styleRank(id);
  link.dataset.workspaceOrder = String(rank);
  if (view) link.dataset.workspaceStyle = view;
  const ready = new Promise((resolve, reject) => {
    link.onload = () => resolve();
    link.onerror = () => { styles.delete(id); link.remove(); reject(Error('无法加载工作区样式')); };
  });
  const item = { link, views: new Set(view ? [view] : []), global: !view, ready };
  styles.set(id,item); applyStyle(item);
  const later = [...document.head.querySelectorAll('link[data-workspace-order]')]
    .find(el => Number(el.getAttribute('data-workspace-order')) > rank);
  document.head.insertBefore(link, later || null);
  return ready;
}
