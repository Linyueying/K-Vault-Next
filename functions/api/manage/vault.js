// @ts-check
import { hasStepUp } from '../../utils/step-up.js';
/**
 * 密码库专用同步接口（继承 `/api/manage/**` fail-closed 管理员会话鉴权）。
 *
 * 端点契约：
 *   GET    /api/manage/vault[?metaOnly=1]  → 读取云端密文信封及当前版本号 revision
 *   PUT    /api/manage/vault               → 带乐观锁（expectedRevision）原子写入；版本冲突返回 409 + 服务端最新信封
 *   DELETE /api/manage/vault               → 删除云端密码库记录
 *
 * 所有响应均带 `Cache-Control: no-store`，避免浏览器或边缘缓存返回陈旧版本号。
 *
 * @module api/manage/vault
 */
import {
  DEFAULT_VAULT_KEY,
  MAX_VAULT_BYTES,
  deleteVaultRecord,
  getVaultRecord,
  putVaultRecord,
} from '../../utils/vault-store.js';

/**
 * PUT / DELETE 的请求体（readMutation 校验后的形状；expectedRevision 一定是安全整数）。
 * @typedef {object} VaultMutationBody
 * @property {number} expectedRevision
 * @property {unknown} [envelope]
 * @property {string} [deviceId]
 * @property {boolean} [recreate]
 * @property {string} [confirm]
 */

/**
 * @param {object} body
 * @param {number} [status]
 * @returns {Response}
 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

import { fixedWindowRateLimit } from '../../utils/ratelimit.js';

const MAX_REQUEST_BYTES = MAX_VAULT_BYTES + 16 * 1024;

/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @returns {Error & {status: number, code: string}}
 */
function requestError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * @param {Request} request
 * @returns {void}
 */
function requireSameOrigin(request) {
  const origin = request.headers.get('Origin');
  if ((origin && origin !== new URL(request.url).origin) ||
      ['cross-site', 'same-site'].includes(request.headers.get('Sec-Fetch-Site'))) {
    throw requestError(403, 'VAULT_ORIGIN', '请求来源无效。');
  }
}

/**
 * @param {any} context - Pages Function 上下文
 * @param {string} action
 * @param {number} revision
 * @returns {Promise<void>}
 */
async function requireVaultStepUp(context, action, revision) {
  if (!await hasStepUp(context, 'vault:' + action + ':' + revision)) {
    throw requestError(403, 'VAULT_REAUTH', '请先完成二次认证。');
  }
}

/**
 * 读并校验写操作的请求体（同源 + JSON + 限流 + 体积上限 + 版本号）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<VaultMutationBody>}
 */
async function readMutation(context) {
  const { request, env } = context;
  requireSameOrigin(request);
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw requestError(415, 'VAULT_MEDIA_TYPE', '请求须使用 JSON。');
  }
  if (context.data?.manageAuth) {
    const result = await fixedWindowRateLimit({
      env, key: context.data.manageAuth.user || 'admin', namespace: 'vault-write', windowMs: 60_000, max: 60,
    });
    if (!result.allowed) throw requestError(429, 'VAULT_RATE_LIMIT', '写入过于频繁，请稍后重试。');
  }
  if (Number(request.headers.get('Content-Length')) > MAX_REQUEST_BYTES) {
    throw requestError(413, 'VAULT_BODY_LIMIT', '请求体超出上限。');
  }
  const reader = request.body?.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  /** @type {string[]} */
  const chunks = [];
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REQUEST_BYTES) throw requestError(413, 'VAULT_BODY_LIMIT', '请求体超出上限。');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    const body = JSON.parse(chunks.join('') + decoder.decode());
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 ||
        body.expectedRevision >= Number.MAX_SAFE_INTEGER) {
      throw requestError(400, 'VAULT_REVISION', '版本号无效。');
    }
    return body;
  } catch (error) {
    await reader?.cancel().catch(() => {});
    if (error?.status) throw error;
    throw requestError(400, 'VAULT_JSON', '请求体必须是有效的 JSON。');
  }
}

/**
 * @param {any} error
 * @returns {Response}
 */
function apiFailure(error) {
  const status = Number(error?.status) || 500;
  return jsonResponse({
    ok: false, code: error?.code || 'VAULT_REQUEST_FAILED',
    error: status >= 500 && status !== 503 ? '密码库请求失败。' : (error?.message || '密码库请求失败。'),
  }, status);
}

/**
 * GET /api/manage/vault[?metaOnly=1] —— 读取云端密文信封及当前版本号。
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  try {
    requireSameOrigin(request);
    const url = new URL(request.url);
    const metaOnly = url.searchParams.get('metaOnly') === '1' || url.searchParams.get('metaOnly') === 'true';
    const record = await getVaultRecord(env, { vaultKey: DEFAULT_VAULT_KEY, metaOnly });
    return jsonResponse({ ok: true, ...record, writable: Boolean(env.DB?.prepare), envelopeVersion: 2 }, 200);
  } catch (error) {
    return apiFailure(error);
  }
}

/**
 * PUT /api/manage/vault —— 带乐观锁原子写入；版本冲突返回 409 + 服务端最新信封。
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPut(context) {
  const { request, env } = context;

  try {
    const body = await readMutation(context);
    if (body.recreate === true) {
      if (body.confirm !== 'recreate') throw requestError(400, 'VAULT_CONFIRM', '请明确确认重建。');
      await requireVaultStepUp(context, 'recreate', body.expectedRevision);
    }
    // vault-store.js 尚未注解：tsc 从解构推断 putVaultRecord 的参数类型时
    // 会丢掉无默认值的 envelope 字段。先抽成带真实形状的变量再传（调用点不变）。
    /** @type {{vaultKey: string, envelope: unknown, expectedRevision: number, deviceId: string, recreate: boolean}} */
    const putOptions = {
      vaultKey: DEFAULT_VAULT_KEY,
      envelope: body?.envelope,
      expectedRevision: body?.expectedRevision ?? 0,
      deviceId: body?.deviceId || '',
      recreate: body?.recreate === true,
    };
    const result = await putVaultRecord(env, putOptions);

    // conflict 是 true 字面量联合；strictNullChecks 关时真值判断不收窄 else 分支，
    // 后面要读 result.revision，须用 === true 显式比较（第 9 批做法）。行为等价：
    // conflict 只可能是 true 或 undefined。
    if (result.conflict === true) {
      return jsonResponse(
        {
          ok: false,
          code: 'VAULT_CONFLICT',
          error: '云端密码库已有更新版本，请合并后重试。',
          ...(result.current || {}),
        },
        409
      );
    }

    // 冲突分支已提前返回；按 putVaultRecord 的运行契约（见 vault-store.js 上方注释），
    // 剩下的必是成功写入形状。但 vault-store.js 未注解，推断的联合类型把
    // conflict 拓宽成 boolean，=== true 无法收窄，须在此处转换。
    console.info("vault_write", { revision: /** @type {any} */ (result).revision, recreate: body.recreate === true });
    return jsonResponse({ ok: true, ...result }, 200);
  } catch (error) {
    return apiFailure(error);
  }
}

/**
 * DELETE /api/manage/vault —— 删除云端密码库记录。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestDelete(context) {
  try {
    const body = await readMutation(context);
    if (body.confirm !== 'delete') throw requestError(400, 'VAULT_CONFIRM', '请明确确认删除。');
    await requireVaultStepUp(context, 'delete', body.expectedRevision);
    // 同上：deleteVaultRecord 的推断参数类型丢掉了无默认值的 expectedRevision，
    // 且是全可选弱类型，须至少带一个公共属性。显式传 vaultKey：
    // 与被调函数内部的默认值 DEFAULT_VAULT_KEY 完全相同，行为等价。
    /** @type {{vaultKey: string, expectedRevision: number}} */
    const deleteOptions = {
      vaultKey: DEFAULT_VAULT_KEY,
      expectedRevision: body.expectedRevision
    };
    const result = await deleteVaultRecord(context.env, deleteOptions);
    if (result.deleted) console.info("vault_delete", { revision: body.expectedRevision + 1 });
    return jsonResponse(result.deleted ? { ok: true, deleted: true } :
      { ok: false, code: 'VAULT_CONFLICT', error: '云端版本已变化。' }, result.deleted ? 200 : 409);
  } catch (error) {
    return apiFailure(error);
  }
}

/**
 * @returns {Response}
 */
export function onRequestOptions() {
  return jsonResponse({ ok: false, code: 'VAULT_METHOD' }, 405);
}
