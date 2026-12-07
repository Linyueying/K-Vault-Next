import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .find(([, body]) => body.includes('const __kvApp = Vue.createApp'))?.[1];
assert.ok(script);
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  let component;
  const requests = [];
  const location = { origin: 'https://vault.test', pathname: '/admin/files', search: '?q=test' };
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
    localStorage: { getItem() { return null; } },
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
  for (const prop of ['fileWorkspaceLoading', 'fileWorkspaceInitialLoading', 'fileWorkspaceError', 'visibleFileEntries']) {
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
