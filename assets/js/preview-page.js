
    (() => {
      "use strict";

      const IMAGE_EXTS = new Set(["jpg", "jpeg", "jfif", "pjpeg", "pjp", "png", "apng", "gif", "webp", "bmp", "tif", "tiff", "svg", "ico", "avif", "heic", "heif", "jxl"]);
      const VIDEO_EXTS = new Set(["mp4", "webm", "ogg", "ogv", "mov", "m4v", "m3u8", "avi", "mkv", "wmv", "flv", "3gp", "ts", "mts", "m2ts"]);
      const AUDIO_EXTS = new Set(["mp3", "mpeg", "wav", "ogg", "oga", "flac", "aac", "m4a", "opus", "weba", "midi", "mid", "wma", "ape", "aif", "aiff"]);
      const MARKDOWN_EXTS = new Set(["md", "markdown", "mdown"]);
      const JSON_EXTS = new Set(["json", "jsonc", "json5", "ipynb"]);
      const TABLE_EXTS = new Set(["csv", "tsv"]);
      const ARCHIVE_EXTS = new Set(["zip", "zipx", "jar", "war", "ear", "apk", "cbz", "cbr", "rar", "7z", "tar", "tgz", "gz", "gzip", "bz2", "bzip2", "tbz", "tbz2", "xz", "txz", "lzma", "zst", "tzst", "cab", "ar", "cpio", "iso", "xar", "lha", "lzh"]);
      const LOCAL_ARCHIVE_EXTS = new Set(["zip", "jar", "tar", "tgz", "gz", "gzip"]);
      const FONT_EXTS = new Set(["ttf", "otf", "woff", "woff2"]);
      const EMAIL_EXTS = new Set(["eml", "msg", "mbox"]);
      const DRAWING_EXTS = new Set(["drawio", "dio", "excalidraw", "mermaid", "mmd", "plantuml", "puml"]);
      const GEO_EXTS = new Set(["geojson", "kml", "gpx", "shp"]);
      const MODEL_EXTS = new Set(["glb", "gltf", "obj", "stl", "ply", "fbx", "dae", "3ds", "3mf", "amf", "usd", "usda", "usdc", "usdz", "kmz", "pcd", "wrl", "vrml", "xyz", "vtk", "vtp", "step", "stp", "iges", "igs", "ifc", "3dm"]);
      const CAD_EXTS = new Set(["dwg", "dxf", "dwf", "dwfx", "xps"]);
      const EBOOK_EXTS = new Set(["epub", "umd"]);
      const MINDMAP_EXTS = new Set(["xmind"]);
      const TYPESET_EXTS = new Set(["ofd", "typ", "typst"]);
      const EDA_EXTS = new Set(["olb", "dra", "gds", "oas", "oasis"]);
      const DATA_ASSET_EXTS = new Set(["psd", "ai", "eps", "sqlite", "sqlite3", "db", "parquet", "avro", "wasm", "webarchive"]);
      const SUMMARY_EXTS = new Set([
        ...DATA_ASSET_EXTS, ...CAD_EXTS, ...TYPESET_EXTS, ...MINDMAP_EXTS, ...DRAWING_EXTS,
        ...EBOOK_EXTS, ...GEO_EXTS, ...MODEL_EXTS, ...EDA_EXTS
      ]);
      const TEXT_EXTS = new Set([
        "txt", "xml", "html", "htm", "css", "js", "mjs", "ts", "tsx", "jsx", "vue",
        "py", "java", "c", "cpp", "h", "hpp", "go", "rs", "sh", "bat", "ps1", "sql",
        "yaml", "yml", "toml", "ini", "conf", "cfg", "log", "patch", "diff", "bundle", "bdl",
        "proto", "hcl", "tex", "gv", "graphql", "http", "rb", "swift", "kt", "kts", "php", "cs",
        "cjs", "bash", "cc"
      ]);
      const OFFICE_KIND_BY_EXT = {
        docx: "docx", docm: "docx", dotx: "docx", dotm: "docx",
        xlsx: "xlsx", xlsm: "xlsx", xltx: "xlsx", xltm: "xlsx",
        pptx: "pptx", pptm: "pptx", ppsx: "pptx", ppsm: "pptx", potx: "pptx", potm: "pptx"
      };
      const OFFICE_COMPAT_EXTS = new Set(["doc", "dot", "rtf", "odt", "xls", "xlsb", "xlt", "xltm", "ods", "fods", "numbers", "ppt", "odp"]);
      const OPEN_XML_EXTS = new Set(Object.keys(OFFICE_KIND_BY_EXT));
      const ENHANCED_VIEWER_EXTS = new Set([
        ...OPEN_XML_EXTS, ...OFFICE_COMPAT_EXTS, "pdf", ...TYPESET_EXTS, ...ARCHIVE_EXTS, ...EMAIL_EXTS,
        ...CAD_EXTS, ...MODEL_EXTS, ...GEO_EXTS, ...MINDMAP_EXTS, ...DRAWING_EXTS, ...EBOOK_EXTS,
        ...DATA_ASSET_EXTS, ...EDA_EXTS, "m3u8", "midi", "mid", "heic", "heif", "jxl"
      ]);
      const FILE_VIEWER_CDN = "https://cdn.jsdelivr.net/npm/@file-viewer/web-full@latest/dist/flyfish-file-viewer-web-full.iife.js";
      let enhancedViewerPromise = null;

      const params = new URLSearchParams(window.location.search);
      const state = {
        fileUrl: "",
        /* 带密码的请求地址：所有对 /file/:id 的读取都用它，state.fileUrl 保持干净用于复制直链 */
        authUrl: "",
        password: String(params.get("password") || ""),
        requiresDescription: false,
        skipOfficeOnline: false,
        textLimit: KVaultPreviewRead.INITIAL_BYTES,
        textTruncated: false,
        fileName: "",
        fileSize: Number(params.get("size") || 0),
        contentType: "",
        kind: "unsupported",
        extension: "",
        autoplay: params.get("autoplay") === "1" || params.get("autoplay") === "true",
        defer: params.get("defer") === "1" || params.get("defer") === "true"
      };

      const els = {
        viewer: document.getElementById("viewer"),
        fileName: document.getElementById("fileName"),
        fileType: document.getElementById("fileType"),
        fileSize: document.getElementById("fileSize"),
        copyBtn: document.getElementById("copyBtn"),
        openBtn: document.getElementById("openBtn"),
        downloadBtn: document.getElementById("downloadBtn")
      };

      if (params.get("embed") === "1" || params.get("embed") === "true") {
        document.body.classList.add("embed");
      }

      const inQuickLook = params.get("quickLook") === "1" && window.parent !== window;
      function requestQuickLookAction(action) {
        if (inQuickLook) window.parent.postMessage({ type: "kvault-quick-look", action }, location.origin);
      }
      const back = document.getElementById("previewBack");
      back.addEventListener("click", event => {
        if (!document.referrer || new URL(document.referrer).origin !== location.origin) return;
        event.preventDefault();
        history.back();
      });
      window.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key !== "Escape" &&
            event.target.closest?.("input, textarea, select, [contenteditable], video, audio")) return;
        const action = { Escape: "close", ArrowLeft: "previous", ArrowRight: "next" }[event.key];
        if (inQuickLook && action) {
          if (action !== "close" && event.target.closest?.(".table-scroll, .text-view, .data-code")) return;
          event.preventDefault();
          requestQuickLookAction(action);
        }
        if (imageGestures && ["+", "=", "-", "0"].includes(event.key)) {
          event.preventDefault();
          imageGestures.zoom({ "+": 1.35, "=": 1.35, "-": 1 / 1.35, "0": 0 }[event.key]);
        }
      });

      els.copyBtn.addEventListener("click", copyDirectLink);
      els.openBtn.addEventListener("click", () => {
        if (state.authUrl) window.open(state.authUrl, "_blank", "noopener,noreferrer");
      });
      els.downloadBtn.addEventListener("click", downloadFile);

      let previewRequests = new AbortController();
      let imageGestures = null;
      window.addEventListener("pagehide", () => {
        previewRequests.abort();
        clearViewer();
      });
      window.addEventListener("pageshow", event => {
        if (event.persisted) {
          previewRequests = new AbortController();
          init();
        }
      });
      init();

      async function init() {
        try {
          state.fileUrl = resolveRequestedUrl();
          if (!state.fileUrl) {
            showStatus("缺少预览参数", "请提供 file、f 或 url 参数。", "error");
            return;
          }
          if (getLocalFileId(state.fileUrl)) {
            const url = new URL(state.fileUrl);
            state.password ||= url.searchParams.get("password") || "";
            url.searchParams.delete("password");
            url.searchParams.delete("dl");
            state.fileUrl = url.href;
          }
          setFilePassword(state.password);
          const title = params.get("title") || params.get("name");
          state.fileName = title || fileNameFromUrl(state.fileUrl) || "download";
          updatePreviewKind();
          state.requiresDescription = (Boolean(getLocalFileId(state.fileUrl)) && !title) || state.kind === "unsupported";
          if (state.requiresDescription && !state.defer) {
            await hydrateFileInfo();
            updatePreviewKind();
          }
          if (state.defer) renderDeferredGate();
          else await renderPreview();
        } catch (error) {
          handlePreviewError(error);
        }
      }

      function updatePreviewKind() {
        state.extension = getExtension(state.fileName) || getExtension(urlPathName(state.fileUrl));
        state.kind = getPreviewKind(state.extension, state.contentType);
        updateHeader();
      }

      function handlePreviewError(error) {
        if (error.name === "AbortError" || error.name === "PreviewAccessError") return;
        showStatus("预览加载失败", error.message || "文件无法预览。", "error");
      }

      function resolveRequestedUrl() {
        const directUrl = params.get("url") || params.get("src");
        if (directUrl) return toAbsoluteUrl(directUrl);

        const file = params.get("file") || params.get("f") || params.get("id");
        if (!file) return "";
        if (/^https?:\/\//i.test(file) || file.startsWith("/")) return toAbsoluteUrl(file);
        return toAbsoluteUrl(`/file/${encodeURIComponent(file)}`);
      }

      function toAbsoluteUrl(value) {
        try {
          const url = new URL(value, window.location.origin);
          return ["http:", "https:", "blob:", "data:"].includes(url.protocol) ? url.href : "";
        } catch {
          return "";
        }
      }

      async function hydrateFileInfo() {
        const url = new URL(state.authUrl || state.fileUrl);
        if (!/^https?:$/.test(url.protocol)) return;
        if (getLocalFileId(url.href)) url.searchParams.set("preview", "1");
        const response = await fetch(url, { method: "HEAD", credentials: "include", signal: previewRequests.signal });
        if (handleAccessResponse(response)) throw previewAccessError();
        if (!response.ok) throw new Error("无法获取文件信息：HTTP " + response.status);
        state.requiresDescription = false;
        state.contentType = response.headers.get("Content-Type") || "";
        const size = Number(response.headers.get("Content-Length"));
        if (size > 0 && Number.isSafeInteger(size)) state.fileSize = size;
        const name = parseContentDisposition(response.headers.get("Content-Disposition") || "");
        if (name && !params.get("title") && !params.get("name")) state.fileName = name;
      }

      function previewAccessError() {
        return Object.assign(new Error("预览访问受限"), { name: "PreviewAccessError" });
      }

      function handleAccessResponse(response) {
        if (getLocalFileId(state.fileUrl) &&
            (response.status === 401 || (response.status === 403 && state.password))) {
          const message = state.password ? "密码不正确，请重试。" : "";
          setFilePassword("");
          renderPasswordGate(message);
          return true;
        }
        if (response.status === 410) {
          setFilePassword("");
          showStatus("链接已失效", "该分享链接已过期。", "error");
          return true;
        }
        return false;
      }

      /**
       * 把访问密码附加到同源 /file/:id 地址上；跨域地址一律不加，避免把密码泄露给第三方。
       */
      function buildAuthedUrl(url, password) {
        if (!password) return url;
        try {
          const parsed = new URL(url, window.location.origin);
          if (parsed.origin !== window.location.origin) return url;
          if (!parsed.pathname.startsWith("/file/")) return url;
          parsed.searchParams.set("password", password);
          return parsed.href;
        } catch {
          return url;
        }
      }

      function setFilePassword(password) {
        state.password = String(password || "");
        state.authUrl = buildAuthedUrl(state.fileUrl, state.password);
      }

      /** 所有对文件内容的读取都走这里，统一把 401/410 变成可交互的提示。 */
      async function fetchFileContent(label, options = {}) {
        const response = await fetch(state.authUrl || state.fileUrl, {
          credentials: "include", signal: previewRequests.signal, ...options
        });
        if (handleAccessResponse(response)) {
          response.body?.cancel().catch(() => {});
          throw previewAccessError();
        }
        if (!response.ok && !(options.headers && response.status === 416 &&
            response.headers.get("Content-Range") === "bytes */0")) {
          response.body?.cancel().catch(() => {});
          throw new Error(`${label}读取失败：HTTP ${response.status}`);
        }
        return response;
      }

      /**
       * 密码门：内联表单而不是 window.prompt —— 预览页经常被嵌在 iframe 里，
       * 原生 prompt 在嵌入场景下可能被浏览器拦截。
       */
      function renderPasswordGate(message = "") {
        els.viewer.className = "viewer";
        clearViewer();

        const gate = document.createElement("div");
        gate.className = "password-gate";

        const icon = document.createElement("div");
        icon.className = "password-gate-icon";
        icon.innerHTML = '<i class="fas fa-lock"></i>';
        gate.appendChild(icon);

        const title = document.createElement("strong");
        title.className = "password-gate-title";
        title.textContent = "该文件需要访问密码";
        gate.appendChild(title);

        const desc = document.createElement("span");
        desc.className = "password-gate-desc";
        desc.textContent = message || "请输入分享者提供的访问密码后重试。";
        gate.appendChild(desc);

        const form = document.createElement("form");
        form.className = "password-gate-form";

        const input = document.createElement("input");
        input.type = "password";
        input.autocomplete = "current-password";
        input.placeholder = "访问密码";
        form.appendChild(input);

        const submit = document.createElement("button");
        submit.type = "submit";
        submit.textContent = "解锁预览";
        form.appendChild(submit);
        gate.appendChild(form);

        const errorBox = document.createElement("span");
        errorBox.className = "password-gate-error";
        errorBox.hidden = true;
        gate.appendChild(errorBox);

        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          const value = input.value;
          if (!value) {
            errorBox.hidden = false;
            errorBox.textContent = "请输入密码。";
            return;
          }

          setFilePassword(value);
          submit.disabled = true;
          errorBox.hidden = true;

          try {
            await hydrateFileInfo();
            updatePreviewKind();
            await renderPreview();
          } catch (error) {
            handlePreviewError(error);
          }
        });

        els.viewer.appendChild(gate);
        input.focus();
      }

      function getLocalFileId(fileUrl) {
        try {
          const url = new URL(fileUrl);
          if (url.origin !== window.location.origin) return "";
          if (!url.pathname.startsWith("/file/")) return "";
          return decodeURIComponent(url.pathname.slice("/file/".length));
        } catch {
          return "";
        }
      }

      function fileNameFromUrl(fileUrl) {
        try {
          const url = new URL(fileUrl, window.location.origin);
          const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "");
          return last || "";
        } catch {
          return "";
        }
      }

      function urlPathName(fileUrl) {
        try {
          return new URL(fileUrl, window.location.origin).pathname;
        } catch {
          return fileUrl;
        }
      }

      function parseContentDisposition(value) {
        const encoded = value.match(/filename\*=UTF-8''([^;]+)/i);
        if (encoded) {
          try {
            return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ""));
          } catch {
            return "";
          }
        }

        const plain = value.match(/filename="?([^";]+)"?/i);
        if (!plain) return "";
        try {
          return decodeURIComponent(plain[1]);
        } catch {
          return plain[1];
        }
      }

      function getExtension(name) {
        const clean = String(name || "").split(/[?#]/)[0];
        const last = clean.split("/").pop() || "";
        const index = last.lastIndexOf(".");
        return index >= 0 ? last.slice(index + 1).toLowerCase() : "";
      }

      function getPreviewKind(ext, contentType) {
        const type = String(contentType || "").split(";")[0].trim().toLowerCase();
        if (type.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
        if (type.startsWith("video/") || VIDEO_EXTS.has(ext)) return "video";
        if (type.startsWith("audio/") || AUDIO_EXTS.has(ext)) return "audio";
        if (type === "application/pdf" || ext === "pdf") return "pdf";
        if (OPEN_XML_EXTS.has(ext)) return OFFICE_KIND_BY_EXT[ext];
        if (OFFICE_COMPAT_EXTS.has(ext)) return "office";
        if (EMAIL_EXTS.has(ext)) return "email";
        if (MARKDOWN_EXTS.has(ext)) return "markdown";
        if (JSON_EXTS.has(ext)) return "json";
        if (TABLE_EXTS.has(ext)) return "table";
        if (ARCHIVE_EXTS.has(ext)) return "archive";
        if (FONT_EXTS.has(ext)) return "font";
        if (SUMMARY_EXTS.has(ext)) return "summary";
        if (type.startsWith("text/") || TEXT_EXTS.has(ext)) return "text";
        return "unsupported";
      }

      function updateHeader() {
        document.title = `${state.fileName} | K-Vault`;
        els.fileName.textContent = state.fileName;
        els.fileType.textContent = displayTypeName(state.kind, state.extension);
        if (state.fileSize > 0) {
          els.fileSize.hidden = false;
          els.fileSize.textContent = formatSize(state.fileSize);
        }
      }

      function displayTypeName(kind, ext) {
        const suffix = ext ? ext.toUpperCase() : "文件";
        const names = {
          image: "图片",
          video: "视频",
          audio: "音频",
          pdf: "PDF",
          docx: "Word 文档",
          xlsx: "Excel 表格",
          pptx: "演示文稿",
          office: "Office 文档",
          email: "邮件",
          markdown: "Markdown 文档",
          json: "JSON 数据",
          table: "表格数据",
          archive: "压缩包",
          font: "字体",
          summary: "安全摘要",
          text: "文本"
        };
        return `${names[kind] || "暂不支持"} · ${suffix}`;
      }

      function formatSize(bytes) {
        return KVault.formatBytes(bytes);
      }

      function renderDeferredGate() {
        setViewerClass();
        clearViewer();

        const button = document.createElement("button");
        button.type = "button";
        button.className = "deferred-gate";

        const icon = document.createElement("span");
        icon.className = "gate-icon";
        icon.textContent = state.kind === "video" || state.kind === "audio" ? "▶" : "◉";

        const title = document.createElement("strong");
        title.textContent = "点击加载预览";

        const detail = document.createElement("span");
        const sizeText = state.fileSize > 0 ? ` · ${formatSize(state.fileSize)}` : "";
        detail.textContent = `${displayTypeName(state.kind, state.extension)}${sizeText}。预览器会在点击后再读取文件内容。`;

        button.append(icon, title, detail);
        button.addEventListener("click", async () => {
          state.defer = false;
          try {
            if (state.requiresDescription) {
              await hydrateFileInfo();
              updatePreviewKind();
            }
            await renderPreview();
          } catch (error) {
            handlePreviewError(error);
          }
        });

        els.viewer.appendChild(button);
      }

      async function renderPreview() {
        setViewerClass();
        const officeSource = getOfficeOnlineSource();
        if (officeSource && await canUseOfficeOnline(officeSource)) {
          renderOfficeOnlineChoice(officeSource);
          return;
        }
        if (previewRequests.signal.aborted) return;

        if (shouldUseEnhancedViewer()) {
          try {
            await renderEnhancedFileViewer();
            return;
          } catch (error) {
            console.warn("Enhanced viewer fallback:", error);
            setViewerClass();
          }
        }

        if (state.kind === "image") {
          renderImage();
        } else if (state.kind === "video") {
          renderVideo();
        } else if (state.kind === "audio") {
          renderAudio();
        } else if (state.kind === "pdf") {
          renderPdf();
        } else if (state.kind === "markdown") {
          await renderMarkdown();
        } else if (state.kind === "json") {
          await renderJson();
        } else if (state.kind === "table") {
          await renderTableData();
        } else if (state.kind === "archive") {
          await renderArchive();
        } else if (state.kind === "font") {
          await renderFont();
        } else if (state.kind === "email") {
          await renderEmail();
        } else if (state.kind === "office") {
          renderCapabilitySummary();
        } else if (state.kind === "summary") {
          renderCapabilitySummary();
        } else if (state.kind === "text") {
          await renderText();
        } else if (["docx", "xlsx", "pptx"].includes(state.kind)) {
          await renderOpenXml(state.kind);
        } else {
          showStatus("此格式暂不支持在线预览", "可以直接下载后用本地应用打开。");
        }
      }

      function getOfficeOnlineSource() {
        if (state.skipOfficeOnline || state.password || params.get("engine") === "local" ||
            !/^(docx?|xlsx?|pptx?)$/.test(state.extension) || !getLocalFileId(state.fileUrl)) return null;
        const source = new URL(state.fileUrl);
        return source.protocol === "https:" && !source.search && !source.hash &&
          !source.username && !source.password ? source : null;
      }

      async function canUseOfficeOnline(source) {
        const probe = new URL(source.href);
        probe.search = "?preview=1&office=1";
        try {
          const response = await fetch(probe, {
            method: "HEAD", credentials: "omit", cache: "no-store",
            referrerPolicy: "no-referrer", signal: previewRequests.signal,
          });
          return response.ok && response.headers.get("X-KVault-Office-Online") === "1";
        } catch {
          return false;
        }
      }

      function officePreviewButton(label, action, primary = false) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = primary ? "btn btn--primary" : "btn";
        button.textContent = label;
        button.onclick = action;
        return button;
      }

      async function useExistingOfficePreview() {
        state.skipOfficeOnline = true;
        try {
          await renderPreview();
        } catch (error) {
          handlePreviewError(error);
        }
      }

      function renderOfficeOnlineChoice(source) {
        showStatus("Office 文档预览", "使用在线预览时，Microsoft 将读取此公开文档。", "info");
        const actions = document.createElement("div");
        actions.className = "office-online-actions";
        const online = officePreviewButton("使用 Microsoft 在线预览", async () => {
          online.disabled = true;
          // Recheck eligibility before sending the URL, in case settings or access changed.
          const available = await canUseOfficeOnline(source);
          if (!actions.isConnected || previewRequests.signal.aborted) return;
          if (available) renderOfficeOnlineFrame(source);
          else await useExistingOfficePreview();
        }, true);
        actions.append(online, officePreviewButton("使用原有预览", useExistingOfficePreview));
        els.viewer.querySelector(".status").appendChild(actions);
      }

      function renderOfficeOnlineFrame(source) {
        clearViewer();
        els.viewer.classList.add("office-online");

        const viewer = new URL("https://view.officeapps.live.com/op/embed.aspx");
        viewer.searchParams.set("src", source.href);
        const frame = document.createElement("iframe");
        frame.className = "office-online-frame";
        frame.title = "Microsoft Office 在线预览 · " + state.fileName;
        frame.referrerPolicy = "no-referrer";
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
        frame.src = viewer.href;

        const actions = document.createElement("div");
        actions.className = "office-online-actions";
        actions.append(
          officePreviewButton("使用原有预览", useExistingOfficePreview),
          officePreviewButton("下载文件", downloadFile)
        );
        els.viewer.append(frame, actions);
      }

      function shouldUseEnhancedViewer() {
        if (state.kind === "pdf" || !ENHANCED_VIEWER_EXTS.has(state.extension)) return false;
        if (params.get("engine") === "local") return false;
        if (/^data:/i.test(state.fileUrl)) return false;
        return true;
      }

      async function renderEnhancedFileViewer() {
        showStatus("正在启动增强预览", "命中重型业务附件，将按需加载专用浏览器端渲染器。");
        await loadEnhancedViewerEngine();

        clearViewer();
        els.viewer.className = "viewer enhanced";
        els.viewer.dataset.kind = state.kind;

        const wrapper = document.createElement("div");
        wrapper.className = "enhanced-view";
        const shell = document.createElement("div");
        shell.className = "enhanced-shell";
        const viewer = document.createElement("flyfish-file-viewer");
        viewer.setAttribute("src", state.authUrl || state.fileUrl);
        viewer.setAttribute("theme", "light");
        viewer.setAttribute("toolbar-position", "bottom-right");
        viewer.setAttribute("filename", state.fileName);
        viewer.style.display = "block";
        viewer.style.width = "100%";
        viewer.style.height = "100%";
        viewer.style.minHeight = "inherit";
        shell.appendChild(viewer);
        wrapper.appendChild(shell);
        els.viewer.appendChild(wrapper);
      }

      async function loadEnhancedViewerEngine() {
        if (customElements.get("flyfish-file-viewer")) return;
        if (!enhancedViewerPromise) {
          enhancedViewerPromise = new Promise((resolve, reject) => {
            const existing = document.querySelector("script[data-file-viewer-engine]");
            if (existing) {
              existing.addEventListener("load", resolve, { once: true });
              existing.addEventListener("error", () => reject(new Error("增强预览脚本加载失败。")), { once: true });
              return;
            }

            const script = document.createElement("script");
            script.src = params.get("engineCdn") || FILE_VIEWER_CDN;
            script.async = true;
            script.dataset.fileViewerEngine = "1";
            script.onload = resolve;
            script.onerror = () => reject(new Error("增强预览脚本加载失败。"));
            document.head.appendChild(script);
          }).then(() => customElements.whenDefined("flyfish-file-viewer"));
        }
        await Promise.race([
          enhancedViewerPromise,
          new Promise((_, reject) => window.setTimeout(() => reject(new Error("增强预览启动超时。")), 12000))
        ]);
      }

      function setViewerClass() {
        els.viewer.className = "viewer";
        els.viewer.dataset.kind = state.kind;
        if (state.kind === "image" || state.kind === "video" || state.kind === "audio") {
          els.viewer.classList.add("media");
        }
      }

      function clearViewer() {
        imageGestures?.dispose();
        imageGestures = null;
        for (const media of els.viewer.querySelectorAll("video, audio")) {
          media.onerror = null;
          media.removeAttribute("src");
          media.load();
        }
        els.viewer.replaceChildren();
      }

      async function showNativeFailure(element, title, detail) {
        if (!element.isConnected || previewRequests.signal.aborted) return;
        if (getLocalFileId(state.fileUrl)) {
          try {
            await hydrateFileInfo();
          } catch (error) {
            if (error.name === "AbortError" || error.name === "PreviewAccessError") return;
          }
        }
        if (element.isConnected) showStatus(title, detail, "error");
      }

      function renderImage() {
        clearViewer();
        const surface = document.createElement("div");
        surface.className = "ql-image-surface";
        const image = document.createElement("img");
        image.className = "preview-image";
        image.alt = state.fileName;
        image.decoding = "async";
        image.draggable = false;
        image.onerror = () => showNativeFailure(image, "图片加载失败", "文件不存在、无权限或浏览器不支持该图片格式。");
        let thumb = null;
        const source = new URL(state.fileUrl);
        if (params.get("thumb") === "1" && getLocalFileId(source.href) && !source.search && !state.password) {
          thumb = document.createElement("img");
          thumb.className = "preview-image-placeholder";
          thumb.alt = "";
          thumb.onerror = () => thumb.remove();
          thumb.src = KVault.thumbUrl(source.href) + "?thumbOnly=1";
          surface.appendChild(thumb);
        }
        const controls = document.createElement("div");
        controls.className = "ql-zoom-tools ql-inline-zoom";
        controls.hidden = true;
        controls.innerHTML = `
          <button class="ql-button" type="button" aria-label="缩小" title="缩小"><span class="ql-glyph" aria-hidden="true">−</span></button>
          <button class="ql-button ql-zoom-value" type="button" aria-label="还原缩放" title="还原缩放">100%</button>
          <button class="ql-button" type="button" aria-label="放大" title="放大"><i class="fas fa-plus" aria-hidden="true"></i></button>`;
        const [smaller, reset, larger] = controls.children;
        smaller.disabled = reset.disabled = true;
        smaller.onclick = () => imageGestures?.zoom(1 / 1.35);
        reset.onclick = () => imageGestures?.zoom(0);
        larger.onclick = () => imageGestures?.zoom(1.35);
        image.onload = () => {
          if (!image.isConnected) return;
          thumb?.remove();
          controls.hidden = false;
          imageGestures = KVaultPreviewGestures.attach(surface, image, {
            swipe: requestQuickLookAction,
            changed(scale) {
              reset.textContent = Math.round(scale * 100) + "%";
              smaller.disabled = reset.disabled = scale <= 1;
              larger.disabled = scale >= 6;
            },
          });
        };
        surface.appendChild(image);
        els.viewer.append(surface, controls);
        image.src = state.authUrl || state.fileUrl;
      }

      function renderVideo() {
        clearViewer();
        const frame = document.createElement("div");
        frame.className = "media-frame";
        const video = document.createElement("video");
        video.className = "preview-video";
        video.controls = true;
        video.playsInline = true;
        video.preload = "metadata";
        video.autoplay = state.autoplay;
        video.src = state.authUrl || state.fileUrl;
        video.onerror = () => showNativeFailure(video, "视频加载失败", "请确认浏览器支持该视频编码，或下载后播放。");
        frame.appendChild(video);
        els.viewer.appendChild(frame);
      }

      function renderAudio() {
        clearViewer();
        const panel = document.createElement("section");
        panel.className = "audio-console";

        const head = document.createElement("div");
        head.className = "audio-head";

        const mark = document.createElement("div");
        mark.className = "audio-mark";
        mark.textContent = "♪";

        const title = document.createElement("div");
        title.className = "audio-title";
        const strong = document.createElement("strong");
        strong.textContent = state.fileName;
        const meta = document.createElement("span");
        meta.textContent = `${displayTypeName(state.kind, state.extension)}${state.fileSize > 0 ? ` · ${formatSize(state.fileSize)}` : ""}`;
        title.append(strong, meta);
        head.append(mark, title);

        const wave = document.createElement("div");
        wave.className = "audio-wave";
        for (let index = 0; index < 28; index += 1) {
          const bar = document.createElement("span");
          bar.style.height = `${24 + ((index * 37) % 68)}%`;
          wave.appendChild(bar);
        }

        const audio = document.createElement("audio");
        audio.className = "preview-audio";
        audio.controls = true;
        audio.preload = "metadata";
        audio.autoplay = state.autoplay;
        audio.src = state.authUrl || state.fileUrl;
        audio.onerror = () => showNativeFailure(audio, "音频加载失败", "请确认浏览器支持该音频编码，或下载后播放。");
        panel.append(head, wave, audio);
        els.viewer.appendChild(panel);
      }

      function renderPdf() {
        clearViewer();
        const iframe = document.createElement("iframe");
        iframe.className = "preview-pdf";
        iframe.title = state.fileName;
        const source = new URL(state.authUrl || state.fileUrl);
        if (!/^https?:$/.test(source.protocol) && !/^data:application\/pdf[;,]/i.test(source.href)) {
          showStatus("此 PDF 来源无法内嵌", "可以下载后使用本地阅读器打开。", "info");
          return;
        }
        source.hash = "toolbar=1&navpanes=0&view=FitH";
        iframe.src = source.href;
        const open = document.createElement("a");
        open.className = "preview-pdf-open";
        open.href = state.authUrl || state.fileUrl;
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        open.textContent = "在新标签页打开 PDF";
        els.viewer.append(iframe, open);
      }

      async function renderText() {
        showStatus("正在读取文本", "请稍候");
        const text = await fetchText("文本");
        showTextView(text);
      }

      async function fetchText(label) {
        const url = new URL(state.authUrl || state.fileUrl);
        const headers = /^https?:$/.test(url.protocol) ? { Range: `bytes=0-${state.textLimit - 1}` } : {};
        const response = await fetchFileContent(label, { headers });
        if (response.status === 416) {
          state.textTruncated = false;
          response.body?.cancel().catch(() => {});
          return "";
        }
        const result = await KVaultPreviewRead.readTextPrefix(response, state.textLimit);
        state.textTruncated = result.truncated;
        if (Number.isSafeInteger(result.total) && result.total >= 0) {
          state.fileSize = result.total;
          updateHeader();
        }
        return result.text;
      }

      function showTextView(text, className = "") {
        clearViewer();
        const pre = document.createElement("pre");
        pre.className = `text-view ${className}`.trim();
        pre.textContent = text;
        els.viewer.appendChild(pre);
        appendTextBudgetNotice();
      }

      function appendTextBudgetNotice() {
        if (!state.textTruncated) return;
        const notice = document.createElement("div");
        notice.className = "preview-budget";
        notice.textContent = "已显示文件开头。";
        if (state.textLimit < KVaultPreviewRead.EXPANDED_BYTES) {
          const more = document.createElement("button");
          more.type = "button";
          more.className = "btn btn--sm";
          more.textContent = "多看一些";
          more.onclick = async () => {
            state.textLimit = KVaultPreviewRead.EXPANDED_BYTES;
            try { await renderPreview(); } catch (error) { handlePreviewError(error); }
          };
          notice.appendChild(more);
        } else {
          const download = document.createElement("button");
          download.type = "button";
          download.className = "btn btn--sm";
          download.textContent = "下载完整文件";
          download.onclick = downloadFile;
          notice.appendChild(download);
        }
        els.viewer.appendChild(notice);
      }

      async function renderMarkdown() {
        showStatus("正在渲染 Markdown", "以只读阅读面展示，不执行文档中的脚本。");
        const text = await fetchText("Markdown");
        clearViewer();

        const wrapper = document.createElement("div");
        wrapper.className = "markdown-view";
        const page = document.createElement("article");
        page.className = "markdown-page";
        appendMarkdown(page, text);
        wrapper.appendChild(page);
        els.viewer.appendChild(wrapper);
        appendTextBudgetNotice();
      }

      function appendMarkdown(page, source) {
        const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
        let paragraph = [];
        let list = null;
        let codeLines = null;

        const flushParagraph = () => {
          if (!paragraph.length) return;
          const p = document.createElement("p");
          appendInlineText(p, paragraph.join(" "));
          page.appendChild(p);
          paragraph = [];
        };

        const closeList = () => {
          if (list) {
            page.appendChild(list);
            list = null;
          }
        };

        for (const line of lines) {
          const fence = line.match(/^```/);
          if (fence && codeLines) {
            const pre = document.createElement("pre");
            const code = document.createElement("code");
            code.textContent = codeLines.join("\n");
            pre.appendChild(code);
            page.appendChild(pre);
            codeLines = null;
            continue;
          }
          if (codeLines) {
            codeLines.push(line);
            continue;
          }
          if (fence) {
            flushParagraph();
            closeList();
            codeLines = [];
            continue;
          }

          if (!line.trim()) {
            flushParagraph();
            closeList();
            continue;
          }

          const heading = line.match(/^(#{1,3})\s+(.+)$/);
          if (heading) {
            flushParagraph();
            closeList();
            const level = Math.min(3, heading[1].length);
            const h = document.createElement(`h${level}`);
            appendInlineText(h, heading[2].trim());
            page.appendChild(h);
            continue;
          }

          const quote = line.match(/^>\s?(.+)$/);
          if (quote) {
            flushParagraph();
            closeList();
            const block = document.createElement("blockquote");
            appendInlineText(block, quote[1].trim());
            page.appendChild(block);
            continue;
          }

          const bullet = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/);
          if (bullet) {
            flushParagraph();
            if (!list) list = /^\s*\d+\./.test(line) ? document.createElement("ol") : document.createElement("ul");
            const item = document.createElement("li");
            appendInlineText(item, bullet[1].trim());
            list.appendChild(item);
            continue;
          }

          paragraph.push(line.trim());
        }

        if (codeLines) {
          const pre = document.createElement("pre");
          const code = document.createElement("code");
          code.textContent = codeLines.join("\n");
          pre.appendChild(code);
          page.appendChild(pre);
        }
        flushParagraph();
        closeList();

        if (!page.childElementCount) {
          const empty = document.createElement("p");
          empty.textContent = "Markdown 文件没有可展示的内容。";
          page.appendChild(empty);
        }
      }

      function appendInlineText(parent, text) {
        const parts = String(text || "").split(/(`[^`]+`)/g);
        for (const part of parts) {
          if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
            const code = document.createElement("code");
            code.className = "inline-code";
            code.textContent = part.slice(1, -1);
            parent.appendChild(code);
          } else if (part) {
            parent.appendChild(document.createTextNode(part));
          }
        }
      }

      async function renderJson() {
        showStatus("正在解析 JSON", "会先在浏览器本地格式化，解析失败时回退为源码预览。");
        const text = await fetchText("JSON");
        let formatted = text;
        let summary = "源码";
        let valid = false;

        try {
          if (state.textTruncated) throw new Error("仅显示文件开头");
          const parsed = JSON.parse(stripJsonComments(text));
          formatted = JSON.stringify(parsed, null, 2);
          summary = summarizeJsonValue(parsed);
          valid = true;
        } catch (error) {
          summary = error.message || "解析失败";
        }

        const wrapper = createPagedView("data-view", "data-page");
        const page = wrapper.firstElementChild;
        appendPageHeading(page, valid ? "JSON 结构预览" : "JSON 源码预览", valid ? "已格式化为只读结构，适合快速检查 API 响应、配置和元数据。" : "以只读源码展示。");
        page.appendChild(createDataSummary([
          ["状态", valid ? "解析成功" : "回退源码"],
          ["结构", summary],
          ["大小", state.fileSize > 0 ? formatSize(state.fileSize) : "未知"],
          ["行数", String(formatted.split("\n").length)]
        ]));

        const pre = document.createElement("pre");
        pre.className = "data-code";
        pre.textContent = formatted;
        page.appendChild(pre);

        clearViewer();
        els.viewer.appendChild(wrapper);
        appendTextBudgetNotice();
      }

      function stripJsonComments(text) {
        return String(text || "")
          .replace(/^\uFEFF/, "")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/(^|[^:])\/\/.*$/gm, "$1")
          .replace(/,\s*([}\]])/g, "$1");
      }

      function summarizeJsonValue(value) {
        if (Array.isArray(value)) return `数组 · ${value.length} 项`;
        if (value && typeof value === "object") return `对象 · ${Object.keys(value).length} 个键`;
        if (value === null) return "null";
        return typeof value;
      }

      async function renderTableData() {
        showStatus("正在读取表格数据", "CSV/TSV 会转换成可横向滚动的只读表格。");
        const text = await fetchText("表格");
        const delimiter = state.extension === "tsv" ? "\t" : ",";
        const rows = parseDelimited(text, delimiter, state.textTruncated).filter((row) => row.some((cell) => cell !== ""));

        if (!rows.length) {
          showStatus("暂无完整表格行", "当前读取范围内没有完整数据行。", "info");
          appendTextBudgetNotice();
          return;
        }

        const maxCols = Math.min(40, Math.max(...rows.map((row) => row.length)));
        const previewRows = rows.slice(0, 260);
        const wrapper = createPagedView("data-view", "data-page");
        const page = wrapper.firstElementChild;
        appendPageHeading(page, `${state.extension.toUpperCase()} 表格预览`, "只渲染前 260 行和前 40 列，避免大文件阻塞浏览器。");
        page.appendChild(createDataSummary([
          [state.textTruncated ? "已读取行数" : "总行数", String(rows.length)],
          ["预览行", String(previewRows.length)],
          ["列数", String(maxCols)],
          ["大小", state.fileSize > 0 ? formatSize(state.fileSize) : "未知"]
        ]));

        const scroll = document.createElement("div");
        scroll.className = "table-scroll";
        const table = document.createElement("table");
        table.className = "table-preview";

        const thead = document.createElement("thead");
        const headerRow = document.createElement("tr");
        const header = previewRows[0] || [];
        for (let col = 0; col < maxCols; col += 1) {
          const th = document.createElement("th");
          th.textContent = header[col] || `列 ${col + 1}`;
          headerRow.appendChild(th);
        }
        thead.appendChild(headerRow);
        table.appendChild(thead);

        const tbody = document.createElement("tbody");
        for (const row of previewRows.slice(1)) {
          const tr = document.createElement("tr");
          for (let col = 0; col < maxCols; col += 1) {
            const td = document.createElement("td");
            td.textContent = row[col] || "";
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        scroll.appendChild(table);
        page.appendChild(scroll);

        clearViewer();
        els.viewer.appendChild(wrapper);
        appendTextBudgetNotice();
      }

      function parseDelimited(text, delimiter, truncated) {
        const rows = [];
        let row = [];
        let cell = "";
        let quoted = false;
        const input = String(text || "");

        for (let index = 0; index < input.length; index += 1) {
          const char = input[index];
          const next = input[index + 1];

          if (char === '"' && quoted && next === '"') {
            cell += '"';
            index += 1;
            continue;
          }
          if (char === '"') {
            quoted = !quoted;
            continue;
          }
          if (!quoted && char === delimiter) {
            row.push(cell);
            cell = "";
            continue;
          }
          if (!quoted && (char === "\n" || char === "\r")) {
            if (char === "\r" && next === "\n") index += 1;
            row.push(cell);
            rows.push(row);
            row = [];
            cell = "";
            continue;
          }
          cell += char;
        }

        if (!truncated) {
          row.push(cell);
          rows.push(row);
        }
        return rows;
      }

      async function renderArchive() {
        const ext = state.extension;
        if (!LOCAL_ARCHIVE_EXTS.has(ext)) {
          renderCapabilitySummary({
            title: "压缩包已识别",
            detail: "此压缩格式已进入增强预览候选。增强引擎不可用时，K-Vault 不会在本地回退模式整包下载解析，避免大文件阻塞浏览器。",
            category: "归档容器",
            notes: [["策略", "ZIP/JAR/TAR/TAR.GZ 可本地读取目录。"], ["建议", "RAR、7Z、XZ、ZST 等格式使用增强预览或下载到本地工具打开。"]]
          });
          return;
        }
        showStatus("正在读取压缩包目录", "仅在需要时解析目录，避免一次性展开大文件。");
        const response = await fetchFileContent("压缩包");
        const buffer = await response.arrayBuffer();

        if (ext === "zip" || ext === "jar") {
          const zip = await loadZip(buffer);
          renderArchivePage("ZIP 压缩包目录", zip.entries(), zip);
          return;
        }

        if (ext === "tar") {
          const tar = createTarSource(buffer);
          renderArchivePage("TAR 归档目录", tar.entries(), tar);
          return;
        }

        if ((ext === "tgz" || ext === "gz" || ext === "gzip") && "DecompressionStream" in window) {
          try {
            const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
            const inflated = await new Response(stream).arrayBuffer();
            if (ext === "tgz" || /\.tar\.gz$/i.test(state.fileName)) {
              const tar = createTarSource(inflated);
              renderArchivePage("TAR.GZ 归档目录", tar.entries(), tar);
              return;
            }
          } catch (error) {
            console.warn("gzip preview skipped:", error);
          }
        }

        renderCapabilitySummary({
          title: "压缩包已识别",
          detail: "当前轻量预览已支持 ZIP/JAR 目录读取和 TAR/TAR.GZ 目录读取。RAR、7Z、BZ2、XZ 需要更重的 WASM 解压器，建议下载或后续接入专用渲染器。",
          category: "归档容器"
        });
      }

      function renderArchivePage(title, entries, source) {
        const visibleEntries = entries.filter((entry) => !entry.name.endsWith("/")).slice(0, 500);
        const wrapper = createPagedView("archive-view", "archive-page");
        const page = wrapper.firstElementChild;
        appendPageHeading(page, title, `共识别 ${entries.length} 个条目，当前展示前 ${visibleEntries.length} 个文件。`);
        page.appendChild(createDataSummary([
          ["格式", state.extension.toUpperCase()],
          ["文件数", String(entries.filter((entry) => !entry.isDirectory).length)],
          ["目录数", String(entries.filter((entry) => entry.isDirectory).length)],
          ["大小", state.fileSize > 0 ? formatSize(state.fileSize) : "未知"]
        ]));

        const list = document.createElement("div");
        list.className = "archive-list";
        const previewBox = document.createElement("div");
        previewBox.className = "archive-entry-preview";
        previewBox.hidden = true;

        for (const entry of visibleEntries) {
          const row = document.createElement("div");
          row.className = "archive-row";
          const badge = document.createElement("strong");
          badge.textContent = entry.isDirectory ? "目录" : (getExtension(entry.name) || "文件").slice(0, 4).toUpperCase();

          const name = document.createElement("div");
          name.className = "archive-name";
          name.textContent = entry.name;

          row.append(badge, name);
          if (canPreviewArchiveEntry(entry)) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "btn";
            button.textContent = "预览";
            button.addEventListener("click", () => previewArchiveEntry(source, entry, previewBox));
            row.appendChild(button);
          }
          list.appendChild(row);
        }

        page.append(list, previewBox);
        clearViewer();
        els.viewer.appendChild(wrapper);
      }

      function canPreviewArchiveEntry(entry) {
        if (entry.isDirectory) return false;
        const ext = getExtension(entry.name);
        const size = Number(entry.uncompressedSize || 0);
        if (size > 2 * 1024 * 1024) return false;
        return IMAGE_EXTS.has(ext) || TEXT_EXTS.has(ext) || MARKDOWN_EXTS.has(ext) || JSON_EXTS.has(ext) || TABLE_EXTS.has(ext);
      }

      async function previewArchiveEntry(source, entry, previewBox) {
        previewBox.hidden = false;
        previewBox.replaceChildren();
        const header = document.createElement("header");
        header.textContent = entry.name;
        previewBox.appendChild(header);

        try {
          const data = await source.bytes(entry.name);
          if (!data) throw new Error("没有读取到内部文件内容。");
          const ext = getExtension(entry.name);
          if (IMAGE_EXTS.has(ext)) {
            const image = document.createElement("img");
            image.alt = entry.name;
            image.src = URL.createObjectURL(new Blob([data], { type: mimeForExtension(ext) }));
            image.style.maxWidth = "100%";
            image.style.display = "block";
            image.style.background = "#111827";
            previewBox.appendChild(image);
            return;
          }

          const text = new TextDecoder("utf-8").decode(data);
          const pre = document.createElement("pre");
          pre.textContent = JSON_EXTS.has(ext) ? tryFormatJson(text) : text;
          previewBox.appendChild(pre);
        } catch (error) {
          const pre = document.createElement("pre");
          pre.textContent = error.message || "内部文件预览失败。";
          previewBox.appendChild(pre);
        }
      }

      function tryFormatJson(text) {
        try {
          return JSON.stringify(JSON.parse(stripJsonComments(text)), null, 2);
        } catch {
          return text;
        }
      }

      function mimeForExtension(ext) {
        const map = {
          jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
          webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
          avif: "image/avif"
        };
        return map[ext] || "application/octet-stream";
      }

      function createTarSource(arrayBuffer) {
        const bytes = new Uint8Array(arrayBuffer);
        const entries = [];
        let offset = 0;

        while (offset + 512 <= bytes.length) {
          const header = bytes.slice(offset, offset + 512);
          if (header.every((byte) => byte === 0)) break;

          const name = readTarString(header, 0, 100);
          const prefix = readTarString(header, 345, 155);
          const fullName = [prefix, name].filter(Boolean).join("/");
          const size = parseInt(readTarString(header, 124, 12).trim() || "0", 8) || 0;
          const typeFlag = String.fromCharCode(header[156] || 0);
          const dataStart = offset + 512;
          const isDirectory = typeFlag === "5" || fullName.endsWith("/");

          if (fullName) {
            entries.push({
              name: fullName,
              uncompressedSize: size,
              compressedSize: size,
              method: "tar",
              dataStart,
              isDirectory
            });
          }

          offset = dataStart + Math.ceil(size / 512) * 512;
        }

        return {
          entries: () => entries,
          bytes: async (name) => {
            const entry = entries.find((item) => item.name === name);
            if (!entry) return null;
            return bytes.slice(entry.dataStart, entry.dataStart + entry.uncompressedSize);
          }
        };
      }

      function readTarString(bytes, start, length) {
        return new TextDecoder("utf-8")
          .decode(bytes.slice(start, start + length))
          .replace(/\0.*$/g, "");
      }

      async function renderFont() {
        showStatus("正在加载字体样张", "字体只会临时注册到当前预览页。");
        if (!("FontFace" in window)) {
          showStatus("当前浏览器不支持 FontFace 预览", "可以下载字体后用本地字体管理器查看。", "error");
          return;
        }

        const response = await fetchFileContent("字体");
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const family = `KVaultPreviewFont${Date.now()}`;

        try {
          const face = new FontFace(family, `url(${objectUrl})`);
          await face.load();
          document.fonts.add(face);
        } catch (error) {
          URL.revokeObjectURL(objectUrl);
          showStatus("字体加载失败", error.message || "浏览器无法解析该字体文件。", "error");
          return;
        }

        const wrapper = createPagedView("font-view", "font-page");
        const page = wrapper.firstElementChild;
        appendPageHeading(page, "字体样张", "使用浏览器字体接口在本页临时加载，离开预览后不会写入系统。");
        page.appendChild(createDataSummary([
          ["格式", state.extension.toUpperCase()],
          ["大小", state.fileSize > 0 ? formatSize(state.fileSize) : "未知"],
          ["来源", "K-Vault 文件直链"],
          ["状态", "已加载"]
        ]));

        const sample = document.createElement("div");
        sample.className = "font-sample";
        sample.style.fontFamily = `"${family}", sans-serif`;
        const large = document.createElement("p");
        large.className = "font-large";
        large.textContent = "K-Vault 文件预览 0123456789";
        const body = document.createElement("p");
        body.className = "font-body";
        body.textContent = "中文样张：轻量、清晰、可审阅。英文字符样张：Aa Bb Cc 0123456789。";
        sample.append(large, body);
        page.appendChild(sample);

        clearViewer();
        els.viewer.appendChild(wrapper);
      }

      async function renderEmail() {
        if (state.extension === "msg") {
          renderCapabilitySummary({
            title: "Outlook 邮件已识别",
            detail: "MSG 属于复合二进制邮件容器。增强预览可用时会交给 File Viewer 邮件渲染器；本地回退模式提供安全摘要，避免误读私有二进制内容。",
            category: "邮件归档"
          });
          return;
        }

        showStatus("正在解析邮件", "会在浏览器本地提取头信息、正文和附件清单。");
        const text = await (await fetchFileContent("邮件")).text();
        const mailText = state.extension === "mbox" ? firstMboxMessage(text) : text;
        const parsed = parseEmailMessage(mailText);
        clearViewer();

        const wrapper = document.createElement("div");
        wrapper.className = "email-view";
        const page = document.createElement("article");
        page.className = "email-page";
        appendPageHeading(page, parsed.subject || "邮件预览", "只读展示邮件头信息、正文和附件名称，不执行邮件中的脚本。");

        const header = document.createElement("div");
        header.className = "email-header";
        appendEmailField(header, "发件人", parsed.from || "未知");
        appendEmailField(header, "收件人", parsed.to || "未知");
        appendEmailField(header, "时间", parsed.date || "未知");
        appendEmailField(header, "主题", parsed.subject || "无主题");
        page.appendChild(header);

        const body = document.createElement("div");
        body.className = "email-body";
        body.textContent = parsed.body || "没有提取到可读正文。";
        page.appendChild(body);

        if (parsed.attachments.length) {
          const list = document.createElement("div");
          list.className = "email-attachments";
          const heading = document.createElement("h3");
          heading.textContent = `附件清单（${parsed.attachments.length}）`;
          list.appendChild(heading);
          for (const attachment of parsed.attachments) {
            const row = document.createElement("div");
            row.className = "email-attachment";
            const name = document.createElement("span");
            name.textContent = attachment.name || "未命名附件";
            const meta = document.createElement("small");
            meta.textContent = attachment.type || "附件";
            row.append(name, meta);
            list.appendChild(row);
          }
          page.appendChild(list);
        }

        wrapper.appendChild(page);
        els.viewer.appendChild(wrapper);
      }

      function appendEmailField(parent, label, value) {
        const strong = document.createElement("strong");
        strong.textContent = label;
        const span = document.createElement("span");
        span.textContent = decodeMimeWords(value);
        parent.append(strong, span);
      }

      function firstMboxMessage(text) {
        const normalized = String(text || "").replace(/\r\n/g, "\n");
        const parts = normalized.split(/\nFrom .*\n/g).filter((part) => part.trim());
        return parts[0] || normalized;
      }

      function parseEmailMessage(raw) {
        const normalized = String(raw || "").replace(/\r\n/g, "\n");
        const splitIndex = normalized.search(/\n\n/);
        const headerText = splitIndex >= 0 ? normalized.slice(0, splitIndex) : "";
        const bodyText = splitIndex >= 0 ? normalized.slice(splitIndex + 2) : normalized;
        const headers = parseEmailHeaders(headerText);
        const contentType = headers["content-type"] || "";
        const boundary = (contentType.match(/boundary="?([^";]+)"?/i) || [])[1] || "";
        const attachments = [];
        let body = bodyText;

        if (boundary) {
          const parts = bodyText.split(`--${boundary}`);
          const readable = [];
          for (const part of parts) {
            const index = part.search(/\n\n/);
            if (index < 0) continue;
            const partHeaders = parseEmailHeaders(part.slice(0, index));
            const partBody = part.slice(index + 2).trim();
            const disposition = partHeaders["content-disposition"] || "";
            const partType = partHeaders["content-type"] || "";
            const fileName = extractMailFileName(disposition) || extractMailFileName(partType);

            if (/attachment/i.test(disposition) || fileName) {
              attachments.push({ name: fileName || "未命名附件", type: cleanContentType(partType) });
            } else if (/text\/plain/i.test(partType)) {
              readable.push(decodeTransferText(partBody, partHeaders["content-transfer-encoding"]));
            } else if (!readable.length && /text\/html/i.test(partType)) {
              readable.push(stripHtml(decodeTransferText(partBody, partHeaders["content-transfer-encoding"])));
            }
          }
          body = readable.filter(Boolean).join("\n\n");
        } else if (/text\/html/i.test(contentType)) {
          body = stripHtml(bodyText);
        }

        return {
          from: headers.from || "",
          to: headers.to || "",
          date: headers.date || "",
          subject: decodeMimeWords(headers.subject || ""),
          body: decodeTransferText(body.trim(), headers["content-transfer-encoding"]),
          attachments
        };
      }

      function parseEmailHeaders(text) {
        const headers = {};
        let current = "";
        for (const line of String(text || "").split("\n")) {
          if (/^\s/.test(line) && current) {
            headers[current] += ` ${line.trim()}`;
            continue;
          }
          const match = line.match(/^([^:]+):\s*(.*)$/);
          if (!match) continue;
          current = match[1].toLowerCase();
          headers[current] = match[2].trim();
        }
        return headers;
      }

      function extractMailFileName(value) {
        const encoded = String(value || "").match(/filename\*=UTF-8''([^;]+)/i);
        if (encoded) {
          try {
            return decodeURIComponent(encoded[1].replace(/^"|"$/g, ""));
          } catch {
            return encoded[1];
          }
        }
        const plain = String(value || "").match(/filename="?([^";]+)"?/i) || String(value || "").match(/name="?([^";]+)"?/i);
        return plain ? decodeMimeWords(plain[1]) : "";
      }

      function cleanContentType(value) {
        return String(value || "").split(";")[0].trim() || "附件";
      }

      function decodeTransferText(text, encoding = "") {
        const value = String(text || "").trim();
        if (/base64/i.test(encoding)) {
          try {
            const binary = atob(value.replace(/\s/g, ""));
            return new TextDecoder("utf-8").decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
          } catch {
            return value;
          }
        }
        if (/quoted-printable/i.test(encoding)) {
          return value
            .replace(/=\n/g, "")
            .replace(/=([A-Fa-f0-9]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        }
        return value;
      }

      function decodeMimeWords(value) {
        return String(value || "").replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, charset, mode, text) => {
          try {
            if (mode.toUpperCase() === "B") {
              const binary = atob(text);
              return new TextDecoder(charset).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
            }
            const decoded = text.replace(/_/g, " ").replace(/=([A-Fa-f0-9]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
            return new TextDecoder(charset).decode(Uint8Array.from(decoded, (char) => char.charCodeAt(0)));
          } catch {
            return text;
          }
        });
      }

      function stripHtml(html) {
        const template = document.createElement("template");
        template.innerHTML = String(html || "");
        template.content.querySelectorAll("script, style, iframe, object").forEach((node) => node.remove());
        return template.content.textContent.replace(/\n{3,}/g, "\n\n").trim();
      }

      function renderCapabilitySummary(options = {}) {
        const info = getCapabilityInfo(state.extension);
        const title = options.title || info.title;
        const detail = options.detail || info.detail;
        const category = options.category || info.category;
        const notes = options.notes || info.notes;
        const wrapper = createPagedView("summary-view", "summary-page");
        const page = wrapper.firstElementChild;

        const icon = document.createElement("div");
        icon.className = "summary-icon";
        icon.textContent = (state.extension || "文件").slice(0, 3).toUpperCase();
        page.appendChild(icon);
        appendPageHeading(page, title, detail);
        page.appendChild(createDataSummary([
          ["格式", state.extension ? state.extension.toUpperCase() : "未知"],
          ["类别", category],
          ["大小", state.fileSize > 0 ? formatSize(state.fileSize) : "未知"],
          ["处理", "安全摘要"]
        ]));

        const stack = document.createElement("div");
        stack.className = "summary-stack";
        for (const item of notes) {
          const chip = document.createElement("div");
          chip.className = "summary-chip";
          const strong = document.createElement("strong");
          strong.textContent = item[0];
          const span = document.createElement("span");
          span.textContent = item[1];
          chip.append(strong, span);
          stack.appendChild(chip);
        }
        page.appendChild(stack);

        clearViewer();
        els.viewer.appendChild(wrapper);
      }

      function getCapabilityInfo(ext) {
        const groups = [
          {
            match: ["doc", "dot", "rtf", "odt", "xls", "xlsb", "xlt", "xltm", "ods", "fods", "numbers", "ppt", "odp"],
            title: "Office 兼容文档已识别",
            category: "办公文档",
            detail: "增强预览可用时会交给 File Viewer 的 Office 链路处理；本地回退模式会保留文件信息和下载入口。",
            notes: [["覆盖", "包含旧版 Word、Excel、PPT、RTF、OpenDocument 等业务文档。"], ["建议", "若需要完全还原版式，可保持增强预览资产可访问。"]]
          },
          {
            match: ["ofd"],
            title: "OFD 版式文档已识别",
            category: "国产版式文档",
            detail: "增强预览可用时会交给 OFD 浏览器端渲染器；回退模式提供安全摘要和下载入口。",
            notes: [["场景", "电子发票、公文、归档材料。"], ["边界", "OFD 高保真渲染需要专用解析器。"]]
          },
          {
            match: ["eml", "msg", "mbox"],
            title: "邮件归档已识别",
            category: "邮件",
            detail: "EML/MBOX 会尽量在本地提取正文和附件名；MSG 可交给增强预览邮件链路，回退时只做安全摘要。",
            notes: [["安全", "邮件 HTML 不会执行脚本。"], ["附件", "增强预览可进一步处理邮件中的附件预览。"]]
          },
          {
            match: ["dwg", "dxf", "dwf", "dwfx", "xps"],
            title: "工程图纸已识别",
            category: "工程图纸（CAD/DWF）",
            detail: "K-Vault 已识别工程图纸类型。当前轻量预览提供安全摘要，完整矢量/图层渲染建议后续接入专用 CAD 渲染器。",
            notes: [["边界", "不在浏览器里执行不可信二进制指令。"], ["建议", "业务侧优先提供 PDF、DXF 或受控 CAD 预览服务。"]]
          },
          {
            match: ["drawio", "dio", "excalidraw", "mermaid", "mmd", "plantuml", "puml"],
            title: "绘图/流程图已识别",
            category: "绘图文件",
            detail: "增强预览可用时会尝试渲染 Draw.io、Excalidraw、Mermaid、PlantUML 等图形；回退模式给出安全摘要。",
            notes: [["场景", "架构图、流程图、白板草图、UML。"], ["策略", "图形渲染属于按需加载能力，不进入后台首屏。"]]
          },
          {
            match: ["xmind"],
            title: "XMind 脑图已识别",
            category: "脑图",
            detail: "增强预览可用时会解析 XMind 包结构并渲染脑图；回退模式保留安全摘要。",
            notes: [["场景", "知识结构、会议纪要、项目规划。"], ["建议", "需要高质量脑图缩放时使用增强预览链路。"]]
          },
          {
            match: ["geojson", "kml", "gpx", "shp"],
            title: "地理数据已识别",
            category: "地理数据",
            detail: "增强预览可用时会尝试转为 GeoJSON 并渲染点线面；回退模式不解析坐标数据。",
            notes: [["场景", "轨迹、边界、轻量 GIS 数据。"], ["边界", "复杂坐标系和大体积 SHP 需要专用渲染器。"]]
          },
          {
            match: ["psd", "ai", "eps"],
            title: "设计资产已识别",
            category: "设计文件",
            detail: "当前提供文件摘要。PSD 图层、AI/PDF-backed 文件和 EPS 需要专用解析器才能高保真展示。",
            notes: [["可落地能力", "图片类资产仍会直接走浏览器原生解码。"], ["建议", "设计源文件可同时导出 PNG/SVG 作为快速预览。"]]
          },
          {
            match: ["sqlite", "sqlite3", "db", "parquet", "avro", "wasm", "webarchive"],
            title: "结构化数据已识别",
            category: "数据资产",
            detail: "当前提供安全摘要。SQLite、Parquet、Avro 和 WASM 需要按需加载 WASM 与后台线程后才适合完整解析。",
            notes: [["安全", "不执行 WASM，也不展开未知二进制内容。"], ["建议", "大数据文件优先在业务层提供抽样或分页索引。"]]
          },
          {
            match: ["glb", "gltf", "obj", "stl", "ply", "fbx", "dae", "3ds", "3mf", "usd", "usdz", "kmz", "step", "stp", "iges", "igs", "ifc"],
            title: "三维 / BIM 文件已识别",
            category: "三维模型",
            detail: "当前提供安全摘要。完整三维预览需要 Three.js 加载器或更重的几何 WASM 内核。",
            notes: [["推荐格式", "浏览器预览优先使用 GLB/GLTF。"], ["边界", "STEP/IFC/IGES 通常需要专业几何内核。"]]
          },
          {
            match: ["epub", "umd"],
            title: "电子书已识别",
            category: "电子书",
            detail: "增强预览可用时会读取目录与章节资源；回退模式提供安全摘要。",
            notes: [["场景", "培训手册、长篇阅读材料。"], ["策略", "正文解析按需执行，避免大文件阻塞。"]]
          },
          {
            match: ["olb", "dra", "gds", "oas", "oasis"],
            title: "EDA 文件已识别",
            category: "电子设计附件",
            detail: "增强预览可用时会尝试读取版图或封装结构；回退模式只做安全摘要。",
            notes: [["场景", "元件库、封装图纸、芯片版图初筛。"], ["边界", "预览不替代专业电气/几何校核。"]]
          },
          {
            match: ["typ", "typst"],
            title: "专业文档类型已识别",
            category: "排版文档",
            detail: "当前提供安全摘要。此类格式可后续按业务优先级接入独立渲染器，避免拖慢普通文件首屏。",
            notes: [["策略", "命中格式后再加载重型依赖。"], ["建议", "常用附件优先沉淀为 PDF、Markdown、图片或稳定交换格式。"]]
          }
        ];

        const found = groups.find((group) => group.match.includes(ext));
        return found || {
          title: "文件类型已识别",
          category: "其他文件",
          detail: "当前格式暂未提供高保真在线渲染，K-Vault 会保留下载和直链能力。",
          notes: [["下一步", "可按真实业务样本补充专用预览链路。"], ["安全", "未知格式不会在预览页执行。"]]
        };
      }

      function createPagedView(wrapperClass, pageClass) {
        const wrapper = document.createElement("div");
        wrapper.className = wrapperClass;
        const page = document.createElement("article");
        page.className = pageClass;
        wrapper.appendChild(page);
        return wrapper;
      }

      function appendPageHeading(page, title, detail) {
        const heading = document.createElement("h2");
        heading.textContent = title;
        const p = document.createElement("p");
        p.textContent = detail;
        page.append(heading, p);
      }

      function createDataSummary(items) {
        const summary = document.createElement("div");
        summary.className = "data-summary";
        for (const [label, value] of items) {
          const chip = document.createElement("div");
          chip.className = "data-chip";
          const strong = document.createElement("strong");
          strong.textContent = label;
          const span = document.createElement("span");
          span.textContent = value;
          chip.append(strong, span);
          summary.appendChild(chip);
        }
        return summary;
      }

      async function renderOpenXml(kind) {
        if (!("DecompressionStream" in window)) {
          showStatus("当前浏览器不支持本地 Office 解压预览", "请使用最新版 Chrome、Edge 或 Firefox，或下载文件后打开。", "error");
          return;
        }

        showStatus("正在解析文档", "文档会在浏览器本地渲染，不会发送到外部预览服务。");
        const response = await fetchFileContent("文档");

        const zip = await loadZip(await response.arrayBuffer());
        if (kind === "docx") await renderDocx(zip);
        if (kind === "xlsx") await renderXlsx(zip);
        if (kind === "pptx") await renderPptx(zip);
      }

      async function renderDocx(zip) {
        const documentXml = await zip.text("word/document.xml");
        if (!documentXml) throw new Error("DOCX 缺少 word/document.xml。");

        const xml = parseXml(documentXml);
        const body = firstByLocalName(xml, "body") || xml.documentElement;
        const page = createDocPage();

        for (const child of elementChildren(body)) {
          if (localName(child) === "p") {
            const paragraph = createDocParagraph(child);
            if (paragraph) page.appendChild(paragraph);
          } else if (localName(child) === "tbl") {
            page.appendChild(createDocTable(child));
          }
        }

        if (!page.childElementCount) {
          const empty = document.createElement("p");
          empty.textContent = "文档没有可提取的正文内容。";
          page.appendChild(empty);
        }

        showDocPage(page);
      }

      async function renderXlsx(zip) {
        const sharedStrings = await readSharedStrings(zip);
        const worksheetNames = zip.names()
          .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
          .sort(compareNumberedPath);

        if (!worksheetNames.length) throw new Error("XLSX 缺少 worksheet 数据。");

        const page = createDocPage();
        for (let index = 0; index < Math.min(worksheetNames.length, 5); index += 1) {
          const xml = parseXml(await zip.text(worksheetNames[index]));
          const section = document.createElement("section");
          section.className = "sheet-section";

          const heading = document.createElement("h2");
          heading.textContent = `Sheet ${index + 1}`;
          section.appendChild(heading);

          section.appendChild(createSheetTable(xml, sharedStrings));
          page.appendChild(section);
        }
        showDocPage(page);
      }

      async function renderPptx(zip) {
        const slideNames = zip.names()
          .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
          .sort(compareNumberedPath);

        if (!slideNames.length) throw new Error("PPTX 缺少 slide 数据。");

        const page = createDocPage();
        for (let index = 0; index < Math.min(slideNames.length, 30); index += 1) {
          const xml = parseXml(await zip.text(slideNames[index]));
          const section = document.createElement("section");
          section.className = "slide-section";

          const heading = document.createElement("h2");
          heading.textContent = `Slide ${index + 1}`;
          section.appendChild(heading);

          const paragraphs = allByLocalName(xml, "p")
            .map((node) => collectText(node).trim())
            .filter(Boolean);

          if (paragraphs.length) {
            for (const text of paragraphs) {
              const p = document.createElement("p");
              p.textContent = text;
              section.appendChild(p);
            }
          } else {
            const p = document.createElement("p");
            p.textContent = "此页没有可提取文本。";
            section.appendChild(p);
          }

          page.appendChild(section);
        }
        showDocPage(page);
      }

      function createDocPage() {
        const page = document.createElement("article");
        page.className = "doc-page";
        return page;
      }

      function showDocPage(page) {
        clearViewer();
        const wrapper = document.createElement("div");
        wrapper.className = "doc-view";
        wrapper.appendChild(page);
        els.viewer.appendChild(wrapper);
      }

      function createDocParagraph(node) {
        const text = collectText(node);
        const style = getParagraphStyle(node).toLowerCase();
        const trimmed = text.trim();

        if (!trimmed && !text.includes("\n")) return null;

        let tag = "p";
        if (style.includes("title")) tag = "h1";
        if (style.includes("heading1") || style.includes("heading 1")) tag = "h2";
        if (style.includes("heading2") || style.includes("heading 2")) tag = "h3";

        const element = document.createElement(tag);
        element.textContent = text;
        return element;
      }

      function createDocTable(tbl) {
        const table = document.createElement("table");
        for (const rowNode of elementChildren(tbl).filter((node) => localName(node) === "tr")) {
          const row = document.createElement("tr");
          const cells = elementChildren(rowNode).filter((node) => localName(node) === "tc");
          for (const cellNode of cells) {
            const cell = document.createElement("td");
            const parts = allByLocalName(cellNode, "p")
              .map((p) => collectText(p).trim())
              .filter(Boolean);
            cell.textContent = parts.join("\n");
            row.appendChild(cell);
          }
          table.appendChild(row);
        }
        return table;
      }

      function getParagraphStyle(node) {
        const pPr = elementChildren(node).find((child) => localName(child) === "pPr");
        if (!pPr) return "";
        const pStyle = elementChildren(pPr).find((child) => localName(child) === "pStyle");
        return pStyle ? attr(pStyle, "val") : "";
      }

      async function readSharedStrings(zip) {
        const xmlText = await zip.text("xl/sharedStrings.xml");
        if (!xmlText) return [];
        const xml = parseXml(xmlText);
        return allByLocalName(xml, "si").map((node) => collectText(node));
      }

      function createSheetTable(xml, sharedStrings) {
        const table = document.createElement("table");
        table.className = "sheet-table";
        const rows = allByLocalName(xml, "row").slice(0, 200);
        let maxCol = 0;
        const matrix = rows.map((row) => {
          const values = [];
          for (const cell of elementChildren(row).filter((node) => localName(node) === "c")) {
            const ref = attr(cell, "r");
            const col = ref ? columnIndex(ref.replace(/\d+/g, "")) : values.length;
            values[col] = readCellValue(cell, sharedStrings);
            maxCol = Math.max(maxCol, col);
          }
          return values;
        });

        for (const values of matrix) {
          const tr = document.createElement("tr");
          for (let col = 0; col <= Math.min(maxCol, 30); col += 1) {
            const td = document.createElement("td");
            td.textContent = values[col] || "";
            tr.appendChild(td);
          }
          table.appendChild(tr);
        }

        return table;
      }

      function readCellValue(cell, sharedStrings) {
        const type = attr(cell, "t");
        if (type === "inlineStr") {
          const inline = firstByLocalName(cell, "is");
          return inline ? collectText(inline) : "";
        }

        const valueNode = firstByLocalName(cell, "v");
        const raw = valueNode ? valueNode.textContent : "";
        if (type === "s") return sharedStrings[Number(raw)] || "";
        return raw;
      }

      function columnIndex(letters) {
        let value = 0;
        for (const char of String(letters || "").toUpperCase()) {
          const code = char.charCodeAt(0);
          if (code < 65 || code > 90) continue;
          value = value * 26 + (code - 64);
        }
        return Math.max(0, value - 1);
      }

      function compareNumberedPath(left, right) {
        const a = Number((left.match(/(\d+)(?=\.xml$)/) || [0, 0])[1]);
        const b = Number((right.match(/(\d+)(?=\.xml$)/) || [0, 0])[1]);
        return a - b;
      }

      function parseXml(text) {
        const xml = new DOMParser().parseFromString(text, "application/xml");
        if (xml.getElementsByTagName("parsererror").length) {
          throw new Error("文档 XML 解析失败。");
        }
        return xml;
      }

      function collectText(node) {
        let output = "";
        const walk = (current) => {
          for (const child of current.childNodes || []) {
            const name = localName(child);
            if (name === "t") {
              output += child.textContent || "";
            } else if (name === "tab") {
              output += "\t";
            } else if (name === "br" || name === "cr") {
              output += "\n";
            } else {
              walk(child);
            }
          }
        };
        walk(node);
        return output;
      }

      function allByLocalName(root, name) {
        const found = [];
        const walk = (node) => {
          if (localName(node) === name) found.push(node);
          for (const child of node.childNodes || []) walk(child);
        };
        walk(root);
        return found;
      }

      function firstByLocalName(root, name) {
        return allByLocalName(root, name)[0] || null;
      }

      function elementChildren(node) {
        return Array.from(node.childNodes || []).filter((child) => child.nodeType === 1);
      }

      function localName(node) {
        return String(node?.localName || node?.nodeName || "").split(":").pop();
      }

      function attr(node, name) {
        if (!node) return "";
        return node.getAttribute(name)
          || node.getAttribute(`w:${name}`)
          || node.getAttribute(`r:${name}`)
          || node.getAttribute(`a:${name}`)
          || "";
      }

      async function loadZip(arrayBuffer) {
        const bytes = new Uint8Array(arrayBuffer);
        const view = new DataView(arrayBuffer);
        const eocd = findEndOfCentralDirectory(view);
        if (eocd < 0) throw new Error("文档不是有效的 ZIP/OpenXML 文件。");

        const totalEntries = view.getUint16(eocd + 10, true);
        const centralDirectoryOffset = view.getUint32(eocd + 16, true);
        const entries = new Map();
        let offset = centralDirectoryOffset;

        for (let index = 0; index < totalEntries; index += 1) {
          if (view.getUint32(offset, true) !== 0x02014b50) break;

          const flags = view.getUint16(offset + 8, true);
          const method = view.getUint16(offset + 10, true);
          const compressedSize = view.getUint32(offset + 20, true);
          const uncompressedSize = view.getUint32(offset + 24, true);
          const fileNameLength = view.getUint16(offset + 28, true);
          const extraLength = view.getUint16(offset + 30, true);
          const commentLength = view.getUint16(offset + 32, true);
          const localHeaderOffset = view.getUint32(offset + 42, true);
          const nameBytes = bytes.slice(offset + 46, offset + 46 + fileNameLength);
          const fileName = decodeZipName(nameBytes, flags);

          entries.set(fileName, {
            method,
            compressedSize,
            uncompressedSize,
            localHeaderOffset,
            isDirectory: fileName.endsWith("/")
          });

          offset += 46 + fileNameLength + extraLength + commentLength;
        }

        async function bytesFor(name) {
          const entry = entries.get(name);
          if (!entry) return null;
          if (view.getUint32(entry.localHeaderOffset, true) !== 0x04034b50) {
            throw new Error(`ZIP 内部条目头缺失：${name}`);
          }

          const fileNameLength = view.getUint16(entry.localHeaderOffset + 26, true);
          const extraLength = view.getUint16(entry.localHeaderOffset + 28, true);
          const start = entry.localHeaderOffset + 30 + fileNameLength + extraLength;
          const compressed = bytes.slice(start, start + entry.compressedSize);

          if (entry.method === 0) return compressed;
          if (entry.method === 8) return inflateRaw(compressed);
          throw new Error(`不支持的 ZIP 压缩方式：${entry.method}`);
        }

        return {
          names: () => Array.from(entries.keys()),
          entries: () => Array.from(entries, ([name, entry]) => ({ name, ...entry })),
          bytes: bytesFor,
          text: async (name) => {
            const data = await bytesFor(name);
            return data ? new TextDecoder("utf-8").decode(data) : "";
          }
        };
      }

      function findEndOfCentralDirectory(view) {
        const min = Math.max(0, view.byteLength - 0xffff - 22);
        for (let offset = view.byteLength - 22; offset >= min; offset -= 1) {
          if (view.getUint32(offset, true) === 0x06054b50) return offset;
        }
        return -1;
      }

      function decodeZipName(bytes, flags) {
        const decoder = new TextDecoder((flags & 0x0800) ? "utf-8" : "utf-8");
        return decoder.decode(bytes);
      }

      async function inflateRaw(bytes) {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }

      function showStatus(title, detail = "", variant = "") {
        els.viewer.className = "viewer";
        clearViewer();
        const status = document.createElement("div");
        status.className = `status ${variant}`.trim();
        status.setAttribute("role", variant === "error" ? "alert" : "status");
        if (!variant) {
          const spinner = document.createElement("div");
          spinner.className = "spinner";
          status.appendChild(spinner);
        }
        const strong = document.createElement("strong");
        strong.textContent = title;
        status.appendChild(strong);
        if (detail) {
          const span = document.createElement("span");
          span.textContent = detail;
          status.appendChild(span);
        }
        els.viewer.appendChild(status);
      }

      async function copyDirectLink() {
        if (!state.fileUrl) return;
        try {
          await navigator.clipboard.writeText(state.fileUrl);
          if (window.KVault) KVault.showToast("直链已复制", "success");
          els.copyBtn.textContent = "已复制";
          window.setTimeout(() => {
            els.copyBtn.textContent = "复制直链";
          }, 1400);
        } catch {
          window.prompt("复制直链", state.fileUrl);
        }
      }

      function downloadFile() {
        if (!state.fileUrl) return;
        return KVault.scheduleDownload({
          url: state.authUrl || state.fileUrl, guideUrl: state.fileUrl,
          fileName: state.fileName || "download", size: state.fileSize, source: "preview",
        });
      }

    })();
  