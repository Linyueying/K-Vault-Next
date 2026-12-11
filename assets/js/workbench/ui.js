// @ts-check
const paths={
  home:'M3 10 12 3l9 7v10H3z M9 20v-7h6v7',
  folder:'M3 7V5h6l2 3h10v11H3z',
  settings:'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4'
};

/** @param {string} name @returns {string} */
export function icon(name) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}
