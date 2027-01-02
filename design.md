# K-Vault-Next 前端设计规范

用于设计、实现和评审 K-Vault-Next 网页界面。它回答三个问题：**先看哪个现有界面、复用哪套实现、怎样证明没有做出第二套**。管理后台是全站产品界面的视觉与交互样板；仅公开宣传页 promo 使用独立视觉。架构与部署约束见[本地开发与贡献指南](docs/development.md)。

文中的「现有实现」是可在仓库找到的参考；「必须」是新建或改动控件时的验收要求，不表示存量页面已全部达标。修一处问题时不要求顺手重做全站。

## 0. 总则：管理后台为基准，promo 独立

**管理后台的管理界面是产品界面的第一视觉参照。** 统一工作台现由 [index.html](index.html) 承载；旧后台页面已退役，复刻时可对照[历史样本](scripts/fixtures/legacy-workspace/README.md)，它只供本地开发，不是第二个线上入口。以「文件、分享、设置、传输」四个功能区的实际效果为准：文件看工作区、工具栏和批量操作；分享看列表与标签；设置看分组行、开关、帮助及单选浮层；传输看任务卡、状态和进度条，以上传工作台为样板。存储与上传配置归入设置。桌面与手机都对照实际入口，不以首页、历史截图、CSS 旧注释或宣传页作为冲突时的视觉裁决。CSS 公共令牌和组件的源码仍以 [design-system.css](assets/css/design-system.css) 为准；若基准与共享实现不一致，先确认并说明差异，不在目标页复制一套定义。

**统一的是界面语言，不是强制套同一布局。**

| 必须统一 | 可以按任务调整 |
| --- | --- |
| 颜色与主题语义、字与间距层级、圆角与浮层层级、主次按钮、图标及状态反馈、同语义组件的行为与可访问性。 | 信息密度、布局列数、内容宽度、是否显示工具栏或导航、同一组件的现有尺寸档，以及展示媒体本身的视觉。 |
| 相同任务用同样的触发方式、选择反馈和关闭机制；同样的危险等级使用同样的动作语义。 | 登录可用窄卡，预览可把画面铺满，公开分享可少显示管理信息；不因此另造按钮、菜单或错误状态。 |

**唯一页面级视觉例外是 [promo.html](promo.html)。** 它面向首次了解产品的人，自主决定排版、色板、插画、首屏、转场和宣传导航，不要求抄后台的卡片、Dock 或设置行。独立样式限定在 promo 页面或其专属样式层，不借全局覆盖影响产品页；产品组件也不从 promo 反向取样。promo 可保留现有主题机制和共享基础能力，仍须满足键盘导航、对比度、减弱动效、小屏可用、性能和安全要求。进入登录、上传或管理流程后，目标页回到后台基准，按钮和链接不误导用户。

## 1. 先找样板，再写界面

1. **确定用户在做什么。** 区分导航、视图切换、单选设置、多选、命令、文件选择和确认。都能「弹出列表」不代表可以互换：命令菜单执行动作，单选设置保留一个值。
2. **先定后台样板，再查目标页和共享实现。** 先在管理后台找同语义组件；目标页有同用途组件时，优先复用其中已符合后台基准的实现。后台没有对应功能时，沿用最接近的后台基础样式与已有任务组件。用户点名的界面优先做具体对照，例如「设置 → Show 公开影像展 → 展示样式」。先实际打开并操作，再在源码找结构、类、事件和状态。
3. **复用完整模式，不只复制类名。** 对照触发器、布局、浅/深主题、选中态、键盘、触屏、关闭和定位，再接业务数据和权限。后台和访客界面可以共享视觉，不能共享不适用的授权或状态。
4. **有明确差异才加局部适配。** 例如原生弹窗内的可用高度不同，可以给同一 picker 传弹窗边界，而不是重写浮层。只改与场景有关的部分，不覆盖共享基础定义、不抄第二套色值、阴影和动效。
5. **确无可复用实现才新增。** 在 PR 写清已有组件为何不合适、影响哪些页面、要验证哪些状态。一次性局部样式留在页面或对应模块；跨页样式进入现有共享层。不要为抽象而改动无关调用方。

快速定位：

```bash
rg -n '展示样式|function picker|ntx-node|product-choice' assets/js/native-workspace/{settings-model.mjs,settings.mjs,transfer.mjs}
rg -n 'function mountChoice|kv-choice-panel|cfg-popover__check|Escape' assets/js/product-controls.js
rg -n 'Design Tokens|focus-visible|prefers-reduced-motion' assets/css/design-system.css
```

## 2. 视觉基线与样式归属

除 promo 外，视觉基调以后台的**瓷白、雾蓝与深墨色文字**为准，深色主题取现有对应令牌。文件、表单和状态先保证能扫读；不使用大块高饱和蓝、发光描边或为装饰叠加多层玻璃。新增产品页不另开主题，局部设置、按钮与浮层不在相邻组件之间出现两套设计。

| 层级 | 现有真源 | 新改动规则 |
| --- | --- | --- |
| 全站令牌、基础组件、关键帧 | [assets/css/design-system.css](assets/css/design-system.css) | 使用现有 CSS 变量；公共 `@keyframes` 只在这里定义，HTML 内联样式不新增关键帧。公共视觉有意变更时检查所有使用页面。 |
| 主题与兼容 | [assets/js/theme.js](assets/js/theme.js)、[assets/css/theme.css](assets/css/theme.css) | `theme.js` 以根元素的 `data-theme` 驱动亮/暗色、保存同一偏好并同步标签页；没有偏好时现行为亮色。用 `ThemeManager`，不要发明第二个存储键或给已有切换器的页面再注入一个。`theme.css` 是旧样式兼容层，不是新主题令牌的落点。 |
| 后台设置与管理交互 | [settings.mjs](assets/js/native-workspace/settings.mjs) 的 `.ns-*`、[files.mjs](assets/js/native-workspace/files.mjs) 的文件工具栏，及 [product-controls.js](assets/js/product-controls.js) 的共享控件 | 设置以同页对应组件为准，复用分组、行、元信息、控制区和浮层；不要套用同文件中不等价的历史样式。 |
| 传输视觉 | [assets/css/transfer-console.css](assets/css/transfer-console.css) | 复用 `.kv-transfer-card`、`.kv-transfer-drop`、`.kv-transfer-progress`。状态、授权和协议由入口实现。 |
| 领域页面与资源 | [assets/css](assets/css)、[assets/js](assets/js)、[assets/vendor](assets/vendor) | 保留已有样式入口。字体、图标和第三方脚本沿用本地资源，不接外部 CDN，不为新界面放宽 CSP。 |

- **颜色按职责取值。** 页面底色用 `--bg-body`；文字层级用 `--text-main`、`--text-sub`、`--text-muted`；强调与焦点参考 `--primary`、`--primary-dark`、`--focus-ring`；成功、警告和危险用 `--c-*`；面和阴影用现有 `--glass-*`、`--shadow-*`。后台设置组沿用 `--group-bg`、`--hairline` 等局部令牌。
- **排版按现有尺度。** 用 `--font-sans`、`--fs-*`、`--sp-*`、`--r-*`、`--h-ctrl-*`，不在小组件里重定字号、间距和圆角。提交号和代码按场景用等宽字；进度和大小可用等宽数字以免跳动。
- **让操作有主次。** 一个弹窗或操作区通常只突出一个主动作；取消、更多和低频操作使用次要样式。危险色不作普通主色。文件列表优先用平实底色；浮层和菜单按现有实现使用抬升、阴影或模糊。工作台主导航采用贴边通栏：桌面标记在下沿，移动标记在上沿；移动栏使用不透正文的底色，并预留系统安全区。只让当前页的短线滑动，不移动文字、图标或徽标；关闭动效时直接对齐当前位置。
- **适配而非重绘。** 按页面顺序加载，基础层为 `design-system.css` → `theme.css` → 页面专用或局部样式。复用过渡与缓动，优先 `opacity`／`transform`；不在长列表逐行应用毛玻璃或布局动画。尊重 `prefers-reduced-motion` 与项目低性能模式，不让动画成为唯一反馈。

### 五区工作台：现代 Apple 风格

- 首页把快速上传、文件分类和常用入口分组，不添加缺少真实数据或实际任务的装饰模块。五区共享瓷白／深墨主题；导航、工具栏、分组、浮层和进度状态只调整已有语义控件。A 列表、B 平铺的结构与原权限保持不变。
- [工作台外观](assets/css/native-workspace-apple-chrome.css) 负责布局表面，[控件适配](assets/css/native-workspace-apple-controls.css) 将共享控件用于四个功能区；都沿用基础主题和控件逻辑。禁止把同类按钮、菜单和开关在相邻区再做一套。
- [切换动效](assets/css/native-workspace-motion.css) 只影响用户主动切换：选中标记移动、目标内容短距离淡入。首次绘制静止，切区立即更新路由与权限，不截取或保留上一个界面的画面。弹层、列表和开关优先复用现有短过渡；系统减弱动效或低性能档不播放位移。
- 核对 320、390 和 1440px、浅深两色和减弱动效。快切后只能有一个选中区，焦点可见；文件排序 Esc 回原控件，切区不打断上传，不触发额外的代码请求。

### 产品页首屏稳定性

- 顶部导航、首屏工具栏和底部导航不播放页面入场动画。当前页、指示器和已保存的视图在初次绘制时就位；本地偏好缺失或不可读时采用合法默认值。导航图标使用内嵌 SVG，不等待字体下载，也无需额外缓存。
- 请求未返回时显示加载，只有可用的查询成功且无数据才显示空状态；失败显示原因及重试，刷新尽量保留已确认的数据。保留用户主动切换、菜单和加载提示的动效。
- [promo.html](promo.html) 的导航、首屏和动画不受这些规则影响。

### 全站交互动效矩阵

**一次操作只动一个主体。** 先复用[基础动效](assets/css/design-system.css)和[产品控件](assets/css/product-controls.css)，不为动效改变按钮外观、导航层级或点击范围。新动效默认静止，只在 `prefers-reduced-motion: no-preference`、非 `data-perf="low"` 且未遮盖私有内容时启用。关闭动画后，文字、选中标记、焦点和操作结果仍完整可见。

| 操作 | 动什么 | 哪些不动 |
| --- | --- | --- |
| 按下、松开 | 已有按钮、图标和分段项复用按压；自定义独立控件按需加 `.kv-press`。按下用 `--dur-press`（90ms）与 `--ease-press` 缩至 `--press-scale`（0.97），松手以 `--dur-fast`（160ms）和 `--ease-fluid` 复位。 | 悬停不抬高按钮，禁用项不缩放；长行、菜单锚点、拖放区不整体缩放。不要在同一控件叠加 `scale` 与 `transform:scale()`。 |
| 选中、切换、聚焦 | 行和选项用 `.kv-state` 平滑改变已有色面；开关只滑动滑块、切换轨道颜色。页签只动选中标记和目标内容。专用选择器可在相同启用条件下用 `--transition-state` 或 `--transition-press`。 | 键盘焦点、勾选值、路由和权限立即更新；标签文字、工具栏、Dock 不随内容入场。 |
| 展开、收起、打开浮层 | 流内正文和相邻内容一起收放，见下节。菜单从触发器一侧展开；弹窗按 `--overlay-enter`／`--overlay-leave` 分开处理面板与遮罩。 | 不拿浮层撑高页面，不延迟校验或原生关闭；离场即停止命中和聚焦。私密内容直接清除，不保留退场画面。 |
| 新反馈、提示 | 操作后新显示的局部内容用 `.kv-feedback`（`@starting-style`），有明确入场生命周期时可用 `kv-content-in`。从下方 4px、不透明度 0.6 轻入，160ms 后释放动画属性。Toast 用原有顶部提示栈，撤销或消失时同步收拢。 | 不给整个状态区或每次轮询结果挂入场；不靠动画表示成功、失败或等待。 |
| 增删、重排、进度 | 新项可轻入；已有项按稳定键只补间位置（`--dur-base` 240ms，`--ease-fluid`）。进度仅跟随实际更新，能用原生 `progress` 就保留原生语义。 | 首次装载、回到缓存视图和保留行不重播，不按序号错峰；总量未知不模拟百分比，回执不明不显示完成。 |
| 文件移入回收站 | 确认后，单个和批量文件均从原位同步轻缩、虚化并淡出（200ms，最多 16 个可见项使用 5px 以内的模糊）；保留项平移补位（280ms）。 | 只模糊退场目标，不模糊整页、保留项或工具栏。请求不等动画，回执决定最终结果；搜索、刷新不触发回收特效。 |

| 界面 | 适用范围与边界 |
| --- | --- |
| [工作台](index.html) | 首页快捷操作与拖放、文件筛选和重排、分享切页与目录选择、传输选项和历史、设置选项及隔空投送均按上表。首屏、后台刷新和会话遮盖不做整页转场。 |
| [登录](login.html)、[密码库](vault.html)、[接入](webdav.html) | 按压、复制、选项和普通弹层可动；身份检查、锁库、密码历史收起、密钥和令牌隐藏必须立即生效。 |
| [分享](share.html)、[收文件](collect.html)、[展廊](show.html)、[预览](preview.html) | 选择、下载、提交和媒体工具复用控件反馈。手势直接跟手；不对拖拽、缩放内容或受保护画面再叠加整页动画。 |
| [备用首页](index2.html)、[宣传页](promo.html)、兼容跳转 | 备用首页沿用操作反馈；宣传页保留品牌首屏和独立编排，通用控件可复用按压。旧地址直接跳转，不加过场或等待。 |

验收覆盖亮、暗色及 320／390／1440px：用鼠标、触屏和键盘检查按住、松开、快速反向、Esc 和焦点归还，也要在减弱动效、低性能和中途失去权限时核对最终状态。不得用全局 `transition: all`、整页截图或等待动画完成来串联业务操作。

### 后台交互动效：复用并补齐进出场

- **浮层入场和出场成对。** 排序等单选浮层复用 [product-controls.css](assets/css/product-controls.css) 的白卡浮层动效（当前 `.kv-choice-panel`，历史 `cfg-pop`），以触发器侧为锚点，面板按高度逐步揭开，文字不拉伸；关闭时反向收拢并淡出，含向上翻转。点击选择、重复点击触发器、点外部和 Esc 都要正常关闭。支持顶层离场过渡时，先停止接收点击和焦点，再播完离场；不为动效替换原生关闭行为。
- **改变布局就让相邻内容跟随。** 筛选抽屉和筛选标签行复用 [design-system.css](assets/css/design-system.css) 的 `collapse` 高度过渡，把间距放进随高度收放的区域。下面的文件列表应跟随推开和收回，不要只给面板做淡入、让列表硬跳。选项变动涉及文件重排时，复用 [files-motion.mjs](assets/js/native-workspace/files-motion.mjs) 已有的条目位置过渡，不重复挂载列表。
- **原生折叠区只动正文。** 工作台中占据文档流的 `details` 复用[原生折叠过渡](assets/css/native-workspace-motion.css)：高度按 `--dur-base` 和 `--ease-fluid` 在零与内容实际高度间过渡，淡入淡出用 `--dur-fast`。不拦截 `summary`、延迟切换 `open` 或重建内容；默认展开不播入场，反复点击从当前高度折返，收起时正文立即停止接收点击和焦点。减弱动效、低性能或能力不完整时直接使用原生展开。账户浮层、菜单和侧栏不套用此规则。
- **目录切换不等于文件命令。** 浮层使用根目录、文件夹图标和层级缩进定位，当前目录用勾标及底色；点击目录名进入，点展开箭头只显示下一级，不改变查询或页面滚动。大目录只在浮层内滚动，Escape 收起并归还焦点。
- **验收看过程，不只看最终截图。** 实测桌面和窄屏的开启、关闭、快速切换和排序/筛选后的列表位置。保持焦点回退、触控、数据查询与保存原样；系统减弱动效时直接更新，低性能模式跳过布局类动画。首屏就位不加动画。

### 连续曲率圆角：平滑度 0.6

- **几何**：平滑度 `s = 0.6`（上限 `1`）；按边框盒宽高与四角半径生成 `Bézier → 圆弧 → Bézier` 路径。每角的平滑段初始展开长度为 `(1 + s)R`；空间不足时优先减少平滑度，不改组件原有半径。与直线衔接时曲率为 `0`，与圆弧衔接时为 `1/R`，位置和切线也连续（`G²`）。路径坐标写到 12 位小数；等宽实线以边框中心线绘制，半径减去半个描边宽度。零半径保持直角。
- **渲染**：原生路径描边与 SVG 兼容绘制共用同一几何；SVG 只画均匀实线和显式声明的纯色背景，不裁剪内容、不改点击区域或布局，也不创建额外容器。共享组件通过 `--kv-corner-fill` 声明纯色，并把同一个变量用于 CSS 背景；切换主题、悬停、选中或拖拽状态时一起更新。长列表只对进入视区附近的条目绘制，已打开的顶层弹窗不受列表视区限制。当前兼容绘制覆盖后台文件项、文件夹图标底座、目录和上传弹窗、设置组、共用菜单与传输卡片中的合格表面。
- **保留原样与回退**：圆形、胶囊、特殊描边或半径放不下平滑段时保留原画法；SVG 兼容路径也不会替换图片缩略图和复杂背景。脚本禁用、浏览器能力不足、打印或强制配色时保留 CSS；支持则使用 `superellipse(1.5849625)`（`n = 3`），否则沿用 `border-radius`。宣传页不加载引擎。
- **验收**：`npm run test:corners` 检查路径与曲率，并随 `npm test` 运行。用原生和兼容渲染各验证一遍文件列表、弹窗、浅深色与焦点；不以某一原生系统的所有组件为像素级几何参照。

### 选项加载微过渡（历史节拍参考）

以下 80ms 门控和类名、常量、旧加载状态来自[历史后台样本](scripts/fixtures/legacy-workspace/README.md)；共享关键帧仍见 [design-system.css](assets/css/design-system.css)。它们是中性载入、快速返回避免闪烁及反向微位移的设计参考，不是当前工作台已实现这些状态机的声明。当前设置以 [settings.mjs](assets/js/native-workspace/settings.mjs) 与 [settings-model.mjs](assets/js/native-workspace/settings-model.mjs) 的分组读取、状态提示和保存为准。不要加载旧文档或移植旧状态机来获得同样节拍。

- **适用范围**：仅参考历史后台底部板块中按需读取的设置/统计区块——状态提示 `.settings-loading` / `.settings-loading__text`（`settingsLoading`、`thumbLoading`、`airdropLoading`、`airdropStatsLoading`）及首次慢载入后真正新挂载的内容块（`.cfg-group`、防盗链分组、隔空投送统计区与条件出现的双写行）。不用于常驻 DOM 的静态卡片、整页切换或长列表逐行入场；严禁扩散到 [promo.html](promo.html) 或其共享基类。
- **参数与令牌**：
  - 防闪屏门控延迟：`SETTINGS_HINT_DELAY_MS = TRASH_PENDING_DELAY_MS`（`80ms`）。接口在 `80ms` 内返回时，不渲染提示文案、不触发内容入场动画，避免快载入闪屏。
  - 状态提示入场（`.settings-loading__text`）：关键帧 `settingsLoadIn`（`opacity: 0 → 1`、`transform: translate3d(0, 4px, 0) → translate3d(0, 0, 0)`，与 `vaultRowOut` 的 `-4px` 反向），时长 `var(--dur-fast)`（`0.16s`），缓动 `var(--ease-fluid)`，`backwards` 填充；容器 `.settings-loading` 固定 `min-height: 36px` 与中性色 `--text-muted`。
  - 新出现选项内容入场（`.is-settings-entering`）：复用 `settingsLoadIn`，时长 `var(--dur-base)`（`0.24s`，与 `SETTINGS_ENTER_ANIM_MS = DELETE_ANIM_MS` 对齐），缓动 `var(--ease-fluid)`，`backwards` 填充（动画结束后回到 `transform: none`，不残留合成层或遮挡 `.cfg-popover`）；仅动 `opacity`／`transform`，不阻断交互。
- **复用方式**：关键帧与过渡类统一定义在 [assets/css/design-system.css](assets/css/design-system.css)，页面内联不再定义 `@keyframes`。JS 侧统一经 `settingsLoadState` 与 `_beginSettingsLoad` / `_endSettingsLoad` 按组管理，重进标签或后台刷新时保持既有 DOM 在位（仅以 `aria-busy` 标明刷新），不卸载、不跳布局、不重复播放、不增加请求，也不改动保存与删除逻辑。
- **降级与无障碍规则**：
  - `prefers-reduced-motion: reduce`：CSS 对 `.settings-loading__text` 与 `.is-settings-entering` 显式设 `animation: none !important`，JS 同步跳过挂入 `.is-settings-entering`；慢载入（`≥ 80ms`）的状态文案照常呈现。
  - `html[data-perf="low"]`：只涉及一次性合成属性，无毛玻璃或常驻循环动画，按现有低性能策略保持可用。
  - 键盘焦点与读屏：`.settings-loading` 保留 `role="status" aria-live="polite"` 且在 `80ms` 后才写入文案，避免快载入触发无效播报；重进或刷新不拆卸原控件，不抢夺也不丢失键盘焦点。

## 3. 常用组件对照表

| 用户意图 | 应找的现有组件与源码 | 不要混用 |
| --- | --- | --- |
| 设置页显示状态、改配置 | [settings.mjs](assets/js/native-workspace/settings.mjs)：`.ns-groups`、`.ns-group`、`.ns-card`、`.ns-row`、`.ns-row-title`；输入与状态提示复用对应编辑器、`.ns-note` 和 `.ns-hint`。 | 不为同组新增一张高对比表单卡或第二套分隔线；重进或刷新时不以加载占位卸载已有表单。 |
| 从若干选项中选一个设置值 | [settings-model.mjs](assets/js/native-workspace/settings-model.mjs) 的 **Show 展示样式**，及 [transfer.mjs](assets/js/native-workspace/transfer.mjs) 的 `ntx-node`；两者使用 [product-controls.js](assets/js/product-controls.js) 的 `product-choice`。 | 支持增强时不用裸 `<select>`、纯操作菜单或仅样式相似的自制下拉替换；保留原生回退。 |
| 并列视图、标签或短过滤项 | [shares.mjs](assets/js/native-workspace/shares.mjs) 的分享子标签及 `.kv-segment`、`.kv-segment__item`；其他页面找对应现有组件。 | 不把视图导航做成持久设置，或用表单下拉替代页签。 |
| 开或关，且表示持续状态 | [assets/css/design-system.css](assets/css/design-system.css) 的 `.switch`，参考 [settings.mjs](assets/js/native-workspace/settings.mjs) 的 `.ns-toggle-row`。 | 不用开关执行一次性删除、刷新或下载。 |
| 提交、取消、文件工具栏 | [assets/css/design-system.css](assets/css/design-system.css)：`.btn`、`.btn--primary`、`.btn--ghost`；[files.mjs](assets/js/native-workspace/files.mjs) 的 `.nf-classic-toolbar`。 | 不为同一工具栏加第三种按钮材质；跳转用链接，原地执行用按钮。 |
| 文件命令、确认或模态编辑 | [file-command-menu.mjs](assets/js/native-workspace/file-command-menu.mjs) 的文件命令菜单、[file-dialog.mjs](assets/js/native-workspace/file-dialog.mjs) 的 `fileDialog` / `dialogActions`；原地上传见 [transfer.mjs](assets/js/native-workspace/transfer.mjs) 的原生 `<dialog>`。 | 命令列表不是设置选项；危险操作不能只靠菜单文字变红来确认。 |
| 非关键补充说明 | [settings.mjs](assets/js/native-workspace/settings.mjs) 的 `.ns-hint` 与带 `aria-describedby` 的行内说明；旧 `<q-tip>` 是[历史样本](scripts/fixtures/legacy-workspace/README.md)中的参考。 | 不把确认、错误、重试入口藏在悬停提示里。 |
| 文件、队列、拖放、进度 | [files.mjs](assets/js/native-workspace/files.mjs) 的文件页与 [transfer.mjs](assets/js/native-workspace/transfer.mjs) 的共享上传入口、队列；[assets/css/transfer-console.css](assets/css/transfer-console.css) 的 `.kv-transfer-*`。 | 不为上传、收文件、下载分别发明进度条；视觉复用不意味着放宽鉴权。 |
| 文件预览、下载与操作反馈 | [assets/js/quick-look.js](assets/js/quick-look.js)、[assets/js/download-engine.js](assets/js/download-engine.js)、[assets/js/app-core.js](assets/js/app-core.js)：`KVaultQuickLook`、`KVault.scheduleDownload`、`KVault.showToast`。 | 不用自制 iframe、Toast 或伪进度替代现有预览、待办错误与控制流程。 |

这不是禁止原生控件：文件选择继续用 `<input type="file">`，模态可用原生 `<dialog>`；文件页排序和设置项优先用共享单选浮层，旧浏览器保留可用的原生回退。

## 4. 必看示例：Show 展示样式与上传存储位置

**反例：** 在支持共享增强的浏览器中，把后台原地上传的「存储位置」仅做成裸 `<select>`。值能改，不等于与「设置 → Show → 展示样式」相同：触发器、浮层、选中标记、主题和操作方式都不同。

**正确路径：** 在 [settings-model.mjs](assets/js/native-workspace/settings-model.mjs) 搜「展示样式」，由 [settings.mjs](assets/js/native-workspace/settings.mjs) 的 `picker` 渲染；[transfer.mjs](assets/js/native-workspace/transfer.mjs) 搜 `ntx-node` 看上传位置控件。二者共用 [product-controls.js](assets/js/product-controls.js) 的 `mountChoice` / `product-choice`，保留底层 `select` 和原 `change` 契约。验收逐项对照：

| 部位 | 现有实现与验收要求 |
| --- | --- |
| 行和触发器 | 设置行 `.ns-row` / `.ns-row-title`，上传行 `.ntx-setting`，共用 `.kv-choice` 内的 `.cfg-picker-val` 触发器。行内显示当前值与 `.cfg-picker-arrows`。加载、不可选择时说明原因并禁用，不显示看似能用的空按钮。 |
| 浮层 | 原生 Popover `.cfg-popover.kv-choice-panel`（不支持时保留原生选择）。沿用浅色白卡、暗色面、圆角、阴影和向上翻转 `.is-up`，不另写 CSS 近似版。 |
| 单选 | `.kv-choice-row` 中原生 radio 的 `checked` 状态控制 `.cfg-popover__check`；触发器用 `aria-expanded`、`aria-controls`，浮层用有名称的 `role="radiogroup"`，保留原生单选项语义。可访问名称含实际标签，蓝色不是唯一提示。 |
| 开关与边界 | 共享 `show`、`close` 和 `position` 由 `mountChoice` 管理，按可用视口定位并限制浮层高度。普通页面考虑 Dock；原生 dialog 内也须验收可用区域、向上翻转及内部滚动，不另加任意层级或绕过原生顶层行为。 |
| 焦点与关闭 | 共享控件参考 [product-controls.js](assets/js/product-controls.js) 的 `show`、`commit`、`close` 及键盘处理。键盘打开后定位选中项；方向键、Home/End 移动，Enter/Space 确认；Esc 先合 picker、焦点回触发器，再由外层处理。点按选项和点击外部不应触发父行第二次打开。改动自定义单选时必须验证这些行为，不假定所有历史 picker 已有相同的键盘支持。 |
| 保存边界 | Show 通过设置模型编辑并保存对应配置；上传选择通过 `s.selected` / `tx.savePreference('storageMode')` 沿用现有本机偏好契约。选存储不能自动开传，也不能改站点默认配置。共享的是视觉与交互，不是副作用。 |

改这类控件时，**在同一浏览器、主题和尺寸下同时打开样板和目标**，比较未展开、展开、已选、向上翻转和小屏触摸。只测「能选中」不算通过。实际共享控件用原生 radio；若其他场景确需 listbox，再参考 [WAI-ARIA Listbox Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/)，不能混用两套语义。

## 5. 页面落地规范

下表是新增或修改时的对齐目标，不要求在一次 PR 里翻新既有页面。未单列的产品页也适用第 0 节。

| 页面或场景 | 以后台什么作参照 | 保留什么任务差异 |
| --- | --- | --- |
| [总控台](index.html) | 参考存储、设置的卡片层级、状态和按钮。 | 先显示常用入口与需要处理的状态；控制台不是宣传首屏，不用大幅营销动效挡住操作。 |
| [工作台管理区（文件、分享、设置）](index.html) | 文件、分享、设置是跨页参照本身，内部继续找本分区最接近的交互。 | 文件保留路径、工具栏与选择模式；设置保持分组、标签—当前值—控件易扫描；不同分区不强行套同一种卡片。 |
| [共享传输区与原地上传](assets/js/native-workspace/transfer.mjs) | 文件区的菜单、选项和按钮，加上现有共享传输组件。 | 上传台承载全流程；后台保留当前目录内操作，不跳页。拖放、队列、回执、失败恢复的词和状态一致。 |
| [分享页](share.html)与[收文件页](collect.html) | 参考后台分享区、上传弹窗、表单与状态反馈。 | 面向访客用简化导航，清楚展示可访问或可提交的内容、限制和下一步；不暴露管理入口、凭据或不必要的内部信息。 |
| [文件预览](preview.html)与 [Show](show.html) | 产品导航、菜单、按钮、空态与错误反馈沿用后台语言。 | 图片、画布、排版可以以内容为主；Show 的「展示样式」是内容展陈预设，不是新的产品控件系统或第二个页面级例外。预览不遮挡关闭、切换和下载。 |
| [登录](login.html)、[密码库](vault.html) | 参考后台设置表单、确认与会话提示。 | 登录/解锁的主操作明确，不展示无权限导航或敏感记录；安全流程不为界面统一删减。 |
| [WebDAV 接入](webdav.html)等指南型产品页 | 参考后台设置的分组、折叠、复制反馈与页签。 | 给地址、示例、步骤足够空间，正文可更像文档；不把文档导航和产品配置混成同一个操作。 |
| 旧入口：[图库](gallery.html)、[文本粘贴](paste.html)、[收件管理](collect-admin.html) | 跟随跳转目标的产品样式，不单独做一套界面。 | 保持兼容跳转与必要的手动继续链接，不在旧入口另设业务操作。 |
| [promo 宣传页](promo.html) | 独立设计，不参加后台组件外观对齐。 | 以介绍产品和清晰引导为主；复用品牌识别和基础能力不等于套后台皮肤。 |

### 页面结构与层级

- **顶部负责定位。** 标题说清页面和任务；有真实目录层级才用面包屑。主要操作紧邻其作用对象，避免既放页头又在列表里重复同一个提交动作。图标配有文字或可访问名称，不发明含义模糊的手势。
- **按顺序组织操作。** 页签切换区域，筛选调整结果，单选改变配置，菜单执行命令；四者不可混用。同一类页签在当前项、顺序、键盘焦点及触屏状态上应一致。触发纯导航用链接，触发当前页行为用按钮。
- **把重要信息放在能够采取行动的位置。** 表单帮助靠近字段，错误与重试留在对应区域；轻微提示才交给 Toast。单个列表包含名称、状态、主要操作与必要元数据即可，同一内容不以标签、图标和正文反复三次。
- **控制浮层与页面跳转。** 简单补充操作优先原地菜单或对话框；涉及多步骤或完整流程时再使用独立页。当前浮层不能被后台 Dock、滚动容器或软键盘盖住，且不能用第二个遮罩隐藏状态。完成后返回到原触发场景或给清楚的去向。
- **列表要经得起规模变化。** 列表和平铺保持同样的命令、选择数量与反馈；大目录加载更多时保留当前位置与已选项，报错保留已显示内容并提供重试。批量动作前说清选择范围，不把当前页默认为全部文件。
- **文件多选只使用一条操作栏。** 顶部显示所选数量和「完成」，底部放「移动到」「下载」「回收」「更多」，复制链接与清空选择收进「更多」。手机多选时底栏暂时代替全局导航，退出后恢复；桌面保留主导航。

## 6. 桌面、手机与无障碍

- **小屏不丢功能。** 至少检查 320 CSS px、一个常见手机宽度（360 或 390 CSS px）和桌面视口。长文件名、路径、节点名和错误能换行，或省略后仍能查全；过窄时可给工具栏分组换行，不把关键按钮挤出屏幕。浮层、弹窗避开底部 Dock、软键盘与安全区；检查无全页横向滚动。 桌面端由页面根节点为传统滚动条预留空间，分区切换、列表变化或弹层开关不得让主内容横向跳动。
- **触屏不依靠鼠标。** 拖放必须有「选择文件」替代；右键、悬停、长按不能是唯一入口。保留触屏可见的「更多」或等效操作。移动端重要操作以 44 CSS px 命中区为目标，图标可小于命中区。拖动不能误触打开或上传。
- **打开、选择与命令不能串动作。** 文件视图沿用同页的打开、选择与批量规则；操作按钮、更多菜单和拖动不触发行的默认打开。用 `aria-current`、`aria-selected`、`aria-pressed` 表达实际语义，不只换颜色。
- **键盘完整走一遍。** Tab 顺序跟随读序，焦点环不被遮罩或滚动区域裁切；图标按钮有可访问名称，装饰图标不重复朗读。打开弹窗聚焦合理控件，关闭后回触发处或合理后继位置；没有用户动作时不抢焦点。禁用和等待要有清楚的原因。
- **不仅看得见，也能听见。** 用短文案描述关键状态；`role="status"` 报告重要进展，`role="alert"` 报告需立即注意的错误，不逐字节播报。用有名称的 `<progress>` 呈现可量化进度，总量未知不伪造数字。对比度以 WCAG AA 为最低目标（正文 4.5:1、大字 3:1；需辨识的控件和状态按 3:1 核对）；亮、暗主题都测。参见 [文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum) 与 [非文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast)。

## 7. 数据状态、传输与危险操作

### 状态和文案

| 状态 | 用户应看到什么 |
| --- | --- |
| 首次读取 | 说明在读取什么；不把加载当成空列表，不阻塞无关区块。 |
| 空数据或筛选无结果 | 区分「暂无文件」和「暂无符合条件的文件」；必要时提供创建、上传或清除筛选。 |
| 保存、处理中、冷却 | 说明在做什么，例如「等待存储确认」；防止重复提交。自动保存的草稿不能显示成已经生效。 |
| 部分完成、验证、过期或失败 | 区分成功与未确认的项，说明何时、怎样继续。设置保存失败保留有效输入；旧请求不覆盖用户已切换的目录、筛选或选择。 |
| 成功 | 服务端确认后才显示成功；操作影响当前目录时刷新当前目录，不清掉无关选中或误跳。短时操作反馈统一用顶部胶囊，不在按钮、表单或页面里再显示同一句。进度、失败后的下一步、未确认回执、一次性链接及逐项报告留在组件里。原生模态中的胶囊也须在遮罩上方可读，不抢焦点。 |

用任务词写短文案：「上传到」「移入回收站」「继续彻底删除」比「执行」「异常」清楚。大小、速率、日期沿用同页格式；短提交号应能获得完整值。提示或日志不展示密钥、令牌、私有存储地址、后端堆栈。

### 上传、下载与拖放

- 新上传入口复用 [assets/js/upload-engine.js](assets/js/upload-engine.js) 的超时、取消、分片、并发、重试与文件上传协议。当前共享上传入口与队列见 [transfer.mjs](assets/js/native-workspace/transfer.mjs)、[transfer-state.mjs](assets/js/native-workspace/transfer-state.mjs)，URL 转存适配见 [transfer-url.mjs](assets/js/native-workspace/transfer-url.mjs)。不复制 R2、Telegram 协议，不以减弱授权换取复用。后台上传只走 `/api/manage/upload/*`，会话过期停止并引导登录，不降级为访客上传。收文件的独立凭证、审核和隔离见[收文件链接指南](docs/guides/file-requests.md)。
- 目标目录在打开上传或外部文件拖入时确定并清楚展示，开传后不跟随浏览位置和节点操作漂移。拖入先预览，再确认开始；区分系统文件拖放和站内移动，在其他标签页或不相关弹窗不接管拖放。
- 已发送不等于已确认。拿到服务端回执才到 100%；续传先校验既有分片，统计按实际字节，不能超过总量或重复计算；暂停、继续、取消和重试要与底层实际能力一致。
- 超时不等于写入失败。直传结果不明时让用户先核对文件列表，不自动再发一次；有回执、幂等或经校验的断点才重试。遵守 Telegram 许可、冷却等规则。下载、暂停和浏览器保存限制参考[上传下载优化说明](docs/reference/upload-download-optimization.md)。

### 危险与不可逆操作

- 区分「移入回收站」「撤销访问」「彻底删除」和「远端清理完成」。说明对象、范围、恢复性和部分结果；清除密钥、重建数据库等操作的二次确认和近期认证以对应后端契约为准，不在前端模拟通过。
- 复用同页确认模式，危险按钮写明确动词；默认焦点不落在不可逆动作上。取消不发送写请求；已撤销访问但远端仍待清理时保留记录和「继续」入口，不谎报清理完成。
- UI 提示不替代服务端鉴权和范围校验；文件名和用户输入按文本处理，不将未转义内容写入 HTML。预览、下载隔离和 CSP 不为视觉放宽。

## 8. 实现边界与迁移

- **样板与目标同时验收。** 新组件若要修改共享规则，至少回看管理后台参考入口和一个其他使用页；局部修复优先改目标，别为了向后台对齐误改 promo。
- **样式与业务分开。** 可以共用按钮、浮层和进度结构，不共用访客与管理员的权限、接口、保存副作用；不能为视觉复用引入跨页全局选择器或多一份事件处理。
- **新页面默认继承。** 先列使用的后台样板、页面保留的任务差异、复用的共享组件；共享层确实缺口才按现有方式扩展。存量偏差分批收敛，只迁移本次涉及的路径，不捎带大规模重写。
- **promo 变更单独看。** 涉及共享样式、主题切换、导航跳转时额外验收 promo 未受意外影响；只改 promo 的局部表现不要求让产品页跟着变化。产品页的首屏、工作流和组件不导入 promo 专属表现。

## 8.1 产品控件模板：复用样式和交互，不接管业务

新组件先从下表选模板，不要从某页复制整段 CSS。管理后台是默认视觉基准；页面可留定位、宽度、文案及业务回调，通用材质、选中态和焦点态只在共享层定义。产品页需显式引入 `assets/css/product-controls.css`，需要白卡增强或键盘标签时再引入 `assets/js/product-controls.js`。这两个文件不在 `promo.html` 加载，禁止把产品规则改成全局覆盖来省一次引入。

| 场景 | 首选模板及约定 | 已迁移入口 / 刻意保留 |
| --- | --- | --- |
| 互斥的模式、布局、标签页 | `.kv-segment` + 直接子元素 `.kv-segment__item`。真实面板用 `tablist/tab/tabpanel` 与 `aria-selected`；仅改同一列表视图时用按钮 + `aria-pressed`。计数用 `.kv-segment__count`；按空间选 `--fill`、`--wrap` 或容器内 `--scroll`，不用固定宽度硬撑。 | 首页隔空投送、后台分享视图、上传历史/模式、Show 筛选与 WebDAV 的切换。已自带键盘逻辑的不重复绑定；静态真实标签可单独加 `data-kv-tabkeys`。筛选与只读徽章不是标签页。 |
| 设置级单选 | 后台既有 `.cfg-picker-val`、`.cfg-popover` 和选中勾是白卡基准。原表单已有 `select` 时用 `.kv-choice` 包住有名称的原控件，再由 `KVaultControls.mountChoice(select)` 或 Vue `v-product-choice` 增强。选项的实际值仍由原表单持有；方向键只移动焦点，Enter/空格或点击才确认，Esc 关闭并归还焦点；值未变化不重复保存。 | 后台文件排序、上传历史排序、后台 WebDAV 存储、Vault 自动锁与剪贴板设置复用白卡。浏览器不支持 Popover 时保留可用的原生选择；自由输入、多选及开关各保留自身语义。 |
| 三点命令菜单 | `.kv-command-surface` + `.kv-command-item`，共用实心白卡、暗色、焦点、分组线。定位、是否原生 `dialog` 以及关闭后的焦点交给入口。保持命令名称、危险项和二次确认，不把动作写成选项勾选。 | 后台文件菜单和上传结果菜单共用表面与命令项。嵌在其他浮层里的文件夹操作、全屏预览和需要额外确认的流程不强行改成同一个实现。 |
| 目录名称与移动目标 | 新建和重命名复用后台同一个原生目录名称弹窗，单名称编辑沿用设置「站点名称」的标签—值行语言（实际目录弹窗见 [files4-organize.mjs](assets/js/native-workspace/files4-organize.mjs)，当前设置行见 [settings.mjs](assets/js/native-workspace/settings.mjs)），唯一的编辑边界是输入自身，取文件区搜索框的细边线、圆角和底色，聚焦只增强这条边线。不在单个输入外另套灰色分组卡；移动时就地新建同样适用。移动窗口沿用相同表面与文件区面包屑，逐层呈现当前目录的直接子目录，深路径避免挤出窄屏。 | 点击行只进入该目录；返回上级、就地筛选、创建子目录都不移动源项目。目标有效且用户明确点击「移动到此处」才提交。禁止把整棵树平铺或让用户输入任意目标路径。 |
| 按钮、表单与短反馈 | `.btn` / `.btn--primary` / `.btn--danger-solid` 分清主次和确认；普通表单用共享输入及焦点样式。轻量操作提示统一 `KVault.showToast(text, type)`；错误、权限阻断及可重试状态留在操作附近。 | 后台/WebDAV 接入按钮、登录与收件页相关控件、备用首页 Toast 已归并。原生危险确认仍保留原有阻断和后续验证，本轮不改成异步。 |
| 传输面板、页尾与底部导航 | 传输卡、拖放、进度优先复用 `.kv-transfer-*`，总量未知时保留不定态。产品文档流页尾用 `.kv-site-footer`。当前五区工作台由 [index.html](index.html) 的唯一 `.nv-dock` 导航承载桌面与移动布局，保留实底、指示器、窄屏留白及键盘焦点，各分区仍保留权限边界。 | 控件复用不等于改动上传/下载实现、暂停续传或认证状态机；全屏媒体控制、工作台导航与宣传页页尾各守边界。 |

后台目录名称、移动目标和就地上传这三个原生弹窗统一复用通用弹窗的淡入、微位移和收束退场节奏。面板与遮罩分别过渡；退出完成前保持原生模态并锁住内部操作，之后再归还焦点。有存储选择浮层时，第一次 Esc 只收起它；减弱动效或不支持动画时立即关闭。

### 可复制的最小结构

只切换同一列表的排列方式，不用 `role="tab"`：

```html
<div class="kv-segment" role="group" aria-label="列表布局">
  <button type="button" class="kv-segment__item" aria-pressed="true">列表</button>
  <button type="button" class="kv-segment__item" aria-pressed="false">网格</button>
</div>
```

表单设置仍沿用原有存值、验证和提交逻辑。Vue 页面先调用 `KVaultControls.installVue(app)`，再挂载；非 Vue 页面在 DOM 就绪后调用 `mountChoice`，外部改值用 `syncChoice`，卸载用 `destroyChoice`。例：

```html
<span class="kv-choice">
  <select class="select" aria-label="存储节点" v-model="backend" v-product-choice>
    <option value="telegram">Telegram</option>
    <option value="r2">R2</option>
  </select>
</span>
```

**迁移验收：**新页面只加语义和页面约束，不覆盖白卡外观或状态色。核对 320/390/1440 px 的浅深主题、键盘打开/选择/Esc/归还焦点、禁用项不可选和同值不重复保存。触碰 Vault 模板后同步重新生成并校验 `vault-render.js`。若公共依赖有变，除了确认 `promo.html` 字节不变，还要对照首屏主按钮、滚动和展开后的顶栏、页尾及焦点，不只看 Git 文件清单。

## 9. QA 与 PR 验收清单

在 PR 写明「**后台对照入口 → 复用类/方法 → 必要差异 → 实际跑过的检查**」。改产品页外观时提供后台样板与新实现的同尺寸、同主题截图或录屏；改 promo 时提供它自己的前后对比，并注明样式作用域。只改文档不需要页面截图。如实列出未验证的设备和服务。

- [ ] **基准与例外**：产品页对齐后台；没有误用 promo 的视觉，改共享规则时也没有破坏 promo。
- [ ] **组件**：已在同语义界面找过样板。没有另造一套样式、色值或操作；例外有理由与影响范围。
- [ ] **外观**：亮色、深色、默认、选中、悬停、禁用和焦点均检查；浮层不被截断，小屏无溢出，长文件名与中文路径可读。
- [ ] **交互**：鼠标、触屏、Tab／方向键／Enter／Space／Esc 均可用；验证外部点击、焦点归还、返回键与切标签不会留住浮层，也不会误触上层动作。
- [ ] **状态**：加载、空态、失败、重试、部分成功、会话失效和重复点击均有明确结果；异步返回不会盖掉新上下文。
- [ ] **写操作**：传输覆盖根目录、嵌套目录、中文及 `#?%&+`、直传、分片、离线、取消、续传、鉴权和回执不明；危险操作覆盖取消不写、恢复、部分失败与权限边界。
- [ ] **工程**：运行 `npm run check`。改动共享组件、传输或接口时运行 `npm test` 和命中的专项；用浏览器或真实入口验收关键交互，区分模板编译、DOM 模拟、本地 Pages 与真实设备/服务。

常用命令（本地 Pages 启动见[贡献指南](docs/development.md)，Chromium 与 playwright-core 准备见 [CI](.github/workflows/ci.yml)；独立工具目录可用 `KVAULT_PLAYWRIGHT_MODULE` 指向模块入口，自选 Chromium 可用 `CHROME_PATH` 指向可执行文件。浏览器用例跳过不算验收通过）：

```bash
npm run check
npm test

# 当前工作台上传与共享传输；按改动选择
node --test scripts/test-native-workspace-transfer.mjs
# 已准备 Chromium 和 playwright-core 后，显式启用真实浏览器用例
KVAULT_FIRST_PAINT_BROWSER=1 node --test scripts/test-native-home-browser.mjs

# 当前工作台文件夹、文件项操作与设置；按改动选择
node --test scripts/test-native-workspace-files2.mjs scripts/test-native-files3-actions.mjs scripts/test-native-settings.mjs

# 历史上传和后台接口契约仍有专项回归，不代替当前 UI 验收
node --test scripts/test-admin-inline-upload-ui.mjs scripts/test-admin-inline-upload-transport.mjs scripts/test-admin-upload-routes.mjs
node --test scripts/test-admin-folder-create.mjs scripts/test-admin-entry-click.mjs scripts/test-admin-autosave.mjs
```

[浏览器验证脚本说明](scripts/verify/README.md)列有桌面／小屏冒烟、主题切换、目录和溢出场景。专项未覆盖本次新增的视觉或无障碍行为时，按清单补测，不把已有脚本当成全站达标证明。
