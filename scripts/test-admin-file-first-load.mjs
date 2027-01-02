import { readAdminAppSource } from './test-utils.mjs';
import { readPageSource, readWorkspaceTemplate } from './source-pages.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const html = await readWorkspaceTemplate('admin.html');
const shell = await readPageSource('admin.html');
const css = readFileSync(new URL('../assets/css/admin.css', import.meta.url), 'utf8');
const script = readAdminAppSource();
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
    URLSearchParams, setTimeout, clearTimeout,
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

test('explicit scoped query never drains a sparse cursor and stale responses cannot replace the edited search', async () => {
  const {app, response, take, requests, location} = setup();
  location.search = '?q=first&scope=all';
  const boot = app.initializeFileWorkspace();
  response('auth',authenticated);
  await tick();
  response('folders',emptyFolders);
  const older = take('files');
  assert.equal(new URLSearchParams(older.query).get('q'),'first');
  app.search='current';
  app.queueScopedFileList();
  const fresh=app.loadList();
  const latest=take('files');
  assert.equal(new URLSearchParams(latest.query).get('q'),'current');
  latest.resolve({keys:[],after:'d:next'});
  await fresh;
  older.resolve({keys:[{name:'stale.txt'}],after:'d:old'});
  await boot;
  assert.deepEqual([...app.files],[]);
  assert.equal(app.nextCursor,'d:next');
  assert.equal(requests.length,0,'do not read subsequent sparse pages until the person requests them');
  const append=app.loadNextScopedFilePage();
  const next=take('files');
  assert.equal(new URLSearchParams(next.query).get('after'),'d:next');
  next.resolve({keys:[{name:'current.txt'}],after:null});
  await append;
  assert.deepEqual([...app.files.map(row=>row.name)],['current.txt']);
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
  assert.doesNotMatch(html + css, /#(?:app|admin-app):not\(\.is-booted\)\s+\.toolbar-card[^{}]*\{[^}]*animation\s*:/);
});

test('admin navigation is static on entry and bottom icons are inline', () => {
  assert.match(css, /\.admin-header-wrap\s+\.kv-header\s*\{animation:none\}/);
  assert.match(html, /<nav class="kv-nav"[^>]+data-kv-nav-no-intro/);
  const dock = html.match(/<nav class="dock kv-bottom-dock"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(dock);
  assert.doesNotMatch(dock, /<i\b|\bfa-/);
  assert.equal([...dock.matchAll(/<svg[^>]+aria-hidden="true"[^>]+focusable="false"/g)].length, 4);
});


test('same-URL browser history restores a different initialized folder without resetting explicit search', async () => {
  let component;
  const host = { id: 'admin-app' };
  const url = new URL('https://vault.test/admin/files?q=report&scope=folder');
  const history = { state: { kvaultFileFolder: '父目录' } };
  const context = {
    history, window: {},
    // Capture actual workspace Vue options without invoking lifecycle hooks.
    document: { getElementById: id => id === 'workspace-entry' ? {} : null },
    Vue: {
      createApp(options) {
        component = options;
        return { mount(target) { assert.equal(target, host); } };
      },
    },
  };
  runInNewContext(script, context);
  context.window.KVaultAdminWorkspace.mount(host, { sectionOf: () => 'files' });
  const restored = [];
  const app = {
    _workspaceAdminRoute: url.pathname + url.search,
    _workspaceAdminInactive: false, _fileListingStarted: true,
    activeSection: 'files', folderPath: '父目录/子目录', search: 'report',
    restoreFileFolderHistory(folder) { restored.push(folder); this.folderPath = folder; },
    applyScopedFileRoute() { assert.fail('must not clear or reinitialize the current scoped query'); },
    loadList() { assert.fail('the route adapter must not issue an extra list request'); },
    onSectionEnter() { assert.fail('the already active files view must not restart'); },
  };
  await component.methods.activateWorkspaceAdmin.call(app, { url });
  assert.deepEqual(restored, ['父目录']);
  assert.equal(app.search, 'report');
  assert.equal(url.search, '?q=report&scope=folder');
  await component.methods.activateWorkspaceAdmin.call(app, { url });
  assert.deepEqual(restored, ['父目录'], 'unchanged folder state must not issue a duplicate restore');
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

for (const width of [1100, 360, 320]) {
  test(`browser: refresh updates files and folders in place at ${width}px`, {
    skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 30_000,
  }, async t => {
    const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
      args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 760 }, hasTouch: width < 400,
      reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
    const origin = 'http://127.0.0.1:49224';
    const mime = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml', png: 'image/png' };
    const errors = [], counts = { documents: 0, files: 0, folders: 0 };
    let release, published = false, failed = false;
    const held = new Promise(resolve => { release = resolve; });
    t.after(release);
    await page.addInitScript(dark => {
      localStorage.setItem('adminFolderPath', '资料');
      localStorage.setItem('adminViewMode', 'list');
      localStorage.setItem('theme', dark ? 'dark' : 'light');
    }, width === 360);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const { origin: host, pathname: path } = new URL(route.request().url());
      if (host !== origin) return route.abort();
      if (path === '/admin/files') {
        counts.documents++;
        return route.fulfill({ contentType: 'text/html', body: shell });
      }
      if (path === '/api/auth/check') return route.fulfill({ json: authenticated });
      if (path === '/api/manage/list') {
        if (++counts.files > 1) await held;
        if (failed) return route.fulfill({ status: 503, json: { error: 'temporary outage' } });
        const record = name => ({ name, metadata: { fileName: name, folderPath: '资料' } });
        return route.fulfill({ json: { keys: [record('报告旧.txt'), ...(published ? [
          record('报告新.txt'), record('报告封面.jpg'), record('报告客户端.apk'),
          { name: '报告子项.txt', metadata: { folderPath: '资料/报告归档' } },
        ] : [])], after: null } });
      }
      if (path.startsWith('/thumb/')) return route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="44"><path fill="#1276a0" d="M0 0h64v44H0z"/></svg>' });
      if (path === '/api/manage/folders') {
        if (++counts.folders > 1) await held;
        return route.fulfill({ json: { folders: [{ path: '资料' }, ...(published ? [{ path: '资料/报告归档' }, { path: '资料/报告空目录' }] : [])] } });
      }
      if (path.startsWith('/api/')) return route.fulfill({ json: { success: true, phase: 'ready' } });
      if (path.startsWith('/assets/')) {
        try {
          return await route.fulfill({ contentType: mime[path.split('.').pop()] || 'application/octet-stream',
            body: readFileSync(new URL('..' + path, import.meta.url)) });
        } catch { return route.fulfill({ status: 404 }); }
      }
      return route.fulfill({ status: 404 });
    });

    await page.goto(origin + '/admin/files');
    const files = page.locator('[data-section="files"]');
    const button = files.getByRole('button', { name: '刷新文件列表' });
    const search = files.getByRole('searchbox', { name: '搜索文件和文件夹' });
    const list = files.getByRole('list', { name: '文件和文件夹' });
    await list.getByText('报告旧.txt', { exact: true }).waitFor();
    await search.fill('报告');
    const target = await button.boundingBox({ timeout: 2500 });
    assert.ok(target.x >= 0 && target.x + target.width <= width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width < 400) assert.ok(target.height >= 44 && target.width >= 44);

    published = true;
    await button.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="刷新文件列表"]')?.disabled);
    assert.equal(await button.locator('svg').evaluate(el => getComputedStyle(el).animationName), width === 320 ? 'none' : 'spin');
    assert.equal(await list.getByText('报告旧.txt', { exact: true }).isVisible(), true);
    release();
    await list.getByText('报告新.txt', { exact: true }).waitFor();
    await list.getByText('报告归档', { exact: true }).waitFor();
    assert.equal(await search.inputValue(), '报告');
    assert.equal(await files.getByRole('navigation', { name: '当前目录路径' }).getByText('资料', { exact: true }).isVisible(), true);
    assert.deepEqual(counts, { documents: 1, files: 2, folders: 2 });

    failed = true;
    await button.click();
    await files.getByRole('alert').filter({ hasText: '文件列表加载失败' }).waitFor();
    assert.equal(await list.getByText('报告新.txt', { exact: true }).isVisible(), true);
    failed = false;
    await button.click();
    await files.getByRole('alert').filter({ hasText: '文件列表加载失败' }).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('[aria-label="刷新文件列表"]')?.disabled === false);
    assert.deepEqual(counts, { documents: 1, files: 4, folders: 4 });
    // Record browser-produced transitions and sample real layout positions, not just class names.
    await page.evaluate(() => {
      window.fileMotion = [];
      document.addEventListener('transitionrun', event => {
        if (event.target.matches('.file-sort .kv-choice-panel') && event.propertyName === 'clip-path') {
          window.fileMotion.push(event.target.matches(':popover-open') ? 'picker-open' : 'picker-close');
        }
      });
      document.addEventListener('animationstart', event => {
        if (event.target.id === 'file-filters') window.fileMotion.push(event.animationName);
      });
    });
    const sortButton = files.getByRole('button', { name: /^排序方式：/ });
    const sortPanel = files.getByRole('radiogroup', { name: '排序方式' });
    const sortBox = await sortButton.boundingBox({ timeout: 2500 });
    assert.ok(sortBox.height >= 44 && sortBox.x >= 0 && sortBox.x + sortBox.width <= width);
    assert.ok(await files.locator('.toolbar-tools').evaluate(el => {
      const bar = el.getBoundingClientRect();
      return [...el.querySelectorAll('button')].every(button => {
        const rect = button.getBoundingClientRect();
        return rect.left >= bar.left - 1 && rect.right <= bar.right + 1;
      });
    }), 'all file toolbar buttons fit inside the bar');
    assert.equal(await files.locator('select[aria-label="排序方式"]').isVisible(), false);
    if (width === 1100) await sortButton.press('ArrowDown');
    else await sortButton.tap();
    await sortPanel.waitFor();
    if (width !== 320) {
      await page.waitForFunction(() => window.fileMotion.includes('picker-open'));
      // Start the close check from a fully opened panel, not while Chromium can
      // coalesce a just-started clip-path transition with its reversal.
      await sortPanel.evaluate(async panel => {
        await Promise.all(panel.getAnimations().filter(a => a.transitionProperty === 'clip-path').map(a => a.finished));
      });
    }

    assert.ok(await sortPanel.evaluate(el => el.classList.contains('cfg-popover') && el.matches(':popover-open')));
    const panelBox = await sortPanel.boundingBox();
    assert.ok(panelBox.x >= 0 && panelBox.x + panelBox.width <= width && panelBox.y >= 0 && panelBox.y + panelBox.height <= 760);
    assert.equal(await sortPanel.getByRole('radio').count(), 6);
    const marked = sortPanel.locator('.kv-choice-row:has(input:checked)');
    assert.match(await marked.textContent(), /按时间倒序/);
    assert.equal(await marked.locator('.cfg-popover__check').evaluate(el => getComputedStyle(el).visibility), 'visible');
    await page.keyboard.press('Home');
    assert.equal(await sortPanel.getByRole('radio', { name: '按名称降序' }).evaluate(el => document.activeElement === el), true);
    assert.match(await marked.textContent(), /按时间倒序/, 'direction keys do not commit');
    await page.keyboard.press('Escape');
    await sortPanel.waitFor({ state: 'hidden' });
    if (width !== 320) {
      await page.waitForFunction(() => window.fileMotion.includes('picker-close'));
    }

    assert.equal(await sortButton.evaluate(el => document.activeElement === el), true);
    assert.equal(await sortButton.getAttribute('aria-expanded'), 'false');
    await sortButton.click();
    await sortPanel.waitFor();
    const before = await list.locator('.vault-row:not(.is-folder) .row-name').allTextContents();
    if (width !== 320) {
      // Arm before committing the sort. A real 280ms FLIP can finish while
      // Playwright waits for the popover to hide; its completion remains evidence.
      await page.evaluate(() => {
        const animate = Element.prototype.animate;
        const motions = [];
        window.fileSortMotions = motions;
        window.restoreSortMotionObserver = () => { Element.prototype.animate = animate; };
        Element.prototype.animate = function (...args) {
          const animation = animate.apply(this, args);
          if (this.matches('.vault-row:not(.is-folder)[data-file-entry]')) {
            const frames = animation.effect?.getKeyframes() ?? [];
            const first = frames[0]?.transform, last = frames.at(-1)?.transform;
            if (first && last && animation.effect.getTiming().duration === 280) {
              const from = new DOMMatrixReadOnly(first), to = new DOMMatrixReadOnly(last);
              if (Math.hypot(from.m41, from.m42) > 0.5 && to.isIdentity) {
                const observation = { finished: false };
                motions.push(observation);
                animation.finished.then(() => { observation.finished = true; }, () => {});
              }
            }
          }
          return animation;
        };
      });
    }
    if (width === 1100) {
      await page.keyboard.press('Home');
      await page.keyboard.press('Enter');
    } else {
      await sortPanel.locator('.kv-choice-row').filter({ hasText: '按名称降序' }).tap();
    }
    await sortPanel.waitFor({ state: 'hidden' });
    await files.getByRole('button', { name: '排序方式：按名称降序' }).waitFor();
    if (width !== 320) {
      try {
        await page.waitForFunction(() => window.fileSortMotions.some(motion => motion.finished));
      } finally {
        await page.evaluate(() => window.restoreSortMotionObserver());
      }
    }
    assert.deepEqual(await list.locator('.vault-row:not(.is-folder) .row-name').allTextContents(), before.reverse());
    assert.equal(await page.evaluate(() => localStorage.getItem('sort')), 'nameDesc');
    await sortButton.click();
    await sortPanel.waitFor();
    await search.click();
    await sortPanel.waitFor({ state: 'hidden' });
    assert.equal(await search.inputValue(), '报告');
    assert.deepEqual(counts, { documents: 1, files: 4, folders: 4 });

    const filterTrigger = files.getByRole('button', { name: '筛选', exact: true });
    const filterPanel = files.locator('#file-filters');
    const stageY = () => files.locator('.view-stage').evaluate(el => Math.round(el.getBoundingClientRect().top));
    const yClosed = await stageY();
    const trackY = async () => {
      await page.evaluate(() => {
        const stage = document.querySelector('[data-section="files"] .view-stage');
        const samples = [];
        window.fileStageSamples = samples;
        const stop = performance.now() + 950;
        function frame(now) {
          if (samples !== window.fileStageSamples || now > stop) return;
          samples.push(Math.round(stage.getBoundingClientRect().top));
          requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
    };
    await trackY();
    await filterTrigger.click();
    await filterPanel.waitFor();
    await filterPanel.and(page.locator('.collapse-enter-active')).waitFor({ state: 'hidden' });
    const yOpen = await stageY();
    assert.ok(yOpen > yClosed + 45, 'the filter panel displaces the list in flow');
    if (width !== 320) {
      assert.ok(await page.evaluate(([from, to]) => window.fileStageSamples.some(y => y > from + 4 && y < to - 4), [yClosed, yOpen]));
      assert.ok(await page.evaluate(() => window.fileMotion.includes('collapseIn')));
    }
    await trackY();
    await filterTrigger.click();
    await filterPanel.waitFor({ state: 'hidden' });
    assert.equal(await stageY(), yClosed, 'closing returns to exactly the original position');
    if (width !== 320) {
      assert.ok(await page.evaluate(([from, to]) => window.fileStageSamples.some(y => y > from + 4 && y < to - 4), [yClosed, yOpen]));
      assert.ok(await page.evaluate(() => window.fileMotion.includes('collapseOut')));
    }
    assert.equal(await filterPanel.evaluate(el => el.inert), true);
    assert.equal(await filterTrigger.getAttribute('aria-expanded'), 'false');

    const rows = list.getByRole('listitem');
    const layout = await list.evaluate(el => {
      const items = [...el.querySelectorAll('.vault-row')];
      const [first, second] = items, last = items.at(-1);
      const style = getComputedStyle(el), backdrop = getComputedStyle(el.parentElement);
      const a = getComputedStyle(first), b = getComputedStyle(second);
      const thumb = getComputedStyle(first.querySelector('.row-thumb'));
      return {
        panel: [backdrop.backgroundColor, style.borderTopWidth, style.rowGap],
        first: [a.backgroundColor, a.borderTopWidth, a.borderTopLeftRadius, a.borderBottomLeftRadius],
        next: [b.borderTopWidth, b.borderLeftWidth],
        lastRadius: getComputedStyle(last).borderBottomLeftRadius,
        thumb: [thumb.width, thumb.backgroundColor, thumb.borderTopWidth],
      };
    });
    assert.notEqual(layout.panel[0], 'rgba(0, 0, 0, 0)', 'the list owns the shared surface');
    assert.deepEqual(layout.panel.slice(1), ['1px', '0px']);
    assert.deepEqual(layout.first.slice(0, 2), ['rgba(0, 0, 0, 0)', '0px']);
    assert.ok(parseFloat(layout.first[2]) > 0 && layout.first[3] === '0px');
    assert.deepEqual(layout.next, ['1px', '0px']);
    assert.ok(parseFloat(layout.lastRadius) > 0);
    assert.deepEqual(layout.thumb, ['34px', 'rgba(0, 0, 0, 0)', '0px']);

    const file = rows.filter({ hasText: '报告新.txt' });
    await file.focus();
    await page.keyboard.press('Space');
    assert.match(await file.getAttribute('class'), /\bselected\b/);
    const menu = file.getByRole('button', { name: '报告新.txt的更多操作' });
    await menu.click();
    const dialog = page.getByRole('dialog', { name: '报告新.txt的操作' });
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    const stage = files.locator('.view-stage');
    const folder = rows.filter({ hasText: '报告归档' });
    const oldStage = await stage.evaluate(el => Math.round(el.getBoundingClientRect().height));
    await stage.evaluate(el => {
      window.shrankWithOutgoing = false;
      const observer = new MutationObserver(() => {
        if (!el.classList.contains('is-settling')) return;
        window.shrankWithOutgoing = !!el.querySelector(':scope > .view-forward-leave-active');
        observer.disconnect();
      });
      observer.observe(el, { attributes: true, attributeFilter: ['class'] });
      setTimeout(() => observer.disconnect(), 1200);
    });
    await folder.click();
    await list.getByText('报告子项.txt', { exact: true }).waitFor();
    const motion = await stage.evaluate(async (el, oldHeight) => {
      const samples = [];
      const end = performance.now() + 1200;
      do {
        const height = Math.round(el.getBoundingClientRect().height);
        samples.push(height);
        if (samples.length > 1 && !el.classList.contains('is-locking') && !el.classList.contains('is-settling')) break;
        await new Promise(requestAnimationFrame);
      } while (performance.now() < end);
      const last = samples.at(-1);
      return { last, between: samples.some(h => h < oldHeight - 2 && h > last + 2),
        surface: getComputedStyle(el).backgroundColor, scroll: window.scrollY };
    }, oldStage);
    assert.ok(motion.last < oldStage, 'a smaller folder finishes at its actual height');
    assert.notEqual(motion.surface, 'rgba(0, 0, 0, 0)', 'the white surface must stay on the stationary stage');
    assert.equal(motion.between, width !== 320, 'shrink gradually unless reduced motion is requested');
    assert.equal(await page.evaluate(() => window.shrankWithOutgoing), width !== 320,
      'the surface starts shrinking together with the folder transition, not after it');
    assert.equal(motion.scroll, 0, 'do not scroll if the current position is already valid');
    await files.getByRole('navigation', { name: '当前目录路径' }).getByRole('button', { name: '资料', exact: true }).click();
    await list.getByText('报告新.txt', { exact: true }).waitFor();
    await search.fill('');
    await rows.filter({ hasText: '报告空目录' }).click();
    const empty = stage.locator('.vault-list > .empty-state').getByText('此文件夹为空', { exact: true });
    await empty.waitFor();
    assert.equal(await stage.evaluate(el => getComputedStyle(el).backgroundColor), motion.surface);
    assert.equal(await empty.evaluate(el => getComputedStyle(el.parentElement).backgroundColor), 'rgba(0, 0, 0, 0)');
    await files.getByRole('navigation', { name: '当前目录路径' }).getByRole('button', { name: '资料', exact: true }).click();
    await list.getByText('报告新.txt', { exact: true }).waitFor();

    await files.getByRole('button', { name: '平铺视图' }).click();
    // Folder and layout transitions can overlap. Inspect the active grid only after
    // its containing stage has switched modes and finished settling.
    const gridStage = stage.and(page.locator('.view-stage--grid'));
    await gridStage.waitFor();
    await gridStage.and(page.locator('.is-locking, .is-settling')).waitFor({ state: 'hidden' });
    const grid = gridStage.locator('.vault-grid:not([inert])');
    await grid.and(page.locator('.view-forward-enter-active, .view-back-enter-active')).waitFor({ state: 'hidden' });
    const gridCard = grid.getByRole('listitem').filter({ hasText: '报告新.txt' });
    await gridCard.waitFor();
    const gridStyle = await grid.evaluate(el => {
      const cards = [...el.querySelectorAll('.vault-card')];
      const sample = kind => {
        const icon = el.querySelector('.kv-file-icon--' + kind);
        const thumb = icon.parentElement;
        return { width: thumb.offsetWidth, height: thumb.offsetHeight, tint: getComputedStyle(thumb).backgroundColor,
          glyph: icon.offsetWidth, left: thumb.getBoundingClientRect().left - thumb.closest('.vault-card').getBoundingClientRect().left };
      };
      const { backgroundColor, borderTopWidth, borderRadius, textAlign } = getComputedStyle(cards[0]);
      return { gap: parseFloat(getComputedStyle(el).gap), backgroundColor, borderTopWidth, borderRadius, textAlign,
        stage: getComputedStyle(el.parentElement).backgroundColor,
        columns: getComputedStyle(el).gridTemplateColumns.split(' ').length,
        tones: ['text', 'folder', 'apk'].map(sample) };
    });
    assert.ok(gridStyle.gap >= 6 && gridStyle.gap <= 12, 'small gaps separate the cards');
    assert.equal(gridStyle.stage, 'rgba(0, 0, 0, 0)', 'no shared white panel behind the cards after switching to grid');
    assert.notEqual(gridStyle.backgroundColor, gridStyle.stage, 'each card has its own surface');
    assert.equal(gridStyle.borderTopWidth, '1px');
    assert.ok(parseFloat(gridStyle.borderRadius) >= 10);
    assert.ok(['left', 'start'].includes(gridStyle.textAlign));
    assert.ok(width < 400 ? gridStyle.columns === 2 : gridStyle.columns >= 3);
    assert.equal(new Set(gridStyle.tones.map(t => t.tint)).size, 3, 'default, folder and APK have different icon backplates');
    for (const tone of gridStyle.tones) {
      assert.ok(tone.width >= 38 && tone.width <= 42 && tone.width === tone.height);
      assert.ok(tone.glyph >= 24 && tone.glyph <= 28 && tone.left > 0 && tone.left < 22);
      assert.notEqual(tone.tint, gridStyle.stage);
    }
    assert.equal(await grid.locator('.row-thumb').count(), 0);
    const image = grid.getByRole('listitem', { name: '报告封面.jpg', exact: true }).locator('.card-thumb img');
    await image.waitFor();
    assert.ok(await image.evaluate(async el => { await el.decode(); return el.naturalWidth > 0; }));
    assert.equal(await grid.getByRole('listitem', { name: '报告客户端.apk', exact: true }).locator('.kv-file-icon--apk').count(), 1);

    const gridAction = gridCard.getByRole('button', { name: '报告新.txt的更多操作' });
    const actionBox = await gridAction.boundingBox();
    assert.ok(actionBox.width >= 44 && actionBox.height >= 44 && actionBox.x + actionBox.width <= width);
    await gridAction.click();
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    const oldGridHeight = await stage.evaluate(el => el.offsetHeight);
    await grid.getByRole('listitem', { name: /报告归档/ }).click();
    await grid.getByRole('listitem', { name: '报告子项.txt', exact: true }).waitFor();
    await stage.and(page.locator('.is-locking, .is-settling')).waitFor({ state: 'hidden' });
    assert.ok(await stage.evaluate((el, old) => el.offsetHeight < old, oldGridHeight));
    assert.equal(await stage.evaluate(el => getComputedStyle(el).backgroundColor), gridStyle.stage);
    await files.getByRole('navigation', { name: '当前目录路径' }).getByRole('button', { name: '资料', exact: true }).click();
    await grid.getByRole('listitem', { name: /报告空目录/ }).click();
    const gridEmpty = stage.locator('.vault-grid > .empty-state');
    await gridEmpty.getByText('此文件夹为空', { exact: true }).waitFor();
    assert.notEqual(await gridEmpty.evaluate(el => getComputedStyle(el).backgroundColor), gridStyle.stage);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  });
}

test('browser: overlapping individual deletes and undo are processed once in order', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true });
  page.setDefaultTimeout(4000);
  const origin = 'http://127.0.0.1:49226';
  const mime = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml' };
  const visible = new Set(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
  const calls = [], errors = [];
  const controls = new Map([...visible].map(name => [name, Promise.withResolvers()]));
  t.after(() => controls.forEach(control => control.resolve(false)));
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/admin/files') return route.fulfill({ contentType: 'text/html', body: shell });
    if (url.pathname === '/api/auth/check') return route.fulfill({ json: authenticated });
    if (url.pathname === '/api/manage/list') return route.fulfill({
      json: { keys: [...visible].map(name => ({ name, metadata: { fileName: name } })), after: null },
    });
    if (url.pathname === '/api/manage/folders') return route.fulfill({ json: emptyFolders });
    if (url.pathname === '/api/manage/trash' && route.request().method() === 'POST') {
      const { action, id } = route.request().postDataJSON();
      calls.push([action, id]);
      if (action === 'trash') {
        if (!await controls.get(id).promise) return route.fulfill({ status: 503, json: { error: '模拟删除失败' } });
        visible.delete(id);
      } else if (action === 'restore') {
        visible.add(id);
      }
      return route.fulfill({ json: { success: true, entry: { id, name: id, kind: 'file', trashedAt: 100 } } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { success: true, phase: 'ready' } });
    if (url.pathname.startsWith('/assets/')) {
      try {
        return await route.fulfill({ contentType: mime[url.pathname.split('.').pop()] || 'application/octet-stream',
          body: readFileSync(new URL('..' + url.pathname, import.meta.url)) });
      } catch { return route.fulfill({ status: 404 }); }
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto(origin + '/admin/files');
  const entries = page.getByRole('list', { name: '文件和文件夹' });
  const row = name => entries.getByRole('listitem', { name, exact: true });
  async function moveToTrash(name) {
    await row(name).getByRole('button', { name: name + '的更多操作' }).tap();
    await page.getByRole('menuitem', { name: '移入回收站' }).tap();
  }
  await moveToTrash('a.txt');
  await page.locator('.is-trashing[data-entry-key="file:a.txt"]').waitFor();
  assert.deepEqual(calls, [['trash', 'a.txt']]);
  await moveToTrash('b.txt');
  const queued = await page.getByText('已排队，上一项完成后移入回收站', { exact: true }).isVisible();
  await moveToTrash('b.txt');
  assert.deepEqual(calls, [['trash', 'a.txt']], 'the second item must wait, not start another operation');

  controls.get('a.txt').resolve(true);
  await row('a.txt').waitFor({ state: 'hidden' });
  await page.locator('.is-trashing[data-entry-key="file:b.txt"]').waitFor();
  assert.equal(queued, true, 'the UI acknowledges the queued action');
  assert.deepEqual(calls, [['trash', 'a.txt'], ['trash', 'b.txt']]);
  await page.getByRole('button', { name: '撤销', exact: true }).tap();
  assert.deepEqual(calls, [['trash', 'a.txt'], ['trash', 'b.txt']], 'undo also waits for the active operation');
  controls.get('b.txt').resolve(true);
  await row('b.txt').waitFor({ state: 'hidden' });
  await row('a.txt').waitFor();
  const expected = [['trash', 'a.txt'], ['trash', 'b.txt'], ['restore', 'a.txt']];
  assert.deepEqual(calls, expected, 'there is no duplicate delete and undo targets the first file');

  await moveToTrash('c.txt');
  await moveToTrash('d.txt');
  controls.get('c.txt').resolve(false);
  controls.get('d.txt').resolve(true);
  await page.getByText(/c\.txt.*模拟删除失败/).waitFor();
  await row('d.txt').waitFor({ state: 'hidden' });
  assert.equal(await row('c.txt').isVisible(), true, 'an unsuccessful delete leaves that file visible');
  assert.deepEqual(calls, [...expected, ['trash', 'c.txt'], ['trash', 'd.txt']]);
  assert.deepEqual(errors, []);
});

test('browser: mobile swipes and browser Back return through file folders', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 760 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(3500);
  const origin = 'http://127.0.0.1:49227';
  const mime = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml' };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/outside') return route.fulfill({ contentType: 'text/html', body: '<a href="/admin/files">Files</a>' });
    if (url.pathname === '/admin/files') return route.fulfill({ contentType: 'text/html', body: shell });
    if (url.pathname === '/api/auth/check') return route.fulfill({ json: authenticated });
    if (url.pathname === '/api/manage/list') return route.fulfill({ json: { keys: [], after: null } });
    if (url.pathname === '/api/manage/folders') return route.fulfill({ json: { folders: [
      { path: '资料' }, { path: '资料/图片' }, { path: '资料/图片/空目录' },
    ] } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { success: true, phase: 'ready' } });
    if (url.pathname.startsWith('/assets/')) {
      try { return await route.fulfill({ contentType: mime[url.pathname.split('.').pop()] || 'application/octet-stream',
        body: readFileSync(new URL('..' + url.pathname, import.meta.url)) }); }
      catch { return route.fulfill({ status: 404 }); }
    }
    return route.fulfill({ status: 404 });
  });

  const current = page.locator('.toolbar-crumbs [aria-current="location"]');
  const expectFolder = async name => {
    await current.getByText(name, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/admin/files');
  };
  const files = page.locator('[data-section="files"]');
  const stage = files.locator('.view-stage');
  const open = name => files.getByRole('listitem', { name: name + '，文件夹', exact: true }).tap();
  const touch = await page.context().newCDPSession(page);
  const swipe = async (dx, dy, from = 12) => {
    await stage.scrollIntoViewIfNeeded();
    // The browser sees touch input, not hand-dispatched event listeners.
    const area = await stage.boundingBox();
    const x = Math.round(area.x + from), y = Math.round(area.y + 35);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{x, y}] });
    for (let i = 1; i <= 6; i++) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove',
        touchPoints: [{ x: Math.round(x + dx * i / 6), y: Math.round(y + dy * i / 6) }] });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await page.goto(origin + '/outside');
  await page.getByRole('link', { name: 'Files' }).tap();
  await open('资料');
  await open('图片');
  await expectFolder('图片');
  await page.goBack();
  await expectFolder('资料');
  await page.goForward();
  await expectFolder('图片');

  await swipe(10, 90);
  await expectFolder('图片');
  await swipe(100, 0, 55);
  await expectFolder('图片');
  const emptyFolder = files.getByRole('listitem', { name: '空目录，文件夹', exact: true });
  await emptyFolder.press('Space');
  await files.getByRole('listitem', { name: '空目录，文件夹，已选中', exact: true }).waitFor();
  await swipe(110, 0);
  await expectFolder('图片');
  await page.keyboard.press('Escape');
  await swipe(110, 9);
  await expectFolder('资料');
  await swipe(110, 0);
  await expectFolder('根目录');
  await swipe(110, 0);
  await expectFolder('根目录');
  await page.goBack();
  assert.equal(new URL(page.url()).pathname, '/outside', 'root back leaves normally');

  await page.getByRole('link', { name: 'Files' }).tap();
  await open('资料');
  await open('图片');
  await files.getByRole('navigation', { name: '当前目录路径' }).getByRole('button', { name: '根目录' }).tap();
  await expectFolder('根目录');
  await page.goBack();
  assert.equal(new URL(page.url()).pathname, '/outside', 'breadcrumb unwinds the existing folder history');

  await page.goto(origin + '/admin/files?folder=' + encodeURIComponent('资料/图片'));
  await expectFolder('图片');
  await files.getByRole('button', { name: '列表视图' }).tap();
  await swipe(110, 0);
  await expectFolder('资料');
  await swipe(110, 0);
  await expectFolder('根目录');
  assert.deepEqual(errors, []);
});

test('browser: removing the final native file-type chip retains keyboard focus', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const origin='https://file-filter-fixture.invalid';
  const html=readFileSync(new URL('../index.html',import.meta.url));
  const mime={js:'application/javascript',mjs:'application/javascript',css:'text/css',woff2:'font/woff2',svg:'image/svg+xml'};
  for(const width of [390,1280])await t.test(String(width),async()=>{
    const page=await browser.newPage({viewport:{width,height:800},reducedMotion:'reduce'});
    try{
      const errors=[],reads=[];
      page.setDefaultTimeout(5000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.origin!==origin)return route.abort();
        if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
        if(url.pathname==='/api/auth/check')return route.fulfill({json:authenticated});
        if(url.pathname==='/api/site-branding')return route.fulfill({json:{siteName:'合成文件页'}});
        if(url.pathname==='/api/manage/folders')return route.fulfill({json:{folders:[]}});
        if(url.pathname==='/api/manage/list'){
          reads.push([url.searchParams.get('type'),url.searchParams.get('scope')]);
          const keys=[{name:'picture.jpg',metadata:{fileName:'样本照片.jpg',folderPath:'',storageType:'r2',TimeStamp:1000,fileSize:10}}];
          if(!url.searchParams.get('type'))keys.push({name:'note.txt',metadata:{fileName:'样本文档.txt',folderPath:'',storageType:'r2',TimeStamp:1001,fileSize:10}});
          return route.fulfill({json:{keys,after:null}});
        }
        if(url.pathname.startsWith('/api/'))return route.fulfill({json:{}});
        if(/^\/assets\/[A-Za-z0-9_.\/-]+$/.test(url.pathname)&&!url.pathname.includes('..')){
          try{return route.fulfill({contentType:mime[url.pathname.split('.').pop()]||'application/octet-stream',body:readFileSync(new URL('..'+url.pathname,import.meta.url))});}
          catch{return route.fulfill({status:404});}
        }
        return route.fulfill({status:404});
      });
      const initial=origin+'/?view=files&type=image&scope=all';
      await page.goto(initial);
      const files=page.locator('.nf-browser'),chip=files.getByRole('button',{name:'移除筛选：图片'});
      const trigger=files.locator(width<960?'.nf-directory-more':'.nf-filter-trigger');
      await files.getByText('样本照片.jpg',{exact:true}).waitFor();
      await chip.press('Enter');
      await chip.waitFor({state:'detached'});
      await files.getByText('样本文档.txt',{exact:true}).waitFor();
      assert.equal(new URL(page.url()).searchParams.has('type'),false);
      assert.equal(await trigger.evaluate(el=>el===document.activeElement),true,'the remaining filter entry must retain keyboard focus');
      assert.deepEqual(reads,[['image','all'],[null,'folder']]);
      await page.goto(initial);
      await files.getByText('样本照片.jpg',{exact:true}).waitFor();
      await chip.click();
      await files.getByText('样本文档.txt',{exact:true}).waitFor();
      assert.equal(await trigger.evaluate(el=>el===document.activeElement),false,'pointer removal must not force keyboard focus');
      reads.length=0;
      await page.goto(initial+'&storage=r2');
      await files.getByText('样本照片.jpg',{exact:true}).waitFor();
      const clearAll=files.getByRole('button',{name:'清除筛选',exact:true});
      await clearAll.press('Enter');
      await clearAll.waitFor({state:'detached'});
      await files.getByText('样本文档.txt',{exact:true}).waitFor();
      assert.equal(new URL(page.url()).searchParams.has('type'),false);
      assert.equal(new URL(page.url()).searchParams.has('storage'),false);
      assert.equal(await trigger.evaluate(el=>el===document.activeElement),true,'clearing multiple filters must return keyboard focus');
      assert.deepEqual(reads,[['image','all'],[null,'folder']]);
      assert.deepEqual(errors,[]);
    }finally{await page.close();}
  });
});

test('browser: Unicode file names keep their full label in list, Quick Look and standalone title', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 45_000,
}, async t => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const origin='https://ordinary-unicode-fixture.invalid';
  const html=readFileSync(new URL('../index.html',import.meta.url));
  const mime={html:'text/html',js:'application/javascript',mjs:'application/javascript',css:'text/css',
    woff2:'font/woff2',svg:'image/svg+xml'};
  const shortName='资料📚_한글_日本語.txt';
  const longName='高考数学复习_日本語課題_한국어자료_👩‍💻-'.repeat(3)+'终稿📚.txt';
  assert.ok(Buffer.byteLength(longName)<=255);
  const names=[shortName,longName];
  const body=Buffer.from('原创普通文本示例。');
  for(const [width,mode] of [[320,'grid'],[390,'list'],[1024,'list'],[1440,'grid']])await t.test(width+' '+mode,async()=>{
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<960,reducedMotion:'reduce'});
    try{
      const errors=[],fileReads=[];
      page.setDefaultTimeout(6000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.addInitScript(view=>localStorage.setItem('adminViewMode',view),mode);
      await page.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.origin!==origin)return route.abort();
        if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
        if(url.pathname==='/api/auth/check')return route.fulfill({json:authenticated});
        if(url.pathname==='/api/site-branding')return route.fulfill({json:{siteName:'Unicode 文件合成页'}});
        if(url.pathname==='/api/manage/folders')return route.fulfill({json:{folders:[]}});
        if(url.pathname==='/api/manage/list')return route.fulfill({json:{keys:names.map((name,i)=>({name,metadata:{
          fileName:name,fileType:'document',mimeType:'text/plain',folderPath:'',storageType:'r2',
          TimeStamp:1700000000000+i,fileSize:body.length}})),after:null}});
        if(url.pathname.startsWith('/api/'))return route.fulfill({json:{}});
        if(url.pathname.startsWith('/file/')){
          const name=decodeURIComponent(url.pathname.slice(6));
          if(!names.includes(name))return route.fulfill({status:404});
          const method=route.request().method(),range=route.request().headers().range;
          fileReads.push([method,name,range]);
          const headers={'content-type':'text/plain; charset=utf-8','content-length':String(body.length)};
          if(method==='HEAD')return route.fulfill({status:200,headers});
          return route.fulfill({status:range?206:200,headers:range?{...headers,'content-range':
            'bytes 0-'+(body.length-1)+'/'+body.length}:headers,body});
        }
        if(url.pathname==='/preview.html'||(/^\/assets\/[A-Za-z0-9_.\/-]+$/.test(url.pathname)&&!url.pathname.includes('..'))){
          try{return route.fulfill({contentType:mime[url.pathname.split('.').pop()]||'application/octet-stream',
            body:readFileSync(new URL('..'+url.pathname,import.meta.url))});}
          catch{return route.fulfill({status:404});}
        }
        return route.fulfill({status:404});
      });
      await page.goto(origin+'/?view=files');
      const entries=page.locator('.nf-content:not([inert]) .nf-list--'+mode+' > .nf-entry[data-file-origin=index]');
      await entries.getByText(longName,{exact:true}).waitFor();
      const actual=await entries.evaluateAll(els=>els.map(row=>({
        name:row.querySelector('.nf-identity strong').textContent,
        title:row.querySelector('.nf-main').title,
      })));
      assert.deepEqual(actual,[{name:longName,title:longName},{name:shortName,title:shortName}]);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
      await entries.filter({has:page.getByText(longName,{exact:true})}).locator('.nf-main').click();
      const overlayTitle=page.locator('.ql-dialog #ql-title');
      assert.equal(await overlayTitle.textContent(),longName);
      assert.equal(await overlayTitle.getAttribute('title'),longName);
      const frame=page.frameLocator('.ql-frame');
      await frame.locator('pre.text-view').waitFor();
      assert.equal(await frame.locator('#fileName').textContent(),longName);
      assert.equal(await frame.locator('pre.text-view').textContent(),body.toString());
      await page.getByRole('button',{name:'关闭预览',exact:true}).click();
      await page.goto(origin+'/preview.html?file='+encodeURIComponent(longName));
      const readerTitle=page.locator('#fileName');
      await page.locator('pre.text-view').waitFor();
      assert.equal(await readerTitle.textContent(),longName);
      assert.equal(await page.title(),longName+' | K-Vault');
      const metrics=await readerTitle.evaluate(el=>({
        width:el.clientWidth,scrollWidth:el.scrollWidth,ellipsis:getComputedStyle(el).textOverflow,
        title:el.title,
      }));
      if(width<=1024)assert.ok(metrics.ellipsis==='ellipsis'&&metrics.scrollWidth>metrics.width,
        'normal long filename is visually elided: '+JSON.stringify(metrics));
      assert.equal(metrics.title,longName,'standalone filename label must expose the complete name: '+JSON.stringify(metrics));
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
      assert.ok(fileReads.length>0&&fileReads.every(([,name])=>name===longName));
      assert.deepEqual(errors,[]);
    }finally{await page.close();}
  });
});

test('browser: revealing ordinary Files rows reuses unchanged size and date labels', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 40_000,
}, async t => {
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:800},reducedMotion:'reduce'});
  t.after(()=>page.close());
  page.setDefaultTimeout(5000);
  const origin='https://ordinary-file-label-fixture.invalid',html=readFileSync(new URL('../index.html',import.meta.url));
  const mime={html:'text/html',js:'application/javascript',mjs:'application/javascript',css:'text/css',woff2:'font/woff2',svg:'image/svg+xml'};
  const baseSize=10000,baseTime=1700000000000;
  const keys=Array.from({length:81},(_,i)=>({name:'ordinary-'+i+'.txt',metadata:{fileName:'ordinary-'+i+'.txt',folderPath:'',storageType:'r2',mimeType:'text/plain',fileSize:baseSize+i,TimeStamp:baseTime+i,liked:i===80}}));
  const reads=[],errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{localStorage.setItem('adminViewMode','list');localStorage.setItem('sort','dateDesc');});
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(u.pathname==='/api/auth/check')return route.fulfill({json:authenticated});
    if(u.pathname==='/api/site-branding')return route.fulfill({json:{siteName:'合成文件页'}});
    if(u.pathname==='/api/manage/folders'){reads.push('folders');return route.fulfill({json:{folders:[]}});}
    if(u.pathname==='/api/manage/list'){reads.push('list');return route.fulfill({json:{keys,after:null}});}
    if(u.pathname.startsWith('/api/'))return route.fulfill({json:{}});
    if(/^\/assets\/[A-Za-z0-9_.\/-]+$/.test(u.pathname)&&!u.pathname.includes('..')){
      try{return route.fulfill({contentType:mime[u.pathname.split('.').pop()]||'application/octet-stream',body:readFileSync(new URL('..'+u.pathname,import.meta.url))});}
      catch{return route.fulfill({status:404});}
    }
    return route.fulfill({status:404});
  });
  await page.goto(origin+'/?view=files');
  const shell=page.locator('.nf-browser');
  const rows=shell.locator('.nf-content:not([inert]) .nf-list > .nf-entry[data-file-origin="index"]:not([inert])');
  const more=shell.getByRole('button',{name:'显示更多条目',exact:true});
  await rows.nth(39).waitFor();await shell.locator('.nf-sheet[aria-busy=false]').waitFor();
  assert.equal(await rows.count(),40);
  await page.evaluate(()=>window.Vue.nextTick());
  const signature=()=>rows.evaluateAll(els=>els.map(el=>({name:el.dataset.qlKey,size:el.querySelector('.nf-col--size').textContent,time:el.querySelector('.nf-col--time').textContent})));
  const glyphSignature=()=>rows.evaluateAll(els=>els.map(el=>({
    family:el.querySelector('.nf-icon').dataset.family,
    iconClass:el.querySelector('.nf-icon > i').className,
    favorite:Boolean(el.querySelector('.nf-favorite-mark svg.nf-glyph')),
  })));
  let priorGlyph=await glyphSignature();
  assert.ok(priorGlyph.every(g=>g.family==='text'&&g.iconClass.split(/\s+/).includes('kv-file-icon--text')));
  assert.equal(priorGlyph[0].favorite,true);assert.equal(priorGlyph.filter(g=>g.favorite).length,1);
  const first=await signature(),beforeReads=reads.slice(),address=page.url(),writes=[];
  assert.deepEqual(first.map(r=>r.name),keys.slice().reverse().slice(0,40).map(r=>r.name));
  page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.method()+' '+new URL(r.url()).pathname);});
  // Count only ordinary fixture data; preserve the built-in bound formatter.
  await page.evaluate(({baseSize,baseTime})=>{
    const counts={size:0,time:0,family:0,icon:0};
    const originalSize=window.KVault.formatBytes;
    window.KVault.formatBytes=function(...args){
      if(typeof args[0]==='number'&&args[0]>=baseSize&&args[0]<baseSize+81)counts.size++;
      return originalSize.apply(this,args);
    };
    for(const [method,key] of [['fileIconFamily','family'],['fileIconClass','icon']]){
      const original=window.KVault[method];
      window.KVault[method]=function(...args){
        if(String(args[0]).startsWith('ordinary-'))counts[key]++;
        return original.apply(this,args);
      };
    }
    const proto=Intl.DateTimeFormat.prototype,descriptor=Object.getOwnPropertyDescriptor(proto,'format'),wrapped=new WeakMap();
    Object.defineProperty(proto,'format',{...descriptor,get:function(){
      const original=descriptor.get.call(this);
      let fn=wrapped.get(original);
      if(!fn){
        fn=function(...args){if(typeof args[0]==='number'&&args[0]>=baseTime&&args[0]<baseTime+81)counts.time++;return original(...args);};
        wrapped.set(original,fn);
      }
      return fn;
    }});
    window.fileLabelCounts=counts;
  },{baseSize,baseTime});
  const metrics=()=>page.evaluate(()=>({...window.fileLabelCounts}));
  const delta=(a,b)=>({size:b.size-a.size,time:b.time-a.time});
  const steps=[],glyphSteps=[];let prior=first;
  for(const count of [80,81]){
    const before=await metrics();
    await more.click();await rows.nth(count-1).waitFor();await page.evaluate(()=>window.Vue.nextTick());
    const after=await metrics(),current=await signature();steps.push(delta(before,after));
    glyphSteps.push({family:after.family-before.family,icon:after.icon-before.icon});
    assert.equal(current.length,count);assert.deepEqual(current.slice(0,prior.length),prior,'existing ordinary labels remain identical');
    assert.deepEqual(current.map(r=>r.name),keys.slice().reverse().slice(0,count).map(r=>r.name));
    assert.deepEqual(reads,beforeReads,'paging already loaded rows must not read the API again');assert.equal(page.url(),address);
    const nextGlyph=await glyphSignature();
    assert.deepEqual(nextGlyph.slice(0,priorGlyph.length),priorGlyph,'existing glyphs stay the same on local paging');
    assert.ok(nextGlyph.every(g=>g.family==='text'&&g.iconClass.split(/\s+/).includes('kv-file-icon--text')));
    assert.equal(nextGlyph.filter(g=>g.favorite).length,1);
    priorGlyph=nextGlyph;
    prior=current;
  }
  await more.waitFor({state:'detached'});
  // This independent correctness check runs after the counted paging actions.
  const expected=await page.evaluate(records=>{
    const formatter=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
    return records.map(r=>({name:r.name,size:window.KVault.formatBytes(r.metadata.fileSize),time:formatter.format(r.metadata.TimeStamp).replaceAll('/','-')}));
  },keys.slice().reverse());
  assert.deepEqual(prior,expected);
  // Ordinary refresh of the same ID with new metadata must not reuse old labels.
  const newest=keys.at(-1),updated={...newest,metadata:{...newest.metadata,fileSize:1234567,TimeStamp:baseTime+86400000,fileName:'ordinary-renamed.pdf',mimeType:'application/pdf'}};
  keys[keys.length-1]=updated;
  const updatedLabel=await page.evaluate(r=>({name:r.name,size:window.KVault.formatBytes(r.metadata.fileSize),time:new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(r.metadata.TimeStamp).replaceAll('/','-')}),updated);
  assert.notEqual(updatedLabel.size,first[0].size);assert.notEqual(updatedLabel.time,first[0].time);
  await shell.getByRole('button',{name:'刷新文件列表',exact:true}).click();
  await page.waitForFunction(label=>{
    const row=[...document.querySelectorAll('.nf-content:not([inert]) .nf-entry[data-file-origin="index"]')].find(el=>el.dataset.qlKey===label.name);
    return row?.querySelector('.nf-col--size')?.textContent===label.size&&row?.querySelector('.nf-col--time')?.textContent===label.time;
  },updatedLabel);
  await shell.locator('.nf-sheet[aria-busy=false]').waitFor();
  const updatedGlyph=await rows.first().locator('.nf-icon').evaluate(el=>({family:el.dataset.family,iconClass:el.querySelector('i').className,favorite:Boolean(el.querySelector('.nf-favorite-mark svg.nf-glyph'))}));
  assert.equal(updatedGlyph.family,'pdf');
  assert.ok(updatedGlyph.iconClass.split(/\s+/).includes('kv-file-icon--pdf'),'same-ID replacement must display its new ordinary file type');
  assert.equal(updatedGlyph.favorite,true,'same-ID refresh keeps the existing favorite bookmark glyph');
  assert.ok(reads.length>beforeReads.length,'the explicitly requested ordinary refresh really read replacement metadata');
  assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  console.log('ordinary Files label formatting:',JSON.stringify({visible:[40,80,81],steps,glyphSteps}));
  assert.deepEqual(steps,[{size:40,time:40},{size:1,time:1}],'only newly visible ordinary file labels need formatting during local paging');
  assert.deepEqual(glyphSteps,[{family:40,icon:40},{family:1,icon:1}],'only newly revealed ordinary rows require glyph formatting');
});

test('browser: removing the final ordinary all-library facet restores folder search', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 35_000,
}, async t => {
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:800},reducedMotion:'reduce'});
  t.after(()=>page.close());page.setDefaultTimeout(5000);
  const origin='https://ordinary-file-facets-fixture.invalid',html=readFileSync(new URL('../index.html',import.meta.url));
  const mime={html:'text/html',js:'application/javascript',mjs:'application/javascript',css:'text/css',woff2:'font/woff2',svg:'image/svg+xml'};
  const records=[['期末笔记.txt','笔记'],['期末相册说明.txt','相册']].map(([name,folderPath],i)=>({name,metadata:{fileName:name,folderPath,storageType:'r2',liked:true,mimeType:'text/plain',fileSize:4,TimeStamp:1700000000000+i}}));
  const allNames=records.map(r=>r.name).sort(),localNames=[records[0].name],reads=[],errors=[],writes=[];
  const fields=p=>({scope:p.get('scope'),folder:p.get('folder'),q:p.get('q'),storage:p.get('storage'),favorite:p.get('favorite')});
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.method()+' '+new URL(r.url()).pathname);});
  await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());if(u.origin!==origin)return route.abort();
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(u.pathname==='/api/auth/check')return route.fulfill({json:authenticated});
    if(u.pathname==='/api/site-branding')return route.fulfill({json:{siteName:'合成文件页'}});
    if(u.pathname==='/api/manage/folders')return route.fulfill({json:{folders:[{path:'笔记',fileCount:1},{path:'相册',fileCount:1}]}});
    if(u.pathname==='/api/manage/list'){
      const p=u.searchParams;reads.push(fields(p));
      const keys=records.filter(r=>(p.get('scope')==='all'||r.metadata.folderPath===p.get('folder'))&&
        (!p.has('q')||r.metadata.fileName.includes(p.get('q')))&&(!p.has('storage')||r.metadata.storageType===p.get('storage'))&&
        (!p.has('favorite')||r.metadata.liked===true));
      return route.fulfill({json:{keys,after:null}});
    }
    if(u.pathname.startsWith('/api/'))return route.fulfill({json:{}});
    if(/^\/assets\/[A-Za-z0-9_.\/-]+$/.test(u.pathname)&&!u.pathname.includes('..')){
      try{return route.fulfill({contentType:mime[u.pathname.split('.').pop()]||'application/octet-stream',body:readFileSync(new URL('..'+u.pathname,import.meta.url))});}
      catch{return route.fulfill({status:404});}
    }
    return route.fulfill({status:404});
  });
  const address=origin+'/?'+new URLSearchParams({view:'files',folder:'笔记',scope:'all',favorite:'1',storage:'r2'});
  const shell=page.locator('.nf-browser'),rows=shell.locator('.nf-content:not([inert]) [data-file-origin="index"]:not([inert])');
  const names=()=>rows.evaluateAll(els=>els.map(el=>el.dataset.qlKey).sort());
  const search=shell.getByRole('searchbox',{name:'搜索文件名',exact:true});
  const settle=async()=>{await shell.locator('.nf-sync').waitFor({state:'detached'});await page.evaluate(()=>window.Vue.nextTick());};
  const act=async fn=>{
    await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/list'),fn()]);await settle();
  };
  const removeFacet=async label=>{
    const chip=shell.getByRole('button',{name:'移除筛选：'+label,exact:true});await chip.waitFor();await act(()=>chip.click());await chip.waitFor({state:'detached'});
  };
  const scope=()=>new URL(page.url()).searchParams.get('scope');
  const outcomes=[];
  for(const [first,last] of [['仅收藏','Cloudflare R2'],['Cloudflare R2','仅收藏']]){
    await page.goto(address);await rows.nth(1).waitFor();await settle();assert.deepEqual(await names(),allNames);
    await removeFacet(first);
    const retained={read:reads.at(-1),scope:scope(),names:await names()};
    await removeFacet(last);
    await rows.first().waitFor();await settle();
    const cleared={read:reads.at(-1),scope:scope(),placeholder:await search.getAttribute('placeholder'),names:await names()};
    // Always submit the ordinary next search, even on the red baseline, to measure its real scope.
    await search.fill('期末');await act(()=>search.press('Enter'));
    const searched={read:reads.at(-1),scope:scope(),names:await names()};
    outcomes.push({first,retained,cleared,searched});
  }
  console.log('ordinary last-facet scope:',JSON.stringify(outcomes));
  assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  const local=(q=null)=>({scope:'folder',folder:'笔记',q,storage:null,favorite:null});
  const expect=first=>({first,retained:{read:{scope:'all',folder:null,q:null,storage:first==='仅收藏'?'r2':null,favorite:first==='仅收藏'?null:'1'},scope:'all',names:allNames},
    cleared:{read:local(),scope:null,placeholder:'搜索当前目录',names:localNames},
    searched:{read:local('期末'),scope:null,names:localNames}});
  assert.deepEqual(outcomes,['仅收藏','Cloudflare R2'].map(expect));
});
