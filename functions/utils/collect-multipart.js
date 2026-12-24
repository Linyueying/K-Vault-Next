// @ts-check
import {
  LIVE, NOW, boundedBody, fail, json, matchesOwner, random, reserveSubmission,
  statement, submissionHeaders, submissionKey,
} from './collect-shared.js';
import { changedCount } from './d1-result.js';
import { COLLECT_TG_PART_BYTES, checkIntakePrivacy, collectPartName, collectTelegramEnv, deleteCollectMessages, sendCollectPart } from './collect-telegram-storage.js';

// Provider scope and parts remain tied to their own intake link; old R2 links have no Telegram identity.
/** @typedef {{backend:string, telegram_bot_id:string|null, telegram_chat_id:string|null}} CollectSource */
/** @typedef {CollectSource & {id:string,max_file_bytes:number}} MultipartLink */
/** Constructed only after checking part order, exact lengths, provider receipts and channel identity.
 * @typedef {{fileName:string, fileSize:number, storageType:'telegram', mime:'application/octet-stream', telegramChunked:true,
 *   telegramChunkSize:number, telegramChunks:{i:number,size:number,fileId:string,msgId:number}[],
 *   telegramFileId:string, telegramMessageId:number, telegramChatId:string,
 *   collectTelegram:{botId:string,chatId:string}}} CollectTelegramManifest */
/** SQL LEFT JOIN can yield null operation fields for non-multipart entries.
 * @typedef {CollectSource & import('./collect-shared.js').CollectEntryRow & {
 *   name:string, object_key:string, state:string, upload_id:string|null, op_token:string|null,
 *   lease_until:number|null, init_attempts:number|null, complete_attempts:number|null}} MultipartEntry */
/** A rejected/unknown send has no locator; an orphan may identify a message but never a file.
 * @typedef {import('./collect-telegram-storage.js').CollectPartResult} PartOutcome */
/** @typedef {Extract<PartOutcome,{kind:'receipt'}> | (Extract<PartOutcome,{kind:'orphan'}> & {fileId?:never})
 *   | (Exclude<PartOutcome,{kind:'receipt'|'orphan'}> & {messageId?:never,fileId?:never})} RecordedPart */

export const PART_BYTES = 8 * 1024 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_LINK_BYTES = 2 * MAX_FILE_BYTES;
const ATTEMPTS = 6;
const LEASE_MS = 3 * 60 * 1000;
const IDLE_MS = 60 * 60 * 1000;
const RECEIVED = new Set(['received','accepted','discard','rejected']);
const LIVE_ENTRY = "EXISTS (SELECT 1 FROM collect_links l WHERE l.id=e.link_id AND "+LIVE+")";
const ACTIVE_PART = "EXISTS (SELECT 1 FROM collect_multipart_parts p WHERE p.entry_id=e.id AND p.lease_until>"+NOW+")";
const NO_ACTIVE_OP = "EXISTS (SELECT 1 FROM collect_multipart m WHERE m.entry_id=e.id AND m.lease_until<="+NOW+")";
let inflightBytes=0,inflightTelegram=0,inflightParts=0;

function receipt() { return json({received:true},201); }
function paused() { fail(409,'此操作仍在处理、上传已关闭，或需要重新选择文件。'); }
function bucketOps(bucket) {
  if (!bucket.createMultipartUpload || !bucket.resumeMultipartUpload) fail(503,'R2 暂不支持分片上传。');
}
/** @param {Pick<CollectSource,'backend'>} entry */
function partBytesFor(entry) { return entry.backend==='telegram'?COLLECT_TG_PART_BYTES:PART_BYTES; }
/** @param {Pick<CollectSource,'telegram_bot_id'|'telegram_chat_id'>} row */
function providerIdentity(row) { return {botId:row.telegram_bot_id,chatId:row.telegram_chat_id}; }
function receivedPartsPredicate() { return "(etag IS NOT NULL OR telegram_status='receipt')"; }
/** @param {Pick<MultipartLink,'id'>} link @param {string} key @returns {Promise<MultipartEntry|null>} */
function entryFor(env,link,key) {
  return statement(env,
    'SELECT e.*,l.backend,l.telegram_bot_id,l.telegram_chat_id,m.upload_id,m.op_token,m.lease_until,m.init_attempts,m.complete_attempts FROM collect_entries e JOIN collect_links l ON l.id=e.link_id LEFT JOIN collect_multipart m ON m.entry_id=e.id WHERE e.link_id=? AND e.retry_key=?',
    link.id,key).first();
}
/** @param {MultipartEntry} entry @returns {Promise<Response>} */
async function summary(env,entry) {
  /** @type {{results:Array<{number:number,etag:string|null,telegram_status:string|null}>}} */
  const parts=await statement(env,'SELECT number,etag,telegram_status FROM collect_multipart_parts WHERE entry_id=? ORDER BY number',entry.id).all();
  // Resume confirmed parts, but do not duplicate an uncertain provider write.
  if(parts.results.some(p=>['unknown','orphan'].includes(p.telegram_status)))
    fail(409,'Telegram 未确认某片的存储结果。请联系收件人清理，不会重复发送。');
  const partBytes=partBytesFor(entry);
  return json({partBytes,totalParts:Math.ceil(entry.bytes/partBytes),uploadedParts:parts.results.filter(p=>p.etag||p.telegram_status==='receipt').map(p=>p.number),received:false});
}
/** @param {MultipartEntry} entry @param {string} token @param {'init_attempts'|'complete_attempts'} attemptName @param {string} state */
function operationClaim(env,entry,token,attemptName,state) {
  // The interpolated column is selected only by this module.
  return statement(env,
    "UPDATE collect_multipart SET op_token=?,lease_until="+NOW+"+?,touched_at="+NOW+","+attemptName+"="+attemptName+"+1 WHERE entry_id=? AND lease_until<="+NOW+" AND "+attemptName+"=? AND "+attemptName+"<? AND EXISTS(SELECT 1 FROM collect_entries e WHERE e.id=entry_id AND e.state=? AND "+LIVE_ENTRY+" AND NOT "+ACTIVE_PART+")",
    token,LEASE_MS,entry.id,entry[attemptName],ATTEMPTS,state).run();
}
async function clearLease(env,entry,token) {
  await statement(env,"UPDATE collect_multipart SET op_token=NULL,lease_until=0,touched_at="+NOW+" WHERE entry_id=? AND op_token=?",entry,token).run();
}
async function abortProvider(bucket,key,uploadId) {
  try { await bucket.resumeMultipartUpload(key,uploadId).abort(); }
  catch(error) {
    // R2's Workers binding includes its documented error code in parentheses.
    if (!/\(10024\)$/.test(String(error?.message||'').trim())) throw error;
  }
}
async function init(env,bucket,link,request) {
  const {key,name,size}=submissionHeaders(request,Math.min(link.max_file_bytes,MAX_FILE_BYTES));
  let entry=await entryFor(env,link,key);
  if (!entry) {
    const fresh=random(16),objectKey='__kvault_internal/collect-v1/'+random(32);
    await env.DB.batch([
      reserveSubmission(env,{entry:fresh,key,name,size,objectKey,link:link.id,state:link.backend==='telegram'?'mp_open':'mp_init'}),
      statement(env,"INSERT INTO collect_multipart(entry_id,touched_at) SELECT id,"+NOW+" FROM collect_entries WHERE id=? AND state IN ('mp_init','mp_open')",fresh),
    ]);
    entry=await entryFor(env,link,key);
  }
  if (!entry || entry.name!==name || entry.bytes!==size) paused();
  if (RECEIVED.has(entry.state)) return receipt();
  if (entry.state==='mp_open' || entry.state==='mp_complete') return summary(env,entry);
  if (entry.state!=='mp_init') paused();
  const token=random(16);
  if (!changedCount(await operationClaim(env,entry,token,'init_attempts','mp_init'))) paused();
  let uploadId,objectKey=entry.object_key;
  try {
    // Re-init after a lost receipt uses a different key. Unknown orphaned
    // multipart sessions never complete and the bucket lifecycle aborts them.
    if (entry.init_attempts>0) {
      objectKey='__kvault_internal/collect-v1/'+random(32);
      const replaced=await statement(env,"UPDATE collect_entries AS e SET object_key=? WHERE id=? AND state='mp_init' AND "+LIVE_ENTRY+" AND EXISTS(SELECT 1 FROM collect_multipart m WHERE m.entry_id=e.id AND m.op_token=?)",objectKey,entry.id,token).run();
      if (!changedCount(replaced)) paused();
    }
    if (await bucket.head(objectKey)) {
      await statement(env,"UPDATE collect_entries SET state='collision' WHERE id=? AND state='mp_init' AND EXISTS(SELECT 1 FROM collect_multipart WHERE entry_id=? AND op_token=?)",entry.id,entry.id,token).run();
      fail(503,'收件存储暂不可用，请重新选择文件。');
    }
    const upload=await bucket.createMultipartUpload(objectKey,{customMetadata:{entry:entry.id},httpMetadata:{contentType:'application/octet-stream',contentDisposition:'attachment'}});
    uploadId=upload?.uploadId;
    if (typeof uploadId!=='string' || !uploadId) fail(503,'无法确认分片会话，请同批重试。');
    // Store the upload ID and make it usable in a single transaction. The
    // guard also prevents revoked entries from getting reopened.
    const [stored,opened]=await env.DB.batch([
      statement(env,"UPDATE collect_multipart SET upload_id=?,op_token=NULL,lease_until=0,touched_at="+NOW+" WHERE entry_id=? AND op_token=? AND EXISTS(SELECT 1 FROM collect_entries e WHERE e.id=entry_id AND e.state='mp_init' AND "+LIVE_ENTRY+")",uploadId,entry.id,token),
      statement(env,"UPDATE collect_entries SET state='mp_open' WHERE id=? AND state='mp_init' AND changes()=1",entry.id),
    ]);
    if (!changedCount(stored) || !changedCount(opened)) {
      await abortProvider(bucket,objectKey,uploadId);
      paused();
    }
    return summary(env,entry);
  } catch (error) {
    // If D1 threw after committing, we must not abort the durable upload ID.
    // Unrecorded create attempts are isolated under their own object key.
    await clearLease(env,entry.id,token);
    throw error;
  }
}
async function digest(bytes) {
  const raw=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(raw,b=>b.toString(16).padStart(2,'0')).join('');
}
/** @param {number} seconds @returns {Response} */
function tgCooldown(seconds) {
  const response=json({error:'Telegram 暂时限流，稍后会继续同一分片。'},429);
  response.headers.set('Retry-After',String(seconds));
  return response;
}
async function telegramPart(env,scoped,entry,number,attempt,bytes) {
  const identity=providerIdentity(entry);
  if(!await checkIntakePrivacy(scoped,identity)) fail(503,'Telegram 收件频道目前不满足私有要求。');
  // The next transition is irreversible: after 'sending', even on timeout
  // or function termination, a second send of this fragment is not allowed.
  const started=await statement(env,"UPDATE collect_multipart_parts SET telegram_status='sending',telegram_sent_at="+NOW+",lease_until="+NOW+"+180000"+
    " WHERE entry_id=? AND number=? AND attempt=? AND (telegram_status IS NULL OR telegram_status='retry') AND EXISTS(SELECT 1 FROM collect_entries e WHERE e.id=entry_id AND e.state='mp_open' AND "+LIVE_ENTRY+")",
    entry.id,number,attempt).run();
  if(!changedCount(started))paused();
  /** @type {RecordedPart} */
  const result=await sendCollectPart(scoped,entry.id,number,bytes);
  const status={receipt:'receipt',rate:'retry',rejected:'retry',orphan:'orphan',unknown:'unknown'}[result.kind];
  const recorded=await statement(env,"UPDATE collect_multipart_parts SET telegram_status=?, telegram_message_id=?, telegram_file_id=? WHERE entry_id=? AND number=? AND attempt=? AND telegram_status='sending'",
    status,result.messageId??null,result.fileId??null,entry.id,number,attempt).run();
  if(!changedCount(recorded))fail(409,'无法确认分片存储，需管理员检查。');
  if(result.kind==='rate'){
    await statement(env,"INSERT INTO telegram_upload_cooldowns(chat_id,until_ms) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)",entry.telegram_chat_id,Date.now()+result.retryAfter*1000).run();
    return tgCooldown(result.retryAfter);
  }
  if(result.kind==='rejected')fail(422,'Telegram 拒绝了分片，管理员需检查 Bot 权限。');
  if(result.kind!=='receipt')fail(409,'Telegram 没有给出可验证的收件回执。此分片不会重发，请联系收件人。');
  const live=await statement(env,"SELECT 1 AS ok FROM collect_entries e WHERE e.id=? AND e.state='mp_open' AND "+LIVE_ENTRY,entry.id).first();
  if(!live)paused();
  return json({uploaded:true});
}
async function drainTelegram(env,scoped,id) {
  const found=await statement(env,"SELECT number,telegram_message_id FROM collect_multipart_parts WHERE entry_id=? AND telegram_message_id IS NOT NULL AND telegram_status IN ('receipt','orphan') AND telegram_cleanup_after<="+NOW+" ORDER BY telegram_cleanup_after,number LIMIT 4",id).all();
  const ids=found.results.map(p=>p.telegram_message_id);
  if(ids.length){
    const result=await deleteCollectMessages(scoped,ids,4);
    const pending=new Set(result.pendingMessageIds||ids);
    const removed=JSON.stringify(ids.filter(id=>!pending.has(id)));
    await statement(env,"UPDATE collect_multipart_parts SET telegram_status=CASE WHEN telegram_message_id IN(SELECT value FROM json_each(?)) THEN 'cleaned' ELSE telegram_status END,telegram_cleanup_after="+NOW+"+60000 WHERE entry_id=? AND telegram_message_id IN(SELECT value FROM json_each(?))",removed,id,JSON.stringify(ids)).run();
  }
  // Unknown (or killed while 'sending') messages remain accountable. A
  // confirmed manual cleanup is separate from machine-confirmed deletion.
  const left=await statement(env,"SELECT 1 AS pending FROM collect_multipart_parts WHERE entry_id=? AND telegram_status IN ('receipt','orphan','unknown','sending') LIMIT 1",id).first();
  return !left;
}
/** @param {Pick<MultipartEntry,'id'|'bytes'|'name'|'telegram_bot_id'|'telegram_chat_id'>} entry
 * @returns {Promise<CollectTelegramManifest>} */
export async function collectTelegramManifest(env,entry) {
  /** @type {{results:Array<{number:number,bytes:number,telegram_message_id:number|null,telegram_file_id:string|null}>}} */
  const rows=await statement(env,"SELECT number,bytes,telegram_message_id,telegram_file_id FROM collect_multipart_parts WHERE entry_id=? AND telegram_status='receipt' ORDER BY number",entry.id).all();
  const chunks=rows.results.map((r,i)=>({i,size:r.bytes,fileId:r.telegram_file_id,msgId:r.telegram_message_id}));
  if(chunks.length!==Math.ceil(entry.bytes/COLLECT_TG_PART_BYTES)||
     chunks.some((chunk,i)=>rows.results[i].number!==i+1 || !chunk.fileId || !chunk.msgId ||
       chunk.size!==Math.min(COLLECT_TG_PART_BYTES,entry.bytes-i*COLLECT_TG_PART_BYTES))) fail(503,'收件分片清单不完整。');
  const collectTelegram=providerIdentity(entry);
  if(!collectTelegramEnv(env,collectTelegram))fail(503,'请还原收件 Telegram Bot 与频道配置。');
  return {fileName:entry.name,fileSize:entry.bytes,storageType:'telegram',mime:'application/octet-stream',
    telegramChunked:true,telegramChunkSize:COLLECT_TG_PART_BYTES,telegramChunks:chunks,
    telegramFileId:chunks[0].fileId,telegramMessageId:chunks[0].msgId,telegramChatId:collectTelegram.chatId,collectTelegram};
}
/** @param {string} entry @returns {Promise<Array<{name:string,status:'receipt'|'orphan'|'unknown'|'sending'}>>} */
export async function telegramCleanupRecords(env,entry) {
  const rows=await statement(env,"SELECT number,telegram_status FROM collect_multipart_parts WHERE entry_id=? AND telegram_status IN ('receipt','orphan','unknown','sending') ORDER BY number",entry).all();
  return rows.results.map(r=>({name:collectPartName(entry,r.number),status:r.telegram_status}));
}
/** @param {MultipartEntry} entry @param {Request} request @param {URL} url @returns {Promise<Response>} */
async function part(env,storage,entry,request,url) {
  const isTG=entry.backend==='telegram',partBytes=partBytesFor(entry);
  if (entry.state!=='mp_open' || (!isTG && !entry.upload_id)) paused();
  const raw=url.searchParams.get('number')||'',number=Number(raw);
  if (!/^[1-9][0-9]{0,2}$/.test(raw) || number>Math.ceil(entry.bytes/partBytes)) fail(400,'分片编号无效。');
  const length=Math.min(partBytes,entry.bytes-(number-1)*partBytes);
  if (request.headers.get('Content-Type')?.toLowerCase()!=='application/octet-stream') fail(415,'需要原始分片内容。');
  const declared=request.headers.get('Content-Length');
  if (declared!==null && Number(declared)!==length) fail(400,'分片长度不符。');
  if (inflightParts>=4 || inflightBytes+length>24*1024*1024 || (isTG && inflightTelegram>0)) fail(429,'收件繁忙，请稍后重试。');
  if (isTG) {
    const rate=await statement(env,'SELECT until_ms FROM telegram_upload_cooldowns WHERE chat_id=?',entry.telegram_chat_id).first();
    if (rate?.until_ms>Date.now()) return tgCooldown(Math.ceil((rate.until_ms-Date.now())/1000));
  }
  if (inflightParts>=4 || inflightBytes+length>24*1024*1024 || (isTG && inflightTelegram>0)) fail(429,'收件繁忙，请稍后重试。');
  inflightBytes+=length; inflightParts++;
  if(isTG)inflightTelegram++;
  try {
    // Each claim receives a new physical part number. A stale R2 operation
    // cannot overwrite the provider ID recorded by a newer successful claim.
    const row=await statement(env,
      "INSERT INTO collect_multipart_parts(entry_id,number,attempt,bytes,lease_until) SELECT e.id,?,1,?,"+NOW+"+? FROM collect_entries e WHERE e.id=? AND e.state='mp_open' AND "+LIVE_ENTRY+
      " ON CONFLICT(entry_id,number) DO UPDATE SET attempt=attempt+1,lease_until=excluded.lease_until WHERE etag IS NULL AND (telegram_status IS NULL OR telegram_status='retry') AND lease_until<="+NOW+" AND attempt<? RETURNING attempt",
      number,length,LEASE_MS,entry.id,ATTEMPTS).first();
    if (!row) {
      // Do not read duplicate bodies once committed; the first confirmed
      // bytes are immutable. Init lists these parts for honest clients.
      const saved=await statement(env,'SELECT etag,telegram_status FROM collect_multipart_parts WHERE entry_id=? AND number=?',entry.id,number).first();
      if (saved?.etag || saved?.telegram_status==='receipt') return json({uploaded:true});
      if (isTG && ['sending','unknown','orphan'].includes(saved?.telegram_status)) fail(409,'Telegram 正在确认此分片，或需要由收件人检查该分片；不会重复发送。');
      paused();
    }
    const attempt=row.attempt,physical=(number-1)*ATTEMPTS+attempt;
    try {
      const bytes=await boundedBody(request,length,true,120000,{preferNativeExact:isTG || entry.backend==='r2'});
      const sha256=await digest(bytes);
      // Before any R2 write, pin the digest; a retry must carry the same bytes.
      const pinned=await statement(env,"UPDATE collect_multipart_parts SET sha256=? WHERE entry_id=? AND number=? AND attempt=? AND etag IS NULL AND (sha256 IS NULL OR sha256=?) AND EXISTS(SELECT 1 FROM collect_entries e WHERE e.id=entry_id AND e.state='mp_open' AND "+LIVE_ENTRY+")",sha256,entry.id,number,attempt,sha256).run();
      if (!changedCount(pinned)) paused();
      if(isTG) return await telegramPart(env,storage,entry,number,attempt,bytes);
      const rsp=await storage.resumeMultipartUpload(entry.object_key,entry.upload_id).uploadPart(physical,bytes);
      if (rsp?.partNumber!==physical || typeof rsp.etag!=='string' || !rsp.etag) fail(503,'未确认收到分片，请同批重试。');
      const result=await statement(env,"UPDATE collect_multipart_parts SET etag=? WHERE entry_id=? AND number=? AND attempt=? AND etag IS NULL AND EXISTS(SELECT 1 FROM collect_entries e WHERE e.id=entry_id AND e.state='mp_open' AND "+LIVE_ENTRY+")",rsp.etag,entry.id,number,attempt).run();
      if (!changedCount(result)) paused();
      return json({uploaded:true});
    } finally {
      await env.DB.batch([
        statement(env,"UPDATE collect_multipart_parts SET lease_until=0 WHERE entry_id=? AND number=? AND attempt=?",entry.id,number,attempt),
        statement(env,"UPDATE collect_multipart SET touched_at="+NOW+" WHERE entry_id=?",entry.id),
      ]);
    }
  } finally { inflightBytes-=length; inflightParts--; if(isTG)inflightTelegram--; }
}
/** @param {MultipartEntry} entry @returns {Promise<Response>} */
async function complete(env,storage,entry) {
  if (RECEIVED.has(entry.state)) return receipt();
  if ((entry.backend!=='telegram' && !entry.upload_id) || !['mp_open','mp_complete'].includes(entry.state)) paused();
  const rows=await statement(env,'SELECT number,attempt,bytes,etag FROM collect_multipart_parts WHERE entry_id=? AND '+receivedPartsPredicate()+' ORDER BY number',entry.id).all();
  const partBytes=partBytesFor(entry),count=Math.ceil(entry.bytes/partBytes);
  if (rows.results.length!==count || rows.results.some((p,i)=>p.number!==i+1 || p.bytes!==Math.min(partBytes,entry.bytes-i*partBytes))) fail(409,'尚有分片未上传。');
  if(entry.backend==='telegram') {
    // All receipts were written by the proxy from provider acknowledgments.
    // No provider write is needed now; access/revoke is rechecked atomically.
    const updated=await statement(env,"UPDATE collect_entries AS e SET state='received' WHERE id=? AND state='mp_open' AND "+LIVE_ENTRY+
      " AND NOT "+ACTIVE_PART+" AND (SELECT count(*) FROM collect_multipart_parts p WHERE p.entry_id=e.id AND p.telegram_status='receipt')=?",entry.id,count).run();
    if(!changedCount(updated)){
      const latest=await statement(env,'SELECT state FROM collect_entries WHERE id=?',entry.id).first();
      if(!RECEIVED.has(latest?.state))paused();
    }
    return receipt();
  }
  const bucket=storage,token=random(16);
  if (!changedCount(await operationClaim(env,entry,token,'complete_attempts',entry.state))) paused();
  let release=true;
  try {
    const started=await statement(env,"UPDATE collect_entries AS e SET state='mp_complete' WHERE id=? AND state IN ('mp_open','mp_complete') AND "+LIVE_ENTRY+" AND NOT "+ACTIVE_PART+" AND EXISTS(SELECT 1 FROM collect_multipart m WHERE m.entry_id=e.id AND m.op_token=?)",entry.id,token).run();
    if (!changedCount(started)) paused();
    let object=await bucket.head(entry.object_key);
    if (object && !matchesOwner(object,entry)) fail(503,'无法确认已完成文件的归属。');
    if (!object) {
      const parts=rows.results.map(p=>({partNumber:(p.number-1)*ATTEMPTS+p.attempt,etag:p.etag}));
      try { object=await bucket.resumeMultipartUpload(entry.object_key,entry.upload_id).complete(parts); }
      catch (error) {
        release=false;
        // complete() may succeed even after the caller loses its response.
        // Treat only a verified, materialized payload as successful.
        object=await bucket.head(entry.object_key);
        if (!matchesOwner(object,entry)) throw error;
        release=true;
      }
    }
    if (!matchesOwner(object,entry) || typeof object.etag!=='string' || !object.etag) fail(503,'无法确认已完成文件的归属。');
    const finalized=await statement(env,"UPDATE collect_entries AS e SET state='received',r2_etag=? WHERE id=? AND state='mp_complete' AND "+LIVE_ENTRY+" AND EXISTS(SELECT 1 FROM collect_multipart m WHERE m.entry_id=e.id AND m.op_token=?)",object.etag,entry.id,token).run();
    if (!changedCount(finalized)) {
      // A revoke that raced the provider completion must never surface a
      // submission. The ownership-checked cleanup handles the finished object.
      await statement(env,"UPDATE collect_entries SET state='mp_cleanup',cleanup_after=0 WHERE id=? AND state='mp_complete' AND EXISTS(SELECT 1 FROM collect_multipart WHERE entry_id=? AND op_token=?)",entry.id,entry.id,token).run();
      paused();
    }
    return receipt();
  } finally { if (release) await clearLease(env,entry.id,token); }
}
async function markCleanup(env,entry,automatic=false) {
  const idleOrClosed=" AND (NOT "+LIVE_ENTRY+" OR EXISTS(SELECT 1 FROM collect_multipart m WHERE m.entry_id=e.id AND m.touched_at<"+NOW+"-?))";
  const query="UPDATE collect_entries AS e SET state='mp_cleanup',cleanup_after=0 WHERE id=? AND state IN ('mp_init','mp_open','mp_complete') AND "+NO_ACTIVE_OP+" AND NOT "+ACTIVE_PART;
  return changedCount(await statement(env,query+(automatic?idleOrClosed:''),entry,...(automatic?[IDLE_MS]:[])).run());
}
async function drain(env,storage,entry) {
  // Cleanup never looks up or trusts user-supplied object keys. Once this
  // state is set no new part or complete can start.
  const row=await statement(env,"SELECT e.id,e.bytes,e.object_key,e.r2_etag,m.upload_id,l.backend,l.telegram_bot_id,l.telegram_chat_id FROM collect_entries e JOIN collect_multipart m ON m.entry_id=e.id JOIN collect_links l ON l.id=e.link_id WHERE e.id=? AND e.state IN ('mp_cleanup','tg_discard')",entry).first();
  if (!row) return false;
  if(row.backend==='telegram') {
    const scoped=storage || collectTelegramEnv(env,providerIdentity(row));
    if(!scoped || !await drainTelegram(env,scoped,row.id))return false;
  } else {
    const bucket=typeof storage==='function'?await storage():storage;
    if(!bucket)return false;
    if (row.upload_id) await abortProvider(bucket,row.object_key,row.upload_id);
    const object=await bucket.head(row.object_key);
    if (object && !matchesOwner(object,row)) return false;
    if (object) await bucket.delete(row.object_key);
  }
  await env.DB.batch([
    statement(env,"UPDATE collect_entries SET state=CASE WHEN state='tg_discard' THEN 'rejected' ELSE 'failed' END WHERE id=? AND state IN ('mp_cleanup','tg_discard')",row.id),
    statement(env,'DELETE FROM collect_multipart_parts WHERE entry_id=?',row.id),
  ]);
  return true;
}
export async function cleanupMultipart(env,verifiedBucket) {
  // Keep worst-case D1 queries comfortably under the free invocation limit.
  const rows=await statement(env,"SELECT e.id,e.state,l.backend FROM collect_entries e JOIN collect_multipart m ON m.entry_id=e.id JOIN collect_links l ON l.id=e.link_id WHERE e.cleanup_after<="+NOW+" AND ((e.state IN ('mp_cleanup','tg_discard')) OR (e.state IN ('mp_init','mp_open','mp_complete') AND (m.touched_at<"+NOW+"-? OR NOT "+LIVE_ENTRY+") AND "+NO_ACTIVE_OP+" AND NOT "+ACTIVE_PART+")) ORDER BY e.cleanup_after,m.touched_at,e.id LIMIT 2",IDLE_MS).all();
  let cleaned=0;
  for (const row of rows.results) {
    if (!['mp_cleanup','tg_discard'].includes(row.state) && !await markCleanup(env,row.id,true)) continue;
    let ok=false; try { ok=await drain(env,row.backend==='telegram'?null:verifiedBucket,row.id); } catch {}
    if (ok) cleaned++;
    else await statement(env,"UPDATE collect_entries SET cleanup_after="+NOW+"+60000 WHERE id=? AND state IN ('mp_cleanup','tg_discard')",row.id).run();
  }
  return {examined:rows.results.length,cleaned};
}
export async function stopTelegramIntake(env,entry,rejectReceived) {
  const expected=rejectReceived?"e.state IN ('received','tg_discard')":"e.state IN ('mp_init','mp_open','mp_complete','mp_cleanup')";
  const target=rejectReceived?'tg_discard':'mp_cleanup';
  const changed=await statement(env,"UPDATE collect_entries AS e SET state=?,cleanup_after=0 WHERE id=? AND "+expected+
    " AND EXISTS(SELECT 1 FROM collect_links l WHERE l.id=e.link_id AND l.backend='telegram') AND "+NO_ACTIVE_OP+" AND NOT "+ACTIVE_PART,target,entry).run();
  if(!changedCount(changed))fail(409,'收件状态已变化，或还有分片在传输中。');
}
export async function attestTelegramCleanup(env,entry) {
  const [claimed]=await env.DB.batch([
    statement(env,"UPDATE collect_entries AS e SET state=CASE WHEN state='tg_discard' THEN 'rejected' ELSE 'failed' END WHERE id=? AND state IN ('mp_cleanup','tg_discard') AND EXISTS(SELECT 1 FROM collect_links l WHERE l.id=e.link_id AND l.backend='telegram') AND "+NO_ACTIVE_OP+" AND NOT "+ACTIVE_PART+" AND NOT EXISTS(SELECT 1 FROM collect_multipart_parts p WHERE p.entry_id=e.id AND p.telegram_status IN ('sending','unknown') AND p.telegram_sent_at>"+NOW+"-300000)",entry),
    statement(env,"UPDATE collect_multipart_parts SET telegram_status='manual' WHERE entry_id=? AND telegram_status IN ('sending','unknown','orphan','receipt') AND changes()=1",entry),
  ]);
  if(!changedCount(claimed))fail(409,'收件状态已变化或仍在等待回执。未知回执至少等待五分钟后再核对。');
}

/** @param {MultipartLink} link @param {Request} request @param {URL} url @returns {Promise<Response>} */
export async function multipartRequest(env,storage,link,request,url) {
  if(link.backend!=='telegram')bucketOps(storage);
  const action=url.searchParams.get('action');
  if (!['init','part','complete','abort'].includes(action)) fail(400,'未知分片操作。');
  if (action!=='part') {
    if (Number(request.headers.get('Content-Length'))>0) fail(400,'此操作不接收请求体。');
    // workerd exposes an empty POST as a non-null zero-byte stream.
    if (request.body) await boundedBody(request,0,true,5000);
  }
  if (action==='init') return init(env,storage,link,request);
  const entry=await entryFor(env,link,submissionKey(request));
  if (!entry) paused();
  if (action==='part') return part(env,storage,entry,request,url);
  if (action==='complete') return complete(env,storage,entry);
  if (RECEIVED.has(entry.state)) return receipt();
  if (entry.state==='failed') return json({aborted:true});
  if (entry.state!=='mp_cleanup' && !await markCleanup(env,entry.id)) paused();
  if (!await drain(env,storage,entry.id)) fail(503,'清理未完成，请重试。');
  return json({aborted:true});
}
