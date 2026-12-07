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
  let methods, computed;
  runInNewContext(script, {
    window: {},
    Vue: { createApp(options) { methods = options.methods; computed = options.computed; return { mount() {} }; } },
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
  const field = { focused: 0, focus() { this.focused += 1; }, select() { this.selected = true; } };
  const app = {
    ...methods,
    folderPath,
    folderCreate: { parent: '', name: '', error: '' },
    folders: [],
    expandedFolders: {},
    $refs: { folderCreateDialog: dialog, folderCreateName: field },
    $nextTick(fn) { fn(); },
    moveBusy: false, moveFiles: [], moveFolderSources: [], folderLoading: false, folderLoadError: '',
    clearSelection() {}, async refresh() {},
    autoExpandAncestors() {},
    persistExpanded() {},
    selectFolder(path) { this.folderPath = path; },
    _syncTrack(fn) { return fn(); },
    showToast(...message) { toasts.push(message); },
    rememberFolderOp() {},
  };
  app.$refs.movePickerDialog = { ...dialog };
  for (const name of ['moveFolderIndex', 'moveOptions', 'moveBlockReason', 'moveCrumbs']) {
    Object.defineProperty(app, name, { get() { return computed[name].call(app); } });
  }
  return { app, requests, toasts, dialog, field };
}

test('the settings-style native modal has a single editable name and focuses it blank', () => {
  const modal = html.match(/<dialog ref="folderCreateDialog"[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(modal);
  assert.match(modal, /aria-labelledby="folder-create-title"/);
  assert.doesNotMatch(modal, /class="cfg-group"/, 'a single name has no separate card');
  assert.match(modal, /class="cfg-row folder-create-field"/);
  assert.match(modal, /class="cfg-row__ctrl"/);
  assert.match(modal, /class="cfg-input"/);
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

test('create rolls back its optimistic addition on failure', async () => {
  const { app, requests, toasts } = setup('学习', true);
  app.createFolder();
  app.folderCreate.name = '新目录';
  await app.submitCreateFolder();
  assert.equal(requests[0][3].path, '学习/新目录');
  assert.equal(app.folders.length, 0);
  assert.deepEqual(toasts.at(-1), ['写入失败', 'error']);
});

test('rename shares the focused name editor and only allows a sibling name', async () => {
  const { app, dialog, field, requests } = setup();
  app.folders = [{ path: '学习/WebDav' }, { path: '学习/物理/实验' }];
  app.renameFolderAt('学习/WebDav');
  assert.equal(dialog.open, true);
  assert.equal(field.selected, true);
  assert.equal(app.folderCreate.name, 'WebDav');
  for (const name of ['WebDav', '物理', '../其他', 'a/b', '.']) {
    app.folderCreate.name = name;
    await app.submitCreateFolder();
    if (name !== 'WebDav') assert.ok(app.folderCreate.error);
  }
  assert.equal(requests.length, 0);
  app.folderCreate.name = '  Web  DAV  ';
  await app.submitCreateFolder();
  assert.deepEqual(requests[0], ['/api/manage/folders', 'PUT', 'include', { sourcePath: '学习/WebDav', targetPath: '学习/Web  DAV' }]);
  assert.equal(dialog.open, false);
});

test('move browses immediate children, including implicit parents, without writes', async () => {
  const { app, requests } = setup();
  app.folders = ['WebDav', 'WebDav/内部', '学习/数学/直线', '学习/物理', '学习册', 'constructor'].map(path => ({ path }));
  app.openMoveFolder('WebDav');
  const rows = () => Array.from(app.moveOptions, f => f.name);
  assert.deepEqual(rows().sort(), ['constructor', '学习', '学习册'].sort());
  assert.match(app.moveBlockReason, /已在此处/);
  await app.confirmMove();
  app.browseMoveTarget('WebDav/内部');
  assert.equal(app.moveTarget, '');
  app.browseMoveTarget('学习');
  assert.deepEqual(rows().sort(), ['数学', '物理'].sort());
  app.moveSearch = '数';
  assert.deepEqual(rows(), ['数学']);
  app.browseMoveTarget('学习/数学');
  assert.equal(app.moveSearch, '');
  assert.deepEqual(rows(), ['直线']);
  assert.deepEqual(Array.from(app.moveCrumbs, f => f.name), ['根目录', '学习', '数学']);
  assert.equal(requests.length, 0);
  await app.confirmMove();
  assert.deepEqual(requests, [['/api/manage/folders', 'PUT', 'include', { sourcePath: 'WebDav', targetPath: '学习/数学/WebDav' }]]);
  assert.equal(app.$refs.movePickerDialog.open, false);
});

test('known name conflicts and unavailable directory inventory block writes', async () => {
  const { app, requests } = setup();
  app.folders = ['a/x', 'b/x', 'c', 'c/x/deep'].map(path => ({ path }));
  app.showMovePicker([], ['a/x', 'b/x'], '');
  assert.match(app.moveBlockReason, /同名/);
  await app.confirmMove();
  app.closeMovePicker();
  app.openMoveFolder('a/x');
  app.browseMoveTarget('c');
  assert.match(app.moveBlockReason, /同名/);
  await app.confirmMove();
  app.browseMoveTarget('');
  for (const flag of ['folderLoading', 'folderLoadError']) {
    app[flag] = true;
    await app.confirmMove();
    app[flag] = false;
  }
  assert.deepEqual(requests, []);
});

test('create-and-enter uses one local name and cannot move without a second explicit confirmation', async () => {
  const { app, requests } = setup();
  app.folders = [{ path: '资料' }, { path: '学习' }];
  app.openMoveFolder('资料');
  app.browseMoveTarget('学习');
  app.toggleMoveNew();
  for (const name of ['', '..', 'x/y', 'x\\y']) {
    app.newFolder = name;
    await app.createMoveDestination();
    assert.ok(app.moveNewError);
  }
  await app.confirmMove();
  assert.equal(requests.length, 0);
  app.newFolder = '数学';
  await app.createMoveDestination();
  assert.equal(app.moveTarget, '学习/数学');
  assert.deepEqual(requests, [['/api/manage/folders', 'POST', 'include', { path: '学习/数学' }]]);
  await app.confirmMove();
  assert.deepEqual(requests[1][3], { sourcePath: '资料', targetPath: '学习/数学/资料' });
});

test('mixed selection collapses descendants and a partial retry does not replay successful moves', async () => {
  const { app } = setup();
  app.folders = ['a', 'a/b', 'c', '目标'].map(path => ({ path }));
  app.showMovePicker([{ name: 'inside', metadata: { folderPath: 'a/b' } }], ['a', 'a/b', 'c'], '');
  app.browseMoveTarget('目标');
  assert.deepEqual(Array.from(app.moveFolderSources), ['a', 'c']);
  assert.equal(app.moveFiles.length, 0);
  let failed = false;
  const operations = [];
  app.moveFolderInto = async (source, parent) => {
    operations.push([source, parent]);
    if (!failed && source === 'c') { failed = true; throw new Error('offline'); }
    return true;
  };
  await app.confirmMove();
  assert.match(app.moveError, /已移动 1/);
  assert.deepEqual(Array.from(app.moveFolderSources), ['c']);
  await app.confirmMove();
  assert.deepEqual(operations, [['a', '目标'], ['c', '目标'], ['c', '目标']]);
});

function fakeDialogAnimation(dialog) {
  let finish;
  const attributes = new Set();
  const motion = { animationName: 'adminFileDialogOut' };
  Object.assign(dialog, {
    firstElementChild: { inert: false },
    setAttribute(name) { attributes.add(name); },
    removeAttribute(name) { attributes.delete(name); },
    getAnimations() { return attributes.has('data-file-dialog-closing') ? [motion] : []; },
  });
  return {
    start() { motion.finished = new Promise(resolve => { finish = resolve; }); },
    async complete() { finish(); await Promise.resolve(); },
  };
}

test('closing retains the modal and locks duplicate submissions until CSS exit completes', async () => {
  const { app, requests, dialog } = setup();
  const animation = fakeDialogAnimation(dialog);
  animation.start();
  app.createFolder();
  app.folderCreate.name = '资料';
  await app.submitCreateFolder();
  assert.equal(dialog.open, true);
  assert.equal(dialog.firstElementChild.inert, true);
  await app.submitCreateFolder();
  app.closeFolderCreate();
  assert.equal(requests.length, 1);
  await animation.complete();
  assert.equal(dialog.open, false);
  assert.equal(dialog.firstElementChild.inert, false);
});

test('an old exit cannot close a modal reopened after an external/native close', async () => {
  const { app, dialog } = setup();
  const animation = fakeDialogAnimation(dialog);
  animation.start();
  app.createFolder();
  app.closeFolderCreate();
  assert.equal(dialog.open, true);
  dialog.close();
  app.createFolder();
  await animation.complete();
  assert.equal(dialog.open, true);
  assert.equal(dialog.firstElementChild.inert, false);
});

test('reduced motion keeps immediate native close and avoids the exit lock', () => {
  const { app, dialog } = setup();
  fakeDialogAnimation(dialog);
  app._prefersReducedMotion = () => true;
  app.createFolder();
  app.closeFolderCreate();
  assert.equal(dialog.open, false);
  assert.equal(dialog.firstElementChild.inert, false);
});
