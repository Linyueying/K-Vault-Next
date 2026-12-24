// @ts-check
/* The in-place admin queue owns only UI state. The upload engine owns
   node discovery, authorization, transfer retries and storage receipts. */
(function (scope) {
  'use strict';

  // Only callable in this page. The register receives display data, never the File,
  // upload IDs, server errors, target folder or credentials.
  const transferRows = new WeakMap();
  function settleTransfer(item) {
    const detail = {
      done: '文件已保存', failed: '上传失败', cancelled: '已取消上传',
      unknown: '请先核对目标目录，避免重复上传。',
    }[item.state];
    transferRows.get(item)?.finish({ status: item.state, bytes: item.bytes, progress: item.percent,
      detail, onCancel: null, onRetry: null });
  }

  const STORAGE_PICKER = 'picker:adminUploadStorage';
  const R2_SMALL_FILE_BYTES = 1024 * 1024;
  const R2_SMALL_FILE_CONCURRENCY = 2;

  function blankUpload(folderPath = '') {
    return {
      folderPath, files: [], nextId: 0, targets: [], storage: '', loading: false,
      optionsError: '', fileNotice: '', started: false, busy: false,
      stopRequested: false, pageDrag: 0, modalDrag: 0,
    };
  }

  function isFileDrag(transfer) {
    return !!transfer && (Array.from(transfer.types || []).includes('Files') ||
      Array.from(transfer.items || []).some(item => item.kind === 'file') ||
      !!transfer.files?.length);
  }

  function droppedFiles(transfer) {
    let skipped = false;
    const items = Array.from(transfer.items || []).filter(item => item.kind === 'file');
    if (!items.length) return { files: Array.from(transfer.files || []), skipped };
    const files = [];
    for (const item of items) {
      // Check synchronously while the native drop event still owns the data.
      if (item.webkitGetAsEntry?.()?.isDirectory) { skipped = true; continue; }
      const file = item.getAsFile?.();
      if (file) files.push(file);
      else skipped = true;
    }
    return { files, skipped };
  }

  const fragment = {
    data() {
      return { adminUpload: blankUpload() };
    },

    computed: {
      // Reopening an existing live queue never changes its original destination.
      adminUploadWaitsForLocation() { return !this.adminUpload.busy && !!this.fileUploadRouteState; },
      adminUploadLocationHint() {
        if (!this.adminUploadWaitsForLocation) return '上传到当前目录';
        if (this.fileUploadRouteState === 'missing') return '未找到上传目标，请选择目录或刷新';
        return this.fileUploadRouteState === 'failed' ? '暂时无法定位上传目录，请刷新文件列表' : '正在定位上传目录';
      },
      adminUploadTarget() {
        return this.adminUpload.targets.find(node => node.id === this.adminUpload.storage);
      },
      adminUploadCanPickStorage() {
        const upload = this.adminUpload;
        return !upload.started && !upload.loading && upload.targets.length > 0;
      },
      adminUploadCanStart() {
        const upload = this.adminUpload;
        const target = this.adminUploadTarget;
        return !upload.started && !upload.busy && !upload.loading && !!target &&
          upload.files.length > 0 &&
          upload.files.every(item => item.state === 'queued' && !this.adminUploadFileProblem(item));
      },
      adminUploadResult() {
        const files = this.adminUpload.files;
        const done = files.filter(item => item.state === 'done').length;
        return this.adminUpload.started && !this.adminUpload.busy && files.length
          ? '上传成功 ' + done + ' / ' + files.length + ' 个文件'
          : '';
      },
    },

    methods: {
      adminUploadBlocked() {
        return this.activeSection !== 'files' || this.adminUploadWaitsForLocation || !!this.drag?.ids?.length || !!this.drag?.folderPath ||
          !!this.dialog?.visible || this.moveVisible || this.bundleVisible || this.qrVisible ||
          !!document.querySelector('dialog[open]');
      },

      openAdminUpload(files = [], skipped = false) {
        const dialog = this.$refs.adminUploadDialog;
        if (!dialog || this.adminUploadBlocked()) return;
        if (this.adminUpload.busy) {
          // Reopen the same queue. A drop onto a different folder must not
          // silently replace it, or upload files to the previous destination.
          if (files.length || skipped) this.adminUpload.fileNotice = '当前队列正在上传，结束后可在此目录添加新文件。';
          this.showFileOperationDialog(dialog);
          return;
        }
        this.clearAdminUploadRetryActions();
        this._adminUploadOptionsController?.abort();
        this.adminUpload = blankUpload(this.normalizeFolderPath(this.folderPath));
        this.addAdminUploadFiles(files, skipped);
        this.showFileOperationDialog(dialog);
        this.loadAdminUploadTargets();
      },

      toggleAdminUploadStorage(event) {
        if (!this.adminUploadCanPickStorage) return;
        this.toggleCfgPicker(STORAGE_PICKER, this.$refs.adminUploadStorage, this.$refs.adminUploadDialog);
        if (this.openMenu === STORAGE_PICKER && event?.detail === 0 && event.target === this.$refs.adminUploadStorageButton) {
          this.focusAdminUploadStorageOption();
        }
      },

      focusAdminUploadStorageOption() {
        this.$nextTick(() => {
          if (this.openMenu === STORAGE_PICKER) {
            this.$refs.adminUploadStorage?.querySelector('[aria-selected="true"]')?.focus();
          }
        });
      },

      openAdminUploadStorageByKeyboard() {
        if (this.openMenu !== STORAGE_PICKER) this.toggleAdminUploadStorage();
        this.focusAdminUploadStorageOption();
      },

      navigateAdminUploadStorage(event) {
        const options = [...event.currentTarget.querySelectorAll('[role="option"]')];
        const index = options.indexOf(event.target);
        let next;
        if (event.key === 'ArrowDown') next = Math.min(index + 1, options.length - 1);
        else if (event.key === 'ArrowUp') next = Math.max(0, index - 1);
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = options.length - 1;
        else return;
        event.preventDefault();
        options[next]?.focus();
      },

      pickAdminUploadStorage(value) {
        if (!this.adminUploadCanPickStorage || !this.adminUpload.targets.some(node => node.id === value)) return;
        this.adminUpload.storage = value;
        this.checkAdminS3Resumes();
        this.closeAdminUploadStorage(true);
      },

      closeAdminUploadStorage(restoreFocus = false) {
        if (this.openMenu !== STORAGE_PICKER) return;
        this.openMenu = null;
        if (restoreFocus) this.$refs.adminUploadStorageButton?.focus();
      },

      cancelAdminUploadDialog() {
        if (this.openMenu === STORAGE_PICKER) this.closeAdminUploadStorage(true);
        else this.closeAdminUpload();
      },

      closeAdminUpload() {
        this.closeAdminUploadStorage();
        this.closeFileOperationDialog(this.$refs.adminUploadDialog);
      },

      viewAdminUploadTransfers() {
        this.closeAdminUpload();
        this.goSection('transfers');
      },

      clearAdminUploadRetryActions() {
        for (const item of this.adminUpload.files) {
          if (['failed', 'cancelled'].includes(item.state)) transferRows.get(item)?.update({ onRetry: null });
        }
      },

      resetAdminUpload() {
        if (this.$refs.adminUploadDialog?.open) return;
        this.closeAdminUploadStorage();
        // Dialog visibility is not the queue lifetime. Keep in-page retries
        // and pending receipts available to the transfer tab.
        if (this.adminUpload.busy || (this.adminUpload.started && this.adminUpload.files.some(item =>
          item.retryable && ['failed', 'cancelled'].includes(item.state)))) return;
        this._adminUploadOptionsController?.abort();
        this.adminUpload = blankUpload();
      },

      async loadAdminUploadTargets() {
        const upload = this.adminUpload;
        if (!this.$refs.adminUploadDialog?.open || upload.loading || upload.started) return;
        upload.loading = true;
        upload.optionsError = '';
        const controller = new AbortController();
        this._adminUploadOptionsController = controller;
        try {
          if (!this._adminUploader) this._adminUploader = /** @type {Window & ClassicAdminExtensions} */ (scope).KVaultUploadEngine.createAdminFilesUploader();
          const targets = await this._adminUploader.getOptions({ signal: controller.signal });
          if (controller.signal.aborted || this.adminUpload !== upload) return;
          if (!Array.isArray(targets)) throw new Error('无效的存储节点列表');
          upload.targets = targets;
          upload.storage = upload.targets[0]?.id || '';
          this.checkAdminS3Resumes();
        } catch (error) {
          if (controller.signal.aborted || this.adminUpload !== upload) return;
          upload.optionsError = error.status === 401 ? '登录已失效，请重新登录。' : '无法读取存储位置，请重试。';
        } finally {
          if (this._adminUploadOptionsController === controller) this._adminUploadOptionsController = null;
          if (!controller.signal.aborted && this.adminUpload === upload) upload.loading = false;
        }
      },

      chooseAdminUploadFiles() {
        if (!this.adminUpload.started) this.$refs.adminUploadInput?.click();
      },

      onAdminUploadPicked(event) {
        const field = event.currentTarget;
        this.addAdminUploadFiles(Array.from(field.files || []));
        field.value = '';
      },

      addAdminUploadFiles(files, skipped = false) {
        const upload = this.adminUpload;
        if (upload.started) return;
        upload.fileNotice = skipped ? '不能直接上传文件夹，请展开后选择文件。' : '';
        for (const file of files) {
          upload.files.push({
            id: ++upload.nextId, file, metricsQueuedAt: scope.performance?.now(), state: 'queued', phase: '', bytes: 0, percent: 0,
            note: '', retryable: true, cancelling: false,
          });
        }
        this.checkAdminS3Resumes();
      },

      checkAdminS3Resumes() {
        const target = this.adminUploadTarget;
        if (target?.id !== 's3' || !this._adminUploader?.findNativeResume) return;
        const upload = this.adminUpload;
        for (const item of upload.files) {
          if (item.file.size <= target.maxBytes || item.s3ResumeChecked) continue;
          item.s3ResumeChecked = true;
          this._adminUploader.findNativeResume(item.file, upload.folderPath).then(found => {
            if (this.adminUpload === upload) item.s3ResumeAvailable = Boolean(found);
          }).catch(() => {});
        }
      },

      removeAdminUploadFile(item) {
        const upload = this.adminUpload;
        if (!upload.started) upload.files = upload.files.filter(file => file.id !== item.id);
      },

      adminUploadFileProblem(item) {
        if (!item.file.size) return '空文件无法上传';
        if (this.adminUploadTarget?.id === 's3' && item.s3ResumeAvailable) return '';
        const maxBytes = this.adminUploadTarget?.maxBytes;
        return Number.isFinite(maxBytes) && maxBytes > 0 && item.file.size > maxBytes ? '超出单文件上限' : '';
      },

      adminUploadStatus(item) {
        if (item.cancelling) return '正在取消…';
        if (item.state === 'queued' && this.adminUploadFileProblem(item)) return this.adminUploadFileProblem(item);
        if (item.state === 'uploading') return item.phase === 'processing' ? '正在确认…' : '上传中';
        return ({ queued: '待上传', done: '已上传', failed: '上传失败', cancelled: '已取消', unknown: '结果待确认' })[item.state];
      },

      adminUploadStatusClass(item) {
        if (item.state === 'done') return 'kv-transfer-card__status--success';
        if (item.state === 'failed' || (item.state === 'queued' && this.adminUploadFileProblem(item))) return 'kv-transfer-card__status--error';
        if (item.state === 'unknown') return 'kv-transfer-card__status--warn';
        return item.state === 'uploading' ? 'kv-transfer-card__status--info' : '';
      },

      startAdminUpload() {
        const dialog = this.$refs.adminUploadDialog;
        if (!this.adminUploadCanStart || !dialog?.open || this.fileOperationDialogClosing(dialog)) return;
        this.closeAdminUploadStorage();
        return this.runAdminUpload(this.adminUpload.files.slice());
      },

      retryAdminUpload(item) {
        const dialog = this.$refs.adminUploadDialog;
        if (this.adminUpload.busy || (dialog?.open && this.fileOperationDialogClosing(dialog)) || !item.retryable ||
            !['failed', 'cancelled'].includes(item.state) || !this.adminUpload.files.includes(item)) return;
        item.metricsQueuedAt = scope.performance?.now();
        return this.runAdminUpload([item]);
      },

      async runAdminUpload(items) {
        const upload = this.adminUpload;
        const target = this.adminUploadTarget;
        if (upload.busy || !target) return;
        const { folderPath, storage } = upload;
        const { directThreshold } = target;
        const uploader = this._adminUploader;
        const isSmallR2 = item => storage === 'r2' &&
          Number.isSafeInteger(directThreshold) && directThreshold > 0 &&
          item.file.size > 0 && item.file.size <= Math.min(directThreshold, R2_SMALL_FILE_BYTES);
        const active = new Map();
        this._adminUploadActive = active;
        upload.started = upload.busy = true;
        upload.stopRequested = false;
        this.clearAdminUploadRetryActions();
        for (const item of items) {
          const previous = transferRows.get(item);
          Object.assign(item, { state: 'queued', phase: '', bytes: 0, percent: 0, note: '' });
          const row = scope.KVaultTransferCenter?.begin({ kind: 'upload', id: previous?.id,
            name: item.file.name, total: item.file.size, status: 'queued', detail: '等待上传',
            onCancel: () => this.cancelAdminUploadFile(item) });
          if (row) transferRows.set(item, row);
        }
        this.$nextTick(() => {
          if (this.$refs.adminUploadDialog?.open) this.$refs.adminUploadQueue?.focus({ preventScroll: true });
        });
        let refreshNeeded = false;
        let credentialLost = false;
        const smallLaneWaiters = [];
        const notifySmallLane = () => {
          while (smallLaneWaiters.length) smallLaneWaiters.shift()();
        };
        const send = async item => {
          if (item.state === 'cancelled') return;
          if (upload.stopRequested) {
            item.state = 'cancelled';
            settleTransfer(item);
            return;
          }
          const controller = new AbortController();
          const transfer = { item, controller, bodySent: false };
          active.set(item.id, transfer);
          Object.assign(item, { state: 'uploading', phase: '', bytes: 0, percent: 0, note: '', cancelling: false });
          const row = transferRows.get(item);
          row?.update({ status: 'running', detail: '上传中' });
          try {
            await uploader.upload(item.file, {
              folderPath, storage, signal: controller.signal, metricsQueuedAt: item.metricsQueuedAt,
              onProgress: progress => {
                if (controller.signal.aborted || this.adminUpload !== upload || item.state !== 'uploading') return;
                if (!transfer.bodySent && progress.bodySent === true) {
                  transfer.bodySent = true;
                  notifySmallLane();
                }
                item.phase = progress.phase;
                if (Number.isFinite(progress.bytes)) {
                  item.bytes = Math.min(Math.max(0, progress.bytes), item.file.size);
                }
                const percent = Number.isFinite(progress.percent) ? progress.percent
                  : item.bytes * 100 / Math.max(1, item.file.size);
                item.percent = Math.max(0, Math.min(percent, 99.9));
                row?.update({ bytes: item.bytes, progress: item.percent, detail: this.adminUploadStatus(item) });
              },
            });
            item.bytes = item.file.size;
            item.percent = 100;
            item.state = 'done';
            refreshNeeded = true;
          } catch (error) {
            item.retryable = error.retryable !== false && !error.outcomeUnknown && error.status !== 401;
            if (error.outcomeUnknown) {
              item.state = 'unknown';
              item.note = '服务器可能已收到文件，请先刷新当前目录核对，避免重复上传。';
              refreshNeeded = true;
            } else if (error.name === 'AbortError') {
              item.state = 'cancelled';
            } else {
              item.state = 'failed';
              item.note = error.status === 401 ? '登录已失效，请重新登录。' : (error.message || '上传失败，请重试。');
            }
            // Pause admissions on auth loss. Let an already-issued sibling get
            // its real receipt rather than turning its result into an unknown.
            if (error.status === 401) upload.stopRequested = credentialLost = true;
          } finally {
            active.delete(item.id);
            item.cancelling = false;
            settleTransfer(item);
            notifySmallLane();
          }
        };
        let next = 0;
        const smallLane = async () => {
          while (!upload.stopRequested && next < items.length && isSmallR2(items[next])) {
            // Only a real XHR upload-complete event releases the body lane.
            // Without that event, the acknowledgement releases it instead.
            if ([...active.values()].some(transfer => !transfer.bodySent)) {
              await new Promise(resolve => { smallLaneWaiters.push(resolve); });
              continue;
            }
            if (upload.stopRequested || next >= items.length || !isSmallR2(items[next])) break;
            await send(items[next++]);
          }
        };
        try {
          while (!upload.stopRequested && next < items.length) {
            if (isSmallR2(items[next])) {
              // Keep at most 2 MiB of direct R2 files in flight; their receipt
              // waits may overlap. Drain both lanes before any other upload,
              // including an R2 multipart task that has its own request cap.
              await Promise.all(Array.from({ length: R2_SMALL_FILE_CONCURRENCY }, smallLane));
            } else await send(items[next++]);
          }
          for (; next < items.length; next++) {
            const item = items[next];
            item.state = 'cancelled';
            if (credentialLost) {
              item.retryable = false;
              item.note = '登录已失效，请重新登录。';
            }
            settleTransfer(item);
          }
        } finally {
          notifySmallLane();
          this._adminUploadActive = null;
          upload.busy = false;
          if (!this._adminUploadDisposed) {
            for (const item of upload.files) {
              if (item.retryable && ['failed', 'cancelled'].includes(item.state)) {
                transferRows.get(item)?.update({ onRetry: () => this.retryAdminUpload(item) });
              }
            }
          }
          if (!this._adminUploadDisposed && refreshNeeded && this.normalizeFolderPath(this.folderPath) === folderPath) {
            if (this.activeSection === 'files') this.loadList({ silent: !this.loadingMore });
            else this._adminUploadRefreshFolder = folderPath;
          }
          // The history is display data, not a reason to retain completed Files.
          if (!this.$refs.adminUploadDialog?.open && this.adminUpload === upload) this.resetAdminUpload();
        }
      },

      cancelAdminUploadFile(item) {
        if (this.adminUpload.busy && item.state === 'queued' && this.adminUpload.files.includes(item)) {
          item.state = 'cancelled';
          settleTransfer(item);
          return;
        }
        const active = this._adminUploadActive?.get(item.id);
        if (active?.item !== item || item.cancelling) return;
        item.cancelling = true;
        transferRows.get(item)?.update({ detail: '正在取消…', onCancel: null });
        active.controller.abort();
      },

      cancelAdminUploadBatch() {
        this.adminUpload.stopRequested = true;
        for (const { item } of this._adminUploadActive?.values() || []) this.cancelAdminUploadFile(item);
      },

      onAdminUploadPageDrag(event) {
        const upload = this.adminUpload;
        if (event.type === 'dragleave') {
          if (upload.pageDrag) upload.pageDrag = event.relatedTarget ? Math.max(0, upload.pageDrag - 1) : 0;
          return;
        }
        if (!isFileDrag(event.dataTransfer)) return;
        if (this.activeSection === 'files' && this.adminUploadWaitsForLocation) {
          // Don't let a blocked drop navigate the browser to the local file either.
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'none';
          upload.pageDrag = 0;
          return;
        }
        if (this.adminUploadBlocked()) return;
        event.preventDefault();
        event.stopPropagation();
        if (this.fileOperationDialogClosing(this.$refs.adminUploadDialog)) return;
        if (event.type === 'drop') {
          upload.pageDrag = 0;
          const { files, skipped } = droppedFiles(event.dataTransfer);
          if (files.length || skipped) this.openAdminUpload(files, skipped);
        } else {
          if (event.type === 'dragenter') upload.pageDrag += 1;
          else upload.pageDrag ||= 1;
          event.dataTransfer.dropEffect = 'copy';
        }
      },

      onAdminUploadModalDrag(event) {
        const upload = this.adminUpload;
        if (event.type === 'dragleave') {
          if (upload.modalDrag) upload.modalDrag = event.relatedTarget ? Math.max(0, upload.modalDrag - 1) : 0;
          return;
        }
        if (!isFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        if (this.fileOperationDialogClosing(this.$refs.adminUploadDialog)) return;
        if (event.type === 'drop') {
          upload.modalDrag = 0;
          if (upload.started) return;
          const { files, skipped } = droppedFiles(event.dataTransfer);
          this.addAdminUploadFiles(files, skipped);
        } else {
          if (!upload.started) {
            if (event.type === 'dragenter') upload.modalDrag += 1;
            else upload.modalDrag ||= 1;
          }
          event.dataTransfer.dropEffect = upload.started ? 'none' : 'copy';
        }
      },

      resetAdminUploadDrag() {
        this.adminUpload.pageDrag = this.adminUpload.modalDrag = 0;
      },
    },

    watch: {
      activeSection(next) {
        this.resetAdminUploadDrag();
        if (next !== 'files' && this.$refs.adminUploadDialog?.open) this.closeAdminUpload();
        if (next === 'files' && this._adminUploadRefreshFolder !== undefined) {
          const folder = this._adminUploadRefreshFolder;
          delete this._adminUploadRefreshFolder;
          if (this.normalizeFolderPath(this.folderPath) === folder) this.loadList({ silent: !this.loadingMore });
        }
      },
    },

    mounted() {
      for (const event of ['dragenter', 'dragover', 'dragleave', 'drop']) {
        document.addEventListener(event, this.onAdminUploadPageDrag, true);
      }
      scope.addEventListener('blur', this.resetAdminUploadDrag);
      scope.addEventListener('dragend', this.resetAdminUploadDrag);
    },

    beforeUnmount() {
      this._adminUploadDisposed = true;
      this.clearAdminUploadRetryActions();
      this._adminUploadOptionsController?.abort();
      this.cancelAdminUploadBatch();
      for (const event of ['dragenter', 'dragover', 'dragleave', 'drop']) {
        document.removeEventListener(event, this.onAdminUploadPageDrag, true);
      }
      scope.removeEventListener('blur', this.resetAdminUploadDrag);
      scope.removeEventListener('dragend', this.resetAdminUploadDrag);
    },
  };
scope.KVaultAdminUpload = fragment;
// TypeScript imports the real fragment through the Node test entry; the browser uses its existing binding.
if (typeof module === "object" && module?.exports) module.exports = fragment;
})(window);
