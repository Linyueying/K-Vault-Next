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
  const detail = element("detail");
  const status = element("status");
  const start = element("start");
  const startLabel = element("start-label");
  const browserSave = element("browser-save");
  const pause = element("pause");
  const pauseLabel = element("pause-label");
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
  const canChooseFile = typeof window.showSaveFilePicker === "function";
  const canStageFile = needsStorage && KVault.canStageTelegramDownload();
  const offerBrowserSave = !inApp && needsStorage && canChooseFile && canStageFile;
  const canSave = !needsStorage || canChooseFile || canStageFile;
  const startText = !canChooseFile && canStageFile ? "由浏览器保存" : "开始下载";
  let job = null;
  let phase = "idle";
  let focusControls = false;

  function setText(node, message) {
    if (node && node.textContent !== message) node.textContent = message;
  }

  function showStatus(message, secondary = "") {
    setText(status, message);
    setText(detail, secondary);
  }

  function showProgress(loaded, total, complete = false) {
    const received = Math.max(0, Math.min(total, Number(loaded) || 0));
    const ratio = total > 0 ? received / total : 0;
    const percent = complete ? 100 : Math.min(99, Math.floor(ratio * 100));
    progress.max = total || 1;
    progress.value = received;
    setText(percentage, percent + "%");
    fill.style.transform = "scaleX(" + (complete ? 1 : ratio) + ")";
    const useMB = total >= 1024 * 1024;
    const unit = useMB ? " MB" : " KB";
    const divisor = useMB ? 1024 * 1024 : 1024;
    setText(bytes, total < 1024 ? received + " B / " + total + " B"
      : (received / divisor).toFixed(1) + unit + " / " + (total / divisor).toFixed(1) + unit);
  }

  function speedLabel(speed) {
    if (!(speed > 0)) return "";
    return speed >= 1024 * 1024 ? (speed / (1024 * 1024)).toFixed(1) + " MB/s"
      : Math.max(1, Math.round(speed / 1024)) + " KB/s";
  }

  function etaLabel(seconds) {
    if (!(seconds > 0)) return "";
    if (seconds >= 3600) return "约 " + Math.ceil(seconds / 3600) + " 小时";
    if (seconds >= 60) return "约 " + Math.ceil(seconds / 60) + " 分钟";
    return "约 " + seconds + " 秒";
  }

  function showFeedback(tone, title, message, { id = "", offerCopy = false } = {}) {
    feedback.dataset.tone = tone;
    setText(feedbackTitle, title);
    setText(feedbackMessage, message);
    setText(referenceId, id);
    reference.hidden = !id;
    copy.hidden = !offerCopy;
    setText(copyStatus, "");
    feedback.hidden = false;
  }

  function setPhase(next, { canCancel = false } = {}) {
    phase = next;
    panel.dataset.state = next;
    const working = ["active", "paused", "saving", "cancelling"].includes(next);
    start.hidden = working;
    start.disabled = working || next === "preparing" || (!inApp && !canSave);
    if (browserSave) {
      browserSave.hidden = working || !offerBrowserSave;
      browserSave.disabled = browserSave.hidden || next === "preparing";
    }
    if (pause) {
      pause.hidden = !working;
      pause.disabled = !["active", "paused"].includes(next);
    }
    setText(pauseLabel, next === "paused" ? "继续下载" : "暂停");
    cancel.hidden = !working;
    cancel.disabled = !["active", "paused"].includes(next) && !(next === "saving" && canCancel);
  }

  function showConnection() {
    if (phase !== "active") return;
    if (window.navigator?.onLine === false) {
      showStatus("等待网络连接…", "网络恢复后会自动继续。");
    } else {
      showStatus("正在下载…");
    }
  }

  function updateProgress(update) {
    if (phase === "cancelling") return;
    const total = update.total || fileSize;
    showProgress(update.loaded, total, update.status === "done");
    if (update.status === "paused") {
      setPhase("paused");
      showStatus("已暂停", "已完成的分片会保留，未完成的分片将重新下载。");
    } else if (update.status === "saving" || update.status === "done") {
      setPhase("saving", { canCancel: update.status === "saving" && update.canCancel });
      showStatus("正在保存到本地…");
    } else if (phase === "paused") {
      return;
    } else if (window.navigator?.onLine === false) {
      showConnection();
    } else if (update.status === "cooldown") {
      showStatus("等待重试…", (update.cooldownSec || 1) + " 秒后继续");
    } else if (update.status === "retrying") {
      showStatus(update.segment ? "正在重试第 " + update.segment + " 片…" : "正在重试…",
        "已完成的分片不会重下。");
    } else if (update.loaded >= total) {
      showStatus("正在保存到本地…");
    } else {
      showStatus("正在下载…", [speedLabel(update.speedBps), etaLabel(update.etaSeconds)].filter(Boolean).join(" · "));
    }
  }

  setPhase("idle");
  setText(startLabel, startText);
  if (inApp) {
    setText(startLabel, "在系统浏览器中打开");
    showStatus("等待打开系统浏览器");
    showFeedback("notice", "请在系统浏览器中打开", "点击右上角菜单，选择「在浏览器中打开」。也可以复制链接后粘贴到系统浏览器。", { offerCopy: true });
  } else if (!canSave) {
    setPhase("blocked");
    showStatus("当前浏览器无法保存");
    showFeedback("notice", "当前浏览器无法流式保存此文件", browserHint, { offerCopy: true });
  }

  window.addEventListener?.("offline", showConnection);
  window.addEventListener?.("online", showConnection);

  copy.addEventListener("click", async () => {
    let copied = false;
    try { copied = await KVault.copy(window.location.href); } catch { /* Show a manual fallback. */ }
    setText(copyStatus, copied ? "链接已复制" : "复制失败，请手动复制地址栏中的链接。");
  });

  pause?.addEventListener("click", () => {
    if (!job) return;
    if (phase === "paused") {
      setPhase("active");
      job.resume();
      if (window.navigator?.onLine === false) showConnection();
      else showStatus("正在继续…");
    } else if (phase === "active") {
      job.pause();
    }
  });

  cancel.addEventListener("click", () => {
    if (!job || cancel.disabled) return;
    focusControls ||= document.activeElement === cancel;
    setPhase("cancelling");
    showStatus("正在取消…");
    job.cancel();
  });

  async function startDownload(trigger, useBrowserStorage = false) {
    if (inApp) {
      KVault.guardDownload(window.location.href, fileName);
      return;
    }
    if (trigger.disabled || trigger.hidden) return;

    focusControls = document.activeElement === trigger;
    setPhase("preparing");
    feedback.hidden = true;
    showProgress(0, fileSize);
    showStatus("正在准备…");
    const url = new URL(window.location.href);
    url.searchParams.delete("dl");
    url.searchParams.delete("preview");
    let writable;
    let preparing = true;
    let resultPhase = "idle";
    try {
      // Open the save picker in the click handler to retain user activation.
      const prepared = await KVault.prepareResumableDownload(url.href, fileName, fileSize, "direct", { useBrowserStorage });
      writable = prepared.writable;
      preparing = false;
      setPhase("active");
      showConnection();
      job = KVault.downloadResumable(prepared.url, {
        fileName, writable, requireTelegramChunks: true, reportSaving: true, onProgress: updateProgress,
      });
      if (focusControls && [document.body, trigger].includes(document.activeElement)) (pause || cancel).focus();

      const result = await job.promise;
      if (result?.fallbackNative) {
        if (!KVault.canFallbackToNativeDownload(result, true)) {
          throw new Error("当前浏览器无法保存此文件，请换用支持文件写入的浏览器");
        }
        const nativeUrl = new URL(prepared.url, window.location.href);
        nativeUrl.searchParams.set("dl", "1");
        if (KVault.guardDownload(nativeUrl.href, fileName)) return;
        showStatus("已交给浏览器下载");
        showFeedback("notice", "文件已不在 Telegram", "已切换浏览器原生下载，请查看浏览器的下载记录。");
        setText(startLabel, "重新下载");
        window.location.assign(nativeUrl.href);
      } else {
        resultPhase = "done";
        showProgress(result?.size || fileSize, result?.size || fileSize, true);
        showStatus("下载完成");
        showFeedback("success", "下载完成", "请在浏览器的下载记录或所选保存位置查看文件。");
        setText(startLabel, "重新下载");
      }
    } catch (error) {
      if (!job && writable && typeof writable.abort === "function") {
        try { await writable.abort(); } catch (_) {}
      }
      const feedbackState = KVault.downloadErrorFeedback(error, preparing);
      if (feedbackState.kind === "save-cancelled" || feedbackState.kind === "cancelled") {
        showProgress(0, fileSize);
        const cancelled = feedbackState.kind === "cancelled";
        showStatus(feedbackState.message, cancelled ? "再次开始将从头下载。"
          : offerBrowserSave && !useBrowserStorage ? "可重新选择保存位置，或点击「由浏览器保存」。" : "");
        if (cancelled) resultPhase = "cancelled";
        setText(startLabel, startText);
      } else {
        resultPhase = "error";
        const message = feedbackState.message;
        const id = /\s*·\s*下载编号 ([a-f0-9-]{36})$/i.exec(message);
        showStatus("下载失败", "重新下载会从头开始。");
        showFeedback("error", "下载失败", (id ? message.slice(0, id.index) : message) +
          (needsStorage && !writable ? " " + browserHint : ""), { id: id?.[1] });
        setText(startLabel, "重新下载");
      }
    } finally {
      job = null;
      const target = document.activeElement;
      const restoreFocus = (pause && target === pause) || target === cancel || (focusControls && target === document.body);
      setPhase(resultPhase);
      if (restoreFocus) trigger.focus();
      focusControls = false;
    }
  }

  start.addEventListener("click", () => startDownload(start));
  browserSave?.addEventListener("click", () => startDownload(browserSave, true));
})();
