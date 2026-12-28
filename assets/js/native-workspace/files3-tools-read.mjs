// @ts-check
/** The native file tools do not copy a legacy Vue app. Each local panel explicitly opens
 * just its own protected read, reusing the Pages route + workspace session boundary. */
/** @typedef {'shares'|'bundles'|'links'|'inbox'|'trash'} Kind */
/** @typedef {{auth:{status:string,epoch:number},route:{section:string,path?:string},feedback?:(text:string,tone?:'success'|'info'|'warn'|'error',opts?:{action?:()=>void,actionLabel?:string,duration?:number,onProgressReady?:(controls:{update:(message:string)=>void,dismiss:()=>void})=>void})=>string,verifiedFetch:(url:string,init:RequestInit)=>Promise<Response>}} Admin */
const fields={
  shares:['kvKey','fileName','fileSize','fileType','storageType','shareSlug','shareExpiresAt','passwordProtected','shareTitle','shareDescription','active','expired'],
  bundles:['slug','title','description','type','folderShare','folderPath','includeSubfolders','fileCount','missingCount','expiresAt','passwordProtected','active','expired'],
  links:['id','title','folder_path','created_at','expires_at','max_files','max_file_bytes','max_total_bytes','revoked','target_lost','backend'],
  inbox:['id','name','bytes','state','created_at','storage'],
  trash:['id','kind','name','folderPath','size','storage','trashedAt','purging','processing','operation'],
};
const ids={shares:'kvKey',bundles:'slug',links:'id',inbox:'id',trash:'id'};
const collectId = id => typeof id==='string' && /^[0-9a-f]{32}$/u.test(id);
/** @returns {{kind:Kind|'',link:string,rows:Record<string,any>[],stats:Record<string,number>|null,next:number|null, busy:boolean,ready:boolean,error:string,backends:{telegram:boolean,r2:boolean}|null,defaultStorage:string}} */
export function fileToolState() { return {kind:'',link:'',rows:[],stats:null,next:null,busy:false,ready:false,error:'',backends:null,defaultStorage:''}; }
/** Validate display fields, not raw backend records. No session token, share password/hash, temporary
 * receipt URL or Collect fragment should ever enter this long-lived listing state.
 * @param {Kind} kind @param {any} record */
function project(kind,record) {
  if (kind==='trash' && record && record.kind===undefined) record={...record,kind:'file'}; // Historical/actual file rows omit kind; folder rows are explicit.
  const id=record?.[ids[kind]];
  if (typeof id!=='string' || !id || (['links','inbox'].includes(kind) && !collectId(id)) ||
      (kind==='trash' && (!['file','folder'].includes(record.kind) || !Number.isSafeInteger(record.trashedAt) || record.trashedAt<=0))) throw Error();
  const result=Object.fromEntries(fields[kind].filter(k=>['string','number','boolean'].includes(typeof record[k])).map(k=>[k,record[k]]));
  if (kind==='shares' || kind==='bundles') {
    const key=kind==='bundles' ? result.slug : result.shareSlug || result.kvKey;
    if (key==='.' || key==='..') throw Error();
    result.sharePath='/s/'+encodeURIComponent(key); // Only the corresponding independent same-origin landing page.
  }
  return result;
}
/** Accept the existing server summary only when it describes this complete list. Missing data is not zero.
 * @param {Kind} kind @param {any} body @param {number} count @returns {Record<string,number>|null} */
export function shareSummary(kind,body,count){
  if(kind!=='shares'&&kind!=='bundles')return null;
  const stats=body?.stats,keys=['total','active','expired','passwordProtected',...(kind==='bundles'?['totalFiles','missingFiles']:[])];
  if(!stats||body.success!==true||body.count!==count||stats.total!==count||
    !keys.every(k=>Number.isSafeInteger(stats[k])&&stats[k]>=0)||stats.active+stats.expired!==count||stats.passwordProtected>count)return null;
  return Object.fromEntries(keys.map(k=>[k,stats[k]]));
}
const listKeys={shares:'shares',bundles:'bundles',links:'links',inbox:'entries',trash:'entries'};
/** @param {Kind} kind @param {number} offset @param {string} link */
function request(kind,offset,link) {
  const headers={Accept:'application/json'};
  switch(kind) {
    case 'shares':return {url:'/api/manage/shares?includeStats=1',init:{headers}};
    case 'bundles':return {url:'/api/manage/share-bundles?includeStats=1',init:{headers}};
    case 'links':return {url:'/api/manage/collect?offset='+offset,init:{headers}};
    case 'trash':return {url:'/api/manage/trash?offset='+offset,init:{headers}};
    case 'inbox':return {url:'/api/manage/collect',init:{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({action:'submissions',id:link,offset})}}; // Existing read contract, not an intake or acceptance write.
  }
}
/** @param {Admin} ws @param {ReturnType<typeof fileToolState>} state @param {'files'|'shares'} [owner] */
export function createFileToolsReader(ws,state,owner='files') {
  let epoch=ws.auth.epoch;
  /** @type {AbortController|null} */ let job=null;
  const admitted=()=>ws.auth.status==='admin' && ws.auth.epoch===epoch && ws.route.section===owner;
  const close=()=>{job?.abort();job=null;Object.assign(state,fileToolState());epoch=ws.auth.epoch;};
  /** @param {number} offset */
  async function read(offset) {
    const kind=state.kind,link=state.link;
    if (!admitted() || !kind || job) return;
    const own=job=new AbortController(); const same=()=>job===own && admitted() && kind===state.kind && link===state.link;
    state.busy=true;state.error='';
    try {
      const {url,init}=request(kind,offset,link);
      const res=await ws.verifiedFetch(url,{...init,cache:'no-store',signal:own.signal});
      if (!res.ok) throw Error();
      const body=await res.json(); if (!same()) return;
      if (body?.success===false || body?.ok===false || !Array.isArray(body?.[listKeys[kind]])) throw Error();
      const records=body[listKeys[kind]].map(row=>project(kind,row));
      let next=null;
      if (kind==='links' || kind==='inbox') {
        if (records.length>50 || typeof body.hasMore!=='boolean' || (body.hasMore && !records.length)) throw Error();
        next=body.hasMore ? offset+records.length : null;
      } else if (kind==='trash') {
        if (body.next!==null && (!Number.isSafeInteger(body.next) || body.next<=offset || body.next>100000)) throw Error();
        next=body.next;
      }
      if (kind==='links' && !offset) {
        state.backends=body.storages ? {telegram:body.storages.telegram===true,r2:body.storages.r2===true} : null;
        state.defaultStorage=['telegram','r2'].includes(body.defaultStorage) ? body.defaultStorage : '';
      }
      const map=new Map();
      for (const row of [...(offset ? state.rows : []),...records]) map.set((kind==='trash'?row.kind+':':'')+row[ids[kind]],row);
      state.rows=[...map.values()];state.stats=shareSummary(kind,body,map.size);state.next=next;state.ready=true;
    } catch { if (same()){state.stats=null;state.error='此列表未能读取，不能据此判定为空。';} }
    finally { if(job===own){job=null;state.busy=false;} }
  }
  /** @param {Kind} kind @param {string} [link] */
  function open(kind,link='') {
    // Retain an inert bin until the replacement list arrives, so confirmed
    // restores and permanent deletions can leave their original positions.
    if(kind==='trash'&&state.kind==='trash'&&state.ready&&admitted()){
      job?.abort();job=null;state.next=null;
      return read(0);
    }
    close();
    if (!admitted() || (owner==='shares'&&kind==='trash') || !Object.hasOwn(fields,kind) || (kind==='inbox' && !collectId(link))) return;
    state.kind=kind;state.link=kind==='inbox' ? link : '';return read(0);
  }
  return {open,close,next:()=>state.next!==null && read(state.next),retry:()=>read(state.ready ? state.next??0 : 0)};
}
