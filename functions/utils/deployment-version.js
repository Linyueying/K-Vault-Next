// @ts-check
const STAMP_PATH = '/scripts/deployment-version.generated.json';
const UPSTREAM = 'https://api.github.com/repos/Linyueying/K-Vault-Next';
const GOOD_TTL = 10 * 60 * 1000;
const ERROR_TTL = 60 * 1000;
const TIMEOUT = 4500;
const MAX_COMPARE_BYTES = 512 * 1024;
/**
 * @param {unknown} value
 * @returns {value is string}
 */
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0{40}$/.test(value);
/**
 * @param {unknown} value
 * @returns {value is number}
 */
const isCount = value => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;

/**
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<any>}
 */
async function readSmallJson(response, maxBytes) {
  const length = Number(response.headers.get('Content-Length'));
  if (!response.body || length > maxBytes) {
    await response.body?.cancel();
    throw new Error('Invalid response size');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('Response exceeded size limit');
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

/**
 * Pages `ASSETS` binding shape this module uses.
 * @typedef {object} DeploymentVersionEnv
 * @property {{ fetch: (request: Request) => Promise<Response> }} [ASSETS]
 */

/**
 * @typedef {object} DeploymentVersion
 * @property {string} branch
 * @property {string} commit
 */

/**
 * @param {{ env: DeploymentVersionEnv, request: Request }} args
 * @returns {Promise<DeploymentVersion | null>}
 */
export async function readDeploymentVersion({ env, request }) {
  if (!env.ASSETS?.fetch) return null;
  try {
    // Internal Pages asset read: no request headers, cookies, or query params.
    // The root middleware 404s /scripts/* when accessed from the network.
    const stamp = await env.ASSETS.fetch(new Request(new URL(STAMP_PATH, request.url)));
    if (stamp.status !== 200) return null;
    const data = await readSmallJson(stamp, 256);
    if (!['main', 'dev', 'other'].includes(data?.branch) || !isSha(data?.commit)) return null;
    return { branch: data.branch, commit: data.commit };
  } catch {
    return null;
  }
}

/**
 * @param {string} path
 * @param {AbortSignal} signal
 * @param {typeof fetch} fetcher
 * @returns {Promise<{ status: number, data?: any }>}
 */
async function github(path, signal, fetcher) {
  const response = await fetcher(UPSTREAM + path, {
    signal, redirect: 'manual',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'K-Vault-Next-version-check' },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status };
  }
  return { status: response.status, data: await readSmallJson(response, MAX_COMPARE_BYTES) };
}

/**
 * @typedef {'current' | 'update' | 'ahead' | 'diverged' | 'unrelated' | 'unavailable' | 'unknown' | 'unsupported'} VersionStatus
 */

/**
 * @typedef {object} VersionCheckResult
 * @property {DeploymentVersion | null} current
 * @property {{ commit: string } | null} upstream
 * @property {VersionStatus} status
 * @property {number} [aheadBy] - Upstream commits behind local (GitHub's behind_by)
 * @property {number} [behindBy] - Local commits behind upstream (GitHub's ahead_by)
 * @property {number} [checkedAt] - Absent on the early unknown/unsupported returns
 * @property {number} [nextCheckAt] - Absent on the early unknown/unsupported returns
 */

/**
 * @typedef {object} VersionCacheEntry
 * @property {Promise<VersionCheckResult> | null} [pending]
 * @property {VersionCheckResult} [result]
 */

/**
 * @typedef {object} VersionCheckerOptions
 * @property {typeof fetch} [fetcher]
 * @property {() => number} [now]
 */

/**
 * @param {VersionCheckerOptions} [options]
 * @returns {(current: DeploymentVersion | null) => Promise<VersionCheckResult>}
 */
export function createVersionChecker({ fetcher = fetch, now = Date.now } = {}) {
  // Shared by the authenticated route, not the browser or a public CDN cache.
  // A deployment checks at most once per TTL per isolate, even on repeated clicks.
  /** @type {Map<string, VersionCacheEntry>} */
  const cache = new Map();
  return async function check(current) {
    if (!current || !isSha(current.commit)) return { current: null, upstream: null, status: 'unknown' };
    if (current.branch !== 'main' && current.branch !== 'dev') {
      return { current, upstream: null, status: 'unsupported' };
    }
    const key = current.branch + ':' + current.commit;
    const existing = cache.get(key);
    if (existing?.pending) return existing.pending;
    if (existing?.result && now() < existing.result.nextCheckAt) return existing.result;

    /** @type {VersionCacheEntry} */
    const entry = {};
    if (cache.size >= 12 && !cache.has(key)) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
    const pending = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT);
      let upstream = null;
      /** @type {VersionStatus} */
      let status = 'unavailable';
      let aheadBy, behindBy;
      try {
        const ref = 'refs/heads/' + current.branch;
        const head = await github('/git/ref/heads/' + current.branch, controller.signal, fetcher);
        if (head.data?.ref === ref && head.data?.object?.type === 'commit' && isSha(head.data.object.sha)) {
          upstream = { commit: head.data.object.sha };
          if (current.commit === upstream.commit) {
            status = 'current';
          } else {
            // Compare exact SHAs so a push between the two requests cannot
            // mismatch the shown commit. GitHub only sends diffs on page 1.
            const comparison = await github('/compare/' + current.commit + '...' + upstream.commit + '?per_page=1&page=2',
              controller.signal, fetcher);
            if ([404, 409].includes(comparison.status)) {
              status = 'unrelated';
            } else {
              const data = comparison.data;
              if (data?.base_commit?.sha === current.commit && isCount(data.ahead_by) && isCount(data.behind_by)) {
                if (data.status === 'ahead' && data.ahead_by > 0 && data.behind_by === 0
                    && data.merge_base_commit?.sha === current.commit) status = 'update';
                if (data.status === 'behind' && data.behind_by > 0 && data.ahead_by === 0
                    && data.merge_base_commit?.sha === upstream.commit) status = 'ahead';
                if (data.status === 'diverged' && data.ahead_by > 0 && data.behind_by > 0
                    && isSha(data.merge_base_commit?.sha)) status = 'diverged';
                if (status !== 'unavailable') {
                  aheadBy = data.behind_by;
                  behindBy = data.ahead_by;
                }
              }
            }
          }
        }
      } catch {
        // Upstream outages never prevent the admin from seeing their version.
      } finally {
        clearTimeout(timer);
      }
      const checkedAt = now();
      const result = { current, upstream, status, aheadBy, behindBy, checkedAt,
        nextCheckAt: checkedAt + (status === 'unavailable' ? ERROR_TTL : GOOD_TTL) };
      entry.result = result;
      entry.pending = null;
      return result;
    })();
    entry.pending = pending;
    return pending;
  };
}

export const checkDeploymentVersion = createVersionChecker();
