// @ts-check
import { buildPasswordFields, verifySharePassword } from './share-options.js';
import { changedCount } from './d1-result.js';
import { hasD1Binding, isD1Required, readD1Authority, requireOperationalD1 } from './d1-authority.js';
import { isSampledUpload, isChunkSha256 } from './upload-integrity.js';

/** @typedef {import('./share-options.js').ShareOptions} ShareOptions */
/** @typedef {import('./d1-authority.js').D1DatabaseBinding} D1DatabaseBinding */

/**
 * 分片上传任务中 staged 会话实际读写的字段（其余字段随 JSON 透传，不逐一列出）。
 * @typedef {object} StagedTask
 * @property {string} [uploadId]
 * @property {string} [ownerId]
 * @property {string} [fileId]
 * @property {string} [storageMode]
 * @property {string} [folderPath]
 * @property {string} [fileName]
 * @property {number} [fileSize]
 * @property {number} [createdAt]
 * @property {number} [expiresAt]
 * @property {ShareOptions | null} [shareOptions]
 * @property {StagedShareProtection} [stagedShareProtection]
 * @property {string} [stagedPhase]
 * @property {string[]} [confirmedPartChecksums]
 * @property {number} [totalChunks]
 */

/**
 * 已发布文件同款的盐值校验器（只存校验器，永不存密码原文）。
 * @typedef {object} StagedShareProtection
 * @property {string} sharePasswordSalt
 * @property {string} sharePasswordHash
 */

/** The CHECK constraint in migration 0038; not a status enum for old KV tasks.
 * @typedef {'uploading'|'writing'|'stored'|'done'|'canceled'} StagedPhase
 */
/** Only the D1 read adds guaranteed expiry and phase, not the raw JSON input.
 * @typedef {StagedTask & {expiresAt: number, stagedPhase: StagedPhase}} ReadStagedTask
 */

/**
 * staged_upload_sessions 表的一行（stagedRow 的 SELECT 字段）。
 * @typedef {object} StagedSessionRow
 * @property {string} owner_id
 * @property {string | null} contract
 * @property {StagedPhase} phase
 * @property {string | null} digest
 * @property {string | null} receipt
 * @property {string | null} outcome
 * @property {number} expires_at
 */

/**
 * 已完成会话的回执（finishStagedSession 写入、stagedDone 读回的 outcome）。
 * @typedef {object} StagedOutcome
 * @property {string} ownerId
 * @property {string} completionSha256
 * @property {Record<string, unknown>} [body]
 */

/**
 * 会话日志读接口返回的条目。
 * @typedef {object} StagedJournalEntry
 * @property {string} ownerId
 * @property {string | null} hash
 * @property {boolean} stored
 * @property {unknown} receipt - Persisted provider JSON; must be interpreted by its recovery path.
 */

/**
 * 会话日志：读进度 / 认领写入 / 确认写入。
 * @typedef {object} StagedSessionJournal
 * @property {() => Promise<StagedJournalEntry | null>} read
 * @property {(hash: string) => Promise<StagedJournalEntry | null>} claim
 * @property {(hash: string, receipt: unknown) => Promise<void>} confirm
 */

/**
 * 断点续传查找请求（tryResumeTask 传入的 req 只取这两个字段）。
 * @typedef {object} StagedResumeRequest
 * @property {string} [storageMode]
 * @property {string} [fileId]
 */

const STAGED = new Set(['s3', 'webdav', 'huggingface', 'discord', 'github']);
const active = "phase IN ('uploading','writing','stored')";
const clock = () => Math.floor(Date.now() / 1000);
const retain = 24 * 3600; // unknown writes and completed receipts outlive ordinary staged bytes
const enabled = e => /^(true|1)$/i.test(String(e ?? ''));

/**
 * 是否为分片暂存会话 id（`d1` + 32 位十六进制）。
 * @param {string} id
 * @returns {boolean}
 */
export const isStagedSessionId = id => /^d1[a-f0-9]{32}$/i.test(id);
/**
 * 该任务是否走 D1 分片暂存会话：后端在 STAGED 内、文件 id 被采样、
 * 且显式开启 UPLOAD_STAGED_SESSIONS_D1。
 * @param {any} env - Pages 运行时绑定
 * @param {string} mode
 * @param {unknown} fileId
 * @returns {boolean}
 */
export const stagedSessionCohort = (env, mode, fileId) => STAGED.has(mode) &&
  isSampledUpload(fileId) && enabled(env.UPLOAD_STAGED_SESSIONS_D1);

// Preserve the namespace on every request, even if the enrollment flag is
// turned off. Do not guess at a KV copy or accept a newly-bound empty DB.
/**
 * 构造 D1 会话不可用错误（503 + STAGED_COMMIT_UNAVAILABLE）。
 * @returns {Error & {status: number, code: string}}
 */
function unavailable() {
  return Object.assign(new Error('原 D1 上传会话暂不可用，请恢复原绑定后重试同一任务。'), {
    status: 503, code: 'STAGED_COMMIT_UNAVAILABLE',
  });
}
/**
 * 取当前 D1 会话库：无绑定、权威标记缺失或运行态校验不过时一律抛 unavailable()。
 * @param {any} env - Pages 运行时绑定
 * @returns {Promise<D1DatabaseBinding>}
 */
async function dbFor(env) {
  try {
    if (!env.DB?.prepare || !(await readD1Authority(env))?.databaseId) throw unavailable();
    await requireOperationalD1(env);
    return env.DB;
  } catch { throw unavailable(); }
}
/**
 * 把 STAGED_COMMIT_UNAVAILABLE 错误映射为 503 响应；其他错误返回 null，
 * 由调用方按原逻辑处理。
 * @param {any} error
 * @returns {Response | null}
 */
export function sessionError(error) {
  return error?.code === 'STAGED_COMMIT_UNAVAILABLE' ?
    Response.json({ error: error.message, code: error.code, retryable: true }, { status: 503 }) : null;
}
/**
 * 断点续传键：同一文件 + 后端 + 目录 + 文件名 + 大小即同一任务。
 * @param {StagedTask} t
 * @returns {string}
 */
const resumeKey = t => JSON.stringify([t.fileId, t.storageMode, t.folderPath || '', t.fileName, Number(t.fileSize)]);

// D1 expiry is lazy (and database backups outlive a KV TTL). Only persist the
// salted verifier that the published file itself would use, never the password.
/**
 * 把任务里分享密码明文换成盐值校验器（写入 D1 的合同不存密码原文）。
 * @param {StagedTask} task
 * @returns {Promise<StagedTask>}
 */
async function privateShareFields(task) {
  const password = task.shareOptions?.password;
  return password ? { ...task, shareOptions: { ...task.shareOptions, password: '' },
    stagedShareProtection: await buildPasswordFields(password) } : task;
}
/**
 * 续传请求的分享配置是否与任务一致：带校验器时先验密码（验过后密码清掉
 * 再比对），否则直接比对 shareOptions 的 JSON。
 * @param {StagedTask} task
 * @param {ShareOptions | null} requested
 * @returns {Promise<boolean>}
 */
export async function matchesStagedShare(task, requested) {
  const verifier = task.stagedShareProtection;
  if (verifier) {
    if (!verifier.sharePasswordHash || !requested?.password ||
        await verifySharePassword(verifier, requested.password) !== 'ok') return false;
    requested = { ...requested, password: '' };
  }
  return JSON.stringify(task.shareOptions || null) === JSON.stringify(requested || null);
}

/**
 * 按断点续传键查找该用户的进行中会话（uploading/writing/stored），找不到返回 null。
 * @param {any} env - Pages 运行时绑定
 * @param {string} owner
 * @param {StagedResumeRequest} request
 * @returns {Promise<string | null>}
 */
export async function findStagedSession(env, owner, request) {
  if (!STAGED.has(request.storageMode) || !isSampledUpload(request.fileId)) return null;
  // All admitted business requests have D1 bound. Discover their existing
  // sessions even if both flags are absent or the authority cache was
  // invalidated after admission. Only the old no-binding path may skip this
  // lookup. dbFor verifies the current binding; enrollment stays opt-in.
  try {
    if (!hasD1Binding(env) && !enabled(env.UPLOAD_STAGED_SESSIONS_D1) && !await isD1Required(env)) return null;
    const db = await dbFor(env);
    return (await db.prepare(`SELECT upload_id FROM staged_upload_sessions WHERE owner_id=? AND resume_key=?
      AND expires_at>? AND ${active} ORDER BY created_at DESC LIMIT 1`)
      .bind(owner, resumeKey(request), clock()).first())?.upload_id || null;
  } catch { throw unavailable(); }
}
/**
 * 创建分片暂存会话（幂等：同一断点续传键已有进行中会话时不重复建，
 * 改由调用方走续传；D1 未强制要求时直接拒绝）。
 * @param {any} env - Pages 运行时绑定
 * @param {StagedTask} task
 * @param {unknown} resume
 * @returns {Promise<void>}
 */
export async function createStagedSession(env, task, resume) {
  // Cutover plus the explicit D1-required flag make rollback and a
  // temporarily invisible authority marker fail closed, not a new KV task.
  if (!enabled(env.KVAULT_REQUIRE_D1)) throw unavailable();
  try {
    const db = await dbFor(env), now = clock(), key = resumeKey(task);
    const contract = await privateShareFields(task);
    // Bounded lazy GC; never bulk-copy KV or run a cross-service cleanup here.
    await db.prepare('DELETE FROM staged_upload_sessions WHERE upload_id IN (SELECT upload_id FROM staged_upload_sessions WHERE expires_at<=? ORDER BY expires_at LIMIT 16)').bind(now).run();
    const ins = await db.prepare(`INSERT INTO staged_upload_sessions
      (upload_id,owner_id,resume_key,contract,phase,created_at,expires_at)
      SELECT ?,?,?,?,'uploading',?,? WHERE ?=0 OR NOT EXISTS
      (SELECT 1 FROM staged_upload_sessions WHERE owner_id=? AND resume_key=? AND expires_at>? AND ${active})`)
      .bind(task.uploadId, task.ownerId, key, JSON.stringify(contract), task.createdAt, task.expiresAt,
        resume ? 1 : 0, task.ownerId, key, now).run();
    // An overlapping init won. No provider or KV bytes have been allocated.
    if (changedCount(ins) !== 1) throw unavailable();
  } catch { throw unavailable(); }
}
/**
 * 读一个未过期会话的行；D1 不可用时抛 unavailable()。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @returns {Promise<StagedSessionRow | null>}
 */
export async function stagedRow(env, id) {
  try {
    const db = await dbFor(env);
    return /** @type {StagedSessionRow | null} */ (await db.prepare('SELECT owner_id,contract,phase,digest,receipt,outcome,expires_at FROM staged_upload_sessions WHERE upload_id=? AND expires_at>?')
      .bind(id, clock()).first());
  } catch { throw unavailable(); }
}
/**
 * 读会话合同（任务）：无合同返回 null；校验器格式非法时抛 unavailable()。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @returns {Promise<ReadStagedTask | null>}
 */
export async function stagedContract(env, id) {
  const row = await stagedRow(env, id);
  if (!row?.contract) return null;
  // Serialized by createStagedSession; storage owns phase and expiry, not this JSON.
  /** @type {StagedTask} */
  const task = JSON.parse(row.contract);
  const verifier = task.stagedShareProtection;
  if (verifier && (!/^[a-f0-9]{18}$/.test(verifier.sharePasswordSalt) || !isChunkSha256(verifier.sharePasswordHash))) throw unavailable();
  return { ...task, expiresAt: row.expires_at, stagedPhase: row.phase };
}
/**
 * 会话已完成时返回其 outcome 回执，否则返回 null。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @returns {Promise<StagedOutcome | null>}
 */
export async function stagedDone(env, id) {
  const row = await stagedRow(env, id);
  return row?.phase === 'done' ? JSON.parse(row.outcome) : null;
}
// Once the physical write is confirmed, the caller can verify its local file
// and finish without re-sending expired staging bytes. The browser already
// consumes an indexed checksum map for ordinary part recovery.
/**
 * 任务处于 stored 且已确认分片校验和完整时，返回分片序号到校验和的映射；
 * 否则返回 null（调用方按无校验和走普通断点续传）。
 * @param {StagedTask} task
 * @returns {Record<string, string> | null}
 */
export function confirmedStagedChecksums(task) {
  if (task?.stagedPhase !== 'stored' || !Array.isArray(task.confirmedPartChecksums) ||
      task.confirmedPartChecksums.length !== task.totalChunks || !task.confirmedPartChecksums.every(isChunkSha256)) return null;
  return Object.fromEntries(task.confirmedPartChecksums.map((hash, index) => [index,hash]));
}
/**
 * 写入进行中的标准 409 响应：未取得目标写入回执，调用方保留原任务核对，
 * 不要重新发送。
 * @returns {Response}
 */
export function pendingStagedResponse() {
  return Response.json({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
    error: '未取得目标写入的回执，请保留原任务并核对，勿重新发送。' }, { status: 409 });
}
/**
 * 一个会话的写入日志：read 看进度，claim 认领写入（写 digest 与已确认
 * 分片校验和），confirm 确认已落盘。非本人或已取消时抛 unavailable()。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {string} ownerId
 * @param {unknown} checksums
 * @returns {StagedSessionJournal}
 */
export function stagedSessionJournal(env, id, ownerId, checksums) {
  async function read() {
    const row = await stagedRow(env, id);
    if (!row || row.owner_id !== ownerId || row.phase === 'canceled') throw unavailable();
    if (row.phase === 'uploading') return null;
    return { ownerId, hash: row.digest, stored: Boolean(row.receipt), receipt: row.receipt && JSON.parse(row.receipt) };
  }
  return {
    read,
    async claim(hash) {
      const db = await dbFor(env), now = clock();
      if (!Array.isArray(checksums) || !checksums.length || !checksums.every(isChunkSha256)) throw unavailable();
      const r = await db.prepare("UPDATE staged_upload_sessions SET phase='writing',digest=?,contract=json_set(contract,'$.confirmedPartChecksums',json(?)),expires_at=? WHERE upload_id=? AND owner_id=? AND phase='uploading' AND expires_at>?")
        .bind(hash, JSON.stringify(checksums), now + retain, id, ownerId, now).run();
      if (changedCount(r) === 1) return null;
      const existing = await read();
      if (!existing) throw unavailable();
      return existing;
    },
    async confirm(hash, receipt) {
      const db = await dbFor(env), now = clock();
      const r = await db.prepare("UPDATE staged_upload_sessions SET phase='stored',receipt=?,expires_at=? WHERE upload_id=? AND owner_id=? AND phase='writing' AND digest=? AND expires_at>?")
        .bind(JSON.stringify(receipt), now + retain, id, ownerId, hash, now).run();
      if (changedCount(r) !== 1) throw unavailable();
    },
  };
}
/**
 * 会话收尾：把 stored 会话置为 done 并写入 outcome；已被完成时核对
 * outcome 一致（不一致抛 unavailable()，由调用方按未知结果处理）。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {StagedOutcome} outcome
 * @returns {Promise<void>}
 */
export async function finishStagedSession(env, id, outcome) {
  try {
    const db = await dbFor(env), now = clock();
    const r = await db.prepare("UPDATE staged_upload_sessions SET phase='done',contract=NULL,outcome=?,expires_at=? WHERE upload_id=? AND owner_id=? AND digest=? AND phase='stored' AND expires_at>?")
      .bind(JSON.stringify(outcome), now + retain, id, outcome.ownerId, outcome.completionSha256, now).run();
    if (changedCount(r) === 1) return;
    const done = await stagedDone(env, id);
    if (done?.ownerId !== outcome.ownerId || done.completionSha256 !== outcome.completionSha256 || done.body?.src !== outcome.body?.src) throw unavailable();
  } catch { throw unavailable(); }
}
/**
 * 取消一个 uploading 会话：成功返回 'canceled'；不存在返回 'missing'；
 * 非本人返回 'forbidden'；已离开 uploading 阶段时返回当前阶段。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {string} owner
 * @returns {Promise<StagedPhase|'missing'|'forbidden'>}
 */
export async function cancelStagedSession(env, id, owner) {
  try {
    const db = await dbFor(env), now = clock();
    const r = await db.prepare("UPDATE staged_upload_sessions SET phase='canceled',contract=NULL WHERE upload_id=? AND owner_id=? AND phase='uploading' AND expires_at>?")
      .bind(id, owner, now).run();
    if (changedCount(r) === 1) return 'canceled';
    const row = await stagedRow(env, id);
    if (!row) return 'missing';
    return row.owner_id === owner ? row.phase : 'forbidden';
  } catch { throw unavailable(); }
}
