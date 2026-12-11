// @ts-check
/* 兼容旧管理入口；不要转发任意查询、哈希或站外地址。 */
(() => {
  'use strict';
  const next = new URL('/admin/shares?tab=collect', location.origin);
  const folder = new URLSearchParams(location.search).get('folder');
  if (folder !== null) next.searchParams.set('folder', folder.slice(0, 512));
  location.replace(next.pathname + next.search);
})();
