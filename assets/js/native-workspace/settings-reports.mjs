// @ts-check
// Explicitly opened administrative reports. Project display fields only; never retain connection errors or room credentials.
/** @param {unknown} v @returns {number|null} Finite non-negative counters only. */
const count=v=>typeof v==='number' && Number.isFinite(v) && v>=0?v:null;
/** @param {unknown} v @param {number} max @returns {string} */
const safeText=(v,max)=>typeof v==='string'?v.slice(0,max):'';
const opsLabels={read:'读取',write:'写入',delete:'删除',list:'列举',classA:'A 类操作',classB:'B 类操作',rowsRead:'读取行',rowsWritten:'写入行'};
// Known business tables only: arbitrary SQL/error/provider text is not a display label.
export const USAGE_TABLES=Object.freeze(('files bundles bundle_files bundle_visitor_key api_tokens token_stats pastes audit_logs airdrop_sessions airdrop_stats file_thumbs api_idempotency '+
  'airdrop_join_limits show_entries upload_parts vault_records telegram_upload_guards webdav_mount file_trash_mirror auth_sessions auth_passkeys auth_passkey_transactions folder_trash '+
  'deployment_d1_upgrade deployment_d1_imported airdrop_temp_cleanup file_r2_moves telegram_upload_cooldowns telegram_upload_sessions telegram_channel_permits collect_bucket '+
  'collect_links collect_entries collect_multipart collect_multipart_parts collect_preferences staged_upload_sessions guest_upload_daily airdrop_room_daily').split(' '));
function source(label,data,allowedOps,kind,plan) {
  const st=data?.storage,available=!!st && !data.error,details=[],tables=[];
  const metric=(label,value,unit='count')=>details.push({label,value:count(value),unit});
  if(available && kind==='kv')metric('键数量',st.keyCount);
  if(available && kind==='r2'){
    metric('对象数',st.objectCount);metric('分片上传数',st.uploadCount);
    metric('文件数据',st.payloadSize,'bytes');metric('元数据',st.metadataSize,'bytes');
    if(count(data.unclassifiedOperations)>0)metric('未归类操作（A/B 总数未确认）',data.unclassifiedOperations);
  }
  if(available && kind==='d1'){
    metric('已存在的业务表',st.tableCount);metric('预期的业务表',st.expectedTableCount);
    metric('读查询次数',data.queries?.read);metric('写查询次数',data.queries?.write);
    for(const name of USAGE_TABLES)if(Object.hasOwn(st.rowsByTable||{},name))tables.push({name,rows:count(st.rowsByTable[name])});
  }
  const paid=plan?.type==='paid'&&!plan?.detectionError;
  return {label,available,estimated:st?.sizeEstimated===true,bytes:available && !st.sizeEstimated?count(st.usedBytes):null,
    totalBytes:available?count(st.totalBytes):null,metered:available && paid && st.totalBytes===null && kind!=='d1',
    period:kind==='r2'?'当月':plan?.detectionError?'周期按默认额度估算':paid?'本月':plan?.type==='free'?'今日':'周期未确认',
    details,tables,analyticsUnavailable:kind==='d1'&&!!data.analyticsError,
    schema:kind==='d1'&&typeof data.schema?.healthy==='boolean'?data.schema.healthy:null,
    ops:!available||!data?.operations?null:allowedOps.flatMap(k=>{
      const o=data.operations[k];return o ? [{label:opsLabels[k],used:count(o.used),limit:count(o.limit),remaining:count(o.remaining)}]:[];
    })};
}
const CONNECTIONS={telegram:'Telegram',kv:'KV',r2:'Cloudflare R2',s3:'S3',discord:'Discord',huggingface:'Hugging Face',github:'GitHub',webdav:'WebDAV 存储'};
/** Keep fixed labels and triage states only; upstream messages can contain private provider identifiers.
 * @param {{capabilities?:unknown} & Partial<Record<keyof typeof CONNECTIONS,{configured?:boolean,connected?:boolean}>>} d
 * @returns {Array<{label:string,state:'unverified'|'connected'|'failed'|'unconfigured'}>} */
export function connectionReport(d){
  if(!Array.isArray(d?.capabilities))throw Error('INVALID');
  return Object.entries(CONNECTIONS).map(([id,label])=>{
    const item=d[id],fields=item&&typeof item.configured==='boolean'&&typeof item.connected==='boolean';
    const state=!fields?'unverified':item.configured?(item.connected?'connected':'failed'):(item.connected?'unverified':'unconfigured');
    return {label,state}; // Never expose raw upstream error text, bucket/repository names or bot identities.
  });
}
export function usageReport(d){
  if(d?.success!==true || !Array.isArray(d.r2))throw Error('INVALID');
  const sources=[];
  if(d.kv)sources.push(source('KV',d.kv,['read','write','delete','list'],'kv',d.plan));
  for(const b of d.r2){if(b && typeof b==='object')sources.push(source('R2 · '+(safeText(b.bucketName||b.binding,120)||'未标识桶'),b,['classA','classB'],'r2',d.plan));}
  if(d.d1)sources.push(source('D1',d.d1,['rowsRead','rowsWritten'],'d1',d.plan));
  return {sources,plan:d.plan?.detectionError?'未确认（后端按默认额度估算）':d.plan?.type==='paid'?'付费计划':d.plan?.type==='free'?'免费计划':'未确认',
    date:safeText(d.date,80),next:safeText(d.resetAt,80)};
}
export function airdropReport(d){
  const s=d?.stats,backend=safeText(d?.backend?.label,80);
  if(!s || d.statsError)return {loaded:false,backend};
  if(!Array.isArray(s.recent)||!Array.isArray(s.byDay))throw Error('INVALID');
  return {loaded:true,backend,range:count(s.range),total:count(s.total),completed:count(s.completed),failed:count(s.failed),
    guests:count(s.guestCount),rate:count(s.successRate)!==null&&s.successRate<=100?s.successRate:null,bytes:count(s.bytes),active:count(s.activeSessions),days:s.byDay.map(r=>({day:safeText(r.day,16),total:count(r.total),completed:count(r.completed)})),
    recent:s.recent.map(r=>({name:safeText(r.fileName,256),count:count(r.fileCount),size:count(r.totalSize??r.fileSize),outcome:safeText(r.outcome,25),
      guest:r.isGuest===true,at:count(r.createdAt),duration:count(r.completedAt)>0&&count(r.createdAt)>0&&r.completedAt>=r.createdAt?r.completedAt-r.createdAt:null}))};
}

const issues={file_identity:'文件标识对应不同记录',file_metadata:'文件元数据不一致',file_origin:'文件来源未确认',file_identity_or_slug:'文件标识或短链冲突',
  bundle_slug:'合集与文件短链冲突',bundle:'合集成员或元数据不完整',bundle_origin:'合集来源未确认',bundle_members_unverified:'合集成员未核验',
  folder_origin:'目录来源未确认',token_origin:'令牌来源未确认',paste_origin:'粘贴来源未确认',token:'令牌缺少摘要',vault:'密码库密文格式未识别',
  vault_revision:'密码库修订或密文不一致',kv_trash:'回收站仍有待处理记录',schema:'表结构核对未通过',invalid_record:'记录格式未识别'};
const recordTypes={file:'文件',folder:'目录',bundle:'合集',token:'令牌',paste:'粘贴',token_stat:'使用统计',vault:'密码库密文',audit:'审计',tree:'回收站'};
// Never place a migration key or backend error in component state. Only bounded hash samples are accepted.
export function migrationDiagnostics(raw){
  const review=raw.phase==='review',ready=raw.phase==='ready',src=review?raw.locators:ready?raw.cleanup?.locators:null;
  const codes=Array.isArray(src)?src.slice(0,16).flatMap(x=>typeof x?.locator==='string'&&/^[0-9a-f]{16}$/.test(x.locator)?
    [{code:x.locator,label:review?(Object.hasOwn(issues,x.kind)?issues[x.kind]:'待复核的历史记录'):(Object.hasOwn(recordTypes,x.recordType)?recordTypes[x.recordType]:'旧记录')+'：无法确认与 D1 等价，已保留'}]:[]):[];
  const conflicts=review&&raw.conflicts?Object.entries(issues).flatMap(([kind,label])=>{
    const n=count(raw.conflicts[kind]);return n>0?[{label,n}]:[];}):[];
  return {codes,conflicts,readyAt:ready?count(raw.readyAt):null,deleted:ready?count(raw.cleanup?.deleted):null};
}
export async function matchLocalMigrationKey(rawKey,codes,cryptoImpl=globalThis.crypto){
  if(typeof rawKey!=='string'||!rawKey||rawKey.length>2048||!codes.length)return '';
  if(!cryptoImpl?.subtle)return '当前浏览器无法计算编号，请通过 HTTPS 打开。';
  try{const digest=await cryptoImpl.subtle.digest('SHA-256',new TextEncoder().encode(rawKey));
    const code=Array.from(new Uint8Array(digest,0,8),b=>b.toString(16).padStart(2,'0')).join('');
    return codes.some(r=>r.code===code)?'与当前样本编号匹配：'+code:'不在当前样本中；不能据此判断这条记录没有差异。';
  }catch{return '未能在本机计算编号。';}
}
