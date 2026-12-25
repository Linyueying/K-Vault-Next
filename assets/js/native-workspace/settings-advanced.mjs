// @ts-check
import {watchPanel} from './panel-motion.mjs';
import {PANELS,SCOPE,TOKEN_STORAGES,availableDatabaseActions,DB_SERIES_LIMIT,databaseSeriesKind,createAdvancedSettings,tokenForm} from './settings-advanced-model.mjs';

const phaseText={idle:'待开始',checking:'正在迁移或核对',review:'需要核对',ready:'D1 已接管',kv:'兼容 KV 模式',
  running:'进行中',paused:'已暂停',done:'已结束',unavailable:'暂不可用',binding_mismatch:'绑定不一致',unknown:'状态未识别',unsupported:'不支持',unbound:'未绑定',missing:'缺少绑定'};
const n=v=>v===null?'未核验':String(v);
const bytes=n=>n===null?'未核验':n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KiB':(n/1048576).toFixed(1)+' MiB';
const outcome={completed:'已完成',uploaded:'已上传',cancelled:'已取消',failed:'失败',expired:'已过期'};
const date=n=>n?new Date(n).toLocaleString():'未记录';
const actions={start:'开始或重启迁移',continue:'继续下一批迁移',pause:'暂停迁移',cleanup:'清理下一批旧索引',cleanup_restart:'重新检查并清理旧索引'};
const upgradeHints={
  idle:'D1 尚未接管。首次安装也需完成一次迁移；若之前暂停，重启会从头核对，已导入的记录不会自动撤销。所有站点的普通业务都必须等待接管完成。',
  checking:'迁移期间业务接口暂不可用。选择继续下一批，或单独确认连续推进。离开页面不等于暂停服务端维护。',
  review:'存在待核对的历史记录。请先处理下方差异，不要清理旧 KV 或替换绑定；核对后可重新开始。',
  ready:'请保留 DB、img_url 两种绑定，先验证上传、下载与旧链接。旧 KV 索引清理可选，且删除不可撤销。',
  binding_mismatch:'绑定与迁移记录不一致。请核对并恢复原 DB、img_url 绑定，重新部署后再读取；不要替换为空库或删除迁移标记。',
  unavailable:'目前无法核对数据库状态。请检查 Cloudflare Pages 的 DB（D1）和 img_url（KV）绑定、数据库健康状况，再重新读取。不要因故障清空原绑定。',
};
export const AdvancedSettings={
  name:'AdvancedSettings',props:{workspace:{type:Object,required:true},group:{type:String,required:true},initialPublication:{type:Object,default:null}},emits:['settings-changed','close-focused'],
  setup(props,{emit}) {
    const {h,reactive,ref,watch,onMounted,onBeforeUnmount}=globalThis.Vue;
    const ws=props.workspace;
    // Only a visible panel can act; the existing listener receives the confirmed group and response.
    const hub=createAdvancedSettings(ws,props.group,{reactive,visible:()=>!document.hidden,onSettingsChanged:(key,view)=>emit('settings-changed',key,view)});
    const s=hub.s,form=ref(tokenForm()),explicitTokenForm=ref(false),editing=ref(''),label=ref(''),show=ref(false),listLimit=ref(40);
    const work=ref(null),locatorInput=ref(null),publishForm=reactive({title:'',tag:''});
    if(props.initialPublication)hub.openPublication(props.initialPublication);
    watchPanel(watch,()=>ws.route.section==='settings'&&ws.route.group===props.group&&!ws.auth.covered&&!ws.auth.checking
      ?s.panel:null,'.native-settings .ns-management');
    const drafts=()=>s.data?.items?.map(()=>({title:'',approved:false}))||[];
    const batchDraft=ref(drafts());
    const dav=reactive({username:'',password:'',backend:'',root:null});
    function clearSensitive(){if(locatorInput.value)locatorInput.value.value='';show.value=false;dav.password='';hub.conceal();}
    const hide=()=>{if(document.hidden) clearSensitive();};
    const close=()=>{clearSensitive();hub.close();if(props.initialPublication)emit('close-focused');};
    onMounted(()=>{window.addEventListener('pagehide',clearSensitive);document.addEventListener('visibilitychange',hide);});
    onBeforeUnmount(()=>{document.removeEventListener('visibilitychange',hide);window.removeEventListener('pagehide',clearSensitive);clearSensitive();hub.dispose();});
    watch(()=>s.data,d=>{
      batchDraft.value=drafts();
      if(locatorInput.value)locatorInput.value.value='';work.value=null;form.value=tokenForm();editing.value='';explicitTokenForm.value=false;label.value='';show.value=false;listLimit.value=40;
      if(s.panel==='webdav'&&d) Object.assign(dav,{username:d.credentials.username,password:'',backend:d.credentials.backend,
        root:d.mount.status==='missing'?null:d.mount.root});else Object.assign(dav,{username:'',password:'',backend:'',root:null});
    });
    const btn=(name,fn,disabled=false)=>h('button',{type:'button',class:'ns-btn',disabled,onClick:fn},name);
    const hint=t=>h('p',{class:'ns-hint'},t);
    const list=(rows,build)=>h('ul',{class:'ns-admin-rows'},rows.slice(0,listLimit.value).map(r=>h('li',{key:r.id},build(r))));
    const more=rows=>rows.length>listLimit.value?btn('显示更多',()=>{listLimit.value+=40;}):null;
    function field(text,control) {return h('label',{class:'ns-control'},[h('span',text),control]);}
    function input(value,set,attrs={}){
      return h('input',{type:'text',autocomplete:'off',disabled:s.busy||!!s.review,value,onInput:e=>set(e.target.value),...attrs});
    }
    function select(value,set,options){
      return h('select',{value,disabled:s.busy||!!s.review,onChange:e=>set(e.target.value)},
        options.map(([v,t,disabled])=>h('option',{key:v,value:v,disabled},t)));
    }
    function box(checked,set,text,disabled=false){
      return h('label',{class:'ns-tick'},[h('input',{type:'checkbox',checked,disabled:s.busy||!!s.review||disabled,onChange:e=>set(e.target.checked)}),text]);
    }
    function flagSet(title,all,selected,replace,labels={},disabled=false){
      return h('fieldset',{class:'ns-tools'},[h('legend',title),...all.map(k=>box(selected.includes(k),on=>
        replace(on?[...new Set([...selected,k])]:selected.filter(v=>v!==k)),labels[k]||k,disabled))]);
    }
    function startForm(r){
      hub.cancel();s.issued='';form.value=tokenForm(r);editing.value=r?.id||'';explicitTokenForm.value=true;
    }
    function tokens(d){
      const editRow=editing.value?d.rows.find(x=>x.id===editing.value):null,f=form.value;
      const locked=s.busy||!!s.review;
      const formUI=explicitTokenForm.value?h('div',{class:'ns-admin-sub'},[
        h('h4',editRow?'编辑 Token':'新建 Token'),
        field('名称',input(f.name,v=>{f.name=v;},{maxlength:120})),
        flagSet('授权范围',d.scopes,f.scopes,v=>{f.scopes=v;},SCOPE),
        box(f.enabled,v=>{f.enabled=v;},'启用此 Token'),
        field(editRow?'有效期（留空不修改）':'有效期',select(f.days,v=>{f.days=v;},
          [['',editRow?'保持不变':'不设置期限'],['7','7 天'],['30','30 天'],['90','90 天'],['365','365 天'],...(editRow?[['0','改为永久']]:[])])),
        editRow?.extraPolicies?hint('此 Token 有额外策略。为保留限制，不在这里更改策略。'):null,
        flagSet('允许的节点（不选则不限制）',TOKEN_STORAGES,f.allowed,v=>{f.allowed=v;},{},editRow?.extraPolicies),
        field('允许的目录前缀',input(f.folder,v=>{f.folder=v;},{disabled:locked||!!editRow?.extraPolicies,maxlength:1024})),
        field('每个文件上限（MiB，留空不限）',input(f.maxMiB,v=>{f.maxMiB=v;},{type:'number',min:0,step:'any',disabled:locked||!!editRow?.extraPolicies})),
        h('div',{class:'ns-actions'},[btn('检查 Token 更改',()=>hub.prepare(editRow?'edit':'new',{id:editRow?.id,draft:f}),locked),
          btn('收起表单',()=>{hub.cancel();explicitTokenForm.value=false;form.value=tokenForm();},s.busy)]),
      ]):null;
      return [hint(d.needsProof?'修改需按具体操作完成二次认证。':'此部署由原管理接口鉴权；如服务要求二次认证，写入不会降级重试。'),
        btn('新建 Token',()=>startForm(null),locked),formUI,
        list(d.rows,r=>[h('strong',r.name),hint('标识：'+r.id+' · 创建 '+date(r.createdAt)+' · 调用 '+n(r.quota)+' 次 · 最近使用 '+date(r.lastUsedAt)),hint((r.enabled?'启用':'停用')+' · '+r.scopes.map(k=>SCOPE[k]||k).join('、')+
          ' · '+(r.expiresAt?'有效期至 '+date(r.expiresAt):'永久有效')),h('div',{class:'ns-actions'},[
            btn('编辑',()=>startForm(r),locked),btn(r.enabled?'停用':'启用',()=>hub.prepare('toggle',{id:r.id}),locked),
            btn('轮换密钥',()=>hub.prepare('rotate',{id:r.id}),locked),btn('删除',()=>hub.prepare('delete',{id:r.id}),locked),
          ])]),!d.rows.length?hint('还没有 API Token。'):null,more(d.rows)];
    }
    function proofPanels(d){
      const devices=s.panel==='devices',locked=s.busy||!!s.review;
      return [devices?null:field('新通行密钥备注',input(label.value,v=>{label.value=v;},{maxlength:80})),
        devices?btn('退出所有其他设备',()=>hub.prepare('revoke',{id:'others'}),locked||!d.rows.some(x=>!x.current)):
          btn(globalThis.KVaultPasskey?.supported?.()?'登记通行密钥':'此浏览器不支持登记通行密钥',()=>hub.prepare('add',{label:label.value}),locked || !label.value.trim() || !globalThis.KVaultPasskey?.supported?.()),
        list(d.rows,r=>[h('strong',devices?(r.current?'当前设备':'登录设备'):r.label),
          devices?hint(r.agent+' · 最近活动 '+date(r.lastSeen)):null,
          !devices||!r.current?btn(devices?'退出此设备':'撤销此通行密钥',()=>hub.prepare('revoke',{id:r.id}),locked):null]),
        !d.rows.length?hint(devices?'未返回设备。':'还没有通行密钥。'):null,more(d.rows)];
    }
    function webdav(d){
      const locked=s.busy||!!s.review, m=d.mount;
      return [hint('WebDAV 地址：'+location.origin+'/dav。空密码表示不修改，已有密码不回显。'),
        field('WebDAV 用户名',input(dav.username,v=>{dav.username=v;},{maxlength:64})),
        field('新密码（可留空）',input(dav.password,v=>{dav.password=v;},{type:'password',autocomplete:'new-password',maxlength:128,spellcheck:false})),
        field('写入节点',select(dav.backend,v=>{dav.backend=v;},TOKEN_STORAGES.filter(v=>v!=='webdav').map(k=>[k,k]))),
        btn('检查凭据或节点更改',()=>{hub.prepare('credentials',{...dav});if(s.review)dav.password='';},locked||!d.canSave),
        h('h4','网络磁盘挂载目录'),hint(m.status==='unsupported'?'当前部署不支持独立挂载目录。':m.status==='missing'?'原目录已失效，需要重新选择。':'当前挂载：'+(m.root||'文件库根目录')),
        m.status==='unsupported'?null:field('挂载目标',select(dav.root===null?'__pending__':dav.root,v=>{dav.root=v;},
          [...(m.status==='missing'?[['__pending__','请选择新目录',true]]:[]),['','文件库根目录'],...m.folders.map(k=>[k,'/'+k])])),
        m.status==='unsupported'?null:btn('检查挂载变更',()=>hub.prepare('mount',{path:dav.root}),locked||dav.root===null||(m.status!=='missing' && m.root===dav.root))];
    }
    function publication(d){
      if(d.items){
        const forms=batchDraft.value,locked=s.busy||!!s.review;
        return [hint('清单内每个文件都需单独同意。最后的“确认公开”才会按顺序提交。关闭此项或离开会停止后续提交；在途请求不能撤回，返回作品清单可核对。'),
          h('ol',{class:'ns-admin-rows','aria-label':'逐项核对已选文件'},d.items.map((r,i)=>{
            const f=forms[i];return h('li',{key:i},[h('strong',(i+1)+' · '+r.name),
              hint('目录：'+(r.folder||'根目录')+' · '+(r.kind==='image'?'图片':'视频')+' · '+bytes(r.size)+' · '+date(r.at)),
              f?field('公开标题（可留空）',input(f.title,v=>{f.title=v;},{maxlength:120})):null,
              f?box(f.approved,v=>{f.approved=v;},'同意将这个文件公开到影像展'):null]);})),
          field('共同公开标签（可留空）',input(publishForm.tag,v=>{publishForm.tag=v;},{maxlength:40})),
          hint('展示媒体及原文件名可被任何访客看到、下载或转发，撤下不能收回副本。'),
          btn('核对全部公开内容',()=>hub.prepare('publish',{items:forms,tag:publishForm.tag}),locked||forms.length!==d.items.length||!forms.every(f=>f.approved))];
      }
      return [h('h4',d.name),hint('来源目录：'+(d.folder||'根目录')+' · '+(d.kind==='image'?'图片':'视频')+' · '+bytes(d.size)),
        hint('这会将所选媒体加入本站公开影像展，不是私密分享。访客无需登录即可查看，原文件名仍可见。此时尚未提交。'),
        field('公开标题（可留空）',input(publishForm.title,v=>{publishForm.title=v;},{maxlength:120})),
        field('公开标签（可留空）',input(publishForm.tag,v=>{publishForm.tag=v;},{maxlength:40})),
        btn('核对公开内容',()=>hub.prepare('publish',{...publishForm}),s.busy||!!s.review)];
    }
    function publicationResults(){
      if(s.panel!=='publication'||!s.publishResults.length)return null;
      const labels={waiting:'待提交',sending:'已发出，等候回执',added:'已发布',existing:'已存在，未改作品',changed:'文件或资格已变化，未获发布',denied:'请求被拒绝',uncertain:'回执未确认，请先核对',unattempted:'未提交'};
      return h('div',{class:'ns-admin-sub'},[h('h4','逐项结果'),h('ol',{class:'ns-admin-rows'},s.publishResults.map((r,i)=>
        h('li',{key:i},[h('strong',r.name),hint('目录：'+(r.folder||'根目录')+' · '+labels[r.state])]))),
        s.publishing?btn('停止后续发布',hub.stopPublication):null]);
    }
    function exhibition(d){
      const locked=s.busy||!!s.review, f=work.value;
      return [hint('仅管理已在影像展里的作品。不会把文件自动公开，也不会在列表载入图片或视频。'),
        h('details',[h('summary','旧 KV 作品如何管理？'),
          hint('已经展出的作品仍可撤下；来源仍符合公开条件的作品也可修改标题、说明与标签。没有 D1 文件索引的历史文件，不能直接新增为展品。'),
          hint('先到系统维护检查迁移。文件已正确导入后，旧作品可在此核对；新作品请从文件中选择。不会替你开始迁移。'),
          btn('查看系统维护',()=>ws.navigate('settings',{group:'maintenance'}),locked)]),
        d.rows.some(r=>r.sourcePending)?hint('待核对的作品已隐藏。仅在确认当前文件可公开时重新发布，原文案将保留。'):null,
        ...(!d.rows.length?[hint('此页没有作品。')]:[]),
        list(d.rows,r=>[h('strong',r.title),hint([r.kind==='image'?'图片':r.kind==='video'?'视频':r.sourcePending?'来源待核对 · 已隐藏':'源文件已不可公开',r.tag,date(r.at)].filter(Boolean).join(' · ')),
          r.caption?hint(r.caption):null,r.sourcePending&&!r.candidate?hint('暂无可公开的 D1 候选文件。'):null,
          h('div',{class:'ns-actions'},[r.kind||r.sourcePending?btn(r.sourcePending?'编辑文案':'编辑作品',()=>{
            hub.cancel();work.value={id:r.id,title:r.customTitle,caption:r.caption,tag:r.tag};},locked):null,
          r.candidate?btn('核对当前文件',()=>{work.value=null;hub.prepare('confirm-source',{id:r.id});},locked):null,
          btn('撤下作品',()=>{work.value=null;hub.prepare('remove',{id:r.id});},locked)])]),
        f?h('div',{class:'ns-admin-sub'},[h('h4','编辑作品'),
          field('作品标题（留空沿用文件名）',input(f.title,v=>{f.title=v;},{maxlength:120})),
          field('作品说明',h('textarea',{value:f.caption,maxlength:800,rows:3,disabled:locked,onInput:e=>{f.caption=e.target.value;}})),
          field('作品标签',input(f.tag,v=>{f.tag=v;},{maxlength:40})),
          h('div',{class:'ns-actions'},[btn('检查作品修改',()=>hub.prepare('edit',{...f}),locked),btn('取消编辑',()=>{work.value=null;},locked)])]):null,
        h('div',{class:'ns-actions'},[d.canBack?btn('上一页作品',()=>void hub.pageShow('back'),locked):null,
          d.next?btn('下一页作品',()=>void hub.pageShow('next'),locked):null])];
    }
    function maintenance(d){
      if(s.panel==='connections')return [hint('仅查看本面板不会探测。开始检测将访问已配置的服务，且可能清理超期的 Telegram 上传任务。'),
        btn('准备连接检测',()=>hub.prepare('probe'),s.busy||!!s.review),
        d.rows?h('ul',d.rows.map(r=>h('li',{key:r.label},r.label+'：'+({connected:'已连接',unconfigured:'未配置',failed:'本次连接未成功',unverified:'未能核验'})[r.state]))):null];
      if(s.panel==='version') return [h('strong',d.message),hint([d.channel,d.commit?'当前 '+d.commit.slice(0,12):'',d.upstream?'上游 '+d.upstream.slice(0,12):'',d.checkedAt?'检查于 '+date(d.checkedAt):''].filter(Boolean).join(' · ')),
        d.compare?h('a',{class:'ns-btn',href:d.compare,target:'_blank',rel:'noopener noreferrer'},'查看提交差异'):null];
      if(s.panel==='usage')return [hint('计划：'+d.plan+(d.date?' · 周期 '+d.date:'')+(d.next?' · 重置 '+d.next:'')),
        ...d.sources.map(src=>h('div',{key:src.label,class:'ns-admin-sub'},[h('h4',src.label),
          hint(!src.available?'此项用量未核验。':src.estimated?'未获得实际字节数，不按零计算。':'占用 '+bytes(src.bytes)+(src.metered?' · 按量计费':' / '+bytes(src.totalBytes))),
          src.ops?.length?h('ul',src.ops.map(op=>h('li',{key:op.label},src.period+' · '+op.label+'：已用 '+n(op.used)+(op.limit===null?'，未返回固定额度':'，限额 '+n(op.limit)+'，剩余 '+n(op.remaining))))):hint('操作统计不可用。'),
          src.details.length?h('details',[h('summary','查看用量明细'),h('ul',src.details.map(m=>h('li',{key:m.label},m.label+'：'+(m.unit==='bytes'?bytes(m.value):n(m.value))))),
            src.analyticsUnavailable?hint('未取得分析服务的读写统计。表行数来自本地数据库，二者独立。'):null,
            src.schema===false?hint('表结构未通过核验，请查看部署迁移情况。表行数不能证明文件可读。'):null,
            src.tables.length?h('div',[h('h4','各业务表行数'),h('ul',src.tables.map(t=>h('li',{key:t.name},t.name+'：'+n(t.rows))))]):null]):null])),
        !d.sources.length?hint('服务没有返回可用数据，不代表用量为零。'):null];
      if(s.panel==='airdrop')return [hint('中转节点：'+(d.backend||'未返回')),h('div',{class:'ns-actions'},
        [1,7,30].map(range=>btn('近 '+range+' 天',()=>void hub.open('airdrop',{range}),s.busy || !!s.review || range===d.range))),
        !d.loaded?hint('统计暂不可用，未将缺失数据计作零。'):h('div',[
          hint('投送 '+n(d.total)+' 次 · 完成 '+n(d.completed)+' · 失败 '+n(d.failed)+' · 访客 '+n(d.guests)+' · 传输 '+bytes(d.bytes)+' · 活跃房间 '+n(d.active)+' · 成功率 '+(d.rate===null?'未核验':d.rate+'%')),
          h('details',[h('summary','逐日与最近记录'),h('ul',d.days.map(r=>h('li',{key:r.day},r.day+'：完成 '+n(r.completed)+' / '+n(r.total)))),
            h('ul',d.recent.map((r,i)=>h('li',{key:i},[date(r.at),r.guest?'访客':'账户',r.name||'未命名',outcome[r.outcome]||'未知状态',bytes(r.size),r.duration===null?'耗时未记录':'耗时 '+Math.round(r.duration/1000)+' 秒'].join(' · ')))),
            hint('本视图不展示房间取件码和 IP 地址。')]),
          btn('清空全部投送记录',()=>hub.prepare('clear'),s.busy || !!s.review)] )];

      const ops=availableDatabaseActions(d),seriesKind=databaseSeriesKind(d),locked=s.busy||!!s.review;
      return [h('strong',d.phase==='idle'?'待开始／已暂停':phaseText[d.phase]||'状态未识别'),upgradeHints[d.phase]?hint(upgradeHints[d.phase]):null,
        hint(d.busy?'服务器正忙，稍后再刷新。':'默认只推进一批；连续推进需要单独确认。离开界面不再提交下一批。'),
        d.scanned!==null?hint('已扫描 '+d.scanned+'，已导入 '+(d.imported??'未知')):null,
        d.readyAt?hint('切换时间：'+date(d.readyAt)):null,
        d.cleanup?hint('旧索引清理：'+(phaseText[d.cleanup]||'状态未知')+' · 删除 '+n(d.deleted)+' 条，保留 '+n(d.retained)+' 条'):null,
        d.conflicts.length?h('ul',d.conflicts.map(r=>h('li',{key:r.label},r.label+'：'+r.n))):null,
        d.codes.length?h('details',[h('summary','定位样本（'+d.codes.length+'）'),hint('这些编号是有限样本，不含原始键。本机匹配不会发送输入内容。'),
          h('ul',d.codes.map((r,i)=>h('li',{key:i},[r.label+' · ',h('code',r.code)]))),
          field('输入已知的 KV 键，仅在本机匹配',h('input',{ref:locatorInput,type:'password',maxlength:2048,autocomplete:'off',spellcheck:false,disabled:locked})),
          btn('在本机匹配编号',()=>{const f=locatorInput.value;if(f){const value=f.value;f.value='';void hub.matchLocator(value);}},locked),
          s.locatorResult?h('p',{role:'status',class:'kv-feedback'},s.locatorResult):null]):null,
        h('div',{class:'ns-actions'},ops.map(op=>btn(actions[op],()=>hub.prepare(op),locked))),
        seriesKind&&!s.series?btn(seriesKind==='continue-series'?'连续推进已开始的迁移':'连续推进已开始的清理',()=>hub.prepare(seriesKind),locked):null,
        s.series?h('div',{class:'ns-review kv-feedback'},[hint('本次续跑已收到 '+s.series.done+' / '+DB_SERIES_LIMIT+' 次批次回执。停止只阻止后续请求；服务端在途批次不能撤回。'),
          btn(s.series.stopped?'已停止续跑':'停止后续请求',hub.stopSeries,s.series.stopped)]):null,
        d.canConfigure && !d.busy && d.kv && d.d1 && typeof d.dual==='boolean'?
          h('div',{class:'ns-actions'},[btn((d.dual?'关闭':'启用')+'旧 KV 双写',()=>hub.prepare('dual'),locked),d.dualSource==='kv'?btn('恢复部署的双写策略',()=>hub.prepare('dual-default'),locked):null]):hint('旧 KV 索引双写已退役。完成 D1 接管后仅使用 D1 权威文件索引。')];
    }
    function receipt() {
      if(!s.issued)return null;
      return h('div',{class:'ns-review'},[h('strong','一次性密钥'),hint('请立即保存。离开本页或将浏览器切到后台后不会再显示。'),
        field('新密钥',h('input',{readonly:true,type:show.value?'text':'password',value:s.issued,autocomplete:'off',spellcheck:false})),
        h('div',{class:'ns-actions'},[btn(show.value?'隐藏明文':'显示明文',()=>{show.value=!show.value;}),
          btn('复制密钥',async()=>{
            const key=s.issued,epoch=ws.auth.epoch;let ok=false;
            try{await navigator.clipboard.writeText(key);ok=true;}catch{}
            if(key&&s.issued===key&&ws.auth.epoch===epoch&&!ws.auth.covered&&ws.route.section==='settings'&&ws.route.group===props.group)
              s.message=ok?(ws.feedback?.('已复制。')??'已复制。'):'未复制。可显示密钥并手动复制。';}),
          btn('已保存，清除显示',clearSensitive)])]);
    }
    return ()=>{
      const items=PANELS[props.group]||[];
      if(!items.length || ws.auth.status!=='admin' || ws.route.section!=='settings' || ws.route.group!==props.group)return null;
      const item=s.panel==='publication'?['publication','公开到影像展']:items.find(([k])=>k===s.panel);
      if(!item)return h('div',{class:'ns-card ns-management'},[h('h3','管理操作'),hint('只有打开某项后才读取对应数据。'),h('div',{class:'ns-operation-list'},
        items.map(([k,t])=>h('button',{type:'button',key:k,class:'ns-operation',disabled:k==='passkeys'&&ws.auth.session?.auth?.passkeyAvailable!==true,
          onClick:()=>void hub.open(k)},t)))]);
      const content=s.loaded && s.data ? (s.panel==='publication'?publication(s.data):s.panel==='show'?exhibition(s.data):s.panel==='tokens'?tokens(s.data):s.panel==='webdav'?webdav(s.data):['devices','passkeys'].includes(s.panel)?proofPanels(s.data):maintenance(s.data)) : [];
      return h('div',{class:'ns-card ns-management','data-settings-panel':s.panel},[h('h3',item[1]),btn('关闭此项',close),
        ...content,publicationResults(),s.busy?hint('正在处理…'):null,
        s.review?h('div',{class:'ns-review kv-feedback'},[h('strong','确认以下操作？'),hint(s.review),
          h('div',{class:'ns-actions'},[btn(hub.confirmLabel,()=>void hub.commit(),s.busy),btn('取消',hub.cancel,s.busy)])]):null,
        receipt(),s.message?h('p',{class:'ns-note kv-feedback',role:s.failed?'alert':'status'},s.message):null,
        s.panel==='publication'?btn('核对已展示作品',()=>void hub.open('show'),s.busy||!!s.review):s.panel==='connections'?(s.failed&&!s.loaded?btn('返回检测说明',()=>void hub.open('connections'),s.busy):null):btn('重新读取',()=>void hub.open(s.panel,{range:s.data?.range}),s.busy || !!s.review),
      ]);
    };
  },
};
