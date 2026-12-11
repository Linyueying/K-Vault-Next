#!/usr/bin/env node
import { readPageSource } from './source-pages.mjs';
/**
 * 首页工作台（index.html）专项回归与真实浏览器冒烟测试。
 *
 * 零外部依赖：使用 Node 内置 http + node:test + WebSocket CDP 驱动本地 Chromium/Chrome，
 * 所有接口均为独立本地测试替身，不访问生产后台、不触碰真实文件或凭据。
 *
 * 覆盖：
 *   1. 加载态 / 认证失败（fail-closed + 重试恢复）/ 私有保护门（含登录回跳与导航隐藏）
 *   2. 访客模式 / 管理员已登录 / 开放空间 + 动态站点品牌（/api/site-branding）
 *   3. 状态接口失败（非阻塞重试）与空存储节点、空最近直链、快速直传及清空
 *   4. 亮/暗主题切换与唯一开关校验（不注入多余浮动按钮）
 *   5. 320px / 390px / 1440px 视口无横向溢出、无元素越界、无 JS 报错
 *   6. 移动菜单展开/收起（Esc 与外部点击）及私有态受限链接隐藏
 *   7. 键盘焦点、隔空投送原生 <dialog> 标签键盘切换、Esc 归还焦点与 ?airdrop= 扫码直达
 *
 * 运行：
 *   node --test scripts/test-home-workbench.mjs
 *   CAPTURE_DIR=/tmp/shots node --test scripts/test-home-workbench.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const CAPTURE_DIR = process.env.CAPTURE_DIR || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function findChrome() {
  const envPaths = [process.env.CHROME_PATH, process.env.KVAULT_CHROMIUM].filter(Boolean);
  for (const p of envPaths) if (fs.existsSync(p)) return p;
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class MockApiState {
  constructor() {
    this.reset();
  }
  reset() {
    this.branding = { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' };
    this.authStatus = 200;
    this.authDelayMs = 0;
    this.authBody = {
      authenticated: true,
      authRequired: true,
      guestUpload: { enabled: false, maxDailyUploads: 5 },
      airdrop: { enabled: true, guestAllowed: false, guestReceiveAllowed: true, nodes: ['r2', 'telegram'] },
    };
    this.statusCode = 200;
    this.statusBody = {
      r2: { connected: true, enabled: true, configured: true },
      telegram: { connected: true, enabled: true, configured: true },
      s3: { connected: false, enabled: false, configured: false },
      webdav: { connected: false, enabled: false, configured: false },
      github: { connected: false, enabled: false, configured: false },
      huggingface: { connected: false, enabled: false, configured: false },
      discord: { connected: false, enabled: false, configured: false },
      uploadLimits: {
        r2: { maxBytes: 10 * 1024 * 1024 * 1024, directThreshold: 20 * 1024 * 1024, supportsChunkUpload: true },
        telegram: { maxBytes: 2 * 1024 * 1024 * 1024, directThreshold: 20 * 1024 * 1024, supportsChunkUpload: true },
      },
      webdavServer: { enabled: true, readOnly: false, backend: 'r2', mountPath: '/dav' },
    };
    this.uploadHandler = () => ({ status: 200, body: [{ src: '/file/demo-shot.png' }] });
    this.airdropJoinHandler = () => ({
      status: 404,
      body: { ok: false, error: { code: 'ROOM_NOT_FOUND', message: '取件码不存在或已过期' } },
    });
    this.logoutCalls = 0;
  }
}

function startTestServer(apiState) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    const sendJson = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    if (p === '/api/site-branding') return sendJson(200, apiState.branding);
    if (p === '/api/auth/check') {
      const finish = () => sendJson(apiState.authStatus, apiState.authBody);
      if (apiState.authDelayMs > 0) return setTimeout(finish, apiState.authDelayMs);
      return finish();
    }
    if (p === '/api/status') return sendJson(apiState.statusCode, apiState.statusBody);
    if (p === '/api/auth/logout' && req.method === 'POST') {
      apiState.logoutCalls += 1;
      return sendJson(200, { ok: true });
    }
    if (p === '/upload' && req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        const out = apiState.uploadHandler(req);
        sendJson(out.status, out.body);
      });
      return;
    }
    if (p === '/api/airdrop/join' && req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        const out = apiState.airdropJoinHandler(req);
        sendJson(out.status, out.body);
      });
      return;
    }
    if (p === '/file/demo-shot.png') {
      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
        'base64'
      );
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(png1x1);
      return;
    }

    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const full = path.resolve(ROOT, rel);
    if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, base: `http://127.0.0.1:${addr.port}` });
    });
  });
}

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.events = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        const list = this.events.get(msg.method) || [];
        for (const fn of list) fn(msg.params);
      }
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error');
    }
    return res.result?.value;
  }
  async waitFor(fnExpr, timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await this.eval(`Boolean((${fnExpr})())`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`waitFor timeout: ${fnExpr}`);
  }
  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  async goto(url) {
    const loaded = new Promise((resolve) => {
      const handler = () => {
        const list = this.events.get('Page.loadEventFired') || [];
        this.events.set('Page.loadEventFired', list.filter((x) => x !== handler));
        resolve();
      };
      this.on('Page.loadEventFired', handler);
    });
    await this.send('Page.navigate', { url });
    await loaded;
  }
  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function launchBrowser() {
  const chromePath = findChrome();
  if (!chromePath) return null;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-home-test-'));
  const proc = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome launch timeout: ' + stderr)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const httpBase = wsBrowserUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const list = await (await fetch(`${httpBase}/json/list`)).json();
  const pageTarget = list.find((t) => t.type === 'page');
  assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'expected page target');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const cdp = new CdpSession(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  return {
    cdp,
    async close() {
      cdp.close();
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

test('index.html 静态契约：无外部 CDN、无硬编码品牌死锁、保留核心入口', () => {
  const html = readPageSource('index.html',ROOT);
  assert.match(html, /data-own-theme-toggle/, '必须声明 data-own-theme-toggle');
  assert.match(html, /data-theme-toggle/, '必须提供主题切换按钮');
  assert.match(html, /data-brand-name/, '必须保留动态品牌标记');
  assert.match(html, /\/assets\/js\/branding\.js/, '必须加载 branding.js');
  assert.match(html, /\/assets\/js\/theme\.js/, '必须加载 theme.js');
  assert.match(html, /\/assets\/js\/app-core\.js/, '必须加载 app-core.js');
  assert.match(html, /\/assets\/js\/upload-engine\.js/, '必须加载 upload-engine.js');
  assert.match(html, /data-kv-header/, '必须复用统一顶栏 data-kv-header');
  assert.match(html, /data-workspace-dock/, '无需展开菜单即可使用底栏');
  assert.doesNotMatch(html, /https?:\/\/(cdn\.|unpkg\.|cdnjs\.|fonts\.googleapis\.com)/i, '不得引入外部 CDN');
  for (const href of ['/upload', '/admin/files', '/vault.html', '/webdav.html', '/show.html', '/login.html?redirect=%2F']) {
    assert.ok(html.includes(href), `缺少真实入口链接 ${href}`);
  }
  const faCss = fs.readFileSync(path.join(ROOT, 'assets/vendor/fontawesome/css/all.min.css'), 'utf8');
  const usedIcons = [...new Set([...html.matchAll(/\bfa-([a-z0-9-]+)\b/g)].map((m) => m[1]))];
  const missingIcons = usedIcons.filter((name) => !faCss.includes(`.fa-${name}:`));
  assert.deepEqual(missingIcons, [], `存在子集 FontAwesome 未包含的图标: ${missingIcons.join(', ')}`);
});

test('file icon families separate real folders and formats without interpreting names as markup', () => {
  const src = fs.readFileSync(path.join(ROOT, 'assets/js/app-core.js'), 'utf8');
  const win = {};
  new Function('window', src)(win);
  const { fileIconFamily, fileIconClass } = win.KVault;
  for (const [name, mime, folder, family] of [
    ['archive.PDF', '', true, 'folder'],
    ['README', 'application/octet-stream', false, 'file'],
    ['设计.PDF', 'application/octet-stream', false, 'pdf'],
    ['contract', ' Application/PDF; charset=utf-8', false, 'pdf'],
    ['folder/备份.tar.gz', '', false, 'archive'],
    ['archive', 'application/x-7z-compressed', false, 'archive'],
    ['.zip', '', false, 'file'],
    ['photo.webp', '', false, 'image'],
    ['camera.ts', 'video/mp2t', false, 'video'],
    ['script.TS', '', false, 'code'],
    ['recording.flac', '', false, 'audio'],
    ['letter.docx', '', false, 'document'],
    ['transactions.csv', 'text/plain', false, 'spreadsheet'],
    ['slides.odp', '', false, 'presentation'],
    ['notes.md', '', false, 'text'],
    ['foo.__proto__', '', false, 'file'],
    ['"><img src=x>', '', false, 'file'],
  ]) {
    assert.equal(fileIconFamily(name, mime, folder), family, name);
    assert.equal(fileIconClass(name, mime, folder), 'kv-file-icon kv-file-icon--' + family);
  }
});

const chromeAvailable = Boolean(findChrome());

test('浏览器端到端验收：状态、鉴权可见性、品牌、主题、响应式溢出、移动菜单与隔空投送', { skip: !chromeAvailable }, async (t) => {
  const api = new MockApiState();
  const { server, base } = await startTestServer(api);
  const browser = await launchBrowser();
  const { cdp } = browser;
  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'exception';
    pageErrors.push(desc);
  });

  t.after(async () => {
    await browser.close();
    server.close();
  });

  // 1. 加载态不泄露工作台与受限导航
  await t.test('加载态：鉴权返回前显示加载态且不泄露工作台入口', async () => {
    api.reset();
    api.authDelayMs = 450;
    await cdp.setViewport(1440, 900);
    const navP = cdp.goto(`${base}/`);
    await navP;
    const loadingState = await cdp.eval(`(() => ({
      loadingVisible: !document.getElementById('workspaceLoading').hidden,
      mainHidden: document.getElementById('workspaceMain').hidden,
      gateHidden: document.getElementById('privateGate').hidden,
      authNavVisible: [...document.querySelectorAll('[data-auth-only]')].filter(el => !el.hidden).length
    }))()`);
    assert.equal(loadingState.loadingVisible, true);
    assert.equal(loadingState.mainHidden, true);
    assert.equal(loadingState.gateHidden, true);
    assert.equal(loadingState.authNavVisible, 0);

    await cdp.waitFor(`() => !document.getElementById('workspaceMain').hidden`);
  });

  // 2. 认证失败 fail-closed + 重试恢复
  await t.test('失败态：认证服务异常时 fail-closed 且可重试恢复', async () => {
    api.reset();
    api.authStatus = 503;
    api.authBody = { authenticated: false, authRequired: true, error: 'Session verification unavailable' };
    await cdp.goto(`${base}/`);
    await cdp.waitFor(`() => !document.getElementById('workspaceError').hidden`);

    const errSnap = await cdp.eval(`(() => ({
      errorVisible: !document.getElementById('workspaceError').hidden,
      errorText: document.getElementById('workspaceErrorText').textContent,
      mainHidden: document.getElementById('workspaceMain').hidden,
      authNavVisible: [...document.querySelectorAll('[data-auth-only]')].filter(el => !el.hidden).length
    }))()`);
    assert.equal(errSnap.errorVisible, true);
    assert.match(errSnap.errorText, /Session verification unavailable/);
    assert.equal(errSnap.mainHidden, true);
    assert.equal(errSnap.authNavVisible, 0);

    // 恢复服务并点击重试
    api.reset();
    await cdp.eval(`document.getElementById('retryInitBtn').click()`);
    await cdp.waitFor(`() => !document.getElementById('workspaceMain').hidden`);
  });

  // 3. 私有空间访问保护、登录返回与移动菜单受限导航隐藏
  await t.test('私有访问保护：门面可见、登录保留回跳、移动菜单隐藏受限链接', async () => {
    api.reset();
    api.authBody = {
      authenticated: false,
      authRequired: true,
      airdrop: { enabled: true, guestAllowed: false, guestReceiveAllowed: true, nodes: ['r2'] },
    };
    api.statusCode = 401;
    api.statusBody = { error: 'LOGIN_REQUIRED', authenticated: false, requireLogin: true };

    await cdp.setViewport(390, 844);
    await cdp.goto(`${base}/?from=test`);
    await cdp.waitFor(`() => !document.getElementById('privateGate').hidden`);

    const gateSnap = await cdp.eval(`(() => ({
      gateVisible: !document.getElementById('privateGate').hidden,
      mainHidden: document.getElementById('workspaceMain').hidden,
      loginHref: document.getElementById('loginNavBtn').getAttribute('href'),
      gateLoginHref: document.getElementById('gateLoginBtn').getAttribute('href'),
      gateAirdropVisible: !document.getElementById('gateAirdropBtn').hidden,
      authNavVisible: [...document.querySelectorAll('[data-auth-only]')].filter(el => !el.hidden).length,
      navLinks: [...document.querySelectorAll('[data-workspace-dock] a')].filter(a => !a.hidden).map(a => a.getAttribute('href'))
    }))()`);
    assert.equal(gateSnap.gateVisible, true);
    assert.equal(gateSnap.mainHidden, true);
    assert.equal(gateSnap.loginHref, '/login.html?redirect=%2F%3Ffrom%3Dtest');
    assert.equal(gateSnap.gateLoginHref, '/login.html?redirect=%2F%3Ffrom%3Dtest');
    assert.equal(gateSnap.gateAirdropVisible, true);
    assert.equal(gateSnap.authNavVisible, 0);
    assert.deepEqual(gateSnap.navLinks, ['/', '/admin/files', '/admin/system']);

    if (CAPTURE_DIR) await cdp.screenshot(path.join(CAPTURE_DIR, 'private-gate-390.png'));
  });

  // 4. 访客模式权限边界
  await t.test('访客模式：展示访客状态与后台需登录徽标，隔空投送仅允许接收', async () => {
    api.reset();
    api.authBody = {
      authenticated: false,
      authRequired: true,
      guestUpload: { enabled: true, maxDailyUploads: 8 },
      airdrop: { enabled: true, guestAllowed: false, guestReceiveAllowed: true, nodes: ['r2'] },
    };
    api.statusBody = {
      telegram: { connected: false, enabled: true, configured: true },
      guestUpload: { enabled: true, maxDailyUploads: 8 },
      uploadLimits: { telegram: { maxBytes: 2 * 1024 * 1024 * 1024, directThreshold: 20 * 1024 * 1024, supportsChunkUpload: true } },
    };
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${base}/`);
    await cdp.waitFor(`() => !document.getElementById('workspaceMain').hidden`);

    const guestSnap = await cdp.eval(`(() => ({
      loginVisible: !document.getElementById('loginNavBtn').hidden,
      logoutHidden: document.getElementById('logoutNavBtn').hidden,
      adminBadge: document.getElementById('adminBadge').textContent.trim(),
      airdropBadge: document.getElementById('airdropBadge').textContent.trim(),
      sendDisabled: document.getElementById('openAirdropSend').disabled,
      recvDisabled: document.getElementById('openAirdropRecv').disabled,
      stripText: document.getElementById('statusStrip').textContent
    }))()`);
    assert.equal(guestSnap.loginVisible, true);
    assert.equal(guestSnap.logoutHidden, true);
    assert.equal(guestSnap.adminBadge, '需登录');
    assert.equal(guestSnap.airdropBadge, '仅支持接收');
    assert.equal(guestSnap.sendDisabled, true);
    assert.equal(guestSnap.recvDisabled, false);
    assert.match(guestSnap.stripText, /访客模式/);
    assert.match(guestSnap.stripText, /每日上限 8 次/);
  });

  // 5. 管理员已登录 + 动态品牌 + 状态失败重试 + 空存储节点
  await t.test('动态品牌、状态异常重试与空存储节点提示', async () => {
    api.reset();
    api.branding = { siteName: '青瓷云台', siteTitle: '青瓷云台 · 工作台' };
    api.statusCode = 500;
    api.statusBody = { error: 'status unavailable' };
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${base}/`);
    await cdp.waitFor(`() => !document.getElementById('workspaceMain').hidden`);
    await cdp.waitFor(`() => document.title === '青瓷云台 · 工作台'`);

    const brandAndErr = await cdp.eval(`(() => ({
      title: document.title,
      brands: [...document.querySelectorAll('[data-brand-name]')].map(el => el.textContent.trim()),
      alertVisible: !document.getElementById('statusAlert').hidden,
      uploadBadge: document.getElementById('uploadLimitBadge').textContent.trim()
    }))()`);
    assert.equal(brandAndErr.title, '青瓷云台 · 工作台');
    assert.deepEqual(brandAndErr.brands, ['青瓷云台','青瓷云台'], 'header and footer follow the saved brand; no third hero wordmark');
    assert.equal(brandAndErr.alertVisible, true);
    assert.equal(brandAndErr.uploadBadge, '状态暂不可用');

    // 切到空存储节点并点击重试
    api.statusCode = 200;
    api.statusBody = {
      r2: { configured: false, enabled: false },
      telegram: { configured: false, enabled: false },
      uploadLimits: {},
      webdavServer: { enabled: false },
    };
    await cdp.eval(`document.getElementById('retryStatusBtn').click()`);
    await cdp.waitFor(`() => document.getElementById('statusAlert').hidden`);

    const emptyNodes = await cdp.eval(`(() => ({
      uploadBadge: document.getElementById('uploadLimitBadge').textContent.trim(),
      quickDisabled: document.getElementById('quickUploadBtn').disabled,
      nodesText: document.getElementById('nodeTags').textContent
    }))()`);
    assert.equal(emptyNodes.uploadBadge, '未配置节点');
    assert.equal(emptyNodes.quickDisabled, true);
    assert.match(emptyNodes.nodesText, /暂未检测到已启用的存储节点/);
  });

  // 6. 完整工作台：浅/深主题、320/390/1440px 无横向溢出、移动菜单、最近直链与快速直传
  await t.test('浅/深色主题、多视口零横向溢出、移动菜单与快速直传', async () => {
    api.reset();
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${base}/`);
    await cdp.waitFor(`() => !document.getElementById('workspaceMain').hidden`);

    // 确认主题开关唯一且未注入浮动按钮
    const themeAudit = await cdp.eval(`(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      toggles: document.querySelectorAll('[data-theme-toggle]').length,
      floating: document.querySelectorAll('.theme-floating-toggle').length
    }))()`);
    assert.equal(themeAudit.theme, 'light');
    assert.equal(themeAudit.toggles, 1);
    assert.equal(themeAudit.floating, 0);

    // 验证空态最近直链 + 快速直传后展示与清空
    const beforeRecent = await cdp.eval(`(() => ({
      emptyVisible: !document.getElementById('recentEmpty').hidden,
      clearHidden: document.getElementById('clearRecentBtn').hidden
    }))()`);
    assert.equal(beforeRecent.emptyVisible, true);
    assert.equal(beforeRecent.clearHidden, true);

    // 模拟通过快速直传 input 上传一个小文件（验证真实 /upload 流程 + 长文件名不溢出）
    await cdp.eval(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(64)], 'IMG_20261206_very_long_filename_for_overflow_check_0123456789.png', { type: 'image/png' }));
      const input = document.getElementById('quickUploadInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));
    })()`);
    await cdp.waitFor(`() => !document.getElementById('recentList').hidden`);

    const afterUpload = await cdp.eval(`(() => ({
      statusTitle: document.getElementById('quickUploadStatusTitle').textContent,
      recentCount: document.querySelectorAll('#recentList .home-recent-item').length,
      clearVisible: !document.getElementById('clearRecentBtn').hidden
    }))()`);
    assert.match(afterUpload.statusTitle, /已上传/);
    assert.equal(afterUpload.recentCount, 1);
    assert.equal(afterUpload.clearVisible, true);

    await cdp.eval(`(() => {
      const key = 'kv_home_history';
      const existing = JSON.parse(localStorage.getItem(key));
      const names = ['说明.PDF', '备份.tar.gz', '无后缀'];
      localStorage.setItem(key, JSON.stringify(existing.concat(names.map((name, i) => ({
        name, src:'/file/mock-' + i, type:'application/octet-stream', ts:Date.now()
      })))));
    })()`);
    await cdp.goto(`${base}/`);
    await cdp.waitFor(`() => document.querySelectorAll('#recentList .home-recent-item').length === 4`);
    const icons = await cdp.eval(`Promise.all([...document.querySelectorAll('#recentList .kv-file-icon:not(.kv-file-icon--image)')].map(async icon => {
      const mask = getComputedStyle(icon).maskImage;
      const image = new Image();
      image.src = mask.slice(5, -2);
      await image.decode();
      return {family:icon.className.split('--').pop(), drawn:icon.getBoundingClientRect().width > 0 && image.naturalWidth > 0};
    }))`);
    assert.deepEqual(icons, ['pdf','archive','file'].map(family => ({family, drawn:true})));

    // 测量 1440 / 390 / 320 浅色 & 深色横向溢出
    const measureOverflow = async (label) => {
      const m = await cdp.eval(`(() => {
        const vw = window.innerWidth;
        const doc = document.scrollingElement;
        const offenders = [];
        for (const el of document.querySelectorAll('body *')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          if (cs.position !== 'static' && cs.position !== 'relative') continue;
          if (r.right > vw + 1) {
            offenders.push(el.tagName.toLowerCase() + '.' + String(el.className).split(/\\s+/).slice(0, 2).join('.') + '(+' + Math.round(r.right - vw) + 'px)');
          }
        }
        return { vw, scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, offenders: offenders.slice(0, 8) };
      })()`);
      assert.ok(m.scrollWidth <= m.clientWidth, `${label} 出现横向滚动: scrollWidth=${m.scrollWidth} > clientWidth=${m.clientWidth}`);
      assert.equal(m.offenders.length, 0, `${label} 元素越界: ${m.offenders.join(', ')}`);
    };

    for (const theme of ['light', 'dark']) {
      await cdp.eval(`window.ThemeManager.setTheme('${theme}')`);
      await new Promise((r) => setTimeout(r, 320));
      // 校验主按钮链接文字与背景色区分清晰，不被全局 a 样式覆盖
      const primaryBtnColors = await cdp.eval(`(() => {
        const el = document.getElementById('quickUploadBtn');
        const cs = getComputedStyle(el);
        return { color: cs.color, bg: cs.backgroundColor };
      })()`);
      assert.notEqual(primaryBtnColors.color, primaryBtnColors.bg, `${theme} 主题下主按钮文字与背景同色`);
      if (theme === 'light') {
        assert.equal(primaryBtnColors.color, 'rgb(247, 250, 253)', `浅色主按钮文字色应为 --action-text，实际 ${primaryBtnColors.color}`);
      } else {
        assert.equal(primaryBtnColors.color, 'rgb(15, 28, 46)', `深色主按钮文字色应为 --action-text，实际 ${primaryBtnColors.color}`);
      }
      for (const vp of [[1440, 900], [390, 844], [320, 568]]) {
        await cdp.setViewport(vp[0], vp[1]);
        await new Promise((r) => setTimeout(r, 120));
        await measureOverflow(`${theme}-${vp[0]}px`);
        if (CAPTURE_DIR && (vp[0] === 1440 || vp[0] === 390 || (vp[0] === 320 && theme === 'light'))) {
          await cdp.screenshot(path.join(CAPTURE_DIR, `home-${theme}-${vp[0]}.png`));
        }
      }
    }

    // 三栏原生链接无需打开移动菜单，保留键盘和 44px 点击区。
    await cdp.eval(`window.ThemeManager.setTheme('light')`);
    await cdp.setViewport(390, 844);
    const navSnap = await cdp.eval(`(() => {
      const nav = document.querySelector('[data-workspace-dock]');
      const links = [...nav.querySelectorAll('a')];
      links[0].focus();
      links[0].dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));
      return {labels:links.map(a=>a.textContent.trim()),focus:document.activeElement.textContent.trim(),
        fits:links.every(a=>{const r=a.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.height>=44;})};
    })()`);
    assert.deepEqual(navSnap, {labels:['首页','文件','设置'],focus:'设置',fits:true});
    if (CAPTURE_DIR) await cdp.screenshot(path.join(CAPTURE_DIR, 'home-dock-390.png'));

    // 清空最近直链回到空态
    await cdp.eval(`document.getElementById('clearRecentBtn').click()`);
    const cleared = await cdp.eval(`(() => ({
      emptyVisible: !document.getElementById('recentEmpty').hidden,
      listHidden: document.getElementById('recentList').hidden
    }))()`);
    assert.equal(cleared.emptyVisible, true);
    assert.equal(cleared.listHidden, true);
  });

  // 7. 隔空投送弹窗键盘交互、焦点归还与 ?airdrop=123456 错误提取
  await t.test('隔空投送原生对话框：键盘切换页签、Esc 归还焦点与扫码参数直达', async () => {
    api.reset();
    await cdp.setViewport(1440, 900);
    await cdp.goto(`${base}/`);
    await cdp.waitFor(`() => !document.getElementById('workspaceMain').hidden`);

    await cdp.eval(`document.getElementById('openAirdropSend').focus(); document.getElementById('openAirdropSend').click();`);
    await cdp.waitFor(`() => document.getElementById('airdropModal').open`);
    await new Promise((r) => setTimeout(r, 80));

    // 用 ArrowRight 在 tablist 内切换到接收页签
    await cdp.eval(`(() => {
      const tab = document.getElementById('airdropTabSend');
      tab.focus();
      tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    })()`);
    const tabSwitched = await cdp.eval(`(() => ({
      recvSelected: document.getElementById('airdropTabRecv').getAttribute('aria-selected'),
      recvPaneActive: document.getElementById('airdropPaneRecv').classList.contains('is-active')
    }))()`);
    assert.equal(tabSwitched.recvSelected, 'true');
    assert.equal(tabSwitched.recvPaneActive, true);
    if (CAPTURE_DIR) await cdp.screenshot(path.join(CAPTURE_DIR, 'airdrop-dialog-1440.png'));

    // 触发 cancel（Esc）关闭并归还焦点到 openAirdropSend
    await cdp.eval(`document.getElementById('airdropModal').dispatchEvent(new Event('cancel', { cancelable: true }))`);
    const afterClose = await cdp.eval(`(() => ({
      open: document.getElementById('airdropModal').open,
      activeId: document.activeElement && document.activeElement.id
    }))()`);
    assert.equal(afterClose.open, false);
    assert.equal(afterClose.activeId, 'openAirdropSend');

    // ?airdrop=123456 自动打开接收页签并可读展示错误（非 [object Object]）
    await cdp.goto(`${base}/?airdrop=123456`);
    await cdp.waitFor(`() => document.getElementById('airdropModal').open`);
    const prefilled = await cdp.eval(`document.getElementById('airdropCodeInput').value`);
    assert.equal(prefilled, '123456');

    await cdp.eval(`document.getElementById('airdropRecvBtn').click()`);
    await cdp.waitFor(`() => document.getElementById('airdropRecvInfo').textContent.includes('取件码不存在')`);
    const recvErr = await cdp.eval(`document.getElementById('airdropRecvInfo').textContent`);
    assert.doesNotMatch(recvErr, /\[object Object\]/);
  });

  await t.test('首页模板：快捷入口跟随权限和服务，最近直链只指向本浏览器', async () => {
    api.reset();
    await cdp.setViewport(390, 844);
    await cdp.goto(base + '/');
    await cdp.waitFor("() => !document.getElementById('workspaceMain').hidden");
    const shape = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('.home-shortcut-row')];
      const active = row => [...row.querySelectorAll('.home-shortcut')].filter(el => el.getClientRects().length > 0);
      const rendered = rows.map(row => active(row).map(el => el.getBoundingClientRect()));
      const form = document.querySelector('#homeSearch');
      return {labels: rows.map(row => active(row).map(el => el.textContent.trim())),
        twoRows: rendered.every(rr => rr.length === 4 && rr.every(r => Math.abs(r.top - rr[0].top) < 1)) &&
          rendered[0][3].bottom <= rendered[1][0].top,
        hero: [...document.querySelectorAll('.home-hero h1')].map(el => el.textContent),
        actualSubmit: [form.method, new URL(form.action).pathname, form.elements.namedItem('scope').value],
        label: document.querySelector('#recentSection .home-section-desc').textContent,
        transfer: document.querySelector('.home-transfers').getAttribute('href')};
    })()`);
    assert.deepEqual(shape.labels, [['图片','视频','音频','其他文件'],['隔空投送','分享与收件','密码库','外部接入']]);
    assert.equal(shape.twoRows, true);
    assert.deepEqual(shape.hero, ['我的云盘']);
    assert.deepEqual(shape.actualSubmit, ['get','/admin/files','all']);
    assert.match(shape.label, /仅此浏览器/);
    assert.equal(shape.transfer, '/admin/transfers');

    const blank = await cdp.eval(`(() => {
      const form = document.getElementById('homeSearch'), q = form.elements.namedItem('q');
      q.value = '  '; form.requestSubmit();
      const invalid = !q.validity.valid;
      q.value = '年末 计划'; q.dispatchEvent(new Event('input', {bubbles:true}));
      return {invalid, recovered:q.validity.valid, path:location.pathname};
    })()`);
    assert.deepEqual(blank, {invalid:true, recovered:true, path:'/'});

    api.authBody = {authenticated:false, authRequired:false, airdrop:{enabled:false, nodes:[]}};
    await cdp.goto(base + '/');
    await cdp.waitFor("() => !document.getElementById('workspaceMain').hidden");
    const publicView = await cdp.eval(`(() => {
      const visible = el => Boolean(el.getClientRects().length);
      return {privateElements:[...document.querySelectorAll('[data-auth-only]')].some(visible),
        tools:[...document.querySelectorAll('.home-shortcut')].filter(visible).map(el => el.textContent.trim()),
        upload:visible(document.getElementById('quickUploadBtn'))};
    })()`);
    assert.deepEqual(publicView, {privateElements:false, tools:['上传台','公开展示','密码库','外部接入'], upload:true});
  });

  assert.equal(pageErrors.length, 0, `页面存在未捕获 JS 异常: ${pageErrors.join(' | ')}`);
});
