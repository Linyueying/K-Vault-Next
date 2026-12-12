// @ts-check
/** @typedef {{fileIconClass:(name:string,mime?:string)=>string,formatBytes:(bytes:number)=>string,
 * showToast:(message:string,tone?:string)=>void}} Presentation */
/** @typedef {Window & {Vue?:import('./state.mjs').NativeVue,KVault?:Presentation,AirdropPanel?:object}} HomeWindow */
/** @typedef {{pendingCode:string,phase:string,chooseRecv:()=>void,reset:()=>void,leaving:boolean}} AirHandle */
/** A small bounded preview from the existing administrator listing; never a public feed.
 * @param {{name?:unknown,metadata?:any}} raw */
function recentEntry(raw) {
  if (typeof raw?.name !== 'string' || !raw.name || raw.name.startsWith('folder:')) return null;
  const core = /** @type {HomeWindow} */ (window).KVault;
  const meta = raw.metadata || {};
  const title = typeof meta.fileName === 'string' && meta.fileName ? meta.fileName : raw.name;
  const url = '/file/' + encodeURIComponent(raw.name);
  return {key:raw.name, title, url, icon:core?.fileIconClass(title,meta.fileType) || 'fas fa-file',
    size:typeof meta.fileSize === 'number' && meta.fileSize >= 0 ? core?.formatBytes(meta.fileSize) || '' : '',
    folder:meta.folderPath || '根目录', preview:'/preview.html?' + new URLSearchParams({url,title})};
}

const categories = [
  ['image','图片','image','blue'], ['video','视频','video','violet'],
  ['audio','音频','audio','mint'], ['document','其他文件','file','amber'],
];

/** Native home content; dialog/transport protocols belong to the existing Airdrop component.
 * Nothing is loaded simply because this component's code was imported. */
export const HomeView = {
  name:'HomeView', props:{workspace:{type:Object,required:true}},
  setup(props) {
    const win = /** @type {HomeWindow} */ (window);
    if (!win.Vue) throw new Error('VUE_UNAVAILABLE');
    const {ref,computed,watch,onBeforeUnmount,nextTick} = win.Vue;
    const w = props.workspace;
    const admin = computed(() => w.auth.status === 'admin');
    const canUpload = computed(() => !!w.auth.session && w.auth.session.mode !== 'guest-airdrop' &&
      (admin.value || w.auth.session.canPublicUpload));
    const capability = computed(() => {
      const s = w.auth.session;
      const a = s?.auth.airdrop;
      if (!a?.enabled) return {enabled:false, guestAllowed:false, guestReceiveAllowed:false, nodes:[]};
      return {...a, guestAllowed:s.mode !== 'guest-airdrop' && (a.guestAllowed === true || !s.auth.authRequired),
        guestReceiveAllowed:a.guestReceiveAllowed === true || !s.auth.authRequired};
    });
    const canAir = computed(() => !!win.AirdropPanel && capability.value.enabled &&
      (admin.value || capability.value.guestAllowed || capability.value.guestReceiveAllowed));
    const airMounted = ref(false), airOpen = ref(false), air = ref(/** @type {AirHandle|null} */ (null));
    let airIntent = '';
    /** @param {boolean} [receive] */
    async function openAir(receive = false) {
      if (!canAir.value || w.auth.checking || w.route.section !== 'home' ||
        (receive && !admin.value && !capability.value.guestReceiveAllowed)) return;
      airMounted.value = true;
      await nextTick();
      if (!alive || !air.value || !canAir.value || w.auth.checking || w.route.section !== 'home') return;
      const code = w.route.airdrop;
      if (code && receive && !airOpen.value) air.value.pendingCode = code;
      airOpen.value = true;
      await nextTick();
      if (receive && !code && air.value?.phase === 'choose') air.value.chooseRecv();
    }
    watch(() => [w.route.section,w.route.airdrop,w.route.receive,canAir.value],() => {
      if (w.route.section !== 'home' || !canAir.value) return;
      const intent = w.route.airdrop || (w.route.receive ? 'receive' : '');
      if (intent && intent !== airIntent) { airIntent = intent; void openAir(true); }
      if (!intent) airIntent = '';
    },{immediate:true,flush:'post'});

    const rows = ref([]), phase = ref('idle');
    let seq = 0, controller, alive = true;
    function cancel() { ++seq; controller?.abort(); controller = undefined; }
    async function refresh() {
      if (!admin.value || w.auth.checking || w.route.section !== 'home') return;
      cancel();
      const id = seq, epoch = w.auth.epoch;
      const valid = () => alive && seq === id && w.auth.epoch === epoch && admin.value && w.route.section === 'home';
      controller = new AbortController();
      phase.value = 'loading';
      try {
        const r = await w.verifiedFetch('/api/manage/list?limit=4',{signal:controller.signal});
        if (!r.ok) throw new Error('RECENT_UNAVAILABLE');
        const payload = await r.json();
        if (!Array.isArray(payload.keys)) throw new Error('RECENT_UNAVAILABLE');
        if (valid()) {
          rows.value = payload.keys.slice(0,4).map(recentEntry).filter(Boolean);
          phase.value = 'ready';
        }
      } catch {
        if (valid()) phase.value = 'error';
      }
    }
    watch(() => [w.route.section, w.auth.status], () => {
      if (!admin.value) { cancel(); rows.value = []; phase.value = 'idle'; }
      else if (w.route.section !== 'home') {
        cancel();
        if (phase.value === 'loading') phase.value = 'idle';
      } else if (phase.value === 'idle') void refresh();
    },{immediate:true});
    const receipt = () => {
      if (!admin.value) return;
      if (w.route.section === 'home') void refresh(); else phase.value = 'idle';
    };
    window.addEventListener('kvault:upload-published',receipt);
    onBeforeUnmount(() => {
      alive = false; cancel();
      // An expired private component must stop consuming the old room's responses.
      if (air.value) { air.value.reset(); air.value.leaving = true; }
      window.removeEventListener('kvault:upload-published',receipt);
    });
    const toast = (message,tone = 'info') => win.KVault?.showToast(message,tone);
    return { w, admin, canUpload, capability, canAir, categories, rows, phase, refresh,
      openAir, airMounted, airOpen, air, toast };
  },
  template:`
    <article class="nv-home" aria-labelledby="nv-home-title">
      <div class="nv-page-title"><div><p class="nv-kicker">工作台</p><h1 id="nv-home-title">我的云盘</h1></div>
        <span class="nv-role"><i></i>{{ admin ? '管理员' : '公开工作区' }}</span></div>

      <section v-if="canUpload" class="nv-upload" aria-labelledby="nv-upload-title">
        <div class="nv-hero-art" aria-hidden="true"><svg viewBox="0 0 150 100"><use href="#nv-stack"/></svg></div>
        <div class="nv-upload-body"><p class="nv-hero-tag">文件上传</p><h2 id="nv-upload-title">上传并获取链接</h2>
          <p>保存文件，生成可分享的直链。</p></div>
        <button type="button" class="nv-upload-action" :data-native-upload-ready="w.auth.checking ? null : ''" :disabled="w.auth.checking" @click="w.uploadTo()">
          <svg aria-hidden="true"><use href="#nv-upload"/></svg>上传文件</button>
      </section>
      <section v-else class="nv-receive-intro"><p class="nv-kicker">访客接收</p><h2>有人给你发了文件？</h2>
        <p>使用对方提供的六位连接码，配对后接收投送。</p>
        <button v-if="canAir" type="button" class="btn btn--primary" @click="openAir(true)">输入连接码</button></section>

      <section v-if="admin" class="nv-block" aria-labelledby="nv-types-heading">
        <div class="nv-section-title"><h2 id="nv-types-heading">文件分类</h2>
          <button @click="w.navigate('files',{path:'',category:'',scope:'all',q:''})">全部文件<span aria-hidden="true"> ›</span></button></div>
        <div class="nv-categories"><button data-smoothed-surface v-for="[key,label,glyph,tone] in categories" :key="key" :data-color="tone"
          @click="w.navigate('files',{path:'',q:'',category:key,scope:'all'})">
          <span class="nv-tile-icon"><svg aria-hidden="true"><use :href="'#nv-'+glyph"/></svg></span><span>{{ label }}</span></button></div>
      </section>
      <section class="nv-block" aria-labelledby="nv-tools-heading"><div class="nv-section-title"><h2 id="nv-tools-heading">常用工具</h2></div>
        <div class="nv-tools">
          <button v-if="canAir" type="button" @click="openAir()"><span class="nv-tool-icon"><svg aria-hidden="true"><use href="#nv-air"/></svg></span>
            <span><b>隔空投送</b><small>用连接码收发文件</small></span><span aria-hidden="true">›</span></button>
          <a v-if="admin" href="/admin/shares?tab=collect"><span class="nv-tool-icon"><svg aria-hidden="true"><use href="#nv-inbox"/></svg></span>
            <span><b>收文件</b><small>管理收件链接</small></span><span aria-hidden="true">›</span></a>
          <a href="/vault.html"><span class="nv-tool-icon"><svg aria-hidden="true"><use href="#nv-lock"/></svg></span>
            <span><b>密码库</b><small>打开独立安全空间</small></span><span aria-hidden="true">›</span></a>
        </div>
      </section>
      <section v-if="admin" class="nv-block nv-recent" aria-labelledby="nv-recent-heading">
        <div class="nv-section-title"><h2 id="nv-recent-heading">最近文件</h2><button :disabled="phase==='loading'" @click="refresh()">刷新</button></div>
        <p v-if="phase==='loading'" role="status">正在读取最近文件…</p>
        <p v-else-if="phase==='error'" role="status">最近文件暂时无法读取。<button @click="refresh()">重试</button></p>
        <p v-else-if="!rows.length">还没有文件。上传后会显示在这里。</p>
        <ul v-else><li v-for="r in rows" :key="r.key"><a :href="r.preview"><span class="nv-recent-icon"><i :class="r.icon" aria-hidden="true"></i></span>
          <span><b>{{ r.title }}</b><small>{{ r.folder }}<template v-if="r.size"> · {{ r.size }}</template></small></span><span aria-hidden="true">›</span></a></li></ul>
      </section>
      <airdrop-panel v-if="airMounted" ref="air" :visible="airOpen" :is-guest="!admin" :capability="capability"
        :allow-cloud-picker="admin" :fetch-cloud="w.verifiedFetch" base-url="" @close="airOpen=false" @toast="toast" @request-open="airOpen=true"></airdrop-panel>
    </article>`,
};
