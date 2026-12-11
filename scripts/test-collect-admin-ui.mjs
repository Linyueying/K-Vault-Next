import { readPageSource } from './source-pages.mjs';
import { readAdminAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const read = path => path.endsWith('.html') ? readPageSource(path) : readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const code = read('assets/js/collect-admin.js');
const markup = read('admin.html');
const appSource = readAdminAppSource(markup);

function fixture(response, target = 'https://vault.test/admin/shares?tab=collect') {
  const u = new URL(target), calls = [], messages = [];
  const globals = {
    window: { location: u }, location: u, URL, URLSearchParams,
    KVault: {
      errorMessage: (payload, fallback) => payload?.error?.message || payload?.error || fallback,
      copy: async () => true,
    },
    fetch: async (path, init) => {
      const call = { path, init, payload: init.body ? JSON.parse(init.body) : null };
      calls.push(call); return response(call);
    },
  };
  runInNewContext(code, globals);
  const mixin = globals.window.KVaultCollectAdmin;
  const app = Object.assign(mixin.data(), {
    activeSection: 'shares', shareTab: 'files', $refs: {},
    $nextTick: async callback => callback?.(),
    showToast: (...args) => messages.push(args),
    askConfirm: async () => true,
    switchShareTab: () => {},
  });
  for (const [name, fn] of Object.entries(mixin.methods)) app[name] = fn.bind(app);
  return { app, calls, messages, u };
}
const json = (data, status = 200) => Response.json(data, {status});
const same = value => JSON.parse(JSON.stringify(value));

test('embedded Vue tab uses the shared admin component styles, without an iframe', () => {
  const outerIndex = markup.indexOf('data-section="shares"');
  const panelIndex = markup.indexOf('id="share-panel-collect"');
  assert.ok(outerIndex !== -1 && panelIndex > outerIndex);
  assert.match(markup, /role="tab" data-share-tab="collect" aria-controls="share-panel-collect"/);
  assert.match(markup, /id="share-panel-collect"[^>]+role="tabpanel"[^>]+aria-labelledby="share-tab-collect"/);
  assert.match(appSource, /mixins:\s*\[[^\]]*\bwindow\.KVaultCollectAdmin\b/);
  assert.match(appSource, /action\('collect', '收文件链接'[^]*?this\.openCollectFolder\(item\.path\)/);
  assert.match(appSource, /addEventListener\('pagehide', this\.clearCollectSecret\)/);
  assert.doesNotMatch(markup.slice(outerIndex, markup.indexOf('<!-- ===== 隔空投送 ===== -->', outerIndex)), /<iframe\b/);
  assert.doesNotMatch(code, /\binnerHTML\b|localStorage|sessionStorage/);
});

test('legacy entry preserves folder selection with a fixed same-origin destination', () => {
  const folder = '课程/班级 +&? #';
  const link = new URL('https://vault.test/collect-admin.html');
  link.searchParams.set('folder', folder);
  link.searchParams.set('redirect', 'https://outside.test/');
  link.hash = 'do-not-copy';
  let redirected;
  runInNewContext(read('assets/js/collect-admin-redirect.js'), {
    URL, URLSearchParams, location: {origin: link.origin, search: link.search, replace: path => { redirected = path; }},
  });
  const actual = new URL(redirected, link.origin);
  assert.equal(actual.origin, link.origin);
  assert.equal(actual.pathname, '/admin/shares');
  assert.deepEqual(Array.from(actual.searchParams), [['tab', 'collect'], ['folder', folder]]);
  assert.equal(actual.hash, '');
  assert.match(read('collect-admin.html'), /href="\/admin\/shares\?tab=collect"/);
});

test('new subpanel loads only after authentication, loads once, and paginates without repeating rows', async () => {
  const { app, calls } = fixture(({path}) => json({
    links: path.endsWith('=0') ? [{id:'first'},{id:'second'}] : [{id:'second'},{id:'third'}],
    hasMore: path.endsWith('=0'), defaultStorage:'r2', storages:{r2:true},
  }), 'https://vault.test/admin/shares?tab=collect&folder=%E8%AF%BE%E7%A8%8B%2FA');
  app.readCollectShareRoute();
  await app.refreshCollectPanel();
  assert.equal(calls.length, 0);
  assert.equal(app.collectAdmin.draft.folderPath,'课程/A');
  assert.equal(app.collectAdmin.formOpen,true);
  app.collectAdmin.authReady = true;
  app.activateCollectPanel(); app.activateCollectPanel();
  await setImmediate();
  app.activateCollectPanel();
  assert.equal(calls.length, 1);
  assert.equal(app.collectAdmin.draft.storage, 'r2');
  await app.loadCollectLinks(true);
  assert.deepEqual(same(app.collectAdmin.links.map(l => l.id)), ['first','second','third']);
  assert.deepEqual(calls.map(c => c.path), ['/api/manage/collect?offset=0','/api/manage/collect?offset=2']);
});

test('create keeps the once-only secret in component state and navigates without leaking it', async () => {
  const title = '示例';
  const token = 'local-only-copied-guest-secret';
  const { app, calls, u } = fixture(({payload}) => payload?.action === 'create' ? json({url:'https://vault.test/collect#'+token}, 201) : json({links:[]}));
  app.readCollectShareRoute();
  app.collectAdmin.draft.title = title;
  await app.submitCollectLink();
  assert.equal(app.collectAdmin.secret, 'https://vault.test/collect#'+token);
  assert.deepEqual(calls[0].payload, {action:'create',title,folderPath:'',storage:'telegram',days:7,maxFiles:20,maxFileBytes:2147483648,maxTotalBytes:2147483648});
  assert.equal(calls[0].init.credentials,'same-origin');
  assert.equal(calls[0].init.headers['Content-Type'],'application/json');
  u.searchParams.set('tab','bundles');
  app.readCollectShareRoute();
  assert.equal(app.collectAdmin.secret, '');
  assert.equal(app.shareTab, 'bundles');
});

test('stale inbox results do not replace the current inbox; 401 clears private contents and preserves return path', async () => {
  let finishOld;
  const old = new Promise(resolve => { finishOld = resolve; });
  const { app, u } = fixture(({payload}) => {
    if (payload?.id === 'old') return old;
    if (payload?.id === 'fresh') return json({entries:[{id:'correct'}]});
    return json({error:'expired'},401);
  }, 'https://vault.test/admin/shares?tab=collect&folder=Folder');
  const a = app.openCollectInbox({id:'old',title:'Old'});
  await app.openCollectInbox({id:'fresh',title:'Fresh'});
  finishOld(json({entries:[{id:'stale'}]}));
  await a;
  assert.equal(app.collectAdmin.inbox.id,'fresh');
  assert.equal(app.collectAdmin.entries[0].id,'correct');
  app.collectAdmin.secret='old secret';
  app.collectAdmin.links=[{id:'private'}];
  await app.loadCollectLinks();
  assert.equal(app.collectAdmin.loginRequired,true);
  assert.equal(app.collectAdmin.secret,'');
  assert.equal(app.collectAdmin.inbox,null);
  assert.equal(app.collectAdmin.links.length,0);
  assert.equal(new URL(app.collectAdmin.loginHref,u.origin).searchParams.get('redirect'),u.pathname+u.search);
});
