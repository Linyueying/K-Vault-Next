// @ts-check
import { safeStringEqual } from './auth.js';
import { authFailureGuard } from './auth-failure-guard.js';
import { applyFailure, getAccountLockState, resetFailures } from './ratelimit.js';

const LOCK = { maxFails: 5, windowMs: 900_000, lockMs: 900_000 };
const ACCOUNT = 'login-account';
const RETRY_GRANULARITY_MS = 60_000;

/**
 * Round a lock-derived retry delay up to whole minutes. The precise
 * remaining lock time must not leak to unauthenticated callers: with a
 * millisecond value anyone could poll the exact unlock moment, even with
 * a username that does not exist.
 * @param {number} milliseconds
 * @returns {number}
 */
function coarseRetryAfterMs(milliseconds) {
  return Math.ceil(milliseconds / RETRY_GRANULARITY_MS) * RETRY_GRANULARITY_MS;
}

/**
 * Web login and password step-up share the same account lock and IP failure budget.
 * Only the configured account can create a lock entry.
 *
 * Lock state is never distinguishable in the result: while locked, every
 * attempt (wrong username, wrong password, or even the correct password)
 * returns the same generic throttling delay, coarsened to whole minutes,
 * and still counts against the caller's IP failure budget so polling the
 * lock is not free. Callers must present this exactly like ordinary IP
 * rate limiting.
 * @param {{request: Request, env: import('./auth-sessions.js').AuthEnv}} context
 * @param {string} username
 * @param {string} password
 * @returns {Promise<{accepted: boolean, retryAfterMs: number}>}
 */
export async function verifySitePassword({ request, env }, username, password) {
  const guard = authFailureGuard(request, env);
  const delay = guard.retryAfterMs();
  if (delay) return { accepted: false, retryAfterMs: delay };

  const lock = await getAccountLockState(env, env.BASIC_USER, ACCOUNT, LOCK);
  if (lock.locked) {
    const ipDelay = await guard.recordFailure();
    return { accepted: false, retryAfterMs: Math.max(coarseRetryAfterMs(lock.retryAfterMs), ipDelay) };
  }
  const blocked = guard.retryAfterMs();
  if (blocked) return { accepted: false, retryAfterMs: blocked };

  const userMatch = safeStringEqual(username, env.BASIC_USER);
  const passMatch = safeStringEqual(password, env.BASIC_PASS);
  if (userMatch && passMatch && username && password) {
    await resetFailures(env, username, ACCOUNT);
    return { accepted: true, retryAfterMs: 0 };
  }
  const [retryAfterMs, failure] = await Promise.all([
    guard.recordFailure(),
    userMatch ? applyFailure(env, lock._internal, LOCK) : null,
  ]);
  const lockRetryAfterMs = failure?.retryAfterMs ? coarseRetryAfterMs(failure.retryAfterMs) : 0;
  return { accepted: false, retryAfterMs: Math.max(retryAfterMs, lockRetryAfterMs) };
}
