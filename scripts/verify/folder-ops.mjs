// 目录操作（新建 / 删除）—— 乐观更新与秒级响应回归（admin.html + upload.html）
//
// 本脚本断言（核心是「耗时与网络延迟解耦」）：
//   A. 新建目录：确认后目录出现在界面（admin 文件夹卡片/行、upload 抽屉目录树）
//   B. 删除目录：确认后目录从界面消失
//   C. 叠加人为网络延迟后，A/B 的界面响应耗时不应随之增长（UI 不等后端）
//   D. 后端失败时能回滚（乐观更新的安全网）
//   E. 全过程无 JS 报错
//
// 前置：wrangler pages dev（带 KV + R2 绑定）跑在 BASE，已登录可用。
// 用法：
//   BASE=http://localhost:8099 node scripts/verify/folder-ops.mjs
//   加 SIM_LATENCY=1 可启用网络延迟对照（更慢，但证明力更强）
import { loadPlaywright, findChrome } from './_playwright.mjs';

const BASE = process.env.BASE || 'http://localhost:8099';
const USER = process.env.BASIC_USER || 'admin';
const PASS = process.env.BASIC_PASS || '123';
const SIM_LATENCY = process.env.SIM_LATENCY === '1';

// 乐观更新阈值：本地实测 2-5ms，给足余量与渲染时间
const OPTIMISTIC_MAX_MS = 400;
const LAT = Number(process.env.LAT_MS || 600);

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const AUTH = await (async () => {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie) throw new Error('登录失败：拿不到会话 cookie');
  return { Cookie: cookie };
})();

async function apiCreateFolder(path) {
  const r = await fetch(`${BASE}/api/manage/folders`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  }).catch(() => null);
  return !!(r && r.ok);
}

async function apiListFolders() {
  return fetch(`${BASE}/api/manage/folders`, { headers: AUTH })
    .then((r) => r.json())
    .catch(() => ({}));
}

async function apiDeleteFolder(path) {
  await fetch(`${BASE}/api/manage/folders?path=${encodeURIComponent(path)}&recursive=1`, {
    method: 'DELETE', headers: AUTH,
  }).catch(() => {});
}

const results = [];
const log = (ok, name, detail) => {
  results.push({ ok, name, detail });
  console.log(`${ok ? '  [OK]  ' : '[FAIL] '} ${name}${detail ? '  — ' + detail : ''}`);
};

async function newPage(path, { latency = 0, failMethods = [] } = {}) {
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

  if (latency > 0 || failMethods.length) {
    await page.route('**/api/manage/folders**', async (route) => {
      const m = route.request().method();
      if (failMethods.includes(m)) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: 'verify: simulated failure' }),
        });
        return;
      }
      if (latency > 0) await new Promise((r) => setTimeout(r, latency));
      await route.continue();
    });
  }
  await page.goto(`${BASE}/${path}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1800);
  return { ctx, page, errors };
}

// 轮询等待：admin 文件夹卡片/行 或 upload 抽屉目录树出现/消失某节点，返回耗时（-1 = 超时）
const FOLDER_NAME_SEL = '.is-folder .card-name, .is-folder .row-name, .tree-row__name';
async function waitFolderVisible(page, name, want, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const has = await page.evaluate(
      ([s, n]) => [...document.querySelectorAll(s)].some((e) => e.textContent.trim() === n),
      [FOLDER_NAME_SEL, name],
    );
    if (has === want) return Date.now() - t0;
    await page.waitForTimeout(5);
  }
  return -1;
}

// 打开 upload.html 的「上传目录」抽屉页签（slot 1 上传设置 → 上传目录 tab）
async function openUploadFolderTab(page) {
  await page.locator('[data-upload-tool="options"]').first().click({ force: true });
  await page.waitForTimeout(450);
  const tab = page.locator('.drawer-tab', { hasText: '上传目录' }).first();
  if (await tab.count()) {
    await tab.click({ force: true });
    await page.waitForTimeout(450);
  }
}

// ============ admin.html ============
async function testAdmin({ latency = 0, label = '' } = {}) {
  // --- 新建文件夹 ---
  {
    const { ctx, page, errors } = await newPage('admin.html', { latency });
    const name = `vfy-admin-${Date.now()}`;
    await page.locator('button[title="新建文件夹"]').first().click({ force: true });
    await page.waitForTimeout(350);
    await page.locator('.dialog-input').fill(name);
    await page.locator('.dialog-actions .btn--primary').click({ force: true });
    const ms = await waitFolderVisible(page, name, true);
    log(
      ms >= 0 && ms <= OPTIMISTIC_MAX_MS,
      `admin 新建文件夹${label}`,
      ms < 0 ? '未出现' : `${ms}ms`,
    );
    log(errors.length === 0, `admin 新建文件夹无 JS 报错${label}`, errors.join(' | ') || '无');
    await page.waitForTimeout(1200);
    const fj = await apiListFolders();
    const persisted = (fj.folders || []).some((f) => f.path === name);
    log(persisted, `admin 新建文件夹已落库${label}`, persisted ? '后端可见' : '后端不可见');
    if (persisted) await apiDeleteFolder(name);
    await ctx.close();
  }

  // --- 删除文件夹（右键/动作触发移入回收站或 deleteFolderAt）---
  {
    const created = `vfy-admindel-${Date.now()}`;
    const createdOk = await apiCreateFolder(created);
    if (!createdOk) {
      log(false, `admin 删除文件夹${label}`, '前置建目录失败（API 401/500）');
    } else {
      const { ctx, page, errors } = await newPage('admin.html', { latency });
      const card = page.locator('.is-folder').filter({ hasText: created }).first();
      if (!(await card.count())) {
        log(false, `admin 删除文件夹${label}`, `文件列表找不到文件夹「${created}」`);
      } else {
        await page.evaluate((folderName) => {
          const app = document.querySelector('#app')._vnode.component.proxy;
          app.deleteFolderAt(folderName);
        }, created);
        await page.waitForTimeout(350);
        const confirmBtn = page.locator('.dialog-panel .btn--danger, .dialog-panel .btn--danger-solid, .dialog-actions .btn--primary').last();
        await confirmBtn.click({ force: true });
        const ms = await waitFolderVisible(page, created, false);
        log(ms >= 0 && ms <= OPTIMISTIC_MAX_MS, `admin 删除文件夹${label}`, ms < 0 ? '未消失' : `${ms}ms`);
        log(errors.length === 0, `admin 删除文件夹无 JS 报错${label}`, errors.join(' | ') || '无');
      }
      await ctx.close();
      await apiDeleteFolder(created);
    }
  }

  // --- 失败回滚 ---
  {
    const { ctx, page } = await newPage('admin.html', { failMethods: ['POST'] });
    const name = `vfy-adminrb-${Date.now()}`;
    await page.locator('button[title="新建文件夹"]').first().click({ force: true });
    await page.waitForTimeout(350);
    await page.locator('.dialog-input').fill(name);
    await page.locator('.dialog-actions .btn--primary').click({ force: true });
    const appeared = await waitFolderVisible(page, name, true, 4000);
    await page.waitForTimeout(2800);
    const rolledBack = !(await page.evaluate(
      ([s, n]) => [...document.querySelectorAll(s)].some((e) => e.textContent.trim() === n),
      [FOLDER_NAME_SEL, name],
    ));
    log(appeared >= 0 && rolledBack, 'admin 新建文件夹失败回滚', rolledBack ? '已回滚' : '未回滚');
    await ctx.close();
  }
}

// ============ upload.html ============
async function testUpload({ latency = 0, label = '' } = {}) {
  // --- 新建目录 ---
  {
    const { ctx, page, errors } = await newPage('upload.html', { latency });
    await openUploadFolderTab(page);
    const name = `vfy-upload-${Date.now()}`;
    await page.locator('.folder-new-trigger').click({ force: true });
    await page.waitForTimeout(300);
    await page.locator('.folder-new input').first().fill(name);
    await page.locator('.folder-new .btn--primary').click({ force: true });
    const ms = await waitFolderVisible(page, name, true);
    log(ms >= 0 && ms <= OPTIMISTIC_MAX_MS, `upload 新建目录${label}`, ms < 0 ? '未出现' : `${ms}ms`);
    log(errors.length === 0, `upload 新建目录无 JS 报错${label}`, errors.join(' | ') || '无');
    await page.waitForTimeout(1200);
    const fj = await apiListFolders();
    const persisted = (fj.folders || []).some((f) => f.path === name);
    log(persisted, `upload 新建目录已落库${label}`, persisted ? '后端可见' : '后端不可见');
    if (persisted) await apiDeleteFolder(name);
    await ctx.close();
  }

  // --- 删除目录 ---
  {
    const created = `vfy-uploaddel-${Date.now()}`;
    const createdOk = await apiCreateFolder(created);
    if (!createdOk) {
      log(false, `upload 删除目录${label}`, '前置建目录失败（API 401/500）');
    } else {
      const { ctx, page, errors } = await newPage('upload.html', { latency });
      await openUploadFolderTab(page);
      const row = page.locator('.tree-row').filter({ hasText: created }).first();
      if (!(await row.count())) {
        log(false, `upload 删除目录${label}`, `目录树找不到「${created}」`);
      } else {
        const delBtn = row.locator('button[title*="删除"]').first();
        if (!(await delBtn.count())) {
          log(false, `upload 删除目录${label}`, '未找到删除按钮');
        } else {
          await delBtn.click({ force: true });
          await page.waitForTimeout(450);
          const okBtn = page.getByRole('button', { name: /删除目录|确认|删除/ }).last();
          await okBtn.click({ force: true });
          const ms = await waitFolderVisible(page, created, false);
          log(ms >= 0 && ms <= OPTIMISTIC_MAX_MS, `upload 删除目录${label}`, ms < 0 ? '未消失' : `${ms}ms`);
          log(errors.length === 0, `upload 删除目录无 JS 报错${label}`, errors.join(' | ') || '无');
        }
      }
      await ctx.close();
    }
  }

  // --- 失败回滚 ---
  {
    const { ctx, page } = await newPage('upload.html', { failMethods: ['POST'] });
    await openUploadFolderTab(page);
    const name = `vfy-uploadrb-${Date.now()}`;
    await page.locator('.folder-new-trigger').click({ force: true });
    await page.waitForTimeout(300);
    await page.locator('.folder-new input').first().fill(name);
    await page.locator('.folder-new .btn--primary').click({ force: true });
    const appeared = await waitFolderVisible(page, name, true, 4000);
    await page.waitForTimeout(2800);
    const rolledBack = !(await page.evaluate(
      ([s, n]) => [...document.querySelectorAll(s)].some((e) => e.textContent.trim() === n),
      [FOLDER_NAME_SEL, name],
    ));
    log(appeared >= 0 && rolledBack, 'upload 新建目录失败回滚', rolledBack ? '已回滚' : '未回滚');
    await ctx.close();
  }
}

console.log('=== 基础场景（无网络延迟）===');
await testAdmin();
await testUpload();

if (SIM_LATENCY) {
  console.log(`\n=== 网络延迟对照（${LAT}ms/请求）—— 界面耗时应不变，证明 UI 不等后端 ===`);
  await testAdmin({ latency: LAT, label: ` [延迟${LAT}ms]` });
  await testUpload({ latency: LAT, label: ` [延迟${LAT}ms]` });
} else {
  console.log('\n（加 SIM_LATENCY=1 可跑网络延迟对照，验证界面耗时与延迟解耦）');
}

await browser.close();

const bad = results.filter((r) => !r.ok).length;
console.log('-'.repeat(64));
console.log(bad === 0 ? `全部通过（${results.length} 项）` : `异常 ${bad} / ${results.length} 项`);
process.exit(bad === 0 ? 0 : 1);
