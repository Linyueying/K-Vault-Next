;(function () {
  "use strict";

  const dialog = window.KVaultUploadDialog;

  /* ===== 超限自动回落候选优先级（按单文件容量降序） ===== */
  const OVERFLOW_FALLBACK_CANDIDATES = ["r2", "telegram", "s3", "github", "huggingface", "discord"];

  /* ===== 抽屉页签顺序（决定前进 / 后退方向） ===== */
  const DRAWER_TAB_ORDER = ["storage", "folder", "history", "menu"];

  /* 「虚拟分片正式上线」公告的已读标记：只弹一次，改版时换 key 即可重新提示 */
  const CHUNK_LAUNCH_STORAGE_KEY = "kvChunkLaunchSeen:v1";

  // 存储和目录共用「上传设置」入口。
  const DOCK_SLOT_BY_TAB = { storage: 1, folder: 1, history: 2, menu: 3 };

  /* ===== 并行上传常量 ===== */
  const PARALLEL_DEFAULT_HEAVY = 2;
  const PARALLEL_DEFAULT_LIGHT = 1;
  const PARALLEL_MAX_HEAVY = 2;
  const PARALLEL_MAX_LIGHT = 1;
  const PARALLEL_OFF_CONCURRENCY = 1;

  /* ===== 大批量上传的渲染预算 =====
     100 个文件一次性进队列时，下面这两个上限决定了主线程还剩多少余量：
       QUEUE_VIEW_MIN_GAP —— 两次队列重渲之间的最小间隔；
       TASK_PREVIEW_BUDGET —— 同时保留的即时预览图数量上限。
     QUEUE_LEAN_LIMIT 见下方同名的那段注释。各自的推导都在对应注释块里。 */
  const QUEUE_VIEW_MIN_GAP = 150;   /* ms：两次队列落帧之间的最小间隔 */
  const TASK_PREVIEW_BUDGET = 12;   /* 队列里同时保留的即时预览图数量上限 */
  /* 队列长过这个数就切到去动画的精简模式。
     24 → 12：精简分支换的是「普通 <div> 而不是 transition-group」，收益来自省掉
     每行一次的 getBoundingClientRect 与被 .transition 拖垮的 shouldUpdateComponent
     （详见 resultLean 注释）。批量上传本来就是几十上百个文件，阈值放宽到 12 让更多
     场景落在快路径上；12 个以内新任务进场时的位移动画仍然可见，观感不受影响。 */
  const QUEUE_LEAN_LIMIT = 12;

  /* ===== 队列合帧渲染（本页最重的一处优化） =====
     问题：XHR 的 upload.onprogress 大约每 50ms 回调一次，而每次回调都是一个
     独立宏任务。Vue 只会合并同一 microtask 内的赋值为一次渲染，跨宏任务的赋值
     是「一次一渲」—— 于是队列里跑着 N 路并发时，每秒会产生 ~20N 次全组件重渲染。
     100 个任务的场景下一次渲染要 patch 上百张卡片（每张含缩略图、进度条、按钮组），
     主线程被吃光，表现就是「拖进去之后页面白几秒、浏览器提示未响应」。
     做法：纯展示字段（progress / uploadedBytes / speed）不直接写 item，先攒进
     pending 表，由一道闸门统一落地。闸门是双层的：
       1) 定时器先把频率压到 ~9fps（进度条在这个频率下观感依然顺滑）；
       2) 再用 rAF 对齐真实出帧时机，避免 flush 抢占用户的滚动与输入。
     ⚠️ status / want / error 这类参与调度判定的字段绝不能走这里：
        pickNextUploadTask 读的就是它们，延迟写入会让同一个任务被重复派发。 */
  const queueView = { pending: new Map(), timer: 0, last: 0 };
  function flushQueueView() {
    queueView.timer = 0;
    queueView.last = Date.now();
    const entries = Array.from(queueView.pending.values());
    queueView.pending.clear();
    for (const entry of entries) {
      const patch = entry.patch;
      const item = entry.item;
      if (patch.progress !== undefined) item.progress = patch.progress;
      if (patch.uploadedBytes !== undefined) item.uploadedBytes = patch.uploadedBytes;
      if (patch.speed !== undefined) item.speed = patch.speed;
    }
  }
  function scheduleQueueFlush() {
    if (queueView.timer) return;
    const wait = Math.max(0, QUEUE_VIEW_MIN_GAP - (Date.now() - queueView.last));
    queueView.timer = setTimeout(() => { queueView.timer = 0; requestAnimationFrame(flushQueueView); }, wait);
  }
  /* 展示字段的合帧写入入口：同一帧内对同一任务的多次更新只会保留最后一次 */
  function setQueueView(item, patch) {
    if (!item) return;
    const key = item.uid || item;
    const prev = queueView.pending.get(key);
    if (prev) Object.assign(prev.patch, patch);
    else queueView.pending.set(key, { item, patch: Object.assign({}, patch) });
    scheduleQueueFlush();
  }
  /* 丢弃某任务待写的 patch：任务进入终态前必须调用，否则那次迟到的 flush
     会把已经写到 100% 的进度条又拽回 99%。 */
  function dropQueueView(item) {
    if (item) queueView.pending.delete(item.uid || item);
  }

  /* ===== 大批量操作的分帧让出 =====
     批量的「暂停全部 / 继续全部 / 续传失败 / 清空队列」，以及「一批任务在同一时刻
     全部完成」，原来都在同一个同步块里遍历全部任务：每个任务要作废 runToken、
     abort 在飞的 XHR、再改若干响应式字段。任务数一多（实测 50+）这一块会长到
     1.8s —— 主线程被完全占住，期间不响应任何输入。
     同类问题也出现在「完成高峰」：几十个 .task 在同一帧被卸掉，单帧内做几十次
     DOM 卸载 + 一次巨大的 style/layout 重算（实测该阶段 17.5fps、97% 帧超时）。
     做法与上面的进度闸门同一思路：把一次大同步块切成每帧一小块，块间让出主线程。
     切片取固定条数而不是「按耗时自适应」：自适应要在块内反复读时钟，而读时钟本身
     在热路径上有成本，且固定切片的并发语义更容易推理。 */
  /* 批量操作进行中的标记。
     用途：任务行的按钮组是 <transition-group>，它每次重渲染都要走一遍
     hasCSSTransform()（克隆节点 + 强制样式重算）与 FLIP 位置记录，单次约 16ms。
     单行的暂停/继续只有 1 行参与，完全付得起；但「暂停全部 / 继续全部 / 续传失败」
     会一次性改掉几十个任务的状态，几十行同时各来一遍就是 1.2s 级的卡顿（实测
     22 行时按钮组重渲染 73 次 ≈ 1.2s，单帧尖峰 2.2s）。
     因此在批量操作期间临时把按钮组降级成普通 div（放弃这一次性几十行同时播的
     按钮切换动画 —— 它本来也是视觉噪音），单行操作不受影响，动画照旧。 */
  const uiPerf = Vue.reactive({ batchOp: false });

  /* 多少个任务以上才算「值得为此降级」。低于这个数时同时重渲染的行数很少，
     一次性播几行的按钮切换动画是好看的，不值得牺牲它。 */
  const BATCH_DEGRADE_MIN = 6;
  /* 开一次批量操作：在改动状态前把按钮组降级，改完再恢复。
     返回的 restore 必须在 finally 里调用，否则按钮组会永久退化成 div。
     降级/恢复各会让所有行的按钮组重挂载一次（组件类型从 TransitionGroup 换成
     div 再换回来），是 O(行数) 的一次性成本；换来的是省掉 O(行数 × 状态变更次数)
     次 FLIP 位置记录 —— 实测 22 行批量操作下 73 次重渲染 ≈ 1.2s，换两次挂载不到它的零头。
     另外：新挂载的 transition-group 默认没有 appear，因此这两次挂载都不会播
     进场动画，视觉上完全无感。 */
  function beginBatchOp(count) {
    if (count < BATCH_DEGRADE_MIN) return () => {};
    uiPerf.batchOp = true;
    return () => { uiPerf.batchOp = false; };
  }

  const BATCH_YIELD_CHUNK = 12;
  function yieldToBrowser() {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
      else setTimeout(resolve, 0);
    });
  }
  /* 分帧遍历：每帧最多执行 chunk 次 fn，块间让出主线程 */
  async function forEachChunked(items, fn, chunk = BATCH_YIELD_CHUNK) {
    for (let i = 0; i < items.length; i += chunk) {
      const end = Math.min(i + chunk, items.length);
      for (let j = i; j < end; j++) fn(items[j], j);
      /* 只在还有剩余块时让出，避免最后一块白等一帧 */
      if (end < items.length) await yieldToBrowser();
    }
  }

  /* 扩展名 → 图标类名 / 分类的记忆表（见 getFileIcon / getFileCategory） */
  const FILE_ICON_CACHE = new Map();
  const FILE_CATEGORY_CACHE = new Map();

  /* 单个任务的自动重试预算（不含首次尝试）。 */
  const AUTO_RETRY_BUDGET = 2;

  /* ===== 存储节点元数据（唯一真相来源，合并原 getStorageIcon + storageLabel） =====
     注意：auto 的 label 为 "智能"，用于顶栏胶囊；设置列表里的行标题是硬编码的
     "智能节点"，不受这里影响。 */
  /* short 用于窄屏（≤680px）的上传队列「储存位置」标签：
     完整名在 390px 屏上要 96px，会把操作列撑宽、反过来挤压文字区。
     两条文本都由这里出，避免别处再硬编码一份导致两处文案对不上。 */
  const STORAGE_META = {
    auto:        { label: "智能",           short: "智能", icon: "fas fa-wand-magic-sparkles" },
    telegram:    { label: "Telegram",       short: "TG",   icon: "fab fa-telegram" },
    r2:          { label: "Cloudflare R2",  short: "R2",   icon: "fas fa-cloud" },
    s3:          { label: "Amazon S3",      short: "S3",   icon: "fas fa-database" },
    discord:     { label: "Discord",        short: "DC",   icon: "fab fa-discord" },
    huggingface: { label: "HuggingFace",    short: "HF",   icon: "fas fa-robot" },
    github:      { label: "GitHub",         short: "GH",   icon: "fab fa-github" },
  };

  /* ===== 递归目录树组件 ===== */
  const folderNodeComponent = {
    name: "folder-node",
    props: {
      node: { type: Object, required: true },
      depth: { type: Number, default: 0 },
      currentPath: { type: String, default: "" },
      expanded: { type: Object, default: () => ({}) },
    },
    computed: {
      hasChildren() { return !!(this.node.children && this.node.children.length); },
      isExpanded() { return !!this.expanded[this.node.path]; },
    },
    methods: {
      onSelect() { this.$emit("select", this.node.path); },
      onToggle(e) { e.stopPropagation(); if (!this.hasChildren) return; this.$emit("toggle", this.node.path); },
      onRename(e) { e.stopPropagation(); this.$emit("rename", this.node); },
      onDelete(e) { e.stopPropagation(); this.$emit("delete", this.node); },
      onShare(e) { e.stopPropagation(); this.$emit("share", this.node); }
    },
    template: `
      <div>
        <div class="tree-row" :class="{ active: node.path === currentPath }"
          :style="{ paddingLeft: (10 + depth * 18) + 'px' }" @click="onSelect">
          <span class="tree-row__arrow" :class="{ empty: !hasChildren }" @click="onToggle">
            <i v-if="hasChildren" class="fas fa-chevron-right"
              :style="{ transform: !isExpanded ? 'none' : 'rotate(90deg)' }"></i>
          </span>
          <i class="fas tree-row__icon" :class="hasChildren && isExpanded ? 'fa-folder-open' : 'fa-folder'"></i>
          <span class="tree-row__name">{{ node.name }}</span>
          <!-- L2：这里原本包一层 <transition name="count">。folder-node 是递归组件，
               每个目录节点一个 —— 目录一深就是上百个 Transition 实例。
               改由 .tree-row__count 自身的 animation: countIn 承担进场。
               （注意 index.html 里 selection-bar__count 仍在用 name="count"，
                共享层的 .count-* 类因此保留不动。） -->
          <span class="tree-row__count" v-if="node.fileCount > 0">{{ node.fileCount }} 文件</span>
          <div class="tree-row__actions">
            <button class="btn btn--ghost btn--icon btn--sm" @click="onShare" title="分享此目录"><i class="fas fa-share-nodes"></i></button>
            <button class="btn btn--ghost btn--icon btn--sm" @click="onRename" title="重命名"><i class="fas fa-pen"></i></button>
            <button class="btn btn--ghost btn--icon btn--sm" @click="onDelete" title="删除"><i class="fas fa-trash"></i></button>
          </div>
        </div>
        <transition name="tree-children">
          <div class="tree-children" v-if="hasChildren && isExpanded">
            <div>
              <folder-node v-for="child in node.children" :key="child.path" :node="child" :depth="depth + 1"
                :current-path="currentPath" :expanded="expanded"
                @select="$emit('select', $event)" @toggle="$emit('toggle', $event)"
                @rename="$emit('rename', $event)" @delete="$emit('delete', $event)"
                @share="$emit('share', $event)"></folder-node>
            </div>
          </div>
        </transition>
      </div>
    `,
  };

  /* ===== 上传队列组件 =====
     为什么要把这块从主模板里拆出来：
     整个页面原本是**一个**组件，模板有上千个节点。任何响应式变化（哪怕只是
     某一个上传任务的 progress 从 41 变成 42）都会让这一个 render 函数从头跑到尾 ——
     上传区、抽屉、历史面板、dock、交付面板全部重新生成一遍 vnode 再 diff。
     队列是整页里变化最频繁的部分（进度每秒都在动），把它单独成组件之后：
       - 任务字段变化 → 只重渲染这 90 行模板；
       - 父组件的 render 不再读取 uploadingFiles 的内容，因此也不会被它带节奏。
     要真正做到第二点，父组件往这里传的东西必须小心：
       - files 只传引用（父 render 不读元素内容，故不建立内容依赖）；
       - 三个计数（失败 / 进行中 / 已暂停）改为在子组件内基于 files 计算。
         它们原本是父组件的 computed，父模板一读就等于把「队列内容」变成
         父组件的依赖 —— 那这次拆分就白拆了。
     另外 ui / actions 两个句柄对象必须是**稳定引用**（父组件用 computed +
     markRaw 提供）：若每渲染一次就传一个新对象，子组件的 props 会一直"变化"，
     父组件一渲染就会把子组件也拖下水。 */
  /* 上传队列里的「单行」。
     为什么连一行都要拆成组件：upload-queue 的 render 里如果直接铺开 100 个 .task，
     任何一个 file.progress 变化都会让它整棵子树重新 patch —— 实测一次样式重算覆盖
     ~578 个元素（CDP trace: UpdateLayoutTree elementCount 中位数 578、最大 740）。
     拆成组件后 Vue 的 shouldUpdateComponent 会逐个比 props：file / ui / actions /
     expanded 四个引用都没变的行整行跳过，一次进度更新就只剩那一行重渲染。

     ⚠️ 这个跳过是有前提的 —— 行 vnode 上不能挂 transition。
     Vue 的 shouldUpdateComponent 开头就是
       if (nextVNode.dirs || nextVNode.transition) return true
     而 <transition-group> 会给每个子 vnode 挂上 transition 钩子，所以哪怕写了
     :css="false"（只是不检测 CSS 过渡时长），也会把 100 行全部放行重渲染。
     因此 upload-queue 在 lean（> QUEUE_LEAN_LIMIT 行）时改用普通 <div class="list">：
     超过 24 行时进场/位移动画本来就已经关掉了，这条路径没有视觉损失。 */
  /* 任务行的「操作按钮组」，单独拆成组件。
     为什么连按钮组都要拆：按钮组用的是 <transition-group>，而它的 render 会对每个
     既有子节点调 getBoundingClientRect() 记录 FLIP 位置 —— 这段在 render 里、
     不受 :css 影响（见下方 actionWrap 注释）。按钮组若留在行模板里，行每次因
     「进度 / 字节数 / 速率」更新而重渲染时，都会顺带把按钮组重渲染一次；
     队列 23 行做批量操作时，实测仅这一项就吃掉约 1.2s CPU、单帧尖峰 2.2s。
     拆成组件后 props 只有 status / file / actions / lean —— 进度、字节数、速率这些
     高频变化的字段都不在 props 里，于是进度更新时「行会重渲染、而本组件因 props
     全等被 Vue 的 shouldUpdateComponent 整个跳过」，按钮组完全不动。
     FLIP 只在 status 真的变化（按钮确实要换、动画确实该播）时才发生：
     动效照旧，开销只在真正该付的时候付。
     剩下的一种情况是「批量操作让几十行的 status 同时变」——那时该播的动画确实有
     几十份，但代价是几十次 FLIP。这种由 uiPerf.batchOp 在批量期间降级掉（见
     beginBatchOp），单行操作不受影响。 */
  const taskActionsComponent = {
    name: "task-actions",
    props: {
      /* 只传状态这一个字符串，而不是让本组件去读整个 file：
         这样 file 上其他字段（进度 / 字节数 / 速率）再怎么变都不会牵动按钮组。 */
      status: { type: String, required: true },
      /* 任务对象只用于把 file 回传给操作回调 —— 回调不在 render 期求值，
         因此不会形成响应式依赖 */
      file: { type: Object, required: true },
      actions: { type: Object, required: true },
      lean: { type: Boolean, default: false },
    },
    computed: {
      /* 什么时候还值得用 transition-group：只有当按钮切换动画真的会被看到、
         而且只有少数几行在动的时候。
           - lean：> QUEUE_LEAN_LIMIT 行，进场/位移动画本就全关了，按钮切换也
             没有动画，却仍要付 FLIP 位置记录的开销 —— 换掉没有观感损失。
           - 批量操作进行中：几十行同时换按钮，那种「一排按钮集体闪一下」本来就
             是视觉噪音，而它要付几十次 FLIP 位置记录的代价（实测 22 行批量操作
             下按钮组重渲染 73 次 ≈ 1.2s、单帧尖峰 2.2s）。
         注意不能写 <component :is="'transition-group'"> —— 内置组件不在字符串
         组件注册表里，那样只会渲染出一个名为 transition-group 的自定义元素，
         这里直接取 Vue.TransitionGroup 这个组件对象。 */
      animated() { return !this.lean && !uiPerf.batchOp; },
      actionWrap() { return this.animated ? Vue.TransitionGroup : "div"; },
    },
    template: `
    <component :is="actionWrap" class="taskAct" :name="animated ? 'taskAct' : undefined" :tag="animated ? 'div' : undefined">
      <button v-if="status === 'uploading' || status === 'processing' || status === 'waiting'"
        key="pause" type="button" class="btn btn--ghost btn--icon" @click="actions.pause(file)" title="暂停" aria-label="暂停"><i class="fas fa-pause" aria-hidden="true"></i></button>
      <template v-if="status === 'paused'">
        <button key="resume" type="button" class="btn btn--primary btn--icon" @click="actions.resume(file)" title="继续上传" aria-label="继续上传"><i class="fas fa-play" aria-hidden="true"></i></button>
        <button key="paused-cancel" type="button" class="btn btn--danger btn--icon" @click="actions.cancel(file)" title="取消上传" aria-label="取消上传"><i class="fas fa-xmark" aria-hidden="true"></i></button>
      </template>
      <template v-if="status === 'error'">
        <button v-if="!file.outcomeUnknown || file.uploadId" key="err-resume" type="button" class="btn btn--primary btn--icon" @click="actions.retry(file)" :title="file.outcomeUnknown ? '核对原任务' : '从断点续传'" :aria-label="file.outcomeUnknown ? '核对原任务' : '从断点续传'"><i class="fas fa-rotate-right" aria-hidden="true"></i></button>
        <button v-if="!file.outcomeUnknown && !file.pendingComplete && !file.reconcileOnly" key="err-retry" type="button" class="btn btn--ghost btn--icon" @click="actions.retryFromStart(file)" title="从头重传" aria-label="从头重传"><i class="fas fa-rotate-left" aria-hidden="true"></i></button>
        <button key="err-cancel" type="button" class="btn btn--danger btn--icon" @click="actions.cancel(file)" title="取消上传" aria-label="取消上传"><i class="fas fa-xmark" aria-hidden="true"></i></button>
      </template>
      <template v-if="status === 'blocked'">
        <a v-if="file.requiresLogin" key="blocked-login" class="btn btn--ghost btn--icon" :href="actions.loginUrl" aria-label="去登录" title="去登录"><i class="fas fa-right-to-bracket" aria-hidden="true"></i></a>
        <button key="blocked-cancel" type="button" class="btn btn--danger btn--icon" @click="actions.cancel(file)" title="移除" aria-label="移除"><i class="fas fa-xmark" aria-hidden="true"></i></button>
      </template>
    </component>
    `,
  };

  const uploadTaskComponent = {
    name: "upload-task",
    components: { "task-actions": taskActionsComponent },
    props: {
      file: { type: Object, required: true },
      ui: { type: Object, required: true },
      actions: { type: Object, required: true },
      /* 长文件名展开态：由父组件持有，避免把纯 UI 状态混进任务对象 */
      expanded: { type: Boolean, default: false },
      lean: { type: Boolean, default: false },
    },
    computed: {
      /* 这些原本是模板里重复调用的纯展示函数，提成 computed 后一行内只算一次 */
      icon() { return this.ui.getFileIcon(this.file.name); },
      longName() { return this.ui.isLongFileName(this.file.name); },
      nodeMode() { return this.ui.taskNodeMode(this.file); },
      nodeLabel() { return this.nodeMode ? this.ui.storageLabel(this.nodeMode) : ""; },
      nodeIcon() { return this.nodeMode ? this.ui.getStorageIcon(this.nodeMode) : ""; },
      statusText() { return this.file.statusText || this.ui.getStatusText(this.file.status); },
      /* 只在「已完成」时露出的一点点信息：这次用了虚拟分片。
         上传前/上传中不再展示任何虚拟分片标识，避免变成功能宣传位。 */
      chunkHint() {
        return this.file.status === "success" && this.file.virtualChunk ? "· 虚拟分片" : "";
      },
      chunkHintTitle() {
        const c = this.file.virtualChunk;
        if (!c) return "";
        return `已按 ${this.ui.formatSize(c.chunkSize)} 切片为 ${c.totalChunks} 片直传 Telegram`;
      },
      showProgress() {
        const s = this.file.status;
        return s === "uploading" || s === "processing" || (this.file.progress || 0) > 0;
      },
      progressScale() { return "scaleX(" + ((this.file.progress || 0) / 100) + ")"; },
    },
    methods: {
      toggleName() {
        if (!this.longName) return;
        this.$emit("toggle-name", this.file);
      },
    },
    template: `
<div class="task kv-transfer-card">
  <img v-if="file.preview" :src="file.preview" class="task__thumb kv-transfer-card__icon" loading="lazy" decoding="async" alt="" />
  <div v-else class="task__thumb kv-transfer-card__icon" :data-task-uid="file.previewDeferred ? file.uid : null"><i :class="icon"></i></div>
  <div class="task__info kv-transfer-card__body">
    <div class="task__header">
      <div class="task__name kv-transfer-card__name"
           :class="{ 'task__name--long': longName, 'is-open': expanded }"
           :title="file.name"
           @click="toggleName">{{ file.name }}</div>
    </div>
    <div class="task__meta kv-transfer-card__meta">
      <span class="task__nowrap">{{ ui.formatSize(file.uploadedBytes || 0) }} / {{ ui.formatSize(file.size) }}</span>
      <span class="task__status" :title="statusText" :class="{ 'task__status--warn': file.statusTone === 'warn', 'task__status--info': file.statusTone === 'info' }">• {{ statusText }}<span v-if="file.progress !== undefined" class="task__nowrap"> ({{ file.progress }}%)</span></span>
      <span v-if="chunkHint" class="task__chunkhint" :title="chunkHintTitle">{{ chunkHint }}</span>
    </div>
    <div class="task__subline" :class="{ 'is-on': !!(file.speed || file.error || file.statusHint) }">
      <span class="task__subline-inner">
        <span v-if="file.speed" class="task__speed">• {{ file.speed }}</span>
        <span v-else-if="file.error" class="task__err" :title="file.error">• {{ file.error }}</span>
        <span v-else-if="file.statusHint" class="task__hint" :class="{ 'task__hint--warn': file.statusTone === 'warn' }" :title="file.statusHint">• {{ file.statusHint }}</span>
      </span>
    </div>
    <div class="progress kv-transfer-progress" v-if="showProgress">
      <div class="progress__val" :class="{ 'progress__val--warn': file.statusTone === 'warn' }" :style="{ transform: progressScale }"></div>
    </div>
  </div>
  <div class="task__actions">
    <span class="task__node" v-if="nodeMode" :title="'储存位置：' + nodeLabel">
      <i :class="nodeIcon"></i><span class="task__node-full">{{ nodeLabel }}</span><span class="task__node-short">{{ ui.storageShortLabel(nodeMode) }}</span>
    </span>
    <!-- 操作按钮组已抽成 <task-actions>，只依赖 status。
         不要把它搬回行模板里：那样行每次因进度更新重渲染都会连带重渲染按钮组，
         而按钮组是 <transition-group>，重渲染就要对每个子节点做一次 FLIP
         位置记录（getBoundingClientRect）。详见该组件上方的注释。 -->
    <task-actions :status="file.status" :file="file" :actions="actions" :lean="lean" />
  </div>
</div>
    `,
  };

  /* 队列头部（标题计数 + 批量操作按钮）。
     为什么连这块都要单独拆成组件：failedCount / activeCount / pausedCount 三个计数
     都是「遍历 files 读每个任务的 status」算出来的。把它们留在 upload-queue 的
     render 里，任何一个任务的 status 变化都会让 upload-queue 整棵重渲染 ——
     连带把它内部的 <transition-group> 也重渲染一次，而 transition-group 的 render
     会对每个既有子节点调 getBoundingClientRect() 记录 FLIP 位置（这段在 render 里、
     不受 :css 影响，详见 uploadTaskComponent 里 taskAct 的注释）。
     实测队列 23 项做批量操作时 getBoundingClientRect 独占约 1.3s、单帧尖峰 2.2s。
     拆出去之后：status 变化只重渲染这个头部组件；upload-queue 只依赖 files.length，
     于是 transition-group 只在真正增删时才重渲染 —— 入场/位移动画照旧，
     而这份开销只在「真的有行进出、动画真的要播」的时候才付。 */
  const queueHeaderComponent = {
    name: "queue-header",
    props: {
      files: { type: Array, required: true },
      /* 会改状态的操作：暂停全部 / 继续全部 / 续传失败 / 清空 */
      actions: { type: Object, required: true },
    },
    computed: {
      failedCount() { return this.files.filter((f) => f.status === "error").length; },
      retryableCount() { return this.files.filter((f) => f.status === "error" && f.want !== "stop" && !f.outcomeUnknown).length; },
      /* 队列里还有「想跑但没跑完」的任务（含等待中）→ 可以整体暂停 */
      activeCount() { return this.files.filter((f) => ["uploading", "processing", "waiting"].includes(f.status) || (f.status === "error" && !f.outcomeUnknown)).length; },
      pausedCount() { return this.files.filter((f) => f.status === "paused").length; },
    },
    template: `
  <div class="panel__head">
    <span class="panel__title">
      <i class="fas fa-bars-progress"></i>
      <span>上传队列 ({{ files.length }})</span>
      <span v-if="failedCount > 0" style="color: var(--c-danger); font-size: var(--fs-sm);">({{ failedCount }} 失败)</span>
    </span>
    <div style="display: flex; gap: 6px; flex-wrap: wrap;">
      <button v-if="activeCount > 0" class="btn btn--sm" @click="actions.pauseAll()"><i class="fas fa-pause"></i> 暂停</button>
      <button v-if="pausedCount > 0" class="btn btn--sm btn--primary" @click="actions.resumeAll()"><i class="fas fa-play"></i> 继续</button>
      <button v-if="retryableCount > 0" class="btn btn--sm" @click="actions.retryAllFailed()"><i class="fas fa-rotate-right"></i> 续传失败</button>
      <button class="btn btn--sm" @click="actions.clear()"><i class="fas fa-broom"></i> 清空</button>
    </div>
  </div>
    `,
  };

  const uploadQueueComponent = {
    name: "upload-queue",
    components: { "upload-task": uploadTaskComponent, "queue-header": queueHeaderComponent },
    props: {
      files: { type: Array, required: true },
      /* 展示型工具（无副作用）：图标、大小、状态文案、储存位置标签 */
      ui: { type: Object, required: true },
      /* 会改状态的操作：暂停 / 继续 / 重传 / 取消 / 清空 / 去登录 */
      actions: { type: Object, required: true },
      /* 长文件名的展开态：存在父组件，避免把纯 UI 状态混进任务对象 */
      expandedNames: { type: Object, default: () => ({}) },
    },
    /* ⚠️ 这里的 computed 只能依赖 files.length，绝不能读任何任务的 status：
       一旦读了，任何任务的状态变化都会让本组件重渲染，连带把下面的
       <transition-group> 重渲染一次并触发整轮 FLIP 位置记录。
       依赖 status 的计数已经全部移到 <queue-header> 子组件里。 */
    computed: {
      lean() { return this.files.length > QUEUE_LEAN_LIMIT; },
    },
    methods: {
      /* 长文件名是否展开。判定放在这里而不是行内：展开态是父组件持有的纯 UI 状态，
         行组件只收一个布尔 prop —— 这样展开/收起不会让整行的数据依赖变重。 */
      isNameExpanded(file) { return !!this.expandedNames[file.uid]; },
    },
    template: `
<transition name="collapse">
<div class="collapse" v-if="files.length > 0">
<div class="collapse__inner">
<section class="card panel">
  <queue-header :files="files" :actions="actions" />

  <!-- 两套列表容器，二选一：
       短队列（≤ QUEUE_LEAN_LIMIT）走 transition-group，进/出/位移都有动画；
       长队列换普通 div —— 原因见 uploadTaskComponent 上方的注释：transition 会让
       Vue 对所有行无条件重渲染，100 行时那点进场动画根本看不见，不值这个代价。 -->
  <!-- appear：队列被外层 <transition name="collapse" v-if="files.length>0"> 包裹，
       首个文件到达时整块首次挂载，transition-group 默认不给首挂子节点播 enter。
       加 appear 后，空队列→第 1 个文件也能正常播放 taskIn 入场动画。 -->
  <transition-group v-if="!lean" name="list" tag="div" class="list" appear>
    <upload-task v-for="file in files" :key="file.uid || file.id"
      :file="file" :ui="ui" :actions="actions" :lean="lean"
      :expanded="isNameExpanded(file)" @toggle-name="$emit('toggle-name', $event)" />
  </transition-group>
  <div v-else class="list list--lean">
    <upload-task v-for="file in files" :key="file.uid || file.id"
      :file="file" :ui="ui" :actions="actions" :lean="lean"
      :expanded="isNameExpanded(file)" @toggle-name="$emit('toggle-name', $event)" />
  </div>
</section>
</div>
</div>
</transition>
    `,
  };

  // Observe only the display fields of each admitted task, not the whole queue.
  // The workbench still owns requests and user actions; never persist Files,
  // private source/return URLs, destinations, raw errors or resume credentials here.
  const workbenchRows = new WeakMap();
  const settledUpload = new Set(["done", "failed", "cancelled", "unknown"]);
  function workbenchSnapshot(task, url) {
    const phase = url ? task.phase : task.status;
    let status = "running", detail = url ? "URL 转存中" : "上传中";
    if (task.cancelPending) detail = "正在确认取消结果";
    else if (task.outcomeUnknown) { status = "unknown"; detail = "请先核对目标目录，避免重复上传。"; }
    else if (phase === "success" || phase === "done") { status = "done"; detail = "文件已保存"; }
    else if (phase === "canceled") { status = "cancelled"; detail = "已取消转存"; }
    else if (phase === "failed" || phase === "blocked" || (phase === "error" && task.autoRetryExhausted)) {
      status = "failed"; detail = phase === "blocked" ? "上传受限，请在上传台查看" : "请在上传台查看失败原因";
    } else if (phase === "paused") { status = "paused"; detail = "已暂停，可在原上传台继续"; }
    else if (phase === "waiting" || phase === "queued" || phase === "error") {
      status = "queued"; detail = phase === "error" ? "等待自动重试" : "等待上传";
    } else if (phase === "processing" || phase === "finalizing") detail = "正在确认保存结果";
    else if (phase === "saving") detail = "正在写入存储";
    else if (phase === "connecting") detail = "正在连接源站";
    const total = (url ? task.totalBytes : task.size) || null;
    const bytes = status === "done" && total ? total : (url ? task.receivedBytes : task.uploadedBytes) || 0;
    const progress = status === "done" ? 100 : total ? Math.min(99.9, 100 * bytes / total) : null;
    return { status, detail, total, bytes, progress };
  }
  function trackWorkbenchUpload(app, task, url = false) {
    const center = window.KVaultTransferCenter;
    if (!app.transferRecordsAllowed || !center) return;
    const row = Vue.reactive(task);
    if (workbenchRows.has(row)) return;
    const initial = workbenchSnapshot(row, url);
    // Server/probe "fileName" can be the private URL itself or an opaque object key.
    // Only an explicit, simple user-entered URL filename may cross to the admin tab.
    const candidate = url ? row.customFileName : row.name;
    const name = typeof candidate === "string" && !/[\\/:?#&=]/.test(candidate) ? candidate : "";
    const handle = center.begin({ id: row.transferId || undefined, kind: "upload",
      name: name || (url ? "URL 转存" : "上传文件"), ...initial });
    if (url) row.transferId = handle.id;
    const entry = { handle, stop: null };
    workbenchRows.set(row, entry);
    entry.stop = Vue.watch(() => workbenchSnapshot(row, url), patch => {
      if (!app.transferRecordsAllowed) { entry.stop(); workbenchRows.delete(row); return; }
      if (settledUpload.has(patch.status)) finishWorkbenchUpload(row, patch);
      else handle.update(patch);
    });
  }
  function finishWorkbenchUpload(task, patch) {
    const row = Vue.reactive(task), entry = workbenchRows.get(row);
    if (!entry) return;
    entry.stop?.();
    workbenchRows.delete(row);
    entry.handle.finish(patch);
  }
  function removedWorkbenchFile(task) {
    const snapshot = workbenchSnapshot(task, false);
    if (!settledUpload.has(snapshot.status)) {
      // Stopping an in-flight direct write does not prove the provider rolled it back.
      const unknown = !task.uploadId && (["uploading", "processing"].includes(task.status) ||
        (task.status === "paused" && task.uploadedBytes > 0));
      Object.assign(snapshot, unknown ? { status: "unknown", detail: "已停止等待，请核对目标目录。" }
        : { status: "cancelled", detail: "已取消上传" });
    }
    finishWorkbenchUpload(task, snapshot);
  }

  const transfers = window.KVaultTransferRecords;
  const UploadEngine = window.KVaultUploadEngine;
  const r2UploadWindow = UploadEngine.createR2UploadWindow?.();
  const withR2RequestSlot = r2UploadWindow?.withSlot || UploadEngine.createRequestSemaphore(2);
  const withTelegramSlot = UploadEngine.createRequestSemaphore(1);
  const fileUploader = UploadEngine.createFileUploader?.({
    r2UploadWindow,
    withR2RequestSlot,
    withTelegramSlot,
    perfNow: () => performance.now(),
    dateNow: () => Date.now(),
    getMetrics: () => window.KVaultUploadMetrics,
    fetch: (...args) => fetch(...args),
    document: typeof document !== "undefined" ? document : undefined,
    crypto: typeof crypto !== "undefined" ? crypto : undefined,
    FormData: typeof FormData !== "undefined" ? FormData : undefined,
    Blob: typeof Blob !== "undefined" ? Blob : undefined,
    DOMException: typeof DOMException !== "undefined" ? DOMException : undefined,
    kvault: typeof KVault !== "undefined" ? KVault : undefined,
  });
  const uploadParams = new URLSearchParams(window.location.search);
  const retryParam = uploadParams.get("retry");
  const transferRetryId = transfers?.idPattern.test(retryParam || "") ? retryParam : "";

  /* 后台文件工具栏传入目录：空字符串明确代表根目录；null 代表没有可用提示。
     只接受与后台一致的规范目录，避免上传时重写点号、斜杠或空白段。 */
  const folderParams = uploadParams.getAll("folder");
  const requestedFolder = folderParams[0];
  const uploadFolderHint = !transferRetryId && folderParams.length === 1 &&
    requestedFolder.length <= 2048 && !/[\x00-\x1f\x7f\\]/.test(requestedFolder) &&
    (requestedFolder === "" || requestedFolder.split("/").every(part =>
      part && part === part.trim() && part !== "." && part !== ".."))
    ? requestedFolder : null;
  const shareDomain = window.KVaultUploadShare;
  const { formatShareDuration, ...shareMethods } = shareDomain.methods;
  const historyDomain = window.KVaultUploadHistory({ transfers, STORAGE_META });
  const { loginUrl, ...historyComputed } = historyDomain.computed;
  const { formatHistoryTime, checkAuth, checkStorageTarget, setGuestUploadAccess, handleLogout, ...historyMethods } = historyDomain.methods;
  const uploadConsoleOptions = {
    components: {
      "folder-node": folderNodeComponent,
      "upload-queue": uploadQueueComponent,
      /* 隔空投送：实现在 assets/js/airdrop.js，index.html 保证它先于本文件加载。
         万一脚本没加载成功，退化成一个空组件 —— 宁可这个功能不出现，
         也不要因为注册失败让整个首页白屏。 */
      "airdrop-panel": window.AirdropPanel || { template: "<div hidden></div>" },
    },
    data() {
      return {
        currentTheme: "light",
        /* 顶栏品牌区版本标签：默认只显示版本号（拿不到提交号时的一致回退值），
           mounted 后由 /api/version 补全为「版本号 · 提交号」。
           发版时同步更新 functions/api/version.js 的 DEFAULT_VERSION。 */
        versionLabel: "v0.1.0",
        /* 隔空投送：面板显隐 + 后端下发的能力（是否开启 / 访客是否可发送 /
           访客是否可接收 / 可用中转节点列表）。能力由 /api/auth/check 下发，
           见 checkAuth。默认全关：在拿到后端答复之前，入口不应该是"看起来能用"的。
           注意 guestReceiveAllowed 与 guestAllowed 方向相反（收端缺省放行），
           初始化时给 true 而不是 false —— 拿不到答复时宁可让访客能收。
           具体的中转节点由发端在面板里选，默认值沿用本页 storageMode。 */
        airdropVisible: false,
        /* 用户在后端能力下发完成前就点了隔空投送：记下来，
           checkAuth 拿到真实能力后自动补开，避免"点了没反应/误报未开启" */
        pendingAirdropOpen: false,
        /* 能力是否**真的**收到了后端答复。用来区分两种 enabled:false：
             · 还没答复（或答复里没有 airdrop 字段）——「未知」，不该下结论；
             · 答复明确 enabled:false    ——「确实不可用」，才去分辨是功能关了
               还是没配中转节点。
           少了这一位，就只能拿 nodes 是否为空反推，而「没下发」与「没配置」
           在数据上长得一模一样 —— 未登录扫码误报「没有可用储存节点」就是
           这么来的（空气泡）。 */
        airdropCapabilityLoaded: false,
        airdropCapability: {
          enabled: false,
          guestAllowed: false,
          guestReceiveAllowed: true,
          nodes: [],
          ttlMinutes: 5,
        },
        showDrawer: false,
        activeDrawerTab: "storage",
        drawerNavDir: "forward",
        /* 抽屉横向滑动切页的手势状态 */
        drawerSwipe: { active: false, lock: "", x0: 0, y0: 0, dx: 0, t0: 0 },
        /* Dock 滑动指示器 + 跟手拖拽状态。
           pos 是「格」为单位的浮点位置 —— 全流程唯一位移真源。 */
        dockDrag: { active: false, lock: "", x0: 0, y0: 0, pos0: 0, pos: 0, from: -1, to: -1, moved: false, pointerId: -1, el: null },
        baseURL: document.location.origin,
        isDragging: false,
        dragDepth: 0,
        showUrlInput: false,
        urlToUpload: "",
        urlBatchMode: false,
        urlBatchText: "",
        urlShowAdvanced: false,
        urlCustomFileName: "",
        urlReferer: "",
        urlProbing: false,
        urlProbeResult: null,
        urlProbeError: "",
        urlTasks: [],
        urlMaxConcurrency: 2,
        urlNowTick: 0,
        urlTransfer: null,
        uploadingFiles: [],
        /* 长文件名展开态：单独存，不混入上传任务对象，避免每展开一次
           就触发整条列表的依赖重收集与重渲染。 */
        expandedTaskNames: {},
        uploadedFiles: [],
        ...historyDomain.records(transferRetryId),
        linkFormat: "url",
        ...shareDomain.data(),
        ...dialog.data(),

        /* 同步状态点（黄=同步中 / 绿=已同步 / 红=失败）
           状态机与重试逻辑在共享层 KVault.createSyncTracker()，本页只做绑定。
           追踪范围：上传目录的新建/重命名/删除（写操作）。读操作不驱动状态点；
           写请求成功后黄点保持，绿点由 syncVerifier 拿到确切 KV 证据后点亮。 */
        syncState: "idle",
        syncDetail: { attempts: 0, lastError: null },
        syncTracker: null,

        PARALLEL_MAX_LIGHT,
        PARALLEL_MAX_HEAVY,
        /* 模板里要用到的队列节流阀值（详见「队列合帧渲染」注释块） */
        QUEUE_LEAN_LIMIT,
        ...historyDomain.authDefaults,
        rejectedUploads: [],
        folderPath: "",
        useUploadFolderHint: uploadFolderHint !== null,
        uploadFolders: [],
        uploadFoldersLoading: false, uploadFoldersError: "", uploadFolderReadSeq: 0,
        uploadFoldersFetched: false,
        showUploadFolderCreator: false,
        newUploadFolderPath: "",
        uploadFolderCreating: false,
        expandedFolders: {},
        storageMode: "telegram",
        storageTarget: STORAGE_META.telegram.label,
        telegramAvailable: null, r2Available: false, s3Available: false, discordAvailable: false,
        huggingfaceAvailable: false, githubAvailable: false, uploadNodeMessage: "",
        ...historyDomain.accessDefaults,
        uploadConfig: { maxSize: 10 * 1024 * 1024 * 1024, chunkSize: 50 * 1024 * 1024, smallFileThreshold: 20 * 1024 * 1024 },
        uploadLimits: {},
        /* 「虚拟分片正式上线」公告：仅首次进入上传台展示一次（见 maybeShowChunkLaunch） */
        chunkLaunchModalVisible: false,

        parallelUpload: false,
        /* 并发数由并行开关派生：关 = 1，开 = 大文件 2 */
        parallelHeavy: PARALLEL_OFF_CONCURRENCY,
        parallelLight: PARALLEL_DEFAULT_LIGHT,

        /* ===== 上传调度器状态（详见 uploadScheduler 区块注释） ===== */
        uploadDrainTimer: null,
        schedulerDisposed: false,
        uploadTaskSeq: 0,
        queueCleanupTimer: null,

        /* 超限自动回落：超出当前节点单文件上限时自动切换至已配置的更大容量节点 */
        overflowFallback: true,
        /* 灵动引擎：默认开启；关闭即进入低性能模式（去模糊 + 停动画） */
        liveEngine: true,
        devOptionsExpanded: false,
        /* 节点识别收敛态：为 true 时模板给容器挂极轻的呼吸动画 */
        nodeResolving: false,
        nodeResolveTimer: null,

        downloadProgress: { active: false, url: '', fileName: '', loaded: 0, total: 0, speed: '', cancel: null },
        ...historyDomain.filters(),
        /* 抽屉导航项（数据驱动，替代硬编码按钮） */
        drawerTabs: [
          { key: 'storage', icon: 'fas fa-database', label: '存储节点' },
          { key: 'folder', icon: 'fas fa-folder', label: '上传目录' },
          { key: 'history', icon: 'fas fa-clock-rotate-left', label: '本地历史' },
          { key: 'menu', icon: 'fas fa-sliders', label: '系统导航' },
        ],
      };
    },
    computed: {
      /* 同步状态点（绑到 .sync-dot 的 class / title） */
      syncDotClass() {
        const map = { syncing: "is-syncing", synced: "is-synced", failed: "is-failed" };
        return map[this.syncState] || "";
      },
      syncDotTitle() {
        const d = this.syncDetail || {};
        if (this.syncState === "syncing") {
          if (d.timedOut) return "云端确认超时，仍在低频重试验证…（点击查看说明）";
          if (d.verifying) {
            const n = d.attempts || 0;
            return `已提交云端，正在确认 KV 同步…${n > 0 ? `（第 ${n} 次验证）` : ""}（点击查看说明）`;
          }
          return "同步中…（点击查看说明）";
        }
        if (this.syncState === "synced") return "已在云端确认同步（点击查看说明）";
        if (this.syncState === "failed") {
          const err = this.syncDetail && this.syncDetail.lastError;
          return `同步失败：${(err && err.message) || "网络异常"}（点击查看详情）`;
        }
        return "同步状态（点击查看说明）";
      },

      /* 交付结果列表的精简模式。
         行数超过阈值时整块换成普通 <div>，彻底不用 <transition-group>。

         ⚠️ 这里修正一处历史认知（原注释认为「落点是 CSS 关掉 .list-move」）：
         关掉 .list-move 只挡住了**一半**。Vue TransitionGroup 的开销有两处，
         只有第一处受 hasCSSTransform() 保护：
           1) render 期：对每个既有子节点无条件 setTransitionHooks + getBoundingClientRect()
              记录 FLIP 位置 —— 与 :css、与 .list-move 有没有过渡都无关，必然发生。
           2) onUpdated：第二遍 rect + forceReflow + 播 list-move —— 这段才会因为
              hasCSSTransform() 探测不到而整段跳过。
         而更贵的是第 1 处带来的副作用：setTransitionHooks 给每个子 vnode 挂上
         .transition，Vue 的 shouldUpdateComponent 开头就是
            if (nextVNode.dirs || nextVNode.transition) return true
         于是「props 引用相等就整行跳过」的机制彻底失效 —— 长列表每一次渲染都是
         全量重渲染。实测（上传队列侧）：100 个文件逐个完成时 row@style 7080 +
         row@class 3715，占整页剩余 DOM 变更的 86%。
         所以唯一干净的解法是「行数多时不用这个组件」，项目里已有同样的先例
         （下方 upload-queue 的 lean 双分支、task-actions 的 actionWrap），这里沿用。 */
      resultLean() { return this.uploadedFiles.length > QUEUE_LEAN_LIMIT; },
      /* <component :is> 双路：精简态用普通 div（无 FLIP、无全量重渲染）。
         Vue.TransitionGroup 是全局构建导出的组件对象，不能写 '<transition-group>'
         字符串 —— 内置组件不在字符串组件注册表里，那样只会渲染出一个自定义元素。 */
      resultListWrap() { return this.resultLean ? "div" : Vue.TransitionGroup; },
      ...shareDomain.selection,
      ...dialog.computed,
      ...shareDomain.identity,
      /* 队列的三个计数（失败 / 进行中 / 已暂停）已下放到 upload-queue 组件内部。
         放在这里会出问题：computed 一旦被父模板读取，父组件的 render 就变成了
         「队列内容」的依赖方 —— 于是每次进度推进都要把整页重算一遍，
         这次组件化就白做了。 */
      /* ===== 传给 upload-queue 的两个句柄 =====
         都必须 markRaw：
           1) 引用稳定 —— 否则父组件每渲染一次就产出新对象，子组件的 props 一直
              "变化"，父一渲染就把子也拖着一起渲染；
           2) 免代理 —— 这些是函数集合，没有做响应式追踪的必要。
         computed 里没有任何响应式依赖，所以只会求值一次，引用天然稳定。 */
      queueUi() {
        return Vue.markRaw({
          getFileIcon: (name) => this.getFileIcon(name),
          getStatusText: (status) => this.getStatusText(status),
          formatSize: (bytes) => this.formatSize(bytes),
          isLongFileName: (name) => this.isLongFileName(name),
          taskNodeMode: (file) => this.taskNodeMode(file),
          storageLabel: (mode) => this.storageLabel(mode),
          storageShortLabel: (mode) => this.storageShortLabel(mode),
          getStorageIcon: (mode) => this.getStorageIcon(mode),
        });
      },
      queueActions() {
        return Vue.markRaw({
          pause: (file) => this.pauseUpload(file),
          resume: (file) => this.resumeUpload(file),
          retry: (file) => this.retryUpload(file),
          retryFromStart: (file) => this.retryUpload(file, true),
          cancel: (file) => this.cancelUpload(file),
          pauseAll: () => this.pauseAllUploads(),
          resumeAll: () => this.resumeAllUploads(),
          retryAllFailed: () => this.retryAllFailed(),
          clear: () => this.clearUploadQueue(),
          loginUrl: this.loginUrl,
        });
      },

      /* ===== Dock 指示器落点（0-3） =====
         主控台 = !showDrawer → 0；其余查槽位映射。 */
      dockIndicatorIndex() {
        if (!this.showDrawer) return 0;
        const slot = DOCK_SLOT_BY_TAB[this.activeDrawerTab];
        return typeof slot === "number" ? slot : 0;
      },
      /* 拖拽中（仅横向锁定）：指示器改由浮点 pos 驱动 */
      dockDragActive() { return this.dockDrag.active && this.dockDrag.lock === "x"; },

      /* 手势拖拽中：跟手位移，首尾页做阻尼 */
      drawerPaneDragging() {
        const s = this.drawerSwipe;
        return s.active && s.lock === "x" && !!s.dx;
      },
      drawerPaneStyle() {
        const s = this.drawerSwipe;
        if (!s.active || s.lock !== "x" || !s.dx) return {};
        const order = DRAWER_TAB_ORDER;
        const i = order.indexOf(this.activeDrawerTab);
        const atEdge = (s.dx > 0 && i <= 0) || (s.dx < 0 && i >= order.length - 1);
        return { transform: "translate3d(" + (s.dx * (atEdge ? 0.12 : 0.34)).toFixed(2) + "px, 0, 0)" };
      },

      uploadFolderOptions() {
        const seen = new Set();
        const out = [];
        (this.uploadFolders || []).forEach((folder) => {
          const path = this.normalizeFolderPath(folder.path || folder.folderPath || "");
          if (!path || seen.has(path)) return;
          seen.add(path);
          out.push({ ...folder, path });
        });
        return out;
      },
      uploadFolderTree() {
        const root = { name: "", path: "", children: [] };
        const map = { "": root };
        this.uploadFolderOptions.forEach((folder) => {
          const parts = folder.path.split("/").filter(Boolean);
          let cur = "";
          let parent = root;
          parts.forEach((part) => {
            cur = cur ? `${cur}/${part}` : part;
            if (!map[cur]) { map[cur] = { name: part, path: cur, children: [], fileCount: 0 }; parent.children.push(map[cur]); }
            parent = map[cur];
          });
          if (map[cur]) map[cur].fileCount = folder.fileCount || 0;
        });
        const sortRec = (node) => { node.children.sort((a, b) => a.name.localeCompare(b.name, "zh-CN")); node.children.forEach(sortRec); };
        sortRec(root);
        return root;
      },
      folderPathSegments() { return this.folderPath.split("/").filter(Boolean); },

      largeStorageOptions() {
        return [
          { value: "r2", label: "Cloudflare R2", desc: "最高 10GB 零流费 CDN 存储", icon: "fas fa-cloud", color: "#f6821f" },
          { value: "s3", label: "Amazon S3", desc: "S3 兼容对象存储", icon: "fas fa-database", color: "#10b981" },
          { value: "discord", label: "Discord 频道", desc: "25MB 媒体托管节点", icon: "fab fa-discord", color: "#6366f1" },
          { value: "huggingface", label: "HuggingFace", desc: "35MB 开放模型与数据集", icon: "fas fa-robot", color: "#ec4899" },
          { value: "github", label: "GitHub Releases", desc: "40MB 仓库文件资产", icon: "fab fa-github", color: "#334155" },
        ];
      },
      storageNodeOptions() { return this.largeStorageOptions; },
      selectableStorageNodeOptions() {
        if (!this.isGuest) return this.storageNodeOptions;
        // Private guest responses deliberately hide owner nodes. An open
        // instance may still explicitly choose its publicly listed R2.
        return this.authRequired ? [] : this.storageNodeOptions.filter(node => node.value === "r2");
      },
      loginUrl,
      currentUploadLimitLabel() {
        return this.formatSize(this.effectiveUploadLimit(this.storageMode));
      },

      uploadLimitKey() { return `${this.storageMode}|${this.currentUploadLimitLabel}`; },
      hasAnyOtherStorage() {
        return this.storageNodeOptions.some((o) => this.isStorageAvailable(o.value));
      },
      overflowFallbackMode() {
        if (this.isGuest) return "";
        const primary = this.storageMode || "telegram";
        const primaryCap = this.effectiveUploadLimit(primary);
        let best = "";
        let bestCap = primaryCap;
        for (const m of OVERFLOW_FALLBACK_CANDIDATES) {
          if (m === primary || !this.isStorageAvailable(m)) continue;
          const cap = this.effectiveUploadLimit(m);
          if (cap > bestCap) {
            best = m;
            bestCap = cap;
          }
        }
        return best;
      },
      overflowFallbackActive() {
        return !this.isGuest && Boolean(this.overflowFallback) && Boolean(this.overflowFallbackMode);
      },

      urlActiveCount() {
        const active = new Set(["queued", "connecting", "transferring", "resuming", "saving", "finalizing"]);
        return this.urlTasks.filter((t) => active.has(t.phase)).length;
      },
      urlUploading() {
        return this.urlActiveCount > 0;
      },
      urlDoneCount() {
        return this.urlTasks.filter((t) => t.phase === "done").length;
      },
      urlFailedCount() {
        return this.urlTasks.filter((t) => t.phase === "failed" || t.phase === "canceled").length;
      },
      urlRetryableFailedCount() {
        return this.urlTasks.filter((t) => !t.cancelPending && !t.outcomeUnknown && (t.phase === "canceled" || t.phase === "failed")).length;
      },
      urlBatchParsed() {
        return this.extractValidUrls(this.urlBatchText);
      },
      urlTransferLimitHint() {
        const mode = this.storageMode;
        const label = this.storageLabel(mode);
        const guestCap = this.guestUploadConfig?.maxFileSize;
        const limit = this.uploadLimits?.[mode];
        const candidate = Number(limit?.urlMaxBytes);
        const hasLimit = Number.isFinite(candidate) && candidate > 0;
        if (!hasLimit && !guestCap) return `${label}（以源站预检为准）`;
        const effective = guestCap ? Math.min(hasLimit ? candidate : guestCap, guestCap) : candidate;
        const extra = !guestCap && limit?.supportsRangeUpload ? " · 较大文件需源站支持 Range" : "";
        return `${label}（${guestCap ? "访客限" : "最高"} ${this.formatSize(effective)}${extra}）`;
      },
      urlTransferLabel() {
        return this.urlTaskPhaseLabel(this.urlTransfer);
      },
      urlTransferPercent() {
        return this.urlTaskPercent(this.urlTransfer);
      },
      ...historyComputed,
      ...shareDomain.computed,
    },
    methods: {
      /* ===== 存储元信息 ===== */
      getStorageIcon(mode) { return (STORAGE_META[mode] || {}).icon || "fas fa-server"; },
      storageLabel(mode) { return (STORAGE_META[mode] || {}).label || mode || ""; },
      /* 窄屏标签用的短名；未登记 short 时退回完整名，不会显示空白。 */
      storageShortLabel(mode) {
        const meta = STORAGE_META[mode] || {};
        return meta.short || meta.label || mode || "";
      },
      /* 上传队列「储存位置」标签要显示的节点。
         优先用任务自己钉下的 targetMode —— 它是入队那一刻
         resolveStorageForFile(file.size) 算出来的真实落点，中途不会变，
         即使 storageMode 之后被用户切换（或任务被暂停重试）也仍是权威值。
         只有极少数历史任务没带上 targetMode（比如从旧版 localStorage 恢复的
         断点续传记录）才回落到当前 storageMode。
         返回值恒非空，模板里的 v-if 只用于防御 —— 见 .task__node 注释。 */
      taskNodeMode(file) {
        if (!file) return "";
        return file.targetMode || this.storageMode || "";
      },

      /* ===== 工具方法 ===== */
      formatSpeed(bps) {
        /* 位数固定（xx.x KB/s 起步，最宽 3 位数字 + 单位），
           速率独占一行且用等宽数字，每秒刷新时不会左右抖动 */
        if (!bps || bps <= 0) return "0 KB/s";
        if (bps >= 1024 * 1024) return (bps / (1024 * 1024)).toFixed(1) + " MB/s";
        return (bps / 1024).toFixed(0) + " KB/s";
      },
      formatEta(seconds) {
        const s = Math.ceil(Number(seconds) || 0);
        if (!Number.isFinite(s) || s <= 0 || s > 86400) return "";
        if (s < 60) return `剩余 ${s}s`;
        const mins = Math.floor(s / 60);
        const remS = s % 60;
        if (mins < 60) return remS > 0 ? `剩余 ${mins}分${remS}秒` : `剩余 ${mins}分`;
        const hours = Math.floor(mins / 60);
        const remM = mins % 60;
        return remM > 0 ? `剩余 ${hours}小时${remM}分` : `剩余 ${hours}小时`;
      },
      formatCountdownSec(seconds) {
        const s = Math.max(1, Math.ceil(Number(seconds) || 0));
        if (s < 60) return `${s}s`;
        const mins = Math.floor(s / 60);
        const remS = s % 60;
        return remS > 0 ? `${mins}分${remS}秒` : `${mins}分`;
      },
      formatSpeedWithEta(bps, remainingBytes) {
        const speedText = this.formatSpeed(bps);
        if (!bps || bps <= 1024 || !remainingBytes || remainingBytes <= 0) return speedText;
        const etaText = this.formatEta(remainingBytes / bps);
        return etaText ? `${speedText} · ${etaText}` : speedText;
      },
      formatSize(bytes) {
        return KVault.formatBytes(bytes);
      },
      formatHistoryTime,
      formatShareDuration,
      safeDecodeFileName(str) {
        if (!str) return "";
        try {
          let decoded = decodeURIComponent(str);
          if (decoded.includes("%")) { try { decoded = decodeURIComponent(decoded); } catch (_) {} }
          return decoded;
        } catch (_) { return str; }
      },
      parseUrlFileName(rawUrl) {
        try {
          const u = new URL(rawUrl, window.location.origin);
          const pathname = u.pathname;
          const rawName = pathname.substring(pathname.lastIndexOf("/") + 1);
          return this.safeDecodeFileName(rawName) || "remote_file";
        } catch (_) {
          const segment = (rawUrl || "").split("?")[0].split("#")[0].split("/").pop();
          return this.safeDecodeFileName(segment) || "remote_file";
        }
      },
      getDisplayName(item) {
        let name = item.fileName || item.name || "未命名文件";
        if (typeof name === "string" && name.includes("%")) { try { name = decodeURIComponent(name); } catch (_) {} }
        return name;
      },
      getCleanFileUrl(item) {
        const raw = item.url || item.path || "";
        if (raw.startsWith("http")) return raw;
        return `${this.baseURL}${raw}`;
      },
      /* 缩略图地址：在直链基础上换成 /thumb（走共享层，跨页唯一实现）。
         缩略图缺失或文件受保护时服务端会 302 回原图，故这里无需回退分支。 */
      getThumbUrl(item) {
        return KVault.thumbUrl(this.getCleanFileUrl(item));
      },
      isImageFile(filename) { return /\.(jpe?g|png|webp|gif|svg|bmp|avif|ico)$/i.test(filename || ""); },
      /* 图标 / 分类按扩展名查表。队列里每张卡片每渲染一次就要走一遍这几个
         includes —— 100 个任务 × 每帧一次的话是每秒上千次数组扫描，故按扩展名
         记忆化。只有短 key 才入缓存：无扩展名的文件名会整串变成 key，
         不设门槛会让这张表随文件名无限膨胀。 */
      getFileIcon(filename) {
        const ext = (filename || "").split(".").pop().toLowerCase();
        if (ext.length <= 8 && FILE_ICON_CACHE.has(ext)) return FILE_ICON_CACHE.get(ext);
        let cls = "fas fa-file";
        if (["mp4", "mkv", "avi", "mov", "webm"].includes(ext)) cls = "fas fa-video";
        else if (["mp3", "wav", "flac", "aac", "ogg", "m4a"].includes(ext)) cls = "fas fa-music";
        else if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) cls = "fas fa-file-zipper";
        else if (["pdf", "doc", "docx", "txt", "md"].includes(ext)) cls = "fas fa-file-lines";
        if (ext.length <= 8) FILE_ICON_CACHE.set(ext, cls);
        return cls;
      },
      getFileCategory(filename) {
        const ext = String(filename || "").split(".").pop().toLowerCase();
        if (ext.length <= 8 && FILE_CATEGORY_CACHE.has(ext)) return FILE_CATEGORY_CACHE.get(ext);
        let category = "other";
        if (["jpg", "jpeg", "png", "webp", "gif", "svg", "bmp", "avif", "ico", "tiff"].includes(ext)) category = "image";
        else if (["mp4", "webm", "mkv", "avi", "mov", "m4v", "flv", "wmv"].includes(ext)) category = "video";
        else if (["mp3", "wav", "flac", "aac", "ogg", "m4a", "opus"].includes(ext)) category = "audio";
        else if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "json", "xml", "html", "zip", "rar", "7z", "tar", "gz"].includes(ext)) category = "doc";
        if (ext.length <= 8) FILE_CATEGORY_CACHE.set(ext, category);
        return category;
      },
      getStatusText(status) {
        const texts = { waiting: "等待中", processing: "处理中", uploading: "上传中", success: "已完成", error: "失败", paused: "已暂停", blocked: "上传受限" };
        return texts[status] || status;
      },
      /* ===== 上传任务文件名展示 =====
         文件名默认最多 2 行（见 .task__name），保证卡片高度恒定、不因名字长短抖动。
         超过长度只在「点击」时才展开到 4 行；展开态单独存在 expandedTaskNames 里，
         不混入上传任务对象 —— 任务对象每多一个响应式字段，整条列表都要重新
         收集依赖，把纯 UI 的展开态塞进去会白白触发一次全量渲染。
         注：expandedTaskNames 已在 data 中，Vue 3 的 Proxy 响应式对「新增 key」
         同样能追踪，直接赋值即可，不需要 $set（Vue 3 已移除该 API）。 */
      isLongFileName(name) {
        const s = String(name || "");
        /* 单行大约能放 34 个 ASCII 字符 / 17 个全角字符；取一个保守阈值 */
        let width = 0;
        for (const ch of s) width += ch.charCodeAt(0) > 0xff ? 2 : 1;
        return width > 34;
      },
      isNameExpanded(file) { return !!(this.expandedTaskNames && this.expandedTaskNames[file.uid]); },
      toggleNameExpanded(file) {
        if (!file || !this.isLongFileName(file.name)) return;
        const key = file.uid;
        if (!key) return;
        this.expandedTaskNames[key] = !this.expandedTaskNames[key];
      },
      ...dialog.clipboard,
      showToast(message, type = "info", options) {
        KVault.showToast(message, type, options);
      },

      /* ===== 同步状态点 ===== */
      /* 把一次网络动作交给共享状态机：自动「同步中→已同步/失败+重试2次」。
         失败时给错误打上 _syncedShown，调用方的 catch 据此避免重复弹 toast。
         只有【写操作】走这里 —— 读操作（目录列表刷新）不驱动状态点，
         否则后台刷新会给过期数据"背书"（误以为同步成功）。 */
      _syncTrack(fn, label, opts = {}) {
        if (!this.syncTracker) return Promise.resolve().then(fn);
        return this.syncTracker.track(fn, Object.assign({ label }, opts)).catch((err) => {
          if (err && typeof err === "object") {
            try { err._syncedShown = true; } catch (e) { /* 边角情况 */ }
          }
          throw err;
        });
      },
      /* ===== 写后校正的防回退登记（与 admin.html 同一套约定） ===== */
      /* 默认窗口与验证期对齐（90s 验证 + 余量）：KV 最终一致窗口内，
         普通刷新拿到的旧数据同样会被丢弃，防止界面闪回旧状态 */
      rememberFolderOp(op, ms = 95000) {
        if (!this._recentFolderOps) this._recentFolderOps = [];
        this._recentFolderOps.push(Object.assign({ until: Date.now() + ms }, op));
      },
      folderDataIsStale(incoming) {
        const ops = this._recentFolderOps || [];
        if (!ops.length) return false;
        const now = Date.now();
        const has = (p) => (incoming || []).some((f) => this.normalizeFolderPath(f.path) === p);
        for (const op of ops) {
          if (op.until < now) continue;
          if (op.type === "delete" && has(op.path)) return true;    /* 刚删的又回来 */
          if (op.type === "create" && !has(op.path)) return true;   /* 刚建的不在   */
          if (op.type === "rename" && !has(op.to)) return true;     /* 刚改名的没变 */
        }
        this._recentFolderOps = ops.filter((o) => o.until >= now);
        return false;
      },
      /* 点击圆点：解释「为什么会有延迟、为什么无法避免」 */
      async showSyncExplain() {
        /* 文案在共享层，保证 admin / index 两页口径完全一致 */
        const base = this.syncTracker ? this.syncTracker.explain() : "";
        let head = "";
        if (this.syncState === "failed") {
          const err = this.syncDetail && this.syncDetail.lastError;
          const tries = (this.syncDetail && this.syncDetail.attempts) || 0;
          head = `上次同步失败，已自动重试 ${Math.max(tries - 1, 0)} 次仍失败：`
            + `${(err && err.message) || "网络异常"}\n\n`;
        } else if (this.syncState === "synced") {
          head = "已在云端 KV 确认到你的变更，当前内容与云端一致。\n\n";
        } else if (this.syncState === "syncing") {
          const d = this.syncDetail || {};
          if (d.timedOut) {
            head = "改动已提交云端，但 KV 确认超时（通常 ≤60 秒），仍在低频重试验证，界面保持乐观状态。\n\n";
          } else if (d.verifying) {
            head = `改动已提交云端，正在回到 KV 读取确认（已验证 ${d.attempts || 0} 次）。确认到证据前黄点不会变绿。\n\n`;
          } else {
            head = "正在同步中，界面已先行更新，写入在后台进行。\n\n";
          }
        }
        await this.alertDialog(head + base, { title: "关于同步与延迟" });
      },
      ...dialog.dialogs,

      fileUploadEndpoint(action) {
        return this.baseURL + (action === "direct" ? "/upload" : "/api/chunked-upload/" + action);
      },

      /* Application adapter: keep active XHRs out of Vue's proxy and keep
         transport-byte metrics separate from server-confirmed file bytes. */
      xhrUpload(url, body, onProgress, timeoutMs, task, contentType, sha256, ticket, headers) {
        const uploadMetrics = window.KVaultUploadMetrics?.request(task, url, body?.size ?? task?.size);
        let bodySent = false;
        const request = UploadEngine.xhrJson(url, {
          body, timeoutMs, withCredentials: true,
          headers: { ...headers, "Content-Type": contentType, "X-Upload-Permit": ticket, "X-Chunk-SHA256": sha256 },
          onProgress: (loaded, total) => {
            if (total > 0 && loaded >= total) bodySent = true;
            onProgress?.(loaded, total);
          },
          onBytes: bytes => uploadMetrics?.progress(bytes),
          onSent: () => {
            bodySent = true;
            uploadMetrics?.sent();
          },
          onOpen: xhr => {
            if (!task) return;
            const raw = Vue.markRaw(xhr);
            task.xhr = raw;
            if (!task.activeXhrs) task.activeXhrs = Vue.markRaw(new Set());
            task.activeXhrs.add(raw);
          },
          onSettled: xhr => {
            uploadMetrics?.finish();
            task?.activeXhrs?.delete(xhr);
            if (task && task.xhr === xhr) task.xhr = null;
          },
        });
        const result = request.then(({ ok, status, data, text, retryAfter }) => {
          if (ok) return data || {};
          if (status === 503 && !data?.code && !data?.error?.code) {
            const edgeCode = /\b(?:1102|1019)\b/.exec(text)?.[0];
            data = { ...data, code: edgeCode ? "EDGE_" + edgeCode : "HTTP_503_NO_CODE" };
          }
          throw this.uploadResponseError(status, data, "HTTP " + status, this.parseRetryAfterMs(retryAfter));
        }).catch(error => {
          if (bodySent) error.bodySent = true;
          throw error;
        });
        result._xhr = request._xhr;
        return result;
      },
      async withFileUploadSlot(mode, item, token, send, bytes = item.size, adaptiveR2 = false) {
        const slot = mode === "telegram" ? withTelegramSlot : mode === "r2" ? withR2RequestSlot : null;
        if (!slot) return send();
        const controller = Vue.markRaw(new AbortController());
        if (!item.abortControllers) item.abortControllers = Vue.markRaw(new Set());
        item.abortControllers.add(controller);
        try {
          return await slot(controller.signal, acknowledge => {
            this.assertTaskRunning(item, token);
            return send(controller.signal, acknowledge);
          }, bytes, adaptiveR2);
        } catch (error) {
          if (controller.signal.aborted) throw new Error("__ABORTED__");
          throw error;
        } finally {
          item.abortControllers.delete(controller);
        }
      },
      /* 可随任务暂停/取消即时中断的 fetch 封装（用于 init / complete 等控制面请求） */
      async fetchWithAbort(item, token, url, options = {}, timeoutMs) {
        const rawCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        const controller = rawCtrl && typeof Vue !== "undefined" && typeof Vue.markRaw === "function"
          ? Vue.markRaw(rawCtrl)
          : rawCtrl;
        if (item && controller) {
          if (!item.abortControllers) {
            const set = new Set();
            item.abortControllers = typeof Vue !== "undefined" && typeof Vue.markRaw === "function" ? Vue.markRaw(set) : set;
          }
          item.abortControllers.add(controller);
        }
        try {
          const fetchOpts = Object.assign({ credentials: "include" }, options);
          if (controller && !fetchOpts.signal) fetchOpts.signal = controller.signal;
          return await UploadEngine.fetchJson(url, { request: fetchOpts, fetcher: fetch, timeoutMs });
        } catch (err) {
          if (err && err.name === "AbortError") {
            if (!item || item.runToken !== token || item.want !== "run" || item.cancelRequested || this.schedulerDisposed) {
              throw new Error("__ABORTED__");
            }
            const tErr = new Error("网络请求超时");
            tErr.isTimeout = true;
            throw tErr;
          }
          if (err instanceof Error && !err.retryable) err.networkError = true;
          throw err;
        } finally {
          if (item && controller && item.abortControllers) {
            item.abortControllers.delete(controller);
          }
        }
      },
      estimateTimeout(bytes, observedBps, minTimeoutMs = 30000) {
        return UploadEngine.estimateTimeout(bytes, observedBps, minTimeoutMs);
      },
      hashFileBlob(blob) {
        return UploadEngine.hashFileBlob(blob, crypto);
      },
      computeFileId(file) {
        return UploadEngine.computeFileId(file, b => this.hashFileBlob(b), typeof Blob !== "undefined" ? Blob : undefined);
      },
      hashUploadPart(blob, item, token) {
        return fileUploader.hashPart(blob, () => this.assertTaskRunning(item, token), b => this.hashFileBlob(b));
      },
      resumeKey(fileId) { return (this.fileResumeNamespace || "chunkResume:") + fileId; },
      resumeStore() {
        return UploadEngine.createResumeStore(this.fileResumeNamespace || "chunkResume:", () => localStorage, () => Date.now());
      },
      readResumeState(fileId) { return this.resumeStore().read(fileId); },
      writeResumeState(fileId, state) { this.resumeStore().write(fileId, state); },
      clearResumeState(fileId) { this.resumeStore().clear(fileId); },

      /* ===== 超限自动回落 ===== */
      resolveStorageForFile(size) {
        const primary = this.storageMode || "telegram";
        const primaryCap = this.effectiveUploadLimit(primary);
        if (!size || size <= primaryCap) return primary;
        if (this.overflowFallbackActive) {
          const fallback = this.overflowFallbackMode;
          if (fallback && size <= this.effectiveUploadLimit(fallback)) {
            return fallback;
          }
        }
        return primary;
      },
      resolveChunkSizeForMode(mode, fileSize) {
        return fileUploader.resolveChunkSizeForMode(mode, fileSize);
      },

      /* ===== 并行上传 ===== */
      isParallelActive() { return Boolean(this.parallelUpload) && !this.isGuest; },
      isTelegramTask(item) { const mode = (item && item.targetMode) || this.storageMode; return mode === "telegram"; },
      concurrencyForPool(pool) {
        if (!this.isParallelActive()) return PARALLEL_OFF_CONCURRENCY;
        const fallback = pool === "light" ? PARALLEL_DEFAULT_LIGHT : PARALLEL_DEFAULT_HEAVY;
        const max = pool === "light" ? PARALLEL_MAX_LIGHT : PARALLEL_MAX_HEAVY;
        const raw = pool === "light" ? this.parallelLight : this.parallelHeavy;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1) return fallback;
        return Math.min(Math.floor(n), max);
      },
      /* 并行上传已收敛为一个开关：开 = 大文件 2 路并发，关 = 全部逐个上传。
         并发数不再单独可调，统一由开关派生，避免两个入口互相打架。 */
      setParallelUpload(on) {
        this.parallelUpload = Boolean(on);
        this.parallelHeavy = this.parallelUpload ? PARALLEL_MAX_HEAVY : PARALLEL_OFF_CONCURRENCY;
        this.parallelLight = PARALLEL_DEFAULT_LIGHT;
        try { localStorage.setItem("parallelUpload", this.parallelUpload ? "1" : "0"); } catch (e) {}
        this.showToast(this.parallelUpload
          ? `已开启并行上传（大文件 ×${this.concurrencyForPool("heavy")}）`
          : "已关闭并行上传，改为依次上传", "success");
        this.restartUploadNow();
      },
      restoreParallelSettings() {
        try { this.parallelUpload = localStorage.getItem("parallelUpload") === "1"; } catch (e) { this.parallelUpload = false; }
        if (this.isGuest) this.parallelUpload = false;
        /* 并发数由开关派生，不再读取历史遗留的 parallelHeavy / parallelLight */
        this.parallelHeavy = this.parallelUpload ? PARALLEL_MAX_HEAVY : PARALLEL_OFF_CONCURRENCY;
        this.parallelLight = PARALLEL_DEFAULT_LIGHT;
      },

      /* ===== 抽屉 / 弹窗 ===== */
      /* 统一入口：切换页签前先算出方向，供 pane-forward / pane-back 使用 */
      setDrawerTab(tab) {
        const from = DRAWER_TAB_ORDER.indexOf(this.activeDrawerTab);
        const to = DRAWER_TAB_ORDER.indexOf(tab);
        if (from > -1 && to > -1 && to !== from) this.drawerNavDir = to < from ? "back" : "forward";
        this.activeDrawerTab = tab;
      },
      openDrawer(tab) {
        if (!this.showDrawer) this._drawerTrigger = document.activeElement;
        this.switchDrawerTab(tab);
        this.showDrawer = true;
        this.focusDrawerSheet();
      },
      closeDrawer() {
        this.showDrawer = false;
        const trigger = this._drawerTrigger;
        this._drawerTrigger = null;
        if (trigger?.isConnected) this.$nextTick(() => trigger.focus({ preventScroll: true }));
      },
      switchDrawerTab(tab) {
        this.setDrawerTab(tab);
        if (tab === "folder" && !this.uploadFoldersFetched) this.fetchUploadFolders();
      },
      /* 让抽屉拿到焦点，方向键才能在桌面端翻页；tabindex=-1 不会唤起键盘 */
      focusDrawerSheet() {
        this.$nextTick(() => {
          const el = this.$refs.drawerSheet;
          if (!el || !el.focus) return;
          try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
        });
      },

      /* ===== Dock 滑动指示器：点击 / 跟手拖拽 =====
         用 Pointer Events 单通道覆盖 鼠标 + 触摸；setPointerCapture 让指针
         移出 dock 后仍能收到 move/up。touch-action:pan-y 把纵向留给页面滚动，
         只在横向占优时锁定手势。与 .modal--sheet 上的 drawerSwipe 不冲突
         （dock 在抽屉之外，DOM 不同子树）。

         位移模型（借鉴 AndroidLiquidGlass / DampedDragAnimation）：
           位置 = 单一浮点 pos（单位：格）× 步长
         pos 为整数 -> 落停某格；为小数 -> 停在两格之间。
         拖拽只改 pos，**不再叠加任何像素偏移** —— 双变量叠加是「瞬移」根因。 */
      dockSlotRect() {
        /* L7：拖拽进行中（_dockGeo 非空）直接复用 pointerdown 时缓存的几何，
           不再每帧 getBoundingClientRect + getComputedStyle —— 那是 dock 拖拽
           路径上唯一的强制布局点。缓存生命周期：pointerdown 建立，
           pointerup / pointercancel / window resize 时销毁。 */
        if (this._dockGeo) return this._dockGeo;
        const dock = this.$refs.dockEl;
        if (!dock) return null;
        const r = dock.getBoundingClientRect();
        const cs = getComputedStyle(dock);
        const pad = parseFloat(cs.paddingLeft) || 6;
        const gap = parseFloat(cs.columnGap || cs.gap) || 6;
        const inner = r.width - pad * 2;
        const slotW = (inner - gap * 3) / 4;
        return (this._dockGeo = { r, pad, gap, slotW, inner, step: slotW + gap });
      },
      /* 由 clientX 反推最近槽位（0-3），带边界夹取 */
      dockSlotFromX(clientX) {
        const g = this.dockSlotRect();
        if (!g || !g.slotW) return -1;
        const rel = clientX - g.r.left - g.pad;
        return Math.max(0, Math.min(3, Math.round(rel / g.step)));
      },
      /* 把连续格位置直接写到 DOM（不走响应式，避免每帧 setState 掉帧） */
      setDockPos(v) {
        const el = this.$refs.dockEl;
        if (el) el.style.setProperty("--dock-pos", String(v));
      },
      /* 移除内联值，回落到模板 :style 的整数落点，让 CSS 弹簧接手吸附 */
      clearDockPos() {
        const el = this.$refs.dockEl;
        if (el) el.style.removeProperty("--dock-pos");
      },
      onDockPointerDown(e) {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        const btn = e.target && e.target.closest ? e.target.closest("[data-dock-slot]") : null;
        const slot = btn ? Number(btn.dataset.dockSlot) : this.dockSlotFromX(e.clientX);
        const d = this.dockDrag;
        d.active = true; d.lock = "";
        d.x0 = e.clientX; d.y0 = e.clientY;
        /* 从「当前指示器所在格」起步，而不是手指下的格 —— 这样轻拖
           不会先把胶囊弹到手指格再跟手。 */
        d.pos0 = this.dockIndicatorIndex;
        d.pos = d.pos0;
        d.from = slot; d.to = slot; d.moved = false;
        d.pointerId = e.pointerId;
        d.el = e.currentTarget;
        /* L7：按下时就地建立几何缓存（见 dockSlotRect），拖拽全程复用 */
        this._dockGeo = this.dockSlotRect();
        /* 注意：此处**不** setPointerCapture —— 一旦捕获，后续 click 会被
           重定向到本容器，按钮的原生 click 就再也收不到（点击被吃掉）。
           只在真正锁定为横向拖拽后才捕获（见 onDockPointerMove）。 */
      },
      onDockPointerMove(e) {
        const d = this.dockDrag;
        if (!d.active) return;
        const dx = e.clientX - d.x0;
        const dy = e.clientY - d.y0;
        if (!d.lock) {
          /* 6px 死区；横向需明显占优才抢，否则让给页面纵向滚动 */
          if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
          d.lock = Math.abs(dx) >= Math.abs(dy) * 1.2 ? "x" : "y";
          if (d.lock === "y") { d.active = false; return; }
          /* 确认是横向拖拽了，此时才捕获指针：移出 dock 也能收到 move/up */
          if (d.el && d.el.setPointerCapture) {
            try { d.el.setPointerCapture(d.pointerId); } catch (err) { /* noop */ }
          }
          /* 锁定瞬间把锚点归零：死区内已移动的那几像素不计入，
             免得刚锁定就跳一下。 */
          d.x0 = e.clientX;
          d.y0 = e.clientY;
        }
        if (d.lock !== "x") return;
        const g = this.dockSlotRect();
        if (!g || !g.step) return;
        /* 唯一公式：格位置 = 起始格 + 像素位移 / 步长。
           不做任何 round —— 连续小数才能跟手且永不跳变。 */
        const raw = d.pos0 + (e.clientX - d.x0) / g.step;
        d.pos = Math.max(0, Math.min(3, raw));
        if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
        d.to = Math.max(0, Math.min(3, Math.round(d.pos)));
        this.setDockPos(d.pos);
      },
      onDockPointerUp() {
        const d = this.dockDrag;
        if (!d.active) return;
        const wasDrag = d.lock === "x" && d.moved;
        const target = d.to;
        d.active = false; d.lock = "";
        this._dockGeo = null;  /* L7：拖拽结束，几何缓存失效 */
        if (!wasDrag) { this.clearDockPos(); return; }  /* 没拖动 → 交给按钮自己的 click */
        /* 拖拽已生效：撤掉内联 --dock-pos 与 is-dragging，
           由模板整数落点 + CSS 弹簧平滑吸附回弹。 */
        this.clearDockPos();
        /* 抑制浏览器补发的合成 click，并执行落点槽位行为 */
        this._dockSuppressClick = true;
        setTimeout(() => { this._dockSuppressClick = false; }, 350);
        this.dockActivate(target);
      },
      onDockPointerCancel() {
        const d = this.dockDrag;
        d.active = false; d.lock = "";
        this._dockGeo = null;  /* L7：同 pointerup，缓存失效 */
        this.clearDockPos();
      },
      /* 统一入口：拖拽后的合成 click 直接吞掉 */
      onDockClick(slot, fn) {
        if (this._dockSuppressClick) return;
        if (typeof fn === "function") fn();
      },
      /* 执行某个 dock 槽位对应的行为 */
      dockActivate(slot) {
        if (slot === 0) this.showDrawer = false;
        else if (slot === 1) this.openDrawer("storage");
        else if (slot === 2) this.openDrawer("history");
        else if (slot === 3) this.openDrawer("menu");
      },

      /* ===== 抽屉横向滑动切页 =====
         全程不碰 preventDefault，纵向滚动完全交给浏览器原生处理；
         这里只认横向：先锁轴再累计位移，手一斜不会把竖直滚动抢走。 */
      isDrawerSwipeBlocked(target) {
        if (!target || typeof target.closest !== "function") return false;
        /* .drawer-tabs / .type-tabs / .breadcrumb 都是横向滚动条，
           手势从这里起手时一律让给它们自己滚动 */
        return !!target.closest('input, textarea, select, [contenteditable="true"], .drawer-tabs, .type-tabs, .breadcrumb, .switch, .no-swipe');
      },
      onDrawerTouchStart(e) {
        const s = this.drawerSwipe;
        if (e.touches.length !== 1 || this.isDrawerSwipeBlocked(e.target)) { s.active = false; return; }
        const t = e.touches[0];
        s.active = true; s.lock = ""; s.dx = 0;
        s.x0 = t.clientX; s.y0 = t.clientY; s.t0 = Date.now();
      },
      onDrawerTouchMove(e) {
        const s = this.drawerSwipe;
        if (!s.active || e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - s.x0;
        const dy = e.touches[0].clientY - s.y0;
        if (!s.lock) {
          const ax = Math.abs(dx), ay = Math.abs(dy);
          if (ax < 10 && ay < 10) return;         // 抖动阈值：位移太小先不判方向
          s.lock = ax > ay * 1.35 ? "x" : "y";    // 纵向优先，竖直滚动永不被抢
        }
        if (s.lock === "x") s.dx = dx;
      },
      onDrawerTouchEnd() {
        const s = this.drawerSwipe;
        if (!s.active) return;
        const dx = s.dx;
        const horizontal = s.lock === "x";
        const velocity = Math.abs(dx) / Math.max(1, Date.now() - s.t0);   // px/ms
        s.active = false; s.lock = ""; s.dx = 0;
        if (!horizontal) return;
        if (Math.abs(dx) < 24) return;                     // 纯抖动，不翻页
        if (Math.abs(dx) < 56 && velocity < 0.5) return;   // 拖得不够远、也没甩起来
        this.stepDrawerTab(dx < 0 ? 1 : -1);
      },
      onDrawerTouchCancel() {
        const s = this.drawerSwipe;
        s.active = false; s.lock = ""; s.dx = 0;
      },
      /* 手势与方向键共用的翻页入口 */
      stepDrawerTab(step, e) {
        const t = e && e.target;
        if (t && typeof t.closest === "function" && t.closest('input, textarea, select, [contenteditable="true"]')) return;
        const next = DRAWER_TAB_ORDER[DRAWER_TAB_ORDER.indexOf(this.activeDrawerTab) + step];
        if (next) this.switchDrawerTab(next);
      },
      toggleLiquidTheme() {
        /* 走 theme.js 统一入口：由它负责写 data-theme、持久化、并广播给所有切换入口。
           本页用 data-own-theme-toggle 声明「自带按钮」，theme.js 不会另造浮动按钮。 */
        if (window.ThemeManager) {
          this.currentTheme = window.ThemeManager.toggleTheme();
        } else {
          this.currentTheme = this.currentTheme === "dark" ? "light" : "dark";
          document.documentElement.setAttribute("data-theme", this.currentTheme);
          try { localStorage.setItem("theme", this.currentTheme); } catch (e) {}
        }
      },

      /* ===== 存储节点 ===== */
      isStorageAvailable(mode) {
        if (mode === "auto") return true;
        if (mode === "telegram") return this.telegramAvailable !== false;
        if (mode === "r2") return !!this.r2Available;
        if (mode === "s3") return !!this.s3Available;
        if (mode === "discord") return !!this.discordAvailable;
        if (mode === "huggingface") return !!this.huggingfaceAvailable;
        if (mode === "github") return !!this.githubAvailable;
        return false;
      },
      setStorageMode(mode, silent = false, persist = true) {
        const labels = STORAGE_META;
        const target = mode === "auto" ? "telegram" : mode;
        if (this.isGuest && !["telegram", "r2"].includes(target)) { this.showToast("访客模式仅支持 Telegram 和 R2 存储", "error"); return; }
        if (!this.isStorageAvailable(target)) { this.showToast(`${labels[target]?.label || target} 未配置或未启用`, "error"); return; }
        if (silent && this.nodeResolving) this.beginNodeSettle();
        const changed = this.storageMode !== target;
        this.storageMode = target;
        this.storageTarget = labels[target]?.label || STORAGE_META.telegram.label;
        if (persist) {
          try { localStorage.setItem("storageMode", target); } catch (e) {}
        }
        if (this.uploadNodeMessage) {
          this.uploadNodeMessage = "";
          if (!this.guestBlocked) this.storageState = "ready";
        }
        this.loadFolderPathForMode(target);
        if (changed && !this.nodeResolving) this.pulseNodeSettle();
        if (!silent) this.showToast(`已切换至：${this.storageTarget}`, "success");
      },
      beginNodeSettle() { if (this.nodeResolveTimer) return; this.nodeResolving = true; },
      pulseNodeSettle() {
        this.beginNodeSettle();
        if (this.nodeResolveTimer) clearTimeout(this.nodeResolveTimer);
        this.nodeResolveTimer = setTimeout(() => { this.nodeResolving = false; this.nodeResolveTimer = null; }, 900);
      },
      setOverflowFallback(enabled, silent = false) {
        const next = Boolean(enabled);
        if (this.overflowFallback === next) return;
        this.overflowFallback = next;
        try { localStorage.setItem("overflowFallback", next ? "1" : "0"); } catch (e) {}
        if (!silent) {
          this.showToast(
            next
              ? (this.overflowFallbackMode ? `已开启超限自动回落（备用：${this.storageLabel(this.overflowFallbackMode)}）` : "已开启超限自动回落")
              : "已关闭超限自动回落",
            "success"
          );
        }
      },
      /* 「虚拟分片正式上线」公告：只在首次进入上传台时展示一次。
         用 localStorage 记住已读；隐私模式下 localStorage 不可写时仍然展示，
         只是下次可能再弹一次（宁可多弹一次，也不要静默丢掉公告）。 */
      maybeShowChunkLaunch() {
        if (this.transferRetryId) return;
        try {
          if (localStorage.getItem(CHUNK_LAUNCH_STORAGE_KEY) === "1") return;
          localStorage.setItem(CHUNK_LAUNCH_STORAGE_KEY, "1");
        } catch (e) { /* localStorage 不可用：照常展示 */ }
        this.chunkLaunchModalVisible = true;
      },
      closeChunkLaunchModal() {
        this.chunkLaunchModalVisible = false;
      },

      /* ===== 灵动引擎 / 低性能模式 ===== */
      toggleDevOptions() {
        this.devOptionsExpanded = !this.devOptionsExpanded;
      },
      /* 把开关状态落到 <html data-perf>：关 = low（去模糊 + 停动画） */
      applyPerfMode() {
        const root = document.documentElement;
        if (this.liveEngine) root.removeAttribute("data-perf");
        else root.setAttribute("data-perf", "low");
      },
      async setLiveEngine(on) {
        const next = Boolean(on);
        if (next === this.liveEngine) return;

        /* 重新开启是无损操作，直接生效 */
        if (next) {
          this.liveEngine = true;
          this.applyPerfMode();
          try { localStorage.setItem("liveEngine", "1"); } catch (e) {}
          this.showToast("灵动引擎已开启", "success");
          return;
        }

        /* 关闭要先讲清后果，用户确认才落盘 */
        const ok = await this.confirmDialog(
          "关闭后本机会立即切换到低性能模式：\n\n" +
          "· 全部毛玻璃模糊移除，界面改为纯色底\n" +
          "· 页面过渡、弹窗、列表动画全部停止\n" +
          "· 视觉层次感与观感会明显下降\n\n" +
          "换来的是更低的渲染开销：滚动与上传更流畅，也更省电。",
          {
            tone: "warn",
            title: "关闭灵动引擎",
            subtitle: "低性能模式",
            confirmText: "仍然关闭",
            cancelText: "保持开启",
            note: "仅影响本机显示，随时可改回",
          }
        );
        if (!ok) return;

        this.liveEngine = false;
        this.applyPerfMode();
        try { localStorage.setItem("liveEngine", "0"); } catch (e) {}
        this.showToast("已切换到低性能模式", "success");
      },
      /* 初始化：只认用户的显式设置。
         没设置过一律按「开」—— 已不再做硬件自动检测，data-perf 不会在
         用户未表态的情况下被写上，所以默认值不该再去读它。 */
      syncLiveEngineFromPerf() {
        let saved = null;
        try { saved = localStorage.getItem("liveEngine"); } catch (e) {}
        this.liveEngine = (saved === "0") ? false : true;
        this.applyPerfMode();
      },
      getUploadLimit(storageMode) {
        return UploadEngine.getUploadLimit(storageMode, this.uploadLimits);
      },
      effectiveUploadLimit(mode) {
        const limit = this.getUploadLimit(mode).maxBytes || this.uploadConfig.maxSize;
        return this.guestUploadConfig ? Math.min(limit, this.guestUploadConfig.maxFileSize) : limit;
      },
      /* ===== 目录管理 ===== */
      normalizeFolderPath(val) { return String(val || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""); },
      persistFolderPath() {
        try {
          localStorage.setItem("uploadFolderPath", this.folderPath);
          localStorage.setItem(`uploadFolderPath:${this.storageMode}`, this.folderPath);
        } catch (e) {}
      },
      loadFolderPathForMode(mode) {
        // 从后台打开的目录在本页切换节点时仍然有效，不覆盖各节点原有目录偏好。
        if (this.isAuthenticated && this.useUploadFolderHint) {
          this.folderPath = uploadFolderHint;
          if (this.folderPath) this.autoExpandAncestors(this.folderPath);
          return;
        }
        let stored = "";
        try { stored = localStorage.getItem(`uploadFolderPath:${mode}`) || ""; } catch (e) {}
        this.folderPath = this.normalizeFolderPath(stored);
        if (this.folderPath) this.autoExpandAncestors(this.folderPath);
      },
      persistExpanded() { try { localStorage.setItem("folderTreeExpanded", JSON.stringify(this.expandedFolders)); } catch (e) {} },
      toggleFolderExpand(path) { this.expandedFolders[path] = !this.expandedFolders[path]; this.persistExpanded(); },
      autoExpandAncestors(path) {
        const parts = this.normalizeFolderPath(path).split("/").filter(Boolean);
        let cur = "";
        for (let i = 0; i < parts.length - 1; i++) { cur = cur ? `${cur}/${parts[i]}` : parts[i]; if (!this.expandedFolders[cur]) this.expandedFolders[cur] = true; }
        if (parts.length) this.persistExpanded();
      },
      folderPathUpTo(index) { return this.folderPathSegments.slice(0, index + 1).join("/"); },
      selectUploadFolder(p, silent = false) {
        this.useUploadFolderHint = false;
        this.folderPath = this.normalizeFolderPath(p);
        this.persistFolderPath();
        if (this.folderPath) this.autoExpandAncestors(this.folderPath);
        if (!silent) this.showToast(`已选择目录：${this.folderPath || "根目录"}`);
      },
      openUploadFolderCreator() {
        this.newUploadFolderPath = this.folderPath ? `${this.folderPath}/新目录` : "新目录";
        this.showUploadFolderCreator = true;
        this.$nextTick(() => this.$refs.newFolderInput?.focus?.());
      },
      cancelUploadFolderCreator() { this.showUploadFolderCreator = false; this.newUploadFolderPath = ""; },
      async createUploadFolder() {
        if (!this.newUploadFolderPath.trim()) return;
        const createdPath = this.normalizeFolderPath(this.newUploadFolderPath);
        if (!createdPath) return;
        this.uploadFolderCreating = true;

        // 乐观更新：先本地建目录并选中，界面即时响应；请求转后台，失败回滚
        const foldersSnapshot = this.uploadFolders;
        const fetchedSnapshot = this.uploadFoldersFetched;
        const pathSnapshot = this.folderPath;
        const expandedSnapshot = { ...this.expandedFolders };

        this.showUploadFolderCreator = false;
        this.newUploadFolderPath = "";
        this.applyOptimisticFolderAdd(createdPath);
        this.selectUploadFolder(createdPath, true);
        this.expandedFolders[createdPath] = true;
        this.persistExpanded();

        try {
          /* settle:"evidence"：请求成功后黄点保持，等验证管理器 fresh 读回
             列表里真的出现这个目录才点亮绿点 */
          const data = await this._syncTrack(async () => {
            const res = await fetch("/api/manage/folders", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: createdPath }) });
            const d = await res.json();
            if (!res.ok || !d.success) throw new Error(KVault.errorMessage(d, "创建失败"));
            return d;
          }, "新建目录", { settle: "evidence" });
          this.showToast(`已创建目录：${createdPath}`, "success");
          /* 防回退登记 + 证据验证：KV 最终一致窗口内普通刷新拿到的旧数据
             会被丢弃；绿点要等确凿证据才亮 */
          this.rememberFolderOp({ type: "create", path: createdPath });
          if (this.syncVerifier) this.syncVerifier.queueVerify([{ type: "create", path: createdPath }], "新建目录");
        } catch (err) {
          // 回滚到操作前状态
          this.uploadFolders = foldersSnapshot;
          this.uploadFoldersFetched = fetchedSnapshot;
          this.folderPath = pathSnapshot;
          this.expandedFolders = expandedSnapshot;
          this.persistFolderPath();
          this.showUploadFolderCreator = true;
          this.newUploadFolderPath = createdPath;
          if (!err || !err._syncedShown) this.showToast(err.message, "error");
        }
        finally { this.uploadFolderCreating = false; }
      },
      async handleRenameFolder(node) {
        const newPath = await this.promptDialog(`请输入目录 "${node.path}" 的新路径（需包含完整路径）：`, {
          title: "重命名目录",
          subtitle: "目录管理",
          label: "新路径",
          value: node.path,
          placeholder: "例如 images/2024",
          hint: "重命名会一并迁移该目录下的所有子目录。",
          confirmText: "重命名",
          confirmIcon: "fas fa-pen",
          validate: (val) => {
            const p = this.normalizeFolderPath(val);
            if (!p) return "请输入有效的目录路径";
            if (p === this.normalizeFolderPath(node.path)) return "新路径与原路径相同，无需重命名";
            return "";
          },
        });
        if (newPath === null) return;
        const targetPath = this.normalizeFolderPath(newPath);
        if (!targetPath || targetPath === node.path) { this.showToast("新路径与原路径相同或无效", "error"); return; }

        // 乐观更新：先本地改路径，界面即时响应；请求转后台，失败回滚
        const foldersSnapshot = this.uploadFolders;
        const pathSnapshot = this.folderPath;
        const inRenamed = this.folderPath === node.path || this.folderPath.startsWith(node.path + "/");
        this.applyOptimisticFolderRename(node.path, targetPath);
        if (inRenamed) {
          const suffix = this.folderPath.slice(node.path.length);
          this.selectUploadFolder(targetPath + suffix, true);
        }

        try {
          /* settle:"evidence"：请求成功后黄点保持，等验证管理器确认
             「新路径已出现、旧路径已消失」才点亮绿点 */
          const data = await this._syncTrack(async () => {
            const res = await fetch("/api/manage/folders", { method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourcePath: node.path, targetPath }) });
            const d = await res.json();
            if (!res.ok || !d.success) throw new Error(KVault.errorMessage(d, "重命名失败"));
            return d;
          }, "重命名目录", { settle: "evidence" });
          this.showToast(`已重命名：${targetPath}`, "success");
          /* 防回退登记 + 证据验证：子目录一并登记/验证（旧路径不该再出现、
             新路径必须真的在），否则 KV 传播期间旧子目录可能闪回 */
          const srcN = this.normalizeFolderPath(node.path);
          const oldPaths = foldersSnapshot
            .map((f) => this.normalizeFolderPath(f.path))
            .filter((p) => p === srcN || p.startsWith(srcN + "/"));
          const newPaths = oldPaths.map((p) => p === srcN ? targetPath : targetPath + p.slice(srcN.length));
          oldPaths.forEach((p) => this.rememberFolderOp({ type: "delete", path: p }));
          newPaths.forEach((p) => this.rememberFolderOp({ type: "create", path: p }));
          if (this.syncVerifier) {
            const expected = oldPaths.map((p) => ({ type: "delete", path: p }))
              .concat(newPaths.map((p) => ({ type: "create", path: p })));
            this.syncVerifier.queueVerify(expected, "重命名目录");
          }
        } catch (err) {
          this.uploadFolders = foldersSnapshot;
          this.folderPath = pathSnapshot;
          this.persistFolderPath();
          if (!err || !err._syncedShown) this.showToast(err.message, "error");
        }
      },
      async handleDeleteFolder(node) {
        const delOk = await this.confirmDanger(`即将删除目录 "${node.path}" 及其所有子目录和文件。\n\n删除后无法恢复。`, {
          title: "删除目录",
          subtitle: "危险操作",
          confirmText: "删除目录",
          cancelText: "保留",
          note: "此操作不可撤销",
        });
        if (!delOk) return;

        // 乐观更新：先本地移除目录，界面即时响应；请求转后台，失败回滚
        const foldersSnapshot = this.uploadFolders;
        const pathSnapshot = this.folderPath;
        const inDeleted = this.folderPath === node.path || this.folderPath.startsWith(node.path + "/");
        /* 先捕获将被乐观移除的目录（含子目录），供写后校正做防回退比对 */
        const removedN = this.normalizeFolderPath(node.path);
        const removedPaths = (this.uploadFolders || [])
          .map((f) => this.normalizeFolderPath(f.path))
          .filter((p) => p === removedN || p.startsWith(removedN + "/"));
        this.applyOptimisticFolderDelete(node.path);
        if (inDeleted) this.selectUploadFolder("", true);

        try {
          /* settle:"evidence"：请求成功后黄点保持，等验证管理器 fresh 读回
             列表里真的没有这些路径才点亮绿点 */
          const data = await this._syncTrack(async () => {
            const res = await fetch(`/api/manage/folders?path=${encodeURIComponent(node.path)}&recursive=1`, { method: "DELETE", credentials: "include" });
            const d = await res.json();
            if (!res.ok || !d.success) throw new Error(KVault.errorMessage(d, "删除失败"));
            return d;
          }, "删除目录", { settle: "evidence" });
          this.showToast(`已删除目录：${node.path}`, "success");
          /* 防回退登记 + 证据验证：KV 边缘缓存可能把刚删的目录连同旧快照
             一起刷回来；绿点要等确凿证据才亮 */
          removedPaths.forEach((p) => this.rememberFolderOp({ type: "delete", path: p }));
          if (this.syncVerifier) {
            this.syncVerifier.queueVerify(removedPaths.map((p) => ({ type: "delete", path: p })), "删除目录");
          }
        } catch (err) {
          this.uploadFolders = foldersSnapshot;
          this.folderPath = pathSnapshot;
          this.persistFolderPath();
          if (!err || !err._syncedShown) this.showToast(err.message, "error");
        }
      },
      applyOptimisticFolderAdd(path) {
        const normalized = this.normalizeFolderPath(path);
        if (!normalized) return;
        const exists = (this.uploadFolders || []).some((f) => this.normalizeFolderPath(f.path) === normalized);
        if (!exists) this.uploadFolders = [...(this.uploadFolders || []), { path: normalized, fileCount: 0 }];
        this.uploadFoldersFetched = true;
      },
      applyOptimisticFolderRename(oldPath, newPath) {
        const oldN = this.normalizeFolderPath(oldPath);
        const newN = this.normalizeFolderPath(newPath);
        if (!oldN || !newN) return;
        this.uploadFolders = (this.uploadFolders || []).map((f) => {
          const p = this.normalizeFolderPath(f.path);
          if (p === oldN) return { ...f, path: newN };
          if (p.startsWith(oldN + "/")) return { ...f, path: newN + p.slice(oldN.length) };
          return f;
        });
      },
      applyOptimisticFolderDelete(oldPath) {
        const oldN = this.normalizeFolderPath(oldPath);
        if (!oldN) return;
        this.uploadFolders = (this.uploadFolders || []).filter((f) => {
          const p = this.normalizeFolderPath(f.path);
          return p !== oldN && !p.startsWith(oldN + "/");
        });
      },
      async fetchUploadFolders(force = false, opts = {}) {
        if (force && !this.isGuest) this.pulseNodeSettle();
        if (this.isGuest) { this.uploadFoldersLoading = false; return; }
        if (this.uploadFoldersFetched && !force) return;
        /* silent：写后静默校正不转圈，不打扰用户 */
        const seq = ++this.uploadFolderReadSeq;
        this.uploadFoldersLoading = true;
        this.uploadFoldersError = "";
        try {
          /* 目录列表是读操作，【不】走同步状态点 —— 绿点只由用户写操作驱动。
             fresh=1：写后校正绕开后端 fstat: 快照直扫 KV（快照键在 KV
             最终一致/边缘缓存下可能读到旧值，把刚删的目录刷回界面） */
          const p = new URLSearchParams({ _t: String(Date.now()) });
          if (opts.fresh) p.set("fresh", "1");
          const res = await fetch("/api/manage/folders?" + p, { credentials: "include" });
          if (!res.ok) throw new Error(`目录列表获取失败（HTTP ${res.status}）`);
          const data = await res.json();
          /* 防回退：与「刚完成的乐观写操作」矛盾（刚删的目录复活/刚建的丢失）
             说明是过期数据，丢弃本次刷新，保持乐观状态 */
          if (seq !== this.uploadFolderReadSeq) return;
          if (!Array.isArray(data?.folders)) throw new Error("目录列表格式无效");
          if (!this.folderDataIsStale(data.folders)) {
            this.uploadFolders = data.folders;
            this.uploadFoldersFetched = true;
            if (this.folderPath) this.autoExpandAncestors(this.folderPath);
          }
        } catch (e) { if (seq === this.uploadFolderReadSeq) this.uploadFoldersError = "暂时无法读取云端目录。"; }
        finally { if (seq === this.uploadFolderReadSeq) this.uploadFoldersLoading = false; }
      },

      /* ===== 上传入口 ===== */
      /* 统一门禁：未登录且访客上传被禁时，任何上传入口都在这里被挡住。
         必须在「生成任务 / 发送请求 / 读取文件体」之前短路，否则被拒的访客
         会不断重排上传任务，形成无限循环并反复打满后端。 */
      guardUploadAllowed() {
        if (this.authChecking) {
          this.showToast("正在检查上传权限，请稍候", "info");
          return false;
        }
        if (this.guestBlocked || this.uploadNodeMessage) {
          this.showToast(this.uploadAccessMessage || this.uploadNodeMessage || "当前无法上传", "error");
          return false;
        }
        return true;
      },
      triggerUpload() { if (!this.guardUploadAllowed()) return; this.$refs.fileInput.click(); },
      handleFileSelect(e) { const files = Array.from(e.target.files || []); this.processFiles(files); e.target.value = ""; },
      onDragOver(e) { if (e) e.preventDefault(); this.isDragging = true; },
      onDragEnter(e) { if (e) e.preventDefault(); this.dragDepth++; this.isDragging = true; },
      onDragLeave(e) { if (e) e.preventDefault(); this.dragDepth = Math.max(0, this.dragDepth - 1); if (this.dragDepth === 0) this.isDragging = false; },
      async onDrop(e) {
        if (!e) return;
        e.preventDefault();
        this.dragDepth = 0;
        this.isDragging = false;
        if (!this.guardUploadAllowed()) return;
        const files = await this.collectFilesFromDataTransfer(e.dataTransfer);
        this.processFiles(files);
      },
      async collectFilesFromDataTransfer(dataTransfer) {
        if (!dataTransfer) return [];
        const items = Array.from(dataTransfer.items || []);
        const entryCapable = items.some((it) => it && typeof it.webkitGetAsEntry === "function");
        if (!entryCapable) return Array.from(dataTransfer.files || []);
        const entries = [];
        for (const it of items) {
          if (it.kind !== "file") continue;
          try { const en = it.webkitGetAsEntry(); if (en) entries.push(en); } catch (_) {}
        }
        if (!entries.length) return Array.from(dataTransfer.files || []);
        const hasDir = entries.some((en) => en.isDirectory);
        if (hasDir) this.showToast("正在读取文件夹...", "info");
        const out = [];
        const stats = { count: 0, truncated: false };
        try { await Promise.all(entries.map((en) => this.walkEntry(en, out, "", stats, 0))); } catch (err) { console.warn("[drop] 遍历目录失败:", err); }
        if (!out.length) { this.showToast("没有从该文件夹读到可用文件", "error"); return []; }
        if (stats.truncated) this.showToast(`文件夹文件过多，已只取前 ${stats.count} 个`, "error");
        else if (hasDir) this.showToast(`已从文件夹读取 ${stats.count} 个文件`, "success");
        return out;
      },
      walkEntry(entry, out, prefix, stats, depth) {
        const MAX_FILES = 5000;
        const MAX_DEPTH = 20;
        if (stats.count >= MAX_FILES) { stats.truncated = true; return Promise.resolve(); }
        if (depth > MAX_DEPTH) return Promise.resolve();
        if (entry.isFile) {
          return new Promise((resolve) => {
            entry.file((file) => {
              if (this.isIgnorableFile(file.name)) return resolve();
              try { Object.defineProperty(file, "_relativePath", { value: prefix + file.name, configurable: true }); } catch (_) {}
              out.push(file);
              stats.count++;
              resolve();
            }, () => resolve());
          });
        }
        if (!entry.isDirectory) return Promise.resolve();
        const reader = entry.createReader();
        const readAll = () => new Promise((resolve, reject) => {
          const all = [];
          const pump = () => {
            reader.readEntries((batch) => {
              if (!batch.length) return resolve(all);
              all.push(...batch);
              pump();
            }, (err) => reject(err));
          };
          pump();
        });
        return readAll().then((children) =>
          Promise.all(children.map((child) => this.walkEntry(child, out, `${prefix}${entry.name}/`, stats, depth + 1)))
        ).catch(() => Promise.resolve());
      },
      isIgnorableFile(name) {
        const n = String(name || "");
        if (n.startsWith(".") && (n === ".DS_Store" || n === ".localized")) return true;
        if (n.toLowerCase() === "thumbs.db" || n.toLowerCase() === "desktop.ini") return true;
        return false;
      },
      preventWindowFileNav(e) {
        if (!e) return;
        e.preventDefault();
        try { e.dataTransfer.dropEffect = "copy"; } catch (_) {}
      },
      extractValidUrls(rawText, maxCount = 20) {
        const lines = String(rawText || "").split(/[\r\n\s]+/);
        const seen = new Set();
        const out = [];
        for (const token of lines) {
          const trimmed = token.trim();
          if (!trimmed || !/^https?:\/\//i.test(trimmed)) continue;
          try {
            const parsed = new URL(trimmed);
            if (!["http:", "https:"].includes(parsed.protocol)) continue;
            if (seen.has(parsed.href)) continue;
            seen.add(parsed.href);
            out.push(parsed.href);
            if (out.length >= maxCount) break;
          } catch (_) {}
        }
        return out;
      },
      onUrlInputChange() {
        if (this.urlProbeResult && this.urlProbeResult.inputUrl !== this.urlToUpload.trim()) {
          this.urlProbeResult = null;
        }
        if (this.urlProbeError) this.urlProbeError = "";
      },
      onUrlSinglePaste(event) {
        const text = event?.clipboardData?.getData("text") || "";
        const urls = this.extractValidUrls(text);
        if (urls.length >= 2) {
          event.preventDefault();
          this.urlBatchMode = true;
          this.urlBatchText = urls.join("\n");
          this.urlProbeResult = null;
          this.urlProbeError = "";
          this.showToast(`已识别 ${urls.length} 条链接，已切换到批量导入`, "success");
        }
      },
      async pasteUrlFromClipboard() {
        try {
          const text = await navigator.clipboard.readText();
          const urls = this.extractValidUrls(text);
          if (!urls.length) {
            this.showToast("剪贴板中未检测到有效的 HTTP/HTTPS 链接", "warning");
            return;
          }
          if (urls.length >= 2) {
            this.urlBatchMode = true;
            this.urlBatchText = urls.join("\n");
            this.urlProbeResult = null;
            this.urlProbeError = "";
            this.showToast(`已粘贴 ${urls.length} 条链接到批量列表`, "success");
          } else {
            this.urlBatchMode = false;
            this.urlToUpload = urls[0];
            this.onUrlInputChange();
          }
        } catch (_) {
          this.showToast("无法读取剪贴板，请直接粘贴", "warning");
        }
      },
      async probeUrl() {
        const raw = this.urlToUpload.trim();
        if (!raw || !this.guardUploadAllowed()) return;
        const urls = this.extractValidUrls(raw, 1);
        if (!urls.length) {
          this.urlProbeError = "请输入有效的 HTTP/HTTPS 文件直链";
          return;
        }
        if (this._urlProbeAbort) {
          try { this._urlProbeAbort.abort(); } catch (_) {}
        }
        const controller = new AbortController();
        this._urlProbeAbort = controller;
        this.urlProbing = true;
        this.urlProbeError = "";
        this.urlProbeResult = null;
        try {
          const res = await fetch(`${this.baseURL}/api/upload-from-url`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            signal: controller.signal,
            body: JSON.stringify({
              action: "probe",
              url: urls[0],
              referer: this.urlReferer.trim() || undefined,
              customFileName: this.urlCustomFileName.trim() || undefined,
              fileName: this.parseUrlFileName(urls[0]),
              storageMode: this.storageMode,
              overflowFallback: this.overflowFallbackActive,
              overflowFallbackMode: this.overflowFallbackMode,
            }),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) {
            throw this.uploadResponseError(res.status, data, "无法预检该链接");
          }
          this.urlProbeResult = { ...data, inputUrl: raw };
        } catch (error) {
          if (error?.name === "AbortError") return;
          this.urlProbeError = this.recordUploadAccessError(error) || error.message || "预检失败";
        } finally {
          if (this._urlProbeAbort === controller) {
            this._urlProbeAbort = null;
            this.urlProbing = false;
          }
        }
      },
      async uploadFromUrl() {
        const raw = this.urlToUpload.trim();
        if (!raw || !this.guardUploadAllowed()) return;
        const urls = this.extractValidUrls(raw, 20);
        if (!urls.length) {
          this.showToast("请输入有效的 HTTP/HTTPS 文件直链", "error");
          return;
        }
        const customFileName = urls.length === 1 ? this.urlCustomFileName.trim() : "";
        const referer = this.urlReferer.trim();
        const cachedProbe =
          urls.length === 1 &&
          this.urlProbeResult &&
          this.urlProbeResult.inputUrl === raw
            ? this.urlProbeResult
            : null;
        const items = urls.map((url) => ({ url, customFileName, referer, probe: cachedProbe }));
        this.enqueueUrlItems(items);
        this.urlToUpload = "";
        this.urlCustomFileName = "";
        this.urlProbeResult = null;
        this.urlProbeError = "";
      },
      uploadBatchUrls() {
        if (!this.guardUploadAllowed()) return;
        const urls = this.urlBatchParsed;
        if (!urls.length) {
          this.showToast("请粘贴至少一条有效的 HTTP/HTTPS 链接", "warning");
          return;
        }
        const referer = this.urlReferer.trim();
        this.enqueueUrlItems(urls.map((url) => ({ url, customFileName: "", referer })));
        this.urlBatchText = "";
        this.showToast(`已将 ${urls.length} 个链接加入转存队列`, "success");
      },
      enqueueUrlItems(items) {
        const { folderPath, storageMode } = this;
        const overflowFallback = this.overflowFallbackActive;
        const overflowFallbackMode = this.overflowFallbackMode;
        const shareOptions = this.buildShareOptions();

        const created = [];
        for (const item of items) {
          let host = "";
          try { host = new URL(item.url).hostname; } catch (_) {}
          const fallbackName = this.parseUrlFileName(item.url);
          const probe = item.probe || null;
          const task = {
            id: `url_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            url: item.url,
            host: probe?.host || host,
            fileName: item.customFileName || probe?.fileName || fallbackName || item.url,
            fallbackName,
            customFileName: item.customFileName || "",
            referer: item.referer || "",
            folderPath,
            requestedStorage: storageMode,
            overflowFallback,
            overflowFallbackMode,
            shareOptions,
            storage: probe?.storage || (storageMode === "auto" ? "" : storageMode),
            phase: "queued",
            metricsQueuedAt: performance.now(),
            receivedBytes: 0,
            totalBytes: probe?.size || null,
            uploadedBytes: 0,
            chunkIndex: 0,
            totalChunks: probe?.totalChunks || null,
            chunkSize: probe?.chunkSize || 0,
            uploadId: "",
            validator: probe?.validator || "",
            probeMeta: probe,
            rangeChunked: Boolean(probe?.rangeChunked),
            resumedChunks: 0,
            cooldownSeconds: 0,
            resumeAttempt: 0,
            resumeMax: 0,
            acceptRanges: Boolean(probe?.acceptRanges),
            telegramChunked: Boolean(probe?.telegramChunked),
            speedBps: 0,
            etaSeconds: null,
            startedAt: 0,
            finishedAt: 0,
            resultUrl: "",
            resultItem: null,
            message: "",
            retryable: false,
            outcomeUnknown: false,
            _lastSampleBytes: 0,
            _lastSampleAt: 0,
          };
          created.push(task);
          trackWorkbenchUpload(this, task, true);
        }
        // Limit retained history. Queued and paused tasks must stay reachable.
        this.urlTasks = [...created.reverse(), ...this.urlTasks].filter((task, index) =>
          index < 30 || !["done", "canceled"].includes(task.phase));
        this.urlTransfer = this.urlTasks[0] || null;
        this.ensureUrlTicker();
        this.pumpUrlQueue();
      },
      pumpUrlQueue() {
        if (!this._pumpUrlTasks) {
          this._pumpUrlTasks = UploadEngine.createTaskScheduler(active => {
            if (this.schedulerDisposed || active.size >= this.urlMaxConcurrency) return null;
            // New rows appear at the top. Dispatch the oldest eligible row first.
            for (let i = this.urlTasks.length - 1; i >= 0; i--) {
              const task = this.urlTasks[i];
              if (task.phase === "queued" && !active.has(task)) return task;
            }
          }, task => this.runUrlTask(task));
        }
        return this._pumpUrlTasks();
      },
      async computeUrlRangeFileId(url, size, validator = "") {
        const raw = `url-range:${url}|${size}|${validator}`;
        try {
          if (crypto?.subtle?.digest) {
            const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
            return Array.from(new Uint8Array(buf)).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
          }
        } catch (_) {}
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b9;
        for (let i = 0; i < raw.length; i += 1) {
          const c = raw.charCodeAt(i);
          h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
        }
        return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}${String(size).padStart(16, "0").slice(-16)}`;
      },
      sleepUrlWait(ms, signal, onTick = null, clock = () => Date.now()) {
        return UploadEngine.sleepWithSignal(ms, signal, onTick, clock, typeof DOMException !== "undefined" ? DOMException : undefined);
      },
      async abortUrlChunkSession(uploadId) {
        if (!uploadId) return "canceled";
        for (const wait of [0, 400, 1000]) {
          if (wait) await this.sleepUrlWait(wait);
          try {
            const {response, data} = await UploadEngine.fetchJson(this.baseURL + "/api/chunked-upload/abort", {
              fetcher: fetch, timeoutMs: UploadEngine.controlTimeoutMs("abort"), request: {
                method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
                body: JSON.stringify({ uploadId }),
              },
            });
            if (response.ok && data?.ok === true) return data.alreadyCompleted ? "published" : "canceled";
            if (response.status < 500) break;
          } catch { /* A lost abort response does not prove the operation was canceled. */ }
        }
        return "unknown";
      },
      applyUrlTaskSuccess(task, item, targetStorage) {
        const srcName = item.src.split("/").pop().split("?")[0];
        const name = this.safeDecodeFileName(item.fileName || item.name || item.originalName || srcName || task.fallbackName);
        const size = Number(item.size || item.fileSize) || task.totalBytes || task.receivedBytes || 0;
        const target = targetStorage || task.storage || task.requestedStorage;
        const fileUrl = `${this.baseURL}${item.src}`;
        const file = { name, fileName: name, url: fileUrl, size, selected: false };
        this.applyShareResult(file, item);
        this.uploadedFiles.unshift(file);
        this.addToHistory(file, target, task.folderPath);

        task.phase = "done";
        task.storage = target;
        task.fileName = name;
        task.receivedBytes = size;
        task.totalBytes = size;
        task.etaSeconds = 0;
        task.cooldownSeconds = 0;
        task.finishedAt = Date.now();
        task.resultUrl = fileUrl;
        task.resultItem = file;
        task.uploadId = "";
        delete task.pendingUrlComplete;
        delete task.reconcileOnly;
        if (item.telegramChunked) task.telegramChunked = true;
        if (item.totalChunks) {
          task.chunkIndex = item.totalChunks;
          task.totalChunks = item.totalChunks;
        }
        if (this.urlActiveCount === 0 && this.urlTasks.length === 1) {
          this.showToast("URL 转存成功", "success");
        } else {
          this.showToast(`已完成转存：${name}`, "success");
        }
      },
      async runRangeChunkedUrlTask(task, probe, controller, allowRepair = true) {
        const signal = controller.signal;
        task.rangeChunked = true;
        task.acceptRanges = true;
        task.telegramChunked = Boolean(probe.telegramChunked || probe.storage === "telegram");
        task.storage = probe.storage;
        task.fileName = probe.fileName || task.fileName;
        task.host = probe.host || task.host;
        task.totalBytes = probe.size;
        task.chunkSize = probe.chunkSize;
        task.totalChunks = probe.totalChunks;
        task.validator = probe.validator || "";
        task.phase = "connecting";

        const fileId = await this.computeUrlRangeFileId(probe.finalUrl || task.url, probe.size, probe.validator || "");
        const oldId = task.uploadId;
        const pending = task.pendingUrlComplete;
        const locked = Boolean(pending || task.reconcileOnly);
        if (locked && (!oldId || (pending && (pending.uploadId !== oldId || pending.fileId !== fileId)))) throw UploadEngine.unknownCompletion();
        if (oldId) window.KVaultUploadMetrics?.markResumed?.(task);
        const {response: initRes, data: initData} = await this.measureUpload(task, "initMs", () => UploadEngine.fetchJson(`${this.baseURL}/api/chunked-upload/init`, {fetcher: fetch, timeoutMs: UploadEngine.controlTimeoutMs(oldId ? "resume" : "init"), request: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          signal,
          body: JSON.stringify({
            uploadProtocol: 2, fileName: probe.fileName,
            fileSize: probe.size,
            fileType: probe.contentType || "application/octet-stream",
            totalChunks: probe.totalChunks,
            chunkSize: probe.chunkSize,
            storageMode: probe.storage,
            folderPath: task.folderPath,
            shareOptions: task.shareOptions,
            fileId,
            uploadId: oldId || undefined,
            ...(locked ? {resumeOnly: true} : {}),
            rangeSource: { url: probe.finalUrl || task.url, validator: probe.validator || "" },
            recoverCompleted: Boolean(task.uploadId),
          }),
        }}));
        signal.throwIfAborted();
        if (initRes.ok && initData?.completed && initData.result?.src) {
          this.applyUrlTaskSuccess(task, initData.result, probe.storage);
          return { done: true };
        }
        if (!initRes.ok || !initData?.uploadId) {
          if (locked && [404, 409, 410].includes(initRes.status)) throw UploadEngine.unknownCompletion();
          throw this.uploadResponseError(initRes.status, initData, "初始化分片转存任务失败");
        }

        const uploadId = initData.uploadId;
        const chunkSize = Number(initData.chunkSize) || probe.chunkSize;
        const totalChunks = Number(initData.totalChunks) || probe.totalChunks;
        if (locked && (uploadId !== oldId || (pending && (pending.chunkSize !== chunkSize || pending.parts.length !== totalChunks)))) {
          throw UploadEngine.unknownCompletion();
        }
        task.uploadId = uploadId;
        task.chunkSize = chunkSize;
        task.totalChunks = totalChunks;
        task.storage = initData.storageMode || probe.storage;
        task.telegramChunked = Boolean(initData.telegramChunked || task.storage === "telegram");

        const partsMap = new Map();
        const uploadedSet = new Set();
        for (const part of (pending?.parts || (Array.isArray(initData.parts) ? initData.parts : []))) {
          if (part && Number.isInteger(part.partNumber) && part.partNumber >= 1 && part.partNumber <= totalChunks && part.etag &&
              (part.size == null || part.size === Math.min(chunkSize, probe.size - (part.partNumber - 1) * chunkSize))) {
            partsMap.set(part.partNumber - 1, {partNumber: part.partNumber, etag: part.etag, size: part.size});
            uploadedSet.add(part.partNumber - 1);
          }
        }
        if (pending && uploadedSet.size !== totalChunks) throw UploadEngine.unknownCompletion();
        if (uploadedSet.size) window.KVaultUploadMetrics?.markResumed?.(task);
        const plan = UploadEngine.createPlan({size: probe.size, partSize: chunkSize, totalParts: totalChunks, confirmed: uploadedSet});
        const doneBytes = UploadEngine.computeUploadedBytes(plan.done, chunkSize, probe.size);
        task.resumedChunks = plan.done.size;
        task.chunkIndex = plan.done.size;
        task.receivedBytes = doneBytes;
        task.uploadedBytes = doneBytes;
        task._lastSampleBytes = doneBytes;
        task._lastSampleAt = Date.now();
        task.phase = "transferring";

        const telegramPacing = { attemptId: crypto.randomUUID() };
        let fatalError, fallbackSingle = false, pausedByCooldown = false;
        const active = () => !fatalError && !fallbackSingle && !pausedByCooldown && !signal.aborted;
        const holdForCooldown = (seconds, message) => {
          pausedByCooldown = true;
          task.phase = "paused";
          task.cooldownSeconds = seconds;
          task.message = message;
          task.finishedAt = Date.now();
          controller.abort();
        };
        const rangeProgress = await UploadEngine.runParts(plan, {
          concurrency: task.storage === "r2" ? 2 : 1,
          shouldContinue: active,
          onConfirmed: (range, data, view) => {
            if (task.telegramChunked) this.noteTelegramReceipt(telegramPacing, data);
            partsMap.set(range.index, {partNumber: range.number, etag: data.etag, size: range.size});
            task.cooldownSeconds = 0;
            if (task.phase === "resuming") task.phase = "transferring";
            task.chunkIndex = view.confirmedParts;
            const now = Date.now();
            const elapsed = (now - (task._lastSampleAt || task.startedAt || now)) / 1000;
            const delta = view.confirmedBytes - (task._lastSampleBytes || 0);
            if (elapsed > 0.1 && delta > 0) {
              const speed = delta / elapsed;
              task.speedBps = task.speedBps > 0 ? task.speedBps * 0.6 + speed * 0.4 : speed;
              task._lastSampleBytes = view.confirmedBytes;
              task._lastSampleAt = now;
              if (probe.size > view.confirmedBytes && task.speedBps > 0) {
                task.etaSeconds = Math.max(1, Math.ceil((probe.size - view.confirmedBytes) / task.speedBps));
              }
            }
            if (!data.reused) window.KVaultUploadMetrics?.confirmed(task, range.size);
            task.receivedBytes = view.confirmedBytes;
            task.uploadedBytes = view.confirmedBytes;
          },
          send: async ({index: chunkIndex, number, size: expectedLen}) => {
            const part = {uploadId, chunkIndex, size: expectedLen, attemptId: telegramPacing.attemptId};
            const maxAttempts = task.telegramChunked ? 8 : 5;
            try {
              return await UploadEngine.retry(async () => {
                if (!active()) return UploadEngine.SKIP_PART;
                const send = ticket => this.measureUpload(task, "transferMs", () => UploadEngine.fetchJson(this.baseURL + "/api/chunked-upload/url-chunk", {
                  fetcher: fetch, request: {
                    method: "POST",
                    headers: {"Content-Type": "application/json", ...(ticket ? {"X-Upload-Permit": ticket, "X-Telegram-Next-Part": "range"} : {})},
                    credentials: "include", signal,
                    body: JSON.stringify({uploadId, chunkIndex, url: probe.finalUrl || task.url,
                      referer: task.referer || undefined, validator: probe.validator || undefined}),
                  },
                }));
                const result = task.storage === "r2"
                  ? await withR2RequestSlot(signal, () => active() ? send() : null, expectedLen)
                  : await withTelegramSlot(signal, async () => {
                    const permit = await this.prepareTelegramSend(part, signal, sec => {
                      task.phase = "resuming";
                      task.cooldownSeconds = sec;
                    }, task, telegramPacing);
                    signal.throwIfAborted();
                    task.phase = "transferring";
                    if (permit.state === "confirmed") return {response: {ok: true}, data: permit};
                    this.startTelegramPart(task, telegramPacing);
                    return send(permit.ticket);
                  });
                if (!result || !active()) return UploadEngine.SKIP_PART;
                const {response: res, data} = result;
                if (res.ok && data?.success) {
                  if (!data.etag || Number(data.partNumber || number) !== number ||
                      (data.size != null && Number(data.size) !== expectedLen)) {
                    throw Object.assign(new Error("云端回执与分片不匹配"), {status: 422});
                  }
                  return data;
                }
                if (data?.code === "TG_RATE_LIMITED" || (!task.telegramChunked && res.status === 429)) {
                  const seconds = Math.max(1, Number(data?.retryAfter || res.headers?.get("Retry-After")) || 5);
                  if (seconds > 300) {
                    holdForCooldown(seconds, "存储触发长限流（约 " + seconds + " 秒），已保留 " + plan.done.size + "/" + totalChunks + " 片进度");
                    return UploadEngine.SKIP_PART;
                  }
                  throw Object.assign(new Error("存储限流"), {rangeCooldown: seconds});
                }
                if (data?.code === "SOURCE_CHANGED") {
                  if (locked || await this.abortUrlChunkSession(uploadId) !== "canceled") throw UploadEngine.unknownCompletion();
                  task.uploadId = "";
                  task.probeMeta = null;
                  throw this.uploadResponseError(res.status, {...data, retryable: true}, "源文件已更新，点击重试以重新探测");
                }
                if (res.status === 422 && data?.code === "RANGE_NOT_SUPPORTED" && plan.done.size === 0) {
                  if (locked) throw UploadEngine.unknownCompletion();
                  // Other in-flight lanes must stop before the abort check.
                  fallbackSingle = true;
                  if (await this.abortUrlChunkSession(uploadId) !== "canceled") {
                    fallbackSingle = false;
                    throw UploadEngine.unknownCompletion();
                  }
                  task.uploadId = "";
                  task.rangeChunked = false;
                  return UploadEngine.SKIP_PART;
                }
                if (res.status === 404 && (data?.code === "UPLOAD_EXPIRED" || data?.code === "R2_UPLOAD_EXPIRED")) {
                  if (locked || task.reconcileOnly) throw UploadEngine.unknownCompletion();
                  task.uploadId = "";
                  throw this.uploadResponseError(res.status, data, "分片会话已过期，请点击重试");
                }
                const error = this.uploadResponseError(res.status, data, "分片 " + number + "/" + totalChunks + " 转存失败");
                error.rangeResponse = true;
                error.retryAfterMs = Math.max(error.retryAfterMs || 0,
                  this.parseRetryAfterMs(data?.retryAfter || res.headers?.get("Retry-After")));
                throw error;
              }, {
                maxAttempts,
                onFailure: async (error, {attempt, remaining}) => {
                  if (!active() || error?.name === "AbortError") return;
                  if (error.rangeCooldown || UploadEngine.isRateLimitError(error)) window.KVaultUploadMetrics?.add?.(task, "rateLimitCount");
                  if (UploadEngine.isUnknownResult(error)) { task.reconcileOnly = true; return; }
                  if (task.telegramChunked && !error.status && !error.rangeCooldown) task.reconcileOnly = true;
                  if (error.longCooldown) {
                    holdForCooldown(Math.ceil(error.retryAfterMs / 1000), "Telegram 长时间频控，已保存进度");
                    return;
                  }
                  if (!remaining) return;
                  if (error.rangeCooldown) {
                    task.phase = "resuming";
                    task.resumeAttempt = attempt;
                    task.resumeMax = maxAttempts;
                    await this.measureUploadRetry(task, true, () => this.sleepUrlWait(error.rangeCooldown * 1000, signal, sec => {
                      task.cooldownSeconds = sec;
                    }));
                    task.phase = "transferring";
                    return "retry";
                  }
                  const transient = error.code !== "SOURCE_CHANGED" && (!error.status ||
                    [408, 429, 500, 502, 503, 504].includes(error.status) || error.retryable);
                  if (!transient) return;
                  const backoff = error.rangeResponse ? Math.min(30000, 2000 * 2 ** (attempt - 1))
                    : Math.min(12000, 1000 * 2 ** (attempt - 1));
                  if (error.rangeResponse) task.message = this.formatRetryReason(error);
                  await this.measureUpload(task, "retryWaitMs", () => this.sleepUrlWait(Math.max(error.retryAfterMs || 0, backoff), signal));
                  task.message = "";
                  return "retry";
                },
              });
            } catch (error) {
              if (active()) {
                fatalError = error;
                controller.abort();
              }
              return UploadEngine.SKIP_PART;
            }
          },
        });

        if (fallbackSingle) return { fallbackSingle: true };
        if (pausedByCooldown || task.phase === "paused") return { paused: true };
        if (fatalError) throw fatalError;
        if (signal.aborted || task.phase === "canceled") {
          throw new DOMException("Aborted", "AbortError");
        }

        if (!rangeProgress.complete) throw new Error("分片尚未全部确认，不会合并。");
        // 合并分片（Telegram 零拷贝写清单 / R2 multipart complete）
        task.phase = "finalizing";
        task.etaSeconds = null;
        task.cooldownSeconds = 0;
        const sortedParts = Array.from(partsMap.values()).sort((a, b) => a.partNumber - b.partNumber);

        let ambiguousComplete = Boolean(pending);
        task.pendingUrlComplete = {uploadId, chunkSize, fileId, parts: sortedParts};
        const maxCompleteAttempts = task.storage === "telegram" ? 3 : 2;
        const completeData = await UploadEngine.retry(async () => {
          const {response, data} = await this.measureUpload(task, "completeMs", () => UploadEngine.fetchJson(this.baseURL + "/api/chunked-upload/complete", {
            fetcher: fetch, timeoutMs: UploadEngine.controlTimeoutMs("complete", task.storage), request: {
              method: "POST", headers: {"Content-Type": "application/json"}, credentials: "include", signal,
              body: JSON.stringify({uploadId, parts: sortedParts, shareOptions: task.shareOptions}),
            },
          }));
          if (ambiguousComplete && data?.code === "CHUNKS_INCOMPLETE") throw UploadEngine.unknownCompletion();
          if ((response.ok && data) || (task.storage === "telegram" && allowRepair && data?.code === "CHUNKS_INCOMPLETE")) return data;
          throw this.uploadResponseError(response.status, data, "合并分片失败");
        }, {
          maxAttempts: maxCompleteAttempts,
          onFailure: async (error, {attempt, remaining}) => {
            if (signal.aborted || UploadEngine.isUnknownResult(error)) return;
            const transient = UploadEngine.isTransientUploadError(error);
            if (transient) ambiguousComplete = true;
            if (ambiguousComplete && (!remaining || !transient)) throw UploadEngine.unknownCompletion();
            if (!remaining || !transient) return;
            await this.measureUpload(task, "retryWaitMs", () => this.sleepUrlWait(1000 * attempt, signal));
            return "retry";
          },
        });
        signal.throwIfAborted();
        if (task.storage === "telegram" && allowRepair && completeData?.code === "CHUNKS_INCOMPLETE") {
          delete task.pendingUrlComplete;
          return this.runRangeChunkedUrlTask(task, probe, controller, false);
        }

        const item = Array.isArray(completeData) ? completeData[0] : (completeData?.file || completeData);
        if (!item?.src) {
          throw UploadEngine.unknownCompletion();
        }
        this.applyUrlTaskSuccess(task, item, task.storage);
        return { done: true };
      },
      async runUrlTask(task) {
        if (!task || task.phase !== "queued") return;
        if (!this._urlAborts) this._urlAborts = new Map();
        const controller = new AbortController();
        this._urlAborts.set(task.id, controller);

        window.KVaultUploadMetrics?.start(task, "url");
        const isResumingChunked = Boolean(task.uploadId && task.probeMeta?.rangeChunked);
        task.phase = "connecting";
        if (!isResumingChunked) {
          task.receivedBytes = 0;
          task.totalBytes = task.probeMeta?.size || null;
          task.uploadedBytes = 0;
          task.chunkIndex = 0;
          task.totalChunks = task.probeMeta?.totalChunks || null;
        }
        task.resumeAttempt = 0;
        task.resumeMax = 0;
        task.cooldownSeconds = 0;
        task.speedBps = 0;
        task.etaSeconds = null;
        task.message = "";
        task.retryable = false;
        if (!task.startedAt) task.startedAt = Date.now();
        task.finishedAt = 0;
        task._lastSampleBytes = task.receivedBytes || 0;
        task._lastSampleAt = Date.now();
        this.urlTransfer = task;
        this.ensureUrlTicker();

        try {
          // 登录用户使用 Telegram / R2 / auto 时，先做轻量预检；若源站支持 Range 且超过单片阈值则走多请求 Range 分片模式（支持最高 2GB/10GB）
          let probe = task.probeMeta;
          const canTryRange =
            !this.guestUploadConfig &&
            ["telegram", "r2", "auto"].includes(task.requestedStorage);

          if ((task.pendingUrlComplete || task.reconcileOnly) && (!canTryRange || !probe?.rangeChunked)) throw UploadEngine.unknownCompletion();
          if (canTryRange && !probe) {
            try {
              const probeRes = await this.measureUpload(task, "probeMs", () => fetch(`${this.baseURL}/api/upload-from-url`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "include",
                signal: controller.signal,
                body: JSON.stringify({
                  action: "probe",
                  url: task.url,
                  referer: task.referer || undefined,
                  customFileName: task.customFileName || undefined,
                  fileName: task.fallbackName,
                  storageMode: task.requestedStorage,
                  overflowFallback: task.overflowFallback,
                  overflowFallbackMode: task.overflowFallbackMode,
                }),
              }));
              const probeData = await probeRes.json().catch(() => null);
              controller.signal.throwIfAborted();
              if (probeRes.ok && probeData?.ok) {
                probe = probeData;
                task.probeMeta = probeData;
              }
            } catch (probeErr) {
              if (probeErr?.name === "AbortError") throw probeErr;
              // 预检失败不阻断，继续尝试单请求直拉
            }
          }

          controller.signal.throwIfAborted();
          if (probe?.exceedsLimit) {
            throw new Error(probe.limitReason || "文件大小超出当前存储节点转存上限");
          }

          if (canTryRange && probe?.rangeChunked) {
            const rangeOutcome = await this.runRangeChunkedUrlTask(task, probe, controller);
            if (!rangeOutcome?.fallbackSingle) return;
            controller.signal.throwIfAborted();
          }

          const singleTransfer = () => this.measureUpload(task, "transferMs", async () => {
            task.singleDispatched = true;
            const {data} = await UploadEngine.fetchJson(`${this.baseURL}/api/upload-from-url`, {fetcher: fetch, request: {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
              signal: controller.signal,
              body: JSON.stringify({
                url: task.url,
                storageMode: task.requestedStorage,
                overflowFallback: task.overflowFallback,
                overflowFallbackMode: task.overflowFallbackMode,
                folderPath: task.folderPath,
                fileName: task.fallbackName,
                customFileName: task.customFileName || undefined,
                referer: task.referer || undefined,
                shareOptions: task.shareOptions,
              }),
              credentials: "include",
            }, parse: response => this.readUrlTransfer(response, task, controller.signal)}).catch(error => {
              if (controller.signal.aborted) controller.signal.throwIfAborted();
              throw Object.assign(new Error("转存连接已断开，无法确认文件是否已保存。", { cause: error }),
                { code: "UPLOAD_RESULT_UNKNOWN" });
            });
            return data;
          });
          const mayUseR2 = task.requestedStorage === "r2" || task.requestedStorage === "auto" || task.overflowFallback;
          const result = await (mayUseR2 && r2UploadWindow
            ? r2UploadWindow.withRemoteTransfer(controller.signal, singleTransfer) : singleTransfer());
          controller.signal.throwIfAborted();
          if (result.status < 200 || result.status >= 300) {
            throw this.uploadResponseError(result.status, result.data, "转存失败");
          }
          const item = Array.isArray(result.data) ? result.data[0] : null;
          if (!item?.src) throw Object.assign(new Error("服务器没有返回文件链接，无法确认转存结果。"),
            { code: "UPLOAD_RESULT_UNKNOWN" });
          this.applyUrlTaskSuccess(task, item, result.storage || task.storage || task.requestedStorage);
        } catch (error) {
          if (this.schedulerDisposed || ["queued", "paused", "canceled"].includes(task.phase)) {
            // A pending user intent survives the previous attempt settling.
          } else if (error?.name === "AbortError") {
            task.phase = "canceled";
            task.message = "已手动取消转存";
            task.retryable = true;
            task.finishedAt = Date.now();
          } else {
            const message = this.recordUploadAccessError(error) || error.message || "URL 转存失败";
            task.phase = "failed";
            task.message = message;
            task.outcomeUnknown = UploadEngine.isUnknownResult(error);
            task.retryable = !task.outcomeUnknown && Boolean(error?.retryable || [408, 429, 502, 503, 504].includes(error?.status));
            task.finishedAt = Date.now();
            this.showToast(`${task.fileName || "URL"}：${message}`, "error");
          }
        } finally {
          delete task.singleDispatched;
          const outcome = { done: "complete", canceled: "abort", failed: "failed" }[task.phase];
          if (outcome) window.KVaultUploadMetrics?.finish(task, task.outcomeUnknown ? "unknown" : outcome);
          this._urlAborts.delete(task.id);
          if (this.urlActiveCount === 0) this.stopUrlTicker();
        }
      },
      async readUrlTransfer(response, task = null, signal) {
        if (!response.ok || !response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
          return { status: response.status, data: await response.json().catch(() => null) };
        }
        const target = task || this.urlTransfer;
        return UploadEngine.readTransferEvents(response, {onEvent: event => {
          if (event.type === "phase" || event.type === "progress") {
            if (!target || signal?.aborted) return;
            const now = Date.now();
            if (event.phase) target.phase = event.phase;
            if (event.storage) target.storage = event.storage;
            if (event.fileName) target.fileName = event.fileName;
            if (event.host) target.host = event.host;
            if (event.acceptRanges !== undefined) target.acceptRanges = Boolean(event.acceptRanges);
            if (event.telegramChunked !== undefined) target.telegramChunked = Boolean(event.telegramChunked);
            if (event.totalBytes !== undefined) target.totalBytes = event.totalBytes;
            if (event.uploadedBytes !== undefined) target.uploadedBytes = event.uploadedBytes;
            if (event.chunkIndex !== undefined) target.chunkIndex = event.chunkIndex;
            if (event.totalChunks !== undefined) target.totalChunks = event.totalChunks;
            if (event.phase === "resuming") {
              target.resumeAttempt = event.attempt || 1;
              target.resumeMax = event.maxAttempts || 2;
            }
            if (event.receivedBytes !== undefined) {
              const prevBytes = target._lastSampleBytes || 0;
              const prevAt = target._lastSampleAt || target.startedAt || now;
              const dt = (now - prevAt) / 1000;
              const dBytes = event.receivedBytes - prevBytes;
              if (dt >= 0.25 && dBytes > 0) {
                const instSpeed = dBytes / dt;
                target.speedBps = target.speedBps > 0
                  ? target.speedBps * 0.65 + instSpeed * 0.35
                  : instSpeed;
                target._lastSampleBytes = event.receivedBytes;
                target._lastSampleAt = now;
                if (target.totalBytes && target.totalBytes > event.receivedBytes && target.speedBps > 0) {
                  target.etaSeconds = Math.max(1, Math.ceil((target.totalBytes - event.receivedBytes) / target.speedBps));
                }
              }
              target.receivedBytes = event.receivedBytes;
            }
            if (event.phase === "saving" || event.phase === "finalizing") {
              target.etaSeconds = null;
            }
          }
        }});
      },
      pauseUrlTask(task) {
        if (!task || !task.rangeChunked) return;
        const controller = this._urlAborts?.get(task.id);
        task.phase = "paused";
        task.cooldownSeconds = 0;
        task.message = task.totalChunks
          ? `已暂停，已保留 ${task.chunkIndex}/${task.totalChunks} 片断点进度`
          : "已暂停，可随时点击继续";
        task.finishedAt = Date.now();
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        this.pumpUrlQueue();
        if (this.urlActiveCount === 0) this.stopUrlTicker();
      },
      resumeUrlTask(task) {
        if (!task || task.cancelPending || !this.guardUploadAllowed()) return;
        task.phase = "queued";
        task.message = "";
        task.cooldownSeconds = 0;
        task.finishedAt = 0;
        this.ensureUrlTicker();
        this.pumpUrlQueue();
      },
      async cancelUrlTask(task) {
        if (!task || task.cancelPending) return;
        const controller = this._urlAborts?.get(task.id);
        const pendingUploadId = task.uploadId;
        task.phase = "canceled";
        task.outcomeUnknown = !pendingUploadId && task.singleDispatched === true;
        task.message = task.outcomeUnknown ? "已停止等待；存储端可能已写入，请先核对文件列表。" : "已手动取消转存";
        task.retryable = !pendingUploadId && !task.outcomeUnknown;
        task.cancelPending = Boolean(pendingUploadId);
        task.cooldownSeconds = 0;
        task.finishedAt = Date.now();
        if (!controller) window.KVaultUploadMetrics?.finish(task, "abort");
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        if (pendingUploadId) {
          const result = await this.abortUrlChunkSession(pendingUploadId);
          task.cancelPending = false;
          if (task.uploadId !== pendingUploadId) return;
          if (result === "canceled") {
            task.uploadId = "";
            delete task.pendingUrlComplete;
            delete task.reconcileOnly;
            task.retryable = true;
          } else {
            task.phase = "failed";
            task.outcomeUnknown = task.reconcileOnly = true;
            task.message = result === "published" ? "文件已发布，请查看文件列表；已保留原任务。" : "未确认取消，已保留原任务，请核对文件列表。";
          }
        }
        this.pumpUrlQueue();
        if (this.urlActiveCount === 0) this.stopUrlTicker();
      },
      cancelAllUrlTasks() {
        const active = new Set(["queued", "connecting", "transferring", "resuming", "saving", "finalizing", "paused"]);
        for (const task of this.urlTasks) {
          if (active.has(task.phase)) this.cancelUrlTask(task);
        }
      },
      requeueUrlTask(task) {
        const keepChunkResume = Boolean(task.uploadId && task.probeMeta?.rangeChunked);
        task.phase = "queued";
        task.message = "";
        task.error = "";
        task.outcomeUnknown = false;
        task.cooldownSeconds = 0;
        if (!keepChunkResume) {
          task.receivedBytes = 0;
          task.uploadedBytes = 0;
          task.chunkIndex = 0;
          task.startedAt = 0;
        }
        task.speedBps = 0;
        task.etaSeconds = null;
        task.resumeAttempt = 0;
        task.finishedAt = 0;
        trackWorkbenchUpload(this, task, true);
      },
      retryUrlTask(task) {
        if (!task || task.cancelPending || (task.outcomeUnknown && !task.uploadId) || !this.guardUploadAllowed()) return;
        this.requeueUrlTask(task);
        this.ensureUrlTicker();
        this.pumpUrlQueue();
      },
      retryAllFailedUrlTasks() {
        if (!this.guardUploadAllowed()) return;
        let count = 0;
        for (const task of this.urlTasks) {
          if (!task.cancelPending && !task.outcomeUnknown && ["failed", "canceled", "paused"].includes(task.phase)) {
            this.requeueUrlTask(task);
            count += 1;
          }
        }
        if (count > 0) {
          this.ensureUrlTicker();
          this.pumpUrlQueue();
          this.showToast(`已重新加入 ${count} 个任务`, "success");
        }
      },
      async removeUrlTask(task) {
        if (!task || task.cancelPending) return;
        const controller = this._urlAborts?.get(task.id);
        const pendingUploadId = task.uploadId;
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        if (pendingUploadId) {
          await this.cancelUrlTask(task);
          if (task.uploadId) return;
        }
        const snapshot = workbenchSnapshot(task, true);
        if (!settledUpload.has(snapshot.status)) Object.assign(snapshot, task.singleDispatched
          ? { status: "unknown", detail: "已停止等待，请核对目标目录。" }
          : { status: "cancelled", detail: "已取消转存" });
        finishWorkbenchUpload(task, snapshot);
        this.urlTasks = this.urlTasks.filter((t) => t.id !== task.id);
        this.urlTransfer = this.urlTasks[0] || null;
        this.pumpUrlQueue();
        if (this.urlActiveCount === 0) this.stopUrlTicker();
      },
      clearFinishedUrlTasks() {
        this.urlTasks = this.urlTasks.filter((t) => t.cancelPending || t.outcomeUnknown || (t.phase !== "done" && t.phase !== "canceled"));
        this.urlTransfer = this.urlTasks[0] || null;
      },
      copyUrlTaskResult(task) {
        if (!task?.resultUrl) return;
        const text = task.resultItem ? this.formatLink(task.resultItem) : task.resultUrl;
        return this.copyLinkText(text, "已复制转存链接");
      },
      ensureUrlTicker() {
        if (this._urlTickTimer) return;
        this.urlNowTick = Date.now();
        this._urlTickTimer = setInterval(() => {
          if (this.urlActiveCount <= 0) {
            this.stopUrlTicker();
            return;
          }
          this.urlNowTick = Date.now();
        }, 1000);
      },
      stopUrlTicker() {
        if (this._urlTickTimer) {
          clearInterval(this._urlTickTimer);
          this._urlTickTimer = null;
        }
      },
      urlTaskPhaseLabel(task) {
        if (!task) return "";
        if (task.outcomeUnknown) return "转存结果待确认";
        if (task.phase === "paused") {
          return task.totalChunks
            ? `已暂停 (${task.chunkIndex}/${task.totalChunks} 片)`
            : "已暂停";
        }
        if (task.phase === "resuming") {
          if (task.cooldownSeconds > 0) {
            return `Telegram 限流等待 ${task.cooldownSeconds}s`;
          }
          return `断点续传 (${task.resumeAttempt || 1}/${task.resumeMax || 2})`;
        }
        if (task.phase === "saving" && task.chunkIndex > 0) {
          return task.totalChunks
            ? `写入分片 (${task.chunkIndex}/${task.totalChunks})`
            : `写入分片 #${task.chunkIndex}`;
        }
        if (task.phase === "transferring" && task.rangeChunked) {
          return `Range 分片传输 (${task.chunkIndex}/${task.totalChunks || "?"})`;
        }
        return {
          queued: "等待队列调度",
          connecting: "正在连接源站",
          transferring: task.telegramChunked && task.chunkIndex > 0
            ? `边拉边传 · 分片 ${task.chunkIndex}${task.totalChunks ? "/" + task.totalChunks : ""}`
            : "正在读取源文件",
          saving: "正在写入存储节点",
          finalizing: "正在合并并生成直链",
          done: "转存完成",
          failed: "转存失败",
          canceled: "已取消",
        }[task.phase] || "";
      },
      urlTaskPercent(task) {
        if (!task) return null;
        if (task.phase === "done") return 100;
        if (task.phase === "paused" && task.totalBytes > 0) {
          return Math.min(99, Math.floor((task.receivedBytes / task.totalBytes) * 100));
        }
        if (task.phase === "saving") {
          if (task.totalChunks && task.chunkIndex > 0) {
            return Math.min(98, Math.max(85, Math.floor((task.chunkIndex / task.totalChunks) * 98)));
          }
          return task.totalBytes ? 95 : null;
        }
        if (task.phase === "finalizing") return 99;
        if ((task.phase === "transferring" || task.phase === "resuming") && task.totalBytes > 0) {
          const cap = task.rangeChunked ? 98 : 94;
          return Math.min(cap, Math.floor((task.receivedBytes / task.totalBytes) * cap));
        }
        return null;
      },
      urlTaskStepIndex(task) {
        if (!task) return 0;
        switch (task.phase) {
          case "queued": return 0;
          case "connecting": return 1;
          case "transferring":
          case "resuming":
          case "paused": return 2;
          case "saving": return 3;
          case "finalizing":
          case "done": return 4;
          default: {
            if (task.receivedBytes > 0) return task.totalBytes && task.receivedBytes >= task.totalBytes ? 3 : 2;
            return 1;
          }
        }
      },
      formatTransferSpeed(bps) {
        const value = Number(bps) || 0;
        if (value <= 0) return "";
        if (value < 1024) return `${Math.round(value)} B/s`;
        if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB/s`;
        return `${(value / (1024 * 1024)).toFixed(2)} MB/s`;
      },
      formatTransferEta(seconds) {
        const sec = Math.ceil(Number(seconds) || 0);
        if (sec <= 0) return "";
        if (sec < 60) return `约 ${sec}s`;
        const min = Math.floor(sec / 60);
        const rem = sec % 60;
        return rem > 0 ? `约 ${min}分${rem}秒` : `约 ${min}分`;
      },
      urlTaskElapsedText(task) {
        if (!task || !task.startedAt) return "";
        const end = task.finishedAt || this.urlNowTick || Date.now();
        const ms = Math.max(0, end - task.startedAt);
        if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
        const sec = ms / 1000;
        if (sec < 60) return `${sec.toFixed(1)}s`;
        const min = Math.floor(sec / 60);
        const rem = Math.round(sec % 60);
        return `${min}m${String(rem).padStart(2, "0")}s`;
      },

      recordTransfer(item, status, error = "", outcomeUnknown = item.outcomeUnknown) {
        if (!this.transferRecordsAllowed || !item.transferId) return;
        const record = {
          id: item.transferId,
          name: item.name,
          size: item.size,
          lastModified: item.file.lastModified,
          mode: item.targetMode,
          folderPath: item.folderPath,
          status,
          outcomeUnknown: status === "failed" && Boolean(outcomeUnknown),
          error: String(error).slice(0, 500),
          updatedAt: Date.now(),
          uploadId: status === "failed" ? item.uploadId : null,
          chunkSize: status === "failed" ? item.chunkSize : null,
          fileId: status === "failed" ? item.fileId : null,
        };
        const saved = transfers.save(record);
        if (item.transferId === this.transferRetryId) {
          this.transferRetryRecord = saved ? transfers.read(record.id) : record;
        }
      },
      async selectTransferRetryFile(event) {
        const file = event.target.files[0];
        event.target.value = "";
        if (!file || this.transferRetryChecking || this.uploadingFiles.length || !this.transferRecordsAllowed) return;
        if (!this.guardUploadAllowed()) return;

        const record = transfers.read(this.transferRetryId);
        this.transferRetryRecord = record;
        this.transferRetryError = "";
        if (record?.status !== "failed" || record.outcomeUnknown) return;

        this.transferRetryChecking = true;
        try {
          if (file.name !== record.name || file.size !== record.size || file.lastModified !== record.lastModified) {
            this.transferRetryError = "文件与原记录不匹配，请重新选择。";
            return;
          }
          const fileId = record.uploadId ? await this.computeFileId(file) : null;
          const sampledRecord = record.fileId?.startsWith("sha256-sample-v1-");
          if (sampledRecord && fileId && fileId !== record.fileId) {
            this.transferRetryError = "文件与原记录不匹配，请重新选择。";
            return;
          }
          const maxBytes = this.effectiveUploadLimit(record.mode);
          const oversize = maxBytes && file.size > maxBytes;
          if (oversize && !(this.isAuthenticated && UploadEngine.matchesNativeS3Resume({
            uploadId: record.uploadId, mode: record.mode, fileName: record.name, size: record.size,
          }, file, fileId))) {
            this.transferRetryError = "文件大小超过原存储节点的当前上限。";
            return;
          }

          const item = this.createUploadTask(file, record.mode);
          Object.assign(item, {
            transferId: record.id,
            folderPath: record.folderPath,
            fileId,
            uploadId: sampledRecord ? record.uploadId : null,
            chunkSize: record.chunkSize,
            ...(oversize ? { reconcileOnly: true } : {}),
          });
          this.uploadingFiles.push(item);
          trackWorkbenchUpload(this, item);
          this.requestUploadScheduling();
        } finally {
          this.transferRetryChecking = false;
        }
      },

      /* ===== 文件入队 ===== */
      async processFiles(files) {
        if (this.transferRetryId || !files || !files.length) return;
        /* 兜底门禁：任何调用方（拖拽 / 粘贴 / 文件夹 / 选择）都不得绕过。
           访客被禁时直接拦下，不入队、不调度、不发请求。 */
        if (!this.guardUploadAllowed()) return;
        /* 准入校验先整批跑完（纯计算，不碰 DOM），再一次性入队。
           拆开是必须的：一旦开始 push，每插入一个任务就会连锁触发一次渲染，
           这时候再穿插「弹 toast 说某文件超限」就会变成几十次额外的重渲染。 */
        const accepted = [];
        const rejected = [];
        for (const file of files) {
          const targetMode = this.resolveStorageForFile(file.size);
          const maxBytes = this.effectiveUploadLimit(targetMode);
          if (maxBytes && file.size > maxBytes) {
            if (this.isAuthenticated && targetMode === "s3") {
              const fileId = await this.computeFileId(file);
              const saved = this.readResumeState(fileId);
              if (UploadEngine.matchesNativeS3Resume(saved, file, fileId)) {
                accepted.push({ file, targetMode, original: { fileId, uploadId: saved.uploadId, chunkSize: saved.chunkSize, reconcileOnly: true } });
                continue;
              }
            }
            rejected.push({ name: file.name, size: file.size, targetMode, maxBytes });
            continue;
          }
          accepted.push({ file, targetMode });
        }
        if (rejected.length) this.rejectedUploads = this.rejectedUploads.concat(rejected);
        if (!accepted.length) return;
        /* 一次性整批 push，不做「每帧切一片」。
           试过切片（每帧 24 个），实测反而更慢：浏览器每插入一个队列卡片就要
           做一次 style invalidation，而单次失效的成本随已有 DOM 规模上升 ——
           也就是总体呈 ~n²。切成 4 片意味着这份二次代价被付了 4 遍
           （实测 RecalcStyleDuration 从 4.4s 涨到 7.1s），首屏早出的那点收益
           远远补不回来。真正该做的是把「每次插入的边际成本」降下来，
           以及别让 100 个元素各自跑一遍 CSS 过渡检测（见模板里的 :css）。 */
        for (const entry of accepted) {
          const item = Object.assign(this.createUploadTask(entry.file, entry.targetMode), entry.original);
          this.uploadingFiles.push(item);
          trackWorkbenchUpload(this, item);
        }
        this.requestUploadScheduling();
        if (this.$nextTick) this.$nextTick(() => this.scanDeferredThumbs());
      },
      /* ===== 上传调度（唯一入口） =====
         设计要点：
         1. 并发额度是「跑完即收回的令牌」，不依赖任务对象上的状态。
            旧实现用 status === "uploading/processing" 统计在飞数量，
            而暂停会把 status 立刻改成 "paused"、额度却还没释放，
            于是暂停瞬间额度虚高，调度器会多捞任务、出现「跳着传」。
         2. 每次配置变化（并发数 / 并行开关 / 暂停 / 继续 / 新增文件）
            都会 bump 一个全局 epoch。正在跑的 worker 每轮循环都校验
            epoch，一旦过期就自行退出，由新一轮调度接管；同一时刻
            只可能有一代调度器在派发任务。
         3. 暂停 = 撤销该任务的运行令牌（runToken），并 abort 它正在飞的
            分片请求；在飞 XHR 一旦被 abort（onabort）或超时（ontimeout），
            必须换新令牌才能重新上传，避免迟到的回调污染新一轮进度。 */
      uploadResponseError(status, data, fallback, retryAfterMs = 0) {
        return UploadEngine.uploadResponseError(status, data, fallback, retryAfterMs, typeof KVault !== "undefined" ? KVault : undefined);
      },
      parseRetryAfterMs(headerVal, maxMs = 3600000) {
        return UploadEngine.parseRetryAfterMs(headerVal, maxMs, () => Date.now());
      },
      isRateLimitError(err) { return UploadEngine.isRateLimitError(err); },
      formatRetryReason(err) { return UploadEngine.formatRetryReason(err); },
      describeChunkFailure(err) { return UploadEngine.describeChunkFailure(err); },
      isUploadExpiredError(err) { return UploadEngine.isUploadExpiredError(err); },
      isTransientUploadError(err) { return UploadEngine.isTransientUploadError(err); },
      computeRetryDelay(attempt, baseMs = 500, maxMs = 15000, retryAfterMs = 0) {
        return UploadEngine.computeRetryDelay(attempt, baseMs, maxMs, retryAfterMs);
      },
      async waitForOnlineWhileRunning(item, token, err) {
        if (err.status || !(err.networkError || err.isTimeout) || navigator.onLine !== false) return false;
        item.statusText = "上传连接中断，等待网络恢复...";
        item.statusTone = "warn";
        /* 浏览器的离线状态可能滞后。等待 online，同时定期用原请求确认连接。 */
        const probeAt = Date.now() + 10000;
        await new Promise((resolve) => {
          const finish = () => {
            clearInterval(timer);
            window.removeEventListener("online", finish);
            resolve();
          };
          const timer = setInterval(() => {
            if (
              this.schedulerDisposed || item.want !== "run" || item.runToken !== token
              || item.cancelRequested || navigator.onLine !== false || Date.now() >= probeAt
            ) {
              finish();
            }
          }, 200);
          window.addEventListener("online", finish, { once: true });
        });
        this.assertTaskRunning(item, token);
        return true;
      },
      isBlockingError(err) {
        if (!err) return false;
        if (err.code === "TG_RATE_LIMITED") return false;
        return ([401, 403, 413, 429].includes(err.status)
          || err.requireLogin || String(err.code || "").startsWith("GUEST_"));
      },
      recordUploadAccessError(err) {
        const guestDisabled = ["GUEST_UPLOAD_DISABLED", "GUEST_UPLOAD_FORBIDDEN"].includes(err?.code);
        if (err?.status !== 401 && !guestDisabled) return "";
        const sessionExpired = this.authRequired && (this.isAuthenticated || this.uploadAccessMessage.startsWith("登录已失效"));
        this.isAuthenticated = this.transferRecordsAllowed = false;
        window.KVaultTransferCenter?.setHistoryEnabled(false);
        this.guestBlocked = true;
        this.uploadAccessMessage = sessionExpired ? "登录已失效，请重新登录后上传"
          : this.authRequired ? "访客上传已关闭，请登录后上传" : "访客上传已关闭";
        return this.uploadAccessMessage;
      },
      isRetirableError(err) {
        const msg = String((err && err.message) || "");
        return msg === "__ABORTED__" || msg === "网络请求超时" || err?.isTimeout === true;
      },
      /* ===== 缩略图按需补建 =====
         见 createUploadTask：大批量入队时预览图不再即时创建，而是先留占位。
         这里用 IntersectionObserver 盯着所有占位节点，卡片滚到视口附近时才真正
         生成 objectURL。挂着的 blob 数与 <img> 解码量因此收敛到「屏幕上看得见的
         那十几个」，而不是队列长度（拖 100 张图时差别是两个数量级）。
         扫描只在列表变化后跑一次（见 processFiles），不做轮询；某节点一旦有了预览
         就会被 Vue 换成 <img> 分支，旧节点连同它的观察关系一并消失。 */
      ensureThumbObserver() {
        if (this._thumbIO !== undefined) return this._thumbIO;
        if (typeof IntersectionObserver === "undefined") { this._thumbIO = null; return null; }
        this._thumbIO = new IntersectionObserver((entries) => {
          const hits = [];
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            this._thumbIO.unobserve(en.target);
            const uid = en.target.getAttribute("data-task-uid");
            if (uid) hits.push(uid);
          }
          if (hits.length) this.hydrateThumbs(hits);
        }, { rootMargin: "260px 0px", threshold: 0 });
        return this._thumbIO;
      },
      scanDeferredThumbs() {
        const io = this.ensureThumbObserver();
        if (!io) return;
        const nodes = document.querySelectorAll(".task__thumb[data-task-uid]");
        for (const el of nodes) {
          if (el.dataset.thumbBound === "1") continue;
          el.dataset.thumbBound = "1";
          io.observe(el);
        }
      },
      hydrateThumbs(uids) {
        if (!uids || !uids.length) return;
        /* 一次建索引，避免对每个命中都 find 一遍整个队列 */
        const index = new Map();
        for (const item of this.uploadingFiles) index.set(item.uid, item);
        for (const uid of uids) {
          const item = index.get(uid);
          if (!item || item.preview || !item.previewDeferred || !item.file) continue;
          item.previewDeferred = false;
          item.preview = URL.createObjectURL(item.file);
        }
      },
      releaseTaskThumb(item) {
        if (item && item.preview) { try { URL.revokeObjectURL(item.preview); } catch (_) {} }
      },
      createUploadTask(file, targetMode) {
        /* 缩略图不再「入队即建」。
           每个 objectURL 都强引用着 File，同时 <img> 还要解码一遍位图：
           一次拖 100 张图，就等于瞬间挂 100 个 blob + 解码 100 张位图，
           首帧渲染直接卡死数秒，这也是「拖进去之后 UI 消失」的主要元凶之一。
           策略：队列短（< TASK_PREVIEW_BUDGET）时照旧即时给图，保证日常几个文件
           的观感；队列一长就只留占位图标，等卡片滚到视口边再由 Observer 补建。 */
        const canThumb = !!(file.type && file.type.startsWith("image/"));
        const inlinePreview = canThumb && this.uploadingFiles.length < TASK_PREVIEW_BUDGET;
        return {
          uid: `u${Date.now().toString(36)}${(this.uploadTaskSeq = (this.uploadTaskSeq || 0) + 1).toString(36)}`,
          transferId: this.transferRecordsAllowed && transfers
            ? (globalThis.crypto?.randomUUID?.() || `tx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)
            : null,
          name: file.name, size: file.size, file: file, targetMode, folderPath: this.folderPath,
          metricsQueuedAt: performance.now(),
          status: "waiting", statusText: "等待中", statusTone: "", statusHint: "", speed: "", uploadedBytes: 0,
          preview: inlinePreview ? URL.createObjectURL(file) : null,
          /* 「是图但还没给 URL」的任务，由 scanDeferredThumbs 在滚进视口时补上 */
          previewDeferred: canThumb && !inlinePreview,
          progress: 0, error: null, outcomeUnknown: false,
          uploadId: null, chunkDone: [], fileId: null,
          /* 业务意图：用户想暂停 -> want !== "run"；想继续/重试 -> want === "run" */
          want: "run",
          /* 运行令牌：worker 派发前写入，暂停/重试校验并作废 */
          runToken: 0,
          xhr: null,
          activeXhrs: null,
          abortControllers: null,
          cancelRequested: false,
        };
      },

      /* 令牌失效：作废令牌 + 真正中断全部在飞请求（所有并发 XHR + fetch AbortController）+ 清空速度显示。
         必须全部 abort，否则并发分片里的其余 5 路 XHR 会继续在后台空传占满带宽，
         或者 Promise 永不 settle 导致该任务永久占住并发名额。 */
      invalidateTaskRun(item) {
        if (!item) return;
        item.runToken = (item.runToken || 0) + 1;
        const xhr = item.xhr;
        item.xhr = null;
        item.speed = "";
        if (item.activeXhrs && item.activeXhrs.size) {
          const xhrs = Array.from(item.activeXhrs);
          item.activeXhrs.clear();
          for (const x of xhrs) {
            if (x && typeof x.abort === "function") {
              try { x.abort(); } catch (_) {}
            }
          }
        } else if (xhr && typeof xhr.abort === "function") {
          try { xhr.abort(); } catch (_) {}
        }
        if (item.abortControllers && item.abortControllers.size) {
          const ctrls = Array.from(item.abortControllers);
          item.abortControllers.clear();
          for (const c of ctrls) {
            if (c && typeof c.abort === "function") {
              try { c.abort(); } catch (_) {}
            }
          }
        }
      },

      requestUploadScheduling() {
        if (this.schedulerDisposed) return;
        if (this.$nextTick) this.$nextTick(() => this.dispatchUploads());
        else this.dispatchUploads();
      },
      restartUploadNow() { this.dispatchUploads(); },
      dispatchUploads() {
        if (this.schedulerDisposed || this.uploadDrainTimer) return;
        this.uploadDrainTimer = setTimeout(() => {
          this.uploadDrainTimer = null;
          this.drainUploadScheduler();
        }, 0);
      },
      drainUploadScheduler() {
        if (!this._pumpFileTasks) {
          this._pumpFileTasks = UploadEngine.createTaskScheduler(active => this.pickNextUploadTask(active),
            item => this.runFileTask(item));
        }
        return this._pumpFileTasks();
      },
      pickNextUploadTask(active) {
        if (this.schedulerDisposed) return null;
        const lightLimit = this.concurrencyForPool("light"), heavyLimit = this.concurrencyForPool("heavy");
        // Serial mode shares one slot. Parallel mode retains the page-wide two-file cap.
        if (active.size >= Math.max(lightLimit, heavyLimit)) return null;
        let light = 0;
        for (const item of active) if (this.isTelegramTask(item)) light++;
        const heavy = active.size - light;
        const eligible = item => !active.has(item) && item.want === "run" && !item.cancelRequested &&
          !item.autoRetryExhausted && (item.status === "waiting" || item.status === "error");
        if (light < lightLimit) {
          const telegram = this.uploadingFiles.find(item => this.isTelegramTask(item) && eligible(item));
          if (telegram) return telegram;
        }
        return heavy < heavyLimit && this.uploadingFiles.find(item => !this.isTelegramTask(item) && eligible(item));
      },
      async runFileTask(item) {
        item.inFlight = true;
        item.runToken = (item.runToken || 0) + 1;
        const token = item.runToken;
        try {
          const run = async (locked) => {
            this.assertTaskRunning(item, token);
            if (!locked) {
              const message = "另一个页面正在处理此文件，请稍后再试。";
              item.status = "error";
              item.statusText = message;
              item.error = message;
              item.autoRetryExhausted = true;
              return;
            }
            if (item.transferId && transfers.read(item.transferId)?.status === "success") {
              this.finishUploadTask(item);
              return;
            }
            item.status = "uploading";
            item.statusText = "上传中";
            item.statusTone = "";
            item.statusHint = "";
            item.error = null;
            try {
              window.KVaultUploadMetrics?.start(item, "file");
              await this.uploadOne(item, token);
              window.KVaultUploadMetrics?.finish(item, "complete");
              this.finishUploadTask(item);
              this.recordTransfer(item, "success");
            } catch (err) {
              this.handleUploadError(item, err, token);
              if (item.runToken === token && (item.status === "blocked" ||
                  (item.status === "error" && item.autoRetryExhausted))) {
                window.KVaultUploadMetrics?.finish(item, item.outcomeUnknown ? "unknown" : "failed");
                this.recordTransfer(item, "failed", item.error);
              }
            }
          };
          if (item.transferId) await transfers.withLock(item.transferId, run);
          else await run(true);
        } catch (err) {
          this.handleUploadError(item, err, token);
        } finally {
          item.inFlight = false;
          item.xhr = null;
        }
      },
      finishUploadTask(item) {
        /* 终态前必须丢掉还没落地的进度 patch：那是一次比当前 round 更早的采样，
           迟到落地会把刚写到 100% 的进度条又拽回 99。 */
        dropQueueView(item);
        item.status = "success";
        item.statusText = "已完成";
        item.statusTone = "";
        item.statusHint = "";
        item.progress = 100;
        item.uploadedBytes = item.size;
        item.speed = "";
        item.error = null;
        this.scheduleQueueCleanup();
      },
      handleUploadError(item, err, token) {
        const message = String(err?.message || "上传失败");
        const msg = Number.isInteger(err?.chunkIndex)
          ? `第 ${err.chunkIndex + 1} 片 · ${this.describeChunkFailure(err)}：${message}`
          : message;
        /* 同上：任务进入终态 / 暂停态，未落地的采样不再有意义 */
        dropQueueView(item);
        item.speed = "";
        item.statusTone = "";
        item.statusHint = "";
        /* 令牌已作废 = 这是被暂停/重试作废的旧请求，交给最新意图决定，不覆盖状态 */
        if (item.runToken !== token) return;
        if (item.want !== "run") { this.markTaskPaused(item); return; }
        /* 鉴权 / 配额类终态：标记为 blocked 并终止该任务的重试意图，
           同时引导登录。绝不进入 retryAllFailed / 续传的可重试路径。 */
        if (this.isBlockingError(err)) {
          item.want = "stop";
          item.status = "blocked";
          const accessMessage = this.recordUploadAccessError(err);
          item.requiresLogin = this.authRequired && Boolean(accessMessage || err?.code === "GUEST_LIMIT_UNAVAILABLE");
          item.statusText = err?.code === "GUEST_DAILY_LIMIT_REACHED" ? "今日额度已用完" : item.requiresLogin ? "需要登录" : "上传受限";
          item.error = accessMessage || msg;
          this.showToast(item.error, "error");
          return;
        }
        // A bulk action must not resend a potentially committed upload.
        if (UploadEngine.isUnknownResult(err)) {
          item.outcomeUnknown = true;
          item.autoRetryExhausted = true;
          item.status = "error";
          item.statusText = "上传结果待确认";
          item.error = msg;
          return;
        }
        /* 超长频控（> 5 分钟）不在页面空等，保留断点供后续续传。 */
        if (err?.longCooldown) {
          item.autoRetryExhausted = true;
          item.status = "error";
          item.statusTone = "warn";
          const sec = Math.max(301, Math.ceil((Number(err.retryAfterMs) || 301000) / 1000));
          const mins = Math.max(5, Math.ceil(sec / 60));
          item.statusText = item.uploadId ? "Telegram 长时间频控，已保存断点" : "Telegram 长时间频控";
          item.statusHint = `需等待约 ${mins} 分钟，已完成分片已保留，请稍后点击续传`;
          if (!item.uploadId) item.statusHint = `请在约 ${mins} 分钟后重试`;
          item.error = item.statusHint;
          this.showToast(item.error, "warn");
          return;
        }
        /* 自动重试预算：用尽后不再被调度器自动重派（canRun 会跳过），
           但 status 仍是 error 且 want 仍是 run —— 手动重试 / 重试全部失败
           依然能把它捡起来（那两个入口会清 autoRetryExhausted）。
           注意不能用 want = "stop" 来停：那样会被 retryAllFailed 的过滤条件排掉。 */
        item.autoRetries = (item.autoRetries || 0) + 1;
        const exhausted = err?.chunkRetryExhausted || item.autoRetries > AUTO_RETRY_BUDGET;
        if (exhausted) item.autoRetryExhausted = true;
        if (this.isRetirableError(err)) {
          /* 用户并没有想停，却收到超时/中断：算失败，可续传 */
          item.status = "error";
          item.statusText = exhausted ? "上传超时，请手动续传" : "上传超时，可续传";
          item.error = msg;
          return;
        }
        item.status = "error";
        item.statusText = "上传失败";
        item.error = msg;
      },
      markTaskPaused(item) {
        this.invalidateTaskRun(item);
        dropQueueView(item);
        item.status = "paused";
        item.statusText = "已暂停";
        item.statusTone = "";
        item.statusHint = "";
        item.error = null;
        /* 顺手清掉速率：速率行（.task__subline）是按 speed 的有无来收起的。
           之前只依赖 abort 回调里的 handleUploadError 去清，
           一旦 abort 回调没来（请求已收尾），速率行就会僵在展开态。 */
        item.speed = "";
        const checkpoint = fileUploader.pausedChunkCheckpoint(item, item.targetMode || this.storageMode);
        if (checkpoint) this.writeResumeState(item.fileId, checkpoint);
      },
      scheduleQueueCleanup() {
        if (this.queueCleanupTimer) return;
        this.queueCleanupTimer = setTimeout(async () => {
          this.queueCleanupTimer = null;
          /* 对象 URL 回收与待写 patch 的丢弃维持原语义（对全部任务执行）：
             这部分是纯 JS，开销与任务数线性但很小，不值得为此分帧。 */
          for (const f of this.uploadingFiles) {
            if (f.preview) { try { URL.revokeObjectURL(f.preview); } catch (_) {} }
            dropQueueView(f);
          }
          /* 完成高峰：一批任务同时进入 success，一次性 filter 会在同一帧里
             卸掉几十个 .task（实测该阶段 17.5fps、97% 帧超时）。
             改成每帧摘一批，把 DOM 卸载与 style/layout 重算摊到多帧。 */
          await this.removeUploadingFilesWhere((f) => f.status === "success");
        }, 2500);
      },
      /* 分批摘除队列任务：每帧最多摘 chunk 个，摘除前先对命中项调用 beforeRemove。
         某帧没摘满即视为已摘干净 —— 这样无需在让出期间反复全量扫描，
         也让出期间新进的任务能在下一轮被扫到。 */
      async removeUploadingFilesWhere(predicate, beforeRemove, chunk = BATCH_YIELD_CHUNK) {
        for (;;) {
          let removed = 0;
          for (let i = this.uploadingFiles.length - 1; i >= 0 && removed < chunk; i--) {
            const f = this.uploadingFiles[i];
            if (!predicate(f)) continue;
            if (beforeRemove) beforeRemove(f);
            removedWorkbenchFile(f);
            this.uploadingFiles.splice(i, 1);
            removed++;
          }
          if (removed < chunk) return;
          await yieldToBrowser();
        }
      },
      measureUploadRetry(task, cooldown, wait) {
        return this.measureUpload(task, "retryWaitMs", () =>
          cooldown ? this.measureUpload(task, "cooldownMs", wait) : wait());
      },
      measureUpload(task, field, run) {
        const metrics = window.KVaultUploadMetrics;
        return metrics ? metrics.measure(task, field, run) : run();
      },
      buildFileUploadContext(item, token, onComplete) {
        const mode = item.targetMode || this.storageMode;
        const limit = this.getUploadLimit(mode);
        return {
          item,
          mode,
          folderPath: item.folderPath ?? this.folderPath,
          shareOptions: this.buildShareOptions(),
          limit,
          directThreshold: this.uploadConfig.smallFileThreshold || limit.directThreshold || 20 * 1024 * 1024,
          strictNoReplay: false,
          disableResumeLookup: Boolean(this.transferRetryId),
          endpoint: action => this.fileUploadEndpoint(action),
          isActive: () => item.runToken === token,
          assertActive: () => this.assertTaskRunning(item, token),
          withSlot: (slotMode, send, bytes, adaptiveR2) => this.withFileUploadSlot(slotMode, item, token, send, bytes, adaptiveR2),
          sendXhr: (url, body, onProgress, timeoutMs, contentType, sha256, ticket, headers) =>
            this.xhrUpload(url, body, onProgress, timeoutMs, item, contentType, sha256, ticket, headers),
          fetchControl: (url, options, timeoutMs) => this.fetchWithAbort(item, token, url, options, timeoutMs),
          hashBlob: blob => this.hashFileBlob(blob),
          computeFileId: file => this.computeFileId(file),
          resolveChunkSize: (m, size) => this.resolveChunkSizeForMode(m, size),
          readResume: id => this.readResumeState(id),
          writeResume: (id, state) => this.writeResumeState(id, state),
          clearResume: id => this.clearResumeState(id),
          computeDelay: (attempt, baseMs, maxMs, retryAfterMs) => this.computeRetryDelay(attempt, baseMs, maxMs, retryAfterMs),
          waitForOnline: err => this.waitForOnlineWhileRunning(item, token, err),
          sleep: ms => this.sleepWhileRunning(item, ms, token),
          sleepCountdown: (ms, onTick) => this.sleepWithCountdown(item, ms, token, onTick),
          measure: (field, run) => this.measureUpload(item, field, run),
          measureRetry: (cooldown, waitFn) => this.measureUploadRetry(item, cooldown, waitFn),
          onStatus: (text, tone, hint) => {
            if (item.runToken !== token) return;
            if (text !== undefined) item.statusText = text;
            if (tone !== undefined) item.statusTone = tone;
            if (hint !== undefined) item.statusHint = hint;
          },
          onProgress: (bytes, speedBps) => {
            const patch = { uploadedBytes: bytes, progress: UploadEngine.computeProgressPercent(bytes, item.size) };
            if (speedBps !== undefined) patch.speed = this.formatSpeed(speedBps);
            setQueueView(item, patch);
          },
          onPartProgress: bytes => setQueueView(item, {
            uploadedBytes: bytes,
            progress: UploadEngine.computeProgressPercent(bytes, item.file.size),
          }),
          onPartSpeed: (bps, remaining) => setQueueView(item, { speed: this.formatSpeedWithEta(bps, remaining) }),
          onClearSpeed: () => setQueueView(item, { speed: "" }),
          onResetProgress: () => setQueueView(item, { uploadedBytes: 0, progress: 0, speed: "" }),
          onFreshSession: () => { item.progress = 0; item.uploadedBytes = 0; },
          onBeforeParts: () => dropQueueView(item),
          onCheckpoint: bytes => {
            item.uploadedBytes = bytes;
            item.progress = UploadEngine.computeProgressPercent(bytes, item.file.size);
          },
          onEnteringComplete: (bytes, statusText, statusHint) => {
            dropQueueView(item);
            item.status = "processing";
            item.statusText = statusText;
            item.statusTone = "info";
            item.statusHint = statusHint;
            item.speed = "";
            item.uploadedBytes = bytes;
            item.progress = UploadEngine.computeProgressPercent(bytes, item.file.size);
          },
          onComplete,
        };
      },
      uploadOne(item, token) {
        return fileUploader.uploadFile(this.buildFileUploadContext(item, token,
          (result, task, mode, protocol) => this.acceptFileUpload(task, result, mode, protocol)));
      },
      /* ===== 缩略图提交 =====
         上传成功后，用浏览器把原图压成一张小图，再单独 PUT 给后端
         （为什么不是随上传表单一起提交：直传与分片是两条独立落库路径，
         只有「拿到 fileKey 后再传一次」能让它们共用同一段代码）。
         纯增强：刻意不 await、不把异常抛给调用方 —— 失败只是这次没有缩略图，
         列表里会 302 回原图，绝不能因此影响上传本身的成败。 */
      async submitThumbnail(file, src) {
        try {
          const KV = window.KVault;
          if (!KV || typeof KV.makeThumbnail !== "function") return;
          const key = String(src || "").replace(/^\/?file\//, "");
          if (!file || !key) return;
          const thumb = await KV.makeThumbnail(file);
          if (!thumb || !thumb.blob) return;
          const res = await fetch(`${this.baseURL}/api/thumb/${encodeURIComponent(key)}`, {
            method: "PUT",
            headers: { "Content-Type": thumb.type || "image/webp" },
            body: thumb.blob,
            credentials: "include",
          });
          if (!res.ok) console.warn("thumbnail upload skipped:", res.status);
        } catch (error) {
          console.warn("thumbnail upload failed:", error && error.message);
        }
      },
      startTelegramPart(task, pacing) {
        UploadEngine.startTelegramPart(task, pacing, window.KVaultUploadMetrics, () => performance.now());
      },
      noteTelegramReceipt(pacing, receipt) {
        UploadEngine.noteTelegramReceipt(pacing, receipt, () => performance.now());
      },
      prepareTelegramSend(part, signal, onWait, task, pacing) {
        return UploadEngine.prepareTelegramSend(part, {
          endpoint: this.fileUploadEndpoint("prepare"),
          signal,
          onWait,
          task,
          pacing,
          doc: typeof document !== "undefined" ? document : undefined,
          fetcher: (...args) => fetch(...args),
          perfNow: () => performance.now(),
          dateNow: () => Date.now(),
          metrics: window.KVaultUploadMetrics,
          measure: (field, run) => this.measureUpload(task, field, run),
          sleep: (ms, sig, tick) => this.sleepUrlWait(ms, sig, tick),
          kvault: typeof KVault !== "undefined" ? KVault : undefined,
        });
      },
      /* 任务已不该继续跑时立刻中断当前调用栈 */
      assertTaskRunning(item, token) {
        if (this.schedulerDisposed) throw new Error("__ABORTED__");
        if (item.cancelRequested) throw new Error("__ABORTED__");
        if (item.want !== "run") throw new Error("__ABORTED__");
        if (item.runToken !== token) throw new Error("__ABORTED__");
      },
      /* 可中断的退避等待：暂停/重试时立即结束等待，不再空耗 */
      sleepWhileRunning(item, ms, token) {
        return new Promise((resolve) => {
          const step = 120;
          let waited = 0;
          const timer = setInterval(() => {
            waited += step;
            if (this.schedulerDisposed || item.want !== "run" || item.runToken !== token || item.cancelRequested || waited >= ms) {
              clearInterval(timer);
              resolve();
            }
          }, Math.min(step, Math.max(1, ms)));
        });
      },
      /* 带逐秒倒计时回调的可中断等待：用于 429 频控冷静期与故障重试退避展示 */
      sleepWithCountdown(item, ms, token, onTick) {
        const totalMs = Math.max(0, Number(ms) || 0);
        if (totalMs <= 0) return Promise.resolve();
        const deadline = Date.now() + totalMs;
        let lastSec = Math.max(1, Math.ceil(totalMs / 1000));
        if (typeof onTick === "function") onTick(lastSec);
        return new Promise((resolve) => {
          const step = 120;
          const timer = setInterval(() => {
            const remain = deadline - Date.now();
            if (this.schedulerDisposed || item.want !== "run" || item.runToken !== token || item.cancelRequested || remain <= 0) {
              clearInterval(timer);
              resolve();
              return;
            }
            const sec = Math.max(1, Math.ceil(remain / 1000));
            if (sec !== lastSec) {
              lastSec = sec;
              if (typeof onTick === "function") onTick(sec);
            }
          }, Math.min(step, Math.max(1, totalMs)));
        });
      },
      acceptFileUpload(item, result, mode, protocol) {
        if (!result?.src) throw new Error("上传未返回文件地址");
        let chunkedPart;
        if (protocol === "chunked") {
          if (mode === "telegram" && item.chunkSize > 0 && item.size > item.chunkSize) {
            chunkedPart = { chunkSize: item.chunkSize, totalChunks: Math.ceil(item.size / item.chunkSize) };
          }
          item.virtualChunk = chunkedPart || null;
          this.clearResumeState(item.fileId);
          fileUploader.endChunkSession(item);
          item.uploadedBytes = item.size;
        }
        const uploadedObj = { name: item.name, fileName: item.name, url: `${this.baseURL}${result.src}`, size: item.size, selected: false };
        if (chunkedPart) {
          uploadedObj.chunked = true;
          uploadedObj.chunkSize = chunkedPart.chunkSize;
          uploadedObj.totalChunks = chunkedPart.totalChunks;
        }
        this.applyShareResult(uploadedObj, result);
        this.uploadedFiles.unshift(uploadedObj);
        this.addToHistory(uploadedObj, mode, item.folderPath);
        this.submitThumbnail(item.file, result.src);
      },
      /* ===== 暂停 / 继续 / 重试（统一走意图 + 令牌 + 重调度） ===== */
      async retryUpload(file, fromScratch = false) {
        if (!file || file.status === "blocked" || file.cancelPending || (file.outcomeUnknown && !file.uploadId)) return;
        if (!this.guardUploadAllowed()) return;
        if (file.pendingComplete || file.reconcileOnly) fromScratch = false;
        if (fromScratch && file.uploadId) {
          file.want = "pause";
          this.invalidateTaskRun(file);
          if (!await this.confirmFileCancel(file)) return;
        }
        file.outcomeUnknown = false;
        file.targetMode = file.targetMode || this.resolveStorageForFile(file.size);
        file.status = "waiting";
        file.statusText = fromScratch ? "重新上传" : "等待续传";
        file.statusTone = "";
        file.statusHint = "";
        file.speed = "";
        file.error = null;
        file.want = "run";
        file.autoRetries = 0;
        file.autoRetryExhausted = false;
        /* 作废上一轮令牌，旧的在飞请求即便晚到也不会再写状态 */
        this.invalidateTaskRun(file);
        if (fromScratch) {
          window.KVaultUploadMetrics?.finish(file, "abort");
          fileUploader.endChunkSession(file, { forRestart: true });
          file.progress = 0;
          file.uploadedBytes = 0;
          this.clearResumeState(file.fileId);
        } else if (file.chunkDone && file.chunkDone.length) {
          file.statusText = `续传（已完成 ${file.chunkDone.length} 个分片）`;
        }
        trackWorkbenchUpload(this, file);
        this.restartUploadNow();
      },
      async retryAllFailed() {
        /* blocked 任务（访客被拒 / 登录失效）不参与批量续传，否则又会形成循环 */
        const failed = this.uploadingFiles.filter((f) => f.status === "error" && f.want !== "stop" && !f.outcomeUnknown);
        if (!failed.length) return;
        if (!this.guardUploadAllowed()) return;
        const endBatch = beginBatchOp(failed.length);
        try {
          await forEachChunked(failed, (f) => {
            f.targetMode = f.targetMode || this.resolveStorageForFile(f.size);
            f.status = "waiting";
            f.statusText = f.chunkDone && f.chunkDone.length ? `续传（已完成 ${f.chunkDone.length} 个分片）` : "等待续传";
            f.statusTone = "";
            f.statusHint = "";
            f.error = null;
            f.want = "run";
            f.autoRetries = 0;
            f.autoRetryExhausted = false;
            this.invalidateTaskRun(f);
            trackWorkbenchUpload(this, f);
          });
          this.restartUploadNow();
        } finally { endBatch(); }
      },
      pauseUpload(file) {
        if (!file || file.status === "paused") return;
        /* 先落意图，再作废令牌并 abort 在飞请求；顺序不能反，
           否则 abort 引发的 onabort 回调会先于意图写入而误判成网络失败。 */
        file.want = "pause";
        this.markTaskPaused(file);
        this.requestUploadScheduling();
      },
      resumeUpload(file) {
        if (!file) return;
        if (file.status === "success" || file.cancelRequested) return;
        file.want = "run";
        file.error = null;
        file.status = "waiting";
        file.statusTone = "";
        file.statusHint = "";
        file.autoRetries = 0;
        file.autoRetryExhausted = false;
        file.statusText = file.chunkDone && file.chunkDone.length ? `续传（已完成 ${file.chunkDone.length} 个分片）` : "等待续传";
        this.invalidateTaskRun(file);
        this.restartUploadNow();
      },
      async pauseAllUploads() {
        const targets = this.uploadingFiles.filter((f) => ["uploading", "processing", "waiting"].includes(f.status) || (f.status === "error" && !f.outcomeUnknown));
        if (!targets.length) return;
        /* 每个目标都要作废令牌并 abort 在飞 XHR，几十个同步做会占住主线程
           （实测 50+ 任务单块 1.8s）。分帧让出，期间主线程仍能响应输入。 */
        const endBatch = beginBatchOp(targets.length);
        try {
          await forEachChunked(targets, (f) => { f.want = "pause"; this.markTaskPaused(f); });
          this.requestUploadScheduling();
        } finally { endBatch(); }
      },
      async resumeAllUploads() {
        const targets = this.uploadingFiles.filter((f) => f.status === "paused" && !f.cancelRequested);
        if (!targets.length) return;
        const endBatch = beginBatchOp(targets.length);
        try {
          await forEachChunked(targets, (f) => {
            f.want = "run";
            f.error = null;
            f.status = "waiting";
            f.statusTone = "";
            f.statusHint = "";
            f.autoRetries = 0;
            f.autoRetryExhausted = false;
            f.statusText = f.chunkDone && f.chunkDone.length ? `续传（已完成 ${f.chunkDone.length} 个分片）` : "等待续传";
            this.invalidateTaskRun(f);
          });
          this.restartUploadNow();
        } finally { endBatch(); }
      },
      abortServerUpload(uploadId) {
        return this.abortUrlChunkSession(uploadId);
      },
      async confirmFileCancel(file) {
        if (!file.uploadId) return true;
        if (file.cancelPending) return false;
        file.cancelPending = true;
        const original = file.uploadId;
        let result;
        try { result = await this.abortServerUpload(original); }
        catch { result = "unknown"; }
        finally { file.cancelPending = false; }
        if (file.uploadId !== original) return false;
        if (result === "canceled") return true;
        file.cancelRequested = false;
        file.want = "pause";
        file.reconcileOnly = file.outcomeUnknown = file.autoRetryExhausted = true;
        file.status = "error";
        file.statusText = result === "published" ? "文件已发布，请核对文件列表" : "取消结果待确认";
        file.error = "已保留原上传断点，请先核对文件列表。";
        // Preserve even a zero-receipt task if cancellation was inconclusive.
        this.writeResumeState(file.fileId, { ...(this.readResumeState(file.fileId) || {}),
          uploadId: original, chunkSize: file.chunkSize, size: file.size, fileName: file.name, mode: file.targetMode || this.storageMode,
          reconcileOnly: true, ...(file.pendingComplete ? { pendingComplete: file.pendingComplete } : {}) });
        return false;
      },
      async clearUploadQueue() {
        const all = this.uploadingFiles.slice();
        /* 先把「取消意图」一次性同步落地：调度器的 canRun 依赖 cancelRequested / want，
           这样后面即使分帧摘除，也不会有任务在让出间隙被重新派发出去。 */
        for (const f of all) { f.cancelRequested = true; f.want = "pause"; }
        const endBatch = beginBatchOp(all.length);
        try {
          /* abort 在飞 XHR 是这里最贵的一步，分帧执行避免一次性占满主线程。
             同时通知服务端终止未完成的分片会话并清理本地断点，防止 R2 孤儿分片泄漏。 */
          const outstanding = [];
          const removable = new Set();
          await forEachChunked(all, (f) => {
            this.invalidateTaskRun(f);
            if (f.status !== "success") {
              window.KVaultUploadMetrics?.finish(f, "abort");
              if (f.uploadId) { outstanding.push(f); return; }
              if (f.fileId) this.clearResumeState(f.fileId);
            }
            removable.add(f);
            this.releaseTaskThumb(f);
            dropQueueView(f);
          });
          const pending = outstanding.values();
          const drain = async () => {
            for (const f of pending) if (await this.confirmFileCancel(f)) {
              this.clearResumeState(f.fileId);
              this.releaseTaskThumb(f);
              dropQueueView(f);
              removable.add(f);
            }
          };
          await Promise.all([drain(), drain()]);
          if (this.queueCleanupTimer) { clearTimeout(this.queueCleanupTimer); this.queueCleanupTimer = null; }
          /* 分批摘除而不是直接赋空数组：一帧内清空几十行会在单帧里做几十次 DOM 卸载。 */
          await this.removeUploadingFilesWhere(f => removable.has(f));
          this.requestUploadScheduling();
        } finally { endBatch(); }
      },
      async cancelUpload(file) {
        file.cancelRequested = true;
        file.want = "pause";
        this.invalidateTaskRun(file);
        window.KVaultUploadMetrics?.finish(file, "abort");
        if (!await this.confirmFileCancel(file)) return;
        if (file.fileId) this.clearResumeState(file.fileId);
        this.releaseTaskThumb(file);
        dropQueueView(file);
        removedWorkbenchFile(file);
        this.uploadingFiles = this.uploadingFiles.filter((f) => f !== file);
        this.requestUploadScheduling();
      },
      ...shareMethods,
      ...dialog.links,
      ...shareDomain.batch,
      /* ===== 下载 ===== */
      isDownloading(item) {
        return this.downloadProgress.active && this.downloadProgress.url === this.getCleanFileUrl(item);
      },
      downloadRequest(file) {
        const url = this.getCleanFileUrl(file);
        const fileName = this.getDisplayName(file);
        return {
          url, fileName, file, source: "home", maxConcurrency: 3, trackTransfer: this.isAuthenticated === true,
          notify: (message, type, options) => this.showToast(message, type, options),
          onMissing: () => this.markHistoryAsMissing(url),
          onPrepare: (size) => {
            this.downloadProgress = { active: true, url, fileName, loaded: 0, total: size, speed: "", cancel: null };
          },
          onJob: (job) => { this.downloadProgress.cancel = job.cancel; },
          onProgress: (p) => {
            const loaded = p.loaded || 0;
            const total = p.total || this.downloadProgress.total || 0;
            this.downloadProgress.loaded = loaded;
            this.downloadProgress.total = total;
            this.downloadProgress.speed = p.status === "cooldown" && p.cooldownSec > 0
              ? `频控等待 ${this.formatCountdownSec(p.cooldownSec)}`
              : p.speedBps > 0 ? this.formatSpeedWithEta(p.speedBps, Math.max(0, total - loaded)) : "";
          },
          onSettled: () => {
            this.downloadProgress.active = false;
            this.downloadProgress.speed = "";
            this.downloadProgress.cancel = null;
          },
        };
      },
      downloadFile(file) {
        if (!file || this.downloadProgress.active) return;
        return KVault.scheduleDownload(this.downloadRequest(file));
      },
      openPreview(file, source, siblings = this.uploadedFiles) {
        const files = siblings.includes(file) ? siblings : [file];
        KVaultQuickLook.open(files, files.indexOf(file), source, item => {
          const url = this.getCleanFileUrl(item);
          const name = this.getDisplayName(item);
          return {
            key: url, url, name, size: item.metadata?.fileSize || item.size,
            nativeImage: true,
            copyUrl: url,
            download: () => this.downloadFile(item),
          };
        });
      },

      /* ===== 历史管理 ===== */
      ...historyMethods,
      /* 一次降级：缩略图失败先退回原图；原图也失败才隐藏图片、退到文件图标。 */
      handleThumbError(e, item) {
        if (item && !item._thumbFallback) {
          item._thumbFallback = true;
          e.target.src = this.getCleanFileUrl(item);
          return;
        }
        if (item) item._imgError = true;
        this.$forceUpdate();
      },

      /* ===== Auth ===== */
      checkAuth,
      /* ── 隔空投送（Beta）─────────────────────────────────
         入口门禁放在这里而不是组件里：是否放行取决于整页的登录态
         （this.isGuest），组件不该自己去猜访问者是谁。

         这里**只拦"功能整体不可用"**（后端关闭 / 没有可用中转节点）。
         访客的收发权限不在这一层判定 —— 访客拿别人的连接码来接收是
         完全合法的用法，早年在入口就把访客整体挡掉，导致"扫了二维码
         也进不来"。具体能发还是能收，由面板内的 maySend / mayReceive
         分别判定（见 assets/js/airdrop.js）。

         ⚠️ authChecking 这一层不能省：airdropCapability 的初始值就是
         enabled:false，而 checkAuth() 在 mounted 里是异步 await 的
         （且排在 markBooted() 之后 —— 首屏在它返回前就已可点）。
         于是"页面刚加载就点隔空投送"会命中初始值，误报"未开启"。
         这里把"还在探测"与"确实不可用"区分开：前者提示稍候并自动重试，
         后者才是真的报错。

         ⚠️ 同理，`airdropCapabilityLoaded` 也不能省：只有**收到过**后端
         明确答复，nodes 为空才能解释成"没配中转节点"。答复里没有 airdrop
         字段（旧后端 / 探测异常）时 nodes 同样是空数组，但那是"未知"，
         拿它去报"缺少可用储存节点"会把人指向完全错误的方向 —— 未登录
         扫码接收时曾出现这一误报。 */
      openAirdrop() {
        if (!this.airdropCapability.enabled) {
          // 能力尚未下发：不是"不可用"，只是还没问完后端 —— 等它回来再判
          if (this.authChecking) {
            this.showToast("正在检查隔空投送可用性，请稍候…", "info");
            this.pendingAirdropOpen = true;
            return;
          }
          // 已问完后端但没拿到能力：状态未知，不要替后端下结论
          if (!this.airdropCapabilityLoaded) {
            this.showToast("隔空投送状态获取失败，请刷新页面重试", "error");
            return;
          }
          // 已确认不可用：给出准确的两种原因，而不是笼统一句
          const nodes = this.airdropCapability.nodes;
          const backendDown = !Array.isArray(nodes) || nodes.length === 0;
          this.showToast(
            backendDown
              ? "缺少可用的中转存储节点（需绑定 R2 或配置 Telegram）"
              : "隔空投送未开启，请在管理后台打开",
            "error"
          );
          return;
        }
        this.airdropVisible = true;
      },
      closeAirdrop() {
        this.airdropVisible = false;
      },
      pushAirdropToast(message, tone) {
        this.showToast(message, tone || "info");
      },
      checkStorageTarget, setGuestUploadAccess,
      finishNodeSettle() {
        if (!this.nodeResolving) return;
        clearTimeout(this.nodeResolveTimer);
        this.nodeResolveTimer = setTimeout(() => { this.nodeResolving = false; this.nodeResolveTimer = null; }, 620);
      },
      handleLogout,
      markBooted() {
        const apply = () => {
          const el = document.getElementById("app");
          if (el) el.classList.add("is-booted");
        };
        /* 弱动效偏好下入场动画被全局冻到 0.01ms（design-system.css），
           无需再等 900ms 让「升起」动画跑完 —— 直接关掉门控，
           与 admin.html 的 bootDelay(60ms) 对齐，避免静态布局晚出现。 */
        const reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
        if (reduce) { setTimeout(apply, 60); return; }
        if (typeof requestAnimationFrame !== "function") { setTimeout(apply, 120); return; }
        requestAnimationFrame(() => requestAnimationFrame(() => {
          setTimeout(apply, 900);
        }));
      },
    },
    created() {
      // Synchronous local state belongs before the first Vue render, independent of auth/network.
      this.loadHistory();
      try {
        const expanded = JSON.parse(localStorage.getItem("folderTreeExpanded") || "{}");
        if (expanded && typeof expanded === "object" && !Array.isArray(expanded)) this.expandedFolders = expanded;
      } catch (_) {}
      /* 同步状态点：状态机在共享层，这里只创建 + 订阅。
         失败重试 2 次由 track() 内部完成（退避 600ms / 1500ms），
         重试期间保持「同步中」不闪红，只有真正耗尽才置红。 */
      try {
        this.syncTracker = KVault.createSyncTracker({ maxRetries: 2 });
        /* 验证管理器：写请求成功后黄点保持，周期性 fresh 读回云端 KV，
           亲眼确认变更已生效才点亮绿点（绿点 = 确切证据，不是请求成功） */
        this.syncVerifier = KVault.createSyncVerifier({
          tracker: this.syncTracker,
          fetcher: () => fetch("/api/manage/folders?fresh=1&_t=" + Date.now(), { credentials: "include" })
            .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }),
          onApply: (folders) => {
            /* 证据数据是云端真实状态，直接应用（与 fetchUploadFolders 成功路径同构） */
            const list = Array.isArray(folders) ? folders : [];
            if (!this.folderDataIsStale(list)) {
              this.uploadFolders = list;
              this.uploadFoldersFetched = true;
              if (this.folderPath) this.autoExpandAncestors(this.folderPath);
            }
          },
        });
        this._syncUnsub = this.syncTracker.subscribe((state, detail) => {
          const prev = this.syncState;
          this.syncState = state;
          this.syncDetail = detail || { attempts: 0, lastError: null };
          /* 只在「刚转为失败」的那一次提示，避免重试期间的中间态也弹 toast */
          if (state === "failed" && prev !== "failed") {
            const err = this.syncDetail.lastError;
            const msg = (err && err.message) ? err.message : "网络异常";
            this.showToast(`同步失败（已自动重试 2 次）：${msg}`, "error");
          }
        });
      } catch (e) {
        this.syncTracker = null;
      }
    },
    async mounted() {
      /* 顶栏版本标签：/api/version 公开端点，Git 集成部署时后端能拿到
         CF_PAGES_COMMIT_SHA，补全为「版本号 · 提交号」；direct upload 未配置
         APP_COMMIT_SHA 时 commit 为空，保持只显示版本号。
         静默失败（不阻塞、不弹错）：这只是个展示性标签。 */
      fetch("/api/version", { headers: { Accept: "application/json" } })
        .then((r) => (r.ok ? r.json() : null))
        .then((v) => {
          if (v && v.version) {
            this.versionLabel = v.commit ? `${v.version} · ${v.commit}` : v.version;
          }
        })
        .catch(() => {});
      /* 统一对话框：全局键盘接管（Esc 取消 / Enter 确认） */
      this._dlgKeyHandler = (e) => this.dlgHandleGlobalKey(e);
      window.addEventListener("keydown", this._dlgKeyHandler, true);
      /* 页面隐藏 / 关闭时把防抖中的历史记录立刻落盘，
         否则「最后 800ms 内完成的上传」会从历史里凭空消失。 */
      this._pageHideHandler = (event) => {
        this.persistHistory({ immediate: true });
        if (event.persisted) return;
        for (const item of this.uploadingFiles) {
          if (item.cancelRequested || item.want !== "run") continue;
          if (["waiting", "uploading", "processing"].includes(item.status)) {
            this.recordTransfer(item, "failed", "页面关闭前传输尚未完成。", item.status !== "waiting");
          }
        }
      };
      window.addEventListener("pagehide", this._pageHideHandler);
      /* L7：窗口尺寸变化时让 dock 拖拽的几何缓存失效（正常拖拽中途不会 resize，
         这条只是兜底，防止极端时序下拿到过期槽位宽度） */
      this._dockGeoHandler = () => { this._dockGeo = null; };
      window.addEventListener("resize", this._dockGeoHandler, { passive: true });
      /* 不再按硬件自动降级（原 hardwareConcurrency / deviceMemory / saveData
         判据误判率高，会让中端设备被动失去全部动效）。
         现在 data-perf 只由 applyPerfMode() 写入 —— 即用户主动关掉「灵动引擎」时。 */
      this.syncLiveEngineFromPerf();

      try {
        const th = localStorage.getItem("theme") || "light";
        this.currentTheme = th;
        document.documentElement.setAttribute("data-theme", th);
        try { localStorage.removeItem("imageCompressSettings"); } catch (e) {}
      } catch (e) {}

      /* 「虚拟分片正式上线」公告：首次进入上传台弹一次，不阻塞任何初始化 */
      this.maybeShowChunkLaunch();

      /* 首屏入场门控：必须在挂载时就启动，且不依赖任何网络请求。
         原写法把 markBooted() 排在 await checkAuth()/checkStorageTarget()/
         fetchUploadFolders() 之后 —— 弱网或后端不可达时门控 #app:not(.is-booted)
         迟迟不关，期间切视图会反复重播 riseIn（切目录抽搐根因，admin.html 已修，
         这里对齐）。改为挂载即触发，门控按固定延时关闭。 */
      this.markBooted();

      this.beginNodeSettle();

      await this.checkAuth();
      this.finishNodeSettle();
      this.fetchUploadFolders();

      this.globalPasteHandler = (e) => {
        if (["INPUT", "TEXTAREA"].includes(e.target?.tagName)) return;
        const files = Array.from(e.clipboardData?.files || []);
        if (files.length) {
          e.preventDefault();
          if (!this.guardUploadAllowed()) return;
          this.processFiles(files);
          this.showToast(`已捕获 ${files.length} 个剪贴板文件并加入上传`, "success");
        }
      };
      document.addEventListener("paste", this.globalPasteHandler);
      this.globalDragGuard = this.preventWindowFileNav;
      window.addEventListener("dragover", this.globalDragGuard);
      window.addEventListener("drop", this.globalDragGuard);
      this.resultMenuCloseHandler = () => this.closeResultMenus();
      document.addEventListener("click", this.resultMenuCloseHandler);
    },
    beforeUnmount() {
      if (this._dlgKeyHandler) {
        window.removeEventListener("keydown", this._dlgKeyHandler, true);
        this._dlgKeyHandler = null;
      }
      /* 解除同步状态订阅，避免组件销毁后回调仍改已卸载的响应式状态 */
      try { if (this._syncUnsub) this._syncUnsub(); } catch (e) {}
      /* 卸载时兜底放行所有仍在等待的对话框请求，避免 Promise 永久挂起 */
      if (this.dlgQueue && this.dlgQueue.length) {
        for (const job of this.dlgQueue) { try { job.resolve(false); } catch (_) {} }
        this.dlgQueue = [];
      }
      if (this.dlg && typeof this.dlg.resolver === "function") {
        const r = this.dlg.resolver; this.dlg.resolver = null; r(false);
      }
      this.schedulerDisposed = true;
      /* 卸载即结算：防抖窗口里挂着的历史变更要在这里真正写下去 */
      this.persistHistory({ immediate: true });
      if (this._pageHideHandler) { window.removeEventListener("pagehide", this._pageHideHandler); this._pageHideHandler = null; }
      if (this._dockGeoHandler) { window.removeEventListener("resize", this._dockGeoHandler); this._dockGeoHandler = null; this._dockGeo = null; }
      if (this.uploadDrainTimer) { clearTimeout(this.uploadDrainTimer); this.uploadDrainTimer = null; }
      if (this.queueCleanupTimer) { clearTimeout(this.queueCleanupTimer); this.queueCleanupTimer = null; }
      for (const f of this.uploadingFiles) {
        f.cancelRequested = true;
        this.invalidateTaskRun(f);
        if (f.preview) { try { URL.revokeObjectURL(f.preview); } catch (_) {} }
      }
      this.stopUrlTicker();
      if (this._urlProbeAbort) { try { this._urlProbeAbort.abort(); } catch (_) {} this._urlProbeAbort = null; }
      if (this._urlAborts) {
        for (const ctrl of this._urlAborts.values()) { try { ctrl.abort(); } catch (_) {} }
        this._urlAborts.clear();
      }
      if (this.nodeResolveTimer) clearTimeout(this.nodeResolveTimer);
      if (this.globalPasteHandler) document.removeEventListener("paste", this.globalPasteHandler);
      if (this.resultMenuCloseHandler) document.removeEventListener("click", this.resultMenuCloseHandler);
      if (this.globalDragGuard) {
        window.removeEventListener("dragover", this.globalDragGuard);
        window.removeEventListener("drop", this.globalDragGuard);
      }
    },
  };

  const app = Vue.createApp(uploadConsoleOptions);
  window.KVaultControls?.installVue(app);
  app.mount("#app");
})();
