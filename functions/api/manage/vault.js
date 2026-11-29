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
const RECENT_AUTH_MS = 10 * 60 * 1000;

function requestError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function requireSameOrigin(request) {
  const origin = request.headers.get('Origin');
  if ((origin && origin !== new URL(request.url).origin) ||
      ['cross-site', 'same-site'].includes(request.headers.get('Sec-Fetch-Site'))) {
    throw requestError(403, 'VAULT_ORIGIN', '请求来源无效。');
  }
}

function requireRecentAuth(context) {
  const auth = context.data?.manageAuth;
  if (auth?.reason === 'basic-auth') return;
  const age = Date.now() - Number(auth?.createdAt);
  if (auth?.reason !== 'session' || !(age >= 0 && age <= RECENT_AUTH_MS)) {
    throw requestError(403, 'VAULT_REAUTH', '请重新登录站点，再确认此操作。');
  }
}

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

function apiFailure(error) {
  const status = Number(error?.status) || 500;
  return jsonResponse({
    ok: false, code: error?.code || 'VAULT_REQUEST_FAILED',
    error: status >= 500 && status !== 503 ? '密码库请求失败。' : (error?.message || '密码库请求失败。'),
  }, status);
}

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

export async function onRequestPut(context) {
  const { request, env } = context;

  try {
    const body = await readMutation(context);
    if (body.recreate === true) {
      if (body.confirm !== 'recreate') throw requestError(400, 'VAULT_CONFIRM', '请明确确认重建。');
      requireRecentAuth(context);
    }
    const result = await putVaultRecord(env, {
      vaultKey: DEFAULT_VAULT_KEY,
      envelope: body?.envelope,
      expectedRevision: body?.expectedRevision ?? 0,
      deviceId: body?.deviceId || '',
      recreate: body?.recreate === true,
    });

    if (result.conflict) {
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

    console.info("vault_write", { revision: result.revision, recreate: body.recreate === true });
    return jsonResponse({ ok: true, ...result }, 200);
  } catch (error) {
    return apiFailure(error);
  }
}

export async function onRequestDelete(context) {
  try {
    const body = await readMutation(context);
    if (body.confirm !== 'delete') throw requestError(400, 'VAULT_CONFIRM', '请明确确认删除。');
    requireRecentAuth(context);
    const result = await deleteVaultRecord(context.env, { expectedRevision: body.expectedRevision });
    if (result.deleted) console.info("vault_delete", { revision: body.expectedRevision + 1 });
    return jsonResponse(result.deleted ? { ok: true, deleted: true } :
      { ok: false, code: 'VAULT_CONFLICT', error: '云端版本已变化。' }, result.deleted ? 200 : 409);
  } catch (error) {
    return apiFailure(error);
  }
}

export function onRequestOptions() {
  return jsonResponse({ ok: false, code: 'VAULT_METHOD' }, 405);
}
