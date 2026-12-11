// @ts-check
// Vue 由 vendored 脚本挂到全局（upload.html 里 vue.global.prod.min.js 在本文件之前执行）。
// 用 globalThis 取（浏览器里 globalThis 即 window；vm 沙箱里裸全局也挂在 globalThis 上）。
const VueLib = /** @type {{TransitionGroup: any}} */ (/** @type {any} */ (globalThis).Vue);

/**
 * 上传队列里的一项任务（index.js 的 createUploadTask 构造；其余字段由上传流程后续补齐）。
 * @typedef {{
 *   uid: string, id?: string, name: string, size: number, file?: File,
 *   status: string, statusText?: string, statusTone?: string, statusHint?: string,
 *   progress?: number, uploadedBytes?: number, speed?: string, error?: string|null,
 *   preview?: string|null, previewDeferred?: boolean,
 *   virtualChunk?: {chunkSize: number, totalChunks: number},
 *   outcomeUnknown?: boolean, uploadId?: string|null, pendingComplete?: boolean,
 *   reconcileOnly?: boolean, requiresLogin?: boolean, want?: string
 * }} QueueTaskFile
 */

/**
 * 传给上传队列的展示型工具（index.js 的 queueUi；均为无副作用的纯展示函数）。
 * @typedef {{
 *   getFileIcon: (name: string, type?: string) => string,
 *   getStatusText: (status: string) => string,
 *   formatSize: (bytes: number) => string,
 *   isLongFileName: (name: string) => boolean,
 *   taskNodeMode: (file: QueueTaskFile) => string,
 *   storageLabel: (mode: string) => string,
 *   storageShortLabel: (mode: string) => string,
 *   getStorageIcon: (mode: string) => string
 * }} QueueUi
 */

/**
 * 传给上传队列的改状态操作（index.js 的 queueActions；loginUrl 为字符串）。
 * @typedef {{
 *   pause: (file: QueueTaskFile) => void,
 *   resume: (file: QueueTaskFile) => void,
 *   retry: (file: QueueTaskFile) => void,
 *   retryFromStart: (file: QueueTaskFile) => void,
 *   cancel: (file: QueueTaskFile) => void,
 *   pauseAll: () => void,
 *   resumeAll: () => void,
 *   retryAllFailed: () => void,
 *   clear: () => void,
 *   loginUrl: string
 * }} QueueActions
 */

/**
 * task-actions 组件实例（Vue 运行时注入 this；computed 各自用 JSDoc 的 this 类型注解指明实例类型）。
 * @typedef {{
 *   status: string, file: QueueTaskFile, actions: QueueActions, lean: boolean,
 *   animated: boolean, actionWrap: any
 * }} TaskActionsInstance
 */

/**
 * upload-task 组件实例（Vue 运行时注入 this；computed / methods 各自用 JSDoc 的 this 类型注解指明实例类型）。
 * @typedef {{
 *   file: QueueTaskFile, ui: QueueUi, actions: QueueActions, expanded: boolean, lean: boolean,
 *   icon: string, longName: boolean, nodeMode: string, nodeLabel: string, nodeIcon: string,
 *   statusText: string, chunkHint: string, chunkHintTitle: string,
 *   showProgress: boolean, progressScale: string,
 *   $emit: (event: string, ...args: any[]) => void
 * }} UploadTaskInstance
 */

/**
 * queue-header 组件实例（Vue 运行时注入 this；computed 各自用 JSDoc 的 this 类型注解指明实例类型）。
 * @typedef {{
 *   files: QueueTaskFile[], actions: QueueActions,
 *   failedCount: number, retryableCount: number, activeCount: number, pausedCount: number
 * }} QueueHeaderInstance
 */

/**
 * upload-queue 组件实例（Vue 运行时注入 this；computed / methods 各自用 JSDoc 的 this 类型注解指明实例类型）。
 * @typedef {{
 *   files: QueueTaskFile[], ui: QueueUi, actions: QueueActions,
 *   expandedNames: Record<string, unknown>, lean: boolean,
 *   $emit: (event: string, ...args: any[]) => void
 * }} UploadQueueInstance
 */

/**
 * 上传队列组件对象（props / computed / methods / template）。
 * @typedef {{
 *   name: string,
 *   components: Record<string, any>,
 *   props: Record<string, any>,
 *   computed: Record<string, any>,
 *   methods: Record<string, any>,
 *   template: string
 * }} QueueViewComponent
 */

;(/** @type {Window & {KVaultUploadQueueView?: (uiPerf: {batchOp: boolean}, limit: number) => QueueViewComponent}} */ (window)).KVaultUploadQueueView =
  /**
   * 创建上传队列视图组件（upload.html 的 upload-queue 用；index.js 在创建 app 前调用）。
   * @param {{batchOp: boolean}} uiPerf - 批量操作进行中的共享标志（index.js 的响应式对象）
   * @param {number} QUEUE_LEAN_LIMIT - 长队列阈值（行数超过即关动画、走普通 div）
   * @returns {QueueViewComponent} 上传队列组件
   */
  function createUploadQueueView(uiPerf, QUEUE_LEAN_LIMIT) {
  "use strict";
  /* 队列单独渲染。父组件只传 files 引用以及稳定的 ui / actions，不读取每项的进度；
     队列头自己计算各状态数量，避免一个文件的变化触发整页重渲染。 */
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
         这里直接取 Vue 的 TransitionGroup 这个组件对象。 */
      /** @this {TaskActionsInstance} @returns {boolean} */
      animated() { return !this.lean && !uiPerf.batchOp; },
      /** @this {TaskActionsInstance} @returns {any} */
      actionWrap() { return this.animated ? VueLib.TransitionGroup : "div"; },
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
      /** @this {UploadTaskInstance} @returns {string} */
      icon() { return this.ui.getFileIcon(this.file.name, this.file.file?.type); },
      /** @this {UploadTaskInstance} @returns {boolean} */
      longName() { return this.ui.isLongFileName(this.file.name); },
      /** @this {UploadTaskInstance} @returns {string} */
      nodeMode() { return this.ui.taskNodeMode(this.file); },
      /** @this {UploadTaskInstance} @returns {string} */
      nodeLabel() { return this.nodeMode ? this.ui.storageLabel(this.nodeMode) : ""; },
      /** @this {UploadTaskInstance} @returns {string} */
      nodeIcon() { return this.nodeMode ? this.ui.getStorageIcon(this.nodeMode) : ""; },
      /** @this {UploadTaskInstance} @returns {string} */
      statusText() { return this.file.statusText || this.ui.getStatusText(this.file.status); },
      /* 只在「已完成」时露出的一点点信息：这次用了虚拟分片。
         上传前/上传中不再展示任何虚拟分片标识，避免变成功能宣传位。 */
      /** @this {UploadTaskInstance} @returns {string} */
      chunkHint() {
        return this.file.status === "success" && this.file.virtualChunk ? "· 虚拟分片" : "";
      },
      /** @this {UploadTaskInstance} @returns {string} */
      chunkHintTitle() {
        const c = this.file.virtualChunk;
        if (!c) return "";
        return `已按 ${this.ui.formatSize(c.chunkSize)} 切片为 ${c.totalChunks} 片直传 Telegram`;
      },
      /** @this {UploadTaskInstance} @returns {boolean} */
      showProgress() {
        const s = this.file.status;
        return s === "uploading" || s === "processing" || (this.file.progress || 0) > 0;
      },
      /** @this {UploadTaskInstance} @returns {string} */
      progressScale() { return "scaleX(" + ((this.file.progress || 0) / 100) + ")"; },
    },
    methods: {
      /** @this {UploadTaskInstance} @returns {void} */
      toggleName() {
        if (!this.longName) return;
        this.$emit("toggle-name", this.file);
      },
    },
    template: `
<div class="task kv-transfer-card">
  <img v-if="file.preview" :src="file.preview" class="task__thumb kv-transfer-card__icon" loading="lazy" decoding="async" alt="" />
  <div v-else class="task__thumb kv-transfer-card__icon" :data-task-uid="file.previewDeferred ? file.uid : null"><i :class="icon" aria-hidden="true"></i></div>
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
      /** @this {QueueHeaderInstance} @returns {number} */
      failedCount() { return this.files.filter((f) => f.status === "error").length; },
      /** @this {QueueHeaderInstance} @returns {number} */
      retryableCount() { return this.files.filter((f) => f.status === "error" && f.want !== "stop" && !f.outcomeUnknown).length; },
      /* 队列里还有「想跑但没跑完」的任务（含等待中）→ 可以整体暂停 */
      /** @this {QueueHeaderInstance} @returns {number} */
      activeCount() { return this.files.filter((f) => ["uploading", "processing", "waiting"].includes(f.status) || (f.status === "error" && !f.outcomeUnknown)).length; },
      /** @this {QueueHeaderInstance} @returns {number} */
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
      /** @this {UploadQueueInstance} @returns {boolean} */
      lean() { return this.files.length > QUEUE_LEAN_LIMIT; },
    },
    methods: {
      /* 长文件名是否展开。判定放在这里而不是行内：展开态是父组件持有的纯 UI 状态，
         行组件只收一个布尔 prop —— 这样展开/收起不会让整行的数据依赖变重。 */
      /**
       * @this {UploadQueueInstance}
       * @param {QueueTaskFile} file - 队列里的任务
       * @returns {boolean} 该任务的长文件名是否展开
       */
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

  return uploadQueueComponent;
};
