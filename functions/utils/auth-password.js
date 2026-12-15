// @ts-check
import { safeStringEqual } from './auth.js';
import { authFailureGuard } from './auth-failure-guard.js';
import { applyFailure, getAccountLockState, resetFailures } from './ratelimit.js';

const LOCK = { maxFails: 5, windowMs: 900_000, lockMs: 900_000 };
const ACCOUNT = 'login-account';

/**
 * Web login and password step-up share the same account lock and IP failure budget.
 * Only the configured account can create a lock entry.
 * @param {{request: Request, env: import('./auth-sessions.js').AuthEnv}} context
 * @param {string} username
 * @param {string} password
 * @returns {Promise<{accepted: boolean, retryAfterMs: number, locked?: boolean}>}
 */
export async function verifySitePassword({ request, env }, username, password) {
  const guard = authFailureGuard(request, env);
  const delay = guard.retryAfterMs();
  if (delay) return { accepted: false, retryAfterMs: delay };

  const lock = await getAccountLockState(env, env.BASIC_USER, ACCOUNT, LOCK);
  if (lock.locked) return { accepted: false, retryAfterMs: lock.retryAfterMs, locked: true };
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
  return { accepted: false, retryAfterMs: Math.max(retryAfterMs, failure?.retryAfterMs || 0), locked: failure?.locked };
}
