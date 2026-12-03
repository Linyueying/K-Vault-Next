(function () {
  "use strict";

  const panel = document.querySelector("[data-direct-download]");
  const { KVault } = window;
  if (!panel || !KVault) return;

  const fileName = document.getElementById("file-name").textContent;
  const fileSize = Number(panel.dataset.fileSize);
  const progress = document.getElementById("download-progress");
  const status = document.getElementById("download-status");
  const start = document.getElementById("download-start");
  const cancel = document.getElementById("download-cancel");
  const inApp = KVault.detectInAppBrowser();
  const browserHint = "请用系统浏览器打开此链接，并确保设备存储空间充足。";
  const needsStorage = fileSize > KVault.downloadBlobBudget;
  const canSave = !needsStorage || typeof window.showSaveFilePicker === "function" ||
    KVault.canStageTelegramDownload();
  let job = null;

  if (inApp) {
    start.textContent = "在系统浏览器中打开";
    status.textContent = browserHint;
  } else if (!canSave) {
    status.textContent = "当前浏览器无法流式保存此文件。" + browserHint;
  }
  start.disabled = !inApp && !canSave;

  cancel.addEventListener("click", () => {
    if (!job) return;
    cancel.disabled = true;
    job.cancel();
  });

  start.addEventListener("click", async () => {
    if (inApp) {
      KVault.guardDownload(window.location.href, fileName);
      return;
    }

    start.disabled = true;
    progress.value = 0;
    status.textContent = "准备下载…";
    const url = new URL(window.location.href);
    url.searchParams.delete("dl");
    url.searchParams.delete("preview");
    let writable;
    try {
      // Start the picker directly in the click handler to retain user activation.
      const prepared = await KVault.prepareResumableDownload(url.href, fileName, fileSize, "direct");
      writable = prepared.writable;
      job = KVault.downloadResumable(prepared.url, {
        fileName, writable, requireTelegramChunks: true,
        onProgress(update) {
          progress.value = update.loaded;
          status.textContent = update.status === "cooldown"
            ? `限流等待 ${update.cooldownSec || 1} 秒`
            : update.status === "retrying"
              ? `正在重试第 ${update.segment} 片（第 ${update.attempt} 次）`
              : `${KVault.formatBytes(update.loaded)} / ${KVault.formatBytes(update.total || fileSize)}`;
        },
      });
      cancel.disabled = false;
      const result = await job.promise;
      status.textContent = result?.fallbackNative ? browserHint : "下载完成。";
    } catch (error) {
      if (writable) await writable.abort().catch(() => {});
      if (error?.name === "AbortError" || error?.message === "__CANCELLED__") {
        status.textContent = "下载已取消。";
      } else {
        status.textContent = (error?.message || "下载失败。") +
          (needsStorage && !writable ? " " + browserHint : "");
      }
    } finally {
      job = null;
      cancel.disabled = true;
      start.disabled = false;
    }
  });
})();
