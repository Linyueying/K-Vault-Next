// @ts-check
/**
 * 分享元信息接口 —— `GET /api/share-info?s=<slug 或文件 ID>` 或 `?b=<合集 slug>`
 *
 * `share.html` 用来渲染分享页的**唯一**数据来源。刻意保持公开（无需登录）：
 * 分享链接本身就是凭证，要求登录才能看元信息会让分享失去意义。
 *
 * 两条互斥入口：
 *   · `s` —— 单文件分享（自定义短链或文件 ID），见文件末尾的单文件分支
 *   · `b` —— 合集分享（多个文件聚合成一个链接），见 {@link respondBundle}
 *
 * 两者的状态码契约**完全一致**，`share.html` 得以共用同一套分支逻辑。
 *
 * ## 返回什么、不返回什么
 *
 * 返回文件名、大小、类型、访问状态以及可访问的 URL。单文件保留既有直链契约；
 * 合集返回作用域内的成员地址，不额外公开独立的文件键。不返回密码哈希或盐。
 *
 * ## 状态码契约（share.html 依赖它做分支）
 *
 * | 码  | 场景                        |
 * |-----|-----------------------------|
 * | 200 | 可访问 / 密码校验通过        |
 * | 401 | 需要密码（`SHARE_PASSWORD_REQUIRED`） |
 * | 403 | 密码错误（`SHARE_PASSWORD_INVALID`）  |
 * | 410 | 已过期        |
 * | 404 | 短链不存在，或该文件未开启分享 |
 * | 429 | 密码错误次数触发冷却         |
 * | 503 | D1 权威读取暂不可用           |
 *
 * 响应一律带 `Cache-Control: no-store`。带密码的 200 响应若被浏览器缓存，
 * 后续同机其他用户就能白拿。
 *
 * @module api/share-info
 */

import { bundleMemberUrl } from '../utils/bundle-member.js';
import { fileDownloadMode } from '../utils/file-delivery/metadata.js';
import { issueBundleVisitor, visitorPassword } from '../utils/bundle-visitor.js';
import { readBundleVisitorKey } from '../utils/bundle-visitor-key.js';
import { deriveIndexId, getRecordWithKey, tryReadAuthoritativeBundleMembers } from '../utils/file-record.js';
import { d1Unavailable, isD1Required } from '../utils/d1-authority.js';
import { getFileRecord, isD1Enabled } from '../utils/metadata-d1.js';
import {
  buildShareRecord,
  hasActiveShare,
  resolveSharedFile,
  sanitizeShareSlug,
} from '../utils/share-options.js';
import {
  isBundleExpired,
  listFolderMembersLive,
  readBundle,
} from '../utils/share-bundle.js';
import { checkBundlePassword, checkFilePassword } from '../utils/public-share-password.js';

/**
 * Preserve the stored flag for existing clients. Only publish an override
 * when a migrated record needs a different transfer than its flag implies.
 * @param {string} key
 * @param {import('../utils/metadata-d1.js').FileMetadata} metadata
 * @returns {{telegramChunked: boolean, downloadMode?: 'native'}}
 */
function shareDownloadFields(key, metadata) {
  const telegramChunked = metadata.telegramChunked === true;
  return telegramChunked && fileDownloadMode(key, metadata) === 'native'
    ? { telegramChunked, downloadMode: 'native' }
    : { telegramChunked };
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') return handleOptions();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);
  }

  if (!env?.img_url) {
    return jsonResponse({ error: 'SHARE_UNAVAILABLE', message: 'KV binding img_url is not configured.' }, 500);
  }

  const url = new URL(request.url);

  // ---------- 合集分支 ----------
  // `?b=<slug>` 与 `?s=<slug|fileId>` 是两条互斥的入口：`b` 专指合集，
  // `s` 保持单文件语义不变。刻意不用「先试 b 再回落 s」的猜测式解析 ——
  // 那会让一个写错的 `b` 参数静默变成对同名文件的查找，错误难以定位。
  const bundleSlug = String(url.searchParams.get('b') || '').trim();
  if (bundleSlug) {
    if (bundleSlug.length > 128) {
      return jsonResponse({ error: 'SHARE_NOT_FOUND', message: 'Invalid share identifier.' }, 404);
    }
    return await respondBundle(env, bundleSlug, url, request);
  }

  const rawValue = String(url.searchParams.get('s') || url.searchParams.get('slug') || '').trim();
  if (!rawValue) {
    return jsonResponse({ error: 'SHARE_NOT_FOUND', message: 'Missing share identifier.' }, 404);
  }
  if (rawValue.length > 128) {
    return jsonResponse({ error: 'SHARE_NOT_FOUND', message: 'Invalid share identifier.' }, 404);
  }

  try {
    // ---------- 1. 定位记录 ----------
    const { record, kvKey } = await resolveSharedFile(env, rawValue, {
      omitTelegramManifest: url.searchParams.get('s') === rawValue && sanitizeShareSlug(rawValue) === rawValue,
    });
    if (!record?.metadata) {
      return jsonResponse({ error: 'SHARE_NOT_FOUND', message: '分享链接不存在。' }, 404);
    }

    const metadata = record.metadata;

    // ---------- 2. 是否配置过分享 ----------
    if (!hasActiveShare(metadata)) {
      return jsonResponse({ error: 'SHARE_NOT_FOUND', message: '分享链接不存在。' }, 404);
    }

    // ---------- 3. 有效期 ----------
    const expiresAt = Number(metadata.shareExpiresAt) || 0;
    if (expiresAt > 0 && Date.now() > expiresAt) {
      return jsonResponse(
        {
          error: 'SHARE_EXPIRED',
          message: '分享链接已过期。',
          expiresAt,
        },
        410
      );
    }

    // ---------- 4. 密码 ----------
    // 未通过密码验证的访问者不应获得
    // 「还剩几次」这类信息。同时 401/403 都要在耗尽检查之前返回，
    // 否则「已耗尽」会变成一个无需密码即可探测的公开事实。
    const providedPassword =
      url.searchParams.get('password') || request.headers.get('X-Share-Password') || '';

    const { state: passwordState, retryAfter } = await checkFilePassword(request, kvKey, metadata, providedPassword);
    if (passwordState === 'locked') return passwordCooldownResponse(retryAfter);
    if (passwordState === 'missing') {
      return jsonResponse(
        {
          error: 'SHARE_PASSWORD_REQUIRED',
          passwordProtected: true,
        },
        401
      );
    }
    if (passwordState === 'invalid') {
      return jsonResponse(
        {
          error: 'SHARE_PASSWORD_INVALID',
          message: '访问密码不正确。',
          passwordProtected: true,
        },
        403
      );
    }

    const shareRecord = buildShareRecord(metadata, kvKey);

    // ---------- 6. 组装响应 ----------
    // fileUrl 走 `/file/<kvKey>`：kvKey 是内部标识，但它是访问文件流所必需的。
    // 这里之所以敢返回，是因为它对**已通过密码校验的访问者**才可见，
    // 而这正是分享链接持有者的权限范围。
    const fileUrl = `/file/${encodeURIComponent(kvKey)}`;

    return jsonResponse({
      success: true,
      fileName: shareRecord.fileName,
      fileSize: shareRecord.fileSize,
      fileType: shareRecord.fileType,
      fileUrl,
      ...shareDownloadFields(kvKey, metadata),
      // 展示文案：标题为空时由前端回退到真实文件名，描述为空则不渲染描述块。
      // 刻意与 fileName 分开返回 —— 分享页要能"显示标题但下载时用真名"。
      title: String(metadata.shareTitle || ''),
      description: String(metadata.shareDescription || ''),
      // 若该文件设了密码，访问者后续请求文件流必须带上，否则 file 路由会 401
      filePasswordRequired: Boolean(metadata.sharePasswordHash),
      expiresAt: expiresAt || null,
      passwordProtected: Boolean(metadata.sharePasswordHash),
      uploadTime: shareRecord.createdAt,
    });
  } catch (error) {
    if (error?.code === 'D1_UNAVAILABLE') {
      return jsonResponse({ error: error.code, message: error.message }, 503);
    }
    console.error('share-info error:', error);
    return jsonResponse({ error: 'SHARE_INFO_FAILED', message: '分享信息获取失败。' }, 500);
  }
}

/**
 * 从目录路径里取出最后一段作为展示名（`'a/b/c'` → `'c'`）。
 *
 * 根目录（空串）返回 `'根目录'`：分享页需要一个可读的默认标题，
 * 而空串会让页面出现一个没有名字的标题位。
 */
function folderDisplayName(folderPath = '') {
  const parts = String(folderPath || '').split('/').filter(Boolean);
  if (!parts.length) return '根目录';
  return parts[parts.length - 1];
}

/* ============================================================
 * 合集分支 —— `?b=<slug>`
 * ============================================================ */

/**
 * 渲染一个合集分享。
 *
 * 状态码契约与单文件分支**完全一致**（200/401/403/404/410/429/503），这样 `share.html`
 * 两种形态可以共用同一套分支逻辑，不必为合集再写一套错误处理。
 *
 * 与单文件分支的关键差异：
 *
 *   · 成员文件**逐个**返回名称/大小/类型，前端渲染成清单；
 *   · 成员无需单独开启分享；如果已有文件密码或有效期，它们仍然独立生效。
 *   · 只返回合集作用域内的地址；下载、预览及缩略图不暴露独立文件直链。
 *     每次获取字节都必须重新验证合集、当前成员及文件自身的访问条件。
 *
 * @param env - Pages 环境。
 * @param slug - 合集 slug。
 * @param url - 请求 URL（用于取密码参数）。
 * @param {Request} request - 请求对象（用于取密码头）。
 */
async function respondBundle(env, slug, url, request) {
  try {
    const authoritative = await isD1Required(env);
    if (authoritative && !isD1Enabled(env)) throw d1Unavailable();
    const bundle = await readBundle(env, slug).catch(error => {
      if (authoritative) throw d1Unavailable();
      throw error;
    });
    if (!bundle) {
      return jsonResponse({ error: 'SHARE_NOT_FOUND', message: '分享链接不存在。' }, 404);
    }

    // ---------- 1. 有效期 ----------
    if (isBundleExpired(bundle)) {
      return jsonResponse(
        { error: 'SHARE_EXPIRED', message: '分享链接已过期。', expiresAt: bundle.expiresAt },
        410
      );
    }

    // ---------- 2. 密码 ----------
    // 顺序与单文件分支一致：密码先于次数。未通过密码验证的访问者不应拿到
    // 「还剩几次」这类信息，也不该能探测出「已耗尽」这个事实。
    const providedPassword =
      url.searchParams.get('password') || visitorPassword(request,'Share');

    const { state: passwordState, retryAfter } = await checkBundlePassword(request, bundle, providedPassword);
    if (passwordState === 'locked') return passwordCooldownResponse(retryAfter);
    if (passwordState === 'missing') {
      return jsonResponse(
        { error: 'SHARE_PASSWORD_REQUIRED', passwordProtected: true, bundle: true },
        401
      );
    }
    if (passwordState === 'invalid') {
      return jsonResponse(
        {
          error: 'SHARE_PASSWORD_INVALID',
          message: '访问密码不正确。',
          passwordProtected: true,
          bundle: true,
        },
        403
      );
    }


    const visitorKey=await readBundleVisitorKey(env);
    if (bundle.passwordHash && visitorKey.kind==='public') {
      return jsonResponse({error:'BUNDLE_VISITOR_KEY_REQUIRED',message:'密码合集尚未初始化访问签名密钥，请联系分享者保存合集设置或配置 FILE_URL_SECRET。'},503);
    }

    // ---------- 4. 组装成员清单 ----------
    const files = [];
    const isFolder = bundle.type === 'folder';
    if (isFolder) {
      // 实时文件夹分享：按 folderPath 读取当前权威目录，反映目录此刻的真实内容。
      // 上传/删除文件后无需重新分享，访客刷新即见最新状态。
      const members = await listFolderMembersLive(env, bundle.folderPath, bundle.includeSubfolders,{memberHints:true});
      for (const [index, member] of members.entries()) {
        files.push({
          fileName: member.metadata.fileName || '未命名文件',
          fileSize: Number(member.metadata.fileSize) || 0,
          fileType: member.metadata.fileType || 'document',
          ...shareDownloadFields(member.name, member.metadata),
          memberPasswordRequired: Boolean(member.metadata.sharePasswordHash),
          fileUrl: await bundleMemberUrl(env,bundle,member.name,member.bundleRow ? 'd'+member.bundleRow : 'k'+index,visitorKey),
        });
      }
    } else {
      const batch = await tryReadAuthoritativeBundleMembers(env, bundle.fileIds);
      for (const [index, fileId] of bundle.fileIds.entries()) {
        try {
          // A failed batch may be recovered by individual confirmed reads.
          // Keep the selected D1 source and distinguish a real miss from a
          // temporarily unavailable member; never advertise a partial result.
          const hit = batch ? batch[index] : authoritative
            ? await getFileRecord(env, deriveIndexId(fileId), { strict: true }).catch(() => { throw d1Unavailable(); })
            : await getRecordWithKey(env, fileId, { fresh: true });
          const record = hit?.record;
          if (!record?.metadata || (hit && 'trashedAt' in hit && hit.trashedAt)) continue;
          files.push({
            fileName: record.metadata.fileName || '未命名文件',
            fileSize: Number(record.metadata.fileSize) || 0,
            fileType: record.metadata.fileType || 'document',
            ...shareDownloadFields(hit?.kvKey || fileId, record.metadata),
            memberPasswordRequired: Boolean(record.metadata.sharePasswordHash),
            fileUrl: await bundleMemberUrl(env,bundle,fileId,'s'+index,visitorKey),
          });
        } catch (error) {
          if (authoritative) throw error;
          console.warn('Failed to resolve bundle member:', error?.message || error);
        }
      }
    }

    // 成员可能在上传后被逐个删除（或实时目录当前为空）。全部失效/为空时给 404
    // 而不是返回空清单 —— 一个「零文件的分享页」没有意义，且会让人误以为页面坏了。
    if (!files.length) {
      return jsonResponse(
        {
          error: 'SHARE_NOT_FOUND',
          message: isFolder ? '该文件夹目前没有任何文件。' : '该分享中的文件已全部失效。',
          folderShare: isFolder,
        },
        404
      );
    }

    return jsonResponse({
      success: true,
      bundle: true,
      slug: bundle.slug,
      fileCount: files.length,
      // 展示文案：与单文件分支同一套字段命名，前端无需按形态分支处理
      title: String(bundle.title || ''),
      description: String(bundle.description || ''),
      // 目录分享时把目录名作为默认标题的兜底（前端在 title 为空时用它）
      folderName: isFolder ? folderDisplayName(bundle.folderPath) : '',
      // 实时目录分享时，期望成员数即当前实时数；文件快照型沿用 fileIds 长度。
      expectedCount: isFolder ? files.length : bundle.fileIds.length,
      // 透传类型，便于前端区分「文件夹实时分享」与「文件合集」。
      type: bundle.type,
      folderShare: isFolder,
      folderPath: isFolder ? bundle.folderPath : '',
      includeSubfolders: isFolder ? Boolean(bundle.includeSubfolders) : false,
      files,
      // 浏览器走路径限定的 HttpOnly 票据，不把合集密码拼进任何成员 URL。
      filePasswordRequired: false,
      expiresAt: bundle.expiresAt || null,
      passwordProtected: Boolean(bundle.passwordHash),
      createdAt: bundle.createdAt || null,
    },200,bundle.passwordHash ? {'Set-Cookie':await issueBundleVisitor(request,visitorKey,bundle)} : {});
  } catch (error) {
    if (error?.code === 'D1_UNAVAILABLE') {
      return jsonResponse({ error: error.code, message: error.message }, 503);
    }
    if(error?.code==='BUNDLE_VISITOR_KEY_UNAVAILABLE') return jsonResponse({error:error.code,message:error.message},503);
    console.error('share-info bundle error:', error);
    return jsonResponse(
      { error: 'SHARE_INFO_FAILED', message: '分享信息获取失败。' },
      500
    );
  }
}

function handleOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Share-Password, X-KVault-Share-Password',
      'Access-Control-Max-Age': '86400',
    },
  });
}

/** @param {string} retryAfter */
function passwordCooldownResponse(retryAfter) {
  return jsonResponse({
    error: 'SHARE_PASSWORD_RATE_LIMITED',
    message: '密码错误次数过多，请稍后重试。',
    passwordProtected: true,
  }, 429, { 'Retry-After': retryAfter });
}

/**
 * @param {unknown} body
 * @param {number} [status]
 * @param {Record<string,string>} [extraHeaders]
 */
function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      // 必须 no-store：带密码校验结果的响应一旦被缓存，
      // 同机其他用户不输密码也能拿到文件地址。
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}
