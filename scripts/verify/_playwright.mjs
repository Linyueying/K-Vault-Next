// 共享的 playwright-core 解析器：脚本放在仓库里也不怕找不到依赖
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

export async function loadPlaywright() {
  const candidates = [
    process.env.PW_CORE,                       // 手动指定
    'playwright-core',                         // 常规 node 解析
    '/tmp/node_modules/playwright-core',       // 本项目历史上用过
    `${process.env.HOME}/node_modules/playwright-core`,
  ];
  const tried = [];
  for (const c of candidates) {
    if (!c) continue;
    tried.push(c);
    try {
      if (c.startsWith('/')) {
        if (!fs.existsSync(c)) continue;
        const mod = await import(pathToFileURL(c + '/index.js').href);
        // playwright-core 是 CJS，具名导出挂在 default 上
        return mod.chromium ? mod : mod.default;
      }
      const mod = await import(c);
      return mod.chromium ? mod : mod.default;
    } catch { /* 继续试下一个 */ }
  }
  console.error('找不到 playwright-core。任选其一安装：');
  console.error('  npm i -D playwright-core            # 装进本仓库');
  console.error('  npm i -g playwright-core            # 装成全局');
  console.error('或设置环境变量 PW_CORE=/path/to/playwright-core');
  console.error('试过的路径：' + tried.join(', '));
  process.exit(2);
}

// Chromium 可执行文件：优先环境变量，其次 Playwright 缓存与系统浏览器
export function findChrome() {
  const direct = [
    process.env.CHROME_PATH,
    process.env.KVAULT_CHROMIUM,
  ].filter(Boolean);
  for (const c of direct) if (fs.existsSync(c)) return c;

  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.HOME ? path.join(process.env.HOME, '.cache', 'ms-playwright') : null,
    '/root/.cache/ms-playwright',
  ].filter(Boolean);
  for (const base of cacheRoots) {
    if (!fs.existsSync(base)) continue;
    for (const d of fs.readdirSync(base).sort().reverse()) {
      if (!d.startsWith('chromium')) continue;
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = path.join(base, d, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }

  for (const sys of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(sys)) return sys;
  }

  console.error('找不到 Chromium。设置 CHROME_PATH=/path/to/chrome，或：');
  console.error('  npx playwright install chromium');
  process.exit(2);
}
