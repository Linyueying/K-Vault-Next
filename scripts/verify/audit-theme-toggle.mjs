// 主题开关盘点 —— 确认每页主题切换入口唯一且不重复注入浮动按钮
//
// 用法：
//   python3 -m http.server 8788 --bind 127.0.0.1 &
//   node scripts/verify/audit-theme-toggle.mjs
import { loadPlaywright, findChrome } from './_playwright.mjs';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';
const { chromium } = await loadPlaywright();

// 所有加载 theme.js 的活跃页面（show.html 使用独立预设，gallery/paste 为跳转桩）
const PAGES = ['index', 'upload', 'admin', 'vault', 'share', 'preview', 'webdav', 'login', 'promo'];
let bad = 0;

const b = await chromium.launch({
  executablePath: findChrome(),
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

console.log('页面级主题开关盘点');
console.log('='.repeat(96));
for (const p of PAGES) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  const pg = await ctx.newPage();
  await pg.goto(`${BASE}/${p}.html`, { waitUntil: 'load' });
  await pg.waitForTimeout(800);
  const r = await pg.evaluate(() => {
    const toggles = [...document.querySelectorAll('[data-theme-toggle]')];
    const floating = toggles.filter((el) => el.classList.contains('theme-toggle'));
    const ownBtns = [...document.querySelectorAll('button')].filter(
      (x) => x.classList.contains('kv-theme')
        || /fa-moon|fa-sun|kv-theme__ico/.test(x.innerHTML)
        || /切换主题/.test(x.getAttribute('aria-label') || '')
    );
    return {
      nToggle: toggles.length,
      nFloating: floating.length,
      toggleCls: toggles.map((x) => x.className).join('|') || '-',
      nOwnBtns: ownBtns.length,
      ownCls: ownBtns.map((x) => x.className).join('|') || '-',
      hasOwnAttr: document.documentElement.hasAttribute('data-own-theme-toggle'),
      theme: document.documentElement.getAttribute('data-theme'),
    };
  });
  // 规则：
  // 1) 标了 data-own-theme-toggle 的页面：不得再被 theme.js 注入 .theme-toggle 浮动按钮，
  //    且页面内 [data-theme-toggle] 最多 1 个（避免重复绑定导致点击互相抵消）。
  // 2) 未标 data-own-theme-toggle 的页面：必须恰好有 1 个 [data-theme-toggle]。
  const ok = r.hasOwnAttr
    ? (r.nFloating === 0 && r.nToggle <= 1)
    : (r.nToggle === 1);
  if (!ok) bad++;
  const flag = ok ? '' : '<<<';
  console.log(p.padEnd(9)
    + ' toggle=' + String(r.nToggle).padEnd(3)
    + ' float=' + String(r.nFloating).padEnd(3)
    + ' own=' + String(r.hasOwnAttr).padEnd(6)
    + ' 按钮=' + String(r.nOwnBtns).padEnd(3)
    + ' theme=' + r.theme + ' ' + flag);
  console.log(`           toggle类名: ${r.toggleCls}`);
  console.log(`           主题按钮类名: ${r.ownCls}`);
  await ctx.close();
}
await b.close();
console.log(bad === 0 ? `\n=== ${PAGES.length} 页主题开关均符合预期 ===` : `\n=== ${bad} 页异常 ===`);
process.exit(bad === 0 ? 0 : 1);
