// @ts-check
import { createFilesBrowser, fileCategories, fileHref, filesQuery, filesState, isFolderPath } from './files2-controller.mjs';

/** @typedef {import('./files2-controller.mjs').FilesWorkspace} Workspace */
/** @typedef {import('./files2-controller.mjs').FilesRoute} Route */
/** @typedef {import('./files2-controller.mjs').FileEntry} FileEntry */
/** @typedef {import('./files2-controller.mjs').FolderEntry} FolderEntry */
const batch = 40;
const sorts = {time:'最近上传', name:'名称顺序', size:'大文件优先'};
const emptyRoute = () => ({section:'files',path:'',category:'',q:'',scope:'folder'});
/** @param {FileEntry} row */
const displayName = row => String(row.metadata.fileName || row.name);
const directoryLink = (/** @type {string} */ path) => ({path,category:'',q:'',scope:'folder'});
/** @param {Route} route @returns {string} */
function legacyFiles(route) {
  const params = new URLSearchParams(); const query = filesQuery(route);
  if (!query) return '/admin/files';
  if (!query.cross) params.set('folder',route.path);
  if (route.q) params.set('q',route.q);
  if (route.category) params.set('type',route.category);
  if (route.q || route.category) params.set('scope',query.cross ? 'all' : 'folder');
  return '/admin/files?' + params;
}

/** A bounded, expandable slice of the folder tree; no recursive render or offscreen subtree mounting.
 * @param {Map<string,FolderEntry[]>} children @param {Set<string>} expanded @param {number} cap */
function treeSlice(children, expanded, cap) {
  const result = [];
  const stack = [{list:children.get('') || [], n:0}];
  while (stack.length && result.length <= cap) {
    const top = stack[stack.length-1];
    if (top.n >= top.list.length) { stack.pop(); continue; }
    const node = top.list[top.n++]; result.push({node,level:stack.length});
    if (expanded.has(node.path) && children.has(node.path)) stack.push({list:children.get(node.path),n:0});
  }
  return result;
}

/** Native file browser. It never starts a Vue app or owns site navigation, auth or transfer scheduling. */
export const FilesView = {
  name:'FilesView', props:{workspace:{type:Object,required:true}},
  /** @param {{workspace:Workspace}} props */
  setup({workspace}) {
    const browser = /** @type {any} */ (globalThis);
    const {Vue, KVault:kv} = browser;
    const {h, ref, shallowRef, shallowReactive, computed, watch, onBeforeUnmount, TransitionGroup} = Vue;
    const state = shallowReactive(filesState()); const io = createFilesBrowser(workspace,state);
    const route = shallowRef(emptyRoute()), seen = ref(false), draft = ref(''), scope = ref('folder');
    const mode = ref('grid'), sort = ref('time'), cap = ref(batch), menu = ref('');
    const treeOpen = ref(false), expanded = ref(new Set()), treeCap = ref(batch);
    const transfer = shallowRef(null);
    let downloadJob = null;
    const endDownload = () => { const job = downloadJob; downloadJob = null; transfer.value = null; job?.cancel?.(); };
    let ownsPreview = false;
    const closePreview = () => { if (ownsPreview) { browser.KVaultQuickLook?.close(); ownsPreview = false; } };
    const previewCovered = () => workspace.auth.checking || workspace.auth.covered || workspace.auth.status !== 'admin';
    watch(previewCovered, covered => { if (covered) closePreview(); },{flush:'sync'});
    const cleanControls = () => { menu.value = ''; treeOpen.value = false; expanded.value = new Set(); treeCap.value = cap.value = batch; closePreview(); };
    watch(() => [workspace.auth.status,workspace.auth.epoch], () => {
      io.resetAuth(); cleanControls(); endDownload(); seen.value = false; route.value = emptyRoute(); draft.value = ''; scope.value = 'folder';
    },{flush:'sync'});
    watch(() => [workspace.auth.status,workspace.auth.epoch,workspace.route.section,workspace.route.path,workspace.route.q,workspace.route.category,workspace.route.scope], () => {
      if (workspace.auth.status === 'admin' && workspace.route.section === 'files') {
        const next = workspace.route;
        if (!seen.value) { try { mode.value = localStorage.getItem('adminViewMode') === 'list' ? 'list' : 'grid'; } catch { /* local preference optional */ } }
        if (!seen.value || next.q !== route.value.q || next.scope !== route.value.scope || next.path !== route.value.path || next.category !== route.value.category) {
          cleanControls(); draft.value = next.q; scope.value = next.category || next.scope === 'all' ? 'all' : 'folder';
          route.value = {...next};
        }
        seen.value = true;
      } else { menu.value = ''; closePreview(); }
      void io.sync();
    }, {immediate:true});
    onBeforeUnmount(() => { closePreview(); endDownload(); io.dispose(); });
    // Reuse one collator only after Files is actually browsed, not on the Home bootstrap.
    let collator;
    const byName = (a,b) => (collator ||= new Intl.Collator('zh-CN',{numeric:true})).compare(a,b);
    const children = computed(() => {
      /** @type {Map<string,FolderEntry[]>} */ const groups = new Map();
      for (const node of state.folders) { if (!groups.has(node.parent)) groups.set(node.parent,[]); groups.get(node.parent).push(node); }
      for (const list of groups.values()) list.sort((a,b) => byName(a.name,b.name));
      return groups;
    });
    const cross = computed(() => Boolean(filesQuery(route.value)?.cross));
    const entries = computed(() => {
      const term = route.value.q.trim().toLowerCase();
      const dirs = cross.value || !state.folderReady ? [] : (children.value.get(route.value.path) || []).filter(node => !term || node.name.toLowerCase().includes(term));
      const files = state.rows.slice().sort((a,b) => {
        const name = () => byName(displayName(a),displayName(b));
        return sort.value === 'name' ? name() : sort.value === 'size' ? (Number(b.metadata.fileSize) - Number(a.metadata.fileSize) || name()) :
          (Number(b.metadata.TimeStamp) - Number(a.metadata.TimeStamp) || name());
      });
      return [...dirs, ...files];
    });
    const active = () => workspace.auth.status === 'admin' && workspace.route.section === 'files';
    const change = (patch) => { if (active()) workspace.navigate('files',patch); };
    const openFolder = (path) => { if (isFolderPath(path)) change(directoryLink(path)); };
    const notify = (message,type,options=undefined) => kv?.showToast?.(message,type,options);
    const download = (row) => {
      if (!io.mayOpen(row)) return;
      if (typeof kv?.scheduleDownload !== 'function') return notify('下载引擎未就绪，请稍后重试。','error');
      if (transfer.value) return notify('已有文件正在下载。','info');
      const job = {cancel:null}, epoch = workspace.auth.epoch, name = displayName(row);
      const sameUser = () => workspace.auth.status === 'admin' && workspace.auth.epoch === epoch;
      return kv.scheduleDownload({url:new URL(fileHref(row),location.origin).href,fileName:name,file:row,source:'admin',
        notify:(msg,type,options) => { if (sameUser()) notify(msg,type,options?.action ? {...options,action:() => { if (sameUser()) options.action(); }} : options); },
        onPrepare:() => { if (sameUser()) { downloadJob = job; transfer.value = {name,info:'准备下载…'}; } },
        onJob:handle => { if (!sameUser()) handle.cancel(); else job.cancel = handle.cancel; },
        onProgress:p => { if (sameUser() && downloadJob === job) transfer.value = {name,info:
          p.status === 'cooldown' ? '等待限流冷却…' : p.status === 'retrying' ? '正在重试…' : p.status === 'saving' ? '正在保存…' :
            kv.formatBytes(p.loaded) + (p.total > 0 ? ' / ' + kv.formatBytes(p.total) : '')}; },
        onSettled:() => { if (downloadJob === job) { downloadJob = null; transfer.value = null; } },
      });
    };
    const preview = (row,event) => {
      if (previewCovered() || !io.mayOpen(row)) { event.preventDefault(); return; }
      const quick = browser.KVaultQuickLook;
      if (!quick || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // Native standalone preview link is the fallback.
      event.preventDefault(); const files = entries.value.slice(0,cap.value).filter(item => 'metadata' in item);
      ownsPreview = true;
      quick.open(files,files.indexOf(row),event.currentTarget,item => {
        const url = new URL(fileHref(item),location.origin).href;
        return {key:item.name,url,name:displayName(item),size:item.metadata.fileSize,nativeImage:true,copyUrl:url,download:() => download(item)};
      });
    };
    const copy = async (row) => {
      if (!io.mayOpen(row)) return;
      const ok = await kv.copyText(new URL(fileHref(row),location.origin).href);
      if (io.mayOpen(row)) notify(ok ? '已复制文件链接' : '未能复制，请重试。',ok ? 'success' : 'error');
    };
    const button = (label,action,other={}) => h('button',{type:'button',onClick:action,...other},label);
    const icon = (row,folder=false) => h('span',{class:'nf-icon','aria-hidden':'true'},[
      h('i',{class:kv?.fileIconClass?.(folder ? '' : displayName(row),folder ? '' : row.metadata.mimeType,folder) || 'kv-file-icon'})]);
    const switchMode = value => { mode.value = value; try { localStorage.setItem('adminViewMode',value); } catch { /* continue in memory */ } };
    const submit = event => { event.preventDefault(); change({path:route.value.path,category:route.value.category,q:draft.value.trim(),scope:route.value.category ? 'all' : scope.value}); };
    const parts = p => p.split('/').filter(Boolean);
    const crumbs = () => {
      const arr = parts(route.value.path); const root = button('根目录',() => openFolder(''),{'aria-current':!arr.length ? 'location' : undefined});
      return h('ol',{class:'nf-crumbs','aria-label':'当前路径'},[h('li',{key:''},root),...arr.map((part,i) => {
        const p = arr.slice(0,i+1).join('/'); return h('li',{key:p},button(part,() => openFolder(p),{'aria-current':i === arr.length-1 ? 'location' : undefined}));
      })]);
    };
    const tree = () => {
      const nodes = treeOpen.value ? treeSlice(children.value,expanded.value,treeCap.value) : [];
      return h('details',{class:'nf-tree',open:treeOpen.value,onToggle:e => { treeOpen.value = e.currentTarget.open; }},[
        h('summary','浏览目录树'),treeOpen.value && h('div',{class:'nf-tree-items'},[
          button('根目录',() => openFolder(''),{class:'nf-tree-root'}),...nodes.slice(0,treeCap.value).map(({node,level}) => {
            const hasChildren = children.value.has(node.path); const isOpen = expanded.value.has(node.path);
            return h('div',{key:node.path,class:'nf-tree-row',style:{'--nf-depth':Math.min(level,5)}},[
              hasChildren ? button(isOpen ? '−' : '+',() => { const set = new Set(expanded.value); if (isOpen) set.delete(node.path); else set.add(node.path); expanded.value = set; },
                {'aria-expanded':String(isOpen),'aria-label':(isOpen ? '收起 ' : '展开 ') + node.path}) : h('span',{'aria-hidden':'true'},'·'),
              button(node.name,() => openFolder(node.path),{title:node.path}),
            ]);
          }),nodes.length > treeCap.value && button('显示更多目录',() => { treeCap.value += batch; }),
        ])]);
    };
    const folderRow = (node) => h('li',{class:'nf-entry nf-dir',key:'dir:'+node.path},[
      button([icon(node,true),h('span',{class:'nf-identity'},[h('strong',node.name),h('small',node.count === null ? '文件夹' : `${node.count} 个直属文件`)])],
        () => openFolder(node.path),{class:'nf-main',title:'打开 '+node.path,'aria-label':'打开文件夹 '+node.name})]);
    const fileRow = (row) => {
      const name = displayName(row); const meta = row.metadata; const size = meta.fileSize == null ? '大小未知' : kv?.formatBytes?.(meta.fileSize) || '';
      const dir = isFolderPath(meta.folderPath) ? meta.folderPath : null;
      const href = '/preview.html?' + new URLSearchParams({url:fileHref(row),title:name,...(meta.fileSize > 0 ? {size:String(meta.fileSize)} : {})});
      const opened = menu.value === row.name;
      return h('li',{class:'nf-entry',key:'file:'+row.name},[
        h('a',{class:'nf-main',href,title:name,onClick:e => preview(row,e)},[icon(row),h('span',{class:'nf-identity'},[
          h('strong',name),h('small',[size,cross.value && dir !== null ? ` · ${dir || '根目录'}` : ''].join(''))])]),
        button('···',() => { if (io.mayOpen(row)) menu.value = opened ? '' : row.name; },{class:'nf-more','aria-expanded':String(opened),'aria-label':'文件操作：'+name,title:'文件操作'}),
        opened && h('div',{class:'nf-actions',role:'group','aria-label':'文件操作'},[
          button('下载',() => download(row)),button('复制链接',() => copy(row)),cross.value && dir !== null && button('打开所在目录',() => { if (io.mayOpen(row)) openFolder(dir); }),
        ])]);
    };
    const note = (msg,action,label='重试') => h('div',{class:'nf-note',role:'status'},[h('span',msg),action && button(label,action)]);
    return () => {
      if (workspace.auth.status !== 'admin' || !seen.value) return h('section',{class:'nf-view','aria-label':'文件'},[
        h('h2','文件'),h('p',{class:'nf-note'},workspace.auth.status === 'pending' ? '确认身份后显示文件。' : '文件管理仅对已验证的管理员开放。')]);
      if (!filesQuery(route.value)) return h('section',{class:'nf-view','aria-label':'文件'},[h('h2','文件'),
        note('目录或搜索条件无效，请重新选择。',() => openFolder(''),'回到根目录')]);
      const {category,path,q} = route.value, all = entries.value;
      const folderMissing = !cross.value && state.folderReady && path && !io.hasFolder(path);
      return h('section',{class:'nf-view','aria-labelledby':'nf-title'},[
        h('div',{class:'nf-intro'},[h('div',[h('h2',{id:'nf-title'},'文件'),h('p',cross.value ? '跨目录检索整个文件库。' : '浏览目录，预览或下载文件。')]),
          !cross.value && button('上传到当前目录',() => { if (io.mayUpload()) workspace.uploadTo(workspace.route.path); },{class:'btn btn--primary',disabled:!io.mayUpload()})]),
        h('div',{class:'nf-card'},[
          h('div',{class:'nf-categories',role:'group','aria-label':'文件分类'},Object.entries({'':'目录',...fileCategories}).map(([id,label]) =>
            button(label,() => change({path,category:id,q:'',scope:id ? 'all' : 'folder'}),{key:id,'aria-pressed':String(category === id)}))),
          !cross.value && crumbs(),
          h('form',{class:'nf-search',onSubmit:submit},[h('input',{type:'search',value:draft.value,placeholder:category ? '搜索此分类中的文件' : '搜索文件名','aria-label':'搜索文件名',
            onInput:e => { draft.value = e.target.value; }}),!category && button(scope.value === 'all' ? '全库' : '本目录',() => { scope.value = scope.value === 'all' ? 'folder' : 'all'; },
              {'aria-label':'搜索范围：'+(scope.value === 'all' ? '全库' : '本目录')+'，点击切换'}),h('button',{type:'submit'},'搜索'),
            q && button('清除',() => change({path,category,q:'',scope:category ? 'all' : 'folder'}))]),
          !cross.value && state.folderReady && tree(),
        ]),
        h('div',{class:'nf-toolbar'},[h('h3',category ? `${fileCategories[category]}文件` : q ? '搜索结果' : path ? parts(path).at(-1) : '根目录'),
          h('div',{class:'nf-options'},[button('刷新',() => io.sync(true),{disabled:state.busy || state.folderBusy}),
            h('details',{class:'nf-sort'},[h('summary','排序'),h('div',[h('small','对已载入项排序'),...Object.entries(sorts).map(([id,label]) => button(label,e => {
              sort.value = id; e.currentTarget.closest('details').open = false;
            },{'aria-pressed':String(id === sort.value)}))])]),
            ...[['list','列表'],['grid','网格']].map(([id,label]) => button(label,() => switchMode(id),{'aria-pressed':String(mode.value === id)}))])]),
        !cross.value && state.folderError && note(state.folderError,io.retryFolders),
        folderMissing && note('目录不存在或已移动。不会改为上传到根目录。',() => openFolder(''),'回到根目录'),
        state.listError && note(state.listError,filesQuery(route.value) ? io.retryList : () => openFolder(''),filesQuery(route.value) ? '重试' : '回到根目录'),
        h(TransitionGroup,{tag:'ul',name:'nf-item',class:['nf-list','nf-list--'+mode.value],'aria-label':'文件与文件夹'},
          () => all.slice(0,cap.value).map(item => 'metadata' in item ? fileRow(item) : folderRow(item))),
        transfer.value && note('下载 '+transfer.value.name+'：'+transfer.value.info,downloadJob?.cancel ? () => downloadJob?.cancel?.() : null,'取消下载'),
        state.busy && note('正在读取文件…'),
        state.listReady && !state.listError && !all.length && !state.busy && !folderMissing &&
          (state.after ? note('这批记录没有匹配项，还有记录未搜索。') : !state.folderBusy && !state.folderError && note(q || category ? '没有匹配的文件。' : '这个目录是空的。')),
        h('div',{class:'nf-bottom'},[all.length > cap.value ? button('显示更多条目',() => { cap.value += batch; }) : state.after && !state.listError ?
          button('继续读取下一批',io.next,{disabled:state.busy}) : null,
          h('a',{href:legacyFiles(route.value)},'更多文件管理操作 ↗')]),
      ]);
    };
  },
};
