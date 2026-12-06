import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .find(([, body]) => body.includes('const __kvApp = Vue.createApp'))?.[1];
assert.ok(script, 'exercise the actual admin app');

function setup(folderPath = '', fail = false) {
  const requests = [];
  const toasts = [];
  let methods;
  runInNewContext(script, {
    window: {},
    Vue: { createApp(options) { methods = options.methods; return { mount() {} }; } },
    KVault: { errorMessage(body, fallback) { return body.error || fallback; } },
    async fetch(url, request) {
      requests.push([url, request.method, request.credentials, JSON.parse(request.body)]);
      return { ok: !fail, async json() { return fail ? { error: '写入失败' } : { success: true }; } };
    },
  });
  const dialog = {
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
  };
  const field = { focused: 0, focus() { this.focused += 1; } };
  const app = {
    ...methods,
    folderPath,
    folderCreate: { parent: '', name: '', error: '' },
    folders: [],
    expandedFolders: {},
    $refs: { folderCreateDialog: dialog, folderCreateName: field },
    $nextTick(fn) { fn(); },
    autoExpandAncestors() {},
    persistExpanded() {},
    selectFolder(path) { this.folderPath = path; },
    _syncTrack(fn) { return fn(); },
    showToast(...message) { toasts.push(message); },
    rememberFolderOp() {},
  };
  return { app, requests, toasts, dialog, field };
}

test('the settings-style native modal has a single editable name and focuses it blank', () => {
  const modal = html.match(/<dialog ref="folderCreateDialog"[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(modal);
  assert.match(modal, /aria-labelledby="folder-create-title"/);
  assert.match(modal, /class="cfg-group"/);
  assert.match(modal, /@submit\.prevent="submitCreateFolder"/);
  assert.match(modal, /id="folder-create-location"[^>]*>位置：\{\{ folderCreate\.parent/);
  assert.equal([...modal.matchAll(/<input\b/g)].length, 1);
  assert.match(modal, /for="folder-create-name"/);
  const { app, dialog, field } = setup('学习/资料');
  app.createFolder();
  assert.equal(dialog.open, true);
  assert.equal(field.focused, 1);
  assert.equal(app.folderCreate.parent, '学习/资料');
  assert.equal(app.folderCreate.name, '');
});

test('creating in root posts only the trimmed name', async () => {
  const { app, requests, dialog } = setup();
  app.createFolder();
  assert.equal(app.folderCreate.parent, '');
  app.folderCreate.name = '  直线专题  ';
  await app.submitCreateFolder();
  assert.equal(dialog.open, false);
  assert.deepEqual(requests, [['/api/manage/folders', 'POST', 'include', { path: '直线专题' }]]);
  assert.equal(app.folderPath, '直线专题');
  assert.equal(app.folders[0].name, '直线专题');
  await app.submitCreateFolder();
  assert.equal(requests.length, 1, 'closing before POST prevents a duplicate submit');
});

test('creating under a nested folder uses the original location shown in the dialog', async () => {
  const { app, requests } = setup('学习/物理');
  app.createFolder();
  app.folderPath = '其他';
  app.folderCreate.name = '复习资料';
  await app.submitCreateFolder();
  assert.equal(requests[0][3].path, '学习/物理/复习资料');
  assert.equal(app.folderPath, '学习/物理/复习资料');
});

test('blank, nested and traversal names are rejected inline without a request', async () => {
  const { app, dialog, requests, field } = setup('学习');
  app.createFolder();
  const names = ['', '   ', 'a/b', 'a\\b', '.', '..', 'a\0b'];
  for (const name of names) {
    app.folderCreate.name = name;
    await app.submitCreateFolder();
    assert.equal(dialog.open, true);
    assert.ok(app.folderCreate.error);
  }
  assert.equal(field.focused, names.length + 1);
  assert.deepEqual(requests, []);
});

test('cancelling leaves the backend untouched and reopening clears the draft', async () => {
  const { app, requests, dialog } = setup('学习');
  app.createFolder();
  app.folderCreate.name = 'a/b';
  await app.submitCreateFolder();
  app.closeFolderCreate();
  assert.equal(dialog.open, false);
  await app.submitCreateFolder();
  assert.deepEqual(requests, []);
  app.createFolder();
  assert.equal(app.folderCreate.name, '');
  assert.equal(app.folderCreate.error, '');
});

test('rename keeps the original general prompt and create rolls back the optimistic row on failure', async () => {
  const { app, requests, toasts } = setup('学习', true);
  let prompt;
  app.askPrompt = async (...args) => { prompt = args; return null; };
  await app.renameFolderAt('学习/旧目录');
  assert.deepEqual(prompt, ['重命名目录', '旧目录', '输入新的目录名称']);
  assert.deepEqual(requests, []);
  app.createFolder();
  app.folderCreate.name = '新目录';
  await app.submitCreateFolder();
  assert.equal(requests[0][3].path, '学习/新目录');
  assert.equal(app.folders.length, 0);
  assert.deepEqual(toasts.at(-1), ['写入失败', 'error']);
});
