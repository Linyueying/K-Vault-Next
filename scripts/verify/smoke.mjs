// 当前静态活跃文档冒烟测试；旧工作台 HTTP 入口另见 phase4-route-compatibility.mjs
//
// 检查：每页在桌面/移动两种视口下
//   1. 主文档是否返回成功的 HTTP 状态，有没有 JS 报错（pageerror）
//   2. 有没有出现「已确认删除的死选择器」对应的 DOM 节点
//   3. 主题切换是否可用（show.html 使用独立预设样式，不加载 ThemeManager）
//
// 用法：
//   1) 先起一个静态服务（仓库根目录）：
//        python3 -m http.server 8788 --bind 127.0.0.1
//   2) 跑：
//        node scripts/verify/smoke.mjs
//     端口不是 8788 时：
//        BASE=http://127.0.0.1:8099 node scripts/verify/smoke.mjs
//
// 依赖：playwright-core（解析逻辑见 _playwright.mjs）
import { loadPlaywright, findChrome } from './_playwright.mjs';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

const { chromium } = await loadPlaywright();

// 当前 10 个实际静态活跃页面。gallery/paste/collect-admin 是兼容跳转；
// /admin 与 /upload 是 Pages Functions 路由，不是第二套磁盘文档。
const PAGES = ['index', 'index2', 'collect', 'show', 'vault', 'share', 'preview', 'webdav', 'login', 'promo'];
const NO_THEME_MANAGER = new Set(['show']);
const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

// 已确认全站不存在的类（清理 mobile-refactor.css 时删掉的）。
// 它们不该再出现在任何页面的 DOM 里；出现即说明有人把死代码加回来了。
const DEAD_SELECTORS = [
  '.header-content', '.home-btn', '.nav-links', '.status-panel',
  '.stats-text', '.el-dropdown', '.theme-admin-toggle',
];

const b = await chromium.launch({
  executablePath: findChrome(),
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const results = [];
for (const vp of VIEWPORTS) {
  const ctx = await b.newContext({ viewport: { width: vp.width, height: vp.height } });
  for (const p of PAGES) {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).split('\n')[0]));
    try {
      const response = await page.goto(`${BASE}/${p}.html`, { waitUntil: 'load', timeout: 15000 });
      if (!response?.ok()) errors.push('HTTP:' + (response?.status() ?? '未收到主文档响应'));
    } catch (e) {
      errors.push('NAV:' + String(e.message).split('\n')[0]);
    }
    await page.waitForTimeout(500);

    const probe = await page.evaluate((sels) => {
      return { deadNodes: document.querySelectorAll(sels.join(',')).length };
    }, DEAD_SELECTORS);

    // 主题切换：能改 data-theme 就算通过；show.html 使用独立预设，跳过 ThemeManager 校验
    const themeOk = NO_THEME_MANAGER.has(p)
      ? 'n/a'
      : await page.evaluate(async () => {
        if (!window.ThemeManager) return 'no-TM';
        const before = document.documentElement.getAttribute('data-theme');
        window.ThemeManager.toggleTheme();
        await new Promise((r) => setTimeout(r, 150));
        return document.documentElement.getAttribute('data-theme') !== before
          ? 'ok' : 'no-change';
      });

    results.push({ vp: vp.name, page: p, errors, ...probe, themeOk });
    await page.close();
  }
  await ctx.close();
}
await b.close();

let bad = 0;
console.log('viewport | page     | err | dead | theme');
console.log('-'.repeat(52));
for (const r of results) {
  const errN = r.errors.length;
  const themeFail = r.themeOk !== 'ok' && r.themeOk !== 'n/a';
  const flag = errN > 0 || r.deadNodes > 0 || themeFail ? '  <== 检查' : '';
  if (flag) bad++;
  console.log(
    `${r.vp.padEnd(8)} | ${r.page.padEnd(8)} | ${String(errN).padEnd(3)} | ${String(r.deadNodes).padEnd(4)} | ${r.themeOk}${flag}`
  );
  if (errN) r.errors.forEach((e) => console.log(`      err: ${e}`));
}
console.log('-'.repeat(52));
console.log(bad === 0 ? `全部通过（${results.length} 项）` : `异常 ${bad} 项`);
process.exit(bad === 0 ? 0 : 1);
