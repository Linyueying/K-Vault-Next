import { requireOperationalD1, readD1Authority } from './d1-authority.js';
import { changedCount } from './d1-result.js';
import { invalidateFileList } from './file-list.js';
import { inferFileType } from './file-type.js';

export const MAX_BYTES = 4 * 1024 * 1024;
const NOW = "(unixepoch() * 1000)";
const TARGET = "(l.folder_path='' OR EXISTS (SELECT 1 FROM files f WHERE f.id='folder:'||l.folder_path AND f.folder_path=l.folder_path AND f.is_folder=1 AND f.trashed_at IS NULL))";
const LIVE = "l.revoked=0 AND l.target_lost=0 AND l.expires_at>" + NOW + " AND " + TARGET;
const CLEAN_AFTER = 60 * 60 * 1000;
const DAY = 86400000;
let inFlight=0;

class CollectError extends Error {
  constructor(status, message) { super(message); this.status=status; }
}
function fail(status, message) { throw new CollectError(status, message); }
export function json(data, status=200) {
  return Response.json(data,{status, headers:{'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});
}
export function errorResponse(err) {
  return err instanceof CollectError ? json({error:err.message},err.status)
    : json({error:'收件服务暂不可用，请确认 D1 已接管且 R2 已绑定后重试。'},503);
}
function invalidLink() { fail(404,'链接不可用。'); }
function num(value,min,max) {
  if (!Number.isSafeInteger(value) || value<min || value>max) fail(400,'限额或有效期无效。');
  return value;
}
function id(value) {
  if (typeof value!=='string' || !/^[a-f0-9]{32}$/.test(value)) fail(400,'编号无效。');
  return value;
}
function cleanName(value) {
  if (typeof value!=='string') fail(400,'文件名无效。');
  const name=value.normalize('NFC');
  if (!name || name!==name.trim() || /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      name[0]==='.' || name.endsWith('.') || new TextEncoder().encode(name).length>160 ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) fail(400,'文件名无效，请重命名后再试。');
  return name;
}
function hex(bytes) { return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join(''); }
function random(n) { return hex(crypto.getRandomValues(new Uint8Array(n))); }
function statement(env,sql,...args) { return env.DB.prepare(sql).bind(...args); }
export async function requireCollect(env) {
  if (!env.DB?.batch || !env.img_url?.get) fail(503,'收件需要已接管的 D1 和私有 R2。');
  await requireOperationalD1(env);
  const authority=await readD1Authority(env);
  if (!authority?.databaseId) fail(503,'仅在 D1 已接管时可以收件。');
  const row=await statement(env,"SELECT 1 AS ok FROM deployment_d1_upgrade WHERE singleton=1 AND database_id=? AND ready_at IS NOT NULL AND COALESCE(json_extract(state,'$.active'),0)=0",authority.databaseId).first();
  if (!row) fail(503,'D1 未就绪。');
}
// D1 owns the bucket identity. A missing marker is never re-created once
// activated. Do not accidentally accept or clean data in a replacement bucket.
async function boundBucket(env, initialize=false) {
  const bucket=env.R2_BUCKET;
  if (!bucket?.head || !bucket?.put || !bucket?.delete || !bucket?.get) fail(503,'需要绑定私有 R2。');
  let row=await statement(env,'SELECT marker,bucket_nonce,ready FROM collect_bucket WHERE singleton=1').first();
  if (!row && initialize) {
    await statement(env,'INSERT INTO collect_bucket(singleton,marker) SELECT 1,? WHERE NOT EXISTS(SELECT 1 FROM collect_links) ON CONFLICT(singleton) DO NOTHING',random(32)).run();
    row=await statement(env,'SELECT marker,bucket_nonce,ready FROM collect_bucket WHERE singleton=1').first();
  }
  if (!row) fail(503,'收件存储未初始化。');
  const key='__kvault_internal/collect-bindings/'+row.marker;
  let obj=await bucket.head(key);
  if (!row.ready && initialize && !obj) {
    await bucket.put(key,new Uint8Array([1]),{onlyIf:{etagDoesNotMatch:'*'},customMetadata:{binding:row.marker,bucketNonce:random(32)}});
    obj=await bucket.head(key);
  }
  const nonce=obj?.customMetadata?.bucketNonce;
  if (obj?.customMetadata?.binding!==row.marker || !/^[a-f0-9]{64}$/.test(nonce||'')) fail(503,'无法确认收件存储，请恢复原 R2 绑定。');
  if (!row.ready) {
    if (!initialize) fail(503,'收件存储未就绪。');
    // Two preview deployments could race first setup using one D1 and
    // different buckets. Only the winning bucket's own random nonce is trusted.
    await statement(env,'UPDATE collect_bucket SET ready=1,bucket_nonce=? WHERE singleton=1 AND marker=? AND ready=0',nonce,row.marker).run();
    row=await statement(env,'SELECT marker,bucket_nonce,ready FROM collect_bucket WHERE singleton=1').first();
  }
  if (!row?.ready || row.bucket_nonce!==nonce) fail(503,'绑定的桶与收件存储身份不符。');
  return bucket;
}
function matchesOwner(object,row) {
  return object?.customMetadata?.entry===row.id && Number(object.size)===row.bytes && (!row.r2_etag || object.etag===row.r2_etag);
}
export function sameOrigin(req, required) {
  const origin=req.headers.get('Origin');
  if ((origin!==null || required) && origin!==new URL(req.url).origin) fail(403,'请求来源无效。');
  if (req.headers.get('Sec-Fetch-Site')==='cross-site') fail(403,'请求来源无效。');
}
export async function boundedBody(request,limit,exact=false) {
  const reader=request.body?.getReader();
  if (!reader) fail(400,'缺少请求内容。');
  const dst=new Uint8Array(limit); let received=0, timer;
  const stopped=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new CollectError(408,'上传超时，请重试。')),45000);});
  try {
    for (;;) {
      const {done,value}=await Promise.race([reader.read(),stopped]);
      if (done) break;
      if (value.byteLength>limit-received) fail(413,'请求超出大小限制。');
      dst.set(value,received); received+=value.byteLength;
    }
    if (exact && received!==limit) fail(400,'实际字节数与声明不一致。');
    return dst.subarray(0,received);
  } catch (error) { reader.cancel().catch(()=>{}); throw error; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}
export async function adminBody(request) {
  sameOrigin(request,true);
  if (request.headers.get('Content-Type')?.split(';')[0]!=='application/json') fail(415,'需要 JSON。');
  const bytes=await boundedBody(request,4096);
  try { const data=JSON.parse(new TextDecoder().decode(bytes)); if (data && typeof data==='object' && !Array.isArray(data)) return data; } catch {}
  fail(400,'无效的 JSON。');
}
async function publicLink(env,request) {
  const match=/^Collect ([0-9a-f]{64})$/.exec(request.headers.get('Authorization')||'');
  if (!match) invalidLink();
  const digest=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(match[1]))));
  const link=await statement(env,'SELECT l.id,l.max_file_bytes,l.title,l.expires_at FROM collect_links l WHERE l.token_hash=? AND '+LIVE,digest).first();
  if (!link) invalidLink();
  return link;
}
function accepted() { return json({received:true},201); }
async function replay(env,link,key,name,size) {
  const row=await statement(env,'SELECT state,name,bytes FROM collect_entries WHERE link_id=? AND retry_key=?',link,key).first();
  if (!row) return null;
  if (row.name!==name || row.bytes!==size) fail(409,'请重新选择文件。');
  if (['received','accepted','rejected'].includes(row.state)) return accepted();
  fail(409,'此次提交仍在处理或需要重新选择文件。');
}
export async function visitorRequest({env,request}) {
  if (!['GET','POST'].includes(request.method)) fail(405,'不支持此操作。');
  sameOrigin(request,false);
  if (!/^Collect [a-f0-9]{64}$/.test(request.headers.get('Authorization')||'')) invalidLink();
  await requireCollect(env);
  const link=await publicLink(env,request);
  await boundBucket(env);
  if (request.method==='GET') return json({title:link.title,expiresAt:link.expires_at,maxFileBytes:link.max_file_bytes});
  if (request.headers.get('Content-Type')?.toLowerCase()!=='application/octet-stream') fail(415,'请选择要上传的文件。');
  let decoded; try {decoded=decodeURIComponent(request.headers.get('X-File-Name')||'');} catch {fail(400,'文件名编码无效。');}
  const name=cleanName(decoded),key=request.headers.get('X-Submission-Key');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key||'')) fail(400,'提交编号无效。');
  const raw=request.headers.get('X-File-Size')||'', size=Number(raw), actual=request.headers.get('Content-Length');
  if (!/^[1-9][0-9]{0,8}$/.test(raw) || size>Math.min(link.max_file_bytes,MAX_BYTES)) fail(413,'文件为空或超出单文件上限。');
  if (actual!==null && Number(actual)!==size) fail(400,'上传长度不符。');
  const old=await replay(env,link.id,key,name,size); if (old) return old;
  // At most 16 MiB of in-flight file buffers per isolate. A real byte counter
  // enforces the declared size; the header is not accepted as proof of size.
  if (inFlight>=4) fail(429,'收件繁忙，请稍后重试。');
  inFlight++;
  try {
    const entry=random(16), objectKey='__kvault_internal/collect-v1/'+random(32);
    // One SQLite write both tests and reserves the capacity. The link is
    // checked again after receiving the body. Limit cumulative failed attempts.
    const claim=await statement(env,
      "INSERT INTO collect_entries(id,link_id,retry_key,name,bytes,object_key,created_at,state) SELECT ?,l.id,?,?,?,?,"+NOW+",'reading' FROM collect_links l WHERE l.id=? AND "+LIVE+
      " AND ?<=l.max_file_bytes AND (SELECT count(*) FROM collect_entries WHERE link_id=l.id AND state NOT IN ('failed','collision'))<l.max_files"+
      " AND (SELECT coalesce(sum(bytes),0) FROM collect_entries WHERE link_id=l.id AND state NOT IN ('failed','collision'))+?<=l.max_total_bytes"+
      " AND (SELECT count(*) FROM collect_entries WHERE link_id=l.id)<l.max_files*6+30 ON CONFLICT(link_id,retry_key) DO NOTHING",
      entry,key,name,size,objectKey,link.id,size,size).run();
    if (!changedCount(claim)) {
      const previous=await replay(env,link.id,key,name,size); if (previous) return previous;
      fail(409,'暂时不能继续收件，可能已关闭、到期或达到限额。');
    }
    let bytes;
    try { bytes=await boundedBody(request,size,true); }
    catch(error) {
      await statement(env,"UPDATE collect_entries SET state='failed' WHERE id=? AND state='reading'",entry).run();
      throw error;
    }
    const start=await statement(env,"UPDATE collect_entries SET state='writing' WHERE id=? AND state='reading' AND EXISTS(SELECT 1 FROM collect_links l WHERE l.id=collect_entries.link_id AND "+LIVE+")",entry).run();
    if (!changedCount(start)) {
      await statement(env,"UPDATE collect_entries SET state='failed' WHERE id=? AND state='reading'",entry).run();
      fail(409,'链接已关闭或到期。');
    }
    let etag;
    try {
      const put=await env.R2_BUCKET.put(objectKey,bytes,{onlyIf:{etagDoesNotMatch:'*'},customMetadata:{entry},httpMetadata:{contentType:'application/octet-stream',contentDisposition:'attachment'}});
      if (!put) {
        // Never delete an object we did not create.
        await statement(env,"UPDATE collect_entries SET state='collision' WHERE id=? AND state='writing'",entry).run();
        fail(503,'存储暂不可用，请重新选择文件。');
      }
      etag=put.etag;
    } catch (error) {
      // Unknown R2 outcome: retain ownership record for admin reconciliation.
      if (!(error instanceof CollectError)) await statement(env,"UPDATE collect_entries SET state='abandoned' WHERE id=? AND state='writing'",entry).run();
      throw error;
    }
    const finalized=await statement(env,"UPDATE collect_entries SET state='received',r2_etag=? WHERE id=? AND state='writing' AND EXISTS(SELECT 1 FROM collect_links l WHERE l.id=collect_entries.link_id AND "+LIVE+")",etag,entry).run();
    if (!changedCount(finalized)) {
      // A raced close never publishes this object. Keep failed deletes retryable.
      await statement(env,"UPDATE collect_entries SET state='abandoned' WHERE id=? AND state='writing'",entry).run();
      await discardObject(env,entry);
      fail(409,'链接已关闭或到期，文件没有被接收。');
    }
    return accepted();
  } finally { inFlight--; }
}
async function discardObject(env,entry,verifiedBucket=null) {
  // Rejection counts against the lifetime link quota; failed writes do not
  // release their reservation until storage deletion has been confirmed.
  const r=await statement(env,"SELECT id,object_key,state,bytes,r2_etag,created_at FROM collect_entries WHERE id=? AND state IN ('discard','abandoned','failed')",entry).first();
  if (!r) return false;
  try {
    const bucket=verifiedBucket || await boundBucket(env);
    const obj=await bucket.head(r.object_key);
    if (obj && !matchesOwner(obj,r)) return false;
    if (obj) await bucket.delete(r.object_key);
    // An unknown write may still be in flight: retain its reservation until
    // the recovery window has passed, unless we actually observed its object.
    if (!obj && r.state==='abandoned' && Date.now()-r.created_at<CLEAN_AFTER) return false;
  } catch { return false; }
  await statement(env,"UPDATE collect_entries SET state=? WHERE id=? AND state=?",r.state==='discard'?'rejected':'failed',entry,r.state).run();
  return true;
}
async function createLink(env,request,b) {
  const title=typeof b.title==='string'?b.title.trim():'';
  if (!title || title.length>80 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(title)) fail(400,'标题应为 1 至 80 个字符。');
  const folder=b.folderPath;
  if (typeof folder!=='string' || folder.length>512 || /[\\\u0000-\u001f]/u.test(folder) ||
      (folder && folder.split('/').some(s=>!s || s==='.' || s==='..' || s!==s.trim()))) fail(400,'请选择有效的目标目录。');
  const days=num(b.days,1,30), files=num(b.maxFiles,1,500), max=num(b.maxFileBytes,1,MAX_BYTES), total=num(b.maxTotalBytes,max,512*1024*1024);
  await boundBucket(env,true);
  const token=random(32), link=random(16);
  const hash=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))));
  const result=await statement(env,'INSERT INTO collect_links (id,token_hash,title,folder_path,created_at,expires_at,max_files,max_file_bytes,max_total_bytes) SELECT ?,?,?,?,'+NOW+','+NOW+"+?,?,?,? WHERE ?='' OR EXISTS(SELECT 1 FROM files WHERE id='folder:'||? AND is_folder=1 AND trashed_at IS NULL AND folder_path=?)",
    link,hash,title,folder,days*DAY,files,max,total,folder,folder,folder).run();
  if (!changedCount(result)) fail(409,'目标目录不存在，或缺少目录标记。请先在文件管理中创建目录。');
  return json({id:link,url:new URL('/collect.html#'+token,request.url).href},201);
}
async function acceptEntry(env,entry) {
  const row=await statement(env,"SELECT id,name,bytes,object_key,r2_etag FROM collect_entries WHERE id=? AND state='received'" ,entry).first();
  if (!row) fail(409,'收件不存在或已处理。');
  const bucket=await boundBucket(env);
  if (!matchesOwner(await bucket.head(row.object_key),row)) fail(503,'原始文件缺失或身份不符，不会接收到目录。');
  // Dynamic folder shares may see this file ONLY after this explicit action.
  // Insert (never upsert), check the destination at commit, and name collisions
  // without confirming their existence to the sender.
  const dot=row.name.lastIndexOf('.'), suffix=' ('+entry+')';
  const duplicate=dot>0?row.name.slice(0,dot)+suffix+row.name.slice(dot):row.name+suffix;
  const key='collect-'+entry+'.bin';
  const [insert,update]=await env.DB.batch([
    statement(env,
      "WITH candidate AS (SELECT e.object_key,e.bytes,l.folder_path,CASE WHEN EXISTS(SELECT 1 FROM files f WHERE f.trashed_at IS NULL AND ((f.is_folder=0 AND coalesce(f.folder_path,'')=l.folder_path AND f.file_name=e.name COLLATE NOCASE) OR (f.is_folder=1 AND f.folder_path=(CASE WHEN l.folder_path='' THEN '' ELSE l.folder_path||'/' END)||e.name COLLATE NOCASE))) THEN ? ELSE e.name END AS display_name FROM collect_entries e JOIN collect_links l ON l.id=e.link_id WHERE e.id=? AND e.state='received' AND l.target_lost=0 AND "+TARGET+") "+
      "INSERT INTO files(id,kv_key,storage,storage_key,file_name,file_size,mime,folder_path,uploaded_at,created_at,updated_at,file_type) "+
      "SELECT ?,?,'r2',object_key,display_name,bytes,'application/octet-stream',NULLIF(folder_path,''),"+NOW+","+NOW+","+NOW+",? FROM candidate c WHERE NOT EXISTS(SELECT 1 FROM files f WHERE f.trashed_at IS NULL AND ((f.is_folder=0 AND coalesce(f.folder_path,'')=c.folder_path AND f.file_name=c.display_name COLLATE NOCASE) OR (f.is_folder=1 AND f.folder_path=(CASE WHEN c.folder_path='' THEN '' ELSE c.folder_path||'/' END)||c.display_name COLLATE NOCASE)))",
      duplicate,entry,key,'r2:'+key,inferFileType(row.name)),
    statement(env,"UPDATE collect_entries SET state='accepted' WHERE id=? AND state='received' AND changes()=1",entry),
  ]);
  if (!changedCount(insert) || !changedCount(update)) fail(409,'文件已处理、目录已变化或发生命名冲突。');
  invalidateFileList();
  return json({ok:true});
}
export async function managerRequest({env,request,data}) {
  // The Pages /api/manage middleware authenticates; a raw route invocation, v1
  // bearer, or collection capability must never substitute for admin auth.
  if (!data?.manageAuth?.authenticated) fail(401,'需要管理员登录。');
  if (!['GET','POST'].includes(request.method)) fail(405,'不支持此操作。');
  await requireCollect(env);
  const url=new URL(request.url);
  if (request.method==='GET') {
    if (url.searchParams.has('download')) {
      const entry=id(url.searchParams.get('download'));
      const row=await statement(env,"SELECT id,object_key,name,bytes,r2_etag FROM collect_entries WHERE id=? AND state='received'",entry).first();
      if (!row) fail(404,'收件不可用。');
      const bucket=await boundBucket(env);
      const object=await bucket.get(row.object_key); if (!matchesOwner(object,row)) fail(503,'收件内容不可用。');
      return new Response(object.body,{headers:{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename=\"submission.bin\"; filename*=UTF-8''"+encodeURIComponent(row.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)), 'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"sandbox; default-src 'none'"}});
    }
    const offset=num(Number(url.searchParams.get('offset')||0),0,10000000);
    const rows=await statement(env,'SELECT id,title,folder_path,created_at,expires_at,max_files,max_file_bytes,max_total_bytes,revoked,target_lost FROM collect_links ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET ?',offset).all();
    return json({links:rows.results.slice(0,50),hasMore:rows.results.length>50});
  }
  const b=await adminBody(request);
  if (b.action==='create') return createLink(env,request,b);
  if (b.action==='revoke') {
    const r=await statement(env,'UPDATE collect_links SET revoked=1 WHERE id=?',id(b.id)).run();
    if (!changedCount(r)) fail(404,'未找到链接。');
    return json({ok:true});
  }
  if (b.action==='submissions') {
    const offset=num(b.offset??0,0,10000000);
    const r=await statement(env,"SELECT id,name,bytes,state,created_at FROM collect_entries WHERE link_id=? AND state IN ('received','accepted','discard','rejected') ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET ?",id(b.id),offset).all();
    return json({entries:r.results.slice(0,50),hasMore:r.results.length>50});
  }
  if (b.action==='accept') return acceptEntry(env,id(b.id));
  if (b.action==='reject') {
    const entry=id(b.id);
    const r=await statement(env,"UPDATE collect_entries SET state='discard' WHERE id=? AND state IN ('received','discard')",entry).run();
    if (!changedCount(r)) fail(409,'文件已处理。');
    if (!await discardObject(env,entry)) fail(503,'清理未完成，可使用「重试清理」。');
    return json({ok:true});
  }
  if (b.action==='cleanup') {
    // Admin-driven bounded recovery, not an anonymous resource amplifier.
    const bucket=await boundBucket(env);
    await statement(env,"UPDATE collect_entries SET state='failed' WHERE id IN (SELECT id FROM collect_entries WHERE state='reading' AND created_at<? ORDER BY created_at LIMIT 25)",Date.now()-CLEAN_AFTER).run();
    await statement(env,"UPDATE collect_entries SET state='abandoned' WHERE id IN (SELECT id FROM collect_entries WHERE state='writing' AND created_at<? ORDER BY created_at LIMIT 25)",Date.now()-CLEAN_AFTER).run();
    // Stay below the free D1 per-invocation limit. Back off unresolved
    // rows so that a persistent mismatch cannot starve the next batch.
    const rows=await statement(env,"SELECT id FROM collect_entries WHERE state IN ('discard','abandoned') AND cleanup_after<=? ORDER BY cleanup_after,created_at,id LIMIT 5",Date.now()).all();
    let cleaned=0;
    for (const r of rows.results) {
      if (await discardObject(env,r.id,bucket)) cleaned++;
      else await statement(env,"UPDATE collect_entries SET cleanup_after=? WHERE id=? AND state IN ('discard','abandoned')",Date.now()+60000,r.id).run();
    }
    return json({examined:rows.results.length,cleaned});
  }
  fail(400,'未知操作。');
}
