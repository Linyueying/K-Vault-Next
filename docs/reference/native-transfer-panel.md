# Native Transfer Panel

这是原生工作台**阶段 3 的传输候选**。仅导入模块不会启动网络请求或挂载 Vue 应用；旧入口沿用原控制器、默认管理端点和断点格式。本文不代表阶段已经验收。

## Root integration

在原生工作台的唯一根应用中同步导入 `installWorkspaceTransfers` 与 `TransferPanel`（`assets/js/native-workspace/transfer.mjs`）。创建 workspace 后安装一次，根内注册并保留 `<transfer-panel :workspace="w"/>`。不要在分区切换时初始化另一个上传器。根永久销毁时调用 `workspace.transfers.dispose()`。将本模块、`transfer-state.mjs`、`transfer-url.mjs`、`transfer-observers.mjs`、`upload-engine.js`、`index-url-transfer.js` 加入首屏并行预取；在文档 head 与工作台样式一起声明 `assets/css/native-workspace-transfer.css`，不要等到点击传输面板时再请求代码或样式。

首页与文件按钮用 `workspace.uploadTo(path?)`，顶栏用 `workspace.openTransfers(tab?)`。文件组件须提供仅在当前目录已校验时返回 true 的 `workspace.canUploadHere()`；全库搜索/分类、失效或读不到的目录不把全局拖拽默认投向根目录。顶栏面板可以先查看队列，不选错地址。

管理员的已确认回执调用 `workspace.onUploadReceipt?.({epoch,deliveryKey,key,folderPath,name,fileName,nameKnown,fileType,size,url,storageMode,uploadTime,sharePath,shareProtected,shareExpiresAt})`。其中 `key` 与 `deliveryKey` 都是服务端 `/file/` 后的**投递键**，不能推断成 D1/KV 管理键（尤其是 Telegram 签名直链和未记录索引的模式）。上传时间是本机接收回执时间。只按确证的身份、目录、分类与管理键合并文件管理行；不靠文件名猜测管理权限。全局事件不携带签名链接、来源、密码或缓存原文。

## Boundaries and verification

- 文件复用 `createFileUploader` + `createAdminFilesUploader`，URL 复用原 Range/NDJSON 状态机；同一身份共用 R2、Telegram 请求窗口。新增的可选绑定将身份/端点、管理检查、公开节点清单和回执通知与 UI 解耦；旧 Files 调用不传参数的行为保持不变。
- 私有站访客仅在版本正确的 scoped bootstrap 明确允许时提交，承袭原大小与节点上限。公开端也不访问管理 API；不继承管理员目录、历史或断点。后端始终是身份/配额的最终裁决者。
- 管理员开启面板后，同一浏览器的既有传输中心仅分享经过筛选的名称/进度/状态；外标签页只读，控制权保留在原标签，过期状态不代表保存成功。访客不读取管理员观察历史。URL 预检是独立的显式只读动作；仅对同一会话、同一节点与完全相同输入复用探测。
- 分片暂停保留断点；取消等待服务端确认。直接写入已发出、取消/回执不明、NDJSON 没有终结事件等均不盲目再传。未知结果建议先核对目录；返回传输代理完成并非证明公开文件已建索引。
- `npm run test:native-workspace-transfer` 运行真实共享前端引擎，HTTP/XHR 为本地受控替身。另跑既有上传引擎、管理路由、访客 bootstrap 与 URL 传输回归。
- Phase 3 根工作台/Tabs/Files 钩子接好后，运行 `npm run test:native-workspace-transfer:pages`。它只接受本地仓库，通过 Chromium、临时 CLI 登录、一次性的本机 Pages Functions + D1/KV/R2，验证切换分区时不重挂、真实本地读回 SHA、已写入但响应丢失、分片续传与取消。没有外部凭据，不是部署预览、真实供应商或真机结论。
- 放行还需完整阶段的兼容与性能回归、跨标签/旧重试链接衔接、预览部署、隔离真实后端（尤其 Telegram）与二审。不要将已验证的旧壳或本地替代服务的证据移作新界面的合入证明。

## Five primary sections

五区宿主从 `transfer.mjs` 导入 `installWorkspaceTransfers` 与 `TransferView`。启动时在首次鉴权前调用一次 `installWorkspaceTransfers(workspace).bindSection(true)`，根只挂一个 `<transfer-view :workspace="w" v-show="w.route.section==='transfers'"/>`，不要同时挂兼容版 `TransferPanel`，也不要用当前分区作 key。一级内容区不创建 dialog、顶栏、主导航或第二个 Vue 根。唯一文本外的文件输入在组件生命周期内保留：普通文件、多文件、文件夹和指定重试原文件均由这一个输入在用户点击时切换模式。选择文件之前捕获发起位置；切到别区不清空队列或复用为别的目录。

- 全局上传/首页/已核对的文件夹：`workspace.uploadTo(path?)`。全局传输入口：`workspace.openTransfers('queue' | 'url' | 'history', path?)`。路由进入传输区可用 `workspace.navigate('transfers',{transferTab:'queue'})`，不触发选择或提交。
- 含旧 folder/retry 等参数的书签在路由鉴权后调用一次 `workspace.transfers.openEntry(URLSearchParams)`。只读显示，不根据 URL 自动写入或请求文件。旧记录验证原文件、原目录和节点，只在有跨页锁时继续；原来保存结果未知时不盲重传。原生文件会话和 Range URL 会话另有显式只读核对：使用原有 init 的 resumeOnly/recoverCompleted 组合，只认同一任务正式回执，不发送分片或 complete。
- 已通过 scoped 上传检查的访客沿用原公开 URL 转存（服务端再次检查访客限额）和独立的本机访客历史。访客的标准路由只有队列；访客 URL / 本机历史是当前页面内的手动动作，不接受管理员目录、分享设置、旧重试或管理记录，也不走管理 API。仅获隔空收件权限不能上传。
- 旧 `uploadHistory` 与独立访客键保留 500 条。筛选/复制/导出只用可安全公开的分享链接；检查链接只对不受保护的同源 /file/ 做 HEAD。移除本机记录不修改云端。删除/移动/分享管理仍应由文件区针对真实管理索引行操作，不能拿投递键猜测。

历史中的普通交付链接支持单项/多选下载。管理员在原生工作台内发起的下载需由调用方同时传入当前 epoch 的 `allowStart` 和 `observeNativeAdmin:workspace.transfers.observeDownload` 才进入全局脱敏传输表；访问 /admin 旧别名不能代替原生管理员身份。访客下载不会被写入管理员观察历史。移出传输区不终止下载；退出身份取消仍由工作台持有的流任务，已交给操作系统的下载由浏览器管理。
