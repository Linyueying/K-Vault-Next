// @ts-check
/** @param {URL} [url] @returns {{files:boolean, upload:boolean}} */
export function readRoute(url=new URL(location.href)) {
  const files=url.searchParams.get('view')==='files';
  return {files,upload:files&&url.searchParams.get('upload')==='1'};
}

/** @param {string} href @returns {string|null} */
export function localRoute(href) {
  if(!href||href.startsWith('#'))return null;
  let url;
  try {url=new URL(href,location.href);} catch {return null;}
  if(url.origin!==location.origin)return null;
  if(url.pathname!=='/'&&url.pathname!=='/index.html'&&url.pathname!=='/index')return null;
  return '/'+url.search+url.hash;
}
