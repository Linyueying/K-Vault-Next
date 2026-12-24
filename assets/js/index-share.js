// @ts-check
;(function () {
  "use strict";
  // Keep the classic global and CommonJS type view bound to the same fragment.
  const { share } = { share: {
    data() { return {
        /* 交付结果 */
        resultSelectMode: false,
        /* 上一次模式切换的时刻。退场动画结束后，「完成」腾出的那个屏幕位置会被
           「清空」接管，用它挡掉惯性/连点造成的误 arm —— 详见 handleClearResults。 */
        lastSelectModeAt: 0, resultMenuFor: null, resultFormatMenuOpen: false, resultLinksOpen: false,
        clearArmed: false, clearArmTimer: null,
        /* 删除 / 移动期间锁住选择条，避免重复提交。 */
        resultBatchBusy: false, historyBatchBusy: false,
        /* 旧版上传前分享参数；保持与原来相同的默认值和提交规则。 */
        shareEnabled: false, shareExpiresIn: 0, sharePassword: "", shareSlug: "",
        /* 分享弹窗 */
        shareDialogVisible: false, shareDialogItem: null,
        /* 合集分享：本次弹窗要分享的条目列表。
           长度 > 1 时走合集分支；长度 1 或 0 时沿用原有单文件路径。
           用数组而非单值，是为了让「单文件」成为「多文件」的退化情形，
           两条路径共用同一套表单与校验。 */
        shareDialogItems: [], shareDialogMode: "create", shareDialogBusy: false,
        /* 本次弹窗是否刚刚新建过分享。成功创建后 mode 会切到 manage
           （便于"再改一次"走 update），结果面板要靠它区分
           「分享链接已生成」与「分享设置已生效」两种文案。 */
        shareDialogCreated: false, shareDialogError: "", shareDialogResult: null, shareDialogRevoking: false,
        shareDialogForm: { expiresIn: 0, password: "", slug: "", keepPassword: true, keepSlug: true, title: "", description: "" },
        shareDialogShowPassword: false,
        /* 分享目录模式：非空表示本次弹窗在分享某个 folderPath。
           结构：{ path, name, fileCount, includeSubfolders }。
           与 shareDialogItems 互斥 —— 目录分享走服务端按 folderPath 解析成员，
           前端不需要预先收集文件 ID。 */
        shareDialogFolder: null,
        /* 合集 / 目录分享创建成功后回写的 slug。
           有它才能把「再改一次短链 / 标题」变成一次 update，
           而不是又建出一个新分享（旧实现里合集建完就没法改了）。 */
        shareDialogSlug: "",
    }; },
    selection: {
      selectedCount() { return this.uploadedFiles.filter((f) => f.selected).length; },
      selectedFiles() { return this.uploadedFiles.filter((f) => f.selected); },
      isAllSelected() { return this.uploadedFiles.length > 0 && this.uploadedFiles.every((f) => f.selected); },
    },
    identity: {
      normalizedShareSlug() {
        return String(this.shareSlug || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 64);
      },
      /* 单文件从条目、合集 / 目录从创建结果取当前短链；
         仅有短链可保留时才显示「保留当前短链」。 */
      shareDialogCurrentSlug() {
        if (this.shareDialogItem) return String(this.shareDialogItem.shareSlug || "").trim();
        return String(this.shareDialogSlug || "").trim();
      },
      /* 分享二维码。内容就是分享链接本身，纯前端生成（vendor/qrcode.js），
         不请求任何外部服务 —— 分享链接属于敏感信息，不该过第三方。 */
      shareDialogQr() {
        const url = this.shareDialogResult && this.shareDialogResult.url;
        if (!url || typeof window === "undefined" || !window.QRCode) return "";
        try {
          return window.QRCode.toSvg(url, { ecl: "M", margin: 1, dark: "currentColor" });
        } catch (err) {
          return "";
        }
      },
    },
    computed: {
      /* 是否为合集分享（多选文件 或 分享整个目录）。单文件分享时全程为 false，
         所有既有分支因此保持原样。 */
      isShareDialogBundle() {
        return this.shareDialogItems.length > 1 || !!this.shareDialogFolder;
      },
      shareDialogTitle() {
        if (this.shareDialogFolder) return `分享目录「${this.shareDialogFolder.name}」`;
        if (this.isShareDialogBundle) return `分享 ${this.shareDialogItems.length} 个文件`;
        return this.shareDialogMode === "manage" ? "管理分享" : "分享文件";
      },
      /* 弹窗副标题：合集列出文件名预览，单文件显示完整名，目录显示路径。 */
      shareDialogItemsLabel() {
        if (this.shareDialogFolder) {
          const path = this.shareDialogFolder.path || "根目录";
          const count = this.shareDialogFolder.fileCount > 0 ? `（${this.shareDialogFolder.fileCount} 个文件）` : "";
          return `目录：${path}${count}`;
        }
        if (this.isShareDialogBundle) {
          const names = this.shareDialogItems.map((it) => this.getDisplayName(it));
          const head = names.slice(0, 4).join("、");
          return names.length > 4 ? `${head} 等 ${names.length} 个文件` : head;
        }
        return this.shareDialogItem ? this.getDisplayName(this.shareDialogItem) : "";
      },
      shareDialogExpiryHint() {
        const expiresIn = Number(this.shareDialogForm.expiresIn) || 0;
        if (this.shareDialogMode === "manage" && expiresIn === 0) return "保持不变。选择具体时长才会覆盖当前设置。";
        if (expiresIn === 0) return "永久有效。";
        return `从此刻起 ${this.formatShareDuration(expiresIn)}内可访问。`;
      },
      sharePasswordPlaceholder() {
        if (this.shareDialogMode !== "manage") return "留空表示不加密";
        if (!this.shareDialogForm.keepPassword) return "留空即清除密码";
        return "留空则不修改";
      },
      shareSlugPlaceholder() {
        if (this.shareDialogMode !== "manage") return "留空则自动生成";
        if (!this.shareDialogForm.keepSlug) return "留空即取消自定义短链";
        return "留空则不修改";
      },
      /* 标题 / 说明的占位文案：直接把"不填会显示什么"写在框里，
         用户不用猜——这比另起一行小字说明更有效。 */
      shareTitlePlaceholder() {
        if (this.shareDialogFolder) return `留空则显示「${this.shareDialogFolder.name}」`;
        if (this.isShareDialogBundle) return `留空则显示「${this.shareDialogItems.length} 个文件的合集」`;
        if (this.shareDialogItem) return `留空则显示「${this.getDisplayName(this.shareDialogItem)}」`;
        return "给这次分享起个名字";
      },
      shareDescriptionPlaceholder() {
        return "选填。访客会在文件上方看到这句话（例如：原图未压缩，单张约 8MB）";
      },
    },
    methods: {
      /* 单位是**秒**（下拉选项给的原始值），与 admin.html 的同名方法（毫秒）
         不同 —— 两页各调各的，不会互相污染，但改的时候别抄错单位。 */
      formatShareDuration(seconds) {
        const map = { 3600: "1 小时", 86400: "1 天", 604800: "7 天", 2592000: "30 天", 31536000: "365 天" };
        if (map[seconds]) return map[seconds];
        const days = Math.round(seconds / 86400);
        return days >= 1 ? `${days} 天` : "1 小时内";
      },
      /* ===== 分享 ===== */
      buildShareOptions() {
        if (!this.shareEnabled) return null;
        const rawSlug = String(this.shareSlug || "").trim();
        const slug = this.normalizedShareSlug;
        if (rawSlug && !slug) { this.showToast("短链只能包含字母、数字、下划线或短横线。", "error"); return null; }
        const password = String(this.sharePassword || "");
        if (password.length > 200) { this.showToast("访问密码过长（最多 200 个字符）。", "error"); return null; }
        const expiresIn = Number(this.shareExpiresIn) || 0;
        if (!expiresIn && !slug && !password) return null;
        return { expires_in: expiresIn || undefined, slug: slug || undefined, password: password || undefined };
      },
      resolveSharePath(item, explicitSlug) {
        if (!item) return "";
        const slug = String(explicitSlug || item.shareSlug || "").trim();
        if (slug) return `/s/${slug}`;
        const direct = String(item.sharePath || "").trim();
        if (direct) return direct;
        const fileName = String(item.fileName || item.name || "").trim();
        if (!fileName) return "";
        const folder = String(item.folderPath || this.folderPath || "").replace(/^\/+|\/+$/g, "");
        return `/share/${folder ? `${folder}/` : ""}${encodeURIComponent(fileName)}`;
      },
      applyShareResult(target, payload, submittedSlug) {
        if (!target || !payload) return target;
        const slug = String(payload.shareSlug || "").trim() || String(submittedSlug || "").trim() || String(target.shareSlug || "").trim();
        const incoming = payload.sharePath || (slug ? `/s/${slug}` : "");
        const hasCustomSlug = Boolean(submittedSlug || target.shareSlug);
        const nextPath = (hasCustomSlug && !payload.shareSlug) ? "" : incoming;
        const hasShareData = Boolean(nextPath || payload.shareExpiresAt || payload.sharePasswordProtected || submittedSlug);
        if (!hasShareData) return target;
        const finalPath = nextPath || this.resolveSharePath(Object.assign({}, target, { shareSlug: slug }));
        target.shareSlug = slug;
        target.sharePath = finalPath;
        target.shareExpiresAt = payload.shareExpiresAt || 0;
        target.shareProtected = Boolean(payload.sharePasswordProtected);
        /* 分享文案回写。payload 里没有这两个键时不改动（服务端未返回＝本次没碰），
           显式空串才清除 —— 与 slug / password 的哨兵语义保持一致。 */
        if (payload.shareTitle !== undefined) target.shareTitle = payload.shareTitle || "";
        if (payload.shareDescription !== undefined) target.shareDescription = payload.shareDescription || "";
        return target;
      },
      hasShare(item) {
        if (!item) return false;
        if (item.shareEnabled === false) return false;
        return Boolean(String(item.shareSlug || "").trim() || String(item.sharePath || "").trim() || Number(item.shareExpiresAt) > 0 || item.shareProtected);
      },
      shareUrlOf(item) {
        if (!item || !this.hasShare(item)) return "";
        const raw = this.resolveSharePath(item);
        if (!raw) return "";
        if (/^https?:\/\//i.test(raw)) return raw;
        return `${this.baseURL}${raw}`;
      },
      copyShareLink(item) {
        const url = this.shareUrlOf(item);
        if (!url) { this.showToast("该文件没有分享短链", "error"); return; }
        return this.copyLinkText(url, "已复制分享短链");
      },
      shareBadgeText(item) {
        if (!item || !this.hasShare(item)) return "";
        const bits = [];
        if (item.shareProtected) bits.push("加密");
        if (Number(item.shareExpiresAt) > 0) bits.push(item.shareExpiresAt > Date.now() ? "限时" : "已过期");
        return bits.length ? bits.join(" · ") : "分享中";
      },

      /* ===== 分享弹窗 ===== */
      openShareDialog(item) {
        if (!item) return;
        if (!item.url && !item.path && !item.name) { this.showToast("无法识别该文件，请刷新后重试", "error"); return; }
        const mode = this.hasShare(item) ? "manage" : "create";
        this.shareDialogItem = item;
        this.shareDialogItems = [item];
        this.shareDialogMode = mode;
        this.shareDialogError = "";
        this.shareDialogResult = null;
        this.shareDialogCreated = false;
        this.shareDialogSlug = "";
        this.shareDialogBusy = false;
        this.shareDialogRevoking = false;
        this.shareDialogShowPassword = false;
        this.shareDialogForm = {
          expiresIn: 0,
          password: "",
          slug: mode === "manage" ? "" : String(item.shareSlug || ""),
          keepPassword: true,
          keepSlug: true,
          /* 标题 / 说明回填当前值 —— 所见即所得，清空＝删除。 */
          title: String(item.shareTitle || ""),
          description: String(item.shareDescription || ""),
        };
        this.shareDialogVisible = true;
      },
      /* 分享目录入口：把某个 folderPath 下的所有文件作为一个合集来分享。
         与 shareSelected 平行 —— 后者聚合"已选中的文件"，这里聚合"目录里的文件"。
         成员解析交给服务端（按 folderPath 扫 KV），前端只负责把目录上下文带过去，
         因此不需要预先收集文件 ID，也不受前端加载分页的限制。 */
      handleShareFolder(node) {
        if (!node) return;
        const folder = {
          path: this.normalizeFolderPath(node.path || ""),
          name: node.name || (node.path ? node.path : "根目录"),
          fileCount: Number(node.fileCount) || 0,
          includeSubfolders: false,
        };
        this.shareDialogItem = null;
        this.shareDialogItems = [];
        this.shareDialogFolder = folder;
        this.shareDialogMode = "create";
        this.shareDialogError = "";
        this.shareDialogResult = null;
        this.shareDialogCreated = false;
        this.shareDialogSlug = "";
        this.shareDialogBusy = false;
        this.shareDialogRevoking = false;
        this.shareDialogShowPassword = false;
        this.shareDialogForm = {
          expiresIn: 0,
          password: "",
          slug: "",
          keepPassword: true,
          keepSlug: true,
          /* 目录名天然就是个好标题，但用户可能想换个说法，所以只做预填。 */
          title: folder.name || "",
          description: "",
        };
        this.shareDialogVisible = true;
      },
      /* 批量分享入口：把当前选中的文件作为一个合集来分享。
         选中数 < 2 时退化为单文件分享，直接复用 openShareDialog，
         避免出现「只有 1 个文件」的合集这种没有意义的形态。 */
      shareSelected() {
        const items = this.uploadedFiles.filter((f) => f.selected);
        if (!items.length) { this.showToast("请先选择要分享的文件", "error"); return; }
        if (items.length === 1) { this.openShareDialog(items[0]); return; }

        this.shareDialogItems = items.slice();
        this.shareDialogItem = null;
        this.shareDialogFolder = null;
        this.shareDialogMode = "create";
        this.shareDialogError = "";
        this.shareDialogResult = null;
        this.shareDialogCreated = false;
        this.shareDialogBusy = false;
        this.shareDialogRevoking = false;
        this.shareDialogShowPassword = false;
        /* 合集统一套用一套参数，因此从空表单起步 ——
           成员各自已有的分享设置不参与合并（那会产生"以谁为准"的歧义）。
           短链、标题、说明现在与单文件完全一致：可自定义，留空由服务端生成。 */
        this.shareDialogForm = {
          expiresIn: 0,
          password: "",
          slug: "",
          keepPassword: true,
          keepSlug: true,
          title: "",
          description: "",
        };
        this.shareDialogSlug = "";
        this.shareDialogVisible = true;
      },
      closeShareDialog() {
        this.shareDialogVisible = false;
        this.shareDialogItem = null;
        this.shareDialogItems = [];
        this.shareDialogFolder = null;
        this.shareDialogResult = null;
        this.shareDialogCreated = false;
        this.shareDialogSlug = "";
        this.shareDialogError = "";
        this.shareDialogBusy = false;
        this.shareDialogRevoking = false;
      },
      shareDialogTargetId() {
        const item = this.shareDialogItem;
        if (!item) return "";
        if (item.rawId) return item.rawId;
        let raw = String(item.url || item.path || item.name || "").trim();
        if (!raw) return "";
        if (/^https?:\/\//i.test(raw)) { try { raw = new URL(raw).pathname; } catch (e) {} }
        raw = raw.replace(/^\/file\//, "").replace(/^\/+/, "");
        raw = raw.split("?")[0].split("#")[0];
        try { return decodeURIComponent(raw); } catch (e) { return raw; }
      },
      async submitShareDialog() {
        const form = this.shareDialogForm;
        const password = String(form.password || "");
        if (password.length > 200) { this.shareDialogError = "访问密码过长（最多 200 个字符）。"; return; }
        const expiresIn = Number(form.expiresIn) || 0;
        const isManage = this.shareDialogMode === "manage";

        /* 分享文案：标题 / 说明。留空表示"不设置"（分享页回退到默认标题、
           不渲染说明块）—— 因此 manage 模式下清空输入框就是"删掉标题"，
           不需要额外的「保留」勾选框：表单打开时已填入当前值，所见即所得。 */
        const title = String(form.title || "").trim();
        const description = String(form.description || "").trim();
        if (title.length > 200) { this.shareDialogError = "分享标题最多 200 个字符。"; return; }
        if (description.length > 2000) { this.shareDialogError = "分享说明最多 2000 个字符。"; return; }

        const slugRaw = String(form.slug || "").trim();
        const slug = slugRaw.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 64);
        if (slugRaw && !slug) { this.shareDialogError = "短链只能包含字母、数字、下划线或短横线。"; return; }

        /* 目录分享分支：按 folderPath 让服务端解析成员，前端无需收集文件 ID。
           必须在下方「识别单文件」校验之前分流 —— 目录分享没有 item / targetId。 */
        if (this.shareDialogFolder) {
          await this.submitDirectoryShare({ expiresIn, password, slug, title, description, isManage });
          return;
        }

        /* 合集分支：多选时走合集接口。必须在下方「识别单文件」校验之前分流 ——
           批量分享时 shareDialogItem 为 null，若先校验 item 会被「无法识别该文件」误拦。 */
        if (this.isShareDialogBundle) {
          await this.submitBundleShare({ expiresIn, password, slug, title, description, isManage });
          return;
        }

        const item = this.shareDialogItem;
        const targetId = this.shareDialogTargetId();
        if (!item || !targetId) { this.shareDialogError = "无法识别该文件，请刷新后重试。"; return; }

        let submittedSlug = slug;
        if (!slug && !isManage) {
          /* 单文件分享没有"服务端生成短链"这条路径（接口把 slug 直接写进文件
             元数据），所以前端补一个随机值 —— 否则 /s/<裸文件ID> 会很长。 */
          const timestamp = Date.now().toString(36).slice(-4);
          const random = Math.random().toString(36).substring(2, 6);
          submittedSlug = timestamp + random;
        }

        const body = { action: isManage ? "update" : "create" };
        if (isManage) {
          body.expiresIn = Number(form.expiresIn) > 0 ? Number(form.expiresIn) : -1;
          body.password = password === "" && form.keepPassword ? -1 : password;
          body.slug = slugRaw === "" && form.keepSlug ? -1 : submittedSlug;
        } else {
          body.expiresIn = Number(form.expiresIn) || 0;
          body.password = password;
          body.slug = submittedSlug;
        }
        /* 标题 / 说明直接下发：空串即清除。与 slug / password 的 -1 哨兵不同，
           这两个字段在表单里始终显示当前值，清空就是明确的删除动作。 */
        body.title = title;
        body.description = description;
        this.shareDialogBusy = true;
        this.shareDialogError = "";
        try {
          const res = await fetch(`${this.baseURL}/api/manage/share/${encodeURIComponent(targetId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) {
            const messages = Array.isArray(data.messages) ? data.messages : [];
            this.shareDialogError = messages[0] || data.message || data.error || `请求失败（HTTP ${res.status}）`;
            return;
          }
          this.applyShareResult(item, data, isManage ? "" : slug);
          const resolvedPath = this.resolveSharePath(item, data.shareSlug);
          this.shareDialogResult = {
            path: resolvedPath,
            url: resolvedPath ? (/^https?:\/\//i.test(resolvedPath) ? resolvedPath : `${this.baseURL}${resolvedPath}`) : "",
            slug: data.shareSlug || item.shareSlug || "",
            expiresAt: data.shareExpiresAt || 0,
            passwordProtected: Boolean(data.sharePasswordProtected),
            active: Boolean(data.active),
            title: data.shareTitle || "",
            description: data.shareDescription || "",
          };
          if (resolvedPath) item.sharePath = resolvedPath;
          /* 创建成功后立刻切到 manage：表单里"当前值"就是刚提交的值，
             再点一次「保存修改」是幂等的，而不是又建一个分享。 */
          this.shareDialogCreated = !isManage;
          this.shareDialogMode = "manage";
          this.shareDialogForm.slug = "";
          this.shareDialogForm.keepSlug = true;
          this.shareDialogForm.keepPassword = true;
          this.persistHistory();
          this.showToast(isManage ? "分享设置已更新" : "分享已创建", "success");
        } catch (err) {
          console.error("分享配置失败:", err);
          this.shareDialogError = "网络错误，请稍后重试。";
        } finally { this.shareDialogBusy = false; }
      },
      /* 合集分享提交。
         现在与单文件分享共用同一份表单语义：自定义短链、标题、说明都可用，
         manage 模式下 `-1` 表示「保持不变」，空串表示「清除」。

         这消除了旧实现里两条最刺眼的不一致：
           · 旧版合集不能自定义短链 —— 只因为表单里挂了个 v-if；
           · 旧版合集创建完就再也改不了 —— 没有回写 slug，第二次提交必然是新建。 */
      async submitBundleShare({ expiresIn, password, slug, title, description, isManage }) {
        const items = this.shareDialogItems;
        const currentSlug = String(this.shareDialogSlug || "").trim();
        const isUpdate = Boolean(isManage && currentSlug);

        /* 新建必须带成员；update 不传 fileIds 即为「只改参数不动成员」。 */
        let fileIds = [];
        if (!isUpdate) {
          fileIds = items.map((it) => this.shareTargetIdOf(it)).filter(Boolean);
          if (!fileIds.length) { this.shareDialogError = "无法识别所选文件，请刷新后重试。"; return; }
        }
        const body = { action: isUpdate ? "update" : "create" };
        if (isUpdate) {
          /* ⚠️ slug 是「定位」用的，改名走 newSlug。服务端若把两者混用，
             会拿新短链去查一个还不存在的合集，返回误导性的「短链不存在」。 */
          body.slug = currentSlug;
          body.newSlug = slug || currentSlug;
          body.expiresIn = Number(expiresIn) > 0 ? Number(expiresIn) : -1;
          body.password = String(password || "") === "" && this.shareDialogForm.keepPassword ? -1 : String(password || "");
        } else {
          if (slug) body.slug = slug;
          body.fileIds = fileIds;
          body.expiresIn = Number(expiresIn) || 0;
          body.password = String(password || "");
        }
        body.title = title;
        body.description = description;

        this.shareDialogBusy = true;
        this.shareDialogError = "";
        try {
          const res = await fetch(`${this.baseURL}/api/manage/share-bundle`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) {
            const messages = Array.isArray(data.messages) ? data.messages : [];
            this.shareDialogError = messages[0] || data.message || data.error || `请求失败（HTTP ${res.status}）`;
            return;
          }

          const path = data.sharePath || "";
          const url = path ? (/^https?:\/\//i.test(path) ? path : `${this.baseURL}${path}`) : "";

          /* 把失效文件名还原成人类可读的名字 —— 服务端只回传 ID，
             用户看不懂 ID 代表哪一个文件。 */
          const missingIds = Array.isArray(data.missing) ? data.missing : [];
          const missingNames = missingIds.map((id) => {
            const hit = items.find((it) => this.shareTargetIdOf(it) === id);
            return hit ? this.getDisplayName(hit) : id;
          });

          this.shareDialogResult = {
            path,
            url,
            slug: data.slug || "",
            expiresAt: data.expiresAt || 0,
            passwordProtected: Boolean(data.passwordProtected),
            active: Boolean(data.active !== false),
            title: data.title || "",
            description: data.description || "",
            bundle: true,
            bundleCount: Number(data.fileCount) || Number(data.accepted) || 0,
            bundleMissing: missingNames.length,
            bundleMissingNames: missingNames,
          };
          /* 回写 slug 后，下一次提交就是 update 而不是又建一个分享。 */
          this.shareDialogSlug = data.slug || currentSlug;
          this.shareDialogCreated = !isUpdate;
          this.shareDialogMode = "manage";
          this.shareDialogForm.slug = "";
          this.shareDialogForm.keepSlug = true;
          this.shareDialogForm.keepPassword = true;
          this.showToast(
            isUpdate
              ? "合集分享已更新"
              : missingNames.length
                ? `合集已创建，${missingNames.length} 个文件未加入`
                : `已创建 ${data.fileCount || fileIds.length} 个文件的合集分享`,
            "success"
          );
        } catch (err) {
          console.error("合集分享提交失败:", err);
          this.shareDialogError = "网络错误，请稍后重试。";
        } finally { this.shareDialogBusy = false; }
      },
      /* 目录分享提交。
         与 submitBundleShare 的唯一差别：成员来源不是前端的 fileIds，而是
         请求体里的 folderPath —— 服务端会按目录自行解析出成员文件。其余的
         参数、结果展示、错误回显逻辑完全复用合集的语义。 */
      async submitDirectoryShare({ expiresIn, password, slug, title, description, isManage }) {
        const folder = this.shareDialogFolder;
        if (!folder) { this.shareDialogError = "未指定要分享的目录。"; return; }

        const currentSlug = String(this.shareDialogSlug || "").trim();
        const isUpdate = Boolean(isManage && currentSlug);
        const body = { action: isUpdate ? "update" : "create" };
        if (isUpdate) {
          body.slug = currentSlug;
          body.newSlug = slug || currentSlug;
          body.expiresIn = Number(expiresIn) > 0 ? Number(expiresIn) : -1;
          body.password = String(password || "") === "" && this.shareDialogForm.keepPassword ? -1 : String(password || "");
        } else {
          if (slug) body.slug = slug;
          body.folderPath = folder.path;
          body.includeSubfolders = folder.includeSubfolders;
          // 目录分享默认「实时同步」：分享的是目录本身，而非创建时刻的文件快照。
          // 之后往该目录上传/删除文件，分享页会自动反映最新内容。
          body.live = true;
          body.expiresIn = Number(expiresIn) || 0;
          body.password = String(password || "");
        }
        body.title = title;
        body.description = description;

        this.shareDialogBusy = true;
        this.shareDialogError = "";
        try {
          const res = await fetch(`${this.baseURL}/api/manage/share-bundle`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) {
            const messages = Array.isArray(data.messages) ? data.messages : [];
            this.shareDialogError = messages[0] || data.message || data.error || `请求失败（HTTP ${res.status}）`;
            return;
          }

          const path = data.sharePath || "";
          const url = path ? (/^https?:\/\//i.test(path) ? path : `${this.baseURL}${path}`) : "";

          this.shareDialogResult = {
            path,
            url,
            slug: data.slug || "",
            expiresAt: data.expiresAt || 0,
            passwordProtected: Boolean(data.passwordProtected),
            active: Boolean(data.active !== false),
            title: data.title || "",
            description: data.description || "",
            bundle: true,
            // 实时文件夹分享标记：template 据此提示"目录内容会实时同步"。
            live: Boolean(data.live),
            folder: Boolean(data.folder),
            // 目录成员在服务端解析，没有"前端失效文件"，bundleMissing 恒为 0。
            bundleCount: Number(data.fileCount) || 0,
            bundleScanned: Number(data.scanned) || 0,
            bundleMissing: 0,
            bundleMissingNames: [],
          };
          this.shareDialogSlug = data.slug || currentSlug;
          this.shareDialogCreated = !isUpdate;
          this.shareDialogMode = "manage";
          this.shareDialogForm.slug = "";
          this.shareDialogForm.keepSlug = true;
          this.shareDialogForm.keepPassword = true;
          this.showToast(
            isUpdate
              ? `目录「${folder.name}」的分享已更新`
              : `已创建目录「${folder.name}」的实时分享（当前 ${data.fileCount || 0} 个文件，后续上传会实时同步）`,
            "success"
          );
        } catch (err) {
          console.error("目录分享提交失败:", err);
          this.shareDialogError = "网络错误，请稍后重试。";
        } finally { this.shareDialogBusy = false; }
      },
      /** @param {{url?: string}} item @returns {string} */
      resultFileLocation(item) {
        if (!this.isAuthenticated || !item?.url) return "";
        try {
          const url = new URL(item.url, this.baseURL);
          if (url.origin !== this.baseURL || !url.pathname.startsWith("/file/")) return "";
          const key = this.shareTargetIdOf({ url: url.href });
          return key && key.length <= 2048 && !/[\x00-\x1f\x7f]/.test(key) ?
            "/admin/files?" + new URLSearchParams({ locate: key }) : "";
        } catch { return ""; }
      },
      /** @returns {string} */
      resultFolderLocation() {
        if (!this.isAuthenticated || this.uploadedFiles.length < 2) return "";
        const folder = this.uploadedFiles[0].folderPath;
        // Empty string is a known root; undefined means we have no reliable destination.
        if (typeof folder !== "string" || folder.length > 1024 ||
            this.uploadedFiles.some(file => file.folderPath !== folder)) return "";
        return "/admin/files?" + new URLSearchParams({ folder });
      },
      /* 从任意条目里解析出可用的文件 ID。与 shareDialogTargetId 同源逻辑，
         但作用于传入的条目而非弹窗的当前条目 —— 合集要逐个解析。 */
      shareTargetIdOf(item) {
        if (!item) return "";
        if (item.rawId) return String(item.rawId);
        let raw = String(item.url || item.path || item.name || "").trim();
        if (!raw) return "";
        if (/^https?:\/\//i.test(raw)) { try { raw = new URL(raw).pathname; } catch (e) {} }
        raw = raw.replace(/^\/file\//, "").replace(/^\/+/, "");
        raw = raw.split("?")[0].split("#")[0];
        try { return decodeURIComponent(raw); } catch (e) { return raw; }
      },
      async revokeShare() {
        const item = this.shareDialogItem;
        const targetId = this.shareDialogTargetId();
        if (!item || !targetId) return;
        this.shareDialogRevoking = true;
        this.shareDialogError = "";
        try {
          const res = await fetch(`${this.baseURL}/api/manage/share/${encodeURIComponent(targetId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ action: "revoke" }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) { this.shareDialogError = data.message || data.error || `请求失败（HTTP ${res.status}）`; return; }
          item.shareSlug = "";
          item.sharePath = "";
          item.shareExpiresAt = 0;
          item.shareProtected = false;
          this.persistHistory();
          this.showToast("已取消分享", "success");
          this.closeShareDialog();
        } catch (err) {
          console.error("取消分享失败:", err);
          this.shareDialogError = "网络错误，请稍后重试。";
        } finally { this.shareDialogRevoking = false; }
      },
      /* 取消合集 / 目录分享。与单文件 revoke 的差别只是端点与定位键：
         合集没有"文件 ID"，slug 就是它的身份。 */
      async revokeBundleShare() {
        const slug = String(this.shareDialogSlug || (this.shareDialogResult && this.shareDialogResult.slug) || "").trim();
        if (!slug) { this.shareDialogError = "无法定位该分享，请刷新后重试。"; return; }
        this.shareDialogRevoking = true;
        this.shareDialogError = "";
        try {
          const res = await fetch(`${this.baseURL}/api/manage/share-bundle`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ action: "revoke", slug }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) { this.shareDialogError = data.message || data.error || `请求失败（HTTP ${res.status}）`; return; }
          this.showToast("已取消分享", "success");
          this.closeShareDialog();
        } catch (err) {
          console.error("取消合集分享失败:", err);
          this.shareDialogError = "网络错误，请稍后重试。";
        } finally { this.shareDialogRevoking = false; }
      },
      /* 「继续修改」：收起结果面板，把刚创建出来的分享重新变成可编辑表单。
         前提是 shareDialogSlug 已回写且 mode 已切成 manage ——
         否则下一次提交会再建一个分享，用户会以为"修改没生效"。 */
      editShareAgain() {
        this.shareDialogResult = null;
        this.shareDialogCreated = false;
        this.shareDialogError = "";
        this.shareDialogMode = "manage";
        this.shareDialogForm.slug = "";
        this.shareDialogForm.keepSlug = true;
        this.shareDialogForm.keepPassword = true;
      },
      copyShareDialogUrl() {
        const url = this.shareDialogResult && this.shareDialogResult.url;
        if (!url) return;
        return this.copyLinkText(url, "已复制分享链接");
      },
    },
    batch: {
      selectAll() { const target = !this.isAllSelected; this.uploadedFiles.forEach((f) => (f.selected = target)); },
      clearResults() { this.uploadedFiles = []; },
      toggleSelectMode() {
        this.lastSelectModeAt = Date.now();
        this.resultSelectMode = !this.resultSelectMode;
        this.resultMenuFor = null;
        if (!this.resultSelectMode) this.uploadedFiles.forEach((f) => (f.selected = false));
      },
      onResultRowTap(file, source) {
        if (this.resultSelectMode) file.selected = !file.selected;
        else this.openPreview(file, source);
      },
      toggleFileMenu(idx, trigger) {
        this.resultFormatMenuOpen = false;
        const file = this.uploadedFiles[idx];
        if (!file || this.resultMenuFor === file) { this.menuAct(); return; }
        this.resultMenuFor = file; // New uploads prepend rows; never bind an open menu to an index.
        this.$nextTick(() => {
          if (this.resultMenuFor !== file) return;
          const menu = document.getElementById("upload-file-actions");
          const anchor = trigger || menu?.previousElementSibling;
          if (!menu || !anchor?.isConnected) return;
          const rect = anchor.parentElement.getBoundingClientRect();
          const root = document.documentElement;
          const dockTop = document.querySelector(".dock")?.getBoundingClientRect().top;
          const bottom = dockTop > rect.bottom ? Math.min(root.clientHeight - 8, dockTop - 8) : root.clientHeight - 8;
          const below = bottom - rect.bottom - 6, above = rect.top - 14;
          const up = menu.scrollHeight > below && above > below;
          menu.classList.toggle("menu--up", up);
          menu.style.maxHeight = Math.max(46, up ? above : below) + "px";
          const left = Math.max(8, Math.min(rect.right - menu.offsetWidth, root.clientWidth - menu.offsetWidth - 8));
          menu.style.right = Math.round(rect.right - left - menu.offsetWidth) + "px";
          /** @type {HTMLElement|null} */ (menu.querySelector('[role="menuitem"]'))?.focus({ preventScroll: true });
        });
      },
      resultMenuBlur(e) {
        const menu = e.currentTarget;
        if (!menu.contains(e.relatedTarget) && e.relatedTarget !== menu.previousElementSibling) this.menuAct();
      },
      resultMenuKey(e) {
        const menu = e.currentTarget;
        if (e.key === "Escape" || e.key === "Tab") {
          if (e.key === "Escape") e.preventDefault();
          e.stopPropagation();
          menu.previousElementSibling?.focus({ preventScroll: true });
          this.menuAct();
          return;
        }
        const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
        const i = items.indexOf(document.activeElement), n = items.length;
        const to = { ArrowDown: (i + 1) % n, ArrowUp: (i - 1 + n) % n, Home: 0, End: n - 1 }[e.key];
        if (!Number.isInteger(to)) return;
        e.preventDefault(); e.stopPropagation(); items[to]?.focus();
      },
      runResultMenuAction(action, file) {
        if (this.resultMenuFor !== file) return;
        const anchor = /** @type {HTMLElement|null} */ (document.getElementById("upload-file-actions")?.previousElementSibling);
        anchor?.focus({ preventScroll: true });
        this.menuAct();
        if (action === "preview") this.openPreview(file, anchor);
        else if (action === "download") this.downloadFile(file);
        else if (action === "copy" && this.hasShare(file)) this.copyShareLink(file);
      },
      toggleFormatMenu() { this.resultMenuFor = null; this.resultFormatMenuOpen = !this.resultFormatMenuOpen; },
      pickFormat(key) { this.linkFormat = key; this.resultFormatMenuOpen = false; },
      menuAct() { this.resultMenuFor = null; },
      /* ===== 选中项的批量操作 =====
         交付结果与历史记录共用同一套实现：两条列表里的条目都带 url
         （形如 <origin>/file/<id>），而管理接口要的文件 ID 可以直接从
         url 反解 —— 与分享弹窗撤销用的是同一套解析（shareTargetIdOf），
         所以后端不必为上传结果额外回传 id。 */
      downloadItems(items) {
        if (this.downloadProgress.active) return;
        return KVault.scheduleDownload((items || []).filter(Boolean).map(item => this.downloadRequest(item)));
      },
      downloadSelected() { this.downloadItems(this.selectedFiles); },
      downloadHistorySelected() { this.downloadItems(this.historySorted.filter((it) => it.selected)); },

      async moveItemsToFolder(items) {
        const list = (items || []).filter(Boolean);
        if (!list.length) return;
        if (!this.isAuthenticated) { this.showToast("需要登录后才能移动云端文件", "error"); return; }
        const target = await this.promptDialog(`把选中的 ${list.length} 个文件移动到哪个目录？\n留空表示根目录。`, {
          title: "移动到目录",
          label: "目标目录",
          placeholder: "例如 photos/2026",
          value: this.folderPath || "",
          confirmText: "移动",
        });
        if (target == null) return;
        /* 与后端 normalizeFolderPath 对齐：只去掉首尾斜杠，中间原样保留 */
        const targetFolderPath = String(target || "").trim().replace(/^\/+|\/+$/g, "");
        const ids = list.map((it) => this.shareTargetIdOf(it)).filter(Boolean);
        if (!ids.length) { this.showToast("无法识别所选文件，请刷新后重试", "error"); return; }
        try {
          const res = await fetch(`${this.baseURL}/api/manage/files/move-folder`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids, targetFolderPath }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) { this.showToast(data.error || data.message || `移动失败（HTTP ${res.status}）`, "error"); return; }
          const moved = Number(data.moved) || 0;
          if (!moved) { this.showToast("没有移动任何文件，所选文件可能已不在云端", "error"); return; }
          this.showToast(`已移动 ${moved} 个文件到「${targetFolderPath || "根目录"}」`, "success");
        } catch (e) {
          this.showToast("移动失败，请稍后重试", "error");
        }
      },
      async moveSelectedToFolder() {
        if (this.resultBatchBusy) return;
        this.resultBatchBusy = true;
        try { await this.moveItemsToFolder(this.selectedFiles); }
        finally { this.resultBatchBusy = false; }
      },
      async moveHistorySelectedToFolder() {
        if (this.historyBatchBusy) return;
        this.historyBatchBusy = true;
        try { await this.moveItemsToFolder(this.historySorted.filter((it) => it.selected)); }
        finally { this.historyBatchBusy = false; }
      },

      confirmDeleteFromCloud(count) {
        return this.confirmDanger(
          `将选中的 ${count} 个文件移入回收站，可在管理后台恢复。`,
          {
            title: "移入回收站",
            confirmText: `移入 ${count} 个文件`,
            cancelText: "取消",
          }
        );
      },
      async deleteItemsFromCloud(items, onRemoved) {
        const list = (items || []).filter(Boolean);
        if (!list.length) return 0;
        if (!this.isAuthenticated) { this.showToast("需要登录后才能删除云端文件", "error"); return 0; }
        let done = 0;
        const failed = [];
        for (const item of list) {
          const id = this.shareTargetIdOf(item);
          if (!id) { failed.push(this.getDisplayName(item)); continue; }
          try {
            const data = await KVault.fetchJSON("/api/manage/trash", {
              method: "POST",
              body: { id, action: "trash" },
            });
            if (!data?.success) throw new Error("无法移入回收站");
          } catch (e) {
            if (e.status !== 404) { failed.push(this.getDisplayName(item)); continue; }
          }
          done += 1;
          if (typeof onRemoved === "function") onRemoved(item);
        }
        if (done) this.showToast(`已处理 ${done} 个文件，可在后台回收站查看`, "success");
        if (failed.length) {
          const preview = failed.slice(0, 3).join("、");
          this.showToast(`${failed.length} 个文件移入回收站失败${preview ? `：${preview}${failed.length > 3 ? " 等" : ""}` : ""}`, "error");
        }
        return done;
      },
      async deleteSelected() {
        const list = this.selectedFiles;
        if (!list.length || this.resultBatchBusy) return;
        if (!(await this.confirmDeleteFromCloud(list.length))) return;
        this.resultBatchBusy = true;
        try {
          await this.deleteItemsFromCloud(list, (item) => {
            this.uploadedFiles = this.uploadedFiles.filter((f) => f !== item);
            /* 云端记录已删，历史里的同一条也应同时失效，否则会留下点开就 404 的死链 */
            this.markHistoryAsMissing(this.getCleanFileUrl(item));
          });
        } finally { this.resultBatchBusy = false; }
      },
      handleClearResults() {
        /* 「完成」退场的过程中，它原先占的屏幕位置会被刚进场的「清空」接管。
           用户点完「完成」手指还没离势再落一下，点在同一个坐标上，命中的已经是
           「清空」——实测 200~400ms 这个窗口内会把清空 armed（文案那一跳也很突兀，
           再点一次还会真的清空整份交付结果）。这里是第二道保险：另一道是
           design-system.css 里的 .ctrl-leave-active{pointer-events:none}，
           负责退场节点本身；窗口期内干脆不接受 arm，真要清空就重新点一次。 */
        if (Date.now() - (this.lastSelectModeAt || 0) < 450) return;
        if (!this.clearArmed) {
          this.clearArmed = true;
          clearTimeout(this.clearArmTimer);
          this.clearArmTimer = setTimeout(() => { this.clearArmed = false; }, 2600);
          return;
        }
        clearTimeout(this.clearArmTimer);
        this.clearArmed = false;
        this.resultSelectMode = false;
        this.clearResults();
        this.showToast("已清空交付结果", "success");
      },
      closeResultMenus() { this.resultMenuFor = null; this.resultFormatMenuOpen = false; },
    },
  } };
  window.KVaultUploadShare = share;
  if (typeof module === "object" && module.exports) module.exports = share;
})();
