# K-Vault-Next 前端设计规范

用于设计、实现和评审 K-Vault-Next 网页界面。它回答三个问题：**先看哪个现有界面、复用哪套实现、怎样证明没有做出第二套**。适用于管理后台、上传台、分享、收文件、预览、Show、登录等页面。架构与部署约束见[本地开发与贡献指南](docs/development.md)。

文中的「现有实现」是可在仓库找到的参考；「必须」是新建或改动控件时的验收要求，不表示存量页面已全部达标。修一处问题时不要求顺手重做全站。

## 1. 先找样板，再写界面

1. **确定用户在做什么。** 区分导航、视图切换、单选设置、多选、命令、文件选择和确认。都能「弹出列表」不代表可以互换：命令菜单执行动作，单选设置保留一个值。
2. **先找同页同语义，再找同产品面，最后找共享层。** 顺序是同卡片或同标签页、同一后台或上传台、全站。用户点名的界面是样板，例如「设置 → Show 公开影像展 → 展示样式」。先实际打开并操作，再在源码找结构、类、事件和状态。
3. **复用完整模式，不只复制类名。** 对照触发器、布局、浅/深主题、选中态、键盘、触屏、关闭和定位，再接业务数据和权限。后台和访客界面可以共享视觉，不能共享不适用的授权或状态。
4. **有明确差异才加局部适配。** 例如原生弹窗内的可用高度不同，可以给同一 picker 传弹窗边界，而不是重写浮层。只改与场景有关的部分，不覆盖共享基础定义、不抄第二套色值、阴影和动效。
5. **确无可复用实现才新增。** 在 PR 写清已有组件为何不合适、影响哪些页面、要验证哪些状态。一次性局部样式留在页面或对应模块；跨页样式进入现有共享层。不要为抽象而改动无关调用方。

快速定位：

```bash
rg -n 'picker:showStyle|picker:adminUploadStorage|toggleCfgPicker|cfg-popover__check' admin.html
rg -n 'openAdminUploadStorageByKeyboard|navigateAdminUploadStorage|closeAdminUploadStorage' assets/js/admin-upload-ui.js
rg -n 'Design Tokens|focus-visible|prefers-reduced-motion' assets/css/design-system.css
```

## 2. 视觉基线与样式归属

视觉基调是**瓷白、雾蓝与深墨色文字**。文件、表单和状态先保证能扫读；信息密集的后台不用大块高饱和蓝、发光描边或为装饰叠加多层玻璃效果。按钮、浮层和字号对齐邻近组件，不在已有页面插入一套独立主题。

| 层级 | 现有真源 | 新改动规则 |
| --- | --- | --- |
| 全站令牌、基础组件、关键帧 | [assets/css/design-system.css](assets/css/design-system.css) | 使用现有 CSS 变量；公共 `@keyframes` 只在这里定义，HTML 内联样式不新增关键帧。公共视觉有意变更时检查所有使用页面。 |
| 主题与兼容 | [assets/js/theme.js](assets/js/theme.js)、[assets/css/theme.css](assets/css/theme.css) | `theme.js` 以根元素的 `data-theme` 驱动亮/暗色、保存同一偏好并同步标签页；没有偏好时现行为亮色。用 `ThemeManager`，不要发明第二个存储键或给已有切换器的页面再注入一个。`theme.css` 是旧样式兼容层，不是新主题令牌的落点。 |
| 后台设置与管理交互 | [admin.html](admin.html) 的 `.cfg-*`、`.tool-btn` 等当前实现 | 设置以同页对应组件为准，复用分组、行、元信息、控制区和浮层；不要套用同文件中不等价的历史样式。 |
| 传输视觉 | [assets/css/transfer-console.css](assets/css/transfer-console.css) | 复用 `.kv-transfer-card`、`.kv-transfer-drop`、`.kv-transfer-progress`。状态、授权和协议由入口实现。 |
| 领域页面与资源 | [assets/css](assets/css)、[assets/js](assets/js)、[assets/vendor](assets/vendor) | 保留已有样式入口。字体、图标和第三方脚本沿用本地资源，不接外部 CDN，不为新界面放宽 CSP。 |

- **颜色按职责取值。** 页面底色用 `--bg-body`；文字层级用 `--text-main`、`--text-sub`、`--text-muted`；强调与焦点参考 `--primary`、`--primary-dark`、`--focus-ring`；成功、警告和危险用 `--c-*`；面和阴影用现有 `--glass-*`、`--shadow-*`。后台设置组沿用 `--group-bg`、`--hairline` 等局部令牌。
- **排版按现有尺度。** 用 `--font-sans`、`--fs-*`、`--sp-*`、`--r-*`、`--h-ctrl-*`，不在小组件里重定字号、间距和圆角。提交号和代码按场景用等宽字；进度和大小可用等宽数字以免跳动。
- **让操作有主次。** 一个弹窗或操作区通常只突出一个主动作；取消、更多和低频操作使用次要样式。危险色不作普通主色。文件列表优先用平实底色；浮层、菜单和 Dock 按现有实现使用抬升、阴影或模糊。
- **适配而非重绘。** 按页面顺序加载，基础层为 `design-system.css` → `theme.css` → 页面专用或局部样式。复用过渡与缓动，优先 `opacity`／`transform`；不在长列表逐行应用毛玻璃或布局动画。尊重 `prefers-reduced-motion` 与项目低性能模式，不让动画成为唯一反馈。

## 3. 常用组件对照表

| 用户意图 | 应找的现有组件与源码 | 不要混用 |
| --- | --- | --- |
| 设置页显示状态、改配置 | [admin.html](admin.html)：`.cfg-section`、`.cfg-group-head`、`.cfg-group`、`.cfg-row`、`.cfg-row__meta`、`.cfg-row__ctrl`；文本输入用 `.cfg-input`。 | 不为同组新增一张高对比表单卡或第二套分隔线。 |
| 从若干选项中选一个设置值 | [admin.html](admin.html)：**Show 展示样式**与后台上传存储位置，搜 `picker:showStyle`、`picker:adminUploadStorage`、`toggleCfgPicker`。 | 不用原生 `<select>`、纯操作菜单或仅样式相似的自制下拉替换。 |
| 并列视图、标签或短过滤项 | [admin.html](admin.html) 的分享子标签及 `.seg`、`.seg__opt`；其他页面找对应现有组件。 | 不把视图导航做成持久设置，或用表单下拉替代页签。 |
| 开或关，且表示持续状态 | [assets/css/design-system.css](assets/css/design-system.css) 的 `.switch`，参考 [admin.html](admin.html) 的 `.cfg-row--switch`。 | 不用开关执行一次性删除、刷新或下载。 |
| 提交、取消、文件工具栏 | [assets/css/design-system.css](assets/css/design-system.css)：`.btn`、`.btn--primary`、`.btn--ghost`；[admin.html](admin.html) 文件工具栏用 `.tool-btn`。 | 不为同一工具栏加第三种按钮材质；跳转用链接，原地执行用按钮。 |
| 文件命令、确认或模态编辑 | [admin.html](admin.html)：`fileActionDialog`、`.file-action-dialog`、`askConfirm`；后台原地上传用原生 `<dialog>`。 | 命令列表不是设置选项；危险操作不能只靠菜单文字变红来确认。 |
| 非关键补充说明 | [admin.html](admin.html)：`<q-tip>` / `qTipComponent`，例如版本更新用 `glyph="?"`。 | 不把确认、错误、重试入口藏在悬停提示里。 |
| 文件、队列、拖放、进度 | [admin.html](admin.html) 的文件页与 `adminUploadDialog`；[assets/css/transfer-console.css](assets/css/transfer-console.css) 的 `.kv-transfer-*`。 | 不为上传、收文件、下载分别发明进度条；视觉复用不意味着放宽鉴权。 |
| 文件预览、下载与操作反馈 | [assets/js/quick-look.js](assets/js/quick-look.js)、[assets/js/app-core.js](assets/js/app-core.js)：`KVaultQuickLook`、`KVault.prepareResumableDownload`、`KVault.downloadResumable`、`KVault.showToast`。 | 不用自制 iframe、Toast 或伪进度替代现有预览、待办错误与控制流程。 |

这不是禁止原生控件：文件选择继续用 `<input type="file">`，模态可用原生 `<dialog>`；文件页紧凑排序栏的原生 `<select>` 是既有场景。**不能拿这个例外替代后台设置行 picker。**

## 4. 必看示例：Show 展示样式与上传存储位置

**反例：** 后台文件页原地上传把「存储位置」做成系统原生 `<select>`。值能改，不等于与「设置 → Show → 展示样式」相同：触发器、浮层、选中标记、主题和操作方式都不同。

**正确路径：** 在 [admin.html](admin.html) 搜 `picker:showStyle` 看样板，再搜 `picker:adminUploadStorage` 看弹窗内复用。验收逐项对照：

| 部位 | 现有实现与验收要求 |
| --- | --- |
| 行和触发器 | `.cfg-row.cfg-row--picker` 配 `.cfg-row__meta`、`.cfg-row__ctrl`、`.cfg-picker-val`。行内显示当前值与 `.cfg-picker-arrows`。加载、不可选择时说明原因并禁用，不显示看似能用的空按钮。 |
| 浮层 | `<transition name="cfg-pop">` 与 `.cfg-popover`。沿用浅色白卡、暗色面、圆角、阴影和向上翻转 `.is-up`，不另写 CSS 近似版。 |
| 单选 | `.cfg-popover__opt` 中仅当前值有 `.is-selected` 和 `.cfg-popover__check` 蓝色勾。触发器用 `aria-haspopup="listbox"`、`aria-expanded`；浮层和行用 `role="listbox"`、`role="option"`、`aria-selected`，可访问名称指向实际标签。蓝色不是唯一提示。 |
| 开关与边界 | 用 `openMenu`、`menuUp`、`toggleCfgPicker(key, hostEl, withinDialog)`。普通页面考虑 Dock；原生 dialog 内传入 dialog 边界，限制高度并允许内部滚动，不无限加层级或把浮层移到弹窗顶层之外。 |
| 焦点与关闭 | 后台上传参考 [assets/js/admin-upload-ui.js](assets/js/admin-upload-ui.js)：`openAdminUploadStorageByKeyboard`、`navigateAdminUploadStorage`、`pickAdminUploadStorage`、`closeAdminUploadStorage`、`cancelAdminUploadDialog`。键盘打开后定位选中项；方向键、Home/End 移动，Enter/Space 确认；Esc 先合 picker、焦点回触发器，再由外层处理。点按选项和点击外部不应触发父行第二次打开。改动自定义单选时必须验证这些行为，不假定所有历史 picker 已有相同的键盘支持。 |
| 保存边界 | Show 的 `pickShowStyle` 更新设置；上传的 `pickAdminUploadStorage` 只改变本次弹窗选择。选存储不能自动开传，也不能改默认配置。共享的是视觉与交互，不是副作用。 |

改这类控件时，**在同一浏览器、主题和尺寸下同时打开样板和目标**，比较未展开、展开、已选、向上翻转和小屏触摸。只测「能选中」不算通过。参考 [WAI-ARIA Listbox Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/)。

## 5. 桌面、手机与无障碍

- **小屏不丢功能。** 至少检查 320、360 或 390 CSS px 与常见桌面视口。长文件名、路径、节点名和错误能换行，或省略后仍能查全；过窄时可给工具栏分组换行，不把关键按钮挤出屏幕。浮层、弹窗避开底部 Dock、软键盘与安全区；检查无全页横向滚动。
- **触屏不依靠鼠标。** 拖放必须有「选择文件」替代；右键、悬停、长按不能是唯一入口。保留触屏可见的「更多」或等效操作。移动端重要操作以 44 CSS px 命中区为目标，图标可小于命中区。拖动不能误触打开或上传。
- **打开、选择与命令不能串动作。** 文件视图沿用同页的打开、选择与批量规则；操作按钮、更多菜单和拖动不触发行的默认打开。用 `aria-current`、`aria-selected`、`aria-pressed` 表达实际语义，不只换颜色。
- **键盘完整走一遍。** Tab 顺序跟随读序，焦点环不被遮罩或滚动区域裁切；图标按钮有可访问名称，装饰图标不重复朗读。打开弹窗聚焦合理控件，关闭后回触发处或合理后继位置；没有用户动作时不抢焦点。禁用和等待要有清楚的原因。
- **不仅看得见，也能听见。** 用短文案描述关键状态；`role="status"` 报告重要进展，`role="alert"` 报告需立即注意的错误，不逐字节播报。用有名称的 `<progress>` 呈现可量化进度，总量未知不伪造数字。对比度以 WCAG AA 为最低目标（正文 4.5:1、大字 3:1；需辨识的控件和状态按 3:1 核对）；亮、暗主题都测。参见 [文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum) 与 [非文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast)。

## 6. 数据状态、传输与危险操作

### 状态和文案

| 状态 | 用户应看到什么 |
| --- | --- |
| 首次读取 | 说明在读取什么；不把加载当成空列表，不阻塞无关区块。 |
| 空数据或筛选无结果 | 区分「暂无文件」和「暂无符合条件的文件」；必要时提供创建、上传或清除筛选。 |
| 保存、处理中、冷却 | 说明在做什么，例如「等待存储确认」；防止重复提交。自动保存的草稿不能显示成已经生效。 |
| 部分完成、验证、过期或失败 | 区分成功与未确认的项，说明何时、怎样继续。设置保存失败保留有效输入；旧请求不覆盖用户已切换的目录、筛选或选择。 |
| 成功 | 服务端确认后才显示成功；操作影响当前目录时刷新当前目录，不清掉无关选中或误跳。短反馈可用 Toast，重要结果留在组件里。 |

用任务词写短文案：「上传到」「移入回收站」「继续彻底删除」比「执行」「异常」清楚。大小、速率、日期沿用同页格式；短提交号应能获得完整值。提示或日志不展示密钥、令牌、私有存储地址、后端堆栈。

### 上传、下载与拖放

- 新上传入口复用 [assets/js/upload-engine.js](assets/js/upload-engine.js) 的超时、取消、分片、并发与重试机制。后台适配见 [assets/js/admin-upload-ui.js](assets/js/admin-upload-ui.js)，上传台文件协议见 [assets/js/index.js](assets/js/index.js)。不复制 R2、Telegram 协议，不以减弱授权换取复用。后台上传只走 `/api/manage/upload/*`，会话过期停止并引导登录，不降级为访客上传。收文件的独立凭证、审核和隔离见[收文件链接指南](docs/guides/file-requests.md)。
- 目标目录在打开上传或外部文件拖入时确定并清楚展示，开传后不跟随浏览位置和节点操作漂移。拖入先预览，再确认开始；区分系统文件拖放和站内移动，在其他标签页或不相关弹窗不接管拖放。
- 已发送不等于已确认。拿到服务端回执才到 100%；续传先校验既有分片，统计按实际字节，不能超过总量或重复计算；暂停、继续、取消和重试要与底层实际能力一致。
- 超时不等于写入失败。直传结果不明时让用户先核对文件列表，不自动再发一次；有回执、幂等或经校验的断点才重试。遵守 Telegram 许可、冷却等规则。下载、暂停和浏览器保存限制参考[上传下载优化说明](docs/reference/upload-download-optimization.md)。

### 危险与不可逆操作

- 区分「移入回收站」「撤销访问」「彻底删除」和「远端清理完成」。说明对象、范围、恢复性和部分结果；清除密钥、重建数据库等操作的二次确认和近期认证以对应后端契约为准，不在前端模拟通过。
- 复用同页确认模式，危险按钮写明确动词；默认焦点不落在不可逆动作上。取消不发送写请求；已撤销访问但远端仍待清理时保留记录和「继续」入口，不谎报清理完成。
- UI 提示不替代服务端鉴权和范围校验；文件名和用户输入按文本处理，不将未转义内容写入 HTML。预览、下载隔离和 CSP 不为视觉放宽。

## 7. QA 与 PR 验收清单

在 PR 写明「**对照入口 → 复用类/方法 → 必要差异 → 实际跑过的检查**」。改外观时提供样板与新实现的同尺寸、同主题截图或录屏；如实列出未验证的设备和服务。

- [ ] **组件**：已在同语义界面找过样板。没有另造一套样式、色值或操作；例外有理由与影响范围。
- [ ] **外观**：亮色、深色、默认、选中、悬停、禁用和焦点均检查；浮层不被截断，小屏无溢出，长文件名与中文路径可读。
- [ ] **交互**：鼠标、触屏、Tab／方向键／Enter／Space／Esc 均可用；验证外部点击、焦点归还、返回键与切标签不会留住浮层，也不会误触上层动作。
- [ ] **状态**：加载、空态、失败、重试、部分成功、会话失效和重复点击均有明确结果；异步返回不会盖掉新上下文。
- [ ] **写操作**：传输覆盖根目录、嵌套目录、中文及 `#?%&+`、直传、分片、离线、取消、续传、鉴权和回执不明；危险操作覆盖取消不写、恢复、部分失败与权限边界。
- [ ] **工程**：运行 `npm run check`。改动共享组件、传输或接口时运行 `npm test` 和命中的专项；用浏览器或真实入口验收关键交互，区分模板编译、DOM 模拟、本地 Pages 与真实设备/服务。

常用命令（本地 Pages 启动见[贡献指南](docs/development.md)）：

```bash
npm run check
npm test

# 后台上传弹窗、共享传输与鉴权
node --test scripts/test-admin-inline-upload-ui.mjs scripts/test-admin-inline-upload-transport.mjs scripts/test-admin-upload-routes.mjs

# 文件夹对话框、文件项操作与自动保存；按改动选择
node --test scripts/test-admin-folder-create.mjs scripts/test-admin-entry-click.mjs scripts/test-admin-autosave.mjs
```

[浏览器验证脚本说明](scripts/verify/README.md)列有桌面／小屏冒烟、主题切换、目录和溢出场景。专项未覆盖本次新增的视觉或无障碍行为时，按清单补测，不把已有脚本当成全站达标证明。
