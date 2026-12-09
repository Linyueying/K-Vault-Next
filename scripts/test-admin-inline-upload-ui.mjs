import { readAdminAppSource } from './test-utils.mjs';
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
  const window = { KVaultUploadEngine: { createAdminFilesUploader: () => uploader },
    KVaultTransferCenter: opts.center };
  runInNewContext(opts.source ?? source, { window, document: doc, AbortController });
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
    goSection(section) { this.activeSection = section; mixin.watch.activeSection.call(this, section); },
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
  assert.match(readAdminAppSource(html), /mixins: \[window\.KVaultCollectAdmin, window\.KVaultAdminUpload\]/);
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
  assert.equal(h.dialog.open, false, 'the dialog can close while the operation continues');
  assert.equal(h.app.adminUpload.files[0], row);
  assert.equal(h.writes[0][1].signal.aborted, false);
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

const KiB = 1024;
const r2 = { id: 'r2', label: 'R2', maxBytes: 64 * 1024 * KiB, directThreshold: 20 * 1024 * KiB };

function heldR2Batch() {
  const pending = new Map();
  const h = setup({
    getOptions: () => Promise.resolve([r2]),
    upload(item, args) {
      return new Promise((resolve, reject) => {
        pending.set(item.name, { resolve, reject, ...args });
        args.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
      });
    },
  });
  return { ...h, pending };
}

test('small R2 receipts overlap, but larger direct and multipart items run exclusively', async () => {
  const h = heldR2Batch();
  h.app.openAdminUpload([
    file('small-1',256*KiB), file('small-2',256*KiB), file('small-3',256*KiB),
    file('larger-direct',2*1024*KiB), file('multipart',24*1024*KiB), file('small-4',256*KiB),
  ]);
  await wait();
  const transfer = h.app.startAdminUpload();
  const writes = () => h.writes.map(([item]) => item.name);
  assert.deepEqual(writes(), ['small-1']);
  h.pending.get('small-1').onProgress({ bytes:256*KiB, percent:100, phase:'processing' });
  assert.equal(h.app.adminUploadStatus(h.app.adminUpload.files[0]),'正在确认…');
  assert.ok(h.app.adminUpload.files[0].percent < 100);
  await wait();
  assert.deepEqual(writes(),['small-1'],'a display-only byte estimate never opens a second body');
  h.pending.get('small-1').onProgress({ bytes:256*KiB, percent:100, phase:'processing', bodySent:true });
  await wait();
  assert.deepEqual(writes(), ['small-1', 'small-2']);
  h.pending.get('small-2').resolve();
  await wait();
  assert.deepEqual(writes(), ['small-1', 'small-2', 'small-3'], 'a free lane need not wait for the older receipt');
  h.pending.get('small-3').resolve();
  await wait();
  assert.equal(h.writes.length,3,'larger work cannot begin while a small receipt is pending');
  h.pending.get('small-1').resolve();
  await wait();
  assert.equal(writes().at(-1),'larger-direct');
  assert.equal(h.writes.length,4);
  h.pending.get('larger-direct').resolve();
  await wait();
  assert.equal(writes().at(-1),'multipart');
  assert.equal(h.writes.length,5);
  h.pending.get('multipart').resolve();
  await wait();
  assert.equal(writes().at(-1),'small-4');
  h.pending.get('small-4').resolve();
  await transfer;
  assert.equal(h.app.adminUploadResult, '上传成功 6 / 6 个文件');
  assert.deepEqual(h.refreshes, [true]);
  assert.ok(h.writes.every(([,args])=>args.folderPath==='学习/物理' && args.storage==='r2'));
});

test('cancelling one R2 row spares its sibling; stopping the queue aborts all that remain', async () => {
  const h = heldR2Batch();
  h.app.openAdminUpload(['one','two','three','four'].map(name=>file(name,256*KiB)));
  await wait();
  const running = h.app.startAdminUpload();
  h.pending.get('one').onProgress({ phase:'processing', bodySent:true });
  await wait();
  h.app.cancelAdminUploadFile(h.app.adminUpload.files[0]);
  await wait();
  assert.equal(h.pending.get('one').signal.aborted, true);
  assert.equal(h.pending.get('two').signal.aborted, false);
  assert.equal(h.pending.has('three'),false,'finishing a receipt must not start a third body over the second');
  h.pending.get('two').onProgress({ phase:'processing', bodySent:true });
  await wait();
  assert.ok(h.pending.has('three'));
  h.app.cancelAdminUploadBatch();
  await running;
  assert.equal(h.pending.get('two').signal.aborted, true);
  assert.equal(h.pending.get('three').signal.aborted, true);
  assert.equal(h.pending.has('four'), false, 'stop prevents the next queued write');
  assert.ok(h.app.adminUpload.files.every(item=>item.state==='cancelled' && item.retryable));
});

test('auth loss stops new R2 work without discarding an already issued sibling receipt', async () => {
  const h = heldR2Batch();
  h.app.openAdminUpload(['unauthorized','in-flight','queued'].map(name=>file(name,256*KiB)));
  await wait();
  const running = h.app.startAdminUpload();
  h.pending.get('unauthorized').onProgress({ phase:'processing', bodySent:true });
  await wait();
  h.pending.get('unauthorized').reject(Object.assign(new Error('401'),{ status:401 }));
  await wait();
  assert.equal(h.writes.length,2);
  assert.equal(h.pending.get('in-flight').signal.aborted,false);
  h.pending.get('in-flight').resolve();
  await running;
  assert.deepEqual(Array.from(h.app.adminUpload.files, row=>row.state),['failed','done','cancelled']);
  assert.equal(h.app.adminUpload.files[0].retryable,false);
  assert.equal(h.app.adminUpload.files[2].retryable,false);
  assert.match(h.app.adminUpload.files[2].note,/登录已失效/);
});

test('an unknown R2 result is not replayed while another lane continues', async () => {
  const h = heldR2Batch();
  h.app.openAdminUpload(['unknown','normal','last'].map(name=>file(name,256*KiB)));
  await wait();
  const running = h.app.startAdminUpload();
  h.pending.get('unknown').onProgress({ phase:'processing', bodySent:true });
  await wait();
  h.pending.get('unknown').reject(Object.assign(new Error('uncertain'),{ outcomeUnknown:true, retryable:false }));
  await wait();
  h.pending.get('normal').resolve();
  await wait();
  h.pending.get('last').resolve();
  await running;
  const row = h.app.adminUpload.files[0];
  assert.equal(row.state,'unknown');
  assert.equal(row.retryable,false);
  await h.app.retryAdminUpload(row);
  assert.equal(h.writes.length,3);
  assert.deepEqual(h.refreshes,[true]);
});

test('100 small R2 files: same serial body link, overlapping confirmation saves virtual batch time', async t => {
  // Run the genuine queue twice; only its admission cap changes. The synthetic
  // link sends one 256 KiB body at a time and models separate 30 ms receipts.
  const serialSource = source.replace('const R2_SMALL_FILE_CONCURRENCY = 2;', 'const R2_SMALL_FILE_CONCURRENCY = 1;');
  assert.notEqual(serialSource,source);
  async function runBatch(queueSource) {
    let clock = 0, active = 0, wireBodies = 0, peak = 0;
    const timers = [];
    const h = setup({
      source:queueSource,
      getOptions:() => Promise.resolve([r2]),
      upload(item,args) {
        peak = Math.max(peak,++active);
        assert.equal(wireBodies++,0,'only one request body may be active');
        const bodySent = clock+10;
        timers.push({ time:bodySent, run:() => {
          wireBodies--;
          args.onProgress({ bytes:item.size, percent:100, phase:'processing', bodySent:true });
        } });
        return new Promise(resolve => timers.push({ time:bodySent+30, run:() => { active--; resolve(); } }));
      },
    });
    h.app.openAdminUpload(Array.from({ length:100 },(_,i)=>file('test-'+i,256*KiB)));
    await wait();
    const completion = h.app.startAdminUpload();
    while (timers.length) {
      timers.sort((a,b)=>a.time-b.time);
      const event = timers.shift();
      clock = event.time;
      event.run();
      await wait();
    }
    await completion;
    assert.equal(h.app.adminUploadResult,'上传成功 100 / 100 个文件');
    assert.equal(new Set(h.writes.map(([item])=>item.name)).size,100);
    assert.equal(h.writes.length,100);
    assert.deepEqual(h.refreshes,[true]);
    return { elapsed:clock, peak };
  }
  const serial = await runBatch(serialSource), pipelined = await runBatch(source);
  assert.deepEqual(serial,{ elapsed:4000, peak:1 });
  assert.deepEqual(pipelined,{ elapsed:2010, peak:2 });
  t.diagnostic('virtual 100 × 256 KiB batch: 4,000 ms serial → 2,010 ms pipelined; not real R2 throughput');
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

function transferCenter() {
  const rows = new Map(), begins = [];
  return { rows, begins, begin(options) {
    const id = options.id || 'local-id-' + (rows.size + 1);
    const state = { ...options, id }, events = [state.status];
    const patch = next => { Object.assign(state, next); if (next.status) events.push(next.status); };
    rows.set(id, { state, events });
    begins.push(id);
    return { id, update: patch, finish: patch };
  } };
}

test('picked and dropped files share the live center, background controls, original folder and one row per retry', async () => {
  const center = transferCenter();
  const pending = [];
  const h = setup({ center, upload: (file, args) => new Promise((resolve, reject) => {
    pending.push({ args, resolve, reject });
    args.signal.addEventListener('abort', () => reject(new DOMException('aborted','AbortError')));
  }) });
  const drag = dragEvent('drop', { types: ['Files'], files: [file('拖入.txt')] });
  h.app.onAdminUploadPageDrag(drag);
  h.app.onAdminUploadPicked({ currentTarget: { files: [file('选中.txt')] } });
  await wait();
  assert.equal(center.rows.size, 0, 'selection drafts are not dispatched work');
  const batch = h.app.startAdminUpload();
  const [first, second] = [...center.rows.values()];
  h.app.viewAdminUploadTransfers();
  assert.equal(h.dialog.open, false);
  assert.equal(h.app.activeSection, 'transfers');
  pending[0].args.onProgress({ bytes: 25, percent: 50, phase: 'uploading' });
  assert.equal(first.state.status, 'running');
  assert.equal(first.state.bytes, 25);
  assert.equal(first.state.progress, 50);
  assert.equal(second.state.status, 'queued');
  second.state.onCancel();
  assert.equal(second.state.status, 'cancelled');
  first.state.onCancel();
  await batch;
  assert.equal(h.writes.length, 1, 'cancelled queued sibling never starts');
  assert.equal(first.state.status, 'cancelled');
  assert.equal(typeof first.state.onRetry, 'function');
  h.app.folderPath = '别处';
  const retry = first.state.onRetry();
  assert.equal(center.begins[2], center.begins[0], 'retry must not create a duplicate history row');
  assert.equal(h.writes[1][1].folderPath, '学习/物理');
  assert.equal(h.dialog.open, false);
  h.app.goSection('files');
  h.app.openAdminUpload([file('新拖入.txt')]);
  assert.equal(h.app.adminUpload.files[0].file.name,'拖入.txt','opening the dialog cannot replace a running queue');
  assert.equal(h.app.adminUpload.files.length, 2);
  assert.match(h.app.adminUpload.fileNotice, /队列/);
  h.app.closeAdminUpload();
  pending[1].resolve();
  await retry;
  assert.equal(center.rows.get(first.state.id).state.status, 'done');
  assert.equal(center.rows.get(first.state.id).state.progress, 100);
  assert.equal(center.rows.size, 2);
});

test('unknown storage outcome is not success, does not expose credentials and never gains a retry action', async () => {
  const center = transferCenter();
  let fail;
  const h = setup({ center, upload: (file, args) => {
    args.onProgress({bytes: file.size, percent: 100, phase: 'processing'});
    return new Promise((_resolve,reject) => { fail = reject; });
  } });
  h.app.openAdminUpload([file('对账.txt')]);
  await wait();
  const batch = h.app.startAdminUpload();
  const [row] = center.rows.values();
  assert.equal(row.state.status, 'running');
  assert.match(row.state.detail, /确认/);
  assert.ok(row.state.progress < 100);
  fail(Object.assign(new Error('https://provider.invalid/private?token=SECRET'), { outcomeUnknown: true }));
  await batch;
  assert.equal(row.state.status, 'unknown');
  assert.equal(row.state.onRetry, null);
  assert.equal(row.state.onCancel, null);
  assert.doesNotMatch(JSON.stringify(row.state), /provider|SECRET|学习|物理/);
});

test('background publication refreshes its destination when returning from the transfer tab', async () => {
  let ack;
  const h = setup({ upload: () => new Promise(resolve => { ack = resolve; }) });
  h.app.openAdminUpload([file('后台.txt')]);
  await wait();
  const running = h.app.startAdminUpload();
  h.app.viewAdminUploadTransfers();
  ack(); await running;
  assert.deepEqual(h.refreshes, [], 'a hidden directory need not load on completion');
  assert.equal(h.app.adminUpload.files.length, 0, 'closed successful batches need not retain File objects');
  h.app.goSection('files');
  assert.deepEqual(h.refreshes, [true]);
  h.app.goSection('transfers'); h.app.goSection('files');
  assert.deepEqual(h.refreshes, [true]);
});
