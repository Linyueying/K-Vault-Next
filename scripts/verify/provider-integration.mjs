import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

/** Matrix is a coverage inventory, not a record of passing live providers. */
export const PROVIDERS = Object.freeze({
  r2: 'local R2 simulator binding',
  telegram: 'local Bot API protocol fixture',
  s3: 'local S3 protocol fixture',
  discord: null,
  huggingface: null,
  webdav: null,
  github: null,
});
export const STARTER_PROVIDERS = Object.freeze(Object.keys(PROVIDERS).filter(key => PROVIDERS[key]));
export const QA_FOLDER = 'kvault-provider-qa';
const MIME = 'application/octet-stream';
const MAX_FIXTURE = 4096;
const TOKEN_SCOPES = ['read', 'upload'];
const MAX_TOKEN_DURATION = 7 * 24 * 60 * 60 * 1000;
const QA_ORIGIN = /^https:\/\/kvault-qa-[a-z0-9]+(?:-[a-z0-9]+)*\.pages\.dev$/;
const LOCAL_ORIGIN = 'https://kvault-provider-fixture.invalid';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/** @typedef {'scheduled' | 'release'} LiveTier */
/** @typedef {{origin: string, provider: string, token: string, tier: LiveTier}} LiveOptions */
/**
 * @typedef {{origin: string, provider: string, token: string, request: typeof fetch, cleanupFixture?: boolean}} SmokeOptions
 * @typedef {{provider: string, runId: string, bytes: number, sha256: string, result: 'local-fixture-roundtrip' | 'app-roundtrip-awaiting-provider-reconciliation'}} SmokeReceipt
 * @typedef {{data?: {token?: {enabled?: boolean, scopes?: string[], expiresAt?: number, policies?: {folderPrefix?: string, allowedStorages?: string[], allowedMimeTypes?: string[], maxFileSize?: number}}}}} TokenInfo
 */

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function requireCase(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Validate all opt-ins before connecting anywhere. The dedicated Pages project
 * name + exact allowlist are tripwires; they do not prove the bindings' ownership.
 * @param {Record<string, string | undefined>} env
 * @param {LiveTier} tier
 * @param {string} provider
 * @returns {LiveOptions}
 */
export function readLiveOptions(env, tier, provider) {
  requireCase(tier === 'scheduled' || tier === 'release', 'Use scheduled or release tier.');
  requireCase(STARTER_PROVIDERS.includes(provider), 'Select r2, telegram, or s3; other rows have no automated probe.');
  requireCase(env.KVAULT_QA_PROVIDER_ACK === 'dedicated-test-bindings-confirmed', 'Verify isolation before enabling live smoke.');
  requireCase(env.KVAULT_QA_PRIOR_FIXTURES === 'accounted-for', 'Account for prior test fixtures before enabling live smoke.');
  const origin = env.KVAULT_QA_ORIGIN ?? '';
  const allow = env.KVAULT_QA_ALLOWED_ORIGIN ?? '';
  // Canonical dedicated QA project, not an arbitrary URL, preview alias, or production custom domain.
  requireCase(origin === allow && QA_ORIGIN.test(origin),
    'The origin must exactly match the allowlisted dedicated kvault-qa-*.pages.dev project.');
  const token = env.KVAULT_QA_TOKEN ?? '';
  requireCase(/^kvault_[A-Za-z0-9_-]{6,128}_[A-Za-z0-9_-]{16,256}$/.test(token), 'A dedicated QA v1 token is required.');
  return { origin, provider, token, tier };
}

/**
 * Confirm the bound deployment token is narrowly scoped *before* writing.
 * @param {unknown} result token introspection payload
 * @param {string} provider
 * @param {number} [now]
 * @returns {void}
 */
export function validateLiveToken(result, provider, now = Date.now()) {
  const token = /** @type {TokenInfo} */ (result)?.data?.token;
  const policies = token?.policies;
  requireCase(token?.enabled === true && Array.isArray(token.scopes) && token.scopes.length === TOKEN_SCOPES.length &&
    TOKEN_SCOPES.every(scope => token.scopes.includes(scope)),
  'QA token must have exactly read and upload scopes (no delete or share).');
  requireCase(Number.isSafeInteger(token.expiresAt) && token.expiresAt > now && token.expiresAt - now <= MAX_TOKEN_DURATION,
    'QA token needs an expiry within seven days.');
  requireCase(Array.isArray(policies?.allowedStorages) && policies.allowedStorages.length === 1 && policies.allowedStorages[0] === provider &&
    policies.folderPrefix === QA_FOLDER && Array.isArray(policies.allowedMimeTypes) &&
    policies.allowedMimeTypes.length === 1 && policies.allowedMimeTypes[0] === MIME &&
    Number.isInteger(policies.maxFileSize) && policies.maxFileSize >= 128 && policies.maxFileSize <= MAX_FIXTURE,
  'QA token must restrict the provider, fixture folder, binary MIME, and maximum size.');
}

/**
 * Read a bounded response without printing raw response bodies or URLs.
 * @param {Response} response
 * @param {number} max
 */
async function readBounded(response, max) {
  const chunks = [];
  const reader = response.body?.getReader();
  let size = 0;
  if (!reader) return Buffer.alloc(0);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, size);
      size += chunk.value.byteLength;
      requireCase(size <= max, 'Response exceeded fixture size budget.');
      chunks.push(chunk.value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* consume only this response */ }
    reader.releaseLock();
  }
}

/**
 * Only the dedicated origin receives the v1 token; redirects are always manual
 * and errors do not print response contents. No automatic retry of a write.
 * @param {string} origin
 * @param {string} token
 * @param {typeof fetch} request
 */
function client(origin, token, request) {
  return async (path, options = {}) => {
    const target = new URL(path, origin);
    requireCase(target.origin === origin && /^\/api\/v1\//.test(target.pathname), 'Unexpected API target.');
    const response = await request(target.href, {
      ...options,
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
      headers: { ...options.headers, Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error('Unexpected redirect; credentials were not forwarded.');
    }
    return response;
  };
}

async function apiJson(call, path, options = {}, status = 200) {
  const response = await call(path, options);
  if (response.status !== status) {
    await response.body?.cancel();
    throw new Error(`Unexpected API status: ${response.status}.`);
  }
  return JSON.parse((await readBounded(response, 64 * 1024)).toString('utf8'));
}

function checkReceipt(receipt, provider, name, size) {
  const file = receipt?.file;
  requireCase(receipt?.success === true && !receipt.deduplicated && file?.storage === provider &&
    file.name === name && file.size === size && typeof file.id === 'string' &&
    file.id.length > 0 && file.id.length < 2048 &&
    !/[\u0000-\u001f\u007f]/u.test(file.id), 'Upload receipt does not match the new fixture.');
  return '/api/v1/file/' + encodeURIComponent(file.id);
}

/**
 * One ≤4 KiB write at most, then verify the API index and read back SHA and
 * byte count through the authenticated file endpoint. Only disposable local
 * fixtures perform automatic cleanup. Live mode returns awaiting reconciliation.
 * @param {SmokeOptions} options
 * @returns {Promise<SmokeReceipt>}
 */
export async function runProviderSmoke({ origin, provider, token, request, cleanupFixture = false }) {
  requireCase(STARTER_PROVIDERS.includes(provider), 'Provider has no implemented smoke path.');
  requireCase(!cleanupFixture || origin === LOCAL_ORIGIN, 'Automatic cleanup is local-fixture only.');
  requireCase(origin === LOCAL_ORIGIN || QA_ORIGIN.test(origin), 'A dedicated QA origin is required.');
  const call = client(origin, token, request);
  const runId = randomUUID();
  const name = `kvault-qa-${runId}.bin`;
  const bytes = Buffer.from(`K-Vault isolated provider fixture ${runId}\n`);
  let phase = 'preflight';
  try {
    const capabilities = await apiJson(call, '/api/v1/capabilities');
    requireCase(capabilities?.data?.storages?.includes(provider), 'Target backend was not advertised; no write attempted.');
    const me = await apiJson(call, '/api/v1/me');
    if (!cleanupFixture) validateLiveToken(me, provider);
    const form = new FormData();
    form.set('file', new Blob([bytes], { type: MIME }), name);
    form.set('storage', provider);
    form.set('folderPath', QA_FOLDER + '/' + runId);
    phase = 'upload';
    const receipt = await apiJson(call, '/api/v1/upload', { method: 'POST', body: form });
    const filePath = checkReceipt(receipt, provider, name, bytes.length);
    phase = 'ownership-check';
    const folder = QA_FOLDER + '/' + runId;
    const list = await apiJson(call, '/api/v1/files?limit=5&folderPath=' + encodeURIComponent(folder));
    const file = list?.files?.find(item => item.id === receipt.file.id);
    requireCase(list?.files?.length === 1 && file?.name === name && file.storage === provider &&
      file.size === bytes.length && file.folderPath === folder,
    'Recorded fixture identity does not match; no cleanup attempted.');
    phase = 'readback';
    const response = await call(filePath, { headers: { Accept: MIME } });
    requireCase(response.status === 200, `Unexpected download status: ${response.status}.`);
    const downloaded = await readBounded(response, bytes.length);
    const digest = sha(bytes);
    requireCase(downloaded.length === bytes.length && sha(downloaded) === digest, 'Download bytes or SHA-256 differ.');
    if (cleanupFixture) {
      phase = 'cleanup';
      const deletion = await apiJson(call, filePath, { method: 'DELETE' });
      requireCase(deletion.deleted === true && deletion.fileId === receipt.file.id && deletion.deletion === 'complete' &&
        deletion.payloadOutcome === 'confirmed', 'Local physical deletion was not confirmed by the API.');
      if (provider === 'telegram') {
        requireCase(deletion.telegramCleanup?.confirmed === 1 && deletion.telegramCleanup.unconfirmed === 0 &&
          !deletion.telegramCleanup.incomplete, 'Local Bot API message cleanup was not confirmed.');
      }
      const absent = await call(filePath, { headers: { Accept: MIME } });
      requireCase(absent.status === 404, 'Local fixture remained readable after cleanup.');
    }
    return {
      provider, runId, bytes: downloaded.length, sha256: digest,
      result: cleanupFixture ? 'local-fixture-roundtrip' : 'app-roundtrip-awaiting-provider-reconciliation',
    };
  } catch (error) {
    // Preserve a non-secret test name for reconciliation but never print raw
    // upstream errors, IDs, tokens or provider URLs. Unknown upload is not retried.
    const context = phase === 'preflight' ? 'no-write' : 'reconcile-before-retry';
    const message = error instanceof Error && /^Unexpected API status: [0-9]{3}\.$/.test(error.message)
      ? ' ' + error.message : '';
    throw new Error(`Provider smoke stopped in ${phase} (${context}, fixture ${name}).${message}`, { cause: error });
  }
}

async function main() {
  try {
    const { values } = parseArgs({ options: { tier: { type: 'string' }, provider: { type: 'string' } } });
    const options = readLiveOptions(process.env, values.tier, values.provider);
    const receipt = await runProviderSmoke({ ...options, request: fetch });
    console.log(JSON.stringify({ tier: options.tier, ...receipt }));
  } catch (error) {
    // Do not print stack, nested causes, request configuration, or argv values.
    const message = error instanceof Error ? error.message : '';
    console.error(/^(Use scheduled|Select r2|Verify isolation|Account for prior|The origin must|A dedicated QA|Provider smoke stopped)/.test(message)
      ? message : 'Invalid or failed provider smoke request.');
    process.exitCode = 1;
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
