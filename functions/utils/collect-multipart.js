import {
  LIVE, NOW, boundedBody, fail, json, matchesOwner, random, reserveSubmission,
  statement, submissionHeaders, submissionKey,
} from './collect-shared.js';
import { changedCount } from './d1-result.js';

export const PART_BYTES = 8 * 1024 * 1024;
export const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_PARTS = MAX_FILE_BYTES / PART_BYTES;
const ATTEMPTS = 6;
const LEASE_MS = 3 * 60 * 1000;
const IDLE_MS = 60 * 60 * 1000;
const RECEIVED = new Set(['received','accepted','discard','rejected']);
const LIVE_ENTRY = "EXISTS (SELECT 1 FROM collect_links l WHERE l.id=e.link_id AND "+LIVE+")";
const ACTIVE_PART = "EXISTS (SELECT 1 FROM collect_multipart_parts p WHERE p.entry_id=e.id AND p.lease_until>"+NOW+")";
const NO_ACTIVE_OP = "EXISTS (SELECT 1 FROM collect_multipart m WHERE m.entry_id=e.id AND m.lease_until<="+NOW+")";
let inflightParts=0;

function receipt() { return json({received:true},201); }
function paused() { fail(409,'此操作仍在处理、上传已关闭，或需要重新选择文件。'); }
function bucketOps(bucket) {
  if (!bucket.createMultipartUpload || !bucket.resumeMultipartUpload) fail(503,'R2 暂不支持分片上传。');
}
function entryFor(env,link,key) {
  return statement(env,
    'SELECT e.*,m.upload_id,m.op_token,m.lease_until,m.init_attempts,m.complete_attempts FROM collect_entries e LEFT JOIN collect_multipart m ON m.entry_id=e.id WHERE e.link_id=? AND e.retry_key=?',
    link.id,key).first();
}
async function summary(env,entry) {
  const parts=await statement(env,'SELECT number FROM collect_multipart_parts WHERE entry_id=? AND etag IS NOT NULL ORDER BY number',entry.id).all();
  return json({partBytes:PART_BYTES,totalParts:Math.ceil(entry.bytes/PART_BYTES),uploadedParts:parts.results.map(p=>p.number),received:false});
}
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
      reserveSubmission(env,{entry:fresh,key,name,size,objectKey,link:link.id,state:'mp_init'}),
      statement(env,"INSERT INTO collect_multipart(entry_id,touched_at) SELECT id,"+NOW+" FROM collect_entries WHERE id=? AND state='mp_init'",fresh),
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
async function part(env,bucket,entry,request,url) {
  if (entry.state!=='mp_open' || !entry.upload_id) paused();
  const raw=url.searchParams.get('number')||'',number=Number(raw);
  if (!/^[1-9][0-9]?$/.test(raw) || number>Math.min(MAX_PARTS,Math.ceil(entry.bytes/PART_BYTES))) fail(400,'分片编号无效。');
  const length=Math.min(PART_BYTES,entry.bytes-(number-1)*PART_BYTES);
  if (request.headers.get('Content-Type')?.toLowerCase()!=='application/octet-stream') fail(415,'需要原始分片内容。');
  const declared=request.headers.get('Content-Length');
  if (declared!==null && Number(declared)!==length) fail(400,'分片长度不符。');
  if (inflightParts>=4) fail(429,'收件繁忙，请稍后重试。');
  inflightParts++;
  try {
    // Each claim receives a new physical part number. A stale R2 operation
    // cannot overwrite the provider ID recorded by a newer successful claim.
    const row=await statement(env,
      "INSERT INTO collect_multipart_parts(entry_id,number,attempt,bytes,lease_until) SELECT e.id,?,1,?,"+NOW+"+? FROM collect_entries e WHERE e.id=? AND e.state='mp_open' AND "+LIVE_ENTRY+
      " ON CONFLICT(entry_id,number) DO UPDATE SET attempt=attempt+1,lease_until=excluded.lease_until WHERE etag IS NULL AND lease_until<="+NOW+" AND attempt<? RETURNING attempt",
      number,length,LEASE_MS,entry.id,ATTEMPTS).first();
    if (!row) {
      // Do not read duplicate bodies once committed; the first confirmed
      // bytes are immutable. Init lists these parts for honest clients.
      const saved=await statement(env,'SELECT etag FROM collect_multipart_parts WHERE entry_id=? AND number=?',entry.id,number).first();
      if (saved?.etag) return json({uploaded:true});
      paused();
    }
    const attempt=row.attempt,physical=(number-1)*ATTEMPTS+attempt;
    try {
      const bytes=await boundedBody(request,length,true,120000),sha256=await digest(bytes);
      // Before any R2 write, pin the digest; a retry must carry the same bytes.
      const pinned=await statement(env,"UPDATE collect_multipart_parts SET sha256=? WHERE entry_id=? AND number=? AND attempt=? AND etag IS NULL AND (sha256 IS NULL OR sha256=?) AND EXISTS(SELECT 1 FROM collect_entries e WHERE e.id=entry_id AND e.state='mp_open' AND "+LIVE_ENTRY+")",sha256,entry.id,number,attempt,sha256).run();
      if (!changedCount(pinned)) paused();
      const rsp=await bucket.resumeMultipartUpload(entry.object_key,entry.upload_id).uploadPart(physical,bytes);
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
  } finally { inflightParts--; }
}
async function complete(env,bucket,entry) {
  if (RECEIVED.has(entry.state)) return receipt();
  if (!entry.upload_id || !['mp_open','mp_complete'].includes(entry.state)) paused();
  const rows=await statement(env,'SELECT number,attempt,bytes,etag FROM collect_multipart_parts WHERE entry_id=? AND etag IS NOT NULL ORDER BY number',entry.id).all();
  const count=Math.ceil(entry.bytes/PART_BYTES);
  if (rows.results.length!==count || rows.results.some((p,i)=>p.number!==i+1 || p.bytes!==Math.min(PART_BYTES,entry.bytes-i*PART_BYTES))) fail(409,'尚有分片未上传。');
  const token=random(16);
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
async function drain(env,bucket,entry) {
  // Cleanup never looks up or trusts user-supplied object keys. Once this
  // state is set no new part or complete can start.
  const row=await statement(env,"SELECT e.id,e.bytes,e.object_key,e.r2_etag,m.upload_id FROM collect_entries e JOIN collect_multipart m ON m.entry_id=e.id WHERE e.id=? AND e.state='mp_cleanup'",entry).first();
  if (!row) return false;
  if (row.upload_id) await abortProvider(bucket,row.object_key,row.upload_id);
  const object=await bucket.head(row.object_key);
  if (object && !matchesOwner(object,row)) return false;
  if (object) await bucket.delete(row.object_key);
  await env.DB.batch([
    statement(env,"UPDATE collect_entries SET state='failed' WHERE id=? AND state='mp_cleanup'",row.id),
    statement(env,'DELETE FROM collect_multipart_parts WHERE entry_id=?',row.id),
  ]);
  return true;
}
export async function cleanupMultipart(env,bucket) {
  // Keep worst-case D1 queries comfortably under the free invocation limit.
  const rows=await statement(env,"SELECT e.id,e.state FROM collect_entries e JOIN collect_multipart m ON m.entry_id=e.id WHERE e.cleanup_after<="+NOW+" AND ((e.state='mp_cleanup') OR (e.state IN ('mp_init','mp_open','mp_complete') AND (m.touched_at<"+NOW+"-? OR NOT "+LIVE_ENTRY+") AND "+NO_ACTIVE_OP+" AND NOT "+ACTIVE_PART+")) ORDER BY e.cleanup_after,m.touched_at,e.id LIMIT 3",IDLE_MS).all();
  if (rows.results.length) bucketOps(bucket);
  let cleaned=0;
  for (const row of rows.results) {
    if (row.state!=='mp_cleanup' && !await markCleanup(env,row.id,true)) continue;
    let ok=false; try { ok=await drain(env,bucket,row.id); } catch {}
    if (ok) cleaned++;
    else await statement(env,"UPDATE collect_entries SET cleanup_after="+NOW+"+60000 WHERE id=? AND state='mp_cleanup'",row.id).run();
  }
  return {examined:rows.results.length,cleaned};
}
export async function multipartRequest(env,bucket,link,request,url) {
  bucketOps(bucket);
  const action=url.searchParams.get('action');
  if (!['init','part','complete','abort'].includes(action)) fail(400,'未知分片操作。');
  if (action!=='part') {
    if (Number(request.headers.get('Content-Length'))>0) fail(400,'此操作不接收请求体。');
    // workerd exposes an empty POST as a non-null zero-byte stream.
    if (request.body) await boundedBody(request,0,true,5000);
  }
  if (action==='init') return init(env,bucket,link,request);
  const entry=await entryFor(env,link,submissionKey(request));
  if (!entry) paused();
  if (action==='part') return part(env,bucket,entry,request,url);
  if (action==='complete') return complete(env,bucket,entry);
  if (RECEIVED.has(entry.state)) return receipt();
  if (entry.state==='failed') return json({aborted:true});
  if (entry.state!=='mp_cleanup' && !await markCleanup(env,entry.id)) paused();
  if (!await drain(env,bucket,entry.id)) fail(503,'清理未完成，请重试。');
  return json({aborted:true});
}
