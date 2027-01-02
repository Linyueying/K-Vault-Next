// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
(function () {
  "use strict";

  const panel = /** @type {HTMLElement|null} */ (document.querySelector("[data-direct-download]"));
  const { KVault } = window;
  if (!panel || !KVault) return;

  const element = (name) => document.getElementById("download-" + name);
  const simple = panel.dataset.autoPage === "true";
  // Keep the server-rendered manual link available if any required script did not load.
  if (simple && (typeof KVault.detectInAppBrowser !== "function" ||
      typeof KVault.scheduleDownload !== "function" || typeof KVault.canStageTelegramDownload !== "function")) return;
  const fileName = document.getElementById("file-name").textContent;
  const icon = element("file-icon");
  if (icon && KVault.fileIconClass) {
    const glyph = document.createElement("i");
    glyph.className = KVault.fileIconClass(fileName);
    glyph.setAttribute("aria-hidden", "true");
    icon.replaceChildren(glyph);
  }
  const fileSize = Number(panel.dataset.fileSize);
  const progress = /** @type {HTMLProgressElement|null} */ (element("progress"));
  const fill = element("fill");
  const percentage = element("percent");
  const bytes = element("bytes");
  const detail = element("detail");
  const status = element("status");
  const start = /** @type {HTMLButtonElement|null} */ (element("start"));
  const startLabel = element("start-label");
  const browserSave = /** @type {HTMLButtonElement|null} */ (element("browser-save"));
  const live = /** @type {HTMLButtonElement|null} */ (element("live"));
  const liveNote = element("live-note");
  const liveCounts = element("live-counts");
  const pause = /** @type {HTMLButtonElement|null} */ (element("pause"));
  const pauseLabel = element("pause-label");
  const cancel = /** @type {HTMLButtonElement|null} */ (element("cancel"));
  const feedback = element("feedback");
  const feedbackTitle = element("feedback-title");
  const feedbackMessage = element("feedback-message");
  const reference = element("reference");
  const referenceId = element("reference-id");
  const copy = element("copy");
  const copyStatus = element("copy-status");
  const autoCopy = element("auto-copy");
  const autoManual = element("auto-manual");
  const autoTarget = simple && window.location.search === "?autodownload=1"
    ? window.location.origin + window.location.pathname : null;
  const inApp = KVault.detectInAppBrowser();
  const browserHint = "请用系统浏览器打开此链接，并确保设备存储空间充足。";
  const needsStorage = fileSize > KVault.downloadBlobBudget;
  const canChooseFile = typeof window.showSaveFilePicker === "function";
  const canStageFile = needsStorage && KVault.canStageTelegramDownload();
  const offerBrowserSave = !simple && !inApp && needsStorage && canChooseFile && canStageFile;
  const canSave = !needsStorage || canChooseFile || canStageFile;
  // The server only renders this control on eligible, operator-enabled pages.
  const liveAttachment = panel.dataset.liveAttachment === "true";
  let offerLive = Boolean(live && !inApp && KVault.canOfferTelegramLive?.(liveAttachment) === true);
  const startText = simple && needsStorage && canChooseFile ? "选择保存位置"
    : !canChooseFile && canStageFile ? "由浏览器保存" : "开始下载";
  let job = null;
  let phase = "idle";
  let focusControls = false;
  let usingLive = false;
  let deliveredBytes = 0;

  function setText(node, message) {
    if (node && node.textContent !== message) node.textContent = message;
  }

  function showStatus(message, secondary = "") {
    setText(status, message);
    setText(detail, secondary);
  }

  function showProgress(loaded, total, complete = false) {
    if (simple) return;
    const received = Math.max(0, Math.min(total, Number(loaded) || 0));
    const ratio = total > 0 ? received / total : 0;
    const percent = complete ? 100 : Math.min(99, Math.floor(ratio * 100));
    progress.max = total || 1;
    progress.value = received;
    setText(percentage, percent + "%");
    fill.style.transform = "scaleX(" + (complete ? 1 : ratio) + ")";
    if (usingLive) return; // the live status labels writer-confirmed bytes, not network bytes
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

  function liveBytes(value) {
    const n = Math.max(0, Number(value) || 0);
    if (n < 1024) return n + " B";
    const units = ["KiB", "MiB", "GiB"];
    const index = Math.min(units.length - 1, Math.floor(Math.log2(n) / 10) - 1);
    return (n / 1024 ** (index + 1)).toFixed(1) + " " + units[index];
  }

  function showLiveProgress(update) {
    const total = update.total || fileSize;
    deliveredBytes = update.emittedBytes ?? deliveredBytes;
    showProgress(deliveredBytes, total);
    setText(bytes, "已交付 " + liveBytes(deliveredBytes) + " / " + liveBytes(total));
    if (liveCounts) {
      liveCounts.hidden = false;
      setText(liveCounts, "已验证 " + liveBytes(update.verifiedBytes) +
        " · 网络已接收 " + liveBytes(update.receivedBytes) + "（含重试）");
    }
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
    const working = ["connecting", "active", "paused", "saving", "cancelling"].includes(next);
    start.hidden = working || (simple && ["blocked", "preparing"].includes(next));
    if (autoManual) autoManual.hidden = next !== "blocked";
    start.disabled = working || next === "preparing" || (!inApp && !canSave);
    if (browserSave) {
      browserSave.hidden = working || !offerBrowserSave;
      browserSave.disabled = browserSave.hidden || next === "preparing";
    }
    if (live) {
      live.hidden = !offerLive || working;
      live.disabled = live.hidden || next === "preparing";
      if (liveNote) liveNote.hidden = !offerLive || (working && !usingLive) || next === "done" || next === "handed-off";
    }
    if (pause) {
      pause.hidden = simple || !working || next === "connecting";
      pause.disabled = !["active", "paused"].includes(next);
    }
    setText(pauseLabel, next === "paused" ? "继续下载" : "暂停");
    cancel.disabled = !["connecting", "active", "paused"].includes(next) && !(next === "saving" && canCancel);
    cancel.hidden = !working || (simple && cancel.disabled);
  }

  function showConnection() {
    if (phase !== "active") return;
    if (window.navigator?.onLine === false) {
      showStatus("等待网络连接…", "网络恢复后会自动继续。");
    } else {
      showStatus(usingLive && !deliveredBytes ? "正在下载并校验第 1 片…" : "正在下载…");
    }
  }

  function updateProgress(update) {
    if (phase === "cancelling") return;
    if (usingLive) {
      if (liveAttachment) {
        setPhase("connecting");
        showStatus(update.status === "offline" ? "等待网络恢复…" : update.status === "retrying" || update.status === "cooldown"
          ? "等待重试…" : "正在准备流式下载…");
        return;
      }
      showLiveProgress(update);
      if (update.status === "preparing") {
        setPhase("connecting");
        showStatus("正在准备流式下载…");
      } else if (update.status === "paused") {
        setPhase("paused");
        showStatus("已暂停", "继续时将复用已验证的分片。");
      } else if (update.status === "saving" || update.status === "done") {
        setPhase("saving", { canCancel: update.status !== "done" && update.canCancel });
        showStatus("正在完成浏览器交付…");
      } else if (phase !== "paused") {
        setPhase("active");
        if (update.status === "offline" || window.navigator?.onLine === false) {
          showStatus("等待网络恢复…", "网络恢复后继续。");
        } else if (update.status === "cooldown") {
          showStatus("等待重试…", (update.cooldownSec || 1) + " 秒后继续");
        } else if (update.status === "retrying") {
          showStatus("正在重试分片…", "已验证的分片不会重下。");
        } else if (!deliveredBytes) {
          showStatus("正在下载并校验第 1 片…");
        } else {
          const speed = speedLabel(update.speedBps);
          showStatus("正在交付浏览器…", [speed && "网络 " + speed, etaLabel(update.etaSeconds)].filter(Boolean).join(" · "));
        }
      }
      return;
    }
    const total = update.total || fileSize;
    showProgress(update.loaded, total, update.status === "done");
    if (update.status === "paused") {
      setPhase("paused");
      showStatus("已暂停", "请保持本页打开，继续时会从已保留的位置下载。");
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
      showStatus("正在下载…", simple ? "" : [speedLabel(update.speedBps), etaLabel(update.etaSeconds)].filter(Boolean).join(" · "));
    }
  }

  setPhase("idle");
  setText(startLabel, startText);
  if (inApp) {
    setText(startLabel, "在系统浏览器中打开");
    showStatus("等待打开系统浏览器");
    showFeedback("notice", "请在系统浏览器中打开", "点击右上角菜单，选择「在浏览器中打开」。也可以复制链接后粘贴到系统浏览器。", { offerCopy: true });
  } else if (!canSave && !offerLive) {
    setPhase("blocked");
    showStatus("当前浏览器无法保存");
    showFeedback("notice", "当前浏览器无法流式保存此文件", browserHint, { offerCopy: true });
  }

  window.addEventListener?.("offline", showConnection);
  window.addEventListener?.("online", showConnection);

  copy.addEventListener("click", async () => {
    let copied = false;
    try { copied = await KVault.copy(KVault.downloadGuideUrl(window.location.href)); } catch { /* Show a manual fallback. */ }
    setText(copyStatus, copied ? "链接已复制" : "复制失败，请手动复制地址栏中的链接。");
  });

  autoCopy?.addEventListener("click", async () => {
    // The route only offers this control on a clean, public /file/ landing.
    const link = new URL(window.location.origin + window.location.pathname);
    link.search = "?autodownload=1";
    let copied = false;
    try { copied = await KVault.copy(link.href); } catch { /* Offer a normal selectable link. */ }
    element("auto-link").hidden = copied;
    setText(element("auto-copy-status"), copied ? "已复制" : "未能复制。");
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

  async function startDownload(trigger, useBrowserStorage = false, liveTelegram = false) {
    if (trigger.disabled || trigger.hidden) return;
    focusControls = document.activeElement === trigger;
    usingLive = liveTelegram;
    deliveredBytes = 0;
    let resultPhase = "idle";
    try {
      // This marker is emitted by the authenticated collection manager, never
      // inferred from a URL or set on public file/share landing pages.
      const adminReview = panel.dataset.adminReview === "authenticated";
      if (adminReview) {
        try { window.KVaultTransferCenter?.setHistoryEnabled(true); } catch (_) { /* recording is optional */ }
      }
      const outcome = await KVault.scheduleDownload({
        url: autoTarget || window.location.href, guideUrl: autoTarget || window.location.href, fileName, size: fileSize,
        source: "direct", telegram: true, quiet: true, useBrowserStorage, liveTelegram,
        liveAttachment: liveTelegram && liveAttachment, trackTransfer: adminReview,
        onPrepare: () => {
          setPhase("preparing");
          feedback.hidden = true;
          if (liveCounts) liveCounts.hidden = !liveTelegram || liveAttachment;
          if (liveTelegram && !liveAttachment) showLiveProgress({ emittedBytes: 0, total: fileSize });
          else showProgress(0, fileSize);
          showStatus(liveTelegram ? "正在准备流式下载…" : "正在准备…");
        },
        onJob: (activeJob) => {
          job = activeJob;
          setPhase(liveTelegram ? "connecting" : "active");
          if (!liveTelegram) showConnection();
          if (focusControls && [document.body, trigger].includes(document.activeElement)) (simple || liveTelegram ? cancel : pause || cancel).focus();
        },
        onProgress: updateProgress,
      });
      if (outcome.kind === "guided") return;
      if (liveTelegram && liveAttachment && (outcome.kind === "duplicate" ||
          (outcome.kind === "handed-off" && outcome.method === "telegram-attachment"))) {
        resultPhase = "handed-off";
        showStatus("已请求系统下载");
        showFeedback("notice", "请在弹窗中确认保存", "进度和最终保存结果请查看系统下载列表。");
        setText(live, "重新流式下载（实验）");
        return;
      }
      if ("method" in outcome && outcome.method === "telegram-live") {
        /** @type {Partial<KVaultDownloadFeedback>} */
        const feedback = ("feedback" in outcome && outcome.feedback) || {};
        const otherMethod = canSave ? "可点击下方常规下载按钮，另行开始。" : browserHint;
        if (canSave) setText(startLabel, canChooseFile && needsStorage ? "选择保存位置（常规下载）" : "使用常规下载");
        if (outcome.kind === "handed-off") {
          resultPhase = "done";
          const size = outcome.size || fileSize;
          showProgress(size, size, true);
          setText(bytes, "已交付 " + liveBytes(size) + " / " + liveBytes(size));
          showStatus("已交付浏览器，请在下载列表查看保存结果");
          showFeedback("notice", "浏览器已接收全部文件内容", "此页无法确认最终是否写入磁盘，现在可以关闭此页。");
        } else if (outcome.kind === "live-unavailable") {
          resultPhase = "unavailable";
          if (liveAttachment || (outcome.error && typeof outcome.error === "object" && "reason" in outcome.error && outcome.error.reason === "disabled")) offerLive = false;
          showStatus(feedback.message || "流式下载不可用");
          showFeedback("notice", "未启动浏览器下载", otherMethod, { offerCopy: !canSave });
        } else if (outcome.kind === "cancelled") {
          resultPhase = "cancelled";
          // Some browsers conceal that a separate manager will reopen the URL.
          const stoppedEarly = outcome.attachmentAttempted && phase !== "cancelling" && !deliveredBytes;
          showStatus(stoppedEarly ? "浏览器已停止接收流式下载" : "已取消流式下载");
          showFeedback("notice", outcome.attachmentAttempted ? "请检查浏览器下载列表" : "下载已取消",
            stoppedEarly ? "若下载器提示 HTTP Data Error，请使用常规下载或更换浏览器。未自动重新开始。"
              : "未自动重新开始。再次下载将从头开始。");
        } else {
          resultPhase = "error";
          const title = outcome.attachmentAttempted ? "本次下载已中断，请检查浏览器下载列表" : "未能启动流式下载";
          showStatus(title);
          const why = feedback.message && feedback.message !== title ? feedback.message + "。" : "";
          showFeedback("error", title, why + (canSave ? "不会自动开始另一份下载。可重新流式下载或手动选择其他方式。"
            : "不会自动开始另一份下载。可以手动重新下载，也可以换用系统浏览器。"), { id: feedback.id, offerCopy: !canSave });
        }
        if (offerLive) setText(live, "重新流式下载（实验）");
        return;
      }
      if (outcome.kind === "duplicate") {
        showStatus("已有下载任务，未重复启动", "请查看浏览器下载记录或稍后重试。");
        feedback.hidden = true;
        setText(startLabel, startText);
      } else if (outcome.kind === "handed-off") {
        showStatus("已交给浏览器下载");
        showFeedback("notice", "文件已不在 Telegram", "已切换浏览器原生下载，请查看浏览器的下载记录。");
        setText(startLabel, "重新下载");
      } else if (outcome.kind === "saved") {
        resultPhase = "done";
        showProgress(outcome.size || fileSize, outcome.size || fileSize, true);
        if (simple) {
          // A normal Blob save can be declined silently by the browser, even after all bytes arrived.
          showStatus("文件已接收，请在浏览器下载列表确认保存。");
          setText(startLabel, "未保存？重新下载");
        } else {
          showStatus("下载完成");
          showFeedback("success", "下载完成", "请在浏览器的下载记录或所选保存位置查看文件。");
          setText(startLabel, "重新下载");
        }
      } else if (outcome.kind === "save-cancelled" || outcome.kind === "cancelled") {
        showProgress(0, fileSize);
        const cancelled = outcome.kind === "cancelled";
        showStatus(outcome.feedback.message, cancelled ? "再次开始将从头下载。"
          : offerBrowserSave && !useBrowserStorage ? "可重新选择保存位置，或点击「由浏览器保存」。" : "");
        if (cancelled) resultPhase = "cancelled";
        setText(startLabel, startText);
      } else {
        resultPhase = "error";
        const message = ("feedback" in outcome && outcome.feedback?.message) || ("message" in outcome && outcome.message) || "下载未开始";
        const id = /\s*·\s*下载编号 ([a-f0-9-]{36})$/i.exec(message);
        showStatus("下载失败", "重新下载会从头开始。");
        showFeedback("error", "下载失败", (id ? message.slice(0, id.index) : message) +
          (needsStorage ? " " + browserHint : ""), { id: id?.[1] });
        setText(startLabel, "重新下载");
      }
    } catch (err) {
      if (!simple) throw err;
      resultPhase = "error";
      showStatus("无法启动或完成下载", "请检查浏览器下载列表后再手动重试。");
      setText(startLabel, "重新下载");
    } finally {
      job = null;
      const target = document.activeElement;
      const restoreFocus = (pause && target === pause) || target === cancel || (focusControls && target === document.body);
      setPhase(resultPhase);
      if (restoreFocus) (trigger.hidden ? (!start.disabled ? start : copy) : trigger).focus();
      usingLive = false;
      focusControls = false;
    }
  }

  start.addEventListener("click", () => startDownload(start));
  browserSave?.addEventListener("click", () => startDownload(browserSave, true));
  live?.addEventListener("click", () => startDownload(live, false, true));

  if (autoTarget && phase === "idle" && !inApp && canSave) {
    const navigation = /** @type {PerformanceNavigationTiming|undefined} */ (window.performance?.getEntriesByType?.("navigation")?.[0]);
    const needsPicker = needsStorage && canChooseFile;
    showStatus(needsPicker ? "请选择保存位置后下载。" : "未自动启动，请点击" + startText + "。");
    if (panel.dataset.autoStart !== "true" || window.top !== window || window.location.hash ||
        document.visibilityState !== "visible" || ("prerendering" in document && document.prerendering) ||
        navigation?.type !== "navigate" || needsPicker) return;
    // Consume this navigation's intent before the first byte request. Reload, Back and cancelled jobs stay manual.
    try { window.history.replaceState(window.history.state, "", window.location.pathname); } catch { return; }
    void startDownload(start);
  }
})();
