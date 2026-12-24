// @ts-check
/**
 * 信封 KDF 参数（写进信封，非敏感）。
 * @typedef {{name: 'PBKDF2', hash: 'SHA-256', iterations: number, salt: string}} VaultKdfParams
 */

/**
 * 信封加密参数。
 * @typedef {{name: 'AES-GCM', iv: string, tagLength: 128}} VaultEncParams
 */

/**
 * v2 信封的同步上下文（purpose 为 sync 时 revision > 0，local/backup 时 revision 为 0）。
 * @typedef {{purpose: 'sync'|'backup'|'local', id: string, generation: number, revision: number, parent: string}} VaultEnvelopeContext
 */

/**
 * Vault 信封：v1 本地信封可带 meta（条目计数），v2 同步信封带 context；
 * ct 为 Base64 密文。调用方只传 validate 校验通过的信封给 digest / aad。
 * @typedef {{
 *   v: 1|2,
 *   kdf: VaultKdfParams,
 *   enc: VaultEncParams,
 *   ct: string,
 *   context?: VaultEnvelopeContext,
 *   meta?: {itemCount: number, folderCount: number, deletedCount: number, updatedAt: number}
 * }} VaultEnvelopeData
 */

/**
 * 对外暴露的信封门面（vault-core.js / vault-sync.js 使用）。
 * @typedef {{
 *   validate: (envelope: unknown) => boolean,
 *   digest: (envelope: VaultEnvelopeData) => Promise<string>,
 *   tombstoneDigest: (revision: number) => Promise<string>,
 *   MIN_ITERATIONS: number,
 *   MAX_ITERATIONS: number,
 *   MAX_BYTES: number,
 *   aad: (envelope: Pick<VaultEnvelopeData, 'v'|'kdf'|'enc'|'context'>) => Uint8Array<ArrayBuffer>
 * }} VaultEnvelopeApi
 */

(function (global) {
  "use strict";

  const MIN_ITERATIONS = 600000;
  const MAX_ITERATIONS = 2000000;
  const MAX_BYTES = 2 * 1024 * 1024;
  const utf8 = new TextEncoder();
  const hex = /^[0-9a-f]{64}$/;
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  function base64Length(value) {
    if (typeof value !== "string" || !value.length || value.length > MAX_BYTES || value.length % 4 !== 0) return -1;
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    return /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? value.length / 4 * 3 - padding : -1;
  }

  /**
   * 校验信封结构与参数范围（不解密；v2 额外校验上下文与字段边界）。
   * @param {any} envelope - 待校验的信封（任意 JSON；结构不对返回 false）
   * @returns {boolean}
   */
  function validate(envelope) {
    const { v, kdf, enc, ct, context } = envelope || {};
    if ((v !== 1 && v !== 2) || !kdf || !enc ||
        kdf.name !== "PBKDF2" || kdf.hash !== "SHA-256" ||
        !Number.isInteger(kdf.iterations) || kdf.iterations < (v === 2 ? MIN_ITERATIONS : 1) ||
        kdf.iterations > MAX_ITERATIONS || base64Length(kdf.salt) !== 16 ||
        enc.name !== "AES-GCM" || base64Length(enc.iv) !== 12 ||
        enc.tagLength !== 128 || base64Length(ct) <= 16) return false;
    if (v === 1) return true;
    if (Object.keys(envelope).length !== 5 || Object.keys(kdf).length !== 4 ||
        Object.keys(enc).length !== 3 || Object.keys(context || {}).length !== 5) return false;
    if (!context || !["sync", "backup", "local"].includes(context.purpose) ||
        typeof context.id !== "string" || !id.test(context.id) ||
        !Number.isSafeInteger(context.generation) || context.generation < 1 ||
        !Number.isSafeInteger(context.revision) || context.revision < 0 ||
        typeof context.parent !== "string" || (context.parent !== "" && !hex.test(context.parent))) return false;
    return context.purpose === "sync"
      ? context.revision > 0 && (context.revision === 1 ? context.parent === "" : hex.test(context.parent))
      : context.revision === 0 && context.parent === "";
  }

  // The ordered JSON array fixes field boundaries independently of property order.
  /**
   * 信封头：字段按固定顺序排成的 JSON 数组（与属性顺序无关）。
   * @param {Pick<VaultEnvelopeData, 'v'|'kdf'|'enc'|'context'>} envelope - 加密时 ct 尚不存在；头部只读取这些字段（v2 需要 context）。
   * @returns {(string|number)[]}
   */
  function header(envelope) {
    const { v, kdf, enc, context } = envelope;
    return [v, kdf.name, kdf.hash, kdf.iterations, kdf.salt, enc.name, enc.iv, enc.tagLength,
      ...(v === 2 ? [context.purpose, context.id, context.generation, context.revision, context.parent] : [])];
  }

  /**
   * 信封摘要：header + ct 的 JSON 的 SHA-256 十六进制。
   * @param {VaultEnvelopeData} envelope - 已校验的信封
   * @returns {Promise<string>}
   */
  async function digest(envelope) {
    const hash = await global.crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify([...header(envelope), envelope.ct])));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  /**
   * 墓碑摘要：["vault-tombstone", revision] 的 SHA-256 十六进制。
   * @param {number} revision - 墓碑版本号
   * @returns {Promise<string>}
   */
  async function tombstoneDigest(revision) {
    const hash = await global.crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(["vault-tombstone", revision])));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  (/** @type {typeof globalThis & {VaultEnvelope?: VaultEnvelopeApi}} */ (global)).VaultEnvelope = Object.freeze({
    validate, digest, tombstoneDigest, MIN_ITERATIONS, MAX_ITERATIONS, MAX_BYTES,
    aad: value => utf8.encode(JSON.stringify(header(value))),
  });
})(globalThis);
