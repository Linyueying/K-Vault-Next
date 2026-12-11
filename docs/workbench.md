# 单入口工作台 · 第一期

`new` 分支目前只接入基础上传和下载，不是全量迁移，也不是生产发布候选。

- 首页「上传文件」打开原文件管理的上传框，「浏览并下载」进入原文件列表。
- 文件页保留原后台目录、行样式及文件菜单。进入目录后可从工具栏上传，下载仍走原下载引擎。没有新增传输入口的 API，也没有模拟的文件或上传队列。
- 「设置」和旧上传台仍通过旧页面访问；高级上传、URL 转存、设置和其他区域本期不迁。原首页仍可从「旧首页」打开，旧分享和访问链接不变。
- `index.html` 只保留 HTML 壳。Vue 3 组件、严格 TypeScript 路由与旧文件页适配层相互独立，源文件在 `scripts/workbench/`。
- Vite 只构建新入口到 `assets/workbench-build/index.js`，不打包其他 HTML、CSS、Functions 或旧传输脚本。新旧页面共用仓库已内置的 Vue 运行时，依赖只用于构建和验证，产物不进 Git。

本地使用 Node.js 22.12 或更新的 22.x。先运行 `npm ci`，再用隔离绑定启动 `npm start`（会先做入口构建，配置见[开发指南](development.md)）。仅用静态服务器打开不会有上传和下载的 API。不要在尚未验收的环境绑定生产资源。

`npm run build` 会构建入口并保留原版本标记步骤。Cloudflare Pages 的发布目录仍是仓库根目录，不要改成 `dist`。开发时可在另一终端运行 `npm run watch:workbench` 监听入口源码并持续重建。

```sh
KVAULT_FIRST_PAINT_BROWSER=1 npm run test:workbench
npm run check
npm run check:types
npm run check:types:workbench
```

浏览器测试使用本地合成文件，不访问真实存储；验证目录上传和浏览器下载内容一致。
