// @ts-check
/** @typedef {{day:string,subject:string,legacy:number,limit:number}} RoomQuota */
/** @typedef {{code:string,senderToken:string,createdAt:number,expiresAt:number,reuseCutoff:number}} NewRoom */
/** @typedef {{success?:boolean,meta?:{changes?:number},results?:unknown[]}} QuotaReceipt */
/** @typedef {{bind:(...args:(string|number)[]) => QuotaStatement,first:()=>Promise<unknown>,run:()=>Promise<QuotaReceipt>}} QuotaStatement */
/** @typedef {{prepare:(sql:string)=>QuotaStatement,batch:(statements:QuotaStatement[])=>Promise<QuotaReceipt[]>}} RoomQuotaDB */

/**
 * Only the legacy day's known tally is imported. It cannot reconstruct every
 * historical room, and the new counter does not mirror new writes into KV.
 * @param {{img_url?:{get:(key:string)=>Promise<unknown>}}} env
 * @param {{ip:string,now:number,limit:number}} input
 * @returns {Promise<RoomQuota>}
 */
export async function prepareRoomQuota(env, { ip, now, limit }) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (!Number.isSafeInteger(limit) || limit <= 0 || !env.img_url?.get) throw Error('AirDrop quota unavailable');
  const raw = await env.img_url.get(`airdrop:count:${ip}:${day}`);
  const legacy = raw === null ? 0 : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(legacy) || legacy < 0) throw Error('AirDrop quota unavailable');
  // Day-specific pseudonym: does not store plaintext IP, but not anonymous.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(`airdrop-room:\u0000${day}\u0000${ip}`)));
  const subject = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return {day,subject,legacy,limit};
}

/**
 * Preserve the old short-circuit before the existing expired-room cleanup.
 * This is not an admission. The final transactional test remains mandatory.
 * Only a known exhausted count imports the old floor here; an allowed
 * attempt imports it within the room transaction below.
 * @param {RoomQuotaDB} db @param {RoomQuota} q @returns {Promise<boolean>}
 */
export async function preflightRoomQuota(db,q) {
  const {day,subject,legacy,limit}=q;
  const row=await db.prepare(`SELECT MAX(legacy_floor,?)+created AS used
    FROM airdrop_room_daily WHERE quota_day=? AND subject=?`).bind(legacy,day,subject).first();
  const used=row===null?legacy:(row && typeof row==='object' && 'used' in row ? row.used : undefined);
  if (typeof used!=='number'||!Number.isSafeInteger(used)||used<legacy) throw Error('AirDrop quota unavailable');
  if (used<limit) return true;
  if (legacy>0) {
    const result=await db.prepare(`INSERT INTO airdrop_room_daily(quota_day,subject,legacy_floor,created)
      VALUES(?,?,?,0) ON CONFLICT(quota_day,subject) DO UPDATE SET legacy_floor=excluded.legacy_floor
      WHERE airdrop_room_daily.legacy_floor<excluded.legacy_floor`).bind(day,subject,legacy).run();
    const changes=result?.meta?.changes;
    if(result?.success!==true||!Number.isSafeInteger(changes)||changes<0||changes>33) throw Error('AirDrop quota unavailable');
  }
  return false;
}

/**
 * Both the new room and its quota debit are committed in one D1 batch.
 * The second write depends on the first room mutation and its exact identity;
 * it is not a separate read-then-increment or refundable reservation.
 * @param {RoomQuotaDB} db @param {RoomQuota} q @param {NewRoom} room
 * @returns {Promise<'created'|'limited'|'collision'|'unknown'|'ambiguous'>}
 */
export async function commitRoomWithQuota(db, q, room) {
  if (typeof db?.batch !== 'function') return 'unknown';
  const {day,subject,legacy,limit} = q;
  const {code,senderToken,createdAt,expiresAt,reuseCutoff} = room;
  const availableCode = `NOT EXISTS (SELECT 1 FROM airdrop_sessions WHERE code=? AND (
    expires_at >= ? OR status NOT IN ('done', 'failed', 'cancelled', 'expired')))`;
  let receipts;
  try {
    receipts = await db.batch([
      // Persist a nondecreasing old floor even when the new room is denied.
      db.prepare(`INSERT INTO airdrop_room_daily(quota_day,subject,legacy_floor,created)
        SELECT ?,?,?,0 WHERE ? > 0
        ON CONFLICT(quota_day,subject) DO UPDATE SET legacy_floor=excluded.legacy_floor
        WHERE airdrop_room_daily.legacy_floor < excluded.legacy_floor`).bind(day,subject,legacy,legacy),
      db.prepare(`INSERT OR REPLACE INTO airdrop_sessions
        (code,status,sender_token,receiver_token,progress,files_json,created_at,expires_at)
        SELECT ?,'waiting',?,NULL,0,'[]',?,?
        WHERE ${availableCode} AND COALESCE((SELECT legacy_floor+created
          FROM airdrop_room_daily WHERE quota_day=? AND subject=?),0) < ?`)
        .bind(code,senderToken,createdAt,expiresAt,code,reuseCutoff,day,subject,limit),
      // SQLite changes() here is the immediately preceding room mutation.
      // The exact fresh token and timestamps also prevent charging a collision.
      db.prepare(`INSERT INTO airdrop_room_daily(quota_day,subject,legacy_floor,created)
        SELECT ?,?,?,1 WHERE changes()=1 AND EXISTS(SELECT 1 FROM airdrop_sessions
          WHERE code=? AND sender_token=? AND created_at=? AND expires_at=? AND status='waiting')
        ON CONFLICT(quota_day,subject) DO UPDATE SET created=airdrop_room_daily.created+1
        `).bind(day,subject,legacy,code,senderToken,createdAt,expiresAt),
      db.prepare(`SELECT changes() AS charged, COALESCE((SELECT legacy_floor+created FROM airdrop_room_daily
          WHERE quota_day=? AND subject=?),0) AS used,
        COALESCE((SELECT created FROM airdrop_room_daily WHERE quota_day=? AND subject=?),0) AS created,
        EXISTS(SELECT 1 FROM airdrop_sessions WHERE code=? AND sender_token=?
          AND created_at=? AND expires_at=? AND status='waiting') AS exact_room,
        NOT (${availableCode}) AS occupied`)
        .bind(day,subject,day,subject,code,senderToken,createdAt,expiresAt,code,reuseCutoff),
    ]);
  } catch {
    // The commit might have occurred even if D1 rejected the response.
    // Never attempt another code here; the caller may read the exact receipt.
    return 'ambiguous';
  }
  if (!Array.isArray(receipts) || receipts.length!==4 || !receipts.every(r=>r?.success===true)) return 'unknown';
  const [seed,insert,charge,read] = receipts;
  const [row] = Array.isArray(read.results) ? read.results : [];
  const r = /** @type {{used?:number,created?:number,exact_room?:number,occupied?:number,charged?:number}|null} */ (row);
  /** @param {unknown} value @returns {value is number} */
  const validCount = value => typeof value==='number' && Number.isSafeInteger(value) && value >= 0;
  const seedChanges = seed.meta?.changes, insertChanges = insert.meta?.changes, chargeChanges = charge.meta?.changes;
  // Native D1 meta.changes includes the bounded old-row pruning trigger;
  // SQLite changes() counts just the preceding ledger mutation. Require
  // both receipts, allowing only the documented maximum 32 pruned rows.
  if (!validCount(seedChanges) || seedChanges>33 || ![0,1].includes(insertChanges) ||
      !validCount(chargeChanges) || read.results?.length!==1 || !r ||
      ![0,1].includes(r.charged) || chargeChanges<r.charged || chargeChanges>(r.charged ? 33 : 0) ||
      !validCount(r.used) || !validCount(r.created) || r.created>r.used ||
      ![0,1].includes(r.exact_room) || ![0,1].includes(r.occupied)) return 'unknown';
  if (insertChanges===1 && r.charged===1 && r.exact_room===1 &&
      r.created>=1 && r.used>=legacy+1 && r.used<=limit) return 'created';
  if (insertChanges===0 && r.charged===0 && r.exact_room===0) {
    if (r.used>=limit) return 'limited';
    if (r.occupied===1) return 'collision';
  }
  return 'unknown';
}

/**
 * Reconcile only a lost transactional reply, using this request's exact
 * freshly generated room identity and the persisted authoritative ledger.
 * No inferred success from a missing row, stale KV or another room.
 * @param {RoomQuotaDB} db @param {RoomQuota} q @param {NewRoom} room
 * @returns {Promise<boolean>}
 */
export async function hasCommittedRoomReceipt(db, q, room) {
  const {day,subject,legacy} = q;
  const {code,senderToken,createdAt,expiresAt} = room;
  const raw = await db.prepare(`SELECT r.sender_token,r.created_at,r.expires_at,r.status,
      q.legacy_floor,q.created
    FROM airdrop_sessions r JOIN airdrop_room_daily q ON q.quota_day=? AND q.subject=?
    WHERE r.code=? AND r.sender_token=? AND r.created_at=? AND r.expires_at=?`)
    .bind(day,subject,code,senderToken,createdAt,expiresAt).first();
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return false;
  const row=/** @type {Record<string,unknown>} */ (raw);
  if (row.sender_token!==senderToken || row.created_at!==createdAt ||
      row.expires_at!==expiresAt || row.status!=='waiting' || expiresAt<=Date.now()) return false;
  // A later request can raise the legacy floor or create another room. A
  // positive count (and the exact room) proves this transaction, rather than
  // requiring the current count to still equal this request's old limit.
  return typeof row.legacy_floor==='number' && Number.isSafeInteger(row.legacy_floor) &&
    row.legacy_floor>=legacy && typeof row.created==='number' && Number.isSafeInteger(row.created) && row.created>=1;
}
