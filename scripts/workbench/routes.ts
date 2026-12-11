export interface WorkbenchRoute {
  files: boolean;
  upload: boolean;
}

export function readRoute(url = new URL(location.href)): WorkbenchRoute {
  const files = url.searchParams.get('view') === 'files';
  return { files, upload: files && url.searchParams.get('upload') === '1' };
}

export function localRoute(href: string): string | null {
  if (!href || href.startsWith('#')) return null;
  let url: URL;
  try { url = new URL(href, location.href); } catch { return null; }
  if (url.origin !== location.origin || !['/', '/index.html', '/index'].includes(url.pathname)) return null;
  return '/' + url.search + url.hash;
}
