;(function () {
  "use strict";
  window.KVaultUploadThumb = {
      /* 共享层把直链换成 /thumb；缩略图缺失或文件受保护时，服务端 302 回原图。 */
      getThumbUrl(item) {
        return KVault.thumbUrl(this.getCleanFileUrl(item));
      },
      /* 长队列先放占位，靠近视口才生成 objectURL，避免为所有文件持有 blob 和解码图像。
         processFiles 只在列表变化后扫描；占位生成预览后 Vue 会将其替换。 */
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
      /* 直传与分片共用：拿到 fileKey 后再异步 PUT 小图，不阻塞主上传。失败只告警；读取时回原图。 */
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
  };
})();
