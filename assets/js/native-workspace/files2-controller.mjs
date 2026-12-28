// @ts-check
/** @typedef {{section:string, path:string, category:string, q:string, scope?:string, storage?:string, sort?:string, favorite?:boolean, tool?:string, collectDraft?:boolean, locate?:string}} FilesRoute */
/** @typedef {{auth:{status:string,epoch:number,checking?:boolean,covered?:boolean}, route:FilesRoute, feedback?:(text:string,tone?:'success'|'info'|'warn'|'error',opts?:{action?:()=>void,actionLabel?:string,duration?:number,onProgressReady?:(controls:{update:(message:string)=>void,dismiss:()=>void})=>void})=>string, verifiedFetch:(url:string, init?:RequestInit)=>Promise<Response>, navigate:(section:string, patch:object, options?:object)=>void, uploadTo:(path:string)=>void}} FilesWorkspace */
/** @typedef {{name:string, id?:string, showVersion?:number, metadata:Record<string,any>}} FileEntry */
/** @typedef {{path:string,name:string,parent:string,count:number|null}} FolderEntry */
export const fileCategories = Object.freeze({image:'图片',video:'视频',audio:'音频',document:'其他'});

// Same seven selectable providers as the server capability registry. Tokens use this same frontend catalog;
// this list describes metadata, not availability or write permission. The historical `kv` label means Telegram.
export const fileStorages=Object.freeze({telegram:'Telegram',r2:'Cloudflare R2',s3:'Amazon S3',discord:'Discord',huggingface:'Hugging Face',github:'GitHub',webdav:'WebDAV'});
export const fileStorageIds=Object.freeze(Object.keys(fileStorages));
export const fileSorts=Object.freeze({dateDesc:'按时间倒序',dateAsc:'按时间升序',nameAsc:'按名称升序',nameDesc:'按名称降序',sizeDesc:'按大小倒序',sizeAsc:'按大小升序'});
export function readStorage(raw){const v=String(raw||'').toLowerCase();return v===''||v==='all'?'':v==='kv'?'telegram':Object.hasOwn(fileStorages,v)?v:'!';}
/** Folder URLs may not silently normalize to a different (especially root) upload destination.
 * @param {unknown} value @returns {value is string} */
export function isFolderPath(value) {
  return typeof value === 'string' && (value === '' || (!/[\\\x00-\x1f\x7f]/u.test(value) &&
    value.split('/').every(s => s && s.trim() === s && s !== '.' && s !== '..')));
}

// Removing a keyword must not also narrow a collection, favorite or node filter.
/** @param {FilesRoute} route @returns {{q:string,scope:'all'|'folder'}} */
export function clearedSearch(route) {
  const all=route.category || (route.scope==='all' && (route.favorite || route.storage));
  return {q:'',scope:all?'all':'folder'};
}

/** Every read, including a plain root visit, uses the bounded, server-filtered route.
 * @param {FilesRoute} route @returns {{query:string, cross:boolean}|null} */
export function filesQuery(route) {
  if ((route.storage && !Object.hasOwn(fileStorages,route.storage)) || !isFolderPath(route.path) || typeof route.q !== 'string' ||
      (route.category !== '' && !Object.hasOwn(fileCategories,route.category))) return null;
  const term = route.q.trim();
  if ([...term.toLowerCase()].length > 240 || /[\x00-\x1f\x7f]/u.test(term)) return null;
  const cross = Boolean(route.category || ((term || route.storage || route.favorite===true) && route.scope === 'all'));
  const params = new URLSearchParams({view:'browser', scope:cross ? 'all' : 'folder'});
  if (!cross) params.set('folder',route.path);
  if (term) params.set('q',term);
  if (route.storage) params.set('storage',route.storage);
  if (route.favorite===true) params.set('favorite','1');
  if (route.category) params.set('type',route.category);
  return {query:params.toString(), cross};
}

/** @param {FileEntry} entry @returns {string} */
export function fileHref(entry) { return '/file/' + encodeURIComponent(entry.name); }

/** @returns {{rows:FileEntry[], folders:FolderEntry[], after:string|null, listReady:boolean, folderReady:boolean, busy:boolean, paging:boolean, folderBusy:boolean, listError:string, folderError:string}} */
export function filesState() {
  return {rows:[], folders:[], after:null, listReady:false, folderReady:false, busy:false, paging:false, folderBusy:false, listError:'', folderError:''};
}

/** @param {unknown} value @returns {value is FileEntry} */
function entryValid(value) {
  const row = /** @type {Partial<FileEntry>|null} */ (value);
  return typeof row?.name === 'string' && row.name !== '' && row.name !== '.' && row.name !== '..' &&
    !/[\x00-\x1f\x7f]/u.test(row.name) && typeof row.metadata === 'object' && row.metadata !== null;
}

/** Use the authenticated tree, not a path inferred from the first page of files; includes empty folders.
 * @param {any} body @returns {FolderEntry[]} */
function readFolders(body) {
  if (!Array.isArray(body?.folders) || body.success === false) throw Error();
  const unique = new Map();
  for (const item of body.folders) {
    if (!isFolderPath(item?.path) || !item.path) throw Error();
    const cut = item.path.lastIndexOf('/');
    unique.set(item.path,{path:item.path, name:item.path.slice(cut + 1), parent:cut < 0 ? '' : item.path.slice(0,cut),
      count:Number.isSafeInteger(item.fileCount) && item.fileCount >= 0 ? item.fileCount : null});
  }
  return [...unique.values()];
}

/** @param {FilesWorkspace} workspace @param {import('./state.mjs').NativeVue} vue */
function browserFor(workspace,vue) {
  const state=vue.shallowReactive(filesState());
  return {state,io:createFilesBrowser(workspace,state)};
}
/** @type {WeakMap<FilesWorkspace,ReturnType<typeof browserFor> & {stop:()=>void}>} */
const starting=new WeakMap();

/** Overlap a direct Files visit with the remaining static assets, using the
 * same controller, timeouts, verifiedFetch and page budget as the mounted view.
 * @param {FilesWorkspace} workspace @param {import('./state.mjs').NativeVue} vue
 * @returns {void} */
export function prepareFilesBrowser(workspace,vue) {
  const {auth,route}=workspace;
  if(auth.status!=='admin'||auth.checking||auth.covered||route.section!=='files'||route.tool||route.locate||
      !filesQuery(route)||starting.has(workspace))return;
  const {state,io}=browserFor(workspace,vue);
  const stop=vue.watch(()=>[auth.epoch,auth.status,auth.covered,auth.checking,route.section,route.tool,route.locate,filesQuery(route)?.query],()=>{
    stop();starting.delete(workspace);io.dispose();
  },{flush:'sync'});
  starting.set(workspace,{state,io,stop});
  void io.sync();
}

/** Take over the in-flight browser exactly once. The view now owns cleanup.
 * @param {FilesWorkspace} workspace @param {import('./state.mjs').NativeVue} vue
 * @returns {ReturnType<typeof browserFor>} */
export function takeFilesBrowser(workspace,vue) {
  const early=starting.get(workspace);
  if(!early)return browserFor(workspace,vue);
  starting.delete(workspace);early.stop();
  return early;
}

/** Private data stays only in the live instance. Views can hide without replaying reads.
 * File and folder reads start independently; late/aborted responses are never committed, even before Vue's next tick.
 * @param {FilesWorkspace} workspace @param {ReturnType<typeof filesState>} state */
export function createFilesBrowser(workspace, state) {
  let epoch = workspace.auth.epoch;
  let key = '';
  /** @type {Set<string>} */ let knownFolders = new Set();
  let stopped = false;
  /** @type {AbortController|null} */ let listJob = null;
  /** @type {AbortController|null} */ let folderJob = null;
  // Each consumed cursor also records where its page began in the retained list.
  /** @type {Map<string,number>} */ const visited = new Map();
  const active = () => !stopped && workspace.auth.status === 'admin' && workspace.auth.epoch === epoch && workspace.route.section === 'files' && workspace.route.tool !== 'trash';
  const current = () => active() && Boolean(key) && filesQuery(workspace.route)?.query === key;
  // Generations belong to this principal and the one retained query, never to
  // the global DOM event. Hidden sections keep just a dirty bit, not a reader.
  let listVersion = 0, retryHead = false;
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let folderRefresh;
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let uploadTimer;
  const foreground = () => current() && !workspace.auth.checking && !workspace.auth.covered;
  const cancelTimer = () => {clearTimeout(uploadTimer); uploadTimer=undefined;};
  function scheduleUploads() {
    if (!listVersion || uploadTimer || listJob || !foreground()) return;
    // A burst gets one read. A receipt arriving mid-read queues one further
    // pass instead of cancelling a user's search, pagination or manual refresh.
    uploadTimer=setTimeout(()=>{
      uploadTimer=undefined;
      if (listVersion && !listJob && foreground()) void page(null,listVersion);
    },200);
  }
  /** Invalidate cached results only after the same-session receipt check.
   * @param {string} path Verified upload destination. */
  function uploaded(path) {
    if (stopped || !key || workspace.auth.status!=='admin' || workspace.auth.epoch!==epoch || !isFolderPath(path)) return;
    const scope=new URLSearchParams(key);
    if (scope.get('scope')==='all' || scope.get('folder')===path) listVersion++;
    scheduleUploads();
  }
  const stopList = () => { listJob?.abort(); listJob = null; state.busy = false; state.paging = false; };
  const stopFolders = () => { folderJob?.abort(); folderJob = null; state.folderBusy = false; };
  const stopReads = () => { cancelTimer(); clearTimeout(folderRefresh);folderRefresh=undefined;stopList();stopFolders(); };
  /** Invalidate an already retained tree after a confirmed same-identity write.
   * A hidden Files view remains read-free until it is opened again.
   * @param {string} [path] A known path does not need a new tree read. */
  function foldersChanged(path){
    if((path&&knownFolders.has(path))||stopped||workspace.auth.status!=='admin'||workspace.auth.epoch!==epoch)return;
    state.folderReady=false;state.folderError='';
    // Retire the pre-receipt snapshot now; if it settles inside the debounce
    // window it must not mark the tree ready and suppress the authoritative read.
    stopFolders();
    if(!active()||folderRefresh)return;
    folderRefresh=setTimeout(()=>{
      folderRefresh=undefined;
      if(active()&&!workspace.auth.checking&&!workspace.auth.covered)void sync();
    },120);
  }
  const resetList = () => { cancelTimer(); listVersion=0; retryHead=false; stopList(); visited.clear(); Object.assign(state,{rows:[],after:null,listReady:false,listError:''}); };
  // Invoked synchronously when the auth identity changes, including while Files is hidden.
  const resetAuth = () => { listVersion=0; retryHead=false; stopReads(); key = ''; epoch = workspace.auth.epoch; visited.clear(); knownFolders.clear(); Object.assign(state,filesState()); };
  /** @param {string} path */
  const hasFolder = path => state.folderReady && (path === '' || knownFolders.has(path));

  /** @param {string} url @param {AbortController} job */
  const json = async (url,job,skipEmpty=false) => {
    // Bound each request, including the body. A timeout still owns its job so
    // the existing error and retry paths can release the other half of the view.
    const timer = setTimeout(() => job.abort(), 15000);
    try {
      const headers = {Accept:'application/json','X-KVault-List':'workspace',...(skipEmpty ? {'X-KVault-Skip-Empty':'1'} : {})};
      const res = await workspace.verifiedFetch(url,{signal:job.signal,cache:'no-store',headers});
      if (!res.ok) throw Error();
      return await res.json();
    } finally { clearTimeout(timer); }
  };
  const folders = async () => {
    if (!active() || folderJob) return;
    const job = folderJob = new AbortController(); state.folderBusy = true; state.folderError = '';
    try {
      const data = await json('/api/manage/folders',job);
      if (folderJob !== job || !active()) return;
      const nodes = readFolders(data); knownFolders = new Set(nodes.map(node => node.path));
      state.folders = nodes; state.folderReady = true;
    } catch {
      if (folderJob === job && active()) { state.folderReady = false; state.folderError = '目录树未能读取，请重试。'; }
    } finally { if (folderJob === job) { folderJob = null; state.folderBusy = false; } }
  };
  // A server page scans at most 200 candidates *before* applying filters.
  // Fill sparse results, but never chase a cursor through the entire collection.
  const minimumHits = 15, maxPages = 3;
  /** Each action gets one bounded run. Commit whole pages as they arrive, so
   * a failed continuation preserves both the visible rows and its retry cursor.
   * @param {string|null} after
   * @param {number} [version] Upload-triggered head revalidation, staged until complete. */
  const page = async (after,version=0) => {
    if (!current() || listJob) return;
    const job = listJob = new AbortController();
    const same = () => listJob === job && current() && (!version || foreground());
    const scanned=version ? new Map() : visited;
    const prior=new Map(version ? state.rows.map(row=>[row.name,row]) : []);
    /** @type {FileEntry[]} */ const staged=[];
    state.busy = true; state.paging = after !== null; state.listError = '';
    let added = 0;
    try {
      for (let read = 0; read < maxPages; read++) {
        const params = new URLSearchParams(key); if (after) params.set('after',after);
        const skipEmpty = read === 0 && !after?.startsWith('k:');
        const data = await json('/api/manage/list?' + params,job,skipEmpty);
        if (!same()) return;
        if (!Array.isArray(data?.keys) || data.keys.length > 200 || data.success === false || !data.keys.every(entryValid) ||
            (data.after !== null && (typeof data.after !== 'string' || !/^[dk]:.+$/u.test(data.after) ||
              data.after.length > 4096 || data.after === after || scanned.has(data.after)))) throw Error();
        // Old servers return no skipped cursors. Charge each bridged page
        // to this action and retain its offset for upload head revalidation.
        const skipped = data.skipped === undefined ? [] : data.skipped;
        if (!Array.isArray(skipped) || skipped.length >= maxPages ||
            (skipped.length && (!skipEmpty || (data.after && !data.after.startsWith('d:')) ||
              new Set(skipped).size !== skipped.length ||
              skipped.some(cursor => typeof cursor !== 'string' || !/^d:.+$/u.test(cursor) ||
                cursor.length > 4096 || cursor === after || cursor === data.after || scanned.has(cursor))))) throw Error();
        read += skipped.length;
        const rows = version ? staged : after ? state.rows.slice() : [];
        const ids = new Set(rows.map(row => row.name));
        if (after) scanned.set(after,rows.length);
        for (const cursor of skipped) scanned.set(cursor,rows.length);
        for (const row of data.keys) if (!ids.has(row.name)) {
          const old=prior.get(row.name);
          // Keep selection references only for byte-for-byte equivalent index rows.
          rows.push(old && JSON.stringify(old)===JSON.stringify(row) ? old : row);
          ids.add(row.name); added++;
        }
        if (!version) {state.rows = rows; state.after = data.after; state.listReady = true;}
        after = data.after;
        if (!after || added >= minimumHits || !same() || workspace.auth.checking || workspace.auth.covered) break;
      }
      if (version && same()) {
        // A bounded head read must not drop an already paged tail or rewind an
        // exact continuation. Never mix a D1 cursor with a KV result.
        if (after && visited.has(after)) {
          const ids=new Set(staged.map(row=>row.name));
          let start=visited.get(after) ?? state.rows.length;
          // Keep only the suffix beyond that exact cursor. Never resurrect
          // removed head rows, and update page offsets for the next refresh.
          const copyUntil=(/** @type {number} */ end)=>{
            while (start<end) {
              const row=state.rows[start++];
              if (row && !ids.has(row.name)) staged.push(row);
            }
          };
          let tail=false;
          for (const [cursor,offset] of visited) {
            if (cursor===after) tail=true;
            if (tail) {copyUntil(offset);scanned.set(cursor,staged.length);}
          }
          copyUntil(state.rows.length);
        } else state.after=after;
        visited.clear(); for(const [cursor,start] of scanned)visited.set(cursor,start);
        if (staged.length!==state.rows.length || staged.some((row,i)=>row!==state.rows[i])) state.rows=staged;
        state.listReady=true; retryHead=false;
      }
    } catch {
      if (same()) {
        retryHead=!!version;
        state.listError = version ? '文件列表未能更新，请重试。' : after ? '下一批文件未能读取，已显示的文件不受影响。' : '文件列表未能读取，请重试。';
      }
    } finally { if (listJob === job) {
      if (version && version===listVersion && same()) listVersion=0;
      listJob = null; state.busy = false; state.paging = false; scheduleUploads();
    } }
  };
  /** @param {boolean} [refresh] @returns {Promise<unknown>} */
  const sync = async (refresh = false) => {
    if (workspace.auth.epoch !== epoch || workspace.auth.status !== 'admin') resetAuth();
    if (!active()) {
      stopReads();
      // The bin is a separate local area: no hidden library/tree reads or drop targets.
      // A restore may change either index, so revisit the authoritative list on leaving it.
      if(workspace.route.section==='files'&&workspace.route.tool==='trash'){listVersion=0;key='';state.folderReady=false;state.folderError='';}
      return;
    }
    const route = filesQuery(workspace.route);
    const incoming = route?.query || '';
    if (incoming !== key || refresh) { resetList(); key = incoming; }
    if (!route) { state.listError = '目录或搜索条件无效，请重新选择。'; return; }
    if (refresh) { stopFolders(); state.folderReady = false; state.folderError = ''; }
    // A category/global search doesn't need the full tree. Do not sequence list behind tree.
    scheduleUploads();
    return Promise.all([!route.cross && !state.folderReady && !state.folderError ? folders() : undefined,
      !state.listReady && !state.listError ? page(null) : undefined]);
  };
  return { sync, resetAuth, current, hasFolder, uploaded, foldersChanged, scheduleUploads, next:() => state.after && page(state.after),
    retryList:() => retryHead ? page(null,++listVersion) : page(state.after),
    retryFolders:folders, dispose:() => { stopped = true; resetAuth(); },
    /** @returns {boolean} */
    mayUpload:() => current() && !filesQuery(workspace.route)?.cross && state.folderReady && !state.folderError && !state.folderBusy &&
      hasFolder(workspace.route.path),
    /** @param {FileEntry} row */
    mayOpen:row => current() && state.listReady && state.rows.includes(row),
  };
}
