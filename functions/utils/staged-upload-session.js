import { buildPasswordFields, verifySharePassword } from './share-options.js';
import { changedCount } from './d1-result.js';
import { readD1Authority, requireOperationalD1 } from './d1-authority.js';
import { isSampledUpload, isChunkSha256 } from './upload-integrity.js';

const STAGED = new Set(['s3', 'webdav', 'huggingface', 'discord', 'github']);
const active = "phase IN ('uploading','writing','stored')";
const clock = () => Math.floor(Date.now() / 1000);
const retain = 24 * 3600; // unknown writes and completed receipts outlive ordinary staged bytes
const enabled = e => /^(true|1)$/i.test(String(e ?? ''));

export const isStagedSessionId = id => /^d1[a-f0-9]{32}$/i.test(id);
export const stagedSessionCohort = (env, mode, fileId) => STAGED.has(mode) &&
  isSampledUpload(fileId) && enabled(env.UPLOAD_STAGED_SESSIONS_D1);

// Preserve the namespace on every request, even if the enrollment flag is
// turned off. Do not guess at a KV copy or accept a newly-bound empty DB.
function unavailable() {
  return Object.assign(new Error('原 D1 上传会话暂不可用，请恢复原绑定后重试同一任务。'), {
    status: 503, code: 'STAGED_COMMIT_UNAVAILABLE',
  });
}
async function dbFor(env) {
  try {
    if (!env.DB?.prepare || !(await readD1Authority(env))?.databaseId) throw unavailable();
    await requireOperationalD1(env);
    return env.DB;
  } catch { throw unavailable(); }
}
export function sessionError(error) {
  return error?.code === 'STAGED_COMMIT_UNAVAILABLE' ?
    Response.json({ error: error.message, code: error.code, retryable: true }, { status: 503 }) : null;
}
const resumeKey = t => JSON.stringify([t.fileId, t.storageMode, t.folderPath || '', t.fileName, Number(t.fileSize)]);

// D1 expiry is lazy (and database backups outlive a KV TTL). Only persist the
// salted verifier that the published file itself would use, never the password.
async function privateShareFields(task) {
  const password = task.shareOptions?.password;
  return password ? { ...task, shareOptions: { ...task.shareOptions, password: '' },
    stagedShareProtection: await buildPasswordFields(password) } : task;
}
export async function matchesStagedShare(task, requested) {
  const verifier = task.stagedShareProtection;
  if (verifier) {
    if (!verifier.sharePasswordHash || !requested?.password ||
        await verifySharePassword(verifier, requested.password) !== 'ok') return false;
    requested = { ...requested, password: '' };
  }
  return JSON.stringify(task.shareOptions || null) === JSON.stringify(requested || null);
}

export async function findStagedSession(env, owner, request) {
  if (!STAGED.has(request.storageMode) || !isSampledUpload(request.fileId)) return null;
  // A D1-required site continues to discover its existing sessions with
  // enrollment disabled, without depending on a possibly stale KV pointer.
  if (!enabled(env.UPLOAD_STAGED_SESSIONS_D1) && !enabled(env.KVAULT_REQUIRE_D1)) return null;
  try {
    const db = await dbFor(env);
    return (await db.prepare(`SELECT upload_id FROM staged_upload_sessions WHERE owner_id=? AND resume_key=?
      AND expires_at>? AND ${active} ORDER BY created_at DESC LIMIT 1`)
      .bind(owner, resumeKey(request), clock()).first())?.upload_id || null;
  } catch { throw unavailable(); }
}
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
export async function stagedRow(env, id) {
  try {
    const db = await dbFor(env);
    return await db.prepare('SELECT owner_id,contract,phase,digest,receipt,outcome,expires_at FROM staged_upload_sessions WHERE upload_id=? AND expires_at>?')
      .bind(id, clock()).first();
  } catch { throw unavailable(); }
}
export async function stagedContract(env, id) {
  const row = await stagedRow(env, id);
  if (!row?.contract) return null;
  const task = JSON.parse(row.contract);
  const verifier = task.stagedShareProtection;
  if (verifier && (!/^[a-f0-9]{18}$/.test(verifier.sharePasswordSalt) || !isChunkSha256(verifier.sharePasswordHash))) throw unavailable();
  return { ...task, expiresAt: row.expires_at, stagedPhase: row.phase };
}
export async function stagedDone(env, id) {
  const row = await stagedRow(env, id);
  return row?.phase === 'done' ? JSON.parse(row.outcome) : null;
}
// Once the physical write is confirmed, the caller can verify its local file
// and finish without re-sending expired staging bytes. The browser already
// consumes an indexed checksum map for ordinary part recovery.
export function confirmedStagedChecksums(task) {
  if (task?.stagedPhase !== 'stored' || !Array.isArray(task.confirmedPartChecksums) ||
      task.confirmedPartChecksums.length !== task.totalChunks || !task.confirmedPartChecksums.every(isChunkSha256)) return null;
  return Object.fromEntries(task.confirmedPartChecksums.map((hash, index) => [index,hash]));
}
export function pendingStagedResponse() {
  return Response.json({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
    error: '未取得目标写入的回执，请保留原任务并核对，勿重新发送。' }, { status: 409 });
}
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
