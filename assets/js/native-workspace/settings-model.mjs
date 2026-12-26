// @ts-check
// Each card owns one existing settings API group. Never copy an aggregate GET back into a POST.
const bool = (key, label) => ({key, label, type:'bool'});
const num = (key, label, min, max, step=1) => ({key, label, type:'number', min, max, step});
const size = () => ({key:'maxFileSize',label:'单文件上限（MiB）',type:'mib',min:1/1048576,max:100,step:'any'});
const text = (key, label, max) => ({key, label, type:'text', max});
const select = (key, label, options) => ({key, label, type:'select', options});
export const NODE_LABELS = Object.freeze({telegram:'Telegram',r2:'Cloudflare R2',s3:'S3',discord:'Discord',huggingface:'Hugging Face',github:'GitHub'});
const cards = {
  upload: ['分片暂存', '临时分片写入哪里，不改变最终文件的存储节点。', [
    select('chunkBackend','暂存后端',{auto:'自动选择',kv:'KV',r2:'R2'})]],
  thumb: ['图片缩略图','调整新生成缩略图的尺寸、质量与存储位置。', [
    bool('enabled','生成缩略图'),num('maxEdge','最长边（像素）',64,2048),num('quality','图片质量',0.1,1,0.01),select('backend','存储位置','available')]],
  download: ['实验下载','允许使用 Telegram 分片实时下载，不替换默认下载方式。', [bool('telegramLiveEnabled','开放实时下载选项')]],
  guest: ['访客上传','允许未登录访客上传，并限制每次文件大小与每日次数。', [
    bool('enabled','允许访客上传'),size(),num('dailyLimit','每日次数',1,10000)]],
  airdrop: ['隔空投送','发起和接收是两项独立权限。', [
    bool('enabled','启用隔空投送'),bool('guestAllowed','访客可发起投送'),bool('guestReceiveAllowed','访客可接收投送'),
    size(),num('dailyLimit','每日建房次数',1,10000),num('ttlMinutes','房间有效期（分钟）',1,1440),
    num('statsRetention','记录保留条数（0 不自动清理）',0,100000)]],
  session: ['登录会话','更改“保持登录”会话的有效时长。', [num('rememberHours','有效时长（小时）',1,8760)]],
  hotlink: ['防盗链','约束文件和缩略图的外部引用来源。', [
    bool('enabled','启用防盗链'),{key:'allowedOrigins',label:'允许的来源（每行一个）',type:'origins'}]],
  webdav: ['WebDAV','已设置账号与密码后可开启服务。更换凭据或目录请打开本组的“WebDAV 凭据与挂载”。', [
    bool('enabled','启用网络磁盘'),bool('readOnly','仅允许读取')]],
  mcp: ['MCP','启用后仍按 Token 权限和工具开关控制访问。', [
    bool('enabled','启用 MCP 端点'),{key:'disabledTools',label:'允许调用的工具',type:'tools'}]],
  branding: ['网站信息','留空可恢复部署时的名称或标题。', [text('siteName','站点名称',120),text('siteTitle','页面标题',120)]],
  office: ['Office 在线预览','开启后可使用第三方在线预览服务。', [bool('enabled','允许 Office 在线预览')]],
  show: ['公开影像展','管理展示样式和公开页面提供的操作。', [
    bool('enabled','启用影像展'),select('style','展示样式',{journal:'叙事',gallery:'画廊',filmstrip:'胶片'}),text('title','主标题',40),
    text('eyebrow','眉标',40),text('intro','封面简介',160),num('pageSize','每页作品数',6,36),
    bool('showShareButton','显示分享按钮'),bool('showTagFilter','显示标签筛选'),bool('showCaptions','显示作品说明'),bool('allowDownload','允许下载原图')]],
  storage: ['索引写入','文件索引由 D1 权威管理。旧双写配置仅为兼容保留，不再控制文件索引写入；KV 仍用于配置、缓存及临时数据。', [bool('writeKvLegacy','历史配置值')]],
};
export const GROUPS = /** @satisfies {Array<[id:string, title:string, hint:string, keys:string[], advanced:string]>} */ ([
  ['device','本机偏好','外观、动效与上传默认值',[],''],
  ['storage','存储与传输','上传、缩略图与下载',['upload','thumb','download'],'查看用量与配额明细'],
  ['security','访问与安全','访客权限、投送与登录',['guest','airdrop','session','hotlink'],'管理通行密钥、使用记录与会话'],
  ['services','接入服务','WebDAV、MCP 与 API Token',['webdav','mcp'],'管理凭据、挂载目录与 API Token'],
  ['site','站点与展示','站点品牌、在线预览与影像展',['branding','office','show'],'管理影像展作品、恢复部署配置'],
  ['maintenance','系统维护','存储绑定、索引与维护',['storage'],'检查版本、升级数据库与核对数据一致性'],
]).map(([id,title,hint,keys,advanced])=>Object.freeze({id,title,hint,keys,advanced}));
export const groupOf = id => GROUPS.find(g=>g.id===id);
export const cardOf = key => cards[key];
const ENDPOINT='/api/manage/settings';
// These groups already exposed reset-to-deployment in the original admin. Migration-sensitive storage is separate.
const RESETTABLE=new Set(['guest','airdrop','session','thumb','webdav','mcp','branding','show']);
export const canRestore=(key,card)=>RESETTABLE.has(key) && card?.source==='kv';
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const clone = value => Array.isArray(value) ? [...value] : value;
const own = (object,key) => Object.hasOwn(object || {},key);
function labels(field, meta) {
  return field.options==='available' ? Object.fromEntries(meta.available.map(key=>[key,key.toUpperCase()])) : field.options;
}
export const optionsFor = labels;

function projectMeta(id,raw) {
  // Persist only metadata needed by the visible group's editors, never the aggregate or credentials.
  const meta={kv:raw.hasKvBinding===true,d1:raw.hasD1Binding===true};
  if(id==='storage') meta.available=['kv','d1','r2'].filter(k=>Array.isArray(raw.thumb?.available) && raw.thumb.available.includes(k));
  if(id==='site') meta.brandDefaults={siteName:raw.brandingEnvBaseline?.siteName,siteTitle:raw.brandingEnvBaseline?.siteTitle};
  if(id==='services') {
    meta.webdavReady=typeof raw.webdav?.username==='string' && !!raw.webdav.username.trim() && raw.webdav.hasPassword===true;
    const names=Array.isArray(raw.mcp?.tools)?raw.mcp.tools.map(t=>t?.name):[];
    meta.tools=[...new Set(names.filter(t=>typeof t==='string' && /^kvault_[a-z0-9_]{1,80}$/.test(t)))];
  }
  return meta;
}
function validRead(field,v) {
  if (field.type==='bool') return typeof v==='boolean';
  if (field.type==='number' || field.type==='mib') return typeof v==='number' && Number.isFinite(v);
  if (field.type==='origins' || field.type==='tools') return Array.isArray(v) && v.every(x=>typeof x==='string');
  return typeof v==='string';
}
function projectCard(key,raw) {
  const data=raw[key], base={};
  if (!data) return null;
  for (const f of cards[key][2]) {
    if (!own(data,f.key) || !validRead(f,data[f.key])) return null;
    const v=data[f.key];
    base[f.key]=f.type==='mib' ? v / 1048576 : f.type==='origins' ? v.join('\n') : clone(v);
  }
  return {source:data.source==='kv'?'kv':data.source==='env'?'env':null,base,draft:Object.fromEntries(Object.entries(base).map(([k,v])=>[k,clone(v)])),status:'',message:'',review:null};
}
export function changes(card) {
  return card ? Object.keys(card.base).filter(k=>!same(card.base[k],card.draft[k])) : [];
}
function normalized(f,raw,meta) {
  const fail=()=>{throw Error('请检查「'+f.label+'」的取值。');};
  if (f.type==='bool') { if(typeof raw!=='boolean') fail(); return raw; }
  if (f.type==='number' || f.type==='mib') {
    const n=Number(raw);
    if (raw==='' || !Number.isFinite(n) || n<f.min || n>f.max || (f.step===1 && !Number.isInteger(n))) fail();
    return f.type==='mib' ? Math.round(n*1048576) : n;
  }
  if (f.type==='select') { if(!own(labels(f,meta),raw)) fail(); return raw; }
  if (f.type==='tools') {
    if (!Array.isArray(raw) || raw.some(tool=>!meta.tools.includes(tool))) fail();
    return [...new Set(raw)].sort();
  }
  if (typeof raw!=='string') fail();
  if (f.type==='origins') {
    const lines=raw.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    if (lines.length>32) fail();
    return [...new Set(lines.map(x=>{
      if (x.length>300 || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(x)) fail();
      try { return new URL(x).origin; } catch { return fail(); }
    }))];
  }
  if(raw.length>f.max) fail();
  return raw.trim();
}
function makePatch(key,card,meta) {
  const patch={};
  for (const f of cards[key][2]) {
    if (!same(card.draft[f.key],card.base[f.key])) patch[f.key]=normalized(f,card.draft[f.key],meta);
  }
  if (key==='show' && ['title','eyebrow','intro'].some(f=>patch[f]==='')) throw Error('请填写影像展文案，或用本项的“恢复部署默认值”。');
  if (key==='webdav' && patch.enabled===true && !meta.webdavReady) throw Error('请先在本组的“WebDAV 凭据与挂载”设置账号和密码。');
  return patch;
}
function confirms(key,patch,data,meta) {
  return Object.entries(patch).every(([field,value])=>{
    const actual=data?.[key]?.[field];
    const expected=key==='branding' && value==='' ? meta.brandDefaults[field] : value;
    return own(data?.[key],field) && (Array.isArray(expected) && Array.isArray(actual)
      ? same([...expected].sort(),[...actual].sort()) : same(actual,expected));
  });
}
function responseError(status) {
  return status===401 ? '登录状态已失效，请重新登录。' : status===403 ? '站点未允许此操作。' :
    status===503 ? '服务暂不可用，请稍后重试。' : '请求未成功，请重新读取后核对。';
}
// Inject Vue reactivity in the view; tests exercise this same controller against real API handlers.
export function createSettingsStore(workspace,reactive=x=>x) {
  const state=reactive({records:{}}); let epoch,role,serial=0,read,disposed=false;
  const owns=(id,rec)=>!disposed && workspace.auth.status==='admin' && workspace.auth.epoch===epoch &&
    role==='admin' && state.records[id]===rec;
  const active=id=>workspace.route.section==='settings' && workspace.route.group===id;
  const feedback=(id,message,tone='success')=>active(id)?(workspace.feedback?.(message,tone)??message):'';
  function cancelRead() {
    ++serial;
    if (read) { if(read.rec.phase==='loading') read.rec.phase='idle'; read.controller.abort(); read=null; }
  }
  function revoke() { cancelRead(); state.records={}; }
  async function load(id,force=false) {
    const group=groupOf(id);
    if (disposed || workspace.auth.checking || !group?.keys.length || !active(id) || workspace.auth.status!=='admin' || role!=='admin' || workspace.auth.epoch!==epoch) return;
    if (!state.records[id]) state.records[id]={phase:'idle',message:'',meta:null,cards:{}};
    const rec=state.records[id];
    if (rec.phase==='loading' || (!force && rec.phase==='ready')) return;
    if (force && Object.values(rec.cards).some(c=>c?.status==='saving' || changes(c).length)) return;
    cancelRead();
    const ticket=serial;
    const controller=new AbortController(); read={id,controller,rec};
    const accept=()=>ticket===serial && active(id) && owns(id,rec);
    rec.phase='loading';rec.message='';
    try {
      const response=await workspace.verifiedFetch(ENDPOINT,{signal:controller.signal,cache:'no-store',headers:{Accept:'application/json'}});
      if(!response.ok) throw Error(responseError(response.status));
      const raw=await response.json();
      if(!accept()) return;
      if(!raw || typeof raw.hasKvBinding!=='boolean' || typeof raw.hasD1Binding!=='boolean') throw Error('设置响应不完整，未启用编辑。');
      rec.meta=projectMeta(id,raw);
      rec.cards=Object.fromEntries(group.keys.map(k=>[k,projectCard(k,raw)])); rec.phase='ready';
    } catch(error) { if(accept()) {rec.phase='error';rec.message='未能读取设置。请检查连接后重新读取。';} }
    finally { if(read?.controller===controller) read=null; }
  }
  function sync() {
    if(epoch!==workspace.auth.epoch || role!==workspace.auth.status) { revoke(); epoch=workspace.auth.epoch;role=workspace.auth.status; }
    if(read && !active(read.id)) cancelRead();
    return load(workspace.route.group);
  }
  function cardFor(id,key) {
    const rec=state.records[id];
    if(key==='storage' || !rec || workspace.auth.checking || !active(id) || !owns(id,rec) || !rec.meta?.kv || !groupOf(id)?.keys.includes(key) || rec.phase!=='ready') return null;
    return rec.cards[key];
  }
  function edit(id,key,field,value) {
    const c=cardFor(id,key); if(!c || ['saving','uncertain','checking'].includes(c.status) || !own(c.base,field)) return;
    c.draft[field]=clone(value);c.status='';c.message='';c.review=null;
  }
  function reset(id,key) {
    const c=cardFor(id,key);if(!c || c.status==='saving') return;
    for(const [f,v] of Object.entries(c.base)) c.draft[f]=clone(v);
    c.review=null;c.status='';c.message='';
  }
  // Review is an explicit UI step. Never auto-post during load, navigation, input or retry.
  function review(id,key) {
    const c=cardFor(id,key); if(!c || ['saving','uncertain','checking'].includes(c.status) || !changes(c).length) return;
    try {c.review=makePatch(key,c,state.records[id].meta);c.status='review';c.message='';}
    catch(e){c.review=null;c.status='error';c.message=e.message;}
  }
  async function save(id,key) {
    const c=cardFor(id,key),rec=state.records[id];
    if(!c || c.status!=='review' || !c.review) return;
    const patch=c.review;
    c.status='saving';c.review=null;c.message='';
    try {
      const response=await workspace.verifiedFetch(ENDPOINT,{method:'POST',cache:'no-store',
        headers:{Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify({[key]:patch})});
      if(!response.ok) {
        if(owns(id,rec) && [400,401,403,429].includes(response.status)) {
          c.status='error';
          c.message=response.status===400?'服务器拒绝了这组参数，未保存。':response.status===429?'请求过于频繁，稍后再试。':responseError(response.status);
          return;
        }
        throw Error(responseError(response.status));
      }
      const data=await response.json();
      if(!owns(id,rec)) return;
      const updated=projectCard(key,data);
      if(data.success!==true || !updated || !confirms(key,patch,data,rec.meta)) throw Error('未收到与提交一致的回执。请重新读取核对，勿重复提交。');
      rec.cards[key]={...updated,status:'saved',message:feedback(id,'站点设置已保存。')};
    } catch(e) {
      if(owns(id,rec)) { c.status='uncertain';c.message=e instanceof TypeError ? '连接中断，保存结果未知。请重新读取核对。' : '保存未确认。请重新读取核对，勿重复提交。'; }
    }
  }
  // Merge a verified response from an adjacent advanced control without unmounting the open inspector or dropping drafts.
  function adopt(id,key,raw) {
    const rec=state.records[id];
    if(!rec || !active(id) || !owns(id,rec) || rec.phase!=='ready' || !groupOf(id)?.keys.includes(key) ||
        raw?.success!==true || typeof raw.hasKvBinding!=='boolean' || typeof raw.hasD1Binding!=='boolean')return;
    const old=rec.cards[key],next=projectCard(key,raw);if(!next)return;
    rec.meta=projectMeta(id,raw);
    if(old && ['saving','uncertain','checking'].includes(old.status))return;
    if(old)for(const f of changes(old))next.draft[f]=clone(old.draft[f]);
    if(changes(next).length)next.message='站点值已更新，已保留你的草稿。请核对后再保存。';
    rec.cards[key]=next;
  }
  function reviewRestore(id,key) {
    const c=cardFor(id,key);
    if(!canRestore(key,c) || changes(c).length || ['saving','uncertain','checking'].includes(c.status))return;
    c.review=null;c.status='restore-review';c.message='';
  }
  async function restore(id,key) {
    const c=cardFor(id,key),rec=state.records[id];
    if(!canRestore(key,c) || c.status!=='restore-review' || changes(c).length)return;
    c.status='saving';c.message='';
    try {
      const r=await workspace.verifiedFetch(ENDPOINT+'?group='+encodeURIComponent(key),{method:'DELETE',cache:'no-store',headers:{Accept:'application/json'}});
      if(!r.ok)throw Error();
      const data=await r.json(),next=projectCard(key,data);
      if(!owns(id,rec))return;
      if(data.success!==true || !next || next.source!=='env')throw Error();
      rec.meta=projectMeta(id,data);rec.cards[key]={...next,status:'saved',message:feedback(id,'已恢复到部署配置。')};
    } catch {if(owns(id,rec)){c.status='uncertain';c.message='恢复结果未确认。请重新读取此项，不要重复提交。';}}
  }
  async function reloadCard(id,key) {
    const c=cardFor(id,key),rec=state.records[id];
    if(!c || c.status!=='uncertain') return;
    c.status='checking';
    try {
      const response=await workspace.verifiedFetch(ENDPOINT,{cache:'no-store',headers:{Accept:'application/json'}});
      if(!response.ok) throw Error();
      const data=await response.json(), readback=projectCard(key,data);
      if(!owns(id,rec) || rec.cards[key]!==c || c.status!=='checking') return;
      if(!readback) throw Error();
      rec.cards[key]={...readback,status:'',message:feedback(id,'已重新读取当前站点值。','info')};
    } catch {if(owns(id,rec) && c.status==='checking') {c.status='uncertain';c.message='仍未能核对，未重新提交。';}}
  }
  return {state,load,sync,edit,reset,review,save,adopt,reviewRestore,restore,reloadCard,dispose(){ disposed=true;revoke(); }};
}
