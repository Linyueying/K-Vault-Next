// 同步状态点 —— 三态 + 失败重试 2 次 + 点击说明 + KV 证据验证（admin.html + upload.html）
//
// 本脚本断言：
//   A. 两个页面都存在 .sync-dot，且初始为 idle（自动隐藏）
//   B. 目录写入进行中 -> 黄点（is-syncing）；云端确认后 -> 绿点（is-synced）
//   B2. KV 传播延迟模拟（fresh 读回旧数据）-> 黄点持续不变绿 + 乐观界面保持；
//       传播窗口过后拿到确切证据 -> 绿点
//   C/D. 失败时自动重试 2 次（共 3 次写请求）-> 红点常驻 + 「同步失败」toast
//   E. 读操作不驱动状态点 + 点击圆点弹出含「网络往返」的说明弹窗
//   F. 全过程无 JS 报错
//
// 前置：wrangler pages dev（带 KV + R2 绑定）跑在 BASE。
// 用法：BASE=http://localhost:8099 node scripts/verify/sync-status.mjs
import { loadPlaywright, findChrome } from './_playwright.mjs';

const BASE = process.env.BASE || 'http://localhost:8099';
const USER = process.env.BASIC_USER || 'admin';
const PASS = process.env.BASIC_PASS || '123';

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const results = [];
const log = (ok, name, detail) => {
  results.push({ ok, name, detail });
  console.log(`${ok ? '  [OK]  ' : '[FAIL] '} ${name}${detail ? '  — ' + detail : ''}`);
};

async function openPage(path, opts = {}) {
  const { latency = 0, failFolderWrite = false, staleFreshMs = 0 } = opts;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).split('\n')[0]));

  await page.goto(`${BASE}/${path}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async ({ u, p }) => {
    await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p }),
    });
  }, { u: USER, p: PASS });

  let writeCount = 0;
  let lastWriteAt = 0;
  let staleBody = null;
  await page.route('**/api/manage/folders**', async (route) => {
    const req = route.request();
    const m = req.method();
    if (m !== 'GET') {
      writeCount += 1;
      lastWriteAt = Date.now();
      if (failFolderWrite) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: 'verify: simulated failure' }),
        });
        return;
      }
      if (latency > 0) await new Promise((r) => setTimeout(r, latency));
      await route.continue();
      return;
    }
    const isFresh = new URL(req.url()).searchParams.get('fresh') === '1';
    if (isFresh && staleFreshMs > 0 && lastWriteAt > 0 && Date.now() - lastWriteAt < staleFreshMs) {
      if (latency > 0) await new Promise((r) => setTimeout(r, latency));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: staleBody || JSON.stringify({ success: true, folders: [] }),
      });
      return;
    }
    if (latency > 0) await new Promise((r) => setTimeout(r, latency));
    const resp = await route.fetch();
    if (!isFresh) { try { staleBody = await resp.text(); } catch { /* ignore */ } }
    await route.fulfill({ response: resp });
  });

  await page.goto(`${BASE}/${path}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  return { ctx, page, errors, writeCount: () => writeCount };
}

async function dotState(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.sync-dot');
    if (!el) return 'missing';
    if (el.classList.contains('is-syncing')) return 'syncing';
    if (el.classList.contains('is-synced')) return 'synced';
    if (el.classList.contains('is-failed')) return 'failed';
    return 'idle';
  });
}

async function waitDot(page, want, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await dotState(page)) === want) return Date.now() - t0;
    await page.waitForTimeout(30);
  }
  return -1;
}

async function sawDot(page, want, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await dotState(page)) === want) return true;
    await page.waitForTimeout(15);
  }
  return false;
}

// ============================== admin.html ==============================
async function testAdmin() {
  console.log('\n=== admin.html ===');

  // --- A. 存在 + 初始 idle（隐藏） ---
  {
    const { ctx, page, errors } = await openPage('admin.html');
    const has = await page.locator('.sync-dot').count();
    log(has > 0, 'admin 存在同步状态点', has > 0 ? `找到 ${has} 个` : '未找到');
    const st = await dotState(page);
    log(st === 'idle' || st === 'syncing' || st === 'synced', 'admin 初始态合法', st);
    await page.waitForTimeout(2500);
    const hidden = !(await page.locator('.sync-dot-btn').first().isVisible().catch(() => true));
    log(hidden, 'admin idle 态圆点自动隐藏', hidden ? '已隐藏' : '仍然可见');
    log(errors.length === 0, 'admin 首屏无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- B. 成功链路：黄 -> 绿 ---
  {
    const { ctx, page, errors } = await openPage('admin.html', { latency: 700 });
    await page.waitForTimeout(1200);
    const name = `sync-admin-${Date.now()}`;
    await page.locator('button[title="新建文件夹"]').first().click({ force: true });
    await page.waitForTimeout(350);
    await page.locator('.dialog-input').fill(name);
    await page.locator('.dialog-actions .btn--primary').click({ force: true });

    const sawYellow = await sawDot(page, 'syncing', 4000);
    log(sawYellow, 'admin 写入中显示黄点(is-syncing)', sawYellow ? '已捕获' : '未捕获');

    const ms = await waitDot(page, 'synced', 12000);
    log(ms >= 0, 'admin 成功后显示绿点(is-synced)', ms < 0 ? '未达到' : `${ms}ms`);
    log(errors.length === 0, 'admin 成功链路无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- B2. KV 传播延迟：写成功但 fresh 读回旧数据 -> 黄点持续，拿到证据才变绿 ---
  {
    const { ctx, page, errors } = await openPage('admin.html', { staleFreshMs: 4000 });
    await page.waitForTimeout(1200);
    const name = `sync-admev-${Date.now()}`;
    await page.locator('button[title="新建文件夹"]').first().click({ force: true });
    await page.waitForTimeout(350);
    await page.locator('.dialog-input').fill(name);
    await page.locator('.dialog-actions .btn--primary').click({ force: true });

    await page.waitForTimeout(2600);
    const during = await dotState(page);
    log(during === 'syncing', 'admin KV 未确认期间黄点持续不变绿', during);
    const optVis = await page.locator(`.is-folder .card-name:has-text("${name}"), .is-folder .row-name:has-text("${name}")`)
      .first().isVisible().catch(() => false);
    log(optVis, 'admin 验证期间乐观目录仍在界面', optVis ? '保持乐观' : '被旧数据冲掉');

    const ms = await waitDot(page, 'synced', 15000);
    log(ms >= 0, 'admin 拿到确切 KV 证据后变绿', ms < 0 ? '未达到' : `${ms}ms`);
    log(errors.length === 0, 'admin 验证链路无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- C/D. 失败链路：重试 2 次 -> 红点 + toast ---
  {
    const { ctx, page, errors, writeCount } = await openPage('admin.html', { failFolderWrite: true });
    await page.waitForTimeout(1200);
    const name = `sync-adminfail-${Date.now()}`;
    await page.locator('button[title="新建文件夹"]').first().click({ force: true });
    await page.waitForTimeout(350);
    await page.locator('.dialog-input').fill(name);
    await page.locator('.dialog-actions .btn--primary').click({ force: true });

    const ms = await waitDot(page, 'failed', 15000);
    log(ms >= 0, 'admin 失败后显示红点(is-failed)', ms < 0 ? '未达到' : `${ms}ms`);

    const toastText = await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
    log(/同步失败/.test(toastText), 'admin 失败弹出 toast 提示', toastText || '无 toast');

    await page.waitForTimeout(1200);
    const n = writeCount();
    log(n === 3, 'admin 失败自动重试共 3 次尝试', `观察到 ${n} 次写请求`);

    await page.waitForTimeout(2500);
    const still = await dotState(page);
    log(still === 'failed', 'admin 红点常驻不自动消失', still);
    log(errors.length === 0, 'admin 失败链路无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- E. 读操作不驱动状态点 + 点击圆点 -> 说明弹窗 ---
  {
    const { ctx, page, errors } = await openPage('admin.html');
    await page.waitForTimeout(1500);
    await page.evaluate(async () => {
      const app = document.querySelector('#app')._vnode.component.proxy;
      if (typeof app.loadFolders === 'function') await app.loadFolders();
    });
    await page.waitForTimeout(1500);
    const stAfterRead = await dotState(page);
    log(stAfterRead === 'idle', 'admin 读操作不驱动状态点（保持隐藏）', stAfterRead);

    const name = `sync-admex-${Date.now()}`;
    await page.locator('button[title="新建文件夹"]').first().click({ force: true });
    await page.waitForTimeout(350);
    await page.locator('.dialog-input').fill(name);
    await page.locator('.dialog-actions .btn--primary').click({ force: true });
    let opened = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 10000 && !opened) {
      const visible = await page.locator('.sync-dot-btn').first().isVisible().catch(() => false);
      if (visible) {
        await page.locator('.sync-dot-btn').first().click({ force: true }).catch(() => {});
        await page.waitForTimeout(500);
        opened = (await page.locator('.dialog-overlay').count()) > 0;
        if (!opened) await page.waitForTimeout(300);
      } else {
        await page.waitForTimeout(200);
      }
    }
    const body = await page.evaluate(() => document.body.innerText);
    log(opened, 'admin 点击圆点弹出说明弹窗', opened ? '已弹出' : '未弹出（含重试）');
    log(/同步/.test(body) && /网络往返/.test(body),
        'admin 说明文案含「延迟不可避免」的解释',
        /网络往返/.test(body) ? '含网络往返说明' : '缺少关键说明');
    log(errors.length === 0, 'admin 弹窗无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }
}

// ============================== upload.html ==============================
async function testUpload() {
  console.log('\n=== upload.html ===');

  const openFolderTab = async (page) => {
    await page.locator('[data-upload-tool="options"]').first().click({ force: true });
    await page.waitForTimeout(450);
    const tab = page.locator('.drawer-tab', { hasText: '上传目录' }).first();
    if (await tab.count()) {
      await tab.click({ force: true });
      await page.waitForTimeout(450);
    }
  };

  // --- A ---
  {
    const { ctx, page, errors } = await openPage('upload.html');
    await openFolderTab(page);
    const has = await page.locator('.sync-dot').count();
    log(has > 0, 'upload 存在同步状态点', has > 0 ? `找到 ${has} 个` : '未找到');
    await page.waitForTimeout(2500);
    const hidden = !(await page.locator('.sync-dot-btn').first().isVisible().catch(() => true));
    log(hidden, 'upload idle 态圆点自动隐藏', hidden ? '已隐藏' : '仍然可见');
    log(errors.length === 0, 'upload 首屏无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- B ---
  {
    const { ctx, page, errors } = await openPage('upload.html', { latency: 700 });
    await openFolderTab(page);
    await page.waitForTimeout(1000);
    const name = `sync-upload-${Date.now()}`;
    await page.locator('.folder-new-trigger').click({ force: true });
    await page.waitForTimeout(300);
    await page.locator('.folder-new input').first().fill(name);
    await page.locator('.folder-new .btn--primary').click({ force: true });

    const sawYellow = await sawDot(page, 'syncing', 4000);
    log(sawYellow, 'upload 写入中显示黄点(is-syncing)', sawYellow ? '已捕获' : '未捕获');
    const ms = await waitDot(page, 'synced', 12000);
    log(ms >= 0, 'upload 成功后显示绿点(is-synced)', ms < 0 ? '未达到' : `${ms}ms`);
    log(errors.length === 0, 'upload 成功链路无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- B2 ---
  {
    const { ctx, page, errors } = await openPage('upload.html', { staleFreshMs: 4000 });
    await openFolderTab(page);
    await page.waitForTimeout(1000);
    const name = `sync-uploadev-${Date.now()}`;
    await page.locator('.folder-new-trigger').click({ force: true });
    await page.waitForTimeout(300);
    await page.locator('.folder-new input').first().fill(name);
    await page.locator('.folder-new .btn--primary').click({ force: true });

    await page.waitForTimeout(2600);
    const during = await dotState(page);
    log(during === 'syncing', 'upload KV 未确认期间黄点持续不变绿', during);
    const optVis = await page.locator(`.tree-row__name:has-text("${name}")`).first().isVisible().catch(() => false);
    log(optVis, 'upload 验证期间乐观目录仍在界面', optVis ? '保持乐观' : '被旧数据冲掉');

    const ms = await waitDot(page, 'synced', 15000);
    log(ms >= 0, 'upload 拿到确切 KV 证据后变绿', ms < 0 ? '未达到' : `${ms}ms`);
    log(errors.length === 0, 'upload 验证链路无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- C/D ---
  {
    const { ctx, page, errors, writeCount } = await openPage('upload.html', { failFolderWrite: true });
    await openFolderTab(page);
    await page.waitForTimeout(1000);
    const name = `sync-uploadfail-${Date.now()}`;
    await page.locator('.folder-new-trigger').click({ force: true });
    await page.waitForTimeout(300);
    await page.locator('.folder-new input').first().fill(name);
    await page.locator('.folder-new .btn--primary').click({ force: true });

    const ms = await waitDot(page, 'failed', 15000);
    log(ms >= 0, 'upload 失败后显示红点(is-failed)', ms < 0 ? '未达到' : `${ms}ms`);

    const toastText = await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
    log(/同步失败/.test(toastText), 'upload 失败弹出 toast 提示', toastText || '无 toast');

    await page.waitForTimeout(1200);
    const n = writeCount();
    log(n === 3, 'upload 失败自动重试共 3 次尝试', `观察到 ${n} 次写请求`);
    await page.waitForTimeout(2500);
    const still = await dotState(page);
    log(still === 'failed', 'upload 红点常驻不自动消失', still);
    log(errors.length === 0, 'upload 失败链路无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }

  // --- E ---
  {
    const { ctx, page, errors } = await openPage('upload.html');
    await openFolderTab(page);
    await page.waitForTimeout(1000);
    await page.locator('button[title="从云端同步目录"]').first().click({ force: true }).catch(() => {});
    await page.waitForTimeout(2000);
    const stAfterRead = await dotState(page);
    log(stAfterRead === 'idle', 'upload 读操作不驱动状态点（保持隐藏）', stAfterRead);

    const name = `sync-uploadex-${Date.now()}`;
    await page.locator('.folder-new-trigger').click({ force: true });
    await page.waitForTimeout(300);
    await page.locator('.folder-new input').first().fill(name);
    await page.locator('.folder-new .btn--primary').click({ force: true });
    let opened = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 10000 && !opened) {
      const visible = await page.locator('.sync-dot-btn').first().isVisible().catch(() => false);
      if (visible) {
        await page.locator('.sync-dot-btn').first().click({ force: true }).catch(() => {});
        await page.waitForTimeout(500);
        opened = (await page.locator('.modal--dialog.dlg').count()) > 0;
        if (!opened) await page.waitForTimeout(300);
      } else {
        await page.waitForTimeout(200);
      }
    }
    const body = await page.evaluate(() => document.body.innerText);
    log(opened, 'upload 点击圆点弹出说明弹窗', opened ? '已弹出' : '未弹出（含重试）');
    log(/同步/.test(body) && /网络往返/.test(body),
        'upload 说明文案含「延迟不可避免」的解释',
        /网络往返/.test(body) ? '含网络往返说明' : '缺少关键说明');
    log(errors.length === 0, 'upload 弹窗无 JS 报错', errors.join(' | ') || '无');
    await ctx.close();
  }
}

await testAdmin();
await testUpload();

await browser.close();

const bad = results.filter((r) => !r.ok).length;
console.log('-'.repeat(64));
console.log(bad === 0 ? `全部通过（${results.length} 项）` : `异常 ${bad} / ${results.length} 项`);
process.exit(bad === 0 ? 0 : 1);
