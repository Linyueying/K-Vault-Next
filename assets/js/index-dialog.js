// @ts-check
;(function () {
  "use strict";
  /* ===== 统一自定义对话框：默认配置（替代 alert / confirm / prompt） ===== */

  /**
   * 对话框状态（data() 的 dlg；validate 返回非空字符串表示校验失败，
   * resolver 是 requestDialog 排队时存下的 Promise 决议函数）。
   * @typedef {{
   *   visible: boolean, mode: string, tone: string, icon: string,
   *   title: string, subtitle: string, message: string, note: string,
   *   label: string, value: string, placeholder: string, hint: string, error: string,
   *   maxlength: number|null, confirmText: string, cancelText: string, confirmIcon: string,
   *   showCancel: boolean, closable: boolean,
   *   validate: ((value: string) => string|undefined)|null,
   *   resolver: ((result: unknown) => void)|null
   * }} DialogState
   */

  /**
   * 对话框请求选项（requestDialog / confirmDialog 等的入参；键值均为可选，
   * 未给出的字段取 DLG_DEFAULTS）。
   * @typedef {Record<string, any>} DialogOptions
   */

  /** @typedef {{options: DialogOptions, resolve: (result: unknown) => void}} DialogJob */

  /**
   * 已上传文件项（index.js 的 uploadedFiles 项；本混入只读 selected，
   * 其余字段由 getCleanFileUrl / getDisplayName 消费）。
   * @typedef {{selected?: boolean, name?: string, fileName?: string, url?: string, path?: string}} UploadDialogFile
   */

  /**
   * 对话框混入实例（Vue 运行时注入 this；computed / methods 各自用
   * JSDoc 的 this 类型注解指明实例类型，见下方各方法）。
   * @typedef {{
   *   dlg: DialogState,
   *   dlgQueue: DialogJob[],
   *   dlgBusy: boolean,
   *   uploadedFiles: UploadDialogFile[],
   *   linkFormat: string,
   *   getCleanFileUrl: (file: UploadDialogFile) => string,
   *   getDisplayName: (file: UploadDialogFile) => string,
   *   showToast: (message: string, type?: string) => void,
   *   $nextTick: (fn: () => void) => Promise<void>,
   *   $refs: {dlgInput?: HTMLInputElement|HTMLTextAreaElement, dlgConfirmBtn?: HTMLButtonElement},
   *   batchLinkCount: number,
   *   linkFormats: {key: string, label: string}[],
   *   currentFormatLabel: string,
   *   copyToClipboard: (text: string) => Promise<boolean>,
   *   copyLinkText: (text: string, successMessage: string) => Promise<boolean>,
   *   requestDialog: (options: DialogOptions) => Promise<unknown>,
   *   dlgDrain: () => void,
   *   dlgClose: (result: unknown) => void,
   *   dlgConfirm: () => void,
   *   dlgDismiss: () => void,
   *   confirmDialog: (message: string, options?: string|DialogOptions) => Promise<unknown>,
   *   confirmDanger: (message: string, options?: string|DialogOptions) => Promise<unknown>,
   *   promptDialog: (message: string, options?: string|DialogOptions) => Promise<unknown>,
   *   alertDialog: (message: string, options?: string|DialogOptions) => Promise<unknown>,
   *   dlgHandleGlobalKey: (e: KeyboardEvent) => void,
   *   formatLink: (file: UploadDialogFile) => string,
   *   getBatchLinks: () => string,
   *   getBatchTargets: () => UploadDialogFile[],
   *   copyLink: (file: UploadDialogFile) => Promise<boolean>,
   *   copyBatchLinks: () => Promise<boolean>|undefined
   * }} UploadDialogInstance
   */

  /**
   * 对话框混入对象（data / computed / clipboard / dialogs / links）。
   * @typedef {{
   *   data: () => {dlg: DialogState, dlgQueue: DialogJob[], dlgBusy: boolean},
   *   computed: Record<string, any>,
   *   clipboard: Record<string, any>,
   *   dialogs: Record<string, any>,
   *   links: Record<string, any>
   * }} UploadDialogMixin
   */

  /**
   * 共享层里对话框混入用到的接口（app-core.js）。
   * @typedef {{
   *   copy: (text: string) => Promise<boolean>,
   *   escapeHtml: (str: string) => string
   * }} KVaultDialogApi
   */

  // app-core.js 已先行加载并安装 window.KVault（upload.html 里 app-core.js
  // 的 defer 脚本在 index-dialog.js 之前执行，见各页 <script> 顺序）。
  const KVault = /** @type {KVaultDialogApi} */ (/** @type {any} */ (window).KVault);

  const DLG_DEFAULTS = {
    visible: false, mode: "confirm", // confirm | prompt | alert | copy
    tone: "info",         // info | danger | warn | success
    icon: "", title: "", subtitle: "", message: "", note: "",
    label: "请输入", value: "", placeholder: "", hint: "", error: "", maxlength: null,
    confirmText: "确定", cancelText: "取消", confirmIcon: "",
    showCancel: true, closable: true, validate: null, resolver: null,
  };

  (/** @type {Window & {KVaultUploadDialog?: UploadDialogMixin}} */ (window)).KVaultUploadDialog = {
    data() { return { dlg: Object.assign({}, DLG_DEFAULTS), dlgQueue: [], dlgBusy: false }; },
    computed: {
      /**
       * @this {UploadDialogInstance}
       * @returns {number} 待批量复制的链接数（选中优先，否则全部）
       */
      batchLinkCount() {
        const targets = this.uploadedFiles.filter((f) => f.selected);
        return (targets.length ? targets : this.uploadedFiles).length;
      },
      /**
       * @this {UploadDialogInstance}
       * @returns {{key: string, label: string}[]} 链接格式列表
       */
      linkFormats() {
        return [
          { key: "url", label: "直链 URL" },
          { key: "markdown", label: "Markdown" },
          { key: "html", label: "HTML" },
          { key: "bbcode", label: "BBCode" },
          { key: "ubb", label: "UBB" },
        ];
      },
      /**
       * @this {UploadDialogInstance}
       * @returns {string} 当前链接格式的显示名
       */
      currentFormatLabel() {
        const hit = this.linkFormats.find((f) => f.key === this.linkFormat);
        return hit ? hit.label : "URL";
      },
    },
    clipboard: {
      /**
       * @this {UploadDialogInstance}
       * @param {string} text - 待复制文本
       * @returns {Promise<boolean>} 是否写入剪贴板
       */
      copyToClipboard(text) {
        /* 改走共享层：降级链路只有一份，返回 Promise 供调用方按需链式处理 */
        return KVault.copy(text);
      },
      /**
       * @this {UploadDialogInstance}
       * @param {string} text - 待复制文本
       * @param {string} successMessage - 复制成功后的提示文案
       * @returns {Promise<boolean>} 是否复制成功（失败时弹手动复制框）
       */
      async copyLinkText(text, successMessage) {
        if (await this.copyToClipboard(text)) {
          this.showToast(successMessage, "success");
          return true;
        }
        if (text) {
          const trigger = document.activeElement;
          await this.requestDialog({
            mode: "copy", tone: "warn", title: "请手动复制链接",
            message: "浏览器未能写入剪贴板。请复制下方已选中的内容。",
            value: text, confirmText: "关闭", showCancel: false,
          });
          // 触发复制的是页面上的可聚焦元素（按钮/输入框），按实际类型转换后恢复焦点。
          if (trigger?.isConnected && !this.dlgBusy && !this.dlgQueue.length) /** @type {HTMLElement} */ (trigger).focus({ preventScroll: true });
        } else {
          this.showToast("没有可复制的链接", "error");
        }
        return false;
      },
    },
    dialogs: {
      /* 自定义对话框替代 alert / confirm / prompt；请求以 Promise 串行排队。 */
      /**
       * @this {UploadDialogInstance}
       * @param {DialogOptions} options - 对话框选项
       * @returns {Promise<unknown>} 确认结果（prompt 返回输入值，取消返回 null/false）
       */
      requestDialog(options) {
        return new Promise((resolve) => {
          this.dlgQueue.push({ options: options || {}, resolve });
          if (!this.dlgBusy) this.dlgDrain();
        });
      },
      /**
       * @this {UploadDialogInstance}
       * @returns {void}
       */
      dlgDrain() {
        if (this.dlgBusy || !this.dlgQueue.length) return;
        this.dlgBusy = true;
        const job = this.dlgQueue.shift();
        const o = job.options || {};
        const tone = o.tone || "info";
        const mode = o.mode || "confirm";
        const iconMap = {
          danger: "fas fa-triangle-exclamation",
          warn: "fas fa-triangle-exclamation",
          success: "fas fa-circle-check",
          info: mode === "prompt" ? "fas fa-pen" : "fas fa-circle-info",
        };
        this.dlg = Object.assign({}, DLG_DEFAULTS, o, {
          mode, tone,
          icon: o.icon || iconMap[tone] || iconMap.info,
          value: o.value != null ? String(o.value) : "",
          error: "",
          visible: true,
          resolver: job.resolve,
        });
        this.$nextTick(() => {
          // dlgInput 是 input/textarea（有 select），dlgConfirmBtn 是 button（无 select）；
          // 取焦点后按运行时类型决定是否全选，转换只改类型不改值。
          const el = /** @type {any} */ (["prompt", "copy"].includes(this.dlg.mode) ? this.$refs.dlgInput : this.$refs.dlgConfirmBtn);
          if (el && typeof el.focus === "function") {
            el.focus();
            if (typeof el.select === "function") el.select();
          }
        });
      },
      /**
       * @this {UploadDialogInstance}
       * @param {unknown} result - 关闭时返回给调用方的结果
       * @returns {void}
       */
      dlgClose(result) {
        const resolve = this.dlg.resolver;
        this.dlg.visible = false;
        this.dlg.resolver = null;
        this.dlgBusy = false;
        if (typeof resolve === "function") resolve(result);
        this.$nextTick(() => this.dlgDrain());
      },
      /**
       * @this {UploadDialogInstance}
       * @returns {void}
       */
      dlgConfirm() {
        if (!this.dlg.visible) return;
        const d = this.dlg;
        if (d.mode === "prompt") {
          const val = String(d.value == null ? "" : d.value).trim();
          if (typeof d.validate === "function") {
            const msg = d.validate(val);
            if (msg) {
              d.error = msg;
              const el = this.$refs.dlgInput;
              if (el && typeof el.focus === "function") el.focus();
              return;
            }
          }
          this.dlgClose(val);
          return;
        }
        this.dlgClose(true);
      },
      /* 取消 / 关闭 / 点遮罩 / Esc：prompt 返回 null，其余返回 false */
      /**
       * @this {UploadDialogInstance}
       * @returns {void}
       */
      dlgDismiss() {
        if (!this.dlg.visible || !this.dlg.closable) return;
        this.dlgClose(this.dlg.mode === "prompt" ? null : false);
      },
      /**
       * @this {UploadDialogInstance}
       * @param {string} message - 确认文案
       * @param {string|DialogOptions} [options] - 标题字符串或选项
       * @returns {Promise<unknown>} 确认返回 true，取消返回 false
       */
      confirmDialog(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.requestDialog(Object.assign({
          mode: "confirm", tone: "info",
          title: "请确认", message: message || "",
          confirmText: "确定", cancelText: "取消",
        }, o));
      },
      /**
       * @this {UploadDialogInstance}
       * @param {string} message - 确认文案
       * @param {string|DialogOptions} [options] - 标题字符串或选项
       * @returns {Promise<unknown>} 确认返回 true，取消返回 false
       */
      confirmDanger(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.confirmDialog(message, Object.assign({
          tone: "danger", confirmText: "确认删除", confirmIcon: "fas fa-trash",
        }, o));
      },
      /**
       * @this {UploadDialogInstance}
       * @param {string} message - 提示文案
       * @param {string|DialogOptions} [options] - 标题字符串或选项
       * @returns {Promise<unknown>} 输入值；取消返回 null
       */
      promptDialog(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.requestDialog(Object.assign({
          mode: "prompt", tone: "info",
          title: "请输入", message: message || "",
          confirmText: "确定", cancelText: "取消",
        }, o));
      },
      /**
       * @this {UploadDialogInstance}
       * @param {string} message - 提示文案
       * @param {string|DialogOptions} [options] - 标题字符串或选项
       * @returns {Promise<unknown>} 关闭返回 true
       */
      alertDialog(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.requestDialog(Object.assign({
          mode: "alert", tone: "info",
          title: "提示", message: message || "",
          confirmText: "知道了", showCancel: false,
        }, o));
      },
      /* 全局 Esc：即使焦点不在框内也能关闭当前对话框 */
      /**
       * @this {UploadDialogInstance}
       * @param {KeyboardEvent} e - 键盘事件
       * @returns {void}
       */
      dlgHandleGlobalKey(e) {
        if (!this.dlg.visible) return;
        if (e.key === "Escape" || e.key === "Esc") {
          e.preventDefault();
          this.dlgDismiss();
        } else if (e.key === "Enter" && this.dlg.mode !== "prompt") {
          e.preventDefault();
          this.dlgConfirm();
        }
      },
    },
    links: {
      /**
       * @this {UploadDialogInstance}
       * @param {UploadDialogFile} file - 已上传文件
       * @returns {string} 按当前格式拼好的链接
       */
      formatLink(file) {
        const url = this.getCleanFileUrl(file);
        const name = this.getDisplayName(file);
        if (this.linkFormat === "markdown") {
          /* Markdown 图片语法里，alt 中的方括号会截断语法、URL 中的圆括号会截断链接，
             所以分别转义：方括号前加反斜杠，圆括号做百分号编码。 */
          const alt = name.replace(/[[\]]/g, "\\$&");
          const href = url.replace(/\(/g, "%28").replace(/\)/g, "%29");
          return `![${alt}](${href})`;
        }
        /* HTML 分支：文件名可能来自他人分享的内容，拼进属性前必须转义。
           否则一个名为 x" onerror="... 的文件就能闭合 alt 属性注入任意 HTML，
           受害者把复制出来的链接粘到第三方站点即会触发。 */
        if (this.linkFormat === "html") {
          return `<img src="${KVault.escapeHtml(url)}" alt="${KVault.escapeHtml(name)}">`;
        }
        if (this.linkFormat === "bbcode") return `[img]${url}[/img]`;
        if (this.linkFormat === "ubb") return `[IMG]${url}[/IMG]`;
        return url;
      },
      /**
       * @this {UploadDialogInstance}
       * @returns {string} 待批量复制的链接（每行一个）
       */
      getBatchLinks() {
        const targets = this.uploadedFiles.filter((f) => f.selected);
        const list = targets.length ? targets : this.uploadedFiles;
        return list.map((f) => this.formatLink(f)).join("\n");
      },
      /**
       * @this {UploadDialogInstance}
       * @returns {UploadDialogFile[]} 待批量复制的文件（选中优先，否则全部）
       */
      getBatchTargets() {
        const selected = this.uploadedFiles.filter((f) => f.selected);
        return selected.length ? selected : this.uploadedFiles;
      },
      /**
       * @this {UploadDialogInstance}
       * @param {UploadDialogFile} file - 已上传文件
       * @returns {Promise<boolean>} 是否复制成功
       */
      copyLink(file) { return this.copyLinkText(this.formatLink(file), "已复制链接"); },
      /**
       * @this {UploadDialogInstance}
       * @returns {Promise<boolean>|undefined} 是否复制成功；无文件时返回 undefined
       */
      copyBatchLinks() {
        const count = this.getBatchTargets().length;
        if (!count) return;
        return this.copyLinkText(this.getBatchLinks(), `已复制 ${count} 个链接`);
      },
    },
  };
})();
