// @ts-check
/* Local task presentation only. Transport, permissions and retry decisions stay with
   the producer. Shared history is opt-in AFTER auth, never a remote command bus. */
/** @typedef {'upload' | 'download' | 'move' | 'airdrop'} TransferKind */
/** @typedef {'queued' | 'running' | 'paused'} ActiveTransferStatus */
/** @typedef {'done' | 'failed' | 'cancelled' | 'handed-off' | 'unknown'} TerminalTransferStatus */
/** @typedef {ActiveTransferStatus | TerminalTransferStatus} TransferStatus */
/** @typedef {'Cancel' | 'Pause' | 'Resume' | 'Retry'} TransferAction */
/** @typedef {() => void | boolean | PromiseLike<void | boolean>} TransferActionHandler */

/**
 * A producer can change its presentation fields and controls, but not the ID,
 * kind, ownership or sharing mode of a task it has begun.
 * @typedef {object} TransferPatch
 * @property {string} [name] Display label; the registry strips private or path-like information.
 * @property {string} [detail] Local display text, never included in shared history.
 * @property {number|null} [bytes]
 * @property {number|null} [total]
 * @property {number|null} [progress] Percent, clamped to 0–100 by the registry.
 * @property {number|null} [speedBps] Local download sample in whole bytes per second.
 * @property {number|null} [etaSeconds] Local estimate, never persisted or broadcast.
 * @property {TransferStatus} [status]
 * @property {TransferActionHandler|null} [onCancel]
 * @property {TransferActionHandler|null} [onPause]
 * @property {TransferActionHandler|null} [onResume]
 * @property {TransferActionHandler|null} [onRetry]
 */

/** @typedef {TransferPatch & {kind: TransferKind, id?: string, isFolder?: boolean, status?: ActiveTransferStatus}} TransferStart */
/** @typedef {TransferPatch & {status?: TerminalTransferStatus}} TransferFinish */
/** @typedef {{id: string, attempt: string, update: (patch?: TransferPatch) => void, finish: (patch?: TransferFinish) => void}} TransferOwner */

/**
 * Detached read-only presentation snapshot. Only the originating document may
 * offer action flags or receive the producer's detail. No transport handles.
 * @typedef {Readonly<DownloadSample & {
 *   id: string, attempt: string, kind: TransferKind, name: string, status: TransferStatus,
 *   createdAt: number, updatedAt: number, bytes: number|null,
 *   total: number|null, progress: number|null, local: boolean, stale: boolean,
 *   detail: string, isFolder?: true, busy?: true, canCancel?: boolean, canPause?: boolean,
 *   canResume?: boolean, canRetry?: boolean
 * }>} TransferView
 */

/** @typedef {{type: 'init' | 'begin' | 'update' | 'finish' | 'sync' | 'clear', local: boolean, row: TransferView|null}} TransferChange */
/** @typedef {(rows: readonly TransferView[], change: TransferChange) => void} TransferObserver */
/**
 * @typedef {object} TransferRegistry
 * @property {(options: TransferStart) => TransferOwner} begin
 * @property {() => TransferView[]} list
 * @property {(fn: TransferObserver) => () => void} subscribe
 * @property {(allowed: boolean) => void} setHistoryEnabled Enables opt-in history only after auth.
 * @property {() => void} clearFinished
 * @property {(id: string) => Promise<boolean>} cancel
 * @property {(id: string) => Promise<boolean>} pause
 * @property {(id: string) => Promise<boolean>} resume
 * @property {(id: string) => Promise<boolean>} retry
 */

/** @typedef {{id: string, attempt: string, kind: TransferKind, name: string, status: TransferStatus, createdAt: number, updatedAt: number, bytes: number|null, total: number|null, progress: number|null}} TransferRow */
/** @typedef {TransferRow & {seenAt: number, stale: boolean, isFolder?: true}} SharedTransferRow */
/** @typedef {Pick<TransferPatch, 'speedBps' | 'etaSeconds'>} DownloadSample */
/** @typedef {TransferRow & DownloadSample & {share: boolean, detail: string, isFolder: boolean, busy?: boolean, onCancel?: TransferActionHandler|null, onPause?: TransferActionHandler|null, onResume?: TransferActionHandler|null, onRetry?: TransferActionHandler|null}} LocalTransferRow */

(function (win) {
  'use strict';
  if (win.KVaultTransferCenter) return;
  const prefix = 'kvault:transfer-center:v1:'; // separate from the upload console's retry receipts
  const limit = 200, maxAge = 7 * 86400000, staleAfter = 120000;
  const idPattern = /^[a-z0-9-]{12,64}$/;
  /** @type {Set<TransferKind>} */
  const kinds = new Set(['upload', 'download', 'move', 'airdrop']);
  /** @type {Set<TransferStatus>} */
  const active = new Set(['queued', 'running', 'paused']);
  /** @type {Set<TransferStatus>} */
  const terminal = new Set(['done', 'failed', 'cancelled', 'handed-off', 'unknown']);
  const fallback = { upload: '上传任务', download: '下载任务', move: '移动任务', airdrop: '隔空投送' };
  /** @type {Record<TransferAction, TransferStatus[]>} */
  const actionStates = { Cancel: ['queued', 'running', 'paused'], Pause: ['running'], Resume: ['paused'], Retry: ['failed', 'cancelled'] };
  /** @type {Map<string, LocalTransferRow>} */
  const local = new Map(),
    /** @type {Map<string, SharedTransferRow>} */ history = new Map(),
    /** @type {Set<TransferObserver>} */ listeners = new Set(),
    /** @type {Set<LocalTransferRow>} */ dirty = new Set();
  let shared = false, updateTimer = null, syncTimer = null, writeTimer = null, expiryTimer = null, presenceTimer = null;

  function makeId() {
    return win.crypto?.randomUUID?.() || `tx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  /** @param {unknown} value @param {number} limit @returns {string} */
  function text(value, limit) {
    if (typeof value !== 'string' || value.length > 4096) return '';
    // Names are labels, never download URLs, paths to recover, headers or secrets.
    if (/(?:[a-z][\w+.-]*:\/\/|^(?:blob:|data:|\/\/)|\bbearer\s+\S|\b(?:password|token|signature|authorization)\s*[:=])/i.test(value)) return '';
    return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, limit);
  }
  /** @param {unknown} raw @param {TransferKind} kind @returns {string} */
  function displayName(raw, kind) {
    const value = text(raw, 4096).split(/[?#]/, 1)[0].split(/[\\/]/).pop();
    return value?.trim().slice(0, 180) || fallback[kind];
  }
  /** @param {number|null} value @returns {number|null} */
  function count(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
  /** @param {number|null} value @returns {number|null} */
  function percent(value) { return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null; }
  /** @param {TransferRow & Pick<LocalTransferRow, 'busy' | 'onCancel' | 'onPause' | 'onResume' | 'onRetry'>} row @param {TransferAction} action @returns {boolean} */
  function can(row, action) {
    return !row.busy && actionStates[action].includes(row.status) && typeof row['on' + action] === 'function';
  }
  /**
   * @param {TransferRow & DownloadSample & {isFolder?: boolean, detail?: string, seenAt?: number, stale?: boolean, busy?: boolean}} row
   * @param {boolean} own
   * @returns {TransferView}
   */
  function view(row, own, now = Date.now()) {
    const stale = !own && active.has(row.status) && (row.stale === true || now - row.seenAt >= staleAfter);
    /** @type {{-readonly [K in keyof TransferView]: TransferView[K]}} */
    const value = { id: row.id, attempt: row.attempt, kind: row.kind, name: row.name, status: stale ? 'unknown' : row.status,
      createdAt: row.createdAt, updatedAt: row.updatedAt, bytes: row.bytes, total: row.total, progress: row.progress,
      detail: own ? row.detail : '', local: own, stale };
    if (own && row.kind === 'download' && row.status === 'running' && row.speedBps > 0) {
      value.speedBps = row.speedBps;
      if (row.total > 0 && row.etaSeconds > 0) value.etaSeconds = row.etaSeconds;
    }
    if (row.isFolder === true) value.isFolder = true;
    if (own && row.busy) value.busy = true;
    for (const action of /** @type {TransferAction[]} */ (Object.keys(actionStates))) value['can' + action] = own && can(row, action);
    return value;
  }
  /** @returns {TransferView[]} */
  function list() {
    const now = Date.now();
    const rows = Array.from(local.values(), row => view(row, true, now));
    for (const row of history.values()) {
      if (!local.has(row.id) && now - row.seenAt < maxAge) rows.push(view(row, false, now));
    }
    // Progress should not shuffle running cards or move a focused action.
    return rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
  /** @param {TransferChange['type']} type @param {LocalTransferRow} [row] @returns {void} */
  function emit(type, row) {
    if (!listeners.size) return;
    /** @type {TransferChange} */
    const change = { type, local: !!row || type === 'update' || type === 'clear', row: row ? view(row, true) : null };
    const rows = list();
    for (const fn of listeners) { try { fn(rows, change); } catch (_) { /* an observer must not break the transfer */ } }
  }
  /** @param {TransferObserver} fn @returns {() => void} */
  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    try { fn(list(), { type: 'init', local: false, row: null }); } catch (_) {}
    return () => listeners.delete(fn);
  }
  function notifyUpdate() {
    if (updateTimer === null) updateTimer = setTimeout(() => { updateTimer = null; emit('update'); }, 100);
  }
  function trimLocal() {
    if (local.size <= limit) return;
    // Never evict a live owner/cancel control, even in an unusually large batch.
    const finished = Array.from(local.values()).reverse().filter(r => terminal.has(r.status)).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const row of finished.slice(limit)) local.delete(row.id);
  }

  // Only these fields ever cross the document boundary. In particular no detail,
  // closures, source links, target directory, share material or transport handles.
  /** @param {LocalTransferRow} row @param {boolean} stale @returns {SharedTransferRow} */
  function summary(row, stale) {
    const { id, attempt, kind, name, status, createdAt, updatedAt, bytes, total, progress } = row;
    return { id, attempt, kind, name, status, createdAt, updatedAt, seenAt: Date.now(), bytes, total, progress, stale: !!stale,
      ...(row.isFolder === true ? { isFolder: true } : {}) };
  }
  /** @param {string} key @param {string|null} raw @returns {SharedTransferRow|null} */
  function decode(key, raw) {
    if (!raw || raw.length > 4096) return null;
    let r;
    try { r = JSON.parse(raw); } catch (_) { return null; }
    if (!r || typeof r.id !== 'string' || !idPattern.test(r.id) || prefix + r.id !== key || typeof r.attempt !== 'string' || !idPattern.test(r.attempt) || !kinds.has(r.kind) || !(active.has(r.status) || terminal.has(r.status))) return null;
    if (!count(r.createdAt) || !count(r.updatedAt) || !count(r.seenAt) || r.updatedAt < r.createdAt || r.seenAt < r.updatedAt || r.seenAt > Date.now() + 60000 || Date.now() - r.seenAt >= maxAge) return null;
    return { id: r.id, attempt: r.attempt, kind: r.kind, name: displayName(r.name, r.kind), status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, seenAt: r.seenAt,
      bytes: count(r.bytes), total: count(r.total), progress: percent(r.progress), stale: r.stale === true,
      ...(r.kind === 'move' && r.isFolder === true ? { isFolder: true } : {}) };
  }
  /** @param {string} id @returns {void} */
  function removeSaved(id) {
    history.delete(id);
    try { win.localStorage.removeItem(prefix + id); } catch (_) {}
  }
  function trimHistory() {
    if (history.size <= limit) return;
    const now = Date.now();
    const live = r => active.has(r.status) && !r.stale && now - r.seenAt < staleAfter ? 1 : 0;
    const sorted = Array.from(history.values()).reverse().sort((a, b) => live(b) - live(a) || b.seenAt - a.seenAt || b.createdAt - a.createdAt);
    for (const r of sorted.slice(limit)) removeSaved(r.id);
  }
  /** @param {LocalTransferRow} row @returns {void} */
  function save(row, stale = false) {
    if (!shared || !row.share || local.get(row.id) !== row) return;
    const r = summary(row, stale);
    try { win.localStorage.setItem(prefix + row.id, JSON.stringify(r)); } catch (_) { return; }
    history.set(row.id, r);
    trimHistory();
    // A deliberately paused/queued job is still live. One timer per owner,
    // only while it owns shared tasks; never emit a progress notification here.
    if (active.has(row.status) && !stale && presenceTimer === null) presenceTimer = setTimeout(refreshPresence, staleAfter / 2);
  }
  function refreshPresence() {
    presenceTimer = null;
    for (const row of local.values()) {
      if (active.has(row.status) && history.has(row.id)) save(row);
    }
  }
  /** @param {LocalTransferRow} row @returns {void} */
  function queueSave(row) {
    if (!shared || !row.share) return;
    dirty.add(row);
    if (writeTimer === null) writeTimer = setTimeout(() => {
      writeTimer = null;
      for (const item of dirty) save(item);
      dirty.clear();
    }, 1000);
  }
  function scheduleExpiry() {
    clearTimeout(expiryTimer); expiryTimer = null;
    let deadline = Infinity;
    const now = Date.now();
    for (const row of history.values()) {
      if (local.has(row.id) || row.stale || !active.has(row.status)) continue;
      const at = row.seenAt + staleAfter;
      if (at > now) deadline = Math.min(deadline, at);
    }
    if (Number.isFinite(deadline)) expiryTimer = setTimeout(() => { emit('sync'); scheduleExpiry(); }, deadline - now);
  }
  function sync() {
    if (syncTimer === null) syncTimer = setTimeout(() => { syncTimer = null; emit('sync'); scheduleExpiry(); }, 100);
  }
  /** @param {SharedTransferRow} row @returns {void} */
  function remember(row) {
    history.set(row.id, row);
    const old = local.get(row.id);
    // A retry in another tab may reuse the legacy receipt ID. A settled old
    // attempt must not mask its successor or keep offering its old retry action.
    if (old?.share && terminal.has(old.status) && old.attempt !== row.attempt && row.createdAt >= old.createdAt) local.delete(row.id);
  }
  function readHistory() {
    history.clear();
    try {
      const storage = win.localStorage;
      const invalid = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const row = decode(key, storage.getItem(key));
        if (row) remember(row); else invalid.push(key);
      }
      for (const key of invalid) storage.removeItem(key);
      trimHistory();
    } catch (_) { /* private mode / storage disabled: local tasks still work */ }
    scheduleExpiry();
  }
  /** @param {StorageEvent} e @returns {void} */
  function onStorage(e) {
    if (!shared) return;
    if (e.key === null) { readHistory(); sync(); return; }
    if (!e.key?.startsWith(prefix)) return;
    const id = e.key.slice(prefix.length);
    // Another tab might already have retried or removed the row since this
    // event was queued. Read the current snapshot, never replay action events.
    let raw = e.newValue;
    try { raw = win.localStorage.getItem(e.key); } catch (_) {}
    const row = decode(e.key, raw);
    if (row) remember(row); else history.delete(id);
    if (raw === null && terminal.has(local.get(id)?.status)) local.delete(id);
    trimHistory();
    sync();
  }
  function pageHidden() {
    clearTimeout(writeTimer); writeTimer = null; dirty.clear();
    clearTimeout(presenceTimer); presenceTimer = null;
    // No source document can confirm progress after navigation. BFCache resumes
    // the SAME owners below; a terminated/crashed tab is never marked successful.
    for (const row of local.values()) if (active.has(row.status)) save(row, true);
  }
  /** @param {PageTransitionEvent} e @returns {void} */
  function pageShown(e) {
    if (!e.persisted || !shared) return;
    readHistory();
    for (const row of local.values()) if (active.has(row.status)) save(row);
    emit('sync');
  }
  /** @param {boolean} allowed @returns {void} */
  function setHistoryEnabled(allowed) {
    const enabled = allowed === true;
    if (shared === enabled) return;
    if (enabled) {
      shared = true;
      readHistory();
      win.addEventListener?.('storage', onStorage);
      win.addEventListener?.('pagehide', pageHidden);
      win.addEventListener?.('pageshow', pageShown);
    } else {
      pageHidden();
      shared = false;
      win.removeEventListener?.('storage', onStorage);
      win.removeEventListener?.('pagehide', pageHidden);
      win.removeEventListener?.('pageshow', pageShown);
      clearTimeout(expiryTimer); expiryTimer = null;
      clearTimeout(syncTimer); syncTimer = null;
      local.clear(); history.clear(); // invalidates old owners when auth is lost
    }
    emit('sync');
  }

  /** @param {LocalTransferRow} row @param {TransferPatch} patch @returns {void} */
  function callbacks(row, patch) {
    for (const action of Object.keys(actionStates)) {
      const key = 'on' + action;
      if (key in patch) row[key] = typeof patch[key] === 'function' ? patch[key] : null;
    }
  }
  /** @param {LocalTransferRow} row @param {TransferPatch} patch @returns {void} */
  function fields(row, patch) {
    if ('name' in patch) row.name = displayName(patch.name, row.kind);
    if ('detail' in patch) row.detail = text(patch.detail, 240);
    if ('bytes' in patch) row.bytes = count(patch.bytes);
    if ('total' in patch) row.total = count(patch.total);
    if ('speedBps' in patch) row.speedBps = count(patch.speedBps);
    if ('etaSeconds' in patch) row.etaSeconds = count(patch.etaSeconds);
    if ('progress' in patch) row.progress = percent(patch.progress);
    else if ('bytes' in patch || 'total' in patch) row.progress = row.bytes !== null && row.total > 0 ? percent(100 * row.bytes / row.total) : null;
    callbacks(row, patch);
  }
  /** @param {Partial<TransferStart>} options @returns {TransferOwner} */
  function begin(options = {}) {
    if (!kinds.has(options.kind)) throw new TypeError('Invalid transfer kind');
    let id = typeof options.id === 'string' && idPattern.test(options.id) ? options.id : makeId();
    const previous = history.get(id);
    if (active.has(local.get(id)?.status) || (previous && active.has(view(previous, false).status))) id = makeId();
    const now = Date.now();
    /** @type {LocalTransferRow} */
    const row = { id, attempt: options.id === id ? makeId() : id, kind: options.kind, name: fallback[options.kind], status: active.has(options.status) ? options.status : 'running',
      detail: '', bytes: null, total: null, progress: null, createdAt: now, updatedAt: now, share: shared,
      isFolder: options.kind === 'move' && options.isFolder === true };
    fields(row, options); local.set(id, row); save(row); emit('begin', row);
    /** @param {TransferPatch} patch @returns {void} */
    function finish(patch = {}) {
      if (local.get(id) !== row || !active.has(row.status)) return;
      fields(row, patch);
      row.status = terminal.has(patch.status) ? patch.status : (patch.status === undefined ? 'done' : 'unknown');
      row.updatedAt = Date.now();
      if (row.status === 'done' && (row.progress !== null || row.total > 0)) row.progress = 100;
      // Release no-longer-applicable owner callbacks (they can capture a File or stream).
      for (const action of Object.keys(actionStates)) if (!actionStates[action].includes(row.status)) row['on' + action] = null;
      dirty.delete(row); save(row); trimLocal(); emit('finish', row);
    }
    /** @param {TransferPatch} patch @returns {void} */
    function update(patch = {}) {
      if (local.get(id) !== row) return;
      if (terminal.has(row.status)) {
        // A settled batch may only enable/disable its explicit retry affordance.
        if ('onRetry' in patch && actionStates.Retry.includes(row.status)) { callbacks(row, { onRetry: patch.onRetry }); notifyUpdate(); }
        return;
      }
      if (terminal.has(patch.status)) return finish(patch);
      if (active.has(patch.status)) row.status = patch.status;
      fields(row, patch); row.updatedAt = Date.now(); queueSave(row); notifyUpdate();
    }
    return { id, attempt: row.attempt, update, finish };
  }
  /** @param {string} id @param {TransferAction} action @returns {Promise<boolean>} */
  async function invoke(id, action) {
    const row = local.get(id);
    if (!row || !can(row, action)) return false;
    const perform = row['on' + action];
    row.busy = true; notifyUpdate();
    try { return (await perform()) !== false; }
    catch (_) { return false; }
    finally { row.busy = false; notifyUpdate(); }
  }
  function clearFinished() {
    for (const row of local.values()) if (terminal.has(row.status) && row.status !== 'unknown') local.delete(row.id);
    if (shared) for (const row of history.values()) if (terminal.has(row.status) && row.status !== 'unknown') removeSaved(row.id);
    emit('clear');
  }
  win.KVaultTransferCenter = { begin, list, subscribe, setHistoryEnabled, clearFinished,
    cancel: id => invoke(id, 'Cancel'), retry: id => invoke(id, 'Retry'), pause: id => invoke(id, 'Pause'), resume: id => invoke(id, 'Resume') };
})(/** @type {Window & {KVaultTransferCenter?: TransferRegistry}} */ (window));
