// @ts-check
import { createFailureCooldown, retryAfterSeconds, setBoundedEntry } from './public-request-limits.js';
import { fixedWindowRateLimit } from './ratelimit.js';

const WINDOW_MS = 60_000;
const MAX_FAILURES = 30;
const failures = createFailureCooldown({ maxFailures: MAX_FAILURES, windowMs: WINDOW_MS, cooldownMs: WINDOW_MS });
/** @type {Map<string, number>} */
const observedKvLimits = new Map();
/** @type {Map<string, {count: number, windowStart: number, windowMs: number}>} */
const manageAnonymousCounters = new Map();

/** @typedef {{img_url?: object, DISABLE_RATE_LIMIT?: string}} CredentialRateBindings */

/**
 * Use only the address supplied by the Cloudflare Pages boundary. Ignore client-controlled
 * forwarded headers; platforms that omit the edge header get one fallback bucket.
 * @param {Request} request
 * @returns {string}
 */
export function authClientIp(request) {
  const ip = (request.headers.get('CF-Connecting-IP') || '').trim().toLowerCase();
  return /^[0-9a-f:.]{2,45}$/.test(ip) ? ip : 'unknown';
}

/**
 * @param {Request} request
 * @returns {boolean} Whether the client explicitly supplied Basic credentials.
 */
export function hasBasicAuthorization(request) {
  return /^Basic(?:\s|$)/i.test(request.headers.get('Authorization') || '');
}

/**
 * Keep the legacy fixed-window limit for ordinary unauthorized management requests.
 * A separate bounded lane means they never consume the shared password-failure budget.
 * @param {Request} request
 * @param {CredentialRateBindings} env
 * @returns {Promise<number>} Retry delay in milliseconds, or zero if not throttled.
 */
export async function manageAnonymousRetryAfter(request, env) {
  const result = await fixedWindowRateLimit({
    env, key: authClientIp(request), namespace: 'manage-auth-ip', windowMs: WINDOW_MS,
    max: MAX_FAILURES, boundedCounterStore: manageAnonymousCounters,
  });
  return result.retryAfterMs;
}

/**
 * Share one password-failure budget across the protected entry points of this deployment.
 * Check before comparing credentials, and record immediately after a failed comparison.
 * The bounded isolate cooldown is synchronous; KV remains a best-effort cross-isolate hint.
 * @param {Request} request
 * @param {CredentialRateBindings} env
 * @returns {{retryAfterMs: () => number, recordFailure: () => Promise<number>}} Delay in milliseconds; zero means not throttled.
 */
export function authFailureGuard(request, env) {
  const ip = authClientIp(request);
  const disabled = env?.DISABLE_RATE_LIMIT === 'true';

  /** @returns {number} */
  function retryAfterMs() {
    if (disabled) return 0;
    const end = observedKvLimits.get(ip);
    const kvDelay = end === undefined ? 0 : end - Date.now();
    if (end !== undefined && kvDelay <= 0) observedKvLimits.delete(ip);
    return Math.max(kvDelay, failures.retryAfter(ip));
  }

  /** @returns {Promise<number>} */
  async function recordFailure() {
    if (disabled) return 0;
    const delay = retryAfterMs();
    if (delay) return delay;
    // Count synchronously before the first await, so concurrent failures in this isolate
    // cannot postpone the cooldown. The attempt that fills the window can still return 401.
    failures.fail(ip);
    if (!env?.img_url) return 0;
    const result = await fixedWindowRateLimit({
      // The auth-specific map above is bounded; do not also allocate a generic local counter.
      env, key: ip, namespace: 'protected-auth-ip', windowMs: WINDOW_MS, max: MAX_FAILURES, useLocalCounter: false,
    });
    if (result.allowed) return 0;
    setBoundedEntry(observedKvLimits, ip, Date.now() + result.retryAfterMs);
    return result.retryAfterMs;
  }

  return { retryAfterMs, recordFailure };
}

/**
 * @param {number} milliseconds
 * @returns {{'Retry-After': string, 'Cache-Control': string}}
 */
export function authFailureHeaders(milliseconds) {
  return { 'Retry-After': retryAfterSeconds(milliseconds), 'Cache-Control': 'no-store' };
}
