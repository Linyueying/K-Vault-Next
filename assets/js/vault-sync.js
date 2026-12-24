// @ts-check
/// <reference path="../../types/vault-browser.d.ts" />
/*!
 * vault-sync.js —— 密码库多端同步客户端（独立可复用模块）
 *
 * 定位：挂载到 window.VaultSync，**不触碰 DOM / Vue**，负责：
 *   1. 本地密文信封与服务端版本号（revision）的持久化管理；
 *   2. 对接专用接口 `/api/manage/vault`（GET / PUT / DELETE）；
 *   3. 乐观锁冲突（409 VAULT_CONFLICT）自动拉取 → 解密 → VaultCore.mergeVaultDocs 合并 → 重推；
 *   4. 轻量级元信息轮询（`?metaOnly=1`），快速感知其他设备的变更。
 *
 * 二次开发扩展点：
 *   - `endpoint`: 可替换为自定义同步后端或带用户前缀的多租户端点；
 *   - `fetchImpl`: 可注入自定义 fetch（便于 Node 单测或代理层包装）；
 *   - `storage`: 可替换为 IndexedDB / 内存存储适配器。
 */
(function (/** @type {typeof globalThis & {VaultEnvelope?: VaultBrowserEnvelopeVerifier}} */ global) {
  "use strict";

  var DEFAULT_ENDPOINT = "./api/manage/vault";
  var LS_STATE_V2 = "kvault.vault.state.v2";
  var LS_DEVICE_ID = "kvault.vault.deviceId";
  var LS_LEGACY_ENVELOPE = "kvault.vault.envelope";
  var LS_LEGACY_PASTE_ID = "kvault.vault.pasteId";
  var MAX_CONFLICT_RETRIES = 3;

  function defaultStorage() {
    return typeof global.localStorage !== "undefined" ? global.localStorage : null;
  }

  function safeJsonParse(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  /** @param {VaultBrowserStorage} [storage] @returns {string} */
  function getOrCreateDeviceId(storage) {
    var st = storage || defaultStorage();
    var existing = "";
    try { existing = st ? (st.getItem(LS_DEVICE_ID) || "") : ""; } catch (e) {}
    if (existing) return existing;
    var core = global.VaultCore;
    var id = "dev_" + (core && core.uuid ? core.uuid().slice(0, 12) : Math.random().toString(36).slice(2, 14));
    try { if (st) st.setItem(LS_DEVICE_ID, id); } catch (e) {}
    return id;
  }

  /** @param {unknown} env @returns {env is VaultCheckedWire} */
  function isValidEnvelope(env) {
    return global.VaultEnvelope.validate(env);
  }

  /** @param {VaultSyncOptions} [options] @returns {VaultSyncClient} */
  function createClient(options) {
    var opts = options || {};
    var endpoint = opts.endpoint || DEFAULT_ENDPOINT;
    var storage = opts.storage || defaultStorage();
    var fetchImpl = opts.fetchImpl || (typeof global.fetch === "function" ? global.fetch.bind(global) : null);
    var core = opts.core || global.VaultCore;
    var deviceId = opts.deviceId || getOrCreateDeviceId(storage);
    var writerId = core?.uuid();
    var sessionController = opts.onUnauthorized ? new AbortController() : null;

    function stop() {
      sessionController?.abort();
    }

    /** @returns {VaultLocalRead} Pending journal fields are passed through, unlike a normalized primary record. */
    function readLocalState() {
      if (!storage) {
        return { revision: 0, envelope: null, updatedAt: 0, pendingPush: false };
      }
      var pending = null;
      try { pending = safeJsonParse(storage.getItem(LS_STATE_V2 + ":pending"), null); } catch (_) {}
      if (pending && isValidEnvelope(pending.envelope)) return pending;
      var raw = null;
      try { raw = storage.getItem(LS_STATE_V2); } catch (e) {}
      var parsed = safeJsonParse(raw, null);
      if (parsed && typeof parsed === "object" && isValidEnvelope(parsed.envelope)) {
        return {
          revision: Math.max(0, Number(parsed.revision) || 0),
          envelope: parsed.envelope,
          updatedAt: Number(parsed.updatedAt) || 0,
          pendingPush: Boolean(parsed.pendingPush),
        };
      }
      // 兼容升级：读取旧版 localStorage 信封
      var legacyRaw = null;
      try { legacyRaw = storage.getItem(LS_LEGACY_ENVELOPE); } catch (e) {}
      var legacyEnv = safeJsonParse(legacyRaw, null);
      // v1 does not validate optional metadata; this legacy branch only reads its optional raw timestamp.
      if (isValidEnvelope(legacyEnv)) {
        return {
          revision: 0,
          envelope: legacyEnv,
          updatedAt: Number((/** @type {{meta?: unknown}} */ (legacyEnv)).meta && (/** @type {VaultCheckedWire & {meta?: {updatedAt?: unknown}}} */ (legacyEnv)).meta.updatedAt) || 0,
          pendingPush: false,
        };
      }
      return { revision: 0, envelope: null, updatedAt: 0, pendingPush: false };
    }

    /** @param {VaultLocalWrite} next */
    function writeLocalState(next) {
      if (!storage) throw new Error("无法访问浏览器存储，草稿尚未保存。");
      var payload = {
        revision: Math.max(0, Number(next && next.revision) || 0),
        envelope: next && isValidEnvelope(next.envelope) ? next.envelope : null,
        updatedAt: Number(next && next.updatedAt) || 0,
        pendingPush: Boolean(next && next.pendingPush),
        writer: writerId,
      };
      try {
        if (payload.pendingPush && payload.envelope) {
          var existing = safeJsonParse(storage.getItem(LS_STATE_V2 + ":pending"), null);
          if (existing?.writer && existing.writer !== writerId && isValidEnvelope(existing.envelope) &&
              existing.envelope.ct !== payload.envelope.ct) preserveRecovery(existing.envelope);
          storage.setItem(LS_STATE_V2 + ":pending", JSON.stringify(payload));
          return;
        }
        if (payload.envelope) {
          storage.setItem(LS_STATE_V2, JSON.stringify(payload));
          storage.removeItem(LS_LEGACY_ENVELOPE);
          storage.removeItem(LS_LEGACY_PASTE_ID);
        } else {
          storage.removeItem(LS_STATE_V2);
        }
        var pending = safeJsonParse(storage.getItem(LS_STATE_V2 + ":pending"), null);
        if (!pending?.writer || pending.writer === writerId) storage.removeItem(LS_STATE_V2 + ":pending");
      } catch (_) { throw new Error("无法保存本地密文，请导出加密备份。"); }
    }

    /** @param {unknown} revision @param {VaultSyncHeaders} [headers] */
    async function deleteCloud(revision, headers) {
      var result = await requestJson(endpoint, { method: "DELETE", headers: headers, body: { expectedRevision: revision, confirm: "delete" } });
      if (!result.ok) throw syncFailure(result.data?.code, result.data?.error || "删除云端密码库失败。");
      return result.data;
    }

    async function requestJson(url, reqOpts) {
      if (!fetchImpl) throw new Error("当前环境缺少 fetch 实现。");
      var init = Object.assign({ credentials: "include", cache: "no-store" }, reqOpts || {});
      var headers = Object.assign({ Accept: "application/json" }, init.headers || {});
      if (init.body != null && typeof init.body !== "string") {
        init.body = JSON.stringify(init.body);
        headers["Content-Type"] = "application/json";
      }
      init.headers = headers;

      var signal = sessionController?.signal;
      signal?.throwIfAborted();
      if (signal) init.signal = signal;
      var res = await fetchImpl(url, init);
      if (res.status === 401 && signal && !signal.aborted) {
        stop();
        opts.onUnauthorized();
        throw Object.assign(new Error("登录会话已失效，请重新登录。"), { status: 401, code: "SESSION_INVALID" });
      }
      signal?.throwIfAborted();
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      signal?.throwIfAborted();
      return { status: res.status, ok: res.ok, data: data };
    }

    /** Client-owned recovery journal; reading it does not validate or decrypt its entries. @returns {unknown[]} */
    function readRecovery() {
      try {
        return safeJsonParse(storage.getItem(LS_STATE_V2 + ":recovery"), []);
      } catch (_) {
        return [];
      }
    }

    /** @param {VaultEnvelopeData} envelope */
    function preserveRecovery(envelope) {
      var copies = readRecovery();
      if (!copies.some(function (/** @type {{ct?: unknown}} */ copy) { return copy.ct === envelope.ct; })) {
        storage.setItem(LS_STATE_V2 + ":recovery", JSON.stringify(copies.concat(envelope)));
      }
    }

    /** @param {VaultEnvelopeData} envelope */
    function removeRecovery(envelope) {
      storage.setItem(LS_STATE_V2 + ":recovery", JSON.stringify(readRecovery().filter(function (/** @type {{ct?: unknown}} */ copy) {
        return copy.ct !== envelope.ct;
      })));
    }

    /** @param {{metaOnly?: boolean}} [pullOpts] @returns {Promise<VaultPull>} */
    async function pull(pullOpts) {
      var metaOnly = Boolean(pullOpts && pullOpts.metaOnly);
      var sep = endpoint.indexOf("?") > -1 ? "&" : "?";
      var url = endpoint + sep + (metaOnly ? "metaOnly=1&" : "") + "_t=" + Date.now();
      var res = await requestJson(url, { method: "GET" });
      if (!res.ok || !res.data || !res.data.ok) {
        var msg = (res.data && (res.data.error || res.data.message)) || ("HTTP " + res.status);
        /** @type {VaultHttpError} */
        var err = new Error(msg);
        err.status = res.status;
        err.code = res.data?.code;
        throw err;
      }
      if (typeof res.data.exists !== "boolean") throw new Error("无法确认云端密码库状态。");
      return {
        metaOnly: metaOnly,
        digest: res.data.digest,
        envelopeVersion: Number(res.data.envelopeVersion) || 1,
        exists: Boolean(res.data.exists),
        deleted: res.data.deleted === true,
        writable: res.data.writable !== false,
        revision: Math.max(0, Number(res.data.revision) || 0),
        updatedAt: Number(res.data.updatedAt) || 0,
        updatedBy: String(res.data.updatedBy || ""),
        byteSize: Number(res.data.byteSize) || 0,
        envelope: metaOnly ? undefined : (isValidEnvelope(res.data.envelope) ? res.data.envelope : null),
      };
    }

    /** 推送密文信封（带乐观锁 expectedRevision） */
    /** @param {VaultPushInput} params @returns {Promise<VaultPushOk | VaultPushConflict>} */
    async function push(params) {
      var env = params && params.envelope;
      if (!isValidEnvelope(env)) throw new Error("待同步的密文信封无效。");
      var expectedRevision = Math.max(0, Number(params && params.expectedRevision) || 0);
      var recreate = Boolean(params && params.recreate);

      var res = await requestJson(endpoint, {
        method: "PUT",
        headers: params?.headers,
        body: {
          envelope: env,
          expectedRevision: expectedRevision,
          deviceId: deviceId,
          recreate: recreate,
          ...(recreate ? { confirm: "recreate" } : {}),
        },
      });

      if (res.status === 409 && res.data && res.data.code === "VAULT_CONFLICT") {
        return {
          status: "conflict",
          remote: {
            exists: Boolean(res.data.exists !== false),
            deleted: res.data.deleted === true,
            revision: Math.max(0, Number(res.data.revision) || 0),
            updatedAt: Number(res.data.updatedAt) || 0,
            updatedBy: String(res.data.updatedBy || ""),
            byteSize: Number(res.data.byteSize) || 0,
            envelope: isValidEnvelope(res.data.envelope) ? res.data.envelope : null,
          },
        };
      }

      if (!res.ok || !res.data || !res.data.ok) {
        var msg = (res.data && (res.data.error || res.data.message)) || ("HTTP " + res.status);
        /** @type {VaultHttpError} */
        var err = new Error(msg);
        err.status = res.status;
        err.code = res.data?.code;
        throw err;
      }

      return {
        status: "ok",
        revision: Math.max(1, Number(res.data.revision) || (expectedRevision + 1)),
        updatedAt: Number(res.data.updatedAt) || Date.now(),
        updatedBy: String(res.data.updatedBy || deviceId),
        byteSize: Number(res.data.byteSize) || 0,
      };
    }

    /**
     * 解密云端信封。若云端使用同一把派生密钥（相同 salt/iterations）直接解密；
     * 若 KDF 参数已变更（另一台设备改过主密码），抛错并标记 code = 'KDF_CHANGED'。
     */
    /** @param {VaultEnvelopeData} remoteEnv @param {CryptoKey} key @param {VaultMemoryKdf} kdf @returns {Promise<VaultDecodedDocument>} */
    async function decryptRemoteEnvelope(remoteEnv, key, kdf) {
      if (!isValidEnvelope(remoteEnv)) {
        throw new Error("云端返回了无效的密文信封。");
      }
      var localSaltB64 = core.b64encode(kdf.salt);
      if (
        remoteEnv.kdf.salt !== localSaltB64 ||
        Number(remoteEnv.kdf.iterations) !== Number(kdf.iterations)
      ) {
        /** @type {VaultHttpError} */
        var kdfErr = new Error("云端主密码已变更，请重新解锁。");
        kdfErr.code = "KDF_CHANGED";
        throw kdfErr;
      }
      try {
        return await core.decryptVault(remoteEnv, key);
      } catch (e) {
        /** @type {VaultHttpError} */
        var decErr = new Error("云端密文无法通过认证，已保留本地副本。");
        decErr.code = "DECRYPT_FAILED";
        throw decErr;
      }
    }

    function syncFailure(code, message) {
      return Object.assign(new Error(message), { code: code });
    }

    function readAnchor() {
      return safeJsonParse(storage?.getItem(LS_STATE_V2 + ":anchor"), null);
    }

    /** @param {VaultInspectInput} remote @returns {Promise<string | null>} */
    async function inspectRemote(remote) {
      var anchor = readAnchor();
      if (anchor && (remote.revision < anchor.revision || (remote.revision === anchor.revision && remote.deleted))) {
        throw syncFailure("VAULT_REPLAY", "云端版本倒退，已暂停同步。");
      }
      if (!remote.exists || !remote.envelope) {
        if (remote.exists && !remote.metaOnly) throw syncFailure("VAULT_CORRUPT", "云端密文格式无效。");
        if (anchor && remote.revision === anchor.revision && remote.digest !== anchor.digest) {
          throw syncFailure("VAULT_REPLAY", "云端版本摘要不一致，已暂停同步。");
        }
        return null;
      }
      var envelope = remote.envelope;
      var context = envelope.context;
      if (envelope.v === 2 && (context.purpose !== "sync" || context.revision !== remote.revision)) {
        throw syncFailure("VAULT_REPLAY", "云端密文与提交版本不匹配。");
      }
      var digest = await global.VaultEnvelope.digest(envelope);
      assertAnchor(readAnchor(), remote, digest);
      return digest;
    }

    function assertAnchor(anchor, remote, digest) {
      if (!anchor) return;
      var envelope = remote.envelope;
      var context = envelope.context;
      if (remote.revision < anchor.revision) throw syncFailure("VAULT_REPLAY", "云端版本倒退，已暂停同步。");
      var changedSameGeneration = anchor && context?.generation === anchor.generation && anchor.salt &&
        (envelope.kdf.salt !== anchor.salt || envelope.kdf.iterations !== anchor.iterations);
      if (anchor && (envelope.v !== 2 || context.id !== anchor.id || context.generation < anchor.generation ||
          changedSameGeneration ||
          (remote.revision === anchor.revision && digest !== anchor.digest) ||
          (remote.revision === anchor.revision + 1 && context.parent !== anchor.digest))) {
        throw syncFailure("VAULT_REPLAY", "云端密码库历史不一致，已保留本地副本。");
      }
    }

    /** @param {VaultInspectInput} remote @param {boolean} [keepPending] */
    async function acceptRemote(remote, keepPending) {
      var digest = await inspectRemote(remote);
      if (remote.envelope) assertAnchor(readAnchor(), remote, digest);
      if (remote.envelope?.v === 2) {
        var context = remote.envelope.context;
        storage.setItem(LS_STATE_V2 + ":anchor", JSON.stringify({
          id: context.id, generation: context.generation, revision: context.revision, digest: digest,
          salt: remote.envelope.kdf.salt, iterations: remote.envelope.kdf.iterations,
        }));
      }
      if (!keepPending) writeLocalState({
        revision: remote.revision, envelope: remote.envelope, updatedAt: remote.updatedAt, pendingPush: false,
      });
    }

    /** @param {VaultPlainInput} doc @param {CryptoKey} key @param {VaultMemoryKdf} kdf @param {VaultInspectInput} base @param {boolean} [recreate] @param {VaultSyncHeaders} [headers] @returns {Promise<VaultCommitOk | VaultPushConflict>} */
    async function commitEnvelope(doc, key, kdf, base, recreate, headers) {
      await inspectRemote(base);
      var prior = base.envelope?.context;
      var sameKey = prior && base.envelope.kdf.salt === core.b64encode(kdf.salt) &&
        base.envelope.kdf.iterations === kdf.iterations;
      var parent = base.deleted ? await global.VaultEnvelope.tombstoneDigest(base.revision) :
        base.envelope ? await global.VaultEnvelope.digest(base.envelope) : "";
      var envelope = await core.encryptVault(doc, key, kdf, {
        purpose: "sync", id: prior?.id || core.uuid(), generation: prior ? prior.generation + (sameKey ? 0 : 1) : 1,
        revision: base.revision + 1, parent: parent,
      });
      // Confirm the serialized format and key before making this version authoritative.
      await core.decryptVault(envelope, key);
      var result = await push({ envelope: envelope, expectedRevision: base.revision, recreate: recreate, headers: headers });
      if (result.status !== "ok") return result;
      if (result.revision !== envelope.context.revision) throw syncFailure("VAULT_CHAIN", "服务器返回了意外版本。");
      var committed = { ...result, exists: true, envelope: envelope };
      if (recreate && (readAnchor()?.revision || 0) <= base.revision) storage.removeItem(LS_STATE_V2 + ":anchor");
      await acceptRemote(committed);
      return committed;
    }

    /** @param {VaultSyncParams} params @returns {Promise<VaultSyncOutcome>} */
    async function secureSync(params) {
      var { doc, key, kdf } = params;
      var local = readLocalState();
      var pending = Boolean(params.hasLocalChanges || local.pendingPush);
      var baseRaw = safeJsonParse(storage?.getItem(LS_STATE_V2), null);
      var baseDoc = null;
      var comparedRevision = params.revision;
      if (baseRaw?.envelope) {
        try { baseDoc = await decryptRemoteEnvelope(baseRaw.envelope, key, kdf); } catch (_) { /* key changed */ }
      }

      if (pending) {
        /** @type {VaultEnvelopeContext | null} */
        var localContext = kdf.iterations >= global.VaultEnvelope.MIN_ITERATIONS ? {
          purpose: "local", id: core.uuid(), generation: 1, revision: 0, parent: "",
        } : null;
        var staged = await core.encryptVault(doc, key, kdf, localContext);
        writeLocalState({ revision: params.revision, envelope: staged, updatedAt: doc.updatedAt, pendingPush: true });
      } else if (readAnchor() && !params.upgrade) {
        var meta = await pull({ metaOnly: true });
        await inspectRemote(meta);
        if (meta.deleted) return { action: "deleted", revision: meta.revision };
        if (meta.revision === params.revision && meta.revision === readAnchor()?.revision) {
          return { action: "noop", revision: meta.revision, updatedAt: meta.updatedAt };
        }
      }

      var remote = await pull();
      if (!remote.exists && !remote.deleted && !readAnchor() && params.revision === 0 && local.envelope) {
        pending = true;
      }
      for (var attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
        await inspectRemote(remote);
        if (remote.deleted) return { action: "deleted", revision: remote.revision };
        if (remote.exists) {
          var remoteDoc;
          try {
            remoteDoc = await decryptRemoteEnvelope(remote.envelope, key, kdf);
          } catch (error) {
            if (error.code !== "KDF_CHANGED") throw error;
            if (pending) preserveRecovery(readLocalState().envelope);
            return { action: "reauth_required", ...remote };
          }
          if (remote.envelope.v === 2 && (!pending || JSON.stringify(doc) === JSON.stringify(remoteDoc))) {
            await acceptRemote(remote);
            return { action: "pulled", doc: remoteDoc, ...remote };
          }
          if (pending && remote.revision !== comparedRevision) {
            doc = core.mergeProtected(doc, remoteDoc, baseDoc);
            baseDoc = remoteDoc;
            comparedRevision = remote.revision;
          } else if (!pending) {
            doc = remoteDoc;
          }
        }

        if (!remote.writable || remote.envelopeVersion < 2) {
          if (!pending && remote.envelope) await acceptRemote(remote);
          return { action: "local", doc: doc, envelope: pending ? readLocalState().envelope : remote.envelope, revision: remote.revision };
        }
        var target = params.upgrade && (!remote.envelope || remote.envelope.v === 1) ? params.upgrade : { key, kdf };
        if (target.kdf.iterations < global.VaultEnvelope.MIN_ITERATIONS || (!pending && !remote.exists)) {
          return { action: "local", revision: params.revision };
        }
        var result = await commitEnvelope(doc, target.key, target.kdf, remote);
        if (result.status === "ok") {
          return { action: "pushed", doc: doc, key: target.key, kdf: target.kdf, ...result };
        }
        remote = { ...result.remote, writable: remote.writable, envelopeVersion: remote.envelopeVersion };
      }
      throw syncFailure("VAULT_CONFLICT", "其他设备正在更新密码库，请稍后重试。");
    }

    /**
     * 完整双向收敛同步：
     *   - 无本地未推送修改时：先走 `?metaOnly=1` 快速比对版本号，仅云端有新版本才拉取解密并合并；
     *   - 有本地修改时：加密推送，遇 409 自动拉取云端版本 → 条目级合并 → 重推（最多 3 轮）。
     *
     * @param {VaultSyncParams} params
     * @returns {Promise<VaultSyncOutcome>}
     */
    async function sync(params) {
      if (!core) throw new Error("VaultCore 未加载。");
      if (opts.protocol === 2) return secureSync(params);
      var doc = params.doc;
      var key = params.key;
      var kdf = params.kdf;
      var hasLocalChanges = Boolean(params.hasLocalChanges);
      var force = Boolean(params.force);
      var localState = readLocalState();
      var baseRevision = params.revision != null ? Math.max(0, Number(params.revision) || 0) : localState.revision;

      // 情况 A：仅拉取检查（本地无未推送变更）
      if (!hasLocalChanges && !localState.pendingPush && !force) {
        var meta = await pull({ metaOnly: true });
        if (meta.deleted) return { action: "deleted", revision: meta.revision };
        if (!meta.exists) {
          // 云端尚无记录而本地已有内容 → 立刻补推到云端，避免“仅本地孤岛”
          if (doc) {
            hasLocalChanges = true;
            baseRevision = 0;
          } else {
            return { action: "noop", revision: 0, updatedAt: 0 };
          }
        } else if (meta.revision === baseRevision && baseRevision > 0) {
          return { action: "noop", revision: baseRevision, updatedAt: meta.updatedAt };
        } else {
          var full = await pull({ metaOnly: false });
          if (!full.exists || !full.envelope) {
            return { action: "noop", revision: baseRevision, updatedAt: 0 };
          }
          var remoteDoc;
          try {
            remoteDoc = await decryptRemoteEnvelope(full.envelope, key, kdf);
          } catch (e) {
            if (e.code === "KDF_CHANGED" || e.code === "DECRYPT_FAILED") {
              writeLocalState({ revision: full.revision, envelope: full.envelope, updatedAt: full.updatedAt, pendingPush: false });
              return { action: "reauth_required", revision: full.revision, updatedAt: full.updatedAt, envelope: full.envelope, remote: full };
            }
            throw e;
          }
          var pulledDoc = doc ? core.mergeVaultDocs(doc, remoteDoc) : remoteDoc;
          writeLocalState({ revision: full.revision, envelope: full.envelope, updatedAt: full.updatedAt, pendingPush: false });
          return {
            action: "pulled",
            doc: pulledDoc,
            envelope: full.envelope,
            revision: full.revision,
            updatedAt: full.updatedAt,
          };
        }
      }

      // 情况 B：有本地修改需要推送（含 409 自动合并重试）
      var workingDoc = doc;
      var expectedRev = baseRevision;
      var mergedDuringSync = false;

      for (var attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
        workingDoc.updatedAt = Math.max(Number(workingDoc.updatedAt) || 0, Date.now());
        var env = await core.encryptVault(workingDoc, key, kdf);
        // 先落盘本地密文并标记 pendingPush，保证即使断网/切后台也不丢修改
        writeLocalState({ revision: expectedRev, envelope: env, updatedAt: workingDoc.updatedAt, pendingPush: true });

        var pushRes = await push({
          envelope: env,
          expectedRevision: expectedRev,

        });

        if (pushRes.status === "ok") {
          writeLocalState({
            revision: pushRes.revision,
            envelope: env,
            updatedAt: pushRes.updatedAt,
            pendingPush: false,
          });
          return {
            action: mergedDuringSync ? "merged" : "pushed",
            doc: workingDoc,
            envelope: env,
            revision: pushRes.revision,
            updatedAt: pushRes.updatedAt,
          };
        }

        // 409 冲突：解密云端最新版并做条目级无损合并，下一轮以新 revision 重试
        var remote = pushRes.remote;
        if (remote && remote.deleted) return { action: "deleted", revision: remote.revision };
        if (!remote || !remote.envelope) {
          // 极端情况：服务端记录被清空，退回 revision 0 重试
          expectedRev = 0;
          continue;
        }

        var conflictRemoteDoc;
        try {
          conflictRemoteDoc = await decryptRemoteEnvelope(remote.envelope, key, kdf);
        } catch (e) {
          if (e.code === "KDF_CHANGED" || e.code === "DECRYPT_FAILED") {
            preserveRecovery(env);
            writeLocalState({ revision: remote.revision, envelope: remote.envelope, updatedAt: remote.updatedAt, pendingPush: false });
            return {
              action: "reauth_required",
              revision: remote.revision,
              updatedAt: remote.updatedAt,
              envelope: remote.envelope,
              remote: remote,
            };
          }
          throw e;
        }

        workingDoc = core.mergeVaultDocs(workingDoc, conflictRemoteDoc);
        expectedRev = remote.revision;
        mergedDuringSync = true;
      }

      throw new Error("多端并发写入频繁，自动合并重试次数已达上限，请稍后再试。");
    }

    return {
      deviceId: deviceId,
      endpoint: endpoint,
      stop: stop,
      readLocalState: readLocalState,
      readRecovery: readRecovery,
      preserveRecovery: preserveRecovery,
      removeRecovery: removeRecovery,
      writeLocalState: writeLocalState,
      deleteCloud: deleteCloud,
      inspectRemote: inspectRemote,
      acceptRemote: acceptRemote,
      commitEnvelope: commitEnvelope,
      pull: pull,
      push: push,
      sync: sync,
    };
  }

  global.VaultSync = {
    DEFAULT_ENDPOINT: DEFAULT_ENDPOINT,
    createClient: createClient,
    getOrCreateDeviceId: getOrCreateDeviceId,
  };
})(typeof window !== "undefined" ? window : globalThis);
