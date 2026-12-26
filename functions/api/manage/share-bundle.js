// @ts-check
/**
 * 合集分享写入接口 —— `POST /api/manage/share-bundle`
 *
 * 与 `share/[id].js`（单文件分享）平行的一套写入口，一次性管理**一个合集**。
 * 由 `action` 决定行为：
 *
 *   · `create` —— 建立合集：把一组文件聚合成一个 `/s/:slug` 分享链接
 *   · `update` —— 修改合集的参数 / 成员（未提及的字段保持原值）
 *   · `revoke` —— 彻底取消：删除合集与 slug 索引
 *
 * ## 为什么是独立接口而不是扩展 `share/[id].js`
 *
 * 单文件分享的路径参数 `:id` 天然限定了"一个文件"。合集的成员是数组，
 * 塞进同一条路由会让 `:id` 语义在两种形态间摆动。更重要的是**写目标不同**：
 * 单文件分享写进文件自己的 KV metadata，合集写进独立的 `bundle:<slug>`。
 * 分成两个端点，两边各自的校验、错误码与回滚逻辑都能保持简单直白。
 *
 * ## 「部分成功」语义
 *
 * 成员文件里可能有已被删除的。这里**不**让整批失败：能解析的文件照常进合集，
 * 解析不到的通过 `missing[]` 明确回报，前端汇总展示。
 *
 * 之所以不做静默丢弃：用户选了 10 个文件、其中 1 个刚好被删，如果接口默默
 * 建出 9 个文件的合集并返回 200，用户会以为 10 个都成功了 —— 这种"看起来
 * 成功"的失败比直接报错危险得多。
 *
 * ## 鉴权
 *
 * 位于 `/api/manage/**` 之下，`_middleware.js` 已完成管理员鉴权
 * （Cookie session 或 Basic Auth），且未配置 BASIC_USER/BASIC_PASS 时
 * fail-closed。此处不重复鉴权。
 *
 * @module api/manage/share-bundle
 */

import {
  BUNDLE_TYPE_FILES,
  BUNDLE_TYPE_FOLDER,
  MAX_BUNDLE_FILES,
  buildBundlePasswordFields,
  buildBundleSlug,
  deleteBundle,
  isBundleSlugAvailable,
  listFolderMembersLive,
  parseBundleOptions,
  readBundle,
  readBundleFileIds,
  resolveBundleFileIds,
  writeBundle,
} from '../../utils/share-bundle.js';
import { listAllKeys, shouldIncludeKey, normalizeKey, normalizeFolderPath } from '../../utils/file-list.js';
import { handleApiPreflight } from '../../utils/cors.js';
import { listAuthoritativeFolderSnapshotKeys } from '../../utils/file-record.js';
import { hasD1Binding } from '../../utils/d1-authority.js';
import { ensureBundleVisitorKey } from '../../utils/bundle-visitor-key.js';

const VALID_ACTIONS = new Set(['create', 'update', 'revoke']);

/** 自动生成短链时的最大重试次数。 */
const SLUG_ATTEMPTS = 5;

/**
 * 取一个尚未被占用的合集短链。
 *
 * `buildBundleSlug()` 只有 4 位时间戳 + 4 位随机，单次碰撞概率虽低但
 * 不能忽略（合集与文件短链共用一个命名空间）。这里重试有限次，
 * 而不是无限循环 —— 真的连续撞上说明命名空间接近饱和，
 * 此时应快速失败让调用方稍后重试，而不是把请求挂住。
 *
 * @param env - Pages 环境。
 * @returns 可用短链；连续 {@link SLUG_ATTEMPTS} 次都撞则返回空串。
 */
async function pickAvailableBundleSlug(env) {
  for (let i = 0; i < SLUG_ATTEMPTS; i += 1) {
    const candidate = buildBundleSlug();
    if (candidate && (await isBundleSlugAvailable(env, candidate))) return candidate;
  }
  return '';
}

export async function onRequest(context) {
  const { request, env } = context;

  // 走统一白名单：管理接口不该对任意来源开放跨域预检
  if (request.method === 'OPTIONS') return handleApiPreflight(request, env);
  if (request.method !== 'POST') {
    return jsonResponse({ success: false, error: 'Method not allowed. Use POST.' }, 405);
  }
  if (!env?.img_url) {
    return jsonResponse({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON body.' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ success: false, error: 'Request body must be a JSON object.' }, 400);
  }

  const action = String(body.action || 'create').trim().toLowerCase();
  if (!VALID_ACTIONS.has(action)) {
    return jsonResponse(
      { success: false, error: `Unknown action "${action}". Expected create, update or revoke.` },
      400
    );
  }

  try {
    if (action === 'revoke') return await handleRevoke(env, body);
    return await handleWrite(env, body, action);
  } catch (error) {
    if(error?.code==='SHARE_CHANGED'||error?.code==='SLUG_CONFLICT') {
      return jsonResponse({success:false,error:error.code,message:error.message},409);
    }
    if(error?.code==='D1_UNAVAILABLE') return jsonResponse({success:false,error:error.code,message:'合集操作未确认，请刷新分享列表核对后再操作。'},503);
    if(error?.code==='BUNDLE_VISITOR_KEY_UNAVAILABLE') return jsonResponse({success:false,error:error.code,message:error.message},503);
    console.error('Share bundle error:', error);
    return jsonResponse({ success: false, error: error?.message || 'Unknown error' }, 500);
  }
}

/* ============================================================
 * revoke
 * ============================================================ */

/**
 * @param env
 * @param {Record<string,unknown>} body - Field values remain untrusted until parsed by the handler.
 */
async function handleRevoke(env, body) {
  const slug = String(body.slug || '').trim().toLowerCase();
  if (!slug) {
    return jsonResponse({ success: false, error: 'Missing slug.' }, 400);
  }

  const existing = await readBundle(env, slug);
  if (!existing) {
    return jsonResponse({ success: false, error: `Bundle not found: ${slug}` }, 404);
  }

  await deleteBundle(env, slug, {expectedGeneration:existing.mutationGeneration});

  return jsonResponse({
    success: true,
    action: 'revoke',
    slug,
    active: false,
    revoked: true,
  });
}

/* ============================================================
 * create / update
 * ============================================================ */

/**
 * @param env
 * @param {Record<string,unknown>} body
 * @param {string} action - Validated by the dispatcher before choosing create/update.
 */
async function handleWrite(env, body, action) {
  const isUpdate = action === 'update';

  // ---------- 1. 定位目标合集（update 必需） ----------
  let current = null;
  if (isUpdate) {
    const slug = String(body.slug || '').trim().toLowerCase();
    if (!slug) return jsonResponse({ success: false, error: 'Missing slug for update.' }, 400);
    current = await readBundle(env, slug);
    if (!current) {
      return jsonResponse({ success: false, error: `Bundle not found: ${slug}` }, 404);
    }
  }

  // ---------- 2. 解析参数 ----------
  const { errors, options } = parseBundleOptions(body);
  if (errors.length) {
    return jsonResponse({ success: false, error: 'VALIDATION_FAILED', messages: errors }, 400);
  }

  // ---------- 3. 成员文件 ----------
  // 三种来源（优先级从高到低）：
  //   a) update 且未传 fileIds / folderPath → 沿用现有成员，实现"只改参数不动成员"；
  //   b) 显式 fileIds → 逐个校验，失效文件进 missing（部分成功语义）；
  //   c) folderPath（且无 fileIds）→ 分享整个目录：服务端按 folderPath 批量解析成员（新增）。
  //
  // 来源 (c) 的意义：目录下的文件可能远多于前端已加载的列表，让前端先拉全再回传
  // fileIds 既不可靠（分页/截断）也无必要 —— 由服务端按当前权威数据源解析。
  const rawFileIds = readBundleFileIds(body);
  const folderSource = Object.prototype.hasOwnProperty.call(body, 'folderPath')
    ? normalizeFolderPath(String(body.folderPath ?? ''))
    : null;
  const wantsMemberChange = rawFileIds.length > 0 || folderSource !== null;

  if (!isUpdate && !wantsMemberChange) {
    return jsonResponse(
      { success: false, error: 'VALIDATION_FAILED', messages: ['请至少选择一个文件或目录。'] },
      400
    );
  }

  if (rawFileIds.length > MAX_BUNDLE_FILES) {
    return jsonResponse(
      {
        success: false,
        error: 'VALIDATION_FAILED',
        messages: [`单个合集最多包含 ${MAX_BUNDLE_FILES} 个文件。`],
      },
      400
    );
  }

  let fileIds = current?.fileIds || [];
  let missing = [];
  // 目录来源时记录扫描到的成员总数与是否触顶（用于回传给前端汇总）。
  let scanned = 0;
  let capped = false;
  // 合集类型与目录上下文：目录分享默认走「实时文件夹分享」（type:'folder'），
  // 不快照 fileIds、只记 folderPath，由 share-info 按目录实时列举。
  // 快照模式（type:'files'）仅当显式 live:false 时保留（向后兼容旧行为）。
  let bundleType = current?.type || BUNDLE_TYPE_FILES;
  let folderPathValue = current?.folderPath || '';
  let includeSubfoldersValue = Boolean(current?.includeSubfolders);

  if (wantsMemberChange) {
    if (folderSource !== null) {
      // 目录来源：服务端按 folderPath 解析成员。
      includeSubfoldersValue = body.includeSubfolders === true;
      const live = body.live !== false;
      if (live) {
        // 实时文件夹分享：只记录目录路径，不快照成员。
        // 空目录也允许分享——成员后续上传即实时出现。
        bundleType = BUNDLE_TYPE_FOLDER;
        folderPathValue = folderSource;
        fileIds = [];
        missing = [];
        scanned = 0;
        capped = false;
      } else {
        // 普通已入场请求以实际 DB 绑定选择固定成员，不随兼容标记读取变化。
        // 未绑定且尚未接管的历史直接工具保留旧 KV 视图。
        bundleType = BUNDLE_TYPE_FILES;
        folderPathValue = '';
        let snapshot;
        try {
          snapshot = await listAuthoritativeFolderSnapshotKeys(
            env, folderSource, includeSubfoldersValue, MAX_BUNDLE_FILES,
            { requireD1: hasD1Binding(env) }
          );
        } catch (error) {
          if (error?.code !== 'D1_UNAVAILABLE') throw error;
          return jsonResponse({ success: false, error: error.code, message: error.message }, 503);
        }
        if (snapshot) {
          scanned = snapshot.total;
          fileIds = snapshot.fileIds;
        } else {
          const all = await listAllKeys(env);
          const matched = all
            .filter(shouldIncludeKey)
            .map(normalizeKey)
            .filter((entry) => {
              const fp = entry.metadata.folderPath || '';
              if (folderSource === '') {
                return includeSubfoldersValue ? true : fp === '';
              }
              return includeSubfoldersValue
                ? fp === folderSource || fp.startsWith(`${folderSource}/`)
                : fp === folderSource;
            });
          scanned = matched.length;
          fileIds = matched.map((entry) => String(entry.name));
        }
        if (scanned === 0) {
          return jsonResponse(
            {
              success: false,
              error: 'VALIDATION_FAILED',
              messages: ['该目录为空或不存在任何文件，无法分享。'],
            },
            400
          );
        }
        if (scanned > MAX_BUNDLE_FILES) {
          return jsonResponse(
            {
              success: false,
              error: 'VALIDATION_FAILED',
              messages: [`该目录包含 ${scanned} 个文件，超过单合集上限（${MAX_BUNDLE_FILES}）。请缩小范围或使用多选分享。`],
            },
            400
          );
        }
        missing = [];
      }
    } else {
      const { resolved, missing: missingIds } = await resolveBundleFileIds(env, rawFileIds);
      missing = missingIds;
      bundleType = BUNDLE_TYPE_FILES;
      folderPathValue = '';

      if (!resolved.length) {
        // 一个都没解析到：明确失败，而不是建出一个空合集。
        return jsonResponse(
          {
            success: false,
            error: 'NO_VALID_FILES',
            message: '所选文件都不可用，请刷新列表后重试。',
            missing,
          },
          404
        );
      }
      fileIds = resolved.map((item) => String(item.kvKey));
    }
  }

  // 实时文件夹分享允许 fileIds 为空（成员按目录实时列举），其余情况仍需至少一个文件。
  if (bundleType !== BUNDLE_TYPE_FOLDER && !fileIds.length) {
    return jsonResponse(
      { success: false, error: 'VALIDATION_FAILED', messages: ['合集至少需要一个文件。'] },
      400
    );
  }

  // ---------- 4. 短链 ----------
  // 没指定就自动生成：合集短链可以由用户自定义（与单文件分享一致），
  // 但也可以留空交给服务端 —— 这是正常路径而非错误。
  // 生成后必须查重 —— 与文件短链共用命名空间，随机值可能撞上。
  let slug;
  if (isUpdate) {
    // ⚠️ update 时 `body.slug` 用于**定位**合集，改名要用 `newSlug`。
    // 两者必须分开：如果拿新短链当定位条件，服务端会去读一个还不存在的
    // 合集，返回 404 —— 用户看到的是"短链不存在"，而真实原因只是字段复用。
    // `options.slug` 是旧前端的用法（未传 newSlug 时仍兼容）。
    const rename = Object.prototype.hasOwnProperty.call(body, 'newSlug')
      ? String(body.newSlug ?? '').trim().toLowerCase()
      : Object.prototype.hasOwnProperty.call(options, 'slug') ? options.slug : '';
    slug = rename && rename !== current.slug ? rename : current.slug;
  } else if (options.slug) {
    slug = options.slug;
  } else {
    slug = await pickAvailableBundleSlug(env);
  }

  if (!slug) {
    return jsonResponse(
      {
        success: false,
        error: 'SLUG_UNAVAILABLE',
        message: '暂时无法分配短链标识，请稍后重试。',
      },
      503
    );
  }

  if (slug !== (current?.slug || '')) {
    const available = await isBundleSlugAvailable(env, slug, {
      excludeBundleSlug: current?.slug || '',
    });
    if (!available) {
      return jsonResponse(
        {
          success: false,
          error: 'SLUG_CONFLICT',
          message: `短链标识 "${slug}" 已被其他分享占用。`,
          slug,
        },
        409
      );
    }
  }

  // ---------- 5. 组装并写入 ----------
  const expiresIn = Object.prototype.hasOwnProperty.call(options, 'expiresIn')
    ? options.expiresIn
    : null;

  const nextBundle = {
    slug,
    type: bundleType,
    fileIds,
    folderPath: folderPathValue,
    includeSubfolders: includeSubfoldersValue,
    createdAt: current?.createdAt || Date.now(),
    // 未提及则沿用现值；显式 0 表示清除。
    expiresAt:
      expiresIn === null
        ? current?.expiresAt || 0
        : expiresIn > 0
          ? Date.now() + expiresIn * 1000
          : 0,
    passwordSalt: current?.passwordSalt || '',
    passwordHash: current?.passwordHash || '',
    // 展示文案：出现即覆盖（空串 = 清除并回退默认标题），未提及则沿用现值。
    title: Object.prototype.hasOwnProperty.call(options, 'title')
      ? options.title
      : String(current?.title || current?.label || ''),
    description: Object.prototype.hasOwnProperty.call(options, 'description')
      ? options.description
      : String(current?.description || ''),
  };

  if (Object.prototype.hasOwnProperty.call(options, 'password')) {
    if (options.password) {
      const fields = await buildBundlePasswordFields(options.password);
      nextBundle.passwordSalt = fields.passwordSalt;
      nextBundle.passwordHash = fields.passwordHash;
    } else {
      // 空串 = 清除密码，与 share/[id].js 的语义一致。
      nextBundle.passwordSalt = '';
      nextBundle.passwordHash = '';
    }
  }

  // Only this authorized, fully validated create/update can initialize the
  // dedicated key. Public requests and revocation remain read-only for it.
  await ensureBundleVisitorKey(env);
  let saved;
  try {
    // The old documented newSlug behavior is an alias copy, not an atomic
    // rename. It must still refer to the current source generation.
    /** @type {import('../../utils/bundle-store.js').BundleMutation} */
    const plan=isUpdate ? {mode:slug===current.slug ? 'update' : 'copy',sourceSlug:current.slug,expectedGeneration:current.mutationGeneration} : {mode:'create'};
    saved = await writeBundle(env, nextBundle, plan);
  } catch (error) {
    if (error?.code !== 'D1_UNAVAILABLE') throw error;
    // The transaction may have committed even if its receipt was lost.
    // Do not generate another slug, replay the write or compensate by deletion.
    return jsonResponse({
      success: false,
      error: 'D1_UNAVAILABLE',
      message: '合集写入结果未确认，请刷新分享列表核对短链后再操作。',
      slug,
    }, 503);
  }

  // 实时文件夹分享的成员数按目录实时统计（而非写死在 fileIds 里）。
  const liveFileCount =
    bundleType === BUNDLE_TYPE_FOLDER
      ? (await listFolderMembersLive(env, folderPathValue, includeSubfoldersValue)).length
      : saved.fileIds.length;

  return jsonResponse({
    success: true,
    action,
    slug: saved.slug,
    sharePath: `/s/${encodeURIComponent(saved.slug)}`,
    fileIds: saved.fileIds,
    fileCount: liveFileCount,
    type: saved.type,
    // 文件夹实时分享标记：前端据此提示"分享后目录内容会实时同步"。
    folder: bundleType === BUNDLE_TYPE_FOLDER,
    folderPath: folderPathValue,
    live: bundleType === BUNDLE_TYPE_FOLDER,
    // 逐项结果：前端据此汇总展示
    accepted: fileIds.length,
    rejected: missing.length,
    missing,
    // 目录来源时回传扫描总数，便于前端区分"目录本身有 N 个文件"与"合集收录了 M 个"。
    scanned: scanned || liveFileCount,
    capped: capped,
    expiresAt: saved.expiresAt || null,
    passwordProtected: Boolean(saved.passwordHash),
    createdAt: saved.createdAt || null,
    // 展示文案：创建结果面板要原样回显，让用户确认"我填的就是这个"
    title: String(saved.title || ''),
    description: String(saved.description || ''),
  });
}

/* ============================================================
 * 响应辅助
 * ============================================================ */

/** @param {unknown} body @param {number} [status] */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    },
  });
}
