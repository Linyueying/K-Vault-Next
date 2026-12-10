// @ts-check

/** @typedef {'unknown'|'unsupported'|'current'|'update'|'ahead'|'diverged'|'unrelated'|'unavailable'} VersionStatus */
/** @typedef {{commit: string, branch?: 'main'|'dev'|'other'}} Deployment */
/** @typedef {{status: VersionStatus, current?: Deployment, upstream?: Deployment, behindBy?: number, checkedAt?: number, nextCheckAt?: number}} VersionReport */
/** @typedef {{report: VersionReport|null, busy: boolean, failed: boolean, recheckAt: number}} VersionState */
/** @typedef {{reactive: (state: VersionState) => VersionState, read: () => Promise<unknown>, now: () => number}} VersionDependencies */
/** @typedef {{state: Readonly<VersionState>, load: (force?: boolean) => Promise<void>, channel: string, message: string, compareLink: string}} VersionController */

const statuses = new Set(['unknown', 'unsupported', 'current', 'update', 'ahead', 'diverged', 'unrelated', 'unavailable']);
const commit = /^[a-f0-9]{40}$/;

/**
 * Read and display version reports without owning authentication, navigation, or DOM.
 * @param {VersionDependencies} deps
 * @returns {VersionController}
 */
export function createDeploymentVersion({ reactive, read, now }) {
  const state = reactive({ report: null, busy: false, failed: false, recheckAt: 0 });
  return {
    state,
    async load(force = false) {
      if (state.busy || (!force && now() < state.recheckAt)) return;
      state.busy = true;
      state.failed = false;
      try {
        const data = /** @type {VersionReport} */ (await read());
        if (!statuses.has(data?.status) ||
            (data.current && !commit.test(data.current.commit)) ||
            (data.upstream && (!data.current || !commit.test(data.upstream.commit)))) {
          throw new Error('Invalid deployment version response');
        }
        state.report = data;
        const ttl = Math.max(1000, Number(data.nextCheckAt) - Number(data.checkedAt));
        state.recheckAt = now() + (Number.isFinite(ttl) ? Math.min(ttl, 600000) : 60000);
      } catch {
        state.failed = true;
        state.recheckAt = now() + 30000;
      } finally {
        state.busy = false;
      }
    },
    get channel() {
      const branch = state.report?.current?.branch;
      return { main: '稳定版 · main', dev: '开发版 · dev', other: '其他分支' }[branch] || '分支未识别';
    },
    get message() {
      if (state.busy) return '检查中…';
      if (state.failed) return '暂时无法检查';
      const report = state.report;
      return {
        unknown: '缺少部署信息', unsupported: '不检查此分支', current: '已是最新',
        update: '有更新 · ' + report?.behindBy + ' 个提交', ahead: '当前部署领先上游',
        diverged: '当前部署与上游已分叉', unrelated: '无法确认与上游的关系',
        unavailable: '暂时无法访问上游',
      }[report?.status] || '等待检查';
    },
    get compareLink() {
      const { current, upstream, status } = state.report || {};
      if (!['update', 'ahead', 'diverged'].includes(status) ||
          !commit.test(current?.commit || '') || !commit.test(upstream?.commit || '')) return '';
      return 'https://github.com/Linyueying/K-Vault-Next/compare/' + current.commit + '...' + upstream.commit;
    },
  };
}
