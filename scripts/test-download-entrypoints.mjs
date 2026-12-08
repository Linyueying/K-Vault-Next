import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Execute the shipped entrypoint methods and downloader with controlled DOM,
// network and file-system doubles. These are not physical Android device tests.
const source = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const coreSource = source('assets/js/app-core.js');
const shareSource = source('share.html');
const homeSource = source('assets/js/index.js');
const adminSource = source('admin.html');
const directSource = source('assets/js/direct-download.js');
const BIG = 500 * 1024 * 1024;
const PASSWORD = 'test-only + & 密码';
const FILE = 'https://vault.test/file/telegram%3Asample.bin?b=test-bundle&password=' + encodeURIComponent(PASSWORD);
const ENTRIES = ['home', 'admin', 'share', 'direct'];
const tick = () => new Promise(setImmediate);

function section(text, first, last) {
  const start = text.indexOf(first), end = text.indexOf(last, start);
  assert.ok(start >= 0 && end > start, 'entrypoint section must exist: ' + first);
  return text.slice(start, end);
}

function makeWriter() {
  return {
    aborted: 0, closed: 0, writes: [],
    async write(value) { this.writes.push(value); },
    async truncate() {},
    async close() { this.closed++; },
    async abort() { this.aborted++; },
  };
}

function mount(entry, options = {}) {
  const size = options.size ?? BIG;
  const native = [], notices = [], prepared = [], jobs = [], missing = [], clipboard = [], inserted = [];
  const panel = { dataset: { fileSize: String(size) } };
  const elements = new Map();
  let document;
  const node = tag => ({
    tag, style: {}, dataset: {}, textContent: '', hidden: false, disabled: false,
    classList: { add() {} },
    attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    querySelector(selector) { return element('guide:' + selector); },
    addEventListener(_name, handler) { this.click = handler; },
    focus() { document.activeElement = this; },
    click() { native.push(this.href); },
    remove() {},
  });
  const element = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  document = {
    readyState: 'loading', addEventListener() {},
    body: { appendChild(child) { inserted.push(child); }, removeChild() {} },
    createElement: node,
    querySelector: () => panel,
    getElementById: element,
  };
  document.activeElement = document.body;
  element('file-name').textContent = 'sample.bin';
  const current = new URL(options.location || (entry === 'share' ? 'https://vault.test/share.html?s=sample' : FILE + '&dl=1&preview=1'));
  const window = {
    location: { href: current.href, origin: current.origin, search: current.search, assign: url => native.push(url) },
    addEventListener() {}, removeEventListener() {},
  };
  if (options.picker !== false) {
    window.showSaveFilePicker = options.picker || (async () => ({ createWritable: async () => makeWriter() }));
  }
  const navigator = {
    ...(options.canStage === false ? {} : { storage: { getDirectory() {} }, serviceWorker: {} }),
    userAgent: options.userAgent || '',
    clipboard: { async writeText(value) { clipboard.push(value); } },
  };
  const context = {
    window, document, navigator, URL, URLSearchParams, Blob, Response, ReadableStream, AbortController,
    setTimeout: options.guardTimer || setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: options.fetch || (() => assert.fail('unexpected network request')),
  };
  vm.runInNewContext(coreSource, context);
  const kv = window.KVault;
  if (!options.realGuard) {
    kv.guardDownload = options.guard || (() => false);
    kv.detectInAppBrowser = () => null;
  }
  kv.showToast = (...args) => notices.push(args);
  const prepare = kv.prepareResumableDownload;
  kv.prepareResumableDownload = (...args) => {
    prepared.push(args);
    return options.prepare ? options.prepare(...args) : prepare(...args);
  };
  const download = kv.downloadResumable;
  kv.downloadResumable = (url, settings) => {
    jobs.push({ url, settings });
    if (options.download) return options.download(url, settings);
    return download(url, { ...settings, autoSave: false, ...options.engine });
  };
  context.KVault = kv;
  context.Vue = { markRaw: value => value };
  const methods = code => vm.runInNewContext('({' + code + '})', context);
  const buildDownloadUrl = url => {
    const result = new URL(url);
    result.searchParams.set('dl', '1');
    return result.href;
  };
  let app, start;
  const ui = name => element('download-' + name);
  if (entry === 'home') {
    app = Object.assign(methods(section(homeSource, '      async startResumableDownload(', '      downloadFile(')), {
      downloadPreparing: false, downloadProgress: { active: false },
      buildDownloadUrl, showToast: kv.showToast,
      _doNativeDownload: url => native.push(url),
      markHistoryAsMissing: url => missing.push(url),
      formatCountdownSec: value => String(value), formatSpeedWithEta: () => 'speed',
    });
    start = browser => app.startResumableDownload(FILE, 'sample.bin', size, browser);
  } else if (entry === 'admin') {
    app = Object.assign(methods(section(adminSource, '    async startTelegramDownload(', '    /* ================= 下载（交给浏览器原生下载栏）')), {
      telegramDownload: null, buildDownloadUrl, showToast: kv.showToast,
    });
    start = browser => app.startTelegramDownload(FILE, 'sample.bin', size, browser);
  } else if (entry === 'share') {
    app = Object.assign(methods(
      section(shareSource, '      readShareTarget: function', '      // ---------- 拉取信息 ----------') +
      section(shareSource, '      fileStreamUrl: function', '      /**\n       * 缩略图地址') +
      section(shareSource, '      fileDownloadUrl: function', '      /**\n       * 是否值得') +
      section(shareSource, '      startFastDownload: async function', '      /**\n       * 串行下载') +
      section(shareSource, '      toast: function', '\n    }\n  });')
    ), {
      fastDl: { active: false, preparing: false, paused: false, controller: null },
      canFastDownload: true, preferResumableDownload: options.telegram !== false,
      info: { fileName: 'sample.bin', fileSize: size, fileUrl: FILE.split('&password=')[0], filePasswordRequired: true },
      passwordValue: PASSWORD,
    });
    const target = app.readShareTarget();
    app.shareId = target.value;
    app.isBundle = target.isBundle;
    Object.defineProperty(app, 'downloadUrl', { get: () => app.fileDownloadUrl(app.info) });
    start = browser => app.startFastDownload(browser);
  } else {
    vm.runInNewContext(directSource, context);
    start = browser => ui(browser ? 'browser-save' : 'start').click();
  }
  return {
    app, kv, ui, native, notices, prepared, jobs, missing, panel, start, clipboard, inserted, navigator,
    feedback() {
      return entry === 'direct'
        ? [ui('status').textContent, ui('detail').textContent, ui('feedback').hidden ? '' : ui('feedback-message').textContent].join(' ')
        : notices.at(-1)?.[0] || '';
    },
    browserAction() {
      return entry === 'direct'
        ? !ui('browser-save').hidden && !ui('browser-save').disabled ? () => start(true) : null
        : notices.at(-1)?.[2]?.action;
    },
    assertIdle() {
      if (entry === 'home') {
        assert.equal(app.downloadPreparing, false);
        assert.equal(app.downloadProgress.active, false);
      } else if (entry === 'admin') assert.equal(app.telegramDownload, null);
      else if (entry === 'share') {
        assert.equal(app.fastDl.preparing, false);
        assert.equal(app.fastDl.active, false);
        assert.equal(app.fastDl.paused, false);
        assert.equal(app.fastDl.controller, null);
      } else {
        assert.equal(ui('start').disabled, false);
        assert.equal(ui('cancel').hidden, true);
      }
    },
  };
}

function assertAuth(url, sourceName, native = false) {
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('password'), PASSWORD);
  assert.equal(parsed.searchParams.get('b'), 'test-bundle');
  assert.equal(parsed.searchParams.get('downloadSource'), sourceName);
  if (native) assert.equal(parsed.searchParams.get('dl'), '1');
}

function telegramHead(size = 12) {
  return new Response(null, { headers: {
    'Content-Length': String(size), 'X-KVault-Storage': 'telegram-chunked',
    'X-KVault-Chunk-Size': '4', 'Accept-Ranges': 'bytes', ETag: '"test-v1"',
  } });
}

for (const entry of ENTRIES) {
  test(entry + ': save cancellation is visible and browser storage requires a separate action', async () => {
    let picked = 0;
    const h = mount(entry, {
      picker: async () => { picked++; throw new DOMException('picker closed', 'AbortError'); },
      download: () => ({ promise: Promise.resolve({ ok: true, size: BIG }) }),
    });
    const request = h.start();
    assert.equal(picked, 1, 'picker must open in the original click handler');
    await request;
    assert.match(h.feedback(), /未选择保存位置/);
    assert.equal(h.jobs.length, 0);
    assert.deepEqual(h.native, []);
    h.assertIdle();
    const retry = h.browserAction();
    assert.equal(typeof retry, 'function');
    await retry();
    assert.equal(picked, 1, 'explicit staging must skip the picker');
    assert.equal(h.prepared[1][4].useBrowserStorage, true);
    assert.equal(h.jobs.length, 1);
    assert.equal(h.jobs[0].settings.requireTelegramChunks, true);
    assertAuth(h.jobs[0].url, entry);
    h.assertIdle();
  });

  test(entry + ': unavailable staging does not offer a browser-save action after picker cancellation', async () => {
    const h = mount(entry, {
      canStage: false,
      picker: async () => { throw new DOMException('picker closed', 'AbortError'); },
    });
    await h.start();
    assert.match(h.feedback(), /未选择保存位置/);
    assert.ok(!h.browserAction());
    assert.equal(h.jobs.length, 0);
    h.assertIdle();
  });

  for (const construction of [false, true]) {
    test(entry + ': ' + (construction ? 'synchronous construction' : 'running transfer') + ' AbortError is interruption, not picker cancellation', async () => {
      const writable = makeWriter();
      const error = new DOMException('transfer interrupted', 'AbortError');
      const h = mount(entry, {
        prepare: async url => ({ url, writable }),
        download: () => {
          if (construction) throw error;
          // Model the engine's documented ownership after returning a job.
          return { promise: Promise.reject(error).finally(() => writable.abort()) };
        },
      });
      await h.start();
      assert.match(h.feedback(), /下载已中断，请重试/);
      assert.doesNotMatch(h.feedback(), /未选择保存位置|已取消下载|下载已取消/);
      assert.equal(writable.aborted, 1);
      assert.deepEqual(h.native, []);
      if (entry !== 'direct') assert.equal(h.notices.at(-1)[2], undefined);
      h.assertIdle();
    });
  }

  test(entry + ': explicit cancellation is distinct from interruption and clears busy state', async () => {
    const h = mount(entry, { download: () => ({ promise: Promise.reject(new Error('__CANCELLED__')) }) });
    await h.start();
    assert.match(h.feedback(), /已取消下载|下载已取消/);
    assert.doesNotMatch(h.feedback(), /中断|未选择保存位置/);
    assert.deepEqual(h.native, []);
    h.assertIdle();
  });

  test(entry + ': successful HEAD detects storage migration and native URL retains credentials and source', async () => {
    let head = 0;
    const h = mount(entry, {
      size: 12,
      fetch: async (_url, request) => {
        assert.equal(request.method, 'HEAD');
        head++;
        return new Response(null, { headers: { 'Content-Length': '12', 'X-KVault-Storage': 'r2' } });
      },
    });
    await h.start();
    assert.equal(head, 1);
    assert.equal(h.native.length, 1);
    assertAuth(h.native[0], entry, true);
    h.assertIdle();
  });

  for (const result of [
    { fallbackNative: true, reason: 'exceeds-blob-budget', storageHint: 'telegram-chunked' },
    { fallbackNative: true, reason: 'storage-moved', storageHint: 'telegram-chunked' },
    { fallbackNative: true, reason: 'exceeds-blob-budget', storageHint: 'r2' },
    { fallbackNative: true, reason: 'unknown', storageHint: 'r2' },
  ]) {
    test(entry + ': refuses unsafe native fallback ' + result.reason + '/' + result.storageHint, async () => {
      const h = mount(entry, { size: 12, download: () => ({ promise: Promise.resolve(result) }) });
      await h.start();
      assert.deepEqual(h.native, []);
      assert.match(h.feedback(), /无法保存|无法.*浏览器|需要更换浏览器/);
      h.assertIdle();
    });
  }

  test(entry + ': real scheduler retains authentication and uses finite ranges within one Telegram chunk', async () => {
    const requests = [];
    const h = mount(entry, {
      size: 12,
      fetch: async (url, request) => {
        assertAuth(url, entry);
        assert.equal(request.credentials, 'include');
        requests.push(request);
        if (request.method === 'HEAD') return telegramHead();
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.Range);
        assert.ok(range, 'Telegram GET must have both Range bounds');
        const [, start, end] = range.map(Number);
        assert.equal(Math.floor(start / 4), Math.floor(end / 4));
        assert.equal(request.headers['If-Range'], '"test-v1"');
        return new Response(Uint8Array.from({ length: end - start + 1 }, (_, i) => start + i), {
          status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/12`, ETag: '"test-v1"' },
        });
      },
    });
    await h.start();
    assert.equal(requests.filter(request => request.method === 'HEAD').length, 1);
    assert.equal(requests.filter(request => request.method !== 'HEAD').length, 3);
    assert.deepEqual(h.native, []);
    h.assertIdle();
  });

  test(entry + ': real engine releases writer exactly once after authentication failure', async () => {
    const writable = makeWriter();
    const h = mount(entry, {
      prepare: async url => ({ url, writable }),
      fetch: async (_url, request) => {
        assert.equal(request.method, 'HEAD');
        return new Response(null, { status: 403 });
      },
    });
    await h.start();
    assert.match(h.feedback(), /403/);
    assert.equal(writable.aborted, 1);
    assert.equal(writable.closed, 0);
    assert.deepEqual(h.native, []);
    h.assertIdle();
  });
}

const WECHAT_ANDROID = 'Mozilla/5.0 (Linux; Android 14) MicroMessenger/8.0';

function assertSafeShareGuide(h, id) {
  const expected = new URL('https://vault.test/share.html');
  expected.searchParams.set('s', id);
  assert.deepEqual(h.clipboard, [expected.href], 'the real guard must only copy the credential-free share page');
  const guide = h.inserted.find(node => node.className === 'kv-inapp');
  assert.ok(guide);
  assert.equal(guide.getAttribute('data-open'), expected.href);
  assert.equal(guide.querySelector("[data-role='url']").textContent, expected.href);
  const frame = h.inserted.find(node => node.tag === 'iframe');
  assert.ok(frame);
  const intent = frame.getAttribute('src');
  assert.match(intent, /^intent:\/\/vault\.test\/share\.html\?s=/);
  assert.equal(decodeURIComponent(/;S.browser_fallback_url=([^;]+)/.exec(intent)[1]), expected.href);
  assert.doesNotMatch(intent, /password|dl=1|private-marker|\/file\//);
  assert.deepEqual(h.native, []);
}

for (const [params, id] of [
  ['s=decoded+share&slug=ignored&id=ignored', 'decoded share'],
  ['slug=Mixed%2DCase', 'Mixed-Case'],
  ['id=legacy%3Aname%2Fother', 'legacy:name/other'],
]) {
  test('share real in-app guard reopens a credential-free page from ' + params, async () => {
    const h = mount('share', {
      location: 'https://vault.test/share.html?' + params + '&password=fixture&dl=1#private-marker',
      realGuard: true, userAgent: WECHAT_ANDROID, guardTimer: () => {},
    });
    await h.start();
    assertSafeShareGuide(h, id);
    assert.equal(h.prepared.length, 0, 'external guidance is synchronous, before preparing a download');
    assert.equal(h.jobs.length, 0);
    h.assertIdle();
  });
}

test('share native fallback also hands the real guard a credential-free page', async () => {
  const h = mount('share', {
    size: 12, realGuard: true, guardTimer: () => {},
    location: 'https://vault.test/share.html?slug=fallback&password=fixture#private-marker',
    download: url => {
      assertAuth(url, 'share');
      h.navigator.userAgent = WECHAT_ANDROID; // Exercise the second guard independently.
      return { promise: Promise.resolve({ fallbackNative: true, reason: 'storage-moved', storageHint: 'r2' }) };
    },
  });
  await h.start();
  assertSafeShareGuide(h, 'fallback');
  assert.equal(h.jobs.length, 1);
  h.assertIdle();
});

test('share click binding and MouseEvent cannot accidentally opt into browser storage', async () => {
  assert.equal((shareSource.match(/@click="startFastDownload\(\)"/g) || []).length, 2);
  let picked = 0;
  const h = mount('share', {
    picker: async () => { picked++; throw new DOMException('picker closed', 'AbortError'); },
  });
  await h.start({ type: 'click' });
  assert.equal(picked, 1);
  assert.equal(h.prepared[0][4].useBrowserStorage, false);
  assert.equal(h.jobs.length, 0);
  assert.equal(typeof h.browserAction(), 'function', 'real share toast wrapper must forward action options');
});

test('share ordinary accelerated download remains an ordinary single-response request', async () => {
  const requests = [];
  const h = mount('share', {
    size: 12, telegram: false,
    fetch: async (_url, request) => {
      requests.push(request);
      return request.method === 'HEAD'
        ? new Response(null, { headers: { 'Content-Length': '12', 'X-KVault-Storage': 'r2' } })
        : new Response(new Uint8Array(12));
    },
  });
  await h.start();
  assert.equal(h.jobs[0].settings.requireTelegramChunks, false);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers.Range, undefined);
  assert.deepEqual(h.native, []);
  assert.match(h.feedback(), /下载完成/);
});

for (const reason of ['exceeds-blob-budget', 'stream-unavailable']) {
  test('share ordinary storage permits ' + reason + ' native fallback with authentication', async () => {
    const h = mount('share', {
      size: 12, telegram: false,
      download: () => ({ promise: Promise.resolve({ fallbackNative: true, reason, storageHint: 'r2' }) }),
    });
    await h.start();
    assert.equal(h.native.length, 1);
    assertAuth(h.native[0], 'share', true);
    h.assertIdle();
  });
}

test('share stays busy until cancellation settles, preventing stale cleanup from replacing a new task', async () => {
  let reject, cancelled = 0;
  const h = mount('share', {
    size: 12,
    download: () => ({
      promise: new Promise((_resolve, fail) => { reject = fail; }),
      cancel() { cancelled++; },
    }),
  });
  const first = h.start();
  await tick();
  h.app.cancelFastDownload();
  assert.equal(cancelled, 1);
  assert.equal(h.app.fastDl.active, true);
  await h.start();
  assert.equal(h.prepared.length, 1);
  assert.equal(h.jobs.length, 1);
  reject(new Error('__CANCELLED__'));
  await first;
  assert.equal(h.notices.filter(([text]) => /已取消下载/.test(text)).length, 1);
  h.assertIdle();
});

test('share Telegram without writable or staging only probes HEAD and does not start native download', async () => {
  const requests = [];
  const h = mount('share', {
    size: 12, picker: false, canStage: false, engine: { maxBlobBytes: 4 },
    fetch: async (_url, request) => { requests.push(request); return telegramHead(); },
  });
  await h.start();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'HEAD');
  assert.match(h.feedback(), /无法暂存/);
  assert.deepEqual(h.native, []);
  h.assertIdle();
});

test('home continues marking 404/410 files missing instead of falling back', async () => {
  for (const status of [404, 410]) {
    const h = mount('home', { size: 12, fetch: async () => new Response(null, { status }) });
    await h.start();
    assert.deepEqual(h.missing, [FILE]);
    assert.match(h.feedback(), new RegExp(String(status)));
    assert.deepEqual(h.native, []);
    h.assertIdle();
  }
});
