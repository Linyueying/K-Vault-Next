# 管理后台与上传台拆分：验收基线

本次从 `dev` 的 `50af94f578cbf43b14e7108cdb82e4a4c717874f` 开始（2026-12-09），保留 Telegram 流式下载实验。方案引用的 `a8236c7` 是较早的版本。

| 文件 | 拆分前行数（`wc -l`） |
|---|---:|
| `admin.html` | 11,748 |
| `assets/js/index.js`（上传台 `/upload.html` 加载） | 5,832 |
| `index.html`（独立首页，其内联脚本不在本次范围） | 3,856 |

每次独立搬移后，在仓库根目录复跑：

```bash
npm run check
# 先准备 package-lock.json 锁定的 playwright-core 和 Chromium，方法见 .github/workflows/ci.yml。
# 若装在仓库外，KVAULT_PLAYWRIGHT_MODULE 指向其 index.mjs；自带 Chromium 可用 CHROME_PATH 指定。
KVAULT_FIRST_PAINT_BROWSER=1 node --test --test-reporter=tap --test-concurrency=2 \
  scripts/test-admin-*.mjs scripts/test-transfer-center.mjs scripts/test-collect-admin-ui.mjs \
  scripts/test-upload-*.mjs scripts/test-download-*.mjs
```

- 本地：Node 24.22.3、Playwright 1.63.0、Chromium Headless 153.0.8010.0。六个静态检查步骤成功；上述 22 个测试文件报告 **288 通过，0 失败，0 跳过**。其中 5 个浏览器用例实测窄屏和桌面后台下载提示，以及上传台的暂停、继续和跨标签页恢复，使用本地模拟数据。
- [基线 GitHub CI（Node 22）](https://github.com/Linyueying/K-Vault-Next/actions/runs/48296202002)：全量 645 项通过、0 跳过，静态检查通过。以每个 PR 的独立 CI 为合入条件，不用本地结果代替。
- 模板、脚本加载顺序、8 秒启动兜底、默认拒绝、原有 API 和数据结构均不应改变。定向检查变红即停；未进行线上测试。
