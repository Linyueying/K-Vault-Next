// @ts-check
import {isFolderPath} from './files2-controller.mjs';
import {uploadRole, publicUploadNodes} from './transfer-state.mjs';
/** @typedef {Window & {Vue?:import('./state.mjs').NativeVue}} HomeWindow */

/** @typedef {{name:string,label:string,path:string,date:string,iso:string,icon:string}} RecentFile */
const recentLimit = 3;
let date,yearDate;
const fileKey = key => typeof key==='string' && key!=='' && key!=='.' && key!=='..' &&
  !/[\\\x00-\x1f\x7f]/u.test(key) && key.length<=2048 && key.trim()===key;

/** Render a bounded, read-only slice of the existing admin list. The endpoint
 * sorts by upload time across folders; do not infer global recency from a Files
 * page (which is filtered, paged by key, and often not mounted).
 * @param {import('./files2-controller.mjs').FilesWorkspace['verifiedFetch']} read
 * @param {AbortSignal} signal
 * @param {(name:string,mime:string)=>string} icon
 * @returns {Promise<RecentFile[]>} */
async function readRecentFiles(read,signal,icon) {
  const response=await read('/api/manage/list?limit='+recentLimit,{signal,headers:{Accept:'application/json','X-KVault-List':'recent'}});
  if(!response.ok)throw Error('RECENT_FILES_UNAVAILABLE');
  const body=await response.json();
  if(body?.success===false || !Array.isArray(body?.keys) || body.keys.length>recentLimit)throw Error('RECENT_FILES_INVALID');
  const seen=new Set();
  const year=new Date().getFullYear();
  return body.keys.flatMap(row=>{
    const key=row?.name, meta=row?.metadata, label=meta?.fileName, path=meta?.folderPath??'';
    if(!fileKey(key)||typeof label!=='string'||!label.trim()||!isFolderPath(path)||path.length>2048||
        meta.trashedAt||seen.has(key))return [];
    seen.add(key);
    const timestamp=Number(meta.TimeStamp);
    const time=Number.isFinite(timestamp)&&timestamp>0&&timestamp<=8640000000000000 ? new Date(timestamp) : null;
    const formatted=time?(time.getFullYear()===year
      ? (date??=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric'}))
      : (yearDate??=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'numeric',day:'numeric'}))).format(time):'';
    return [{name:key,label,path,icon:icon(label,meta.mimeType),date:formatted,iso:time?time.toISOString():''}];
  });
}

// The summary has one owner across the head start and the mounted view.
// A change of route, admission, breakpoint or privacy preference aborts it.
/** @param {import('./files2-controller.mjs').FilesWorkspace} w
 * @param {HomeWindow} win @param {{value:boolean}} compact
 * @returns {{summary:object,dispose:()=>void}} */
export function createHomeRecent(w,win,compact) {
  const {computed,ref,watch}=win.Vue;
  const recentAllowed=computed(()=>compact.value&&w.auth.status==='admin'&&w.route.section==='home'&&!w.auth.covered&&!w.auth.checking);
  const recentPreference='kvault:home-recent-hidden';
  const recentHidden=ref(false);
  /** @param {StorageEvent} [event] */
  function readRecentPreference(event) {
    if(event && event.key!==recentPreference && event.key!==null)return;
    try {
      const prefs=win.localStorage;
      if(!event||event.storageArea===prefs)recentHidden.value=prefs.getItem(recentPreference)==='1';
    } catch { /* Keep the tab's choice if storage is unavailable. */ }
  }
  readRecentPreference();
  win.addEventListener('storage',readRecentPreference);
  function toggleRecent() {
    recentHidden.value=!recentHidden.value;
    try {win.localStorage.setItem(recentPreference,recentHidden.value?'1':'0');} catch { /* Still usable without storage. */ }
  }
  const recentReadAllowed=computed(()=>recentAllowed.value&&!recentHidden.value);
  const recent=ref(/** @type {RecentFile[]} */([]));
  const recentPhase=ref('loading'),recentRevision=ref(0);
  const stop=watch(()=>/** @type {[boolean,number,number]} */([recentReadAllowed.value,w.auth.epoch,recentRevision.value]),async ([allowed,epoch],_,cleanup)=>{
    recent.value=[];
    recentPhase.value='loading';
    if(!allowed)return;
    const job=new AbortController();
    let current=true;
    const live=()=>current&&recentReadAllowed.value&&w.auth.epoch===epoch;
    const deadline=setTimeout(()=>job.abort(),12000);
    cleanup(()=>{current=false;clearTimeout(deadline);job.abort();});
    try {
      const rows=await readRecentFiles(w.verifiedFetch,job.signal,(name,mime)=>
        (/** @type {any} */(win)).KVault?.fileIconClass?.(name,mime)||'kv-file-icon kv-file-icon--file');
      if(live()&&!job.signal.aborted){recent.value=rows;recentPhase.value='ready';}
      else if(live())recentPhase.value='error';
    } catch {
      if(live())recentPhase.value='error';
    } finally {clearTimeout(deadline);}
  },{immediate:true,flush:'sync'});
  return {
    summary:{recentAllowed,recentHidden,toggleRecent,recent,recentPhase,retryRecent:()=>{recentRevision.value++;}},
    dispose(){stop();win.removeEventListener('storage',readRecentPreference);},
  };
}

const categories = [
  ['image','图片','image',''], ['video','视频','video','is-purple'],
  ['audio','音频','audio','is-green'], ['document','其他文件','file','nv-home-neutral'],
];

// Entirely decorative artwork within one real file picker. No thumbnails or remote resources.
const FolderArt = {
  template:`<svg aria-hidden="true" class="nv-folder-art" viewBox="0 0 192 134" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="nh-back" x2="0" y2="1"><stop stop-color="var(--primary)"/><stop offset="1" stop-color="var(--primary-dark)"/></linearGradient>
      <linearGradient id="nh-front" x2=".16" y2="1">
        <stop stop-color="var(--nh-sky)"/><stop offset=".45" stop-color="var(--primary-light)"/><stop offset="1" stop-color="var(--primary)"/>
      </linearGradient>
      <linearGradient id="nh-gloss" x2=".55" y2=".75"><stop stop-color="white" stop-opacity=".46"/><stop offset="1" stop-color="white" stop-opacity="0"/></linearGradient>
      <path id="nh-front-shape" d="M22 67q-2-11 10-11h47q5 0 10-4l6-5q4-3 9-3h57q12 0 10 11l-10 53q-2 11-13 11H43q-11 0-13-11Z"/>
    </defs>
    <ellipse cx="96" cy="119" rx="64" ry="5" fill="var(--primary)" opacity=".12"/>
    <path fill="url(#nh-back)" d="M25 43q-1-12 11-12h34q4 0 8 4l6 6h70q12 0 11 12l-5 54a11 11 0 0 1-11 11H41a11 11 0 0 1-11-11Z"/>
    <g class="nh-paper nh-paper--photo">
      <rect x="42" y="20" width="66" height="76" rx="8" fill="white" stroke="var(--nh-sky)"/>
      <rect x="48" y="26" width="54" height="48" rx="4" fill="var(--nh-sky)"/>
      <circle cx="87" cy="40" r="6" fill="white"/>
      <path d="m48 61 15-16q2-2 4 0l12 13 7-6q2-2 4 0l12 10v9q0 3-3 3H51q-3 0-3-3Z" fill="var(--primary)" opacity=".58"/>
    </g>
    <g class="nh-paper nh-paper--note">
      <rect x="93" y="14" width="54" height="76" rx="7" fill="white" stroke="var(--nh-sky)"/>
      <path stroke="var(--primary)" stroke-width="3" stroke-linecap="round" d="M102 25h20"/>
      <path stroke="var(--nh-sky)" stroke-width="2.6" stroke-linecap="round" d="M102 34h34m-34 7h29m-29 7h35m-35 7h23"/>
    </g>
    <g class="nh-flap">
      <use href="#nh-front-shape" fill="url(#nh-front)" stroke="var(--nh-sky)"/>
      <use href="#nh-front-shape" fill="url(#nh-gloss)" opacity=".32"/>
      <path d="M96 98V74m-10 10 10-10 10 10" fill="none" stroke="white" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>
    </g>
  </svg>`
};

/** The root owns file picking, receipt delivery and Airdrop. Mobile Home only reads
 * a bounded summary; Files and Transfers still own their full lists. */
export const HomeView = {
  name:'HomeView', props:{compact:Boolean,summary:{type:Object,required:true},workspace:{type:Object,required:true},airdrop:{type:Object,default:null}},
  components:{FolderArt},
  setup(props) {
    const win=/** @type {HomeWindow} */(window);
    if(!win.Vue)throw Error('VUE_UNAVAILABLE');
    const {computed,ref,watch}=win.Vue,w=props.workspace;
    const admin=computed(()=>w.auth.status==='admin');
    // Only current-session receipts. No history reads, names, URL or list requests.
    const completed=computed(()=>admin.value&&w.route.section==='home'&&!w.auth.covered&&!w.auth.checking
      ? w.transfers.state?.tasks.reduce((count,task)=>task.status==='done'?count+1:count,0) ?? 0 : 0);
    const canUpload=computed(()=>{
      const role=uploadRole(w.auth);
      return role==='admin'||(!!role&&publicUploadNodes(w.auth.session,role).length>0);
    });
    const canReceive=computed(()=>props.airdrop?.available.value===true&&props.airdrop?.access?.value?.receive===true);
    const loadingAir=computed(()=>props.airdrop?.loading?.value===true);
    const canOpenAir=computed(()=>props.airdrop?.canOpen.value===true);
    const categoryRoute=(key,favorite=false)=>({path:'',q:'',category:key,scope:'all',storage:'',favorite,tool:''});
    const recentContent=ref(/** @type {HTMLElement|null} */(null));
    const recentEye=ref(/** @type {HTMLElement|null} */(null));
    watch(()=>props.summary.recentHidden.value,hidden=>{
      if(hidden&&recentContent.value?.contains(win.document.activeElement))recentEye.value?.focus({preventScroll:true});
    },{flush:'sync'});
    /** @param {MouseEvent} event */
    function retryRecent(event) {
      // Keep keyboard focus before the retry button is replaced by loading/status content.
      if(event.detail===0&&event.currentTarget===win.document.activeElement)recentContent.value?.focus({preventScroll:true});
      props.summary.retryRecent();
    }
    const recentRoute=row=>({...categoryRoute(''),path:row.path,scope:'folder',sort:'dateDesc',locate:row.name});
    // Feedback only: do not consume drop/paste or start any work here.
    const dragged=ref(false);
    function drag(event) {
      dragged.value=event.type==='dragenter'&&Array.from(event.dataTransfer?.types||[]).includes('Files');
    }
    watch(()=>[w.auth.checking,w.auth.covered,w.route.section],()=>{dragged.value=false;});
    return {w,admin,completed,canUpload,canReceive,canOpenAir,loadingAir,categories,categoryRoute,drag,dragged,
      ...props.summary,recentRoute,recentContent,recentEye,retryRecent,receive:()=>props.airdrop?.open(true)};
  },
  template:`
    <article class="nv-home" aria-labelledby="nv-home-title">
      <header class="nv-page-title"><div><p v-if="!admin" class="nv-kicker"><img v-if="compact" src="/assets/img/logo-64.png" width="24" height="24" alt="">访客工作台</p>
        <h1 id="nv-home-title">{{ admin ? '我的云盘' : '文件传输' }}</h1></div>
        <div class="nv-library-pins" v-if="admin">
          <a :href="w.href('files',categoryRoute('',true))" @click.left.exact.prevent="w.navigate('files',categoryRoute('',true))">
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m12 3 2.9 5.9 6.5 1-4.7 4.5 1.1 6.5L12 18l-5.8 2.9 1.1-6.5-4.7-4.5 6.5-1Z"/></svg>收藏</a>
          <a v-if="!compact" :href="w.href('files',{tool:'trash'})" @click.left.exact.prevent="w.navigate('files',{tool:'trash'})">
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 6h16M9 6V3h6v3m-9 1 1 12q0 2 2 2h6q2 0 2-2l1-12M10 10v7m4-7v7"/></svg>回收站</a>
        </div>
      </header>
      <div class="nv-home-grid" :class="{'nv-home-grid--member':admin && canUpload}">
        <section v-if="canUpload" class="ui-group nv-home-card nv-home-upload" aria-labelledby="nv-upload-title" :data-corner-profile="admin ? 'round' : null" data-smoothed-surface>
          <div class="nv-home-section-title"><h2 id="nv-upload-title">快速上传</h2></div>
          <p v-if="admin" id="nv-upload-hint" class="kv-transfer-drop__hint">{{ compact ? '支持相册、文件及链接转存' : '拖入文件，或直接粘贴截图' }}</p>
          <button type="button" class="kv-transfer-drop nv-home-drop" :class="{dragover:dragged}" :data-native-upload-ready="w.auth.checking || w.auth.covered ? null : ''"
            :disabled="w.auth.checking || w.auth.covered" aria-label="选择文件上传" :aria-describedby="admin ? 'nv-upload-hint' : null" @click="w.uploadTo()" @dragenter="drag" @dragleave="drag" @drop="drag">
            <span class="kv-transfer-drop__icon" aria-hidden="true"><folder-art/></span>
            <strong class="kv-transfer-drop__title"><svg aria-hidden="true"><use href="#nv-upload"/></svg>{{dragged?'松开以上传':'选择文件'}}</strong>
            <small v-if="!admin" class="kv-transfer-drop__hint">{{ compact ? '从相册或文件中选择' : '也可拖入文件，或粘贴截图' }}</small>
          </button>
          <div v-if="admin" class="nv-home-section-title nv-home-url">
            <a :href="w.href('transfers',{transferTab:'url'})" @click.left.exact.prevent="w.navigate('transfers',{transferTab:'url'})">
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 15 6-6m-3 8-2.3 2.3a5 5 0 0 1-7-7L5 10m7-3 2.3-2.3a5 5 0 0 1 7 7L19 14"/></svg>URL 转存</a>
          </div>
        </section>
        <section v-else-if="canReceive" class="ui-group nv-home-card nv-home-receive" aria-labelledby="nv-receive-title" data-smoothed-surface>
          <div class="nv-home-card-heading"><span class="ui-row__icon nv-home-mark" aria-hidden="true"><svg><use href="#nv-air"/></svg></span>
            <div><h2 id="nv-receive-title">接收文件</h2><p>使用发送方提供的六位连接码配对。</p></div></div>
          <button type="button" class="btn btn--primary" :aria-busy="loadingAir" :disabled="!canOpenAir" @click="receive">{{ loadingAir ? '正在加载…' : '输入连接码' }}</button>
        </section>

        <section v-if="recentAllowed" class="ui-group nv-home-card nv-home-recent" aria-labelledby="nv-recent-heading" data-smoothed-surface>
          <div class="nv-home-section-title"><div class="nv-recent-heading"><h2 id="nv-recent-heading">最近文件</h2>
            <button type="button" class="nv-recent-toggle" ref="recentEye" :aria-expanded="!recentHidden" aria-controls="nv-recent-content"
              :aria-label="recentHidden?'显示最近文件':'隐藏最近文件'" :title="recentHidden?'显示最近文件':'隐藏最近文件'" @click="toggleRecent">
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.6"/>
                <path v-if="recentHidden" d="m4 3 16 18"/></svg>
            </button></div>
            <a :href="w.href('files',{...categoryRoute(''),sort:'dateDesc'})" @click.left.exact.prevent="w.navigate('files',{...categoryRoute(''),sort:'dateDesc'})">前往文件<span aria-hidden="true"> ›</span></a></div>
          <div id="nv-recent-content" ref="recentContent" tabindex="-1" role="group" aria-labelledby="nv-recent-heading" :hidden="recentHidden"><template v-if="!recentHidden">
            <p v-if="recentPhase==='loading'" class="nv-recent-status" role="status">正在读取最近文件…</p>
            <div v-else-if="recentPhase==='error'" class="nv-recent-status nv-recent-error"><p role="status">暂时无法读取最近文件</p><button class="btn btn--ghost" type="button" @click="retryRecent">重试</button></div>
            <p v-else-if="!recent.length" class="nv-recent-status">还没有文件，上传后会显示在这里。</p>
            <ul v-else class="nv-recent-list"><li v-for="row in recent" :key="row.name">
              <a class="ui-row" :href="w.href('files',recentRoute(row))" @click.left.exact.prevent="w.navigate('files',recentRoute(row))">
                <span class="ui-row__icon" aria-hidden="true"><i :class="row.icon"></i></span>
                <span class="ui-row__body">
                  <span class="nv-recent-name" :title="row.label">{{row.label}}</span>
                  <small v-if="recent.some(other=>other.label===row.label && other.path!==row.path)" class="ui-row__sub nv-recent-path" :title="row.path||'根目录'">{{row.path||'根目录'}}</small>
                </span>
                <time v-if="row.date" :datetime="row.iso">{{row.date}}</time><span aria-hidden="true">›</span>
              </a>
            </li></ul>
          </template></div>
        </section>

        <section v-if="admin" class="ui-group nv-home-card nv-home-types" aria-labelledby="nv-types-heading" data-smoothed-surface>
          <div class="nv-home-section-title"><h2 id="nv-types-heading">文件分类</h2>
            <a :href="w.href('files',categoryRoute(''))" @click.left.exact.prevent="w.navigate('files',categoryRoute(''))">全部文件<span aria-hidden="true"> ›</span></a></div>
          <div class="nv-categories"><a class="ui-row" v-for="([key,label,glyph,tone]) in categories" :key="key"
            :href="w.href('files',categoryRoute(key))" @click.left.exact.prevent="w.navigate('files',categoryRoute(key))">
            <span class="ui-row__icon nv-tile-icon" :class="tone" aria-hidden="true"><i class="kv-file-icon" :class="'kv-file-icon--'+glyph"></i></span><span>{{ label }}</span></a></div>
        </section>

        <section class="ui-group nv-home-card nv-home-tools" aria-labelledby="nv-tools-heading" data-smoothed-surface>
          <div class="nv-home-section-title"><h2 id="nv-tools-heading">常用工具</h2></div>
          <div class="nv-tools">
            <button v-if="compact && airdrop?.available.value" type="button" class="ui-row" data-global-airdrop :aria-busy="loadingAir" :disabled="!canOpenAir" @click="airdrop.open()">
              <span class="ui-row__icon" aria-hidden="true"><svg><use href="#nv-air"/></svg></span><span class="ui-row__body"><b class="ui-row__title">隔空投送</b><small class="ui-row__sub">{{ loadingAir ? '正在加载…' : '连接其他设备' }}</small></span><span aria-hidden="true">›</span></button>
            <a class="ui-row" v-if="admin" :href="w.href('shares',{shareTab:'collect',path:'',collectDraft:false})" @click.left.exact.prevent="w.navigate('shares',{shareTab:'collect',path:'',collectDraft:false})">
              <span class="ui-row__icon" aria-hidden="true"><svg><use href="#nv-inbox"/></svg></span><span class="ui-row__body"><b class="ui-row__title">收文件</b><small class="ui-row__sub">管理收件链接</small></span><span aria-hidden="true">›</span></a>
            <a class="ui-row" href="/vault.html" target="_blank" rel="noopener noreferrer" aria-label="密码库，新标签页打开"><span class="ui-row__icon" aria-hidden="true"><svg><use href="#nv-lock"/></svg></span>
              <span class="ui-row__body"><b class="ui-row__title">密码库</b><small class="ui-row__sub">独立安全空间</small></span><span aria-hidden="true">↗</span></a>
            <a class="ui-row" href="/show" target="_blank" rel="noopener noreferrer" aria-label="公开影像展，新标签页打开"><span class="ui-row__icon" aria-hidden="true"><svg><use :href="compact ? '#nv-gallery' : '#nv-image'"/></svg></span>
              <span class="ui-row__body"><b class="ui-row__title">公开影像展</b><small class="ui-row__sub">浏览公开作品</small></span><span aria-hidden="true">↗</span></a>
            <a class="ui-row" v-if="admin" href="/webdav.html" target="_blank" rel="noopener noreferrer" aria-label="外部接入，新标签页打开"><span class="ui-row__icon" aria-hidden="true"><svg><use :href="compact ? '#nv-plug' : '#nv-folder'"/></svg></span>
              <span class="ui-row__body"><b class="ui-row__title">外部接入</b><small class="ui-row__sub">WebDAV · MCP</small></span><span aria-hidden="true">↗</span></a>
          </div>
        </section>
      </div>
      <a v-if="completed" class="ui-row nv-home-activity" :href="w.href('transfers',{transferTab:'queue'})"
        @click.left.exact.prevent="w.navigate('transfers',{transferTab:'queue'})">
        <svg aria-hidden="true"><use href="#nv-transfer"/></svg>已完成 {{ completed }} 项传输
        <span>查看队列<span aria-hidden="true"> ›</span></span>
      </a>
    </article>`,
};
