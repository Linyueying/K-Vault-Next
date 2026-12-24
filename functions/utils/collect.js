// @ts-check
import { CollectError, LIVE, NOW, TARGET, boundedBody, fail, hex, json, matchesOwner, random, reserveSubmission, statement, submissionHeaders } from './collect-shared.js';
export { errorResponse } from './collect-shared.js';
import { multipartRequest, cleanupMultipart, collectTelegramManifest, telegramCleanupRecords, stopTelegramIntake, attestTelegramCleanup, MAX_FILE_BYTES, MAX_LINK_BYTES } from './collect-multipart.js';
import { checkIntakePrivacy, collectTelegramConfig, collectTelegramEnv } from './collect-telegram-storage.js';
import { handleTelegramFile, telegramDownloadPage } from '../file/[[path]].js';
import { requireOperationalD1, readD1Authority } from './d1-authority.js';
import { changedCount } from './d1-result.js';
import { invalidateFileList } from './file-list.js';
import { inferFileType } from './file-type.js';

/** @typedef {import('./collect-shared.js').StoredObject} CollectObject */
/** @typedef {{
 *   head: (key:string) => Promise<(CollectObject & {body?:never})|null>,
 *   get: (key:string) => Promise<(CollectObject & {body:ReadableStream<Uint8Array<ArrayBuffer>>})|null>,
 *   put: (key:string, bytes:Uint8Array, options: {onlyIf:{etagDoesNotMatch:string},customMetadata:Record<string,string>,
 *     httpMetadata?:{contentType:string,contentDisposition:string}}) => Promise<CollectObject|null>,
 *   delete: (key:string) => Promise<unknown>
 * }} CollectObjectBucket */
/** @typedef {import('./d1-authority.js').D1AuthorityEnv & import('./file-delivery/telegram.js').TelegramReadEnv
 *   & {R2_BUCKET?:CollectObjectBucket, DB?:{batch:(statements:unknown[])=>Promise<import('./d1-result.js').D1ChangeResult[]>}}} CollectBindings */
/** @typedef {{env:CollectBindings, request:Request, data?:{manageAuth?:{authenticated?:boolean}}}} CollectContext */
/** @typedef {import('./collect-multipart.js').MultipartLink & {title:string,expires_at:number}} PublicLink */
/** The admin read uses a narrower projection than the multipart entry lookup.
 * @typedef {import('./collect-multipart.js').CollectSource & import('./collect-shared.js').CollectEntryRow & {name:string,object_key:string}} ReceivedEntry */

export const MAX_BYTES = 4 * 1024 * 1024;
const CLEAN_AFTER = 60 * 60 * 1000;
const DAY = 86400000;
// collect_links.target_lost: 0 = attached, 1 = folder lost, 2 = detached
// from admin history after revocation. Keep the original link, FK receipts
// and R2 binding evidence. LIVE, acceptance and both folder triggers already
// require 0; legacy revoke writes only revoked=1 and cannot undo detachment.
const HISTORY_CLEARED = 2;
let inFlight=0;

function invalidLink() { fail(404,'链接不可用。'); }
/** @param {unknown} value @param {number} min @param {number} max @returns {number} */
function num(value,min,max) {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value)<min || /** @type {number} */ (value)>max) fail(400,'限额或有效期无效。');
  return /** @type {number} */ (value);
}
/** @param {unknown} value @returns {string} */
function id(value) {
  if (typeof value!=='string' || !/^[a-f0-9]{32}$/.test(value)) fail(400,'编号无效。');
  return value;
}
/** @param {CollectBindings} env @returns {Promise<void>} */
export async function requireCollect(env) {
  if (!env.DB?.batch || !env.img_url?.get) fail(503,'收件需要已接管的 D1 与 KV。');
  await requireOperationalD1(env);
  const authority=await readD1Authority(env);
  if (!authority?.databaseId) fail(503,'仅在 D1 已接管时可以收件。');
  const row=await statement(env,"SELECT 1 AS ok FROM deployment_d1_upgrade WHERE singleton=1 AND database_id=? AND ready_at IS NOT NULL AND COALESCE(json_extract(state,'$.active'),0)=0",authority.databaseId).first();
  if (!row) fail(503,'D1 未就绪。');
}
// D1 owns the bucket identity. A missing marker is never re-created once
// activated. Do not accidentally accept or clean data in a replacement bucket.
/** @param {CollectBindings} env @param {boolean} [initialize] @returns {Promise<CollectObjectBucket>} */
async function boundBucket(env, initialize=false) {
  const bucket=env.R2_BUCKET;
  if (!bucket?.head || !bucket?.put || !bucket?.delete || !bucket?.get) fail(503,'需要绑定私有 R2。');
  let row=await statement(env,'SELECT marker,bucket_nonce,ready FROM collect_bucket WHERE singleton=1').first();
  if (!row && initialize) {
    await statement(env,"INSERT INTO collect_bucket(singleton,marker) SELECT 1,? WHERE NOT EXISTS(SELECT 1 FROM collect_links WHERE backend='r2') ON CONFLICT(singleton) DO NOTHING",random(32)).run();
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
/** @param {Request} req @param {boolean} required */
export function sameOrigin(req, required) {
  const origin=req.headers.get('Origin');
  if ((origin!==null || required) && origin!==new URL(req.url).origin) fail(403,'请求来源无效。');
  if (req.headers.get('Sec-Fetch-Site')==='cross-site') fail(403,'请求来源无效。');
}
/** @param {Request} request @returns {Promise<Record<string,unknown>>} The body is an object, not yet a validated action. */
export async function adminBody(request) {
  sameOrigin(request,true);
  if (request.headers.get('Content-Type')?.split(';')[0]!=='application/json') fail(415,'需要 JSON。');
  const bytes=await boundedBody(request,4096);
  try { const data=JSON.parse(new TextDecoder().decode(bytes)); if (data && typeof data==='object' && !Array.isArray(data)) return data; } catch {}
  fail(400,'无效的 JSON。');
}
/** @param {Request} request @returns {Promise<PublicLink>} */
async function publicLink(env,request) {
  const match=/^Collect ([0-9a-f]{64})$/.exec(request.headers.get('Authorization')||'');
  if (!match) invalidLink();
  const digest=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(match[1]))));
  const link=await statement(env,'SELECT l.id,l.max_file_bytes,l.title,l.expires_at,l.backend,l.telegram_bot_id,l.telegram_chat_id FROM collect_links l WHERE l.token_hash=? AND '+LIVE,digest).first();
  if (!link) invalidLink();
  return link;
}
function accepted() { return json({received:true},201); }
/** @param {string} link @param {string} key @param {string} name @param {number} size @returns {Promise<Response|null>} */
async function replay(env,link,key,name,size) {
  const row=await statement(env,'SELECT state,name,bytes FROM collect_entries WHERE link_id=? AND retry_key=?',link,key).first();
  if (!row) return null;
  if (row.name!==name || row.bytes!==size) fail(409,'请重新选择文件。');
  if (['received','accepted','rejected'].includes(row.state)) return accepted();
  fail(409,'此次提交仍在处理或需要重新选择文件。');
}
/** @param {Pick<CollectContext,'env'|'request'>} context @returns {Promise<Response>} */
export async function visitorRequest({env,request}) {
  if (!['GET','POST'].includes(request.method)) fail(405,'不支持此操作。');
  sameOrigin(request,false);
  if (!/^Collect [a-f0-9]{64}$/.test(request.headers.get('Authorization')||'')) invalidLink();
  await requireCollect(env);
  const link=await publicLink(env,request);
  const storage=link.backend==='telegram'
    ? collectTelegramEnv(env,{botId:link.telegram_bot_id,chatId:link.telegram_chat_id})
    : link.backend==='r2'?await boundBucket(env):null;
  if(!storage)fail(503,'收件存储配置已变更，请联系收件人。');
  if (request.method==='GET') return json({title:link.title,expiresAt:link.expires_at,maxFileBytes:link.max_file_bytes});
  const url=new URL(request.url);
  if (url.searchParams.has('action')) return multipartRequest(env,storage,link,request,url);
  if(link.backend!=='r2')fail(405,'Telegram 收件必须使用分片上传。');
  if (request.headers.get('Content-Type')?.toLowerCase()!=='application/octet-stream') fail(415,'请选择要上传的文件。');
  const {name,key,size}=submissionHeaders(request, Math.min(link.max_file_bytes,MAX_BYTES));
  const actual=request.headers.get('Content-Length');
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
    const claim=await reserveSubmission(env,{entry,key,name,size,objectKey,link:link.id,state:'reading'}).run();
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
async function preferredStorage(env) {
  const row=await statement(env,'SELECT backend FROM collect_preferences WHERE singleton=1').first();
  return row?.backend==='r2'?'r2':'telegram';
}
/** @param {Request} request @param {Record<string,unknown>} b @returns {Promise<Response>} */
async function createLink(env,request,b) {
  const title=typeof b.title==='string'?b.title.trim():'';
  if (!title || title.length>80 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(title)) fail(400,'标题应为 1 至 80 个字符。');
  const folder=b.folderPath;
  if (typeof folder!=='string' || folder.length>512 || /[\\\u0000-\u001f]/u.test(folder) ||
      (folder && folder.split('/').some(s=>!s || s==='.' || s==='..' || s!==s.trim()))) fail(400,'请选择有效的目标目录。');
  const days=num(b.days,1,30), files=num(b.maxFiles,1,500), max=num(b.maxFileBytes,1,MAX_FILE_BYTES), total=num(b.maxTotalBytes,max,MAX_LINK_BYTES);
  const backend=b.storage??await preferredStorage(env);
  if(!/** @type {readonly unknown[]} */ (['r2','telegram']).includes(backend))fail(400,'请选择收件存储类型。');
  const identity=backend==='telegram'?collectTelegramConfig(env):null;
  if(backend==='r2')await boundBucket(env,true);
  else {
    const scoped=collectTelegramEnv(env,identity);
    if(!scoped || !await checkIntakePrivacy(scoped,identity,true))fail(503,'无法使用当前 Telegram 收件：请确认现有 Bot 和数字聊天 ID 指向未公开的会话，或选择私有 R2。');
  }
  const token=random(32), link=random(16);
  const hash=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))));
  const result=await statement(env,'INSERT INTO collect_links (id,token_hash,title,folder_path,created_at,expires_at,max_files,max_file_bytes,max_total_bytes,backend,telegram_bot_id,telegram_chat_id) SELECT ?,?,?,?,'+NOW+','+NOW+"+?,?,?,?,?,?,? WHERE ?='' OR EXISTS(SELECT 1 FROM files WHERE id='folder:'||? AND is_folder=1 AND trashed_at IS NULL AND folder_path=?)",
    link,hash,title,folder,days*DAY,files,max,total,backend,identity?.botId??null,identity?.chatId??null,folder,folder,folder).run();
  if (!changedCount(result)) fail(409,'目标目录不存在，或缺少目录标记。请先在文件管理中创建目录。');
  return json({id:link,url:new URL('/collect.html#'+token,request.url).href},201);
}
/** @param {string} entry @returns {Promise<ReceivedEntry|null>} */
function receivedEntry(env,entry) {
  return statement(env,"SELECT e.id,e.name,e.bytes,e.object_key,e.r2_etag,l.backend,l.telegram_bot_id,l.telegram_chat_id FROM collect_entries e JOIN collect_links l ON l.id=e.link_id WHERE e.id=? AND e.state='received'",entry).first();
}
/** @param {ReceivedEntry} row */
async function checkStoredEntry(env,row) {
  if(row.backend==='telegram'){
    const metadata=await collectTelegramManifest(env,row);
    const scoped=collectTelegramEnv(env,metadata.collectTelegram);
    if(!await checkIntakePrivacy(scoped,metadata.collectTelegram))fail(503,'Telegram 收件频道目前不可验证。');
    return metadata;
  }
  const bucket=await boundBucket(env);
  if(!matchesOwner(await bucket.head(row.object_key),row))fail(503,'原始文件缺失或身份不符，不会接收到目录。');
  return null;
}
/** @param {Response} response @param {string} name @returns {Response} */
function attachment(response,name) {
  const headers=new Headers(response.headers);
  headers.set('Content-Type','application/octet-stream');
  headers.set('Content-Disposition',"attachment; filename=\"submission.bin\"; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)));
  headers.set('Cache-Control','private, no-store');
  headers.set('X-Content-Type-Options','nosniff');
  headers.set('Content-Security-Policy',"sandbox; default-src 'none'");
  headers.delete('Access-Control-Allow-Origin');
  headers.delete('Access-Control-Allow-Credentials');
  return new Response(response.body,{status:response.status,headers});
}
/** @param {CollectContext} context @param {string} entry @returns {Promise<Response>} */
async function downloadEntry(context,entry) {
  const {env,request}=context,row=await receivedEntry(env,entry);
  if(!row)fail(404,'收件不可用。');
  if(row.backend==='telegram'){
    const metadata=await collectTelegramManifest(env,row);
    // Only this admin-authenticated review may report a subsequent download to
    // the admin transfer tab. Ordinary/shared Telegram landing pages never opt in.
    if(request.method==='GET'&&!request.headers.has('Range')&&metadata.telegramChunks.length>1)return telegramDownloadPage(row.name,row.bytes,{adminReview:true});
    const response=await handleTelegramFile(context,row.id,{metadata});
    if(![200,206].includes(response.status))return response;
    return attachment(response,row.name);
  }
  const bucket=await boundBucket(env);
  const object=request.method==='HEAD'?await bucket.head(row.object_key):await bucket.get(row.object_key);
  if(!matchesOwner(object,row))fail(503,'收件内容不可用。');
  return attachment(new Response(request.method==='HEAD'?null:object.body,{headers:{'Content-Length':String(row.bytes)}}),row.name);
}
/** @param {string} entry @returns {Promise<Response>} */
async function acceptEntry(env,entry) {
  const row=await receivedEntry(env,entry);
  if (!row) fail(409,'收件不存在或已处理。');
  const tg=await checkStoredEntry(env,row);
  // Dynamic folder shares may see this file ONLY after this explicit action.
  // Insert (never upsert), check the destination at commit, and name collisions
  // without confirming their existence to the sender.
  const dot=row.name.lastIndexOf('.'), suffix=' ('+entry+')';
  const duplicate=dot>0?row.name.slice(0,dot)+suffix+row.name.slice(dot):row.name+suffix;
  const key='collect-'+entry+'.bin';
  const [insert,update]=await env.DB.batch([
    statement(env,
      "WITH candidate AS (SELECT e.object_key,e.bytes,l.folder_path,CASE WHEN EXISTS(SELECT 1 FROM files f WHERE f.trashed_at IS NULL AND ((f.is_folder=0 AND coalesce(f.folder_path,'')=l.folder_path AND f.file_name=e.name COLLATE NOCASE) OR (f.is_folder=1 AND f.folder_path=(CASE WHEN l.folder_path='' THEN '' ELSE l.folder_path||'/' END)||e.name COLLATE NOCASE))) THEN ? ELSE e.name END AS display_name FROM collect_entries e JOIN collect_links l ON l.id=e.link_id WHERE e.id=? AND e.state='received' AND l.target_lost=0 AND "+TARGET+") "+
      "INSERT INTO files(id,kv_key,storage,storage_key,storage_extra,file_name,file_size,mime,folder_path,uploaded_at,created_at,updated_at,file_type) "+
      "SELECT ?,?,?,CASE WHEN ?='r2' THEN object_key ELSE ? END,?,display_name,bytes,'application/octet-stream',NULLIF(folder_path,''),"+NOW+","+NOW+","+NOW+",? FROM candidate c WHERE NOT EXISTS(SELECT 1 FROM files f WHERE f.trashed_at IS NULL AND ((f.is_folder=0 AND coalesce(f.folder_path,'')=c.folder_path AND f.file_name=c.display_name COLLATE NOCASE) OR (f.is_folder=1 AND f.folder_path=(CASE WHEN c.folder_path='' THEN '' ELSE c.folder_path||'/' END)||c.display_name COLLATE NOCASE)))",
      duplicate,entry,key,tg?key:'r2:'+key,row.backend,row.backend,key,tg?JSON.stringify(tg):null,inferFileType(row.name)),
    statement(env,"UPDATE collect_entries SET state='accepted' WHERE id=? AND state='received' AND changes()=1",entry),
  ]);
  if (!changedCount(insert) || !changedCount(update)) fail(409,'文件已处理、目录已变化或发生命名冲突。');
  invalidateFileList();
  return json({ok:true});
}
/** @param {CollectContext} context @returns {Promise<Response>} */
export async function managerRequest(context) {
  const {env,request,data}=context;
  // The Pages /api/manage middleware authenticates; a raw route invocation, v1
  // bearer, or collection capability must never substitute for admin auth.
  if (!data?.manageAuth?.authenticated) fail(401,'需要管理员登录。');
  if (!['GET','HEAD','POST'].includes(request.method)) fail(405,'不支持此操作。');
  await requireCollect(env);
  const url=new URL(request.url);
  if (request.method==='GET' || request.method==='HEAD') {
    if(url.searchParams.has('download'))return downloadEntry(context,id(url.searchParams.get('download')));
    if(request.method==='HEAD')fail(405,'不支持此操作。');
    const offset=num(Number(url.searchParams.get('offset')||0),0,10000000);
    const rows=await statement(env,'SELECT id,title,folder_path,created_at,expires_at,max_files,max_file_bytes,max_total_bytes,revoked,target_lost,backend FROM collect_links WHERE target_lost<>? ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET ?',HISTORY_CLEARED,offset).all();
    return json({links:rows.results.slice(0,50),hasMore:rows.results.length>50,defaultStorage:await preferredStorage(env),storages:{telegram:Boolean(collectTelegramConfig(env)),r2:Boolean(env.R2_BUCKET?.head)}});
  }
  const b=await adminBody(request);
  if (b.action==='create') return createLink(env,request,b);
  if(b.action==='set-default-storage'){
    if(!/** @type {readonly unknown[]} */ (['telegram','r2']).includes(b.storage))fail(400,'收件存储无效。');
    await statement(env,'INSERT INTO collect_preferences(singleton,backend) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET backend=excluded.backend',b.storage).run();
    return json({ok:true,defaultStorage:b.storage});
  }
  if (b.action==='revoke') {
    const r=await statement(env,'UPDATE collect_links SET revoked=1 WHERE id=? AND target_lost<>?',id(b.id),HISTORY_CLEARED).run();
    if (!changedCount(r)) fail(404,'未找到链接。');
    return json({ok:true});
  }
  if (b.action==='clear-record') {
    const link=id(b.id);
    if (b.confirmed!==true) fail(400,'请确认清除这条收件记录。');
    // One conditional write, never a read-then-delete. A visitor reservation
    // requires LIVE and every nonterminal or unknown state blocks detachment.
    const r=await statement(env,`
      UPDATE collect_links SET target_lost=?
      WHERE id=? AND revoked=1 AND target_lost IN (0,1)
        AND NOT EXISTS (
          SELECT 1 FROM collect_entries e WHERE e.link_id=collect_links.id
            AND e.state NOT IN ('accepted','rejected','failed','collision')
        )`,HISTORY_CLEARED,link).run();
    if (!changedCount(r)) fail(409,'请刷新收件记录，确认链接已撤销且投递均已处理。');
    return json({ok:true,cleared:true,id:link});
  }
  if (b.action==='submissions') {
    const offset=num(b.offset??0,0,10000000);
    const r=await statement(env,"SELECT e.id,e.name,e.bytes,e.state,e.created_at,l.backend AS storage FROM collect_entries e JOIN collect_links l ON l.id=e.link_id WHERE e.link_id=? AND l.target_lost<>? AND (e.state IN ('received','accepted','discard','rejected') OR (l.backend='telegram' AND e.state IN ('mp_open','mp_cleanup','tg_discard'))) ORDER BY e.created_at DESC,e.id DESC LIMIT 51 OFFSET ?",id(b.id),HISTORY_CLEARED,offset).all();
    return json({entries:r.results.slice(0,50),hasMore:r.results.length>50});
  }
  if (b.action==='accept') return acceptEntry(env,id(b.id));
  if (b.action==='reject') {
    const entry=id(b.id);
    const link=await statement(env,"SELECT l.backend FROM collect_entries e JOIN collect_links l ON l.id=e.link_id WHERE e.id=?",entry).first();
    if(link?.backend==='telegram'){
      await stopTelegramIntake(env,entry,true);
      return json({ok:true,pendingCleanup:true});
    }
    const r=await statement(env,"UPDATE collect_entries SET state='discard' WHERE id=? AND state IN ('received','discard')",entry).run();
    if (!changedCount(r)) fail(409,'文件已处理。');
    if (!await discardObject(env,entry)) fail(503,'清理未完成，可使用「重试清理」。');
    return json({ok:true});
  }
  if(b.action==='stop-telegram'){
    await stopTelegramIntake(env,id(b.id),false);
    return json({ok:true,pendingCleanup:true});
  }
  if(b.action==='telegram-locators'){
    const entry=id(b.id),row=await statement(env,"SELECT e.state,l.backend FROM collect_entries e JOIN collect_links l ON l.id=e.link_id WHERE e.id=?",entry).first();
    if(row?.backend!=='telegram'||!['mp_open','mp_cleanup','tg_discard'].includes(row.state))fail(404,'没有待清理 Telegram 文件。');
    return json({locators:await telegramCleanupRecords(env,entry)});
  }
  if(b.action==='confirm-telegram-cleanup'){
    if(b.confirmed!==true)fail(400,'需要确认已在原频道核对并删除残留。');
    await attestTelegramCleanup(env,id(b.id));
    return json({ok:true,manual:true});
  }
  if (b.action==='cleanup') {
    await statement(env,"UPDATE collect_entries SET state='failed' WHERE id IN (SELECT id FROM collect_entries WHERE state='reading' AND created_at<? ORDER BY created_at LIMIT 25)",Date.now()-CLEAN_AFTER).run();
    await statement(env,"UPDATE collect_entries SET state='abandoned' WHERE id IN (SELECT id FROM collect_entries WHERE state='writing' AND created_at<? ORDER BY created_at LIMIT 25)",Date.now()-CLEAN_AFTER).run();
    const rows=await statement(env,"SELECT id FROM collect_entries WHERE state IN ('discard','abandoned') AND cleanup_after<=? ORDER BY cleanup_after,created_at,id LIMIT 5",Date.now()).all();
    let bucketPromise;
    const originalR2=()=>bucketPromise??=(boundBucket(env).catch(()=>null));
    let cleaned=0;
    for (const r of rows.results) {
      const bucket=await originalR2();
      if (bucket && await discardObject(env,r.id,bucket)) cleaned++;
      else await statement(env,"UPDATE collect_entries SET cleanup_after=? WHERE id=? AND state IN ('discard','abandoned')",Date.now()+60000,r.id).run();
    }
    const multipart=await cleanupMultipart(env,originalR2);
    return json({examined:rows.results.length+multipart.examined,cleaned:cleaned+multipart.cleaned});
  }
  fail(400,'未知操作。');
}
