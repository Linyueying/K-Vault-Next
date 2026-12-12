// @ts-check
import { isD1Required } from './d1-authority.js';
import { deriveIndexId, putKvFileMetadata } from './file-record.js';
import { getFileRecord, isD1Enabled, updateFileMetadataFields } from './metadata-d1.js';
import { invalidateFileList, isFolderMarker, normalizeFolderPath, shouldIncludeKey } from './file-list.js';
import { purgeByteCache } from './byte-cache.js';

/** @typedef {{key:string,id?:string,name:string,folder:string,time:number}} ExactFile */
const plain=(v,n)=>typeof v==='string'&&v.length<=n&&!/[\x00-\x1f\x7f]/u.test(v);
const path=v=>plain(v,2048)&&(v===''||(!v.includes('\\')&&v.split('/').every(p=>p&&p===p.trim()&&p!=='.'&&p!=='..')));
const ident=v=>plain(v,512)&&v&&v!=='.'&&v!=='..'&&new TextEncoder().encode(v).length<=512;
const result=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const bad=()=>result({success:false,error:'文件或目录条件无效。'},400);
const changed=()=>result({success:false,error:'文件或目录已变化，请重新读取后核对。'},409);
const unknown=()=>result({success:false,error:'无法确认更改结果，请重新读取后核对。'},503);
const same=(m,t)=>m&&!m.folderMarker&&!m.trashedAt&&m.fileName===t.name&&(m.folderPath??m.path??'')===t.folder&&Number(m.TimeStamp)===t.time;

/** A real KV directory may exist only through descendants, without a marker or a storable fstat
 * snapshot. Rare write-time fallback only: bounded pages, no accumulation, stop on a live witness.
 * @param {any} kv @param {string} folder @returns {Promise<boolean|null>} */
async function kvFolderExists(kv,folder){
  const markerName='folder:'+folder;
  if(new TextEncoder().encode(markerName).length<=512){
    const m=(await kv.getWithMetadata(markerName))?.metadata;
    if(m?.folderMarker&&!m.trashedAt&&(m.folderPath??folder)===folder)return true;
  }
  const tree=(await kv.getWithMetadata('fstat:__index__'))?.metadata;
  if(tree?.version===1&&tree.folders&&Object.hasOwn(tree.folders,folder))return true;
  if(typeof kv.list!=='function')return null;
  const isWitness=item=>{
    if(!item?.name||item.metadata?.trashedAt)return false;
    const m=item.metadata||{};
    const p=isFolderMarker(item)?normalizeFolderPath(m.folderPath||(item.name.startsWith('folder:')?item.name.slice(7):'')):
      shouldIncludeKey(item)?normalizeFolderPath(m.folderPath||m.path||''):'';
    return p===folder||p.startsWith(folder+'/');
  };
  let cursor,witnessReads=0;
  // Keep a confirmed move within an explicit per-request budget; exhaustion is inconclusive, never 'missing'.
  for(let n=0;n<8;n++){
    const page=await kv.list({limit:256,...(cursor?{cursor}:{})});
    if(!Array.isArray(page?.keys))return null;
    for(const item of page.keys){
      if(!isWitness(item))continue;
      if(witnessReads++>=4)return null;
      const live=await kv.getWithMetadata(item.name);
      if(live&&live.metadata&&isWitness({name:item.name,metadata:live.metadata}))return true;
    }
    if(page.list_complete===true)return false;
    if(!page.cursor||page.cursor===cursor)return null;
    cursor=page.cursor;
  }
  return null;
}

/** Apply one explicitly pinned native organizer mutation; old clients keep their original route.
 * No filename fallback, URL decoding, upsert-on-conflict, or new store after a failed authoritative read.
 * @param {any} env @param {URL} url @param {ExactFile} t @param {{kind:'rename'|'move',value:string}} change */
export async function changeExactFile(env,url,t,change) {
  if(!t||!ident(t.key)||!plain(t.name,2048)||!t.name||!path(t.folder)||!Number.isSafeInteger(t.time)||t.time<=0||
    (Object.hasOwn(t,'id')&&!ident(t.id)))return bad();
  const rename=change.kind==='rename',v=change.value;
  if(rename ? (!plain(v,180)||!v||v!==v.trim()||v===t.name||/[\\/]/u.test(v)||v==='.'||v==='..'||
      url.pathname!=='/api/manage/editName/'+encodeURIComponent(t.key)) : (!path(v)||v===t.folder))return bad();
  if(!shouldIncludeKey({name:t.key,metadata:{fileName:t.name,TimeStamp:t.time}}))return bad();
  const patch=rename?{fileName:v}:{folderPath:v};
  const id=t.id||deriveIndexId(t.key);
  if(isD1Enabled(env)) {
    const found=await getFileRecord(env,id,{strict:true});
    if(!found||found.trashedAt||found.kvKey!==t.key||!same(found.record?.metadata,t))return changed();
    const r=await updateFileMetadataFields(env,id,patch,{expectedFile:t,existingFolder:rename?'':v});
    if(!r.ok)return unknown();
    if(r.updated!==1)return changed();
    // Mirror only the same *current* D1 row, never reconstitute a snapshot after the change.
    const latest=await getFileRecord(env,id,{strict:true});
    if(!latest||latest.trashedAt||latest.kvKey!==t.key||!same(latest.record?.metadata,
      {...t,...(rename?{name:v}:{folder:v})}))return unknown();
    await putKvFileMetadata(env,t.key,latest.record.metadata);
    // The target already existed at the conditional UPDATE. Do not recreate a marker that another tab may have just recycled.
  } else {
    // A previously indexed row or an authoritative store outage must never be silently mutated via KV.
    if(t.id||await isD1Required(env)||!env.img_url?.getWithMetadata||!env.img_url?.put)return unknown();
    if(!rename&&v){
      const exists=await kvFolderExists(env.img_url,v);
      if(exists===null)return result({success:false,submitted:false,code:'FOLDER_TARGET_UNVERIFIED',error:'未能确认目标目录，本次没有移动。'},422);
      if(!exists)return changed();
    }
    // KV has no compare-and-swap. Recheck the exact key immediately before its write; do not probe aliases.
    const original=await env.img_url.getWithMetadata(t.key);
    const m=original?.metadata;
    if(!same(m,t))return changed();
    await env.img_url.put(t.key,original.value??'',{metadata:{...m,...patch}});
    // Preserve a preexisting marker, including its metadata. An implicit directory stays implicit.
    if(!rename)await env.img_url.delete('fstat:__index__');
  }
  invalidateFileList();
  if(rename) {
    await purgeByteCache(url.origin,[id,t.key]);
    return result({success:true,key:t.key,fileName:v});
  }
  return result({success:true,key:t.key,targetFolderPath:v,requested:1,moved:1,notFound:[]});
}
