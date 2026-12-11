// @ts-check
// Ordered bootstrap prerequisites, also consumed by the source-only checks.
export const workspaceBootScripts = [
  '/assets/vendor/vue.global.prod.min.js',
  '/assets/js/theme.js?v=20260305',
  '/assets/js/transfer-center.js',
];

/** @type {Map<string,Promise<void>>} */
const pending = new Map();

/**
 * Dedupe per document, preserve order by awaiting callers, release failed loads
 * for explicit retry. Caller supplies only static repository asset URLs.
 * @param {string} url
 * @param {'style'|'classic'} kind
 * @returns {Promise<void>}
 */
function load(url, kind) {
  const key = kind + ':' + new URL(url, document.baseURI).pathname;
  if (pending.has(key)) return pending.get(key);
  const node = kind === 'style' ? document.createElement('link') : document.createElement('script');
  if (node instanceof HTMLLinkElement) {
    node.rel = 'stylesheet';
    node.href = url;
  } else if (node instanceof HTMLScriptElement) {
    node.src = url;
    node.async = false;
  }
  const task = new Promise((resolve, reject) => {
    node.addEventListener('load', () => resolve(undefined), { once: true });
    node.addEventListener('error', () => {
      pending.delete(key);
      node.remove();
      reject(new Error('ASSET_UNAVAILABLE'));
    }, { once: true });
    document.head.append(node);
  });
  /** @type {Promise<void>} */ const result = task.then(() => {});
  pending.set(key, result);
  return result;
}

/** @param {string} url @returns {Promise<void>} */
export function loadStyle(url) { return load(url, 'style'); }
/** @param {string} url @returns {Promise<void>} */
export function loadClassic(url) { return load(url, 'classic'); }
