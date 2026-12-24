// @ts-check
// Shared read-only scan engine. Both clients use exactly the same cursor, cooldown and coverage logic.
(() => {
/** @param {Request} request @returns {Promise<unknown>} The scanner validates each service response before applying it. */
const defaultRead = request => KVault.fetchJSON(request);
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
/** @param {unknown} value @returns {value is number} */
const globalCount = value => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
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

const fragment = {
  // Used at an actual session boundary even if no inspector is currently mounted.
  forgetGlobalCheckpoint() { try { sessionStorage.removeItem(GLOBAL_CHECKPOINT_KEY); } catch { /* storage may be disabled */ } },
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
          try { report = await (this.readConsistencyPage || defaultRead)(new Request(url,{signal:request.signal})); }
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
      this._focusConsistency = true;
      this.openSettingsGroup('maintenance');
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
          const report = await (this.readConsistencyPage || defaultRead)(new Request(url, {signal:run.signal}));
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
};
window.KVaultConsistency = fragment;
// TypeScript imports the real fragment through the Node test entry; the browser uses its existing binding.
if (typeof module === "object" && module?.exports) module.exports = fragment;
})();
