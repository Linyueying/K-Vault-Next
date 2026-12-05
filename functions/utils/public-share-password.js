import { getClientIp } from './ratelimit.js';
import { createFailureCooldown, retryAfterSeconds } from './public-request-limits.js';
import { verifySharePassword } from './share-options.js';
import { verifyBundlePassword } from './share-bundle.js';

const passwordFailures = createFailureCooldown({
  maxFailures: 5,
  windowMs: 60_000,
  cooldownMs: 60_000,
});

export function checkFilePassword(request, kvKey, metadata, password) {
  return checkPassword(request, `file:${kvKey}`, metadata.sharePasswordHash, password,
    () => verifySharePassword(metadata, password));
}

export function checkBundlePassword(request, bundle, password) {
  return checkPassword(request, `bundle:${bundle.slug}`, bundle.passwordHash, password,
    () => verifyBundlePassword(bundle, password));
}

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
