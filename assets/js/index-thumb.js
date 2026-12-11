// @ts-check
;(function () {
  "use strict";

  /**
   * 上传任务的缩略图相关字段（index.js 的 uploadingFiles 项；getCleanFileUrl
   * 读 url / path，见 index.js 的同名方法）。
   * @typedef {{
   *   uid: string, file?: File, preview?: string|null, previewDeferred?: boolean,
   *   _thumbFallback?: boolean, _imgError?: boolean, url?: string, path?: string, name?: string
   * }} UploadThumbItem
   */

  /**
   * 共享层里缩略图混入用到的接口（app-core.js）。
   * @typedef {{
   *   thumbUrl: (src: string) => string,
   *   makeThumbnail: (file: File, opts?: {maxEdge?: number, quality?: number, minBytes?: number}) => Promise<{blob: Blob, type: string, width: number, height: number}|null>
   * }} KVaultThumbApi
   */

  /**
   * 缩略图混入实例（Vue 运行时注入 this；各方法用 JSDoc 的 this 类型注解指明实例类型）。
   * @typedef {{
   *   getCleanFileUrl: (item: UploadThumbItem) => string,
   *   uploadingFiles: UploadThumbItem[],
   *   baseURL: string,
   *   _thumbIO?: IntersectionObserver|null,
   *   getThumbUrl: (item: UploadThumbItem) => string,
   *   ensureThumbObserver: () => IntersectionObserver|null,
   *   scanDeferredThumbs: () => void,
   *   hydrateThumbs: (uids: string[]) => void,
   *   releaseTaskThumb: (item: UploadThumbItem) => void,
   *   submitThumbnail: (file: File, src: string) => Promise<void>,
   *   handleThumbError: (e: Event, item: UploadThumbItem) => void,
   *   $el?: Element,
   *   $forceUpdate: () => void
   * }} UploadThumbInstance
   */

  /**
   * 对外暴露的缩略图混入（index.js 的上传页混入使用）。
   * @typedef {{
   *   getThumbUrl: (item: UploadThumbItem) => string,
   *   ensureThumbObserver: () => IntersectionObserver|null,
   *   scanDeferredThumbs: () => void,
   *   hydrateThumbs: (uids: string[]) => void,
   *   releaseTaskThumb: (item: UploadThumbItem) => void,
   *   submitThumbnail: (file: File, src: string) => Promise<void>,
   *   handleThumbError: (e: Event, item: UploadThumbItem) => void
   * }} UploadThumbMixin
   */

  // app-core.js 已先行加载并安装 window.KVault（upload.html 里 app-core.js
  // 的 defer 脚本在 index-thumb.js 之前执行，见各页 <script> 顺序）。
  const KVault = /** @type {KVaultThumbApi} */ (/** @type {any} */ (window).KVault);

  (/** @type {Window & {KVaultUploadThumb?: UploadThumbMixin}} */ (window)).KVaultUploadThumb = {
      /* 共享层把直链换成 /thumb；缩略图缺失或文件受保护时，服务端 302 回原图。 */
      /**
       * @this {UploadThumbInstance}
       * @param {UploadThumbItem} item - 上传任务
       * @returns {string} 缩略图地址（无缩略图时为原图直链）
       */
      getThumbUrl(item) {
        return KVault.thumbUrl(this.getCleanFileUrl(item));
      },
      /* 长队列先放占位，靠近视口才生成 objectURL，避免为所有文件持有 blob 和解码图像。
         processFiles 只在列表变化后扫描；占位生成预览后 Vue 会将其替换。 */
      /**
       * @this {UploadThumbInstance}
       * @returns {IntersectionObserver|null} 共享的懒加载观察器
       */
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
      /**
       * @this {UploadThumbInstance}
       * @returns {void}
       */
      scanDeferredThumbs() {
        const io = this.ensureThumbObserver();
        if (!io) return;
        const nodes = (this.$el?.querySelectorAll ? this.$el : document).querySelectorAll(".task__thumb[data-task-uid]");
        for (const el of nodes) {
          // querySelectorAll 返回 Element；缩略图占位是 HTML 元素，按实际类型转换。
          const target = /** @type {HTMLElement} */ (el);
          if (target.dataset.thumbBound === "1") continue;
          target.dataset.thumbBound = "1";
          io.observe(target);
        }
      },
      /**
       * @this {UploadThumbInstance}
       * @param {string[]} uids - 进入视口的任务 id
       * @returns {void}
       */
      hydrateThumbs(uids) {
        if (!uids || !uids.length) return;
        /* 一次建索引，避免对每个命中都 find 一遍整个队列 */
        const index = /** @type {Map<string, UploadThumbItem>} */ (new Map());
        for (const item of this.uploadingFiles) index.set(item.uid, item);
        for (const uid of uids) {
          const item = index.get(uid);
          if (!item || item.preview || !item.previewDeferred || !item.file) continue;
          item.previewDeferred = false;
          item.preview = URL.createObjectURL(item.file);
        }
      },
      /**
       * @this {UploadThumbInstance}
       * @param {UploadThumbItem} item - 上传任务
       * @returns {void}
       */
      releaseTaskThumb(item) {
        if (item && item.preview) { try { URL.revokeObjectURL(item.preview); } catch (_) {} }
      },
      /* 直传与分片共用：拿到 fileKey 后再异步 PUT 小图，不阻塞主上传。失败只告警；读取时回原图。 */
      /**
       * @this {UploadThumbInstance}
       * @param {File} file - 原图文件
       * @param {string} src - 原图直链（/file/ 开头，用于取 fileKey）
       * @returns {Promise<void>}
       */
      async submitThumbnail(file, src) {
        try {
          const KV = /** @type {KVaultThumbApi} */ (/** @type {any} */ (window).KVault);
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
      /* 一次降级：缩略图失败先退回原图；原图也失败才隐藏图片、退到文件图标。 */
      /**
       * @this {UploadThumbInstance}
       * @param {Event} e - 图片加载失败事件（target 为该 <img>）
       * @param {UploadThumbItem} item - 上传任务
       * @returns {void}
       */
      handleThumbError(e, item) {
        if (item && !item._thumbFallback) {
          item._thumbFallback = true;
          /** @type {HTMLImageElement} */ (e.target).src = this.getCleanFileUrl(item);
          return;
        }
        if (item) item._imgError = true;
        this.$forceUpdate();
      },
  };
})();
