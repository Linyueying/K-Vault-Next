// @ts-check
import { isFolderPath } from './files2-controller.mjs';
/** @typedef {import('./files3-tools-read.mjs').Admin} Admin */
const binary=1024*1024;
const finite=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const safeKey=v=>typeof v==='string' && v!=='' && v!=='.' && v!=='..' && !/[\x00-\x1f\x7f]/u.test(v) && new TextEncoder().encode(v).length<=512;
const collectId=v=>typeof v==='string'&&/^[a-f0-9]{32}$/u.test(v);
const treeId=v=>typeof v==='string'&&/^tree:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(v);
function insist(value,message='目标无效，请重新读取列表。'){if(!value)throw Error(message);}
const simple=(v,max)=>{insist(typeof v==='string'&&[...v].length<=max,'文字过长或格式无效。');return v.trim();};
const statuses={accept:['received'],reject:['received','discard'], 'stop-telegram':['mp_open'], 'confirm-telegram-cleanup':['mp_cleanup','tg_discard']};
/** @typedef {{kind:string,subject:string,warning:string,lock:string,url:string,method?:'POST'|'PUT',body:Record<string,any>,target:string,success:(b:any,origin:string)=>Record<string,any>}} Command */
/** Only a same-origin standalone share, never a direct-link substitute. @param {unknown} raw @param {string} origin */
function short(raw,origin){if(typeof raw!=='string'||!/^\/s\/[^/\\?#\x00-\x1f\x7f]+$/u.test(raw))return '';try{const u=new URL(raw,origin),key=decodeURIComponent(raw.slice(3));return u.origin===origin&&u.pathname.startsWith('/s/')&&key&&!['.','..'].includes(key)?u.href:'';}catch{return '';}}
/** Build a confirmation from an actual server row or a validated creation target. Only enumerated route/operation pairs exist here.
 * Fields omitted on edit keep existing share settings, including passwords and expiry.
 * @param {string} kind @param {any} target @param {any} [form] @returns {Command} */
export function fileAction(kind,target,form={}) {
  const defaultMsg='请核对目标后继续。';
  if (['share-file','edit-share','revoke-share','share-folder','share-set','edit-bundle','revoke-bundle'].includes(kind)) {
    const bundle=['share-folder','share-set','edit-bundle','revoke-bundle'].includes(kind);
    const edit=kind.startsWith('edit-'), revoke=kind.startsWith('revoke-');
    const locator=bundle?(kind==='share-folder'?target?.path:kind==='share-set'?'selection':target?.slug):target?.key;
    insist(safeKey(locator) && (kind!=='share-folder'||isFolderPath(locator)));
    const name=String(target.label||locator);
    /** @type {Record<string,any>} */ const body={action:revoke?'revoke':edit?'update':'create'};
    if (bundle && (edit||revoke)) body.slug=locator;
    if (!revoke) {
      if(!edit||Object.hasOwn(form,'title'))body.title=simple(form.title||'',200);
      if(!edit||Object.hasOwn(form,'description'))body.description=simple(form.description||'',2000);
      const slug=simple(form.slug||'',64);insist(!slug||/^[a-z0-9_-]+$/u.test(slug),'短链只能使用小写字母、数字、下划线或短横线。');
      if(bundle&&edit&&slug)insist(slug===locator,'现有接口改名不会同时撤销旧合集，所以本次未提交。');
      else if(slug)body.slug=slug;
      const pass=String(form.password||'');insist(pass.length<=200,'访问口令过长。');if(pass)body.password=pass;
      if (form.days!==''&&form.days!==undefined) {const days=Number(form.days);insist(finite(days,0,3650),'有效期应为 0 至 3650 天。');body.expiresIn=days*86400;}
      if (!edit && !bundle) insist(slug||pass||body.expiresIn>0,'请填写短链或设置有效期、访问口令；标题本身不会建立分享。');
      if(kind==='share-folder'){body.folderPath=locator;body.live=true;body.includeSubfolders=form.recursive===true;}
      if(kind==='share-set'){insist(Array.isArray(target.keys)&&target.keys.length&&target.keys.length<=100&&target.keys.every(safeKey),'请选择 1 至 100 个已索引文件。');body.fileIds=[...new Set(target.keys)];}
    }
    const url=bundle?'/api/manage/share-bundle':'/api/manage/share/'+encodeURIComponent(locator);
    return {kind,target:locator,subject:name,warning:revoke?'撤销后，这条分享链接将不再可用。':kind==='share-folder'?'将实时分享此目录；后续放入的文件也可能被访问。':'能访问此分享链接的人将按所设条件查看文件。',lock:'share:'+locator,url,body,
      success(b,origin){insist(b?.success===true && b.action===body.action && (bundle ? typeof b.slug==='string'&&b.slug : b.kvKey===locator));
        if(revoke){insist(bundle ? b.slug===locator : b.revoked===true&&b.active===false&&!b.sharePath);return {toast:'分享已撤销'};}
        if(edit&&!bundle&&b.active===false&&!b.sharePath)return {message:'设置已保存；当前没有生效的分享链接。'};
        if(bundle&&body.slug)insist(b.slug===body.slug);if(!bundle)insist(b.active===true);
        const expected=bundle?b.slug:b.shareSlug||locator;const link=short(b.sharePath,origin);
        insist(link && b.sharePath==='/s/'+encodeURIComponent(expected),'没有可核对的分享链接。');
        return {message:b.missing?.length?'分享已保存；部分选中的文件未加入。':'',toast:b.missing?.length?'':'分享已保存',link};}};
  }
  if(kind.startsWith('collect-')) {
    const action=kind.slice(8), name=String(target?.label||'收件箱');
    /** @type {Record<string,any>} */ const body={action};let message='',warning=defaultMsg,lock='collect:'+target?.id;
    if(action==='create') {
      const path=target?.path;insist(isFolderPath(path)&&path.length<=512,'请选择已核实的目标目录。');const title=simple(form.title||'',80);
      const days=Number(form.days),maxFiles=Number(form.maxFiles),maxFileBytes=Number(form.fileMiB)*binary,maxTotalBytes=Number(form.totalMiB)*binary;
      insist(title && ['telegram','r2'].includes(form.storage) && finite(days,1,30)&&finite(maxFiles,1,500)&&finite(maxFileBytes,1,2*1024*binary)&&finite(maxTotalBytes,maxFileBytes,4*1024*binary),'请核对标题、可用存储、期限和配额。');
      Object.assign(body,{title,folderPath:path,storage:form.storage,days,maxFiles,maxFileBytes,maxTotalBytes});
      warning='新链接只在本次确认后显示一次。不要在收到并保存链接前关闭。';lock='collect:create';
    } else if(action==='set-default-storage') {
      insist(['telegram','r2'].includes(form.storage));body.storage=form.storage;lock='collect:default';message='已更新默认收件存储，已有链接不变';
    } else if(action==='cleanup') {lock='collect:cleanup';warning='分批清理所有收件链接中已失效的上传和拒收残留。不会清除收件记录，也不会把未确认的 Telegram 消息标成已删除。';}
    else {
      insist(collectId(target?.id));body.id=target.id;
      if(action==='revoke'){insist(!target.revoked);warning='停止接收新文件，已经投递的文件仍保留。';message='收件链接已撤销';}
      else if(action==='clear-record'){
        insist(target.revoked===1||target.revoked===true,'只能清除已撤销的收件记录。');
        body.confirmed=true;
        warning='目标目录：'+(target.folder_path||'根目录')+'。此链接及其投递历史将从列表中移除，无法在此恢复。不会删除已接收的文件。';
        message='收件记录已清除';
      }
      else {insist(Object.hasOwn(statuses,action)&&statuses[action].includes(target.state));
        if(action.includes('telegram'))insist(target.storage==='telegram');
        if(action==='accept'){warning='接收到链接指定的目录。若目录已经分享，其他人也可能看见此文件。';message='服务器已确认接收';}
        if(action==='reject'){warning='拒收并清理内容，投递记录仍会保留。';message='拒收操作已确认';}
        if(action==='stop-telegram'){warning='停止本次投递，残留内容可能仍需原频道核对。';message='已停止投递，等待清理';}
        if(action==='confirm-telegram-cleanup'){insist(form.attested===true,'请先核对原频道并明确确认。');body.confirmed=true;warning='仅在已到原频道核对并删除残留后确认。这是人工登记，不是 Telegram 返回的删除回执。';message='已登记人工核对';}
      }
    }
    return {kind,subject:name,target:target?.id||'',warning,lock,url:'/api/manage/collect',body,success(b,origin){
      if(action==='create'){insist(collectId(b.id));const url=new URL(b.url);insist(url.origin===origin && url.pathname==='/collect.html' && !url.search && !url.username && !url.password && /^#[a-f0-9]{64}$/u.test(url.hash));return {toast:'收件链接已创建',secret:url.href};}
      if(action==='cleanup'){insist(finite(b.examined,0,100000)&&finite(b.cleaned,0,100000));return {toast:`本次检查 ${b.examined} 项，清理 ${b.cleaned} 项`};}
      if(action==='clear-record')insist(b.cleared===true&&b.id===body.id);
      insist(b.ok===true);if(action==='set-default-storage')insist(b.defaultStorage===body.storage);if(action==='stop-telegram')insist(b.pendingCleanup===true);if(action==='confirm-telegram-cleanup')insist(b.manual===true);
      return b.pendingCleanup?{message:'操作已确认，清理仍待核对。'}:{toast:message};}};
  }
  const trashing=kind==='trash-file'||kind==='trash-folder';
  insist(trashing||['restore','purge','resume'].includes(kind));const id=target?.id,entryKind=target?.kind;
  insist(safeKey(id)&&['file','folder'].includes(entryKind)&&(kind!=='trash-folder'||(isFolderPath(id)&&id)));
  if(kind==='trash-file')insist(entryKind==='file');if(kind==='trash-folder')insist(entryKind==='folder');
  if(!trashing)insist(finite(target.trashedAt,1,Number.MAX_SAFE_INTEGER));
  if(kind==='restore')insist(!target.purging&&!target.processing);
  if(kind==='resume')insist(entryKind==='folder'&&treeId(id)&&target.processing);
  if(kind==='purge')insist(!target.processing);
  /** @type {Record<string,any>} */ const body={action:trashing?'trash':kind,kind:entryKind,id};
  if(!trashing)body.trashedAt=target.trashedAt;
  if(kind==='trash-folder')body.operation='tree:'+crypto.randomUUID(); // Generated once per accepted intent, never on a retry timer.
  const label=String(target.label||target.name||id);
  const warning=kind==='purge'||(kind==='resume'&&target.operation==='purge')?'永久删除后无法撤销。Telegram 原频道消息清理以服务端独立回执为准。':trashing?'此项将移入回收站，正常文件列表不再显示。':kind==='resume'?'继续已核对的同一个目录任务，不重新启动删除。':'按服务器保存的位置恢复。如位置冲突，以返回的实际路径为准。';
  // A folder row already contains its full path; a file row names its parent. Older undo receipts may omit this field.
  const original=!trashing&&typeof target.folderPath==='string'
    ? (entryKind==='folder'?target.folderPath:[target.folderPath,target.name||id].filter(Boolean).join('/')):'';
  return {kind,subject:label,target:id,warning:original?warning+' 原位置：/'+original:warning,
    lock:'trash:'+entryKind+':'+id,url:'/api/manage/trash',body,success(b){insist(b?.success===true);
      if(b.pending){const e=b.entry;const continuation=e?.kind==='folder'&&e.processing===true&&treeId(e.id)&&finite(e.trashedAt,1,Number.MAX_SAFE_INTEGER)
        ? {id:e.id,trashedAt:e.trashedAt}:null;
        return {message:'目录操作尚未完成。请在回收站核对同一任务后继续，勿重新发起初始操作。',pending:true,continuation};}
      const what=kind==='resume'?b.completedAction:body.action;insist(['trash','restore','purge'].includes(what));
      if(what==='trash'){const r=b.entry;insist(r&&(r.kind||'file')===entryKind&&safeKey(r.id)&&finite(r.trashedAt,1,Number.MAX_SAFE_INTEGER));
        if(entryKind==='file')insist(r.id===id);if(kind==='trash-folder')insist(r.folderPath===id);
        return {toast:'已移入回收站',undo:{kind:r.kind||'file',id:r.id,name:label,trashedAt:r.trashedAt}};}
      if(what==='restore'){const at=b.restoredPath||b.restoredFilePath;return {toast:at?'已恢复，实际位置：'+at:'已恢复'};}
      const tg=b.telegramCleanup;
      const detail=tg ? ` Telegram：已确认 ${Number(tg.confirmed)||0}，未确认 ${Number(tg.unconfirmed)||0}，共享引用跳过 ${Number(tg.shared)||0}，定位不完整 ${Number(tg.incomplete)||0}。` : ['telegram','kv'].includes(target.storage)?' 未收到 Telegram 原频道清理回执。':'';
      return detail?{toast:'已永久删除',message:'服务器已确认永久删除操作。'+detail}:{toast:'已永久删除'};}};
}

/** @returns {{confirmation:any, busy:number, feedback:string, needsReview:boolean, secret:string, link:string, undo:any}} */
export function actionsState(){return {confirmation:null,busy:0,feedback:'',needsReview:false,secret:'',link:'',undo:null};}
// The Shares section and the contextual Files form share one principal-scoped mutation fence.
// Contains no IDs, passwords or URLs. Acknowledged changes invalidate cached file protections.
const shareFences=new WeakMap();
export function shareFence(ws,reactive=v=>v){
  let f=shareFences.get(ws);if(!f){f=reactive({epoch:ws.auth.epoch,busy:false,review:'',version:0});shareFences.set(ws,f);}
  if(f.epoch!==ws.auth.epoch)Object.assign(f,{epoch:ws.auth.epoch,busy:false,review:'',version:0});return f;
}
const shareGroup=cmd=>cmd.url==='/api/manage/share-bundle'?'bundles':cmd.url.startsWith('/api/manage/share/')?'shares':'';
const capsuleKinds=new Set(['trash-file','trash-folder','purge','restore','move-file','move-folder','create','rename-file','rename-folder']);
/** Each explicitly confirmed action is accepted once, serialized, identity-checked again immediately before the write and never auto-replayed.
 * @param {Admin} ws @param {ReturnType<typeof actionsState>} state @param {string} origin @param {(command:Command,result:any)=>Promise<unknown>|unknown} applied @param {'files'|'shares'} [owner] @param {any} [fence]
 * @param {(command:Command,result:any)=>{action?:()=>void,actionLabel?:string,duration?:number}|undefined} [toastOpts] */
export function createFileActions(ws,state,origin,applied,owner='files',fence=null,toastOpts=null) {
  let pending=null,worker=false,epoch=ws.auth.epoch,revision=0;
  const keys=new Set(), waiting=new Map(), queue=[];
  const held=cmd=>cmd.kind!=='resume'&&waiting.has(cmd.lock);
  const admitted=()=>ws.auth.status==='admin' && ws.auth.epoch===epoch && ws.route.section===owner;
  const shareBlocked=cmd=>Boolean(fence&&shareGroup(cmd)&&(fence.busy||fence.review));
  const discard=()=>{pending=null;state.confirmation=null;};
  const hide=()=>{revision++;discard();state.secret=state.link='';state.feedback='';};
  const invalidate=()=>{hide();epoch=ws.auth.epoch;for(const entry of queue.splice(0)){if(fence?.epoch===entry.epoch&&shareGroup(entry.command))fence.busy=false;entry.resolve();}keys.clear();waiting.clear();Object.assign(state,actionsState());};
  /** @param {Command} command @param {()=>boolean} valid */
  function stage(command,valid){if(!admitted()||!valid()||state.needsReview||shareBlocked(command)||(owner==='shares'&&!shareGroup(command)&&!command.kind.startsWith('collect-'))||held(command)||keys.has(command.lock)||pending)return false;
    state.feedback=state.secret=state.link='';pending={command,valid,epoch,revision};state.confirmation={subject:command.subject,kind:command.kind,warning:command.warning};return true;}
  async function pump(){if(worker)return;worker=true;
    try {while(queue.length){const item=queue.shift(),{command,valid}=item;const same=()=>item.epoch===ws.auth.epoch&&ws.auth.status==='admin'&&epoch===item.epoch;
      const show=()=>same()&&item.revision===revision&&ws.route.section===owner;let sent=false,receipt=false;
      try {
        if(!admitted()||!same()||!valid()||state.needsReview){
          if(show()){const msg='目标或状态已变，本次操作未提交。';state.feedback=capsuleKinds.has(command.kind)?(ws.feedback?.(msg,'error')??msg):msg;}
          continue;
        }
        const body=JSON.stringify(command.body);delete command.body.password;command.body={}; // Do not keep a second editable copy of a password after dispatch.
        sent=true;const res=await ws.verifiedFetch(command.url,{method:command.method||'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body,cache:'no-store'});
        if(!same())continue;
        if(!res.ok){if(res.status===422&&command.kind==='move-file'){
          const failure=await res.json().catch(()=>null);if(failure?.code==='FOLDER_TARGET_UNVERIFIED'&&failure.success===false&&failure.submitted===false){receipt=true;throw Error('未能确认目标目录，本次没有移动。请重新读取目录并核对。');}
        }if(res.status===409&&command.kind==='collect-clear-record'){
          receipt=true;throw Error('未清除。请刷新列表，在「查看投递」中处理待收文件。若仍有未完成的上传，请稍后再清理残留。');
        }if([400,401,403,404,409,415,429].includes(res.status)){receipt=true;throw Error(res.status===409?'状态或短链已冲突，请核对后重试。':`服务器拒绝了这次操作（HTTP ${res.status}）。`);}throw Error();}
        const data=await res.json();if(!same())continue;const result=command.success(data,origin);receipt=true;
        if(fence&&(shareGroup(command)||command.kind==='collect-accept'))fence.version++;
        if(result.pending&&command.kind!=='resume')waiting.set(command.lock,result.continuation);
        if(command.kind==='resume'&&!result.pending)for(const [key,job] of waiting)if(job?.id===command.target)waiting.delete(key);
        if(show()){state.feedback=result.message||'';state.secret=result.secret||'';state.link=result.link||'';if(result.undo)state.undo=result.undo;else if(command.kind==='restore'||command.kind==='purge')state.undo=null;}
        if(result.toast&&show()&&!(result.source&&typeof ws.route.path==='string'&&(ws.route.path===result.source||ws.route.path.startsWith(result.source+'/')))){
          const opts=toastOpts?.(command,result);
          const fallback=(opts?ws.feedback?.(result.toast,'success',opts):ws.feedback?.(result.toast))??result.toast;
          if(fallback&&show())state.feedback=[fallback,state.feedback].filter(Boolean).join(' ');
        }
        if(result.pending&&show()&&state.feedback){
          const opts=toastOpts?.(command,result);
          state.feedback=(opts?ws.feedback?.(state.feedback,'warn',opts):ws.feedback?.(state.feedback,'warn'))??state.feedback;
        }
        try {await applied(command,result);} catch {if(show())state.feedback=[state.feedback,'列表未能同步，请手动核对。'].filter(Boolean).join(' ');}
      } catch(err) {
        if(!same())continue;
        if(sent&&!receipt){if(fence&&shareGroup(command)){fence.review=shareGroup(command);fence.version++;}else state.needsReview=true;if(show())state.feedback='未收到可信的完成回执。请先核对实际列表，不会自动重发。';}
        else if(show())state.feedback=receipt?err.message:'操作未提交。';
        // File organization, creation, rename and recycle results always surface in the
        // top capsule, success or failure; the inline line remains only as fallback.
        if(show()&&state.feedback&&capsuleKinds.has(command.kind)){
          state.feedback=ws.feedback?.(state.feedback,'error')??state.feedback;
        }
      } finally {if(same()){if(fence&&shareGroup(command))fence.busy=false;keys.delete(command.lock);state.busy=keys.size;}item.resolve();}
    }}finally{worker=false;}}
  function confirm(){if(!pending)return Promise.resolve();const item=pending;discard();
    if(!admitted()||item.epoch!==epoch||item.revision!==revision||!item.valid()||shareBlocked(item.command)||held(item.command)||keys.has(item.command.lock)||state.needsReview){
      const msg='目标或会话已变化，未提交。';
      state.feedback=capsuleKinds.has(item.command.kind)?(ws.feedback?.(msg,'error')??msg):msg;
      return Promise.resolve();
    }
    if(fence&&shareGroup(item.command))fence.busy=true;keys.add(item.command.lock);state.busy=keys.size;const done=new Promise(resolve=>queue.push({...item,resolve}));void pump();return done;}
  return {stage,confirm,discard,hide,invalidate,reviewed:(seen='')=>{if(admitted()&&!state.busy){if(fence?.review&&fence.review===seen){fence.review='';fence.version++;}state.needsReview=false;state.feedback=ws.feedback?.('已结束核对；未自动重试任何操作','info')??'已结束核对；未自动重试任何操作';}},pending:lock=>keys.has(lock)||waiting.has(lock),
    /** Explicitly observed the same version in its completed, non-purging state. An absent row in an eventually consistent list proves nothing. */
    reconcileJobs:rows=>{if(!admitted())return;for(const [key,job] of waiting)if(job&&rows.some(r=>r.id===job.id&&r.trashedAt===job.trashedAt&&r.processing===false&&!r.purging))waiting.delete(key);}};
}
