/* 管理后台：存储、上传与 Show 的状态和操作。data 工厂为每个应用实例创建独立表单。 */
/** @typedef {{through:number|null, after:number, pages:number, scanned:number, verified:number, unchecked:number, issues:number, uncertain:boolean, telegram?:boolean, sampled?:number, retryAt?:number}} GlobalConsistencyProgress */
const GLOBAL_CHECKPOINT_KEY = 'kvault:consistency-global:v1';
const GLOBAL_CHECK_DELAY = 180;
const MAX_TELEGRAM_RETRY_SECONDS = 3600;
const consistencyRetrySeconds = value => {
  if (value == null) return 0;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TELEGRAM_RETRY_SECONDS) {
    throw new Error('invalid Telegram retry delay');
  }
  return value;
};
/** @param {number} retryAt @returns {string} */
function consistencyRetryTitle(retryAt) {
  const time = new Date(retryAt).toLocaleTimeString('zh-CN',{hour12:false});
  return Date.now() >= retryAt ? 'Telegram 限流等待结束，可从原处继续' :
    'Telegram 暂时限流，' + time + ' 后可从原处继续';
}
const GLOBAL_FINDINGS = ['abnormal_file_record','missing_r2_object_key','indexed_r2_object_missing','indexed_object_missing','telegram_index_issue'];
const GLOBAL_SKIPS = ['not_file','missing_storage_key','purge_in_progress','recent_record','record_changed','d1_read_failed',
  'provider_unsupported','provider_not_configured','provider_absence_unverified','provider_access_denied','provider_throttled',
  'provider_redirect','provider_unavailable','provider_metadata_unverified','provider_node_unverified','provider_configuration_unverified',
  'provider_version_unverified','provider_status_unverified','provider_request_unverified','locator_unverified','probe_aborted','probe_timeout','telegram_sampled','telegram_opt_in_required','telegram_index_issue'];
const TELEGRAM_REVIEW_REASONS = ['locator_unverified','provider_node_unverified','provider_metadata_unverified',
  'provider_absence_unverified','provider_access_denied','provider_redirect','provider_unavailable',
  'provider_status_unverified','provider_request_unverified','probe_timeout'];
const GLOBAL_UNAVAILABLE = ['d1_not_bound','d1_not_authoritative','d1_binding_mismatch','d1_read_failed','probe_aborted','probe_timeout'];
const newGlobalCheck = () => ({through:null,after:0,pages:0,scanned:0,verified:0,unchecked:0,issues:0,uncertain:false});
const globalCount = value => Number.isSafeInteger(value) && value >= 0;
const PROBLEM_FILE_PAGE = 8;
/** @typedef {{name:string,folderPath:string|null,kinds:string[]}} ConsistencyProblemFile */

/** @param {{sampled?:number|boolean,skipReasons?:Record<string,number>}} check @returns {number} */
function countConsistencySamples(check) {
  const sampled = check.sampled;
  const reason = check.skipReasons?.telegram_sampled;
  return Math.max(globalCount(sampled) ? sampled : sampled === true ? 1 : 0,globalCount(reason) ? reason : 0);
}

/** @param {unknown} payload @param {string[]} allowed @returns {Array<ConsistencyProblemFile & {locator:string}>} */
function readProblemFiles(payload, allowed = GLOBAL_FINDINGS) {
  if (!Array.isArray(payload)) return [];
  return payload.flatMap(item => {
    if (!item || typeof item.name !== 'string' || [...item.name].length > 512 ||
        !Array.isArray(item.kinds)) return [];
    const folderPath = typeof item.folderPath === 'string' && [...item.folderPath].length <= 1024 &&
      (item.folderPath === '' || item.folderPath.trim()) ? item.folderPath : null;
    const kinds = [...new Set(item.kinds.filter(kind => allowed.includes(kind)))].slice(0,4);
    const locator = typeof item.locator === 'string' && /^[a-f0-9]{16}$/.test(item.locator) ? item.locator : '';
    return kinds.length ? [{name:item.name.trim() ? item.name : '文件名不可显示',folderPath,kinds,locator}] : [];
  });
}

/**
 * Keep the current run's summaries in memory. The optional opaque locator is
 * used only for deduplication; missing locators cannot safely be deduplicated.
 * @param {ConsistencyProblemFile[]} list
 * @param {Map<string, number>} positions
 * @param {Array<ConsistencyProblemFile & {locator:string}>} entries
 */
function appendConsistencyFiles(list, positions, entries) {
  for (const {locator,name,folderPath,kinds} of entries) {
    const previous = locator ? positions.get(locator) : undefined;
    if (previous === undefined) {
      if (locator) positions.set(locator,list.length);
      list.push({name,folderPath,kinds});
    } else {
      const previousFile = list[previous];
      const merged = [...new Set([...previousFile.kinds,...kinds])];
      if (merged.length !== previousFile.kinds.length) list[previous] = {...previousFile,kinds:merged};
    }
  }
}

const globalCursor = value => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && globalCount(Number(value)) ? Number(value) : null;

/** @returns {GlobalConsistencyProgress|null} */
function readGlobalCheck() {
  try {
    const state = JSON.parse(sessionStorage.getItem(GLOBAL_CHECKPOINT_KEY) || 'null');
    if (!state || !['after','pages','scanned','verified','unchecked','issues'].every(key => globalCount(state[key])) ||
        typeof state.uncertain !== 'boolean' || (state.telegram != null && typeof state.telegram !== 'boolean') ||
        (state.sampled != null && (!globalCount(state.sampled) || state.sampled > state.scanned)) || state.verified + state.unchecked !== state.scanned ||
        (state.retryAt != null && (!state.telegram || !globalCount(state.retryAt) || !state.retryAt ||
          state.retryAt > Date.now() + MAX_TELEGRAM_RETRY_SECONDS * 1000)) ||
        (state.through === null ? state.after !== 0 || state.pages !== 0 || state.scanned !== 0 || state.issues !== 0 || state.uncertain || state.retryAt :
          !globalCount(state.through) || state.after >= state.through ||
          (state.after === 0 ? !state.retryAt || state.pages !== 0 || state.scanned !== 0 || state.issues !== 0 || state.uncertain : !state.pages))) return null;
    const {through,after,pages,scanned,verified,unchecked,issues,uncertain,telegram,sampled,retryAt} = state;
    return {through,after,pages,scanned,verified,unchecked,issues,uncertain,...(telegram ? {telegram:true} : {}),
      ...(sampled ? {sampled} : {}),...(retryAt ? {retryAt} : {})};
  } catch { return null; }
}

/** @param {AbortSignal} signal @returns {Promise<void>} */
function waitGlobalPage(signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort',done);
      resolve();
    };
    const timer = setTimeout(done,GLOBAL_CHECK_DELAY);
    signal.addEventListener('abort',done,{once:true});
  });
}

window.KVaultAdminStorage = {
  /** @returns {{globalCheckProgress:GlobalConsistencyProgress|null, globalCheckState:string, globalCheckSaved:boolean, globalCheckReasons:Record<string,number>, globalCheckReason:string, globalCheckTelegram:boolean, globalProblemFiles:ConsistencyProblemFile[], globalProblemIndex:Map<string,number>, globalProblemPage:number, globalProblemReloaded:boolean, globalReviewFiles:ConsistencyProblemFile[], globalReviewIndex:Map<string,number>, globalReviewPage:number, globalReviewReloaded:boolean}} */
  globalConsistencyData() {
    const saved = readGlobalCheck();
    return {globalCheckProgress:saved,globalCheckState:saved?.retryAt ? 'throttled' : saved ? 'paused' : 'idle',globalCheckSaved:true,
      globalCheckReasons:{},globalCheckReason:'',globalCheckTelegram:saved?.telegram === true,
      globalProblemFiles:[],globalProblemIndex:new Map(),globalProblemPage:0,globalProblemReloaded:Boolean(saved?.issues),
      globalReviewFiles:[],globalReviewIndex:new Map(),globalReviewPage:0,globalReviewReloaded:Boolean(saved?.telegram && saved?.unchecked)};
  },
  globalConsistencyMethods: {
    /** @param {boolean} enabled @returns {void} */
    setGlobalConsistencyTelegram(enabled) {
      if (this._globalCheckRun || this.globalCheckTelegram === enabled) return;
      this.globalCheckTelegram = enabled;
      this.globalCheckProgress = null;
      this.globalCheckState = 'idle';
      this.globalCheckReason = '';
      this.globalCheckReasons = {};
      this.globalProblemFiles = [];
      this.globalProblemIndex = new Map();
      this.globalProblemPage = 0;
      this.globalProblemReloaded = false;
      this.globalReviewFiles = [];
      this.globalReviewIndex = new Map();
      this.globalReviewPage = 0;
      this.globalReviewReloaded = false;
      this.saveGlobalConsistency(null);
    },
    /** @param {GlobalConsistencyProgress|null} state @returns {void} */
    saveGlobalConsistency(state) {
      try {
        if (state) sessionStorage.setItem(GLOBAL_CHECKPOINT_KEY,JSON.stringify(state));
        else sessionStorage.removeItem(GLOBAL_CHECKPOINT_KEY);
        this.globalCheckSaved = true;
      } catch { this.globalCheckSaved = false; }
    },
    /** @returns {void} */
    pauseGlobalConsistency() {
      if (!this._globalCheckRun) return;
      const current = this._globalCheckRun;
      this._globalCheckRun = null;
      current.abort();
      this.globalCheckState = 'paused';
    },
    /** @returns {{kind:string,title:string}} */
    globalConsistencySummary() {
      if (this.globalCheckState === 'idle') return {kind:'idle',title:'尚未运行全局检查'};
      if (this.globalCheckState === 'running') return {kind:'pending',title:'正在逐批检查'};
      if (this.globalCheckState === 'throttled') return {kind:'partial',title:consistencyRetryTitle(this.globalCheckProgress.retryAt)};
      if (this.globalCheckState === 'paused') return {kind:'partial',title:'全局检查已暂停'};
      if (this.globalCheckState === 'not_checked') return {kind:'partial',title:'本轮未能核对，可重试'};
      if (this.globalCheckState === 'unavailable') return {kind:'error',title:'暂时无法读取记录，可重试'};
      if (this.globalCheckState === 'error') return {kind:'error',title:'这批未完成，可重试'};
      const report = this.globalCheckProgress;
      if (report.issues > 0 || this.globalProblemFiles.length) return {kind:'warn',title:'发现需要核对的问题'};
      if (report.unchecked || report.uncertain || report.sampled) return {kind:'partial',title:'检查结束，仍有内容未核对'};
      if (!report.verified) return {kind:'idle',title:'没有可核对的记录'};
      return {kind:'ok',title:'全局核对完成，未发现问题'};
    },
    /** @param {boolean} [resume] @returns {Promise<void>} */
    async checkGlobalConsistency(resume = false) {
      if (this._globalCheckRun || (this.globalCheckProgress?.retryAt || 0) > Date.now()) return;
      this.cancelConsistency();
      let state = resume && this.globalCheckProgress ? this.globalCheckProgress :
        {...newGlobalCheck(),...(this.globalCheckTelegram ? {telegram:true} : {})};
      if (!resume) {
        this.globalCheckReasons = {};
        this.globalProblemFiles = [];
        this.globalProblemIndex = new Map();
        this.globalProblemPage = 0;
        this.globalProblemReloaded = false;
        this.globalReviewFiles = [];
        this.globalReviewIndex = new Map();
        this.globalReviewPage = 0;
        this.globalReviewReloaded = false;
      }
      this.globalCheckReason = '';
      const run = new AbortController();
      this._globalCheckRun = run;
      this.globalCheckProgress = state;
      this.globalCheckState = 'running';
      this.saveGlobalConsistency(state);
      try {
        // Each continuation must advance its integer cursor within one fixed
        // range. Yield between requests without imposing a manual page limit.
        while (!run.signal.aborted) {
          const query = new URLSearchParams({check:'consistency',target:'global',scope:'records'});
          if (state.telegram) query.set('telegram','1');
          if (state.through !== null) {
            query.set('through',String(state.through));
            query.set('after',String(state.after));
          }
          const url = new URL('/api/admin/db-status?' + query,location.origin);
          const request = new AbortController();
          const abort = () => request.abort();
          run.signal.addEventListener('abort',abort,{once:true});
          const timeout = setTimeout(abort,45_000);
          let report;
          try { report = await KVault.fetchJSON(new Request(url,{signal:request.signal})); }
          finally {
            clearTimeout(timeout);
            run.signal.removeEventListener('abort',abort);
          }
          if (this._globalCheckRun !== run || run.signal.aborted) return;
          const current = report?.checks?.[0];
          const through = report?.through;
          if (request.signal.aborted || report?.success !== true || report.target !== 'global' || !globalCount(through) ||
              state.through !== null && through !== state.through ||
              !Array.isArray(report.checks) || report.checks.length !== 1 || current?.scope !== 'records' ||
              !['complete','partial','not_checked','unavailable'].includes(current.coverage) ||
              ![current.scanned,current.verified,current.notChecked].every(globalCount) ||
              current.verified + current.notChecked > current.scanned ||
              !current.findings || typeof current.findings !== 'object' || Array.isArray(current.findings) ||
              !Object.values(current.findings).every(globalCount)) throw new Error('invalid global consistency report');
          if (current.coverage === 'not_checked' || current.coverage === 'unavailable') {
            this.globalCheckReason = GLOBAL_UNAVAILABLE.includes(current.reason) ? current.reason : '';
            this.globalCheckState = current.coverage;
            return;
          }
          const next = current.next == null ? null : globalCursor(current.next);
          if (current.next != null && (next === null || next <= state.after || next >= through)) {
            throw new Error('invalid global consistency cursor');
          }
          const delay = consistencyRetrySeconds(current.retryAfter);
          if (delay && (!state.telegram || current.coverage !== 'partial' || through === 0 || (next === null && current.scanned !== 0))) {
            throw new Error('invalid Telegram retry checkpoint');
          }
          const retryAt = delay ? Date.now() + delay * 1000 : 0;
          if (retryAt && next === null) {
            // A cooldown with no progress must not increment this page or change the cursor.
            state = {...state,through,retryAt};
            this.globalCheckProgress = state;
            this.saveGlobalConsistency(state);
            this.globalCheckState = 'throttled';
            return;
          }
          const skips = Object.values(current.skipReasons || {}).some(count => count > 0);
          const sampled = (state.sampled || 0) + Math.min(current.scanned,countConsistencySamples(current));
          const review = readProblemFiles(current.reviewFiles,TELEGRAM_REVIEW_REASONS);
          // A covered page may be marked partial simply because more pages
          // exist. A final partial page or an unexplained count remains unknown.
          state = {
            through,after:next ?? state.after,pages:state.pages + 1,
            scanned:state.scanned + current.scanned,verified:state.verified + current.verified,
            unchecked:state.unchecked + current.scanned - current.verified,
            issues:state.issues + Object.values(current.findings).reduce((sum,count) => sum + count,0),
            uncertain:state.uncertain || skips || review.length > 0 || current.notChecked > 0 || (next === null && current.coverage !== 'complete'),
            ...(state.telegram ? {telegram:true} : {}),
            ...(sampled ? {sampled} : {}),
            ...(retryAt ? {retryAt} : {}),
          };
          if (![state.pages,state.scanned,state.verified,state.unchecked,state.issues].every(globalCount)) {
            throw new Error('invalid global consistency totals');
          }
          this.globalCheckProgress = state;
          appendConsistencyFiles(this.globalProblemFiles,this.globalProblemIndex,readProblemFiles(current.problemFiles));
          appendConsistencyFiles(this.globalReviewFiles,this.globalReviewIndex,review);
          const reasons = {...this.globalCheckReasons};
          for (const [source, allowed] of [[current.findings, GLOBAL_FINDINGS], [current.skipReasons, GLOBAL_SKIPS]]) {
            for (const reason of allowed) {
              const count = source?.[reason];
              if (globalCount(count) && count > 0) reasons[reason] = (reasons[reason] || 0) + count;
            }
          }
          this.globalCheckReasons = reasons;
          if (next === null) {
            this.saveGlobalConsistency(null);
            this.globalCheckState = 'done';
            return;
          }
          this.saveGlobalConsistency(state);
          if (retryAt) {
            this.globalCheckState = 'throttled';
            return;
          }
          await waitGlobalPage(run.signal);
        }
        if (this._globalCheckRun === run) this.globalCheckState = 'paused';
      } catch {
        if (this._globalCheckRun === run) this.globalCheckState = 'error';
      } finally {
        if (this._globalCheckRun === run) this._globalCheckRun = null;
      }
    },
  },
  /** @typedef {{kind:'sample'|'folder'|'file', value:string, label:string}} ConsistencyTarget */
  /** @typedef {{scope:string, after:string}} ConsistencyPage */
  /** @typedef {{scope:string, coverage:string, scanned:number, verified?:number, notChecked:number, findings:Record<string,number>, skipReasons?:Record<string,number>, examples:Array<{kind:string,locator:string}>, next:string|null, reason?:string, sampled?:number|boolean, retryAfter?:number, problemFiles?:unknown, reviewFiles?:unknown}} ConsistencyCheck */
  /** @returns {{consistencyChecks:ConsistencyCheck[], consistencyTarget:ConsistencyTarget, consistencyQueue:ConsistencyPage[], consistencySeen:string[], consistencyBusy:boolean, consistencyError:string, consistencyPaused:boolean, consistencyRetryAt:number, consistencyPages:number, consistencyTelegram:boolean, consistencyProblemFiles:ConsistencyProblemFile[], consistencyProblemIndex:Map<string,number>, consistencyProblemPage:number, consistencyReviewFiles:ConsistencyProblemFile[], consistencyReviewIndex:Map<string,number>, consistencyReviewPage:number}} */
  consistencyData() { return {
    consistencyChecks: [], consistencyTarget: {kind:'sample',value:'',label:'抽样检查'},
    consistencyQueue: [], consistencySeen: [], consistencyBusy: false, consistencyError: '',
    consistencyPaused: false, consistencyRetryAt: 0, consistencyPages: 0, consistencyTelegram: false,
    consistencyProblemFiles:[],consistencyProblemIndex:new Map(),consistencyProblemPage:0,
    consistencyReviewFiles:[],consistencyReviewIndex:new Map(),consistencyReviewPage:0,
  }; },
  consistencyMethods: {
    /** @param {ConsistencyProblemFile[]} files @param {number} page @returns {ConsistencyProblemFile[]} */
    consistencyFilePage(files,page) {
      return files.slice(page * PROBLEM_FILE_PAGE,(page + 1) * PROBLEM_FILE_PAGE);
    },
    /** @param {ConsistencyProblemFile[]} files @returns {number} */
    consistencyFilePages(files) {
      return Math.ceil(files.length / PROBLEM_FILE_PAGE);
    },
    /** @param {boolean} enabled @returns {void} */
    setFolderConsistencyTelegram(enabled) {
      if (this.consistencyBusy || this.consistencyTelegram === enabled) return;
      this.consistencyTelegram = enabled;
      this.setConsistencyTarget({...this.consistencyTarget});
    },
    /** @returns {void} */
    cancelConsistency() {
      if (!this.consistencyBusy) return;
      const run = this._consistencyRun;
      this._consistencyRun = null;
      run?.abort();
      this.consistencyBusy = false;
      this.consistencyPaused = true;
    },
    /** @param {ConsistencyTarget} target @returns {void} */
    setConsistencyTarget(target) {
      this.pauseGlobalConsistency();
      this.cancelConsistency();
      this.consistencyTarget = target;
      this.consistencyChecks = [];
      this.consistencyProblemFiles = [];
      this.consistencyProblemIndex = new Map();
      this.consistencyProblemPage = 0;
      this.consistencyReviewFiles = [];
      this.consistencyReviewIndex = new Map();
      this.consistencyReviewPage = 0;
      this.consistencyQueue = [];
      this.consistencySeen = [];
      this.consistencyPages = 0;
      this.consistencyPaused = false;
      this.consistencyRetryAt = 0;
      this.consistencyError = '';
    },
    /** @param {{__isFolder?:boolean,path?:string,folderName?:string,id?:string,name?:string,metadata?:{id?:string}}} item @returns {void} */
    openEntryConsistency(item) {
      const folder = Boolean(item.__isFolder);
      const value = folder ? item.path : item.id || item.metadata?.id;
      if (!value) return;
      this.setConsistencyTarget({kind:folder ? 'folder' : 'file', value, label:this.entryName(item)});
      this.goSection('system');
      this.$nextTick(() => {
        const panel = this.$refs.consistencyHeading;
        panel?.scrollIntoView({block:'start'});
        panel?.focus({preventScroll:true});
      });
    },
    /** @returns {{kind:string, title:string}} */
    consistencySummary() {
      if (this.consistencyBusy) return {kind:'pending',title:'正在检查'};
      if (this.consistencyError) return {kind:'error',title:'检查未完成，请重试'};
      if (this.consistencyRetryAt) return {kind:'partial',title:consistencyRetryTitle(this.consistencyRetryAt)};
      if (this.consistencyPaused) return {kind:'partial',title:'检查已暂停'};
      if (!this.consistencyChecks.length) return {kind:'idle',title:'尚未运行检查'};
      const checks = this.consistencyChecks;
      if (this.consistencyProblemFiles.length || checks.some(check => Object.values(check.findings).some(count => count > 0))) {
        return {kind:'warn',title:'发现需要核对的问题'};
      }
      if (checks.every(check => check.coverage === 'unavailable')) return {kind:'error',title:'暂时无法检查'};
      if (this.consistencyQueue.length || this.consistencyReviewFiles.length || checks.some(check => ['partial','unavailable'].includes(check.coverage) || check.notChecked || countConsistencySamples(check))) {
        return {kind:'partial',title:'部分内容未核对'};
      }
      if (checks.some(check => check.coverage === 'not_checked')) return {kind:'idle',title:'仍有内容未核对'};
      if (!checks.some(check => check.scanned > 0)) {
        const reason = checks.length === 1 ? checks[0].reason : null;
        const title = ({file_not_found:'未找到该文件的记录', folder_not_found:'未找到该文件夹的记录',
          folder_empty:'该文件夹没有可核对的文件'})[reason] || '没有可核对的记录';
        return {kind:'idle',title};
      }
      const allVerified = checks.every(check => check.coverage === 'complete' &&
        !Object.values(check.skipReasons || {}).some(count => count > 0) &&
        (check.scanned > 0 ? check.verified === check.scanned :
          (!check.reason || check.reason === 'empty_scope') && (check.verified == null || check.verified === 0)));
      if (!allVerified) {
        return {kind:'idle',title:'仍有内容未核对'};
      }
      return {kind:'ok',title:'核对完成，未发现问题'};
    },
    /** @param {ConsistencyCheck} page @returns {void} */
    mergeConsistencyPage(page) {
      appendConsistencyFiles(this.consistencyProblemFiles,this.consistencyProblemIndex,readProblemFiles(page.problemFiles));
      appendConsistencyFiles(this.consistencyReviewFiles,this.consistencyReviewIndex,readProblemFiles(page.reviewFiles,TELEGRAM_REVIEW_REASONS));
      // Do not retain raw response problem/review payloads after normalizing.
      const {problemFiles:_, reviewFiles:__, ...safePage} = page;
      const previous = this.consistencyChecks.find(item => item.scope === page.scope);
      const mergeCounts = (a, b) => {
        const result = {...a};
        for (const [key, count] of Object.entries(b || {})) result[key] = (result[key] || 0) + count;
        return result;
      };
      const combined = previous ? {
        ...safePage,
        sampled: countConsistencySamples(previous) + countConsistencySamples(page),
        scanned: previous.scanned + page.scanned,
        verified: (previous.verified || 0) + (page.verified || 0),
        notChecked: previous.notChecked + page.notChecked,
        findings: mergeCounts(previous.findings, page.findings),
        skipReasons: mergeCounts(previous.skipReasons, page.skipReasons),
        examples: [...previous.examples, ...page.examples].slice(0, 8),
      } : safePage;
      if (previous) this.consistencyChecks = this.consistencyChecks.map(item => item.scope === page.scope ? combined : item);
      else this.consistencyChecks = [...this.consistencyChecks, combined];
    },
    /** @param {boolean} [resume] @returns {Promise<void>} */
    async checkDataConsistency(resume = false) {
      if (this.consistencyBusy || this.consistencyRetryAt > Date.now()) return;
      this.pauseGlobalConsistency();
      const target = {...this.consistencyTarget};
      if (!resume) {
        this.setConsistencyTarget(target);
        this.consistencyQueue = [{scope:target.kind === 'sample' ? 'all' : 'records', after:''}];
      }
      if (!this.consistencyQueue.length) return;
      const run = new AbortController();
      const timeout = setTimeout(() => run.abort(), 45_000);
      this._consistencyRun = run;
      this.consistencyBusy = true;
      this.consistencyPaused = false;
      this.consistencyRetryAt = 0;
      this.consistencyError = '';
      try {
        // Stop after three sequential requests, even when the server has more.
        for (let page = 0; page < 3 && this.consistencyQueue.length; page++) {
          const {scope, after} = this.consistencyQueue[0];
          const query = new URLSearchParams({check:'consistency',scope});
          if (after) query.set('after',after);
          if (target.kind !== 'sample') {
            query.set('target',target.kind);
            query.set(target.kind === 'file' ? 'fileId' : 'folderPath',target.value);
            if (target.kind === 'folder' && this.consistencyTelegram) query.set('telegram','1');
          }
          const url = new URL('/api/admin/db-status?' + query, location.origin);
          const report = await KVault.fetchJSON(new Request(url, {signal:run.signal}));
          if (this._consistencyRun !== run) return;
          if (report?.success !== true || !Number.isFinite(report.checkedAt) || !Array.isArray(report.checks) ||
              report.checks.length !== (scope === 'all' ? 4 : 1) ||
              new Set(report.checks.map(item => item?.scope)).size !== report.checks.length ||
              report.checks.some(item => !(scope === 'all' ? ['records','sessions','parts','objects'].includes(item?.scope) : item?.scope === scope) ||
                !Number.isSafeInteger(item.scanned) || item.scanned < 0 || !Number.isSafeInteger(item.notChecked) ||
                item.notChecked < 0 || item.verified != null && (!Number.isSafeInteger(item.verified) || item.verified < 0 || item.verified > item.scanned) ||
                !Array.isArray(item.examples) || !item.findings || typeof item.findings !== 'object' ||
                item.next != null && (typeof item.next !== 'string' || !item.next || item.next.length > 4096))) {
            throw new Error('invalid consistency report');
          }
          const pending = report.checks[0];
          const delay = consistencyRetrySeconds(pending.retryAfter);
          if (delay && (target.kind === 'sample' || (target.kind === 'folder' && !this.consistencyTelegram) ||
              report.target !== target.kind || pending.coverage !== 'partial' || (pending.next == null && pending.scanned !== 0))) {
            throw new Error('invalid Telegram retry checkpoint');
          }
          if (delay && pending.next == null) {
            this.consistencyRetryAt = Date.now() + delay * 1000;
            this.consistencyPaused = true;
            return;
          }
          const seen = new Set(this.consistencySeen);
          const continuations = report.checks.flatMap(item => item.next ? [{scope:item.scope,after:item.next}] : []);
          for (const next of continuations) {
            const key = JSON.stringify([next.scope, next.after]);
            if (next.scope === scope && next.after === after || seen.has(key)) throw new Error('duplicate consistency cursor');
            seen.add(key);
          }
          this.consistencySeen = [...seen];
          this.consistencyQueue = [...this.consistencyQueue.slice(1), ...continuations];
          for (const item of report.checks) this.mergeConsistencyPage(item);
          this.consistencyPages++;
          if (delay) {
            this.consistencyRetryAt = Date.now() + delay * 1000;
            this.consistencyPaused = true;
            return;
          }
        }
      } catch {
        if (this._consistencyRun === run) this.consistencyError = '没能继续检查，已完成的结果仍保留。';
      } finally {
        clearTimeout(timeout);
        if (this._consistencyRun === run) {
          this._consistencyRun = null;
          this.consistencyBusy = false;
        }
      }
    },
    /** @param {string} key @returns {string} */
    consistencyLabel(key) {
      return ({
        records: 'D1 文件记录与 R2 索引', sessions: 'D1 上传任务', parts: 'D1 分片记录',
        objects: 'R2 未引用对象',
        complete: '此范围无后续页', partial: '仅完成部分核对',
        not_checked: '未检查', unavailable: '读取失败',
        d1_not_bound: '未绑定 D1。', d1_not_authoritative: '当前 D1 尚未接管，不能据此判断记录缺失。',
        d1_binding_mismatch: 'D1 绑定与已接管数据库不匹配。', d1_read_failed: '读取 D1 失败或所需表未就绪。',
        file_not_found: '未找到该文件的记录。', folder_not_found: '未找到该文件夹的记录。',
        folder_empty: '该文件夹没有可核对的文件。', empty_scope: '这里没有可核对的记录。',
        stale_cursor: '检查期间目录有变动，请重新运行检查。',
        r2_not_bound: '未绑定可读取的 R2。', legacy_index_unavailable: '无法核对旧 KV 记录。',
        r2_read_failed: '无法读取当前 R2 绑定。',
        abnormal_file_record: '文件记录字段异常', missing_r2_object_key: 'R2 记录缺少对象键',
        telegram_sampled: 'Telegram 文件仅核对首尾片段',
        telegram_opt_in_required: '未开启 Telegram 核对',
        telegram_index_issue: 'Telegram 分片记录有问题',
        recent_record: '近期变动，暂缓核对', purge_in_progress: '删除操作尚未结束', not_file: '非普通文件',
        missing_storage_key: '没有足够的对象定位信息', record_changed: '记录正在变化', terminal_session: '任务已经结束',
        expiry_not_set: '没有设置过期时间', unrecognized_object: '对象来源未确认', recent_object: '对象刚写入',
        object_changed: '对象正在变化', probe_aborted: '本次读取已取消', probe_timeout: '读取超时',
        provider_unsupported: '暂不支持核对该存储', provider_not_configured: '该存储未配置',
        provider_absence_unverified: '无法确认对象是否存在', provider_access_denied: '存储拒绝了读取',
        provider_throttled: '存储暂时限流', provider_redirect: '存储返回跳转，未跟随', provider_unavailable: '存储暂时不可用',
        provider_metadata_unverified: '对象信息无法核实', provider_node_unverified: '存储节点无法核实',
        provider_configuration_unverified: '存储设置无法核实', provider_version_unverified: '存储版本无法核实',
        provider_status_unverified: '存储返回的状态无法核实', provider_request_unverified: '无法完成该存储的读取',
        locator_unverified: '对象定位信息无法核实', indexed_object_missing: '未找到索引所指的对象',
        indexed_r2_object_missing: '当前 R2 绑定找不到索引所指对象',
        abnormal_expiry: '过期时间字段异常', expired_active_session: '已过期、未结束的上传任务',
        expired_part: '已过期、仍保留的分片记录',
        unreferenced_r2_object: '对象存在，未匹配 D1、移动任务或旧 KV 记录',
      })[key] || '未知结果';
    },
  },
  showLibraryData() { return {
    showEntries: [], showNext: null, showLoading: false, showBusy: false,
    showError: '', showEditing: null,
    showPublishFiles: [], showPublishTag: '', showPublishError: '',
  }; },
  usageData() { return {
    /* ================= KV / R2 用量监控（手动触发） ================= */
    kvUsage: {
      visible: false, loaded: false, loading: false,
      configured: true, planType: '', detectionError: '',
      kv: {
        storage: { usedBytes: 0, totalBytes: null, keyCount: 0, usagePercent: null },
        operations: {
          read:   { used: 0, limit: 0, remaining: 0 },
          write:  { used: 0, limit: 0, remaining: 0 },
          delete: { used: 0, limit: 0, remaining: 0 },
          list:   { used: 0, limit: 0, remaining: 0 }
        },
        error: ''
      },
      r2Buckets: [], r2Available: true, r2Source: null,
      d1: {
        error: '',
        storage: { usedBytes: 0, totalBytes: null, usagePercent: null, sizeEstimated: false, rowsByTable: {}, tableCount: 0, expectedTableCount: 0 },
        operations: {
          rowsRead:    { used: 0, limit: 0, remaining: 0 },
          rowsWritten: { used: 0, limit: 0, remaining: 0 }
        },
        queries: null, rowsSource: null, analyticsError: '',
        schema: { healthy: false, missing: [], error: '' }
      },
      d1Available: true, date: '', resetAt: '', error: ''
    },
    kvOpDefs: [
      { key:'read',   label:'读取', icon:'fas fa-eye',   color:'#22c55e' },
      { key:'write',  label:'写入', icon:'fas fa-pen',   color:'#f59e0b' },
      { key:'delete', label:'移入回收站', icon:'fas fa-trash', color:'#ef4444' },
      { key:'list',   label:'列表', icon:'fas fa-list',  color:'#8b5cf6' }
    ],
    r2OpDefs: [
      { key:'classA', label:'Class A', icon:'fas fa-upload',   color:'#f59e0b' },
      { key:'classB', label:'Class B', icon:'fas fa-download', color:'#22c55e' }
    ],
    d1OpDefs: [
      { key:'rowsRead',    label:'读取行数', icon:'fas fa-eye',       color:'#22c55e' },
      { key:'rowsWritten', label:'写入行数', icon:'fas fa-pen',       color:'#f59e0b' }
    ],
  }; },
  uploadData() { return {
    settingsSaving: false, hotlinkForm: null, hotlinkSaving: false,
    /* 配置来源：kv = 已在后台保存过；env = 取自环境变量 */
    settingsSource: 'env',
    settingsEnvBaseline: { enabled: false, maxFileSize: 5 * 1024 * 1024, dailyLimit: 10 },
    guestForm: { enabled: false, maxFileSizeMb: 5, dailyLimit: 10 },
    /* 存储回滚模式：true = 继续把文件元数据写进 KV（默认，行为与迁移前一致） */
    storageForm: { writeKvLegacy: true },
    storageSource: 'env', storageSaving: false,
  }; },
  thumbData() { return {
    /* ---------- 图片缩略图 ---------- */
    thumbLoading: false, thumbSaving: false,
    /* 配置来源：kv = 已在后台保存过；env = 取自环境变量 */
    thumbSource: 'env',
    thumbEnvBaseline: { enabled: true, maxEdge: 400, quality: 0.72, backend: 'kv' },
    thumbForm: { enabled: true, maxEdge: 400, quality: 0.72, backend: 'kv' },
    /* 可选后端：由接口按**实际绑定**下发（未绑定的不进这个列表，也就选不到） */
    thumbBackends: [{ value: 'kv', label: 'KV 存储（默认）' }],
  }; },
  downloadAndShowData() { return {
    officeOnlineEnabled: false, officeOnlineSaving: false,
    // null：尚未读到当前部署支持的开关（包括旧后端），不允许提交。
    telegramLiveEnabled: null, telegramLiveSaving: false,
    /* ---------- Show 公开影像展设置 ---------- */
    showConfigSaving: false, showConfigSource: 'env',
    showConfigEnvBaseline: {
      enabled: true, style: 'journal', title: 'Show', eyebrow: '影像手记',
      intro: '用照片和视频记录值得分享的片刻。',
      pageSize: 12, showShareButton: true, showTagFilter: true,
      showCaptions: true, allowDownload: false
    },
    showStyleOptions: [
      { value: 'journal', label: '纸感手记', badge: '默认',
        desc: '暖米纸面与斜放拍立得照片叠，支持拖拽翻页与两列错落排版。'
      },
      { value: 'gallery', label: '暗房画廊', badge: '深色展墙',
        desc: '暖炭美术馆暗房质感，作品平铺装裱展示，高对比沉浸观影。'
      },
      { value: 'filmstrip', label: '极简印样', badge: '横向胶片',
        desc: '瑞士画册索引排版，按标签分章节横向胶片条滑览，锐利克制。'
      }
    ],
    showForm: {
      enabled: true, style: 'journal', title: 'Show', eyebrow: '影像手记',
      intro: '用照片和视频记录值得分享的片刻。',
      pageSize: 12, showShareButton: true, showTagFilter: true,
      showCaptions: true, allowDownload: false
    },
  }; },
  drafts: {
    guestDirty() {
      return Boolean(this.cfgSnapshots.guest) && this.settingsDraft('guest') !== this.cfgSnapshots.guest;
    },
    storageDirty() {
      return Boolean(this.cfgSnapshots.storage) && this.settingsDraft('storage') !== this.cfgSnapshots.storage;
    },
    thumbDirty() {
      return Boolean(this.cfgSnapshots.thumb) && JSON.stringify(this.thumbForm) !== this.cfgSnapshots.thumb;
    },
  },
  display: {
    showDirty() {
      return Boolean(this.cfgSnapshots.show) && JSON.stringify(this.showForm) !== this.cfgSnapshots.show;
    },
    showLegacyWriteSetting() {
      return !this.settingsLoading && Boolean(this.cfgSnapshots.storage) && this.d1Upgrade?.canConfigureLegacyWrite === true;
    },
  },
  labels: {
    thumbBackendLabel() {
      const hit = (this.thumbBackends || []).find(b => b.value === this.thumbForm.backend);
      return hit ? hit.label : (this.thumbForm.backend || '');
    },
    showStyleLabel() {
      const hit = (this.showStyleOptions || []).find(o => o.value === this.showForm.style);
      return hit ? hit.label : (this.showForm.style || '');
    },
  },
  pickers: {
    selectThumbBackend(value) {
      this.openMenu = null;
      if (this.thumbForm.backend === value) return;
      this.thumbForm.backend = value;
      this.flushAutoSave('thumb');
    },
    pickShowStyle(style) {
      this.openMenu = null;
      this.selectShowStyle(style);
    },
  },
  showLibrary: {
    isShowMedia(item) {
      const kind = item.metadata?.fileType || this.type(item.name);
      return (kind === 'image' || kind === 'video') &&
        !/\.svgz?$/i.test(item.metadata?.fileName || '') && !/\.svgz?$/i.test(item.name);
    },
    async showRequest(body, before) {
      const response = await fetch('/api/manage/show' + (before ? '?before=' + before : ''), {
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(KVault.errorMessage(data, 'Show 操作失败，请稍后再试。'));
      return data;
    },
    publishShow(files = this.selectedFiles) {
      if (this.showBusy || this.$refs.showPublishDialog.open) return;
      const media = new Map(files.filter(file => this.isShowMedia(file)).map(file => [file.name, file]));
      if (!media.size) return;
      this.showPublishFiles = Array.from(media, ([key, file]) => ({
        key, name: file.metadata?.fileName || key, title: '',
      }));
      this.showPublishTag = '';
      this.showPublishError = '';
      this.$refs.showPublishDialog.showModal();
    },
    async submitShowPublication() {
      if (this.showBusy || !this.showPublishFiles.length) return;
      this.showBusy = true;
      this.showPublishError = '';
      let added = 0;
      let existing = 0;
      let rejected = 0;
      try {
        while (this.showPublishFiles.length) {
          const entries = this.showPublishFiles.slice(0, 24).map(({ key, title }) => ({ key, title }));
          const result = await this.showRequest({ action: 'publish', entries, tag: this.showPublishTag });
          added += result.added;
          existing += result.existing;
          rejected += result.rejected;
          this.showPublishFiles.splice(0, entries.length);
        }
        this.$refs.showPublishDialog.close();
        const summary = [`已发布 ${added} 项`];
        if (existing) summary.push(`${existing} 项已在 Show`);
        if (rejected) summary.push(`${rejected} 项因分享限制、格式或文件状态无法发布`);
        this.showToast(summary.join(' · '), rejected ? 'info' : 'success');
      } catch (error) {
        this.showPublishError = (added ? `已发布 ${added} 项。可继续提交余下作品。 ` : '') + error.message;
      } finally {
        this.showBusy = false;
      }
    },
    openShowManager() {
      const dialog = this.$refs.showDialog;
      if (!dialog.open) dialog.showModal();
      this.showEditing = null;
      void this.loadShowEntries();
    },
    async loadShowEntries(before = null) {
      if (this.showLoading) return;
      this.showLoading = true;
      this.showError = '';
      if (!before) {
        this.showEntries = [];
        this.showNext = null;
      }
      try {
        const data = await this.showRequest(null, before);
        this.showEntries = before ? this.showEntries.concat(data.items) : data.items;
        this.showNext = data.next;
      } catch (error) {
        this.showError = error.message;
      } finally {
        this.showLoading = false;
      }
    },
    editShowEntry(entry) {
      this.showEditing = { id: entry.id, title: entry.customTitle, caption: entry.caption, tag: entry.tag };
    },
    async saveShowEntry(entry) {
      if (this.showBusy || this.showEditing?.id !== entry.id) return;
      this.showBusy = true;
      this.showError = '';
      try {
        const data = await this.showRequest({ action: 'edit', ...this.showEditing });
        entry.customTitle = data.title;
        entry.title = data.title || entry.fileName.replace(/\.[^.]+$/, '');
        entry.caption = data.caption;
        entry.tag = data.tag;
        this.showEditing = null;
      } catch (error) {
        this.showError = error.message;
      } finally {
        this.showBusy = false;
      }
    },
    async removeShowEntry(entry) {
      if (this.showBusy) return;
      this.showBusy = true;
      this.showError = '';
      try {
        await this.showRequest({ action: 'remove', id: entry.id });
        this.showEntries = this.showEntries.filter(item => item.id !== entry.id);
        if (this.showEditing?.id === entry.id) this.showEditing = null;
      } catch (error) {
        this.showError = error.message;
      } finally {
        this.showBusy = false;
      }
    },
  },
  usage: {
    /* ================= 用量监控（KV + R2） ================= */
    toggleKvUsage() {
      this.kvUsage.visible = !this.kvUsage.visible;
      if (this.kvUsage.visible && !this.kvUsage.loaded && !this.kvUsage.loading) {
        this.loadKvUsage();
      }
    },
    async loadKvUsage() {
      this.kvUsage.loading = true;
      this.kvUsage.error = '';
      try {
        const r = await fetch('/api/manage/usage?_t=' + Date.now(), { credentials: 'include' }).then(r => r.json());
        if (!r.success) {
          this.kvUsage.configured = r.configured === false ? false : true;
          this.kvUsage.error = r.error || '查询失败';
          return;
        }
        this.kvUsage.configured = true;

        const plan = r.plan || {};
        this.kvUsage.planType = plan.type || '';
        this.kvUsage.detectionError = plan.detectionError || '';

        if (r.kv) {
          const st = r.kv.storage || {};
          const ops = r.kv.operations || {};
          this.kvUsage.kv = {
            error: r.kv.error || '',
            storage: {
              usedBytes: Number(st.usedBytes || 0),
              totalBytes: st.totalBytes != null ? Number(st.totalBytes) : null,
              keyCount: Number(st.keyCount || 0),
              usagePercent: st.usagePercent != null ? Number(st.usagePercent) : null
            },
            operations: {
              read:   { used: Number(ops.read?.used || 0),   limit: Number(ops.read?.limit || 0),   remaining: Number(ops.read?.remaining || 0) },
              write:  { used: Number(ops.write?.used || 0),  limit: Number(ops.write?.limit || 0),  remaining: Number(ops.write?.remaining || 0) },
              delete: { used: Number(ops.delete?.used || 0), limit: Number(ops.delete?.limit || 0), remaining: Number(ops.delete?.remaining || 0) },
              list:   { used: Number(ops.list?.used || 0),   limit: Number(ops.list?.limit || 0),   remaining: Number(ops.list?.remaining || 0) }
            }
          };
        }

        this.kvUsage.r2Available = r.r2Available !== false;
        this.kvUsage.r2Source = r.r2Source || null;
        this.kvUsage.r2Buckets = (r.r2 || []).map(bucket => ({
          binding: bucket.binding || '',
          bucketName: bucket.bucketName || '',
          source: bucket.source || 'binding',
          error: bucket.error || '',
          storage: {
            usedBytes: Number(bucket.storage?.usedBytes || 0),
            payloadSize: Number(bucket.storage?.payloadSize || 0),
            metadataSize: Number(bucket.storage?.metadataSize || 0),
            objectCount: Number(bucket.storage?.objectCount || 0),
            uploadCount: Number(bucket.storage?.uploadCount || 0),
            totalBytes: bucket.storage?.totalBytes != null ? Number(bucket.storage.totalBytes) : null,
            usagePercent: bucket.storage?.usagePercent != null ? Number(bucket.storage.usagePercent) : null
          },
          operations: {
            classA: {
              used: Number(bucket.operations?.classA?.used || 0),
              limit: Number(bucket.operations?.classA?.limit || 0),
              remaining: bucket.operations?.classA?.remaining != null ? Number(bucket.operations.classA.remaining) : null
            },
            classB: {
              used: Number(bucket.operations?.classB?.used || 0),
              limit: Number(bucket.operations?.classB?.limit || 0),
              remaining: bucket.operations?.classB?.remaining != null ? Number(bucket.operations.classB.remaining) : null
            }
          }
        }));

        this.kvUsage.date = r.date || '';
        this.kvUsage.resetAt = r.resetAt || '';

        /* D1 用量 */
        this.kvUsage.d1Available = r.d1Available !== false;
        if (r.d1) {
          const st = r.d1.storage || {};
          const ops = r.d1.operations || {};
          this.kvUsage.d1 = {
            error: '',
            storage: {
              usedBytes: Number(st.usedBytes || 0),
              totalBytes: st.totalBytes != null ? Number(st.totalBytes) : null,
              usagePercent: st.usagePercent != null ? Number(st.usagePercent) : null,
              sizeEstimated: st.sizeEstimated === true,
              rowsByTable: st.rowsByTable || {},
              tableCount: Number(st.tableCount || 0),
              expectedTableCount: Number(st.expectedTableCount || 0)
            },
            operations: {
              rowsRead:    { used: Number(ops.rowsRead?.used || 0),    limit: Number(ops.rowsRead?.limit || 0),    remaining: Number(ops.rowsRead?.remaining || 0) },
              rowsWritten: { used: Number(ops.rowsWritten?.used || 0), limit: Number(ops.rowsWritten?.limit || 0), remaining: Number(ops.rowsWritten?.remaining || 0) }
            },
            queries: r.d1.queries ? { read: Number(r.d1.queries.read || 0), write: Number(r.d1.queries.write || 0) } : null,
            rowsSource: r.d1.rowsSource || null,
            analyticsError: r.d1.analyticsError || '',
            schema: {
              healthy: r.d1.schema?.healthy === true,
              missing: r.d1.schema?.missing || [],
              error: r.d1.schema?.error || ''
            }
          };
        }
      } catch (e) {
        this.kvUsage.error = '网络异常，无法获取用量数据';
      } finally {
        this.kvUsage.loaded = true;
        this.kvUsage.loading = false;
      }
    },
  },
  uploadAndShowSettings: {
    selectShowStyle(style) {
      if (this.showForm.style === style) return;
      this.showForm.style = style;
      this.flushAutoSave('show');
    },
    async saveGuestSettings(submitted) {
      const guest = JSON.parse(submitted);
      const mb = Number(guest.maxFileSizeMb);
      const limit = Number(guest.dailyLimit);
      if (!Number.isFinite(mb) || mb <= 0) { this.showToast('单文件上限需为正数（MB）', 'error'); return; }
      if (!Number.isInteger(limit) || limit <= 0) { this.showToast('每日次数需为正整数', 'error'); return; }

      this.settingsSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guest: {
              enabled: guest.enabled,
              maxFileSize: Math.round(mb * 1024 * 1024),
              dailyLimit: limit
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('guest', submitted, data);
        this.showToast('设置已保存，立即生效', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.settingsSaving = false;
      }
    },
    async resetGuestSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的访客上传设置，改为使用 Cloudflare Pages 上配置的环境变量。确定继续吗？',
        '恢复默认访客上传设置'
      );
      if (!ok) return;

      this.settingsSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=guest', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '重置失败'));
        this.applySettingsView(data, 'guest');

        this.showToast('已恢复为环境变量配置', 'success');
      } catch (e) {
        this.showToast(e.message || '重置失败', 'error');
      } finally {
        this.settingsSaving = false;
      }
    },
    async saveStorageSettings(submitted) {
      if (!this.showLegacyWriteSetting || this.d1UpgradeBusy) return false;
      const storage = JSON.parse(submitted);
      this.storageSaving = true;
      try {
        if (!storage.writeKvLegacy) {
          const ok = await this.askConfirm(
            '关闭后，新的文件元数据将不再同步到 KV。确定关闭吗？',
            '关闭 KV 双写'
          );
          if (!ok || !this.showLegacyWriteSetting || this.d1UpgradeBusy) {
            if (this.settingsDraft('storage') === submitted) {
              this.storageForm = JSON.parse(this.cfgSnapshots.storage);
            }
            return true;
          }
        }
        const data = await KVault.fetchJSON('/api/manage/settings', { method: 'POST', body: { storage } });
        const saved = this.applyAutoSaveResult('storage', submitted, data);
        this.showToast(storage.writeKvLegacy ? 'KV 双写已开启' : 'KV 双写已关闭', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.storageSaving = false;
      }
    },
    async resetStorageSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的双写设置，恢复为环境变量配置。确定继续吗？',
        '恢复默认双写设置'
      );
      if (!ok || !this.showLegacyWriteSetting || this.d1UpgradeBusy) return;

      this.storageSaving = true;
      try {
        const data = await KVault.fetchJSON('/api/manage/settings?group=storage', { method: 'DELETE' });
        this.applySettingsView(data, 'storage');
        this.showToast('双写已恢复为环境变量配置', 'success');
      } catch (e) {
        this.showToast(e.message || '重置失败', 'error');
      } finally {
        this.storageSaving = false;
      }
    },
  },
  thumbAndHotlink: {
    /* ================= 图片缩略图 ================= */
    async loadThumbSettings(read = this.readSettingsForView()) {
      const loadSeq = this._beginSettingsLoad('thumb');
      this.thumbLoading = true;
      let loadedOk = false;
      try {
        const { ok, data } = await read;
        if (!ok) throw new Error(KVault.errorMessage(data, '读取缩略图设置失败'));
        this.applyThumbView(data);
        loadedOk = true;
      } catch (e) {
        this.showToast(e.message || '读取缩略图设置失败', 'error');
      } finally {
        if ((this._settingsLoadSeq?.thumb || 0) === loadSeq) this.thumbLoading = false;
        this._endSettingsLoad('thumb', loadSeq, loadedOk);
      }
    },
    applyThumbView(data) {
      const t = (data && data.thumb) || {};
      this.thumbSource = t.source || this.thumbSource;
      this.thumbForm = {
        /* 缺省 true，判据用 !== false —— 老配置里没有该字段时也应显示为"开" */
        enabled: t.enabled !== false,
        maxEdge: Number(t.maxEdge) || 400,
        quality: Number(t.quality) || 0.72,
        backend: t.backend || 'kv'
      };

      /* 下拉项按接口下发的「实际可用后端」渲染。
         若当前配置的后端已不可用（比如 R2 被解绑），仍把它列出来并标注，
         否则 select 会因为没有对应 option 而显示空白，用户看不出问题在哪。 */
      const labels = { kv: 'KV 存储（默认）', d1: 'D1 数据库', r2: 'R2 对象存储' };
      const available = Array.isArray(t.available) && t.available.length ? t.available : ['kv'];
      const options = available.map((value) => ({ value, label: labels[value] || value }));
      if (this.thumbForm.backend && !available.includes(this.thumbForm.backend)) {
        options.unshift({
          value: this.thumbForm.backend,
          label: `${labels[this.thumbForm.backend] || this.thumbForm.backend}（未配置，不可用）`
        });
      }
      this.thumbBackends = options;

      if (data && data.thumbEnvBaseline) this.thumbEnvBaseline = data.thumbEnvBaseline;
      this.cfgSnapshots.thumb = JSON.stringify(this.thumbForm);
    },
    async saveThumbSettings(submitted) {
      const edge = Number(this.thumbForm.maxEdge);
      const quality = Number(this.thumbForm.quality);
      if (!Number.isInteger(edge) || edge < 64 || edge > 2048) {
        this.showToast('最长边需为 64 ~ 2048 之间的整数', 'error'); return;
      }
      if (!Number.isFinite(quality) || quality < 0.1 || quality > 1) {
        this.showToast('质量需为 0.1 ~ 1 之间的数值', 'error'); return;
      }

      this.thumbSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            thumb: {
              enabled: this.thumbForm.enabled,
              maxEdge: edge,
              quality,
              backend: this.thumbForm.backend
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('thumb', submitted, data);
        this.showToast('缩略图设置已保存', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.thumbSaving = false;
      }
    },
    async resetThumbSettings() {
      this.thumbSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=thumb', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复默认失败'));
        this.applyThumbView(data);
        this.showToast('已恢复为环境变量基线', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复默认失败', 'error');
      } finally {
        this.thumbSaving = false;
      }
    },
    async saveHotlinkSettings() {
      this.hotlinkSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hotlink: {
              enabled: this.hotlinkForm.enabled,
              allowedOrigins: this.hotlinkForm.origins.split(/[\n,]+/).map((value) => value.trim()).filter(Boolean)
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存防盗链设置失败'));
        this.hotlinkForm.origins = data.hotlink.allowedOrigins.join('\n');
        this.showToast('防盗链设置已保存', 'success');
      } catch (e) {
        this.showToast(e.message || '保存防盗链设置失败', 'error');
      } finally {
        this.hotlinkSaving = false;
      }
    },
  },
  downloadAndShow: {
    async saveTelegramLive(enabled) {
      const previous = this.telegramLiveEnabled;
      if (previous === null || this.telegramLiveSaving || this.settingsLoading || previous === enabled) return;
      this.telegramLiveEnabled = enabled;
      this.telegramLiveSaving = true;
      try {
        const data = await KVault.fetchJSON('/api/manage/settings', {
          method: 'POST', body: { download: { telegramLiveEnabled: enabled } },
        });
        if (data?.success !== true || data.download?.telegramLiveEnabled !== enabled) throw new Error();
        this.showToast(enabled ? '已开放实验下载选项' : '已关闭实验下载选项', 'success');
      } catch (error) {
        this.telegramLiveEnabled = previous;
        this.showToast(error.message || '未确认保存，请刷新设置后核对', 'error');
      } finally {
        this.telegramLiveSaving = false;
      }
    },
    async saveOfficeOnline(enabled) {
      const previous = this.officeOnlineEnabled;
      this.officeOnlineEnabled = enabled;
      this.officeOnlineSaving = true;
      try {
        const data = await KVault.fetchJSON('/api/manage/settings', {
          method: 'POST', body: { office: { enabled } },
        });
        this.officeOnlineEnabled = data.office?.enabled === true;
        this.showToast('Office 在线预览设置已保存', 'success');
      } catch (error) {
        this.officeOnlineEnabled = previous;
        this.showToast(error.message || '保存 Office 在线预览设置失败', 'error');
      } finally {
        this.officeOnlineSaving = false;
      }
    },
    /* ================= Show 公开影像展设置 ================= */
    async saveShowSettings(submitted) {
      const pageSize = Number(this.showForm.pageSize);
      if (!Number.isInteger(pageSize) || pageSize < 6 || pageSize > 36) {
        this.showToast('每页加载作品数需为 6 ~ 36 之间的整数', 'error');
        return;
      }
      const title = String(this.showForm.title || '').trim();
      const eyebrow = String(this.showForm.eyebrow || '').trim();
      const intro = String(this.showForm.intro || '').trim();
      if (title.length > 40 || eyebrow.length > 40) {
        this.showToast('主标题与眉标不能超过 40 个字符', 'error');
        return;
      }
      if (intro.length > 160) {
        this.showToast('封面简介不能超过 160 个字符', 'error');
        return;
      }

      this.showConfigSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            show: {
              enabled: this.showForm.enabled === true,
              style: this.showForm.style,
              title,
              eyebrow,
              intro,
              pageSize,
              showShareButton: this.showForm.showShareButton === true,
              showTagFilter: this.showForm.showTagFilter === true,
              showCaptions: this.showForm.showCaptions === true,
              allowDownload: this.showForm.allowDownload === true
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('show', submitted, data);
        this.showToast('Show 设置已保存，立即生效', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.showConfigSaving = false;
      }
    },
    async resetShowSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的 Show 样式与展示设置，恢复为默认配置（纸感手记）。确定继续吗？',
        '恢复默认 Show 设置'
      );
      if (!ok) return;

      this.showConfigSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=show', {
          method: 'DELETE',
          credentials: 'include'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复失败'));
        this.applySettingsView(data, 'show');
        this.showToast('已恢复为默认 Show 设置', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复失败', 'error');
      } finally {
        this.showConfigSaving = false;
      }
    },
  },
  applyUploadView(data, group) {
    if ((!group || group === 'download') && !this.telegramLiveSaving) {
      this.telegramLiveEnabled = typeof data.download?.telegramLiveEnabled === 'boolean' ? data.download.telegramLiveEnabled : null;
    }
    if (!group && !this.officeOnlineSaving) this.officeOnlineEnabled = data.office?.enabled === true;
    if (!group || group === 'guest') {
      const guest = data.guest || {};
      this.settingsSource = guest.source === 'kv' ? 'kv' : 'env';
      this.settingsEnvBaseline = {
        enabled: Boolean(data.envBaseline && data.envBaseline.enabled),
        maxFileSize: (data.envBaseline && data.envBaseline.maxFileSize) || 5 * 1024 * 1024,
        dailyLimit: (data.envBaseline && data.envBaseline.dailyLimit) || 10
      };
      this.guestForm = {
        enabled: Boolean(guest.enabled),
        maxFileSizeMb: Math.max(1, Math.round((guest.maxFileSize || 5 * 1024 * 1024) / 1024 / 1024)),
        dailyLimit: Number(guest.dailyLimit) || 10
      };
      this.cfgSnapshots.guest = this.settingsDraft('guest');
    }
    if ((!group || group === 'storage') && data.storage) {
      const storage = data.storage;
      this.storageSource = storage.source === 'kv' ? 'kv' : 'env';
      this.storageForm = { writeKvLegacy: storage.writeKvLegacy !== false };
      this.cfgSnapshots.storage = this.settingsDraft('storage');
    }
  },
  applyShowView(data, group) {
    if (!group || group === 'show') {
      // Show 公开影像展设置
      const show = data.show || {};
      const showBase = data.showEnvBaseline || {};
      this.showConfigSource = show.source === 'kv' ? 'kv' : 'env';
      this.showConfigEnvBaseline = {
        enabled: showBase.enabled !== false,
        style: showBase.style || 'journal',
        title: showBase.title || 'Show',
        eyebrow: showBase.eyebrow || '影像手记',
        intro: showBase.intro || '用照片和视频记录值得分享的片刻。',
        pageSize: Number(showBase.pageSize) || 12,
        showShareButton: showBase.showShareButton !== false,
        showTagFilter: showBase.showTagFilter !== false,
        showCaptions: showBase.showCaptions !== false,
        allowDownload: showBase.allowDownload === true
      };
      this.showForm = {
        enabled: show.enabled !== false,
        style: show.style || this.showConfigEnvBaseline.style,
        title: show.title || this.showConfigEnvBaseline.title,
        eyebrow: show.eyebrow || this.showConfigEnvBaseline.eyebrow,
        intro: show.intro || this.showConfigEnvBaseline.intro,
        pageSize: Number(show.pageSize) || this.showConfigEnvBaseline.pageSize,
        showShareButton: show.showShareButton !== false,
        showTagFilter: show.showTagFilter !== false,
        showCaptions: show.showCaptions !== false,
        allowDownload: show.allowDownload === true
      };
      this.cfgSnapshots.show = this.settingsDraft("show");
    }
  },
  applyHotlinkView(data, group) {
    if (!group || group === 'hotlink') {
      const hotlink = data.hotlink || {};
      this.hotlinkForm = {
        enabled: hotlink.enabled === true,
        origins: Array.isArray(hotlink.allowedOrigins) ? hotlink.allowedOrigins.join('\n') : ''
      };
    }
  },
};
