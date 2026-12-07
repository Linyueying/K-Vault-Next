import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const html = read('admin.html');
const source = read('assets/js/admin-upload-ui.js');
const wait = () => new Promise(resolve => setImmediate(resolve));
const file = (name, size = 50) => ({ name, size });

function setup(opts = {}) {
  const writes = [], refreshes = [];
  let pickerClicks = 0, reads = 0, focused = 0;
  const doc = { querySelector() { return dialog.open || opts.otherDialog ? {} : null; } };
  const uploader = {
    getOptions(context) {
      reads += 1;
      return opts.getOptions?.(context) ?? Promise.resolve([
        { id: 'telegram', label: 'Telegram', maxBytes: 100 },
        { id: 'r2', label: 'R2', maxBytes: 1000 },
      ]);
    },
    upload(item, args) {
      writes.push([item, args]);
      return opts.upload?.(item, args) ?? Promise.resolve({ name: item.name, size: item.size });
    },
  };
  const window = { KVaultUploadEngine: { createAdminFilesUploader: () => uploader } };
  runInNewContext(source, { window, document: doc, AbortController });
  const mixin = window.KVaultAdminUpload;
  const dialog = {
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; app.resetAdminUpload(); },
  };
  const app = {
    ...mixin.data(), ...mixin.methods,
    openMenu: null,
    showFileOperationDialog(modal) { modal.showModal(); },
    closeFileOperationDialog(modal) { modal.close(); },
    fileOperationDialogClosing() { return false; },
    toggleCfgPicker(key) { this.openMenu = this.openMenu === key ? null : key; },
    activeSection: 'files', folderPath: '/学习/物理/', drag: { ids: [], folderPath: '' },
    normalizeFolderPath(path) { return path.split('/').filter(Boolean).join('/'); },
    loadList(request) { refreshes.push(request.silent); },
    $nextTick(fn) { fn(); },
    $refs: {
      adminUploadDialog: dialog,
      adminUploadInput: { click() { pickerClicks += 1; } },
      adminUploadQueue: { focus() { focused += 1; } },
    },
  };
  for (const [name, fn] of Object.entries(mixin.computed)) {
    Object.defineProperty(app, name, { get: fn.bind(app) });
  }
  return { app, dialog, writes, refreshes, get reads() { return reads; },
    get pickerClicks() { return pickerClicks; }, get focused() { return focused; } };
}

function dragEvent(type, transfer, relatedTarget = null) {
  return {
    type,
    dataTransfer: transfer,
    relatedTarget,
    prevented: false, stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
}

test('admin toolbar opens a native settings modal with explicit storage/file UI, not a link', () => {
  assert.match(html, /<button class="tool-btn tool-ghost-btn file-upload-trigger"[\s\S]*?@click="openAdminUpload\(\)"/);
  assert.match(html, /<dialog ref="adminUploadDialog"[\s\S]*?aria-describedby="admin-upload-location"/);
  assert.match(html, /<form class="admin-upload-form" @submit\.prevent="startAdminUpload">/);
  assert.match(html, /目标目录：\{\{ adminUpload\.folderPath \|\| '根目录' \}\}/);
  assert.match(html, /type="file" multiple hidden @change="onAdminUploadPicked"/);
  const modal = html.split('<dialog ref="adminUploadDialog"')[1].split('</dialog>')[0];
  assert.doesNotMatch(modal, /<select\b/);
  assert.match(modal, /id="admin-upload-node" type="button" class="cfg-picker-val"/);
  assert.match(modal, /class="cfg-popover__opt"[\s\S]*?role="option"[\s\S]*?class="cfg-popover__check"/);
  assert.match(html, /<progress v-if="item.state === 'uploading'" class="kv-transfer-progress"/);
  assert.match(html, /<script src="\/assets\/js\/upload-engine\.js"><\/script>[\s\S]*?admin-upload-ui\.js/);
  assert.match(html, /mixins: \[window\.KVaultCollectAdmin, window\.KVaultAdminUpload\]/);
});

test('opening/picking never writes, validates node limits and keeps the original destination', async () => {
  const h = setup();
  h.app.openAdminUpload();
  assert.equal(h.dialog.open, true);
  assert.equal(h.app.adminUpload.folderPath, '学习/物理');
  assert.equal(h.app.adminUploadCanStart, false);
  h.app.folderPath = '切换了的目录';
  await wait();
  assert.equal(h.reads, 1);
  h.app.chooseAdminUploadFiles();
  assert.equal(h.pickerClicks, 1);
  const input = { files: [file('a.txt', 200), file('空文件', 0)], value: 'a.txt' };
  h.app.onAdminUploadPicked({ currentTarget: input });
  assert.equal(input.value, '');
  assert.equal(h.app.adminUploadStatus(h.app.adminUpload.files[0]), '超出单文件上限');
  assert.equal(h.app.adminUploadStatus(h.app.adminUpload.files[1]), '空文件无法上传');
  h.app.removeAdminUploadFile(h.app.adminUpload.files[1]);
  assert.equal(h.app.adminUploadCanStart, false);
  h.app.toggleAdminUploadStorage();
  h.app.pickAdminUploadStorage('r2');
  assert.equal(h.app.adminUploadCanStart, true);
  assert.equal(h.writes.length, 0);
  await h.app.startAdminUpload();
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0][1].folderPath, '学习/物理');
  assert.equal(h.writes[0][1].storage, 'r2');
  assert.equal(h.app.adminUploadResult, '上传成功 1 / 1 个文件');
  assert.equal(h.focused, 1);
  assert.deepEqual(h.refreshes, [], 'never refresh a different destination');
});

test('file drag is copy only on the Files tab and does not intercept internal moves or links', async () => {
  const { app, dialog, writes } = setup();
  const files = { types: ['Files'], files: [file('拖入.png')] };
  const links = { types: ['text/uri-list', 'text/plain'], files: [] };
  const ordinary = dragEvent('dragover', links);
  app.onAdminUploadPageDrag(ordinary);
  assert.equal(ordinary.prevented, false);
  app.drag.ids = ['internal.txt'];
  const move = dragEvent('drop', files);
  app.onAdminUploadPageDrag(move);
  assert.equal(move.stopped, false);
  app.drag.ids = [];
  app.drag.folderPath = '内部资料';
  const folderMove = dragEvent('drop', files);
  app.onAdminUploadPageDrag(folderMove);
  assert.equal(folderMove.stopped, false);
  app.drag.folderPath = '';
  app.activeSection = 'shares';
  const otherTab = dragEvent('drop', files);
  app.onAdminUploadPageDrag(otherTab);
  assert.equal(otherTab.prevented, false);
  app.activeSection = 'files';
  const enter = dragEvent('dragenter', files);
  app.onAdminUploadPageDrag(enter);
  assert.equal(enter.prevented, true);
  assert.equal(files.dropEffect, 'copy');
  assert.equal(app.adminUpload.pageDrag, 1);
  app.onAdminUploadPageDrag(dragEvent('dragleave', files));
  assert.equal(app.adminUpload.pageDrag, 0);
  const drop = dragEvent('drop', files);
  app.onAdminUploadPageDrag(drop);
  assert.equal(drop.prevented, true);
  assert.equal(drop.stopped, true);
  assert.equal(dialog.open, true);
  assert.equal(app.adminUpload.folderPath, '学习/物理');
  assert.equal(app.adminUpload.files[0].file.name, '拖入.png');
  assert.equal(writes.length, 0);
  await wait();
});

test('mixed files and folders skip folders, and a second drop lists files without starting', async () => {
  const { app, writes } = setup();
  const regular = file('文件.txt');
  const fakeFolder = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }),
    getAsFile: () => assert.fail('do not treat directories as files') };
  const nativeFile = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }), getAsFile: () => regular };
  const first = dragEvent('drop', { types: ['Files'], items: [fakeFolder, nativeFile] });
  app.onAdminUploadPageDrag(first);
  assert.equal(app.adminUpload.files.length, 1);
  assert.match(app.adminUpload.fileNotice, /文件夹/);
  const second = dragEvent('drop', { types: ['Files'], files: [file('新文件.txt')] });
  app.onAdminUploadPageDrag(second);
  assert.equal(second.prevented, false, 'open native dialog owns its own file drags');
  app.onAdminUploadModalDrag(second);
  assert.equal(app.adminUpload.files.length, 2);
  assert.equal(writes.length, 0);
  await wait();
});

test('while bytes are sent, bar cannot claim completion without the stored receipt', async () => {
  let ack, event;
  const h = setup({ upload(item, args) {
    return new Promise(resolve => { ack = resolve; event = args.onProgress; });
  } });
  h.app.openAdminUpload([file('进度.txt')]);
  await wait();
  const task = h.app.startAdminUpload();
  assert.equal(h.app.adminUpload.busy, true);
  const row = h.app.adminUpload.files[0];
  assert.equal(row.state, 'uploading');
  event({ bytes: 22, percent: 44, phase: 'uploading' });
  assert.equal(row.bytes, 22);
  assert.equal(row.percent, 44);
  event({ bytes: 54, percent: 100, phase: 'processing' });
  assert.equal(row.bytes, 50);
  assert.ok(row.percent < 100);
  assert.equal(h.app.adminUploadStatus(row), '正在确认…');
  h.app.closeAdminUpload();
  assert.equal(h.dialog.open, true, 'closing a running batch is not silent cancellation');
  ack({ name: '进度.txt' });
  await task;
  assert.equal(row.state, 'done');
  assert.equal(row.percent, 100);
  assert.deepEqual(h.refreshes, [true]);
});

test('stop queue cancels active work, avoids further writes and permits explicit retry', async () => {
  let transfer = 0;
  const h = setup({ upload(item, args) {
    if (++transfer > 1) return Promise.resolve({ name: item.name });
    return new Promise((resolve, reject) => args.signal.addEventListener('abort',
      () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))));
  } });
  h.app.openAdminUpload([file('需要重试.txt'), file('尚未上传.txt')]);
  await wait();
  const task = h.app.startAdminUpload();
  h.app.cancelAdminUploadBatch();
  assert.equal(h.writes[0][1].signal.aborted, true);
  assert.equal(h.app.adminUpload.files[0].cancelling, true);
  await task;
  const [first, second] = h.app.adminUpload.files;
  assert.equal(first.state, 'cancelled');
  assert.equal(second.state, 'cancelled');
  assert.equal(h.writes.length, 1);
  await h.app.retryAdminUpload(first);
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1][1].folderPath, h.writes[0][1].folderPath);
  assert.equal(first.state, 'done');
  assert.equal(second.state, 'cancelled');
});

test('ambiguous acknowledgement prompts checking the destination, never offers retry', async () => {
  const h = setup({ upload() {
    throw Object.assign(new Error('uncertain'), { outcomeUnknown: true, retryable: false });
  } });
  h.app.openAdminUpload([file('回执.txt')]);
  await wait();
  await h.app.startAdminUpload();
  const row = h.app.adminUpload.files[0];
  assert.equal(row.state, 'unknown');
  assert.equal(row.retryable, false);
  assert.match(row.note, /避免重复/);
  await h.app.retryAdminUpload(row);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.refreshes, [true]);
});

test('stale storage reads after cancel cannot enable writes in a reopened dialog', async () => {
  let stale;
  const h = setup({ getOptions(context) {
    if (!stale) return new Promise(resolve => { stale = { resolve, signal: context.signal }; });
    return Promise.resolve([]);
  } });
  h.app.openAdminUpload();
  h.app.closeAdminUpload();
  assert.equal(stale.signal.aborted, true);
  h.app.openAdminUpload([file('留在列表.txt')]);
  stale.resolve([{ id: 'r2', label: 'R2', maxBytes: 100 }]);
  await wait();
  assert.equal(h.app.adminUpload.targets.length, 0);
  assert.equal(h.app.adminUploadCanStart, false);
  assert.equal(h.writes.length, 0);
});

test('storage picker guards invalid/locked selections and dismisses before the upload dialog', async () => {
  const h = setup();
  h.app.openAdminUpload();
  h.app.toggleAdminUploadStorage();
  assert.equal(h.app.openMenu, null, 'disabled until storage arrives');
  await wait();
  h.app.toggleAdminUploadStorage();
  assert.equal(h.app.openMenu, 'picker:adminUploadStorage');
  h.app.pickAdminUploadStorage('missing');
  assert.equal(h.app.adminUpload.storage, 'telegram');
  h.app.cancelAdminUploadDialog();
  assert.equal(h.app.openMenu, null);
  assert.equal(h.dialog.open, true);
  h.app.adminUpload.started = true;
  h.app.toggleAdminUploadStorage();
  h.app.pickAdminUploadStorage('r2');
  assert.equal(h.app.openMenu, null);
  assert.equal(h.app.adminUpload.storage, 'telegram');
  h.app.cancelAdminUploadDialog();
  assert.equal(h.dialog.open, false);
});
