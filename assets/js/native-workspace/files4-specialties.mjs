// @ts-check
import {isFolderPath} from './files2-controller.mjs';
import {fileAction} from './files3-actions.mjs';

/** @typedef {import('./files2-controller.mjs').FileEntry & {r2MoveSource?:boolean}} File */
/** @typedef {import('./files2-controller.mjs').FilesWorkspace} Workspace */
/** @typedef {{kind:'file',row:File}|{kind:'folder',path:string}} Selection */
/** @typedef {{mayFile:(file:File)=>boolean,mayFolder:(path:string)=>boolean,refresh:()=>unknown|Promise<unknown>}} Authority */
/** @typedef {{kind:string,status:string,message:string,confirmed:number,total:number,bytes:number|null,byteTotal:number|null,undo:any[],continuation:any,preview:Selection[]}} Result */
const encoder=new TextEncoder();
export const MAX_SELECTION=100;
export const MOVE_STEPS=64;
function safeKey(s){return typeof s==='string'&&s!==''&&s!=='.'&&s!=='..'&&!/[\x00-\x1f\x7f]/u.test(s)&&encoder.encode(s).length<=512;}
const inside=(path,root)=>path===root||path.startsWith(root+'/');
const pathValid=s=>isFolderPath(s)&&encoder.encode(s).length<=512;

/** A folder owns all selected descendants. Refuse malformed items instead of silently excluding them.
 * @param {Selection[]} selected @returns {Selection[]}
 */
export function planMixedSelection(selected){
  if(!Array.isArray(selected)||selected.length>MAX_SELECTION)throw Error('最多处理 100 个已选条目。');
  /** @type {Map<string,Selection>} */ const nodes=new Map();
  /** @type {Map<string,Selection>} */ const files=new Map();
  for(const item of selected){
    if(item?.kind==='folder'&&item.path&&pathValid(item.path))nodes.set(item.path,item);
    else if(item?.kind==='file'&&safeKey(item.row?.name)&&pathValid(item.row.metadata?.folderPath))files.set(item.row.name,item);
    else throw Error('某个选择不再可核对，请刷新后重新选择。');
  }
  const roots=[...nodes.keys()].sort((a,b)=>a.length-b.length||a.localeCompare(b)).filter(path=>
    ![...nodes.keys()].some(parent=>parent!==path&&inside(path,parent)));
  return [...roots.map(root=>nodes.get(root)),...[...files.values()].filter(item=>item.kind==='file'&&!roots.some(root=>inside(item.row.metadata.folderPath,root)))];
}

/** @param {File} row */
export function mayMoveTelegram(row){
  return Boolean(row?.r2MoveSource===true&&safeKey(row.id)&&safeKey(row.name)&&['telegram','kv'].includes(row.metadata?.storageType));
}
/** @returns {Result} */
export function specialtyState(){return {kind:'',status:'',message:'',confirmed:0,total:0,bytes:null,byteTotal:null,undo:[],continuation:null,preview:[]};}
const count=n=>Number.isSafeInteger(n)&&n>=0;
const hasProgress=b=>b?.success===true&&typeof b.done==='boolean'&&count(b.bytes)&&count(b.total)&&b.bytes<=b.total&&(!b.done||b.bytes===b.total);
const rowName=r=>String(r.metadata.fileName||r.name);
const definite=[400,401,403,404,409,415,429];

class OperationStop extends Error {
  /** @param {string} status @param {string} message */
  constructor(status,message){super(message);this.status=status;}
}

/** Must share a one-per-workspace instance across Files appearances. An unverified or unknown write is never replayed.
 * @param {Workspace} ws @param {Authority} authority @param {Result} state
 * @param {{begin?:(options:any)=>any}} [transferCenter]
 */
export function createFileSpecialties(ws,authority,state,transferCenter){
  let revision=0,contextRevision=0,running=false;
  const known=()=>ws.auth.status==='admin'&&!ws.auth.checking&&!ws.auth.covered&&ws.route.section==='files'&&ws.route.tool!=='trash';
  const session=()=>ws.auth.status==='admin';
  const route=()=>[ws.route.section,ws.route.path,ws.route.category,ws.route.q,ws.route.scope,ws.route.storage,ws.route.tool,ws.route.locate,/** @type {any} */(ws.route).favorite];
  const valid=item=>item.kind==='file'?authority.mayFile(item.row):authority.mayFolder(item.path);
  function forget(){revision++;Object.assign(state,specialtyState());}
  // Stop before the next mutation even if the user returns to the same route before this receipt.
  function interrupt(){contextRevision++;if(state.preview.length)state.preview=[];}
  const available=()=>known()&&!running&&!['unknown','pending'].includes(state.status);
  const reviewed=()=>{if(known()&&!running&&['unknown','pending'].includes(state.status)){
    Object.assign(state,specialtyState(),{status:'reviewed',message:ws.feedback?.('已结束核对；未自动重发或继续任何操作。','info')??'已结束核对；未自动重发或继续任何操作。'});return true;
  }return false;};
  async function send(url,body,same){
    let r,b;
    try{r=await ws.verifiedFetch(url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});}
    catch{throw new OperationStop('unknown','没有收到可信回执。刷新核对实际状态，不会自动重发。');}
    if(!same())throw new OperationStop('unknown','会话状态已变化。');
    if(!r.ok){
      if(definite.includes(r.status))throw new OperationStop('rejected',r.status===429?'服务端限流。请等待冷却并核对后手动继续。':`服务器拒绝本步（HTTP ${r.status}）。请核对状态后再操作。`);
      throw new OperationStop('unknown','没有收到可信回执。刷新核对实际状态，不会自动重发。');
    }
    try{b=await r.json();}catch{throw new OperationStop('unknown','响应没有可核对的回执。');}
    if(!same())throw new OperationStop('unknown','会话状态已变化。');
    return b;
  }
  async function action(kind,total,run,track=null){
    if(!available())return false;
    const epoch=ws.auth.epoch,rev=revision,context=contextRevision,source=route();
    const same=()=>session()&&ws.auth.epoch===epoch&&revision===rev;
    const still=()=>same()&&known()&&context===contextRevision&&route().every((v,i)=>v===source[i]);
    running=true;Object.assign(state,specialtyState(),{kind,total,status:'running'});
    // Waiting status lives in the top capsule; the inline message is only the
    // fallback when no capsule can be shown. Never report success early: the
    // capsule text mirrors the same waiting/confirmed counts as before.
    let progress=null,progressTried=false;
    const note=text=>{
      if(progress){progress.update(text);state.message='';return;}
      if(progressTried){state.message=text;return;}
      progressTried=true;
      state.message=ws.feedback?.(text,'info',{duration:300000,onProgressReady:c=>{progress=c;}})??text;
    };
    const endProgress=()=>{progress?.dismiss();progress=null;};
    note('等待服务器回执…');
    const transaction={same,still,send:(url,body)=>send(url,body,same)};
    let began=false;
    const live={task:/** @type {{finish?:(result:any)=>void}|null} */(null)};
    try{
      await run(transaction,(url,body)=>{began=true;return transaction.send(url,body);},()=>{
        if(track&&!live.task)live.task=transferCenter?.begin?.(track)||null;
        return live.task;
      },note);
      endProgress();
      if(!same())return false;
      live.task?.finish?.({status:'done',bytes:state.bytes,total:state.byteTotal,detail:state.message});
      state.status='done';
      if(still()&&(kind!=='move-r2'||!state.message.includes('回收有警告'))){
        state.message=ws.feedback?.(state.message)??state.message;
      }
      return true;
    }catch(e){
      endProgress();
      const status=e instanceof OperationStop?e.status:began?'unknown':'rejected';
      const message=e instanceof OperationStop?e.message:'本次没有可核对的完成回执。';
      live.task?.finish?.({status:status==='rejected'?'failed':status==='paused'?'handed-off':'unknown',detail:same()?message:'会话已变化，请重新核对任务。'});
      if(same()){
        state.status=status;
        // Batch deletion failure surfaces in the top capsule like its success.
        // The inline line remains as fallback, and as partial-progress detail
        // when some items were already confirmed.
        if(kind==='trash-mixed'&&still()){
          const fallback=ws.feedback?.(message,'error')??message;
          state.message=state.confirmed?message:fallback;
        }else state.message=message;
        // Only an acknowledged prefix may stay hidden through the readback.
        if(kind==='trash-mixed')state.preview=still()?state.preview.slice(0,state.confirmed):[];
      }
      return false;
    }finally{
      if(began&&still())try{await authority.refresh();}catch{}
      if(same()&&state.preview.length)state.preview=[];
      running=false;
    }
  }
  /** @param {File} row */
  function favorite(row){
    if(!authority.mayFile(row)||!safeKey(row.name))return false;
    return action('favorite',1,async({still},request)=>{
      if(!still()||!authority.mayFile(row))throw new OperationStop('rejected','目标已变化，未提交。');
      const b=await request('/api/manage/toggleLike/'+encodeURIComponent(row.name),{});
      if(b?.success!==true||b.key!==row.name||typeof b.liked!=='boolean')throw new OperationStop('unknown','未收到确切的收藏状态，请刷新核对。');
      state.confirmed=1;state.message=b.liked?'已加入收藏。':'已取消收藏。';
    });
  }
  /** @param {File} row */
  function moveR2(row){
    if(!authority.mayFile(row)||!mayMoveTelegram(row))return false;
    return action('move-r2',1,async({still},request,begin,note)=>{
      if(!still()||!authority.mayFile(row))throw new OperationStop('rejected','目标已变化，未提交。');
      let options;
      try{
        const response=await ws.verifiedFetch('/api/manage/upload/options',{cache:'no-store',headers:{Accept:'application/json'}});
        if(!response.ok)throw Error();
        options=(await response.json()).options;
      }catch{throw new OperationStop('rejected','无法确认 R2 配置，未启动迁移。');}
      if(!Array.isArray(options)||!options.some(node=>node?.id==='r2'))throw new OperationStop('rejected','R2 未配置，未启动迁移。');
      let task;
      for(let i=0;i<MOVE_STEPS;i++){
        if(!still()||(i===0&&!authority.mayFile(row)))throw new OperationStop(i?'paused':'rejected',i?'已停止请求下一步。已确认的进度保留，需手动继续。':'目标已变化，未提交。');
        if(i===0)task=begin();
        const b=await request('/api/manage/files/move-r2',{id:row.name,start:i===0});
        if(!hasProgress(b)||(state.byteTotal!==null&&state.byteTotal!==b.total)||
            (state.bytes!==null&&(b.bytes<state.bytes||(!b.done&&b.bytes===state.bytes)))){
          throw new OperationStop('unknown','迁移进度无法核对。请刷新文件列表，不会自动重发。');
        }
        state.bytes=b.bytes;state.byteTotal=b.total;
        if(b.done){
          state.confirmed=1;
          state.message=b.warning?'已移动到 R2；Telegram 源副本回收有警告，请在回收站核对。':'已移动到 R2，原链接继续有效；Telegram 源副本已进入回收站。';
          return;
        }
        state.message=b.bytes===b.total?'正在核对存储回执…':'正在移动到 R2…';
        note(state.message);
        task?.update?.({bytes:b.bytes,total:b.total,detail:state.message});
      }
      throw new OperationStop('paused','已达到单次迁移步骤上限。已确认进度保留，请手动继续。');
    },{kind:'move',name:rowName(row),status:'running',detail:'正在移动到 R2'});
  }
  /** @param {Selection[]} snapshot */
  function trashBatch(snapshot){
    let targets;
    try{targets=planMixedSelection(snapshot);}catch{return false;}
    if(!targets.length||!snapshot.every(valid))return false;
    return action('trash-mixed',targets.length,async({still},request,_begin,note)=>{
      // Presentation only. The original selection and authority checks below
      // remain intact. A directory may start a long-running job: never hide it
      // or infer its contents from a prefix before its own exact receipt.
      const files=targets.filter(t=>t.kind==='file');
      state.preview=files;
      for(const target of targets){
        if(!still()||!valid(target))throw new OperationStop('paused','其余选择未提交；已确认的回收结果保留。');
        const isFile=target.kind==='file',id=isFile?target.row.name:target.path;
        const cmd=fileAction(isFile?'trash-file':'trash-folder',{kind:target.kind,id,label:isFile?rowName(target.row):id});
        const b=await request(cmd.url,cmd.body);
        let result;
        try{result=cmd.success(b,'');}catch{throw new OperationStop('unknown','回收结果待核对，余下条目未提交。');}
        if(result.pending){
          if(!result.continuation||result.continuation.id!==cmd.body.operation||b.entry?.folderPath!==id)throw new OperationStop('unknown','目录任务身份未能核对，未提交余下条目。');
          state.continuation={...result.continuation,path:id};
          throw new OperationStop('pending','已有目录任务待继续。请在回收站核对同一任务；余下条目未提交。');
        }
        if(!isFile&&result.undo?.id!==cmd.body.operation)throw new OperationStop('unknown','目录回收回执不匹配，未提交余下条目。');
        state.confirmed++;state.undo=[...state.undo,result.undo];
        if(state.confirmed<targets.length)note(`等待服务器回执… 已确认 ${state.confirmed} 项。`);
        if(!isFile&&still())state.preview=[...targets.slice(0,state.confirmed),...files];
      }
      state.message=`已确认将 ${state.confirmed} 项移入回收站。`;
    });
  }
  return {available,forget,interrupt,reviewed,favorite,moveR2,trashBatch};
}
