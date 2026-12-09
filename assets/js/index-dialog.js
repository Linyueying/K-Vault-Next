;(function () {
  "use strict";
  /* ===== 统一自定义对话框：默认配置（替代 alert / confirm / prompt） ===== */
  const DLG_DEFAULTS = {
    visible: false, mode: "confirm", // confirm | prompt | alert | copy
    tone: "info",         // info | danger | warn | success
    icon: "", title: "", subtitle: "", message: "", note: "",
    label: "请输入", value: "", placeholder: "", hint: "", error: "", maxlength: null,
    confirmText: "确定", cancelText: "取消", confirmIcon: "",
    showCancel: true, closable: true, validate: null, resolver: null,
  };

  window.KVaultUploadDialog = {
    data() { return { dlg: Object.assign({}, DLG_DEFAULTS), dlgQueue: [], dlgBusy: false }; },
    computed: {
      batchLinkCount() {
        const targets = this.uploadedFiles.filter((f) => f.selected);
        return (targets.length ? targets : this.uploadedFiles).length;
      },
      linkFormats() {
        return [
          { key: "url", label: "直链 URL" },
          { key: "markdown", label: "Markdown" },
          { key: "html", label: "HTML" },
          { key: "bbcode", label: "BBCode" },
          { key: "ubb", label: "UBB" },
        ];
      },
      currentFormatLabel() {
        const hit = this.linkFormats.find((f) => f.key === this.linkFormat);
        return hit ? hit.label : "URL";
      },
    },
    clipboard: {
      copyToClipboard(text) {
        /* 改走共享层：降级链路只有一份，返回 Promise 供调用方按需链式处理 */
        return KVault.copy(text);
      },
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
          if (trigger?.isConnected && !this.dlgBusy && !this.dlgQueue.length) trigger.focus({ preventScroll: true });
        } else {
          this.showToast("没有可复制的链接", "error");
        }
        return false;
      },
    },
    dialogs: {
      /* 自定义对话框替代 alert / confirm / prompt；请求以 Promise 串行排队。 */
      requestDialog(options) {
        return new Promise((resolve) => {
          this.dlgQueue.push({ options: options || {}, resolve });
          if (!this.dlgBusy) this.dlgDrain();
        });
      },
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
          const el = ["prompt", "copy"].includes(this.dlg.mode) ? this.$refs.dlgInput : this.$refs.dlgConfirmBtn;
          if (el && typeof el.focus === "function") {
            el.focus();
            if (typeof el.select === "function") el.select();
          }
        });
      },
      dlgClose(result) {
        const resolve = this.dlg.resolver;
        this.dlg.visible = false;
        this.dlg.resolver = null;
        this.dlgBusy = false;
        if (typeof resolve === "function") resolve(result);
        this.$nextTick(() => this.dlgDrain());
      },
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
      dlgDismiss() {
        if (!this.dlg.visible || !this.dlg.closable) return;
        this.dlgClose(this.dlg.mode === "prompt" ? null : false);
      },
      confirmDialog(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.requestDialog(Object.assign({
          mode: "confirm", tone: "info",
          title: "请确认", message: message || "",
          confirmText: "确定", cancelText: "取消",
        }, o));
      },
      confirmDanger(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.confirmDialog(message, Object.assign({
          tone: "danger", confirmText: "确认删除", confirmIcon: "fas fa-trash",
        }, o));
      },
      promptDialog(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.requestDialog(Object.assign({
          mode: "prompt", tone: "info",
          title: "请输入", message: message || "",
          confirmText: "确定", cancelText: "取消",
        }, o));
      },
      alertDialog(message, options = {}) {
        const o = (typeof options === "string") ? { title: options } : (options || {});
        return this.requestDialog(Object.assign({
          mode: "alert", tone: "info",
          title: "提示", message: message || "",
          confirmText: "知道了", showCancel: false,
        }, o));
      },
      /* 全局 Esc：即使焦点不在框内也能关闭当前对话框 */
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
      getBatchLinks() {
        const targets = this.uploadedFiles.filter((f) => f.selected);
        const list = targets.length ? targets : this.uploadedFiles;
        return list.map((f) => this.formatLink(f)).join("\n");
      },
      getBatchTargets() {
        const selected = this.uploadedFiles.filter((f) => f.selected);
        return selected.length ? selected : this.uploadedFiles;
      },
      copyLink(file) { return this.copyLinkText(this.formatLink(file), "已复制链接"); },
      copyBatchLinks() {
        const count = this.getBatchTargets().length;
        if (!count) return;
        return this.copyLinkText(this.getBatchLinks(), `已复制 ${count} 个链接`);
      },
    },
  };
})();
