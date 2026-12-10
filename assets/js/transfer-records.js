// @ts-check
/**
 * The same-browser receipt written by the upload workbench. Only id/status
 * are validated on read; old fields may be absent. Not the cross-tab snapshot.
 * @typedef {object} UploadTransferRecord
 * @property {string} id
 * @property {'success' | 'failed'} status
 * @property {string} name
 * @property {number} size
 * @property {number} updatedAt
 * @property {number} [lastModified]
 * @property {string} [mode]
 * @property {string} [folderPath]
 * @property {boolean} [outcomeUnknown]
 * @property {string} [error]
 * @property {string|null} [uploadId]
 * @property {number|null} [chunkSize]
 * @property {string|null} [fileId]
 */
/**
 * @typedef {object} UploadTransferRecordStore
 * @property {string} prefix
 * @property {RegExp} idPattern
 * @property {(id: string) => UploadTransferRecord|null} read
 * @property {() => UploadTransferRecord[]} list
 * @property {(record: UploadTransferRecord) => boolean} save
 * @property {<T>(id: string, run: (acquired: boolean) => T) => T | Promise<Awaited<T>>} withLock
 */

(function () {
  "use strict";

  const prefix = "kvault:transfer:";
  const limit = 200;
  const idPattern = /^[a-z0-9-]{12,64}$/;
  let writes = 0;

  /** @param {string} id @returns {UploadTransferRecord|null} */
  function read(id) {
    if (!idPattern.test(id || "")) return null;
    try {
      const record = JSON.parse(localStorage.getItem(prefix + id));
      if (record?.id !== id || !["success", "failed"].includes(record.status)) return null;
      return record;
    } catch (_) {
      return null;
    }
  }

  /** @returns {UploadTransferRecord[]} */
  function list() {
    const records = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const record = read(key.slice(prefix.length));
      if (record) records.push(record);
    }
    return records.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** @param {UploadTransferRecord} record @returns {boolean} */
  function save(record) {
    if (!idPattern.test(record.id || "")) return false;
    try {
      const key = prefix + record.id;
      if (record.status !== "success" && read(record.id)?.status === "success") return true;
      localStorage.setItem(key, JSON.stringify(record));
      if (++writes % 25 === 1) {
        for (const older of list().slice(limit)) localStorage.removeItem(prefix + older.id);
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * @template T
   * @param {string} id
   * @param {(acquired: boolean) => T} run
   * @returns {T | Promise<Awaited<T>>}
   */
  function withLock(id, run) {
    if (!navigator.locks) return run(true);
    // Web Locks resolves the returned thenable, although lib.dom models it as Promise<T>.
    return /** @type {Promise<Awaited<T>>} */ (navigator.locks.request(prefix + id, { ifAvailable: true }, (lock) => run(Boolean(lock))));
  }

  (/** @type {Window & {KVaultTransferRecords?: UploadTransferRecordStore}} */ (window)).KVaultTransferRecords = { prefix, idPattern, read, list: () => list().slice(0, limit), save, withLock };
})();
