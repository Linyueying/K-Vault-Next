// @ts-check
const paths = {
  home:'M3 10 12 3l9 7v10H3z M9 20v-7h6v7', folder:'M3 7V5h6l2 3h10v11H3z',
  settings:'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  image:'M4 4h16v16H4z M4 16l4-4 4 4 3-3 5 5M15 8h1',
  video:'M3 6h12v12H3z M15 10l6-3v10l-6-3', audio:'M9 18V5l11-2v13M9 18a3 2 0 1 1-6 0 3 2 0 0 1 6 0m11-2a3 2 0 1 1-6 0 3 2 0 0 1 6 0',
  document:'M6 3h8l4 4v14H6z M14 3v5h4M9 12h6m-6 4h6', send:'m22 2-7 20-4-9-9-4z M22 2 11 13',
  shares:'m10 13 4-4m-5 7-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0m0 0 4-4a3.5 3.5 0 0 1 5 5l-4 4a3.5 3.5 0 0 1-5 0',
  vault:'M5 10h14v11H5z M8 10V6a4 4 0 0 1 8 0v4m-4 4v3',
  connect:'M9 7V3m6 4V3M6 7h12v3a6 6 0 0 1-12 0zm6 9v5',
  add:'M12 4v16M4 12h16', search:'M15 15l5 5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
  arrow:'m9 6 6 6-6 6', more:'M5 12h.01m7 0h.01m7 0h.01',
  grid:'M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z',
  list:'M4 6h1m3 0h12M4 12h1m3 0h12M4 18h1m3 0h12',
  trash:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v6m4-6v6',
  upload:'M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4',
  sun:'M12 2v2m0 16v2M2 12h2m16 0h2m-3-7-1 1M5 19l1-1M5 5l1 1m12 12 1 1m-2-6a5 5 0 1 0-10 0 5 5 0 1 0 10 0'
};

/** @param {string} name @returns {string} */
export function icon(name) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name] || paths.document}"/></svg>`;
}

/** @param {unknown} v @returns {string} */
export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/** @param {string} name @param {string} [folder] @param {string} [attr] @returns {string} */
export function uploadButton(name, folder='', attr='') {
  return `<button type="button" class="wb-btn wb-primary" data-action="pick" data-folder="${esc(folder)}" ${attr}>${icon('add')}${esc(name)}</button>`;
}

/** @param {string} [query] @returns {string} */
export function searchForm(query='') {
  return `<form class="wb-search" role="search">${icon('search')}<input name="q" type="search" autocomplete="off" value="${esc(query)}" aria-label="搜索全盘文件" placeholder="搜索全盘文件"><button type="submit">搜索</button></form>`;
}

/** @param {Record<string,string>} [params] @returns {string} */
export function fileLink(params={}) {
  const query = new URLSearchParams(Object.entries(params).filter(([,v])=>v)).toString();
  return '#/files' + (query ? '?' + query : '');
}
