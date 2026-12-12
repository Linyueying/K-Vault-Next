// @ts-check
import {uploadRole, publicUploadNodes} from './transfer-state.mjs';
/** @typedef {Window & {Vue?:import('./state.mjs').NativeVue}} HomeWindow */

const categories = [
  ['image','图片','image',''], ['video','视频','video','is-purple'],
  ['audio','音频','audio','is-green'], ['document','其他文件','file','nv-home-neutral'],
];

/** The landing page contains shortcuts only. The root owns file picking, receipt delivery and
 * Airdrop; Files and Transfers own their lists. Visiting Home must not fetch a second list. */
export const HomeView = {
  name:'HomeView', props:{workspace:{type:Object,required:true},airdrop:{type:Object,default:null}},
  setup(props) {
    const win=/** @type {HomeWindow} */(window);
    if(!win.Vue)throw Error('VUE_UNAVAILABLE');
    const {computed}=win.Vue,w=props.workspace;
    const admin=computed(()=>w.auth.status==='admin');
    const canUpload=computed(()=>{
      const role=uploadRole(w.auth);
      return role==='admin'||(!!role&&publicUploadNodes(w.auth.session,role).length>0);
    });
    const canReceive=computed(()=>props.airdrop?.available.value===true&&props.airdrop?.access?.value?.receive===true);
    const canOpenAir=computed(()=>props.airdrop?.canOpen.value===true);
    const categoryRoute=key=>({path:'',q:'',category:key,scope:'all'});
    return {w,admin,canUpload,canReceive,canOpenAir,categories,categoryRoute,receive:()=>props.airdrop?.open(true)};
  },
  template:`
    <article class="nv-home" aria-labelledby="nv-home-title">
      <header class="nv-page-title"><div><p class="nv-kicker">{{ admin ? '工作台' : '访客工作台' }}</p>
        <h1 id="nv-home-title">{{ admin ? '我的云盘' : '文件传输' }}</h1></div></header>
      <div class="nv-home-grid" :class="{'nv-home-grid--member':admin && canUpload}">
        <section v-if="canUpload" class="ui-group nv-home-card nv-home-upload" aria-labelledby="nv-upload-title" data-smoothed-surface>
          <div class="nv-home-card-heading"><div><h2 id="nv-upload-title">快速上传</h2><p>选择文件，在传输中查看进度和结果。</p></div></div>
          <button type="button" class="kv-transfer-drop nv-home-drop" :data-native-upload-ready="w.auth.checking || w.auth.covered ? null : ''"
            :disabled="w.auth.checking || w.auth.covered" aria-label="选择文件上传" @click="w.uploadTo()">
            <span class="kv-transfer-drop__icon" aria-hidden="true"><svg><use href="#nv-upload"/></svg></span>
            <strong class="kv-transfer-drop__title">选择文件</strong><small class="kv-transfer-drop__hint">也可拖入文件，或粘贴截图</small>
          </button>
        </section>
        <section v-else-if="canReceive" class="ui-group nv-home-card nv-home-receive" aria-labelledby="nv-receive-title" data-smoothed-surface>
          <div class="nv-home-card-heading"><span class="ui-row__icon nv-home-mark" aria-hidden="true"><svg><use href="#nv-air"/></svg></span>
            <div><h2 id="nv-receive-title">接收文件</h2><p>使用发送方提供的六位连接码配对。</p></div></div>
          <button type="button" class="btn btn--primary" :disabled="!canOpenAir" @click="receive">输入连接码</button>
        </section>

        <section v-if="admin" class="ui-group nv-home-card nv-home-types" aria-labelledby="nv-types-heading" data-smoothed-surface>
          <div class="nv-home-section-title"><h2 id="nv-types-heading">文件分类</h2>
            <a :href="w.href('files',categoryRoute(''))" @click.left.exact.prevent="w.navigate('files',categoryRoute(''))">全部文件<span aria-hidden="true"> ›</span></a></div>
          <div class="nv-categories"><a class="ui-row" v-for="[key,label,glyph,tone] in categories" :key="key"
            :href="w.href('files',categoryRoute(key))" @click.left.exact.prevent="w.navigate('files',categoryRoute(key))">
            <span class="ui-row__icon nv-tile-icon" :class="tone" aria-hidden="true"><i class="kv-file-icon" :class="'kv-file-icon--'+glyph"></i></span><span>{{ label }}</span></a></div>
        </section>

        <section class="ui-group nv-home-card nv-home-tools" aria-labelledby="nv-tools-heading" data-smoothed-surface>
          <div class="nv-home-section-title"><h2 id="nv-tools-heading">常用工具</h2></div>
          <div class="nv-tools">
            <a class="ui-row" v-if="admin" :href="w.href('shares',{shareTab:'collect',path:'',collectDraft:false})" @click.left.exact.prevent="w.navigate('shares',{shareTab:'collect',path:'',collectDraft:false})">
              <span class="ui-row__icon" aria-hidden="true"><svg><use href="#nv-inbox"/></svg></span><span class="ui-row__body"><b class="ui-row__title">收文件</b><small class="ui-row__sub">管理收件链接</small></span><span aria-hidden="true">›</span></a>
            <a class="ui-row" href="/vault.html" target="_blank" rel="noopener noreferrer" aria-label="密码库，新标签页打开"><span class="ui-row__icon" aria-hidden="true"><svg><use href="#nv-lock"/></svg></span>
              <span class="ui-row__body"><b class="ui-row__title">密码库</b><small class="ui-row__sub">打开独立安全空间</small></span><span aria-hidden="true">↗</span></a>
          </div>
        </section>
      </div>
    </article>`,
};
