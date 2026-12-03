(function () {
  "use strict";

  const panel = document.querySelector("[data-direct-download]");
  const { KVault } = window;
  if (!panel || !KVault) return;

  const element = (name) => document.getElementById("download-" + name);
  const fileName = document.getElementById("file-name").textContent;
  const fileSize = Number(panel.dataset.fileSize);
  const progress = element("progress");
  const fill = element("fill");
  const percentage = element("percent");
  const bytes = element("bytes");
  const status = element("status");
  const start = element("start");
  const startLabel = element("start-label");
  const cancel = element("cancel");
  const feedback = element("feedback");
  const feedbackTitle = element("feedback-title");
  const feedbackMessage = element("feedback-message");
  const reference = element("reference");
  const referenceId = element("reference-id");
  const copy = element("copy");
  const copyStatus = element("copy-status");
  const inApp = KVault.detectInAppBrowser();
  const browserHint = "请用系统浏览器打开此链接，并确保设备存储空间充足。";
  const needsStorage = fileSize > KVault.downloadBlobBudget;
  const canSave = !needsStorage || typeof window.showSaveFilePicker === "function" ||
    KVault.canStageTelegramDownload();
  let job = null;

  function showStatus(message) {
    if (status.textContent !== message) status.textContent = message;
  }

  function showProgress(loaded, total, complete = false) {
    const received = Math.max(0, Math.min(total, Number(loaded) || 0));
    const percent = complete ? 100 : Math.min(99, Math.floor(received / total * 100));
    progress.max = total;
    progress.value = received;
    percentage.textContent = percent + "%";
    fill.style.transform = "scaleX(" + percent / 100 + ")";
    const useMB = total >= 1024 * 1024;
    const unit = useMB ? " MB" : " KB";
    const divisor = useMB ? 1024 * 1024 : 1024;
    bytes.textContent = total < 1024 ? received + " B / " + total + " B"
      : (received / divisor).toFixed(1) + unit + " / " + (total / divisor).toFixed(1) + unit;
  }

  function showFeedback(tone, title, message, { id = "", offerCopy = false } = {}) {
    feedback.dataset.tone = tone;
    feedbackTitle.textContent = title;
    feedbackMessage.textContent = message;
    referenceId.textContent = id;
    reference.hidden = !id;
    copy.hidden = !offerCopy;
    copyStatus.textContent = "";
    feedback.hidden = false;
  }

  if (inApp) {
    startLabel.textContent = "在系统浏览器中打开";
    showStatus("等待打开系统浏览器");
    showFeedback("notice", "请在系统浏览器中打开", "点击右上角菜单，选择「在浏览器中打开」。也可以复制链接后粘贴到系统浏览器。", { offerCopy: true });
  } else if (!canSave) {
    showStatus("当前浏览器无法保存");
    showFeedback("notice", "当前浏览器无法流式保存此文件", browserHint, { offerCopy: true });
  }
  start.disabled = !inApp && !canSave;

  copy.addEventListener("click", async () => {
    let copied = false;
    try { copied = await KVault.copy(window.location.href); } catch { /* Show a manual fallback. */ }
    copyStatus.textContent = copied ? "链接已复制" : "复制失败，请手动复制地址栏中的链接。";
  });

  cancel.addEventListener("click", () => {
    if (!job) return;
    cancel.disabled = true;
    showStatus("正在取消…");
    job.cancel();
  });

  start.addEventListener("click", async () => {
    if (inApp) {
      KVault.guardDownload(window.location.href, fileName);
      return;
    }

    start.disabled = true;
    feedback.hidden = true;
    showProgress(0, fileSize);
    showStatus("正在准备…");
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
          const total = update.total || fileSize;
          showProgress(update.loaded, total, update.status === "done");
          if (cancel.disabled && !cancel.hidden) return;
          if (update.status === "cooldown") {
            showStatus(`限流等待 ${update.cooldownSec || 1} 秒…`);
          } else if (update.status === "retrying") {
            showStatus(`遇到波动，正在重试第 ${update.segment} 片…`);
          } else {
            showStatus(update.loaded >= total ? "正在保存到本地…" : "正在下载…");
          }
        },
      });
      const moveFocus = document.activeElement === start;
      start.hidden = true;
      cancel.hidden = false;
      cancel.disabled = false;
      if (moveFocus) cancel.focus();

      const result = await job.promise;
      if (result?.fallbackNative) {
        showStatus("需要更换浏览器");
        showFeedback("notice", "当前浏览器无法保存此文件", browserHint, { offerCopy: true });
      } else {
        showProgress(result?.size || fileSize, result?.size || fileSize, true);
        showStatus("下载完成");
        showFeedback("success", "下载完成", "请在浏览器的下载记录或所选保存位置查看文件。");
        startLabel.textContent = "重新下载";
      }
    } catch (error) {
      if (writable) await writable.abort().catch(() => {});
      if (error?.name === "AbortError" || error?.message === "__CANCELLED__") {
        showStatus("下载已取消");
      } else {
        const message = error?.message || "下载失败，请稍后重试。";
        const id = /\s*·\s*下载编号 ([a-f0-9-]{36})$/i.exec(message);
        showStatus("下载失败");
        showFeedback("error", "下载失败", (id ? message.slice(0, id.index) : message) +
          (needsStorage && !writable ? " " + browserHint : ""), { id: id?.[1] });
        startLabel.textContent = "重新下载";
      }
    } finally {
      job = null;
      const moveFocus = document.activeElement === cancel;
      cancel.disabled = true;
      cancel.hidden = true;
      start.hidden = false;
      start.disabled = false;
      if (moveFocus) start.focus();
    }
  });
})();
