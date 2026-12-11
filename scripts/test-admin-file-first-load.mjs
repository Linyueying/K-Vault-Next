import { readAdminAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../assets/css/admin.css', import.meta.url), 'utf8');
const script = readAdminAppSource(html);
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(localStorage = { getItem() { return null; } }, path = '/admin/files') {
  let component;
  const requests = [];
  const location = { origin: 'https://vault.test', pathname: path, search: '?q=test' };
  function request(kind, query = '') {
    if (kind === 'status') return Promise.resolve({ json: async () => ({}) });
    return new Promise((resolve, reject) => requests.push({ kind, query, resolve, reject }));
  }
  function take(kind) {
    const index = requests.findIndex(entry => entry.kind === kind);
    assert.notEqual(index, -1, `missing ${kind} request`);
    return requests.splice(index, 1)[0];
  }
  function response(kind, body, status = 200) {
    take(kind).resolve({ status, ok: status >= 200 && status < 300, json: async () => body });
  }
  runInNewContext(script, {
    location,
    localStorage,
    window: { KVaultPasskey: { supported: () => false } },
    URLSearchParams,
    Vue: { createApp(options) { component = options; return { mount() {} }; } },
    KVault: { fetchJSON: url => request('files', new URL(url, location.origin).search) },
    fetch(url) {
      if (url.startsWith('/api/auth/check')) return request('auth');
      if (url.startsWith('/api/manage/folders')) return request('folders');
      if (url.startsWith('/api/status')) return request('status');
      throw Error('unexpected request: ' + url);
    },
  });
  const app = {
    ...component.data(), ...component.methods,
    collectAdmin: {}, checkD1Upgrade() {}, pruneExpanded() {},
    get pageEntries() { return [...this.folders, ...this.files]; },
    get selectedFiles() { return this.files.filter(file => file.selected); },
    get totalPages() { return 2; },
  };
  for (const prop of ['fileWorkspaceLoading', 'fileWorkspaceInitialLoading', 'fileWorkspaceError', 'visibleFileEntries', 'dockIndicatorIndex']) {
    Object.defineProperty(app, prop, { get: component.computed[prop].bind(app) });
  }
  return { app, requests, take, response, location };
}

const authenticated = { authRequired: true, authenticated: true };
const emptyFiles = { keys: [], after: null };
const emptyFolders = { folders: [] };

test('first paint shows only the loader through auth, pagination and both feeds', async () => {
  const { app, requests, take, response } = setup();
  const stage = html.match(/<div class="view-stage"[\s\S]*?<div class="pager"/)?.[0];
  assert.match(stage, /v-for="\(item, index\) in visibleFileEntries"/);
  assert.match(stage, /v-if="fileWorkspaceLoading"[\s\S]*?spinner-ring[\s\S]*?v-else-if="fileWorkspaceError"[\s\S]*?此文件夹为空/);
  assert.equal(app.fileWorkspaceLoading, true);
  const boot = app.initializeFileWorkspace();
  assert.deepEqual(requests.map(r => r.kind), ['auth']);
  response('auth', authenticated);
  await tick();
  response('folders', { folders: [{ path: '资料' }] });
  take('files').resolve({ keys: [{ name: '第一批' }], after: 'page2' });
  await tick();
  assert.equal(app.fileWorkspaceLoading, true);
  assert.equal(app.visibleFileEntries.length, 0, 'do not flash partial results while first load continues');
  const next = take('files');
  assert.ok(next.query.includes('after=page2'));
  next.resolve({ keys: [{ name: '第二批' }], after: null });
  await boot;
  assert.equal(app.fileWorkspaceLoading, false);
  assert.equal(app.visibleFileEntries.length, 3);
  assert.equal(app.fileWorkspaceError, '');
});

test('a genuine empty list appears only after both successful responses', async () => {
  const { app, take, response } = setup();
  const boot = app.initializeFileWorkspace();
  response('auth', authenticated);
  await tick();
  take('files').resolve(emptyFiles);
  await tick();
  assert.equal(app.fileWorkspaceLoading, true);
  response('folders', emptyFolders);
  await boot;
  assert.equal(app.fileWorkspaceLoading, false);
  assert.equal(app.visibleFileEntries.length, 0);
  assert.equal(app.fileWorkspaceError, '');
});

test('auth failure offers a retry that re-authenticates before requesting files', async () => {
  const { app, requests, response, take, location } = setup();
  const boot = app.initializeFileWorkspace();
  response('auth', { authRequired: true, authenticated: false }, 503);
  await boot;
  assert.equal(location.href, undefined, 'do not treat outage as signed out');
  assert.equal(app.fileWorkspaceLoading, false);
  assert.match(app.fileWorkspaceError, /认证检查失败/);
  assert.equal(requests.length, 0, 'auth failure must not fetch privileged listings');
  const retry = app.refresh();
  assert.equal(app.fileWorkspaceLoading, true);
  assert.deepEqual(requests.map(r => r.kind), ['auth']);
  response('auth', authenticated);
  await tick();
  take('files').resolve(emptyFiles);
  response('folders', emptyFolders);
  await retry;
  assert.equal(app.fileWorkspaceLoading, false);
  assert.equal(app.fileWorkspaceError, '');
});

test('valid signed-out response keeps the loader while redirecting', async () => {
  const { app, response, requests, location } = setup();
  const boot = app.initializeFileWorkspace();
  response('auth', { authRequired: true, authenticated: false });
  await boot;
  assert.equal(app.fileWorkspaceLoading, true);
  assert.equal(app.fileWorkspaceError, '');
  assert.equal(location.href, '/login.html?redirect=%2Fadmin%2Ffiles%3Fq%3Dtest');
  assert.equal(requests.length, 0);
});

test('a bad folders response shows an error with usable files, preserved during retry', async () => {
  const { app, take, response } = setup();
  const boot = app.initializeFileWorkspace();
  response('auth', authenticated);
  await tick();
  take('files').resolve({ keys: [{ name: '保留.txt' }], after: null });
  await tick();
  assert.equal(app.visibleFileEntries.length, 0);
  response('folders', { success: false, error: '索引不可用' });
  await boot;
  assert.equal(app.visibleFileEntries[0]?.name, '保留.txt');
  assert.match(app.fileWorkspaceError, /目录列表响应无效/);
  assert.equal(app.fileWorkspaceLoading, false);
  const retry = app.refresh();
  assert.equal(app.visibleFileEntries[0]?.name, '保留.txt');
  take('files').resolve({ keys: [{ name: '保留.txt' }], after: null });
  response('folders', emptyFolders);
  await retry;
  assert.equal(app.fileWorkspaceError, '');
});

test('latest silent request supersedes visible work and clears inherited loading state', async () => {
  const { app, take, response } = setup();
  app.fileWorkspaceAuth = 'ready';
  const visible = app.refresh();
  const oldFiles = take('files'), oldFolders = take('folders');
  const silent = Promise.all([app.loadList({ silent: true }), app.loadFolders({ silent: true })]);
  assert.equal(app.fileWorkspaceLoading, true);
  take('files').resolve({ keys: [{ name: '新记录' }], after: null });
  response('folders', emptyFolders);
  await silent;
  assert.equal(app.fileWorkspaceLoading, false);
  assert.equal(app.visibleFileEntries[0]?.name, '新记录');
  oldFiles.reject(new Error('stale failure'));
  oldFolders.resolve({ ok: true, json: async () => ({ folders: [{ path: '旧目录' }] }) });
  await visible;
  assert.equal(app.fileWorkspaceError, '');
  assert.equal(app.visibleFileEntries.length, 1);
  assert.equal(app.visibleFileEntries[0]?.name, '新记录');
});

test('the saved view is applied during data initialization, not after auth', async () => {
  let stored = 'list';
  const viewReads = [], writes = [];
  const { app, response, take } = setup({
    getItem(key) {
      if (key !== 'adminViewMode') return null;
      viewReads.push(stored);
      return stored;
    },
    setItem(key, mode) { writes.push([key, mode]); stored = mode; },
  });
  assert.equal(app.viewMode, 'list');
  assert.deepEqual(viewReads, ['list']);
  assert.deepEqual(writes, [], 'initial read must not rewrite the preference');
  const boot = app.initializeFileWorkspace();
  assert.equal(app.viewMode, 'list');
  // Another tab can update storage while this tab loads. Do not override this tab's initial layout.
  stored = 'grid';
  response('auth', authenticated);
  await tick();
  take('files').resolve(emptyFiles);
  response('folders', emptyFolders);
  await boot;
  assert.equal(app.viewMode, 'list');
  assert.deepEqual(viewReads, ['list']);

  let locked = 0;
  app.lockStageHeight = () => { locked++; };
  app.setView('grid', 'back');
  assert.equal(app.viewMode, 'grid');
  assert.equal(app.viewTransition, 'view-back');
  assert.deepEqual(writes, [['adminViewMode', 'grid']]);
  assert.equal(locked, 1);
  assert.equal(setup({ getItem: () => stored }).app.viewMode, 'grid');
});

test('unknown, missing and inaccessible view preferences default to grid', () => {
  assert.equal(setup({ getItem: () => 'column' }).app.viewMode, 'grid');
  assert.equal(setup().app.viewMode, 'grid');
  const denied = () => { throw new Error('storage blocked'); };
  const { app } = setup({ getItem: denied, setItem: denied });
  assert.equal(app.viewMode, 'grid');
  app.lockStageHeight = () => {};
  app.setView('list', 'forward');
  assert.equal(app.viewMode, 'list', 'storage failure must not block a manual view switch');
});

test('the dock renders its real starting section before the app mounts', () => {
  for (const [path, section, dock] of [
    ['/admin/files', 'files', 0], ['/admin/shares', 'shares', 1], ['/admin/system', 'system', 2],
    ['/admin/trash', 'trash', 0], ['/admin/transfers', 'transfers', 3], ['/admin/storage', 'system', 2],
    ['/admin.html', 'files', 0],
  ]) {
    const { app } = setup(undefined, path);
    assert.equal(app.activeSection, section);
    assert.equal(app.dockIndicatorIndex, dock);
    assert.equal(app.sectionFromPath(path), section);
  }
  assert.doesNotMatch(html + css, /#app:not\(\.is-booted\)\s+\.toolbar-card[^{}]*\{[^}]*animation\s*:/);
});

test('admin navigation is static on entry and bottom icons are inline', () => {
  assert.match(css, /\.admin-header-wrap\s+\.kv-header\s*\{animation:none\}/);
  assert.match(html, /<nav class="kv-nav"[^>]+data-kv-nav-no-intro/);
  const dock = html.match(/<nav class="dock kv-bottom-dock"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(dock);
  assert.doesNotMatch(dock, /<i\b|\bfa-/);
  assert.equal([...dock.matchAll(/<svg[^>]+aria-hidden="true"[^>]+focusable="false"/g)].length, 4);
});


test('upload destination only consumes an exact folder or file key', () => {
  const {app, location} = setup();
  assert.equal(app.readUploadResultLocation(), null);
  location.search = '?' + new URLSearchParams({folder:'资料/项目 + #'});
  assert.equal(app.readUploadResultLocation().folder, '资料/项目 + #');
  location.search = '?folder=';
  assert.equal(app.readUploadResultLocation().folder, '');
  location.search = '?folder=%2e%2e%2Fother';
  assert.equal(app.readUploadResultLocation(), null);
  location.search = '?' + new URLSearchParams({locate:'r2:中文+%2F.bin'});
  assert.equal(app.readUploadResultLocation().key, 'r2:中文+%2F.bin');
});

test('explicit result folder overrides old filters and does not persist a new preference', async () => {
  const preferences = {filter:'favorites', storage:'telegram', adminFolderPath:'旧目录'};
  const {app, location, take, response} = setup({getItem(key) { return preferences[key] ?? null; }});
  location.search = '?' + new URLSearchParams({folder:'资料/项目'});
  Object.defineProperty(app, 'folderTreeNodes', {get() { return this.folders; }});
  const boot = app.initializeFileWorkspace();
  response('auth', authenticated);
  await tick();
  response('folders', {folders:[{path:'资料/项目'}]});
  take('files').resolve(emptyFiles);
  await boot;
  assert.equal(app.folderPath, '资料/项目');
  assert.equal(app.filter, 'all');
  assert.equal(app.storage, 'all');
});
