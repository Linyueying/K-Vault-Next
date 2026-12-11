// @ts-check
import { getClientIp } from './ratelimit.js';
import { createFailureCooldown, retryAfterSeconds } from './public-request-limits.js';
import { verifySharePassword } from './share-options.js';
import { verifyBundlePassword } from './share-bundle.js';

/** @typedef {import('./metadata-d1.js').FileMetadata} FileMetadata */

/**
 * Password-check outcome. `'ok'` | `'missing'` | `'invalid'` come from the
 * verifier; `'locked'` is added here when the failure budget is exhausted.
 *
 * @typedef {Object} PasswordCheckResult
 * @property {'ok' | 'missing' | 'invalid' | 'locked'} state
 * @property {string} [retryAfter] - Seconds to wait, present only when state is 'locked'
 */

/**
 * Bundle record carrying the share password fields.
 *
 * @typedef {Object} ShareBundle
 * @property {string} slug - Bundle slug, used as the failure-budget key
 * @property {string | null} [passwordHash]
 * @property {string | null} [passwordSalt]
 */

const passwordFailures = createFailureCooldown({
  maxFailures: 5,
  windowMs: 60_000,
  cooldownMs: 60_000,
});

/**
 * Check the password of a single shared file.
 *
 * @param {Request} request - Incoming request, used only for the client IP
 * @param {string} kvKey - Storage key of the file
 * @param {FileMetadata} metadata - KV metadata carrying `sharePasswordHash`
 * @param {string} password - Password supplied by the visitor
 * @returns {Promise<PasswordCheckResult>}
 */
export function checkFilePassword(request, kvKey, metadata, password) {
  return checkPassword(request, `file:${kvKey}`, metadata.sharePasswordHash, password,
    () => verifySharePassword(metadata, password));
}

/**
 * Check the password of a share bundle.
 *
 * @param {Request} request - Incoming request, used only for the client IP
 * @param {ShareBundle} bundle - Bundle record carrying `passwordHash`
 * @param {string} password - Password supplied by the visitor
 * @returns {Promise<PasswordCheckResult>}
 */
export function checkBundlePassword(request, bundle, password) {
  return checkPassword(request, `bundle:${bundle.slug}`, bundle.passwordHash, password,
    () => verifyBundlePassword(bundle, password));
}

/**
 * @param {Request} request
 * @param {string} shareKey - Failure-budget key, namespaced per file or bundle
 * @param {string | null | undefined} hash - Stored password hash; no hash means no password
 * @param {string} password - Password supplied by the visitor
 * @param {() => Promise<'ok' | 'missing' | 'invalid'>} verify - Hash comparison
 * @returns {Promise<PasswordCheckResult>}
 */
async function checkPassword(request, shareKey, hash, password, verify) {
  if (!hash) return { state: 'ok' };
  if (!password) return { state: 'missing' };

  // 用真实记录的键，确保短链、文件 ID 和文件直链共用同一失败计数。
  const key = `${getClientIp(request)}\0${shareKey}`;
  const retryAfter = passwordFailures.retryAfter(key);
  if (retryAfter) return { state: 'locked', retryAfter: retryAfterSeconds(retryAfter) };

  const state = await verify();
  if (state === 'ok') {
    passwordFailures.reset(key);
  } else if (state === 'invalid') {
    const delay = passwordFailures.fail(key);
    if (delay) return { state: 'locked', retryAfter: retryAfterSeconds(delay) };
  }
  return { state };
}
