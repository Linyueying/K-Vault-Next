// @ts-check
// Journal for the one irreversible provider write of a staged upload. A normal
// API idempotency lease can be taken over; a lost provider response cannot.
import { isStagedSessionId, stagedSessionJournal } from './staged-upload-session.js';
import { ensureSchema, IDEMPOTENCY_TTL_SECONDS } from './idempotency.js';
import { changedCount } from './d1-result.js';
import { hasD1Binding, isD1Required } from './d1-authority.js';
import { storageNode } from './storage-location.js';
import { getGitHubConfig } from './github.js';
import { envValue } from './env-config.js';
import { chunkSha256, isSampledUpload } from './upload-integrity.js';
import { getFileRecord } from './metadata-d1.js';
import { deriveIndexId, hydrateKvRecord, STORAGE_PREFIXES } from './file-record.js';
import { resolveSharedFile } from './share-options.js';

export const STAGED_COMMIT_TTL_SECONDS = IDEMPOTENCY_TTL_SECONDS;

/**
 * 分片提交在本模块读到的任务字段（调用方传完整任务，只列这里读的）。
 * @typedef {object} StagedCommitTask
 * @property {string} [uploadId]
 * @property {string} [ownerId]
 * @property {string} [storageMode]
 * @property {string} [fileId]
 * @property {number} [fileSize]
 * @property {number} [createdAt]
 * @property {string} [commitBackend] - 'kv' | 'd1'，缺省按 D1 绑定推断
 * @property {string[]} [confirmedPartChecksums]
 * @property {number} [totalChunks]
 */

/**
 * 提供方回执（finalizeStagedWrite 写入、recoverStagedPublication 读取）。
 * @typedef {object} StagedWriteReceipt
 * @property {string} [key]
 * @property {Record<string, any>} [fields]
 * @property {string} [targetHash]
 */

/**
 * 日志条目：三个日志实现（KV / D1 / 会话）共用的最小形状。
 * @typedef {object} StagedWriteEntry
 * @property {string} [ownerId]
 * @property {string | null} [hash]
 * @property {boolean} [stored]
 * @property {any} [receipt]
 * @property {number} [expiresAt]
 */

/**
 * @typedef {object} StagedWriteJournal
 * @property {() => Promise<StagedWriteEntry | null>} read
 * @property {(hash: string) => Promise<StagedWriteEntry | null>} claim
 * @property {(hash: string, receipt: unknown) => Promise<void>} confirm
 */

/**
 * prepare() 的返回：已备好的写入缓冲，或直接返回的响应。
 * @typedef {object} StagedPreparedWrite
 * @property {any} [buffer]
 * @property {Response} [response]
 */

// Non-secret provider identity. Token/password rotation on the same target is
// allowed; the address/mode of an old physical receipt is never reinterpreted.
/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} storage
 * @param {Record<string, any>} fields - 回执 fields（仅读其中个别字段）
 * @returns {Array<string | null> | null}
 */
function receiptTarget(env, storage, fields) {
  if (storage === 'telegram') {
    // Telegram bot tokens start with the bot's numeric ID; the secret is not part of the identity.
    return [envValue(env, 'TG_CHAT_ID'), envValue(env, 'TG_BOT_TOKEN').match(/^(\d+):/)?.[1] || null];
  }
  if (storage === 'github') {
    const { apiBase, repo, mode, branch, releaseTag, prefix } = getGitHubConfig(env);
    return [apiBase, repo, mode, branch, releaseTag, prefix];
  }
  if (storage === 'discord') {
    if (fields.discordUploadMode === 'bot') return ['bot', String(env.DISCORD_CHANNEL_ID || '')];
    let webhook;
    try { webhook = new URL(env.DISCORD_WEBHOOK_URL); } catch { return ['webhook', null]; }
    return ['webhook', webhook.origin, webhook.pathname.match(/\/webhooks\/(\d+)\//)?.[1] || null, webhook.searchParams.get('thread_id')];
  }
  return storageNode(env, storage);
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {StagedCommitTask} task
 * @param {StagedWriteReceipt} receipt
 * @returns {Promise<string>}
 */
function targetHash(env, task, receipt) {
  return chunkSha256(new TextEncoder().encode(JSON.stringify(receiptTarget(env, task.storageMode, receipt.fields))));
}

/**
 * @param {string} id
 * @returns {string}
 */
const witnessKey = id => 'staged-write:' + id + ':d1';

const TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000;
const kvExpiry = { expirationTtl: IDEMPOTENCY_TTL_SECONDS };
const unknown = () => Response.json({
  code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
  error: '目标写入可能已完成；请核对文件列表和原存储节点，不要从头重传。',
}, { status: 409 });
const unavailable = () => Response.json({
  code: 'STAGED_COMMIT_UNAVAILABLE', retryable: true,
  error: '原提交记录暂不可读写，请恢复原绑定后使用同一上传任务重试。',
}, { status: 503 });

/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {string} ownerId
 * @returns {StagedWriteJournal}
 */
function kvJournal(env, id, ownerId) {
  const prefix = 'staged-write:' + id;
  const read = suffix => env.img_url.get(prefix + suffix, { type: 'json' });
  return {
    async read() {
      const stored = await read(':stored');
      if (stored) return { ownerId: stored.ownerId, hash: stored.hash, receipt: stored.receipt, stored: true };
      const pending = await read(':pending');
      return pending && { ownerId: pending.ownerId, hash: pending.hash };
    },
    async claim(hash) {
      // A fresh second check narrows the race, but KV has no atomic insert.
      const existing = await this.read();
      if (existing) return existing;
      await env.img_url.put(prefix + ':pending', JSON.stringify({ hash, ownerId }), kvExpiry);
      return null;
    },
    async confirm(hash, receipt) {
      await env.img_url.put(prefix + ':stored', JSON.stringify({ hash, ownerId, receipt }), kvExpiry);
    },
  };
}

/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {string} ownerId
 * @returns {StagedWriteJournal}
 */
function d1Journal(env, id, ownerId) {
  const db = env.DB, scope = 'staged-upload:' + ownerId;
  return {
    async read() {
      const row = await db.prepare(
        'SELECT request_hash, state, response_json, expires_at FROM api_idempotency WHERE token_id=? AND idem_key=?'
      ).bind(scope, id).first();
      return row && { ownerId, hash: row.request_hash, expiresAt: row.expires_at, stored: row.state === 'completed',
        receipt: row.state === 'completed' && JSON.parse(row.response_json) };
    },
    async claim(hash) {
      const now = Date.now();
      // Expiry is for retention, never permission to replay this same live task.
      await db.prepare('DELETE FROM api_idempotency WHERE token_id=? AND idem_key<>? AND expires_at<=?')
        .bind(scope, id, now).run();
      const insert = await db.prepare(`INSERT INTO api_idempotency
        (token_id, idem_key, request_hash, state, created_at, updated_at, expires_at)
        VALUES (?, ?, ?, 'processing', ?, ?, ?) ON CONFLICT(token_id, idem_key) DO NOTHING`)
        .bind(scope, id, hash, now, now, now + TTL_MS).run();
      if (changedCount(insert) === 1) return null;
      const existing = await this.read();
      if (!existing) throw new Error('missing contested claim');
      return existing;
    },
    async confirm(hash, receipt) {
      const now = Date.now();
      const saved = await db.prepare(`UPDATE api_idempotency SET state='completed', status=200,
        response_json=?, updated_at=?, expires_at=?
        WHERE token_id=? AND idem_key=? AND request_hash=? AND state='processing'`)
        .bind(JSON.stringify(receipt), now, now + TTL_MS, scope, id, hash).run();
      if (changedCount(saved) !== 1) throw new Error('unconfirmed receipt');
    },
  };
}

// A missing or expired task has no authority to publish metadata. If evidence
// of this owner's write remains, suppress automatic session recreation. Legacy
// KV records lacked ownerId and must not disclose another user's activity.
/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {string} ownerId
 * @returns {Promise<Response | null>}
 */
export async function unresolvedStagedWrite(env, id, ownerId) {
  try {
    const kvRow = await kvJournal(env, id, ownerId).read();
    if (kvRow?.ownerId === ownerId) return unknown();
    if ((await env.img_url.get(witnessKey(id), { type: 'json' }))?.ownerId === ownerId) return unknown();
    if (hasD1Binding(env)) {
      await ensureSchema(env);
      const row = await d1Journal(env, id, ownerId).read();
      if (row && row.expiresAt > Date.now()) return unknown();
    }
    return null;
  } catch { return unavailable(); }
}

// Validate the body before claiming the first write. On recovery, read the
// journal FIRST: compacted/expired parts aren't needed for metadata-only work.
/**
 * @param {any} env - Pages 运行时绑定
 * @param {StagedCommitTask} task
 * @param {string | undefined} digest - 完成校验和；缺省时用 uploadId 作哈希
 * @param {() => StagedPreparedWrite | Promise<StagedPreparedWrite>} prepare
 * @param {(buffer: any) => Promise<StagedWriteReceipt>} write
 * @returns {Promise<{receipt?: StagedWriteReceipt, recovered?: boolean, response?: Response}>}
 */
export async function finalizeStagedWrite(env, task, digest, prepare, write) {
  const { uploadId: id, ownerId } = task, hash = digest || id;
  const backend = task.commitBackend || (hasD1Binding(env) ? 'd1' : 'kv');
  if (!['kv', 'd1'].includes(backend) || (backend === 'd1' && !hasD1Binding(env))) return { response: unavailable() };
  /** @type {StagedWriteJournal} */
  let journal;
  /**
   * @param {StagedWriteEntry} row
   * @returns {Promise<{receipt?: StagedWriteReceipt, recovered?: boolean, response?: Response}>}
   */
  async function replay(row) {
    if ((row.ownerId && row.ownerId !== ownerId) || row.hash !== hash) {
      return { response: Response.json({ error: '上传文件内容与现有会话不匹配', code: 'UPLOAD_CONTENT_CHANGED' }, { status: 409 }) };
    }
    if (!row.stored || !row.receipt?.key || !row.receipt.fields) return { response: unknown() };
    if (row.receipt.targetHash && row.receipt.targetHash !== await targetHash(env, task, row.receipt)) return { response: unknown() };
    return { receipt: row.receipt, recovered: true };
  }
  try {
    if (isStagedSessionId(id)) {
      journal = stagedSessionJournal(env, id, ownerId, task.confirmedPartChecksums);
      const existing = await journal.read();
      if (existing) return await replay(existing);
    } else {
      journal = kvJournal(env, id, ownerId);
      // Before this deployment legacy tasks could have acquired a KV claim.
      if (!task.commitBackend || backend === 'kv') {
        const existing = await journal.read();
        if (existing) return await replay(existing);
      }
      if (backend === 'd1') {
        await ensureSchema(env);
        journal = d1Journal(env, id, ownerId);
        const existing = await journal.read();
        if (existing) return await replay(existing);
      } else if (await isD1Required(env)) {
        return { response: unavailable() }; // Never acquire in a different journal.
      }
      // A D1 type pin alone cannot distinguish the original DB from a newly
      // bound empty one. This secondary fence is not a substitute for D1 CAS.
      if (await env.img_url.get(witnessKey(id), { type: 'json' })) return { response: unavailable() };
    }
    // The old id can outlive both its ordinary KV task TTL and this journal
    // (e.g. restored snapshots). Absence after retention is not proof of no write.
    if (Number.isFinite(task.createdAt) && Date.now() - task.createdAt >= TTL_MS) return { response: unknown() };
  } catch { return { response: unavailable() }; }

  const prepared = await prepare();
  if (prepared.response) return prepared;
  try {
    const contender = await journal.claim(hash);
    if (contender) return await replay(contender);
    if (backend === 'd1' && !isStagedSessionId(id)) await env.img_url.put(witnessKey(id), JSON.stringify({ ownerId }), kvExpiry);
  } catch { return { response: unavailable() }; }
  try {
    const receipt = await write(prepared.buffer);
    if (!receipt?.key || !receipt.fields) return { response: unknown() };
    receipt.targetHash = await targetHash(env, task, receipt);
    await journal.confirm(hash, receipt);
    return { receipt };
  } catch {
    // A POST/PUT or the receipt UPDATE might already have succeeded. Keep the
    // claim, do not delete a guessed object, and never expose provider URLs here.
    return { response: unknown() };
  }
}


// Recovery may follow a successful index write and a failed response-snapshot
// write. Do not re-salt a password, overwrite edited metadata or untrash a file.
/**
 * @param {any} env - Pages 运行时绑定
 * @param {StagedCommitTask} task
 * @param {StagedWriteReceipt} receipt
 * @param {string} [digest]
 * @returns {Promise<{metadata?: any, response?: Response}>}
 */
export async function recoverStagedPublication(env, task, receipt, digest) {
  const key = receipt.key;
  try {
    let found;
    if (hasD1Binding(env)) {
      found = await getFileRecord(env, deriveIndexId(key, STORAGE_PREFIXES), { strict: true });
    } else {
      if (await isD1Required(env)) return { response: unavailable() };
      const exact = hydrateKvRecord(await env.img_url.getWithMetadata(key));
      if (exact?.metadata) found = { kvKey: key, record: exact, trashedAt: exact.metadata.trashedAt };
    }
    if (!found) return {};
    const meta = found.record?.metadata;
    if (!meta || found.trashedAt || found.kvKey !== key || meta.storageType !== task.storageMode ||
        Number(meta.fileSize) !== Number(task.fileSize) || (isSampledUpload(task.fileId) && meta.completionSha256 !== digest)) {
      return { response: unknown() };
    }
    for (const field of ['s3VersionId', 'webdavEtag', 'githubSha', 'githubAssetId', 'discordMessageId', 'telegramMessageId']) {
      if (receipt.fields[field] && receipt.fields[field] !== meta[field]) return { response: unknown() };
    }
    if (meta.shareSlug) {
      const alias = await resolveSharedFile(env, meta.shareSlug);
      if (alias?.kvKey !== key || alias.record?.metadata?.shareSlug !== meta.shareSlug) return { response: unknown() };
    }
    return { metadata: meta };
  } catch { return { response: unavailable() }; }
}
