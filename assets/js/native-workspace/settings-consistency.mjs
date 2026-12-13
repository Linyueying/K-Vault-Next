// No automatic scans: selecting a target in Files only passes it in memory to this component.
const pending=new WeakMap();
const validValue=v=>typeof v==='string' && v && v===v.trim() && !/[\x00-\x1f\x7f\uFFFD]/u.test(v) && new TextEncoder().encode(v).length<=1024;
const targetOK=t=>t && ['file','folder'].includes(t.kind) && validValue(t.value) &&
  (t.kind==='file'||(!t.value.includes('\\') && t.value.split('/').every(p=>p && p===p.trim() && p!=='.' && p!=='..')));
export {targetOK as validCheckTarget};
const clearTarget=ws=>{const p=pending.get(ws);if(p){pending.delete(ws);p.off?.();}};
export function handoffCheck(ws,target,watch=globalThis.Vue?.watch){
  if(!targetOK(target) || ws.auth.status!=='admin' || ws.auth.checking || ws.route.section!=='files')return false;
  clearTarget(ws);
  const epoch=ws.auth.epoch, label=typeof target.label==='string' && target.label!==target.value && target.label.length<=512?target.label:'';
  const record={epoch,target:{kind:target.kind,value:target.value,label:label||(target.kind==='file'?'所选文件':'所选目录')}};
  pending.set(ws,record);
  record.off=watch?.(()=>[ws.auth.epoch,ws.auth.status],()=>{if(ws.auth.epoch!==epoch||ws.auth.status!=='admin')clearTarget(ws);},{flush:'sync'});
  ws.navigate('settings',{group:'maintenance'}); // Never put identifiers or filenames into URL, storage or history.
  if(ws.route.section!=='settings' || ws.route.group!=='maintenance'){clearTarget(ws);return false;}return true;
}
export function takeCheck(ws) {
  const held=pending.get(ws);clearTarget(ws);
  return held && held.epoch===ws.auth.epoch && ws.auth.status==='admin' && ws.route.section==='settings' && ws.route.group==='maintenance' ? held.target:null;
}

export function createNativeChecks(ws,{engine=globalThis.KVaultConsistency,reactive=x=>x,visible=()=>true}={}){
  const epoch=ws.auth.epoch;let dead=false,cooldown=0;
  const active=()=>!dead && ws.auth.status==='admin' && !ws.auth.checking && ws.auth.epoch===epoch &&
    ws.route.section==='settings' && ws.route.group==='maintenance' && visible();
  if(!active() || !engine)return null;
  const read=async req=>{
    const url=new URL(req.url), keys=new Set(['check','scope','target','through','after','telegram','fileId','folderPath']);
    if(!active()||req.method!=='GET'||url.origin!==location.origin||url.pathname!=='/api/admin/db-status'||
        url.searchParams.get('check')!=='consistency'||[...url.searchParams.keys()].some(k=>!keys.has(k)))
      throw new DOMException('Not an active read-only scan','AbortError');
    const r=await ws.verifiedFetch(url.pathname+url.search,{method:'GET',signal:req.signal,cache:'no-store',headers:{Accept:'application/json'}});
    if(!r.ok||!active()||req.signal.aborted)throw Error('Read not confirmed');
    const body=await r.json();if(!active()||req.signal.aborted)throw new DOMException('View changed','AbortError');
    return body;
  };
  const s=reactive({...engine.globalConsistencyData(),...engine.consistencyData(),...engine.globalConsistencyMethods,...engine.consistencyMethods,readConsistencyPage:read});
  const retry=()=>Math.max(cooldown,s.globalCheckProgress?.retryAt||0,s.consistencyRetryAt||0);
  const pause=()=>{cooldown=retry();s.pauseGlobalConsistency();s.cancelConsistency();};
  const needsTelegram=kind=>kind==='global'?s.globalCheckTelegram:kind==='file'||(kind==='folder'&&s.consistencyTelegram);
  function select(t){if(!active()||!['global','sample','folder','file'].includes(t?.kind)||(['file','folder'].includes(t.kind)&&!targetOK(t)))return false;
    pause();if(t.kind!=='global')s.setConsistencyTarget({...t});return true;}
  async function start(kind,resume=false){
    if(!active() || needsTelegram(kind)&&retry()>Date.now())return;
    if(kind==='global')await s.checkGlobalConsistency(resume);
    else if(s.consistencyTarget.kind===kind)await s.checkDataConsistency(resume);
    if(!dead)cooldown=retry();
  }
  return {s,select,pause,start,retry,needsTelegram,
    dispose(){pause();dead=true; // A pagehide also changes epoch; only the shell can distinguish a real logout from reload.
      for(const key of ['globalProblemFiles','globalReviewFiles','consistencyProblemFiles','consistencyReviewFiles','consistencyChecks'])s[key]=[];
      for(const key of ['globalProblemIndex','globalReviewIndex','consistencyProblemIndex','consistencyReviewIndex'])s[key].clear();
      s.consistencyTarget={kind:'sample',value:'',label:'抽样检查'};},
  };
}
const scopeNames={records:'索引记录',objects:'存储对象',sessions:'上传任务',parts:'分片',all:'全部'};
export const ConsistencySettings={
  name:'ConsistencySettings',props:{workspace:{type:Object,required:true},initialTarget:{type:Object,default:null}},emits:['close-focused'],
  setup(props,{emit}){
    const {h,reactive,ref,shallowRef,watch,nextTick,onMounted,onBeforeUnmount}=globalThis.Vue,ws=props.workspace;
    const panel=shallowRef(null),kind=ref('global'),target=ref(null),message=ref(''),now=ref(Date.now()),head=ref(null);
    let timer;
    function scheduleClock(){clearTimeout(timer);now.value=Date.now();const ms=(panel.value?.retry()||0)-now.value;
      if(ms>0)timer=setTimeout(()=>{now.value=Date.now();},ms+5);}
    function clear(){clearTimeout(timer);panel.value?.dispose();panel.value=null;target.value=null;message.value='';}
    function open(seed){
      if(panel.value)clear();const c=createNativeChecks(ws,{reactive,visible:()=>!document.hidden});if(!c)return;
      panel.value=c;kind.value=seed?.kind||'global';target.value=seed||null;if(seed)c.select(seed);scheduleClock();
      void nextTick(()=>head.value?.focus({preventScroll:true}));
    }
    const seed=props.initialTarget;if(seed)open(seed);
    const pageHide=()=>{panel.value?.pause();scheduleClock();};
    const hiding=()=>{if(document.hidden)pageHide();};
    onMounted(()=>{document.addEventListener('visibilitychange',hiding);window.addEventListener('pagehide',pageHide);});
    watch(()=>[ws.route.section,ws.route.group,ws.auth.epoch,ws.auth.status],()=>{if(ws.route.section!=='settings'||ws.route.group!=='maintenance'||ws.auth.status!=='admin')clear();});
    onBeforeUnmount(()=>{document.removeEventListener('visibilitychange',hiding);window.removeEventListener('pagehide',pageHide);clear();});
    const btn=(name,fn,disabled=false,primary=false)=>h('button',{type:'button',class:primary?'ns-btn ns-primary':'ns-btn',onClick:fn,disabled},name);
    const hint=t=>h('p',{class:'ns-hint'},t);
    function mode(c,k){
      const t=k==='sample'?{kind:'sample',value:'',label:'抽样检查'}:k==='global'?{kind:'global'}:target.value;
      if(t && c.select(t)){kind.value=k;message.value='';scheduleClock();}
    }
    async function run(c,resume){message.value='';await c.start(kind.value,resume);scheduleClock();}
    function findings(c,name,items,pageKey,reloaded){
      const s=c.s,page=s[pageKey],n=s.consistencyFilePages(items);
      return h('details',[h('summary',name+'（'+items.length+'）'),
        reloaded?hint('刷新后只保留计数，不保留文件名。可重新检查以显示本轮明细。'):null,
        h('ul',s.consistencyFilePage(items,page).map((f,i)=>h('li',{key:i},[
          h('strong',f.name),hint((f.folderPath===null?'路径未显示':f.folderPath===''?'根目录':'目录：'+f.folderPath)+' · '+f.kinds.map(k=>s.consistencyLabel(k)).join('、'))]))),
        n>1?h('div',{class:'ns-actions'},[btn('上一页',()=>{s[pageKey]=Math.max(0,page-1);},page<=0),h('span',(page+1)+' / '+n),btn('下一页',()=>{s[pageKey]=Math.min(n-1,page+1);},page>=n-1)]):null]);
    }
    return ()=>{
      if(ws.auth.status!=='admin'||ws.route.section!=='settings'||ws.route.group!=='maintenance')return null;
      const c=panel.value;
      if(!c)return h('div',{class:'ns-card'},[h('h3','数据一致性'),hint('按索引逐批核对，或只做抽样。不会修改、修复或删除文件。'),btn('打开一致性检查',()=>open(props.initialTarget||null))]);
      const s=c.s,global=kind.value==='global',running=global?s.globalCheckState==='running':s.consistencyBusy;
      const retry=c.retry(),blocked=c.needsTelegram(kind.value)&&retry>now.value;
      const progress=s.globalCheckProgress,summary=global?s.globalConsistencySummary():s.consistencySummary();
      const canResume=global?!!progress&&!['running','done','idle'].includes(s.globalCheckState):s.consistencyQueue.length>0&&!running;
      return h('div',{class:'ns-card','data-native-consistency':''},[
        h('h3',{ref:head,tabindex:-1},'数据一致性检查'),btn('关闭检查面板',()=>{clear();if(props.initialTarget)emit('close-focused');}),hint('所有请求均为只读；新增文件不保证纳入本轮全局范围。分片抽查不代表完整内容校验。'),
        h('fieldset',{class:'ns-tools'},[h('legend','检查范围'),...[['global','全局记录'],['sample','抽样'],...(target.value?[[target.value.kind,target.value.label]]:[])].map(([k,t])=>
          h('label',{key:k},[h('input',{type:'radio',name:'ns-check-scope',checked:kind.value===k,onChange:()=>mode(c,k)}),t]))]),
        !target.value?hint('要检查某个文件或目录，请先在文件管理选中该项。'):null,
        ['global','folder'].includes(kind.value)?h('label',{class:'ns-tick'},[h('input',{type:'checkbox',checked:global?s.globalCheckTelegram:s.consistencyTelegram,
          disabled:running||retry>now.value,onChange:e=>{if(global)s.setGlobalConsistencyTelegram(e.target.checked);else s.setFolderConsistencyTelegram(e.target.checked);}}),'同时核对 Telegram（可能触发限流）']):null,
        h('div',{class:'ns-actions'},[btn('开始新检查',()=>void run(c,false),running||blocked,!canResume),
          canResume?btn('从断点继续',()=>void run(c,true),blocked,true):null,running?btn('暂停检查',()=>{c.pause();scheduleClock();}):null]),
        blocked?hint('Telegram 正在冷却，请在 '+new Date(retry).toLocaleTimeString()+' 后手动继续。受限页不会消耗游标。'):null,
        h('p',{'data-check-verdict':summary.kind,role:'status'},summary.title),
        global&&progress?hint('已扫描 '+progress.scanned+' · 已核验 '+progress.verified+' · 未核验 '+progress.unchecked+' · 抽查 '+(progress.sampled||0)+' · 发现项 '+progress.issues):null,
        global&&!s.globalCheckSaved?hint('浏览器不能保存断点，关闭后需重新开始。'):null,
        global&&s.globalCheckReason?hint(s.consistencyLabel(s.globalCheckReason)):null,
        global?h('details',[h('summary','核对原因与统计'),h('ul',Object.entries(s.globalCheckReasons).map(([k,v])=>h('li',{key:k},s.consistencyLabel(k)+'：'+v)))]):
          h('div',s.consistencyChecks.map(check=>h('details',{key:check.scope},[h('summary',(scopeNames[check.scope]||'其他检查')+'：扫描 '+check.scanned+' · 已核验 '+(check.verified??'未返回')+' · 未核验 '+check.notChecked),
            h('ul',Object.entries({...check.findings,...check.skipReasons}).map(([k,v])=>h('li',{key:k},s.consistencyLabel(k)+'：'+v))),check.reason?hint(s.consistencyLabel(check.reason)):null]))),
        findings(c,'需要核对的问题文件',global?s.globalProblemFiles:s.consistencyProblemFiles,global?'globalProblemPage':'consistencyProblemPage',global&&s.globalProblemReloaded),
        findings(c,'待复核的文件',global?s.globalReviewFiles:s.consistencyReviewFiles,global?'globalReviewPage':'consistencyReviewPage',global&&s.globalReviewReloaded),
        !global&&s.consistencyError?hint(s.consistencyError):null,
      ]);
    };
  },
};
