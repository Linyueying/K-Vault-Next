// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
    (() => {
      "use strict";

      const IMAGE_EXTS = new Set(["jpg", "jpeg", "jfif", "pjpeg", "pjp", "png", "apng", "gif", "webp", "bmp", "tif", "tiff", "svg", "ico", "avif", "heic", "heif", "hif", "jxl"]);
      const VIDEO_EXTS = new Set(["mp4", "webm", "ogg", "ogv", "mov", "m4v", "m3u8", "avi", "mkv", "wmv", "flv", "3gp", "3g2", "ts", "mts", "m2ts", "m2t", "mpeg", "mpg", "mpe", "m2v", "vob", "divx", "ivf", "dv", "h264", "h265", "hevc", "av1", "mjpeg", "mjpg"]);
      const AUDIO_EXTS = new Set(["mp3", "mpeg", "wav", "ogg", "oga", "flac", "aac", "m4a", "m4b", "opus", "weba", "midi", "mid", "wma", "ape", "aif", "aiff", "mka", "mp2", "ac3", "eac3", "dts"]);
      // Only skip a native probe when this browser explicitly declines the container.
      const COMPAT_MIME = new Map([
        ["avi", "video/x-msvideo"], ["divx", "video/x-msvideo"], ["mkv", "video/x-matroska"],
        ["flv", "video/x-flv"], ["ts", "video/mp2t"], ["mts", "video/mp2t"], ["m2ts", "video/mp2t"],
        ["m2t", "video/mp2t"], ["mpg", "video/mpeg"], ["mpeg", "video/mpeg"], ["mpe", "video/mpeg"],
        ["vob", "video/mpeg"], ["m2v", "video/mpeg"], ["mka", "audio/x-matroska"],
        ["ac3", "audio/ac3"], ["eac3", "audio/eac3"], ["dts", "audio/vnd.dts"], ["mp2", "audio/mp2"]
      ]);
      const MARKDOWN_EXTS = new Set(["md", "markdown", "mdown", "mkd", "mkdn"]);
      const JSON_EXTS = new Set(["json", "jsonc", "json5", "ipynb", "geojson", "webmanifest", "excalidraw"]);
      const TABLE_EXTS = new Set(["csv", "tsv"]);
      const ARCHIVE_EXTS = new Set(["zip", "zipx", "jar", "war", "ear", "apk", "cbz", "cbr", "rar", "7z", "tar", "tgz", "gz", "gzip", "bz2", "bzip2", "tbz", "tbz2", "xz", "txz", "lzma", "zst", "tzst", "cab", "ar", "cpio", "iso", "xar", "lha", "lzh"]);
      const ZIP_EXTS = new Set(["zip", "zipx", "jar", "war", "ear", "apk", "cbz"]);
      const DIRECTORY_EXTS = new Set(["rar", "cbr", "7z", "bz2", "bzip2", "tbz", "tbz2", "cab", "ar", "cpio", "iso", "xar", "lha", "lzh"]);
      const LOCAL_ARCHIVE_EXTS = new Set([...ZIP_EXTS, "tar", "tgz", "gz", "gzip"]);
      const PACKAGE_BYTES = 32 * 1024 * 1024;
      const MAX_ENTRIES = 8192;
      const FONT_EXTS = new Set(["ttf", "otf", "woff", "woff2"]);
      const FONT_PREVIEW_BYTES = 16 * 1024 * 1024;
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
        "cjs", "bash", "cc", "srt", "vtt", "lrc", "ass", "ssa", "ics", "vcf", "rst", "xhtml",
        "jsonl", "ndjson", "properties", "env", "dart", "lua", "zsh", "fish", "less", "scss", "sass",
        "svelte", "astro", "cts", "rss", "atom", "xsd", "xsl", "plist", "gradle", "r", "clj",
        "markdownlint", "dockerfile", "gitignore", "gitattributes", "editorconfig", "npmrc", "lock",
        "cmake", "csproj", "fs", "vb", "scala", "groovy", "pl", "pm", "erl", "ex", "exs", "jl",
        "rbw", "rmd", "adoc", "asciidoc", "mdx", "texi", "dtd", "xaml",
        "gql", "reg", "cmd", "psm1", "vbs", "asm", "s", "m", "mm", "hxx", "cxx",
        "gpx", "kml", "drawio", "dio", "mermaid", "mmd", "plantuml", "puml", "typ", "typst"
      ]);
      const TEXT_NAMES = /^(?:readme|license|licence|authors|changelog|makefile|cmakelists|dockerfile|gemfile|rakefile|procfile|jenkinsfile|vagrantfile|copying|notice|hosts)$/i;
      const OFFICE_KIND_BY_EXT = {
        docx: "docx", docm: "docx", dotx: "docx", dotm: "docx",
        xlsx: "xlsx", xlsm: "xlsx", xltx: "xlsx", xltm: "xlsx",
        pptx: "pptx", pptm: "pptx", ppsx: "pptx", ppsm: "pptx", potx: "pptx", potm: "pptx"
      };
      const OFFICE_COMPAT_EXTS = new Set(["doc", "dot", "rtf", "odt", "fodt", "xls", "xlsb", "xlt", "ods", "fods", "numbers", "ppt", "pps", "pot", "odp", "fodp"]);
      const OPEN_XML_EXTS = new Set(Object.keys(OFFICE_KIND_BY_EXT));
      const params = new URLSearchParams(window.location.search);
      const state = {
        fileUrl: "",
        /* 带密码的请求地址：所有对 /file/:id 的读取都用它，state.fileUrl 保持干净用于复制直链 */
        authUrl: "",
        password: String(params.get("password") || ""),
        requiresDescription: false,
        downloadFileHint: undefined,
        skipOfficeOnline: false,
        textLimit: KVaultPreviewRead.INITIAL_BYTES,
        textTruncated: false,
        textWrap: true,
        textTimeline: true,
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
        fileKindIcon: document.getElementById("fileKindIcon"),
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
            /** @type {Element|null} */ (event.target).closest?.("input, textarea, select, [contenteditable], video, audio")) return;
        const action = { Escape: "close", ArrowLeft: "previous", ArrowRight: "next" }[event.key];
        if (inQuickLook && action) {
          if (action !== "close" && /** @type {Element|null} */ (event.target).closest?.(".table-scroll, .text-view, .data-code")) return;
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
      let disposePreview = null;
      let copyTimer = 0;
      window.addEventListener("pagehide", () => {
        previewRequests.abort();
        clearViewer();
        if (copyTimer) {
          window.clearTimeout(copyTimer);
          setCopyFeedback(false);
        }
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
          state.requiresDescription = (Boolean(getLocalFileId(state.fileUrl)) && (!title || state.extension === "ts")) || state.kind === "unsupported";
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
        const mode = getLocalFileId(url.href) && !response.redirected && response.headers.get("X-KVault-Download-Mode");
        state.downloadFileHint = mode === "native" || mode === "telegram-chunked"
          ? { telegramChunked: mode === "telegram-chunked" } : undefined;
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
        const localId = getLocalFileId(state.fileUrl);
        if ((response.status === 401 || response.status === 403) && localId.startsWith("__kvault_internal/bundle/")) {
          setFilePassword("");
          showStatus("这个文件需要重新解锁", "请回到合集分享页，输入访问密码后再打开预览。", "error");
          return true;
        }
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
          if (!parsed.pathname.startsWith("/file/") || parsed.pathname.startsWith("/file/__kvault_internal/bundle/")) return url;
          parsed.searchParams.set("password", password);
          return parsed.href;
        } catch {
          return url;
        }
      }

      function setFilePassword(password) {
        state.downloadFileHint = undefined;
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
        if (ext === "m4s") return "video";
        if (/^x?html?$/.test(ext) || (ext === "ts" && /^(text\/|application\/typescript)/.test(type))) return "text";
        if (type.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
        if ((ext === "ogg" || ext === "mpeg") && type.startsWith("audio/")) return "audio";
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
        if (ext === "epub") return "ebook";
        if (TEXT_EXTS.has(ext) || (!ext && TEXT_NAMES.test(state.fileName))) return "text";
        if (SUMMARY_EXTS.has(ext)) return "summary";
        if (type.startsWith("text/") || /^application\/(?:x-)?(?:javascript|typescript|xml|yaml|json|[a-z0-9.-]+\+(?:json|xml))$/.test(type)) return "text";
        return "unsupported";
      }

      function makeFileIcon(name, contentType, isFolder) {
        const icon = document.createElement("i");
        icon.className = KVault.fileIconClass(name, contentType, isFolder);
        icon.setAttribute("aria-hidden", "true");
        return icon;
      }

      function updateHeader() {
        document.title = `${state.fileName} | K-Vault`;
        els.fileName.textContent = state.fileName;
        els.fileName.title = state.fileName;
        // A display-title override may omit the file’s extension.
        const iconName = getExtension(state.fileName) ? state.fileName : urlPathName(state.fileUrl);
        els.fileKindIcon.className = KVault.fileIconClass(iconName, state.contentType);
        els.fileType.textContent = displayTypeName(state.kind, state.extension);
        if (state.fileSize > 0) {
          els.fileSize.hidden = false;
          els.fileSize.textContent = formatSize(state.fileSize);
        }
      }

      function displayTypeName(kind, ext) {
        if (ext === "m4s") return "分段媒体 · M4S";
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
          ebook: "电子书",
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
        if (state.kind === "office" || OPEN_XML_EXTS.has(state.extension)) return renderLocalOffice();

        if (state.kind === "image") {
          const special = ["tif", "tiff", "heic", "heif", "hif"].includes(state.extension);
          if (special && state.fileSize <= 16 * 1024 * 1024) await renderPortableImage();
          else renderImage();
        } else if (state.kind === "video") {
          await renderVideo();
        } else if (state.kind === "audio") {
          renderAudio();
        } else if (state.kind === "pdf") {
          await renderPdf();
        } else if (state.kind === "markdown") {
          await renderMarkdown();
        } else if (state.kind === "json") {
          await renderJson();
        } else if (state.kind === "table") {
          await renderTableData();
        } else if (state.kind === "ebook") {
          await renderEbook();
        } else if (state.kind === "archive") {
          await renderArchive();
        } else if (state.kind === "font") {
          await renderFont();
        } else if (state.kind === "email") {
          await renderEmail();
        } else if (state.kind === "summary") {
          renderCapabilitySummary();
        } else if (state.kind === "text") {
          await renderText();
        } else {
          showStatus("此格式暂不支持在线预览", "可以直接下载后用本地应用打开。", "info");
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
        actions.append(online, officePreviewButton("在本机预览", useExistingOfficePreview));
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
          officePreviewButton("在本机预览", useExistingOfficePreview),
          officePreviewButton("下载文件", downloadFile)
        );
        els.viewer.append(frame, actions);
      }

      function setViewerClass() {
        els.viewer.className = "viewer";
        els.viewer.dataset.kind = state.kind;
        if (state.kind === "image" || state.kind === "video" || state.kind === "audio") {
          els.viewer.classList.add("media");
        }
      }

      function clearViewer() {
        disposePreview?.();
        disposePreview = null;
        imageGestures?.dispose();
        imageGestures = null;
        for (const media of /** @type {NodeListOf<HTMLMediaElement>} */ (els.viewer.querySelectorAll("video, audio"))) {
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

      async function renderPortableImage() {
        const signal = previewRequests.signal;
        const tiff = /^tiff?$/.test(state.extension);
        showStatus("正在载入图片", tiff ? "预览 TIFF 第一页" : "正在本地解码照片");
        const buffer = await readPreviewPackage("图片", 16 * 1024 * 1024);
        signal.throwIfAborted();
        const blob = new Blob([buffer], { type: tiff ? "image/tiff" : "image/heic" });
        // Let Safari and other capable browsers decode native photos without downloading codecs.
        try {
          const bitmap = await createImageBitmap(blob);
          bitmap.close();
        } catch {
          signal.throwIfAborted();
          const { decodePhoto } = await import("./preview-photo.js");
          const decoded = await decodePhoto(buffer, tiff, signal);
          signal.throwIfAborted();
          setViewerClass();
          renderImage(decoded);
          return;
        }
        signal.throwIfAborted();
        setViewerClass();
        renderImage(blob);
      }

      function renderImage(blob) {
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
        const loading = !blob && !thumb ? document.createElement("div") : null;
        if (loading) {
          loading.className = "ql-loading";
          loading.setAttribute("role", "status");
          const spinner = document.createElement("div");
          spinner.className = "spinner";
          spinner.setAttribute("aria-hidden", "true");
          const caption = document.createElement("span");
          caption.textContent = "正在加载图片…";
          loading.append(spinner, caption);
        }
        const controls = document.createElement("div");
        controls.className = "ql-zoom-tools ql-inline-zoom";
        controls.hidden = true;
        controls.innerHTML = `
          <button class="ql-button" type="button" aria-label="缩小" title="缩小"><span class="ql-glyph" aria-hidden="true">−</span></button>
          <button class="ql-button ql-zoom-value" type="button" aria-label="还原缩放" title="还原缩放">100%</button>
          <button class="ql-button" type="button" aria-label="放大" title="放大"><i class="fas fa-plus" aria-hidden="true"></i></button>`;
        const [smaller, reset, larger] = /** @type {HTMLCollectionOf<HTMLButtonElement>} */ (controls.children);
        smaller.disabled = reset.disabled = true;
        smaller.onclick = () => imageGestures?.zoom(1 / 1.35);
        reset.onclick = () => imageGestures?.zoom(0);
        larger.onclick = () => imageGestures?.zoom(1.35);
        image.onload = () => {
          if (!image.isConnected) return;
          thumb?.remove();
          loading?.remove();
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
        if (loading) surface.appendChild(loading);
        els.viewer.append(surface, controls);
        if (blob) {
          const url = URL.createObjectURL(blob);
          const release = () => URL.revokeObjectURL(url);
          image.addEventListener("load", release, { once: true });
          image.addEventListener("error", release, { once: true });
          previewRequests.signal.addEventListener("abort", release, { once: true });
          image.src = url;
        } else {
          image.src = state.authUrl || state.fileUrl;
        }
      }

      /** Read a single, explicitly requested init-less fragment, never an unbounded remote track. */
      async function readTrackFragment(source, signal) {
        const max = 32 * 1024 * 1024;
        if (!getLocalFileId(source)) throw new Error("仅支持本站分片");
        /** @type {RequestInit} */
        const options = { signal, headers: { Range: 'bytes=0-' + max }, redirect: "error", credentials: "same-origin" };
        // The primary uses its existing password gate. A companion must use its
        // own address and never change the primary's credentials or gate.
        const response = source === state.authUrl ? await fetchFileContent("分片", options) : await fetch(source, options);
        return KVaultPreviewRead.readFragment(response, max);
      }

      /** Keep the ordinary browser player and the separate M4S flow independent of the decoder. */
      function playMedia(media, container) {
        const audio = media instanceof HTMLAudioElement;
        const local = getLocalFileId(state.fileUrl);
        const canFallback = local && !["wmv", "wma", "m3u8", "mid", "midi", "aiff", "aif", "ape"].includes(state.extension);
        const fallback = async () => {
          if (!media.isConnected || previewRequests.signal.aborted) return;
          media.onerror = media.onloadedmetadata = null;
          const title = audio ? "音频加载失败" : "视频加载失败";
          const detail = "此编码或存储端不支持在线播放，请下载后播放。";
          if (!canFallback) return showNativeFailure(media, title, detail);
          media.removeAttribute("src");
          media.load();
          const frame = document.createElement("div");
          frame.className = "media-frame";
          frame.textContent = "正在准备兼容播放…";
          container.replaceWith(frame);
          const fail = () => {
            if (frame.isConnected && !previewRequests.signal.aborted) showStatus(title, detail, "error");
          };
          try {
            if (!state.contentType) await hydrateFileInfo();
            if (!frame.isConnected || previewRequests.signal.aborted) return;
            const { mountMedia } = await import("./preview-media.js");
            if (!frame.isConnected || previewRequests.signal.aborted) return;
            disposePreview = mountMedia({
              frame, audio, autoplay: state.autoplay, fail,
              close: () => requestQuickLookAction("close"),
              fetchRange: (start, end, signal) => fetchFileContent("媒体", {
                signal, headers: { Range: "bytes=" + start + "-" + end },
                cache: "no-store", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer",
              }),
            });
          } catch { fail(); }
        };
        const mime = COMPAT_MIME.get(state.extension);
        if (canFallback && mime && !media.canPlayType(mime)) return void fallback();
        media.onerror = fallback;
        if (!audio && canFallback && state.extension === "mkv") {
          media.onloadedmetadata = () => { if (!media.videoWidth) fallback(); };
        }
        media.src = state.authUrl || state.fileUrl;
      }

      async function renderVideo() {
        clearViewer();
        const frame = document.createElement("div");
        frame.className = "media-frame";
        const video = document.createElement("video");
        video.className = "preview-video";
        video.controls = true;
        video.playsInline = true;
        video.preload = "metadata";
        video.autoplay = state.autoplay;
        frame.appendChild(video);
        els.viewer.appendChild(frame);
        if (state.extension === "m4s") {
          const { mountTracks } = await import("./preview-tracks.js");
          if (!frame.isConnected || previewRequests.signal.aborted) return;
          const choices = inQuickLook && getLocalFileId(state.fileUrl)
            ? window.parent.KVaultQuickLook?.tracksFor?.(document) || [] : [];
          disposePreview = mountTracks({
            frame, video, primary: state.authUrl, choices,
            checkAccess: async () => {
              if (getLocalFileId(state.fileUrl)) await hydrateFileInfo();
            },
            readFragment: readTrackFragment,
          });
          return;
        }
        playMedia(video, frame);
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
        panel.append(head, wave, audio);
        els.viewer.appendChild(panel);
        playMedia(audio, panel);
      }

      async function renderPdf() {
        const source = new URL(state.authUrl || state.fileUrl);
        if (!getLocalFileId(source.href) || source.username || source.password) {
          showStatus("此 PDF 来源无法内嵌", "可以下载后使用本地阅读器打开。", "info");
          return;
        }
        showStatus("正在读取 PDF", "在此设备上按页预览。");
        const controller = new AbortController();
        const { signal } = controller;
        const timeout = setTimeout(() => onFailure(new Error("PDF load timeout")), 30000);
        disposePreview = () => { clearTimeout(timeout); controller.abort(); };
        function onFailure(error) {
          if (signal.aborted || error?.name === "PreviewAccessError") return;
          showStatus(error?.name === "PasswordException" ? "PDF 文档已加密" : "无法在此预览 PDF",
            "可以用浏览器打开原文件，或下载后使用本地阅读器。", "error");
          const open = document.createElement("button");
          open.type = "button";
          open.className = "ql-button";
          open.textContent = "打开原文件";
          open.onclick = () => els.openBtn.click();
          els.viewer.querySelector(".status").append(open);
        }
        try {
          const { mountPdf } = await import("./preview-pdf.mjs");
          if (signal.aborted) return;
          await mountPdf({
            viewer: els.viewer, signal, onFailure,
            fetchWindow: headers => fetchFileContent("PDF", {
              headers, signal, credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer"
            })
          });
        } catch (error) {
          onFailure(error);
        } finally {
          clearTimeout(timeout);
        }
      }

      async function renderText() {
        showStatus("正在读取文本", "只读预览，先载入文件开头。");
        const text = await fetchText("文本");
        if (text === "" && !state.textTruncated) {
          showStatus("没有可展示的文本", "仍可使用下载按钮保存原文件。", "info");
          return;
        }
        clearViewer();
        const view = KVaultPreviewText.createPlainView(text);
        view.tabIndex = 0;
        view.classList.toggle("ql-no-wrap", !state.textWrap);
        const toolbar = document.createElement("div");
        toolbar.className = "ql-text-bar";
        const label = document.createElement("span");
        const type = state.extension.toUpperCase();
        label.textContent = (type ? type + " · " : "") +
          (/^x?html?$/.test(state.extension) ? "只读源码" : "只读文本");
        const wrap = document.createElement("button");
        wrap.type = "button";
        wrap.className = "ql-button";
        wrap.setAttribute("aria-pressed", String(state.textWrap));
        wrap.textContent = "自动换行";
        wrap.onclick = () => {
          const off = view.classList.toggle("ql-no-wrap");
          state.textWrap = !off;
          wrap.setAttribute("aria-pressed", String(state.textWrap));
        };
        const cues = KVaultPreviewText.createCueView(text, state.extension);
        toolbar.append(label, wrap);
        if (cues) {
          const mode = document.createElement("button");
          mode.type = "button";
          mode.className = "ql-button";
          let timeline = state.textTimeline;
          const update = () => {
            label.textContent = type + (timeline ? " · 时间轴" : " · 只读源码");
            wrap.hidden = timeline;
            mode.textContent = timeline ? "查看源码" : "查看时间轴";
          };
          mode.onclick = () => {
            timeline = !timeline;
            state.textTimeline = timeline;
            if (timeline) view.replaceWith(cues);
            else cues.replaceWith(view);
            update();
          };
          update();
          toolbar.appendChild(mode);
        }
        els.viewer.append(toolbar, cues && state.textTimeline ? cues : view);
        appendTextBudgetNotice();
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
        els.viewer.appendChild(KVaultPreviewText.createMarkdownView(text));
        appendTextBudgetNotice();
      }

      async function renderJson() {
        showStatus("正在解析 JSON", "会先在浏览器本地格式化，解析失败时回退为源码预览。");
        const text = await fetchText("JSON");
        const view = KVaultPreviewText.createJsonView(text, textDataOptions());
        clearViewer();
        els.viewer.appendChild(view);
        appendTextBudgetNotice();
      }

      async function renderTableData() {
        showStatus("正在读取表格数据", "CSV/TSV 会转换成可横向滚动的只读表格。");
        const text = await fetchText("表格");
        const view = KVaultPreviewText.createTableView(text, state.extension, textDataOptions());
        if (view) {
          clearViewer();
          els.viewer.appendChild(view);
        } else {
          showStatus("暂无完整表格行", "当前读取范围内没有完整数据行。", "info");
        }
        appendTextBudgetNotice();
      }

      function textDataOptions() {
        return {
          truncated: state.textTruncated,
          sizeLabel: state.fileSize > 0 ? formatSize(state.fileSize) : "未知",
          createPage(title, detail, fields) {
            const view = createPagedView("data-view", "data-page");
            const page = view.firstElementChild;
            appendPageHeading(page, title, detail);
            page.appendChild(createDataSummary(fields));
            return view;
          }
        };
      }

      /** Read only complete packages; the server may ignore Range or omit Content-Length. */
      async function readPreviewPackage(label, max = PACKAGE_BYTES) {
        const error = new Error(`${label}不完整或超过 ${formatSize(max)} 的在线预览上限，请下载后打开。`);
        if (state.fileSize > max) throw error;
        const response = await fetchFileContent(label);
        try {
          const blob = await KVaultPreviewRead.readFragment(response, max);
          return await blob.arrayBuffer();
        } catch (cause) {
          if (cause.name === "AbortError") throw cause;
          throw error;
        }
      }

      async function renderEbook() {
        showStatus("正在打开电子书", "仅读取正文，不加载外部资源。");
        const { createBook } = await import("./preview-epub.js");
        const zip = await loadZip(await readPreviewPackage("电子书"));
        const wrapper = createPagedView("doc-view", "doc-page");
        await createBook(zip, /** @type {HTMLElement} */ (wrapper.firstElementChild), previewRequests.signal);
        if (previewRequests.signal.aborted) return;
        clearViewer();
        els.viewer.appendChild(wrapper);
      }

      async function renderArchive() {
        const ext = state.extension;
        if (DIRECTORY_EXTS.has(ext)) {
          showStatus("正在读取压缩包目录", "只列出条目，不提取文件。");
          const signal = previewRequests.signal;
          const buffer = await readPreviewPackage("压缩包");
          try {
            const { listDirectory } = await import("./preview-directory.js");
            const names = await listDirectory(buffer, signal);
            signal.throwIfAborted();
            renderArchivePage(`${ext.toUpperCase()} 目录`, names.map(name => ({ name, listOnly: true })), null);
          } catch (error) {
            if (signal.aborted) throw error;
            showStatus("无法显示此压缩包的目录",
              "仅支持部分未加密的单卷归档。含 LZMA 压缩目录的 7Z、加密目录或超出读取上限的文件，请下载后用本地工具打开。", "info");
          }
          return;
        }
        if (!LOCAL_ARCHIVE_EXTS.has(ext)) {
          renderCapabilitySummary({
            title: "压缩包已识别",
            detail: "当前格式暂不能直接列出目录，请下载后用本地解压工具打开。",
            category: "归档容器",
            notes: [["支持", "ZIP、JAR、CBZ、TAR、TAR.GZ 等可在浏览器中查看。"]]
          });
          return;
        }
        showStatus("正在读取压缩包目录", "在浏览器中查看目录，不写入磁盘。");
        const buffer = await readPreviewPackage("压缩包");
        if (ZIP_EXTS.has(ext)) {
          const zip = await loadZip(buffer);
          renderArchivePage("ZIP 压缩包目录", zip.entries(), zip);
        } else if (ext === "tar") {
          const tar = createTarSource(buffer);
          renderArchivePage("TAR 归档目录", tar.entries(), tar);
        } else {
          const inflated = await inflatePackage(buffer, "gzip", PACKAGE_BYTES);
          if (ext === "tgz" || /\.tar\.g(?:zip|z)$/i.test(state.fileName)) {
            const tar = createTarSource(inflated.buffer);
            renderArchivePage("TAR.GZ 归档目录", tar.entries(), tar);
          } else {
            const name = state.fileName.replace(/\.g(?:zip|z)$/i, "") || "data";
            renderArchivePage("GZIP 归档", [{ name, uncompressedSize: inflated.length }], { bytes: async () => inflated });
          }
        }
      }

      function renderArchivePage(title, entries, source) {
        const visibleEntries = (source ? entries.filter((entry) => !entry.name.endsWith("/")) : entries).slice(0, 500);
        const wrapper = createPagedView("archive-view", "archive-page");
        const page = /** @type {HTMLElement} */ (wrapper.firstElementChild);
        const detail = source ? `共识别 ${entries.length} 个条目，当前展示前 ${visibleEntries.length} 个文件。`
          : `仅列出名称，不提取文件或打开链接。显示 ${visibleEntries.length} / ${entries.length} 项。`;
        appendPageHeading(page, title, detail);
        if (source) page.appendChild(createDataSummary([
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
          badge.textContent = !source ? "条目" : entry.isDirectory ? "目录" : (getExtension(entry.name) || "文件").slice(0, 4).toUpperCase();

          const name = document.createElement("div");
          name.className = "archive-name";
          name.append(makeFileIcon(entry.name, null, entry.isDirectory), entry.name);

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
        if (entry.isDirectory || entry.encrypted || entry.listOnly || (typeof entry.method === "number" && ![0, 8].includes(entry.method))) return false;
        const ext = getExtension(entry.name);
        const size = Number(entry.uncompressedSize || 0);
        if (size > 2 * 1024 * 1024) return false;
        return (IMAGE_EXTS.has(ext) && !["svg", "tif", "tiff", "heif", "heic", "jxl"].includes(ext)) || TEXT_EXTS.has(ext) || MARKDOWN_EXTS.has(ext) || JSON_EXTS.has(ext) || TABLE_EXTS.has(ext);
      }

      async function previewArchiveEntry(source, entry, previewBox) {
        previewBox.hidden = false;
        previewBox.replaceChildren();
        const header = document.createElement("header");
        header.textContent = entry.name;
        previewBox.appendChild(header);

        try {
          const data = await source.bytes(entry.name);
          if (!header.isConnected) return;
          if (!data) throw new Error("没有读取到内部文件内容。");
          const ext = getExtension(entry.name);
          if (IMAGE_EXTS.has(ext)) {
            const image = document.createElement("img");
            image.alt = entry.name;
            const url = URL.createObjectURL(new Blob([data], { type: mimeForExtension(ext) }));
            image.onload = image.onerror = () => URL.revokeObjectURL(url);
            image.src = url;
            image.style.maxWidth = "100%";
            image.style.display = "block";
            image.style.background = "#111827";
            previewBox.appendChild(image);
            return;
          }

          const text = new TextDecoder("utf-8").decode(data);
          const pre = document.createElement("pre");
          pre.textContent = JSON_EXTS.has(ext) ? KVaultPreviewText.tryFormatJson(text) : text;
          previewBox.appendChild(pre);
        } catch (error) {
          if (!header.isConnected) return;
          const pre = document.createElement("pre");
          pre.textContent = error.message || "内部文件预览失败。";
          previewBox.appendChild(pre);
        } finally {
          if (header.isConnected) previewBox.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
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
          const rawSize = readTarString(header, 124, 12).trim() || "0";
          if (!/^[0-7]+$/.test(rawSize)) throw new Error("TAR 条目长度无效。");
          const size = parseInt(rawSize, 8);
          if (offset + 512 + size > bytes.length || entries.length >= MAX_ENTRIES) {
            throw new Error("TAR 条目不完整或数量超过上限。");
          }
          const typeFlag = String.fromCharCode(header[156] || 0);
          const dataStart = offset + 512;
          const isDirectory = typeFlag === "5" || fullName.endsWith("/");

          if (fullName) {
            entries.push({
              name: fullName,
              uncompressedSize: size,
              compressedSize: size,
              method: "tar",
              listOnly: typeFlag !== "0" && typeFlag !== "\0",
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

      /** Read a complete font, retaining at most the font-specific budget.
       * @param {Response} response
       * @param {AbortSignal} signal
       * @returns {Promise<ArrayBuffer>}
       */
      async function readFontPreviewBytes(response, signal) {
        const lengthHeader = response.headers.get("Content-Length");
        const length = lengthHeader === null ? null : /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : NaN;
        const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get("Content-Range") || "");
        const total = range ? Number(range[2]) : null;
        const completeRange = response.status === 206 && total !== null && Number.isSafeInteger(total) &&
          total > 0 && Number(range[1]) === total - 1 && (length === null || length === total);
        const expected = completeRange ? total : length;
        const encoded = response.headers.get("Content-Encoding");
        // HTTP Content-Length describes the encoded body. Fetch decodes it;
        // CORS can also hide Content-Encoding. Count actual decoded bytes.
        const identity = (!encoded || encoded.toLowerCase() === "identity") && (response.type !== "cors" || encoded !== null);
        if (!response.body || (response.status !== 200 && !completeRange) ||
            (expected !== null && (!Number.isSafeInteger(expected) || expected > FONT_PREVIEW_BYTES))) {
          response.body?.cancel().catch(() => {});
          throw new Error("字体不完整或超出预览上限");
        }
        const reader = response.body.getReader();
        const parts = [];
        let size = 0, finished = false;
        try {
          while (true) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) { finished = true; break; }
            size += value.byteLength;
            if (size > FONT_PREVIEW_BYTES) throw new Error("字体超出预览上限");
            parts.push(value);
          }
          signal.throwIfAborted();
          if (!size || (identity && expected !== null && size !== expected)) throw new Error("字体不完整");
        } finally {
          if (!finished) reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        return new Blob(parts).arrayBuffer();
      }

      async function renderFont() {
        showStatus("正在加载字体样张", "字体只会临时注册到当前预览页。");
        if (!("FontFace" in window)) {
          showStatus("当前浏览器不支持 FontFace 预览", "可以下载字体后用本地字体管理器查看。", "error");
          return;
        }

        const signal = previewRequests.signal;
        const limitMessage = "仅支持完整且不超过 16 MiB 的字体预览，请下载后打开。";
        if (state.fileSize > FONT_PREVIEW_BYTES) {
          showStatus("此字体超出在线预览上限", limitMessage, "info");
          return;
        }
        const response = await fetchFileContent("字体");
        let bytes;
        try {
          bytes = await readFontPreviewBytes(response, signal);
        } catch {
          signal.throwIfAborted();
          showStatus("此字体无法在线预览", limitMessage, "info");
          return;
        }
        signal.throwIfAborted();
        const family = `KVaultPreviewFont${Date.now()}`;

        try {
          // Binary FontFace sources need no blob: URL or expanded CSP.
          const face = new FontFace(family, bytes);
          await face.load();
          signal.throwIfAborted();
          document.fonts.add(face);
        } catch (error) {
          signal.throwIfAborted();
          showStatus("字体加载失败", error.message || "浏览器无法解析该字体文件。", "error");
          return;
        }

        const wrapper = createPagedView("font-view", "font-page");
        const page = /** @type {HTMLElement} */ (wrapper.firstElementChild);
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
            detail: "MSG 属于复合二进制邮件容器。请下载后用邮件客户端打开。",
            category: "邮件归档"
          });
          return;
        }

        showStatus("正在解析邮件", "会在浏览器本地提取头信息、正文和附件清单。");
        const text = new TextDecoder().decode(await readPreviewPackage("邮件", 8 * 1024 * 1024));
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
            name.append(makeFileIcon(attachment.name, attachment.type), attachment.name || "未命名附件");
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
        const page = /** @type {HTMLElement} */ (wrapper.firstElementChild);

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
            detail: "当前文件无法在浏览器中完整显示，已保留文件信息和下载入口。",
            notes: [["覆盖", "包含旧版 Word、Excel、PPT、RTF、OpenDocument 等业务文档。"], ["建议", "如需完整还原版式，请用本地办公软件打开。"]]
          },
          {
            match: ["ofd"],
            title: "OFD 版式文档已识别",
            category: "国产版式文档",
            detail: "此格式暂不支持在线排版预览，请使用 OFD 阅读器打开。",
            notes: [["场景", "电子发票、公文、归档材料。"], ["边界", "OFD 高保真渲染需要专用解析器。"]]
          },
          {
            match: ["eml", "msg", "mbox"],
            title: "邮件归档已识别",
            category: "邮件",
            detail: "EML/MBOX 会尽量在本地提取正文和附件名；MSG 仅显示摘要。",
            notes: [["安全", "邮件 HTML 不会执行脚本。"], ["附件", "不打开附件或加载远程内容。"]]
          },
          {
            match: ["dwg", "dxf", "dwf", "dwfx", "xps"],
            title: "工程图纸已识别",
            category: "工程图纸（CAD/DWF）",
            detail: "K-Vault 已识别工程图纸类型。当前轻量预览提供安全摘要，完整矢量/图层渲染建议后续接入专用 CAD 渲染器。",
            notes: [["边界", "不在浏览器里执行不可信二进制指令。"], ["建议", "业务侧优先提供 PDF、DXF 或受控 CAD 预览服务。"]]
          },
          {
            match: ["xmind"],
            title: "XMind 脑图已识别",
            category: "脑图",
            detail: "暂不支持在线渲染脑图，请下载后用 XMind 打开。",
            notes: [["场景", "知识结构、会议纪要、项目规划。"], ["建议", "也可导出为 PDF 以查看版式。"]]
          },
          {
            match: ["geojson", "kml", "gpx", "shp"],
            title: "地理数据已识别",
            category: "地理数据",
            detail: "浏览器中不加载地图资源，请用本地地图软件打开。",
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
            detail: "此格式暂不支持在线阅读，请下载后用本地阅读器打开。",
            notes: [["场景", "培训手册、长篇阅读材料。"], ["策略", "正文解析按需执行，避免大文件阻塞。"]]
          },
          {
            match: ["olb", "dra", "gds", "oas", "oasis"],
            title: "EDA 文件已识别",
            category: "电子设计附件",
            detail: "此格式仅显示文件信息，不读取设计内容。",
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

      async function renderLocalOffice() {
        const signal = previewRequests.signal;
        const limit = 32 * 1024 * 1024;
        const tooLarge = "仅支持完整且不超过 32 MiB 的本地文档预览，请下载后打开。";
        if (state.fileSize > limit) throw new Error(tooLarge);
        showStatus("正在解析文档", "在浏览器本地只读预览，不会将文档发送给外部服务。");
        const response = await fetchFileContent("文档");
        const blob = await KVaultPreviewRead.readFragment(response, limit).catch(() => {
          signal.throwIfAborted();
          throw new Error(tooLarge);
        });
        signal.throwIfAborted();
        const [{ createOfficeView }, bytes] = await Promise.all([
          import("./preview-office.mjs"), blob.arrayBuffer()
        ]);
        const view = await createOfficeView(bytes, state.extension, signal);
        signal.throwIfAborted();
        clearViewer();
        els.viewer.append(view);
      }

      async function loadZip(arrayBuffer) {
        if (arrayBuffer.byteLength > PACKAGE_BYTES) throw new Error("压缩包超过在线预览大小上限。");
        const bytes = new Uint8Array(arrayBuffer);
        const view = new DataView(arrayBuffer);
        const eocd = findEndOfCentralDirectory(view);
        if (eocd < 0) throw new Error("文档不是有效的 ZIP/OpenXML 文件。");

        const totalEntries = view.getUint16(eocd + 10, true);
        const centralDirectoryOffset = view.getUint32(eocd + 16, true);
        if (totalEntries > MAX_ENTRIES || centralDirectoryOffset + view.getUint32(eocd + 12, true) > eocd ||
            view.getUint32(eocd + 4, true) || view.getUint16(eocd + 8, true) !== totalEntries) {
          throw new Error("ZIP 目录不完整、跨卷或条目数超过上限。");
        }
        const entries = new Map();
        let offset = centralDirectoryOffset;
        let remaining = 48 * 1024 * 1024;

        for (let index = 0; index < totalEntries; index += 1) {
          if (offset + 46 > eocd || view.getUint32(offset, true) !== 0x02014b50) throw new Error("ZIP 目录无效。");

          const flags = view.getUint16(offset + 8, true);
          const method = view.getUint16(offset + 10, true);
          const compressedSize = view.getUint32(offset + 20, true);
          const uncompressedSize = view.getUint32(offset + 24, true);
          const fileNameLength = view.getUint16(offset + 28, true);
          const extraLength = view.getUint16(offset + 30, true);
          const commentLength = view.getUint16(offset + 32, true);
          const localHeaderOffset = view.getUint32(offset + 42, true);
          if (!fileNameLength || fileNameLength > 4096 || offset + 46 + fileNameLength + extraLength + commentLength > eocd ||
              localHeaderOffset + 30 > centralDirectoryOffset) throw new Error("ZIP 条目头无效。");
          const nameBytes = bytes.subarray(offset + 46, offset + 46 + fileNameLength);
          const fileName = decodeZipName(nameBytes, flags);

          if (entries.has(fileName) || fileName.includes("\0")) throw new Error("ZIP 文件名重复或无效。");
          entries.set(fileName, {
            encrypted: Boolean(flags & 1),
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
          if (entry.encrypted || (view.getUint16(entry.localHeaderOffset + 6, true) & 1)) throw new Error("请用本地工具打开加密条目。");
          if (entry.uncompressedSize > Math.min(remaining, 16 * 1024 * 1024)) throw new Error("已达到本地解压预览上限。");
          if (view.getUint32(entry.localHeaderOffset, true) !== 0x04034b50 ||
              view.getUint16(entry.localHeaderOffset + 8, true) !== entry.method) {
            throw new Error(`ZIP 内部条目头缺失：${name}`);
          }

          const fileNameLength = view.getUint16(entry.localHeaderOffset + 26, true);
          const extraLength = view.getUint16(entry.localHeaderOffset + 28, true);
          const start = entry.localHeaderOffset + 30 + fileNameLength + extraLength;
          if (start + entry.compressedSize > centralDirectoryOffset || (entry.method === 0 && entry.uncompressedSize !== entry.compressedSize)) {
            throw new Error("ZIP 内部条目大小无效。");
          }
          remaining -= entry.uncompressedSize;
          const compressed = bytes.subarray(start, start + entry.compressedSize);
          if (entry.method === 0) return compressed.slice();
          if (entry.method === 8) {
            const data = await inflatePackage(compressed, "deflate-raw", entry.uncompressedSize);
            if (data.length !== entry.uncompressedSize) throw new Error("ZIP 内部条目不完整。");
            return data;
          }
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
          if (view.getUint32(offset, true) === 0x06054b50 && offset + 22 + view.getUint16(offset + 20, true) === view.byteLength) return offset;
        }
        return -1;
      }

      function decodeZipName(bytes, flags) {
        const decoder = new TextDecoder((flags & 0x0800) ? "utf-8" : "utf-8");
        return decoder.decode(bytes);
      }

      /** Bound actual decoded bytes as well as declared ZIP sizes; never inflate an entire unknown stream. */
      async function inflatePackage(bytes, format, limit) {
        const signal = previewRequests.signal;
        const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format), { signal }).getReader();
        const parts = [];
        let length = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > limit) {
              reader.cancel().catch(() => {});
              throw new Error("压缩内容超出解压预览上限。");
            }
            parts.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        return new Uint8Array(await new Blob(parts).arrayBuffer());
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
        if (variant === "error" && title !== "链接已失效") {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "ql-button";
          retry.textContent = "重新加载";
          retry.onclick = () => {
            retry.disabled = true;
            init();
          };
          status.appendChild(retry);
        }
        els.viewer.appendChild(status);
      }

      function setCopyFeedback(copied) {
        if (!copied) copyTimer = 0;
        els.copyBtn.toggleAttribute("data-copied", copied);
        els.copyBtn.querySelector(".ql-button__label").textContent = copied ? "已复制" : "复制直链";
      }

      async function copyDirectLink() {
        if (!state.fileUrl) return;
        const { signal } = previewRequests;
        try {
          await navigator.clipboard.writeText(state.fileUrl);
          if (signal.aborted) return;
          if (window.KVault) KVault.showToast("直链已复制", "success");
          setCopyFeedback(true);
          window.clearTimeout(copyTimer);
          copyTimer = window.setTimeout(() => setCopyFeedback(false), 1400);
        } catch {
          if (!signal.aborted) window.prompt("复制直链", state.fileUrl);
        }
      }

      function downloadFile() {
        if (!state.fileUrl) return;
        return KVault.scheduleDownload({
          url: state.authUrl || state.fileUrl, guideUrl: state.fileUrl,
          fileName: state.fileName || "download", size: state.fileSize, source: "preview", file: state.downloadFileHint,
        });
      }

    })();
