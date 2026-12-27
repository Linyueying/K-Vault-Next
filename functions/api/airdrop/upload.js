// @ts-check
/**
 * 隔空投送 —— 发端上传单个文件到中转节点
 * POST /api/airdrop/upload?code=XXXXXXXX&token=...&node=r2&final=0
 *
 * 两种来源：
 *   1. 本地选取  multipart/form-data，字段 file
 *   2. 云端选取  JSON { source: 'cloud', url, fileName }
 *      url 只允许本站 /file/ 直链：既是为了防 SSRF（不允许拿任意外网 URL
 *      把 Workers 变成代理），也因为"云端选取"的语义本来就是选自己网盘里
 *      已经传过的文件。
 *
 * 节点由发端在界面上选（node 参数），后端只校验它是否可用、文件是否超限。
 * 一个房间可以传多个文件：发端逐文件调用本接口，最后一个带 final=1，
 * 房间从 uploading 翻到 uploaded，收端才开始逐文件下载。
 *
 * 逐文件上传重查当前发端资格、房间身份和生命周期，但只在 create
 * 成功创建新房间时消耗每日建房额度。文件仍有独立的 IP 限流和节点上限。
 */
import {
  checkAirdropExistingSenderAccess,
  getSession,
  getSessionForDelivery,
  AIRDROP_CODE_PATTERN,
  roleOf,
  nodeInfo,
  writeTempFile,
  discardAirdropTempFile,
  cleanupAirdropTempFiles,
  addManifestFile,
  parseManifest,
  markFailed,
  recordStat,
  jsonResponse
} from '../../utils/airdrop.js';
import { getClientIp, fixedWindowRateLimit } from '../../utils/ratelimit.js';
import { normalizePathname } from '../../utils/path-normalize.js';

const CLOSED_STATUSES = ['cancelled', 'expired', 'failed'];

/** @param {import('../../utils/airdrop.js').AirdropContext} context @returns {Promise<Response>} */
export async function onRequestPost(context) {
  const { request, env } = context;
  const params = new URL(request.url).searchParams;
  const code = String(params.get('code') || '').trim().toUpperCase();
  const token = String(params.get('token') || '').trim();
  const node = String(params.get('node') || '').trim();
  const isFinal = params.get('final') === '1' || params.get('final') === 'true';

  if (!code || !token) {
    return jsonResponse({ error: '缺少 code 或 token。', code: 'BAD_PARAMS' }, 400);
  }

  // 限流：这是**写中转节点**的路径，一次请求会真实占用 R2 / Telegram 空间。
  // 单房间虽受 5 分钟 TTL 与单文件上限约束，但并发/高频上传仍可短时间灌满，
  // 且失败路径也要查 D1。60 次/分钟对正常批量选取足够宽松。
  const rl = await fixedWindowRateLimit({
    env,
    key: getClientIp(request),
    namespace: 'airdrop-upload',
    windowMs: 60 * 1000,
    max: 60
  });
  if (!rl.allowed) {
    return jsonResponse(
      { error: '上传请求过于频繁，请稍后再试。', code: 'RATE_LIMITED' },
      429,
      { 'Retry-After': String(Math.ceil(rl.retryAfterMs / 1000)) }
    );
  }

  const session = await getSession(env, code);
  if (!session) {
    return jsonResponse({ error: '房间不存在或已过期。', code: 'EXPIRED' }, 404);
  }
  if (roleOf(session, token) !== 'sender') {
    return jsonResponse({ error: '只有发送方可以上传文件。', code: 'FORBIDDEN' }, 403);
  }
  if (session.status === 'uploaded' || session.status === 'done') {
    return jsonResponse({ error: '本次投递已经发送过文件。', code: 'ALREADY_SENT' }, 409);
  }
  if (CLOSED_STATUSES.includes(session.status)) {
    return jsonResponse({ error: '房间已结束。', code: 'CLOSED' }, 409);
  }

  if (AIRDROP_CODE_PATTERN.test(code) && !['linked', 'uploading'].includes(session.status)) {
    return jsonResponse({ error: '请等待接收方输入连接码后再发送。', code: 'PAIRING_REQUIRED' }, 409);
  }

  // 纵深防御：即使房间身份和状态已确认，仍重新检查当前总开关、节点及
  // 访客发起权限，不能用创建时的资格代替当前资格。这个已配对房间
  // 不再重复占用每日建房名额，防止第一份或后续文件被误拒。
  const gate = await checkAirdropExistingSenderAccess(request, env);
  if (!gate.allowed) {
    return jsonResponse(
      { error: gate.reason, code: gate.code, requireLogin: gate.status === 401 },
      gate.status
    );
  }

  // 节点可用性 + 上限：发端选的节点必须在当前环境真的能用
  const info = nodeInfo(env, node);
  if (!info) {
    return jsonResponse({ error: '所选存储节点不可用，请换一个节点。', code: 'NO_STORAGE' }, 503);
  }

  const contentType = String(request.headers.get('content-type') || '');
  const cloudSource = contentType.includes('application/json');
  let payload;
  try {
    payload = cloudSource
      ? await readCloudSource(request, env, info.maxBytes)
      : await readLocalSource(request, info.maxBytes);
  } catch (e) {
    if (e && e.code === 'FILE_TOO_LARGE') return tooLarge(info);
    return jsonResponse({ error: e?.message || '读取文件失败。', code: 'READ_FAILED' }, 400);
  }

  const seq = parseManifest(session.files_json).length;
  let written;
  try {
    written = await writeTempFile(env, code, node, payload.fileName, payload.body, payload.fileSize, seq, { cloudSource });
  } catch (error) {
    // Shared cooldown and an explicit Telegram 429 both mean this file was
    // not accepted. Leave the existing room, manifest and temp files alone;
    // only the sender may explicitly retry this still-pending file.
    if (error?.code === 'TG_RATE_LIMITED') {
      const retryAfter = Math.min(3600, Math.max(1, Math.ceil(error.retryAfter)));
      return jsonResponse({
        error: `Telegram 频道正在冷却，请在 ${retryAfter} 秒后重试当前文件。`,
        code: 'TG_RATE_LIMITED', retryable: true, retryAfter,
        ...(error.shared ? { cooldownSource: 'shared' } : {}),
      }, 429, { 'Retry-After': String(retryAfter) });
    }
    const failed = await markFailed(env, session, error?.message).catch(dbError => {
      console.error('Airdrop upload state error:', dbError);
      return null;
    });
    if (failed) await cleanupAirdropTempFiles(env, code);
    return jsonResponse({ error: error?.message || '上传到中转节点失败。', code: 'STORE_FAILED' }, 500);
  }

  let appended;
  try {
    appended = await addManifestFile(env, session, {
      name: payload.fileName,
      size: payload.fileSize,
      type: payload.fileType,
      backend: node,
      key: written.key,
      meta: written.meta
    }, isFinal);
  } catch (error) {
    // 写入回包丢失时先查询清单，避免删除已经登记成功的对象。
    try {
      const current = await getSessionForDelivery(env, code);
      const files = parseManifest(current?.files_json);
      if (current?.sender_token === session.sender_token && files.some(file => file.key === written.key)) {
        appended = { fileCount: files.length, totalSize: current.total_size };
      } else {
        await discardAirdropTempFile(env, code, { backend: node, ...written });
      }
    } catch (readError) {
      console.error('Airdrop upload state recovery error:', readError);
    }
    if (!appended) {
      console.error('Airdrop manifest write error:', error);
      return jsonResponse({ error: '暂时无法登记上传结果。', code: 'STORE_FAILED' }, 500);
    }
  }

  if (!appended) {
    await discardAirdropTempFile(env, code, { backend: node, ...written });
    return jsonResponse({ error: '上传期间房间状态已变化，请重新开始投送。', code: 'ROOM_CHANGED' }, 409);
  }

  if (isFinal) {
    await recordStat(env, {
      code,
      role: 'sender',
      isGuest: gate.isGuest,
      fileName: `${appended.fileCount} 个文件`,
      fileSize: appended.totalSize,
      fileCount: appended.fileCount,
      totalSize: appended.totalSize,
      senderIp: getClientIp(request),
      outcome: 'uploaded'
    });
  }

  return jsonResponse({
    ok: true,
    fileName: payload.fileName,
    fileSize: payload.fileSize,
    backend: node,
    final: isFinal
  });
}

/** 本地选取：读 multipart 表单
 * @param {Request} request @param {number} maxBytes
 * @returns {Promise<{fileName:string,fileSize:number,fileType:string|null,body:File}>} */
async function readLocalSource(request, maxBytes) {
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') {
    /** @type {Error & {code?:'NO_FILE'}} */
    const err = new Error('缺少文件字段。');
    err.code = 'NO_FILE';
    throw err;
  }
  // Content-Length 是整包大小（含表单开销），比文件本身略大，用它做
  // 快速失败足够保守：宁可误拒一个贴边的大文件，也不要让超大请求进 Worker。
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared && declared > maxBytes + 1024) throw tooLargeError();
  const size = Number(file.size) || 0;
  if (size && size > maxBytes) throw tooLargeError();

  return {
    fileName: String(file.name || 'airdrop-file'),
    fileSize: size,
    fileType: file.type || null,
    // 保留原生 File：R2 直接写，Telegram 按文件名确定 MIME 后组装表单。
    body: file
  };
}

/** 云端选取：从本站直链把文件拉回中转节点
 * @param {Request} request @param {number} maxBytes
 * @returns {Promise<{fileName:string,fileSize:number,fileType:string|null,body:ReadableStream<Uint8Array<ArrayBuffer>>}>} */
async function readCloudSource(request, env, maxBytes) {
  const body = await request.json();
  if (body?.source !== 'cloud') {
    /** @type {Error & {code?:'BAD_SOURCE'}} */
    const err = new Error('不支持的来源类型。');
    err.code = 'BAD_SOURCE';
    throw err;
  }

  const selfOrigin = new URL(request.url).origin;
  const target = new URL(String(body.url || ''), selfOrigin);
  // 与路由行为对齐：Pages 对路径大小写不敏感，`/FILE/x` 同样命中 /file 处理器。
  // 这里先规范化再比较，避免把合法的本站直链误判成外站。
  const targetPath = normalizePathname(target.pathname).toLowerCase();
  if (target.origin !== selfOrigin || !targetPath.startsWith('/file/')) {
    throw new Error('只能选取本站已上传的文件。');
  }

  const upstream = await fetch(target.toString(), { redirect: 'follow' });
  if (!upstream.ok || !upstream.body) {
    throw new Error('读取云端文件失败，请确认文件仍然存在。');
  }

  const size = Number(upstream.headers.get('content-length') || 0);
  if (size && size > maxBytes) throw tooLargeError();

  return {
    fileName: String(body.fileName || decodeURIComponent(target.pathname.split('/').pop() || 'airdrop-file')),
    fileSize: size,
    fileType: upstream.headers.get('content-type') || null,
    body: upstream.body
  };
}

function tooLargeError() {
  /** @type {Error & {code?:'FILE_TOO_LARGE'}} */
  const err = new Error('文件超出中转节点上限。');
  err.code = 'FILE_TOO_LARGE';
  return err;
}

/** @param {import('../../utils/airdrop.js').AirdropNode} info */
function tooLarge(info) {
  return jsonResponse({
    error: `文件超出中转节点上限：当前「${info.label}」单文件最大 ${Math.floor(info.maxBytes / 1024 / 1024)} MB。`,
    code: 'FILE_TOO_LARGE',
    maxBytes: info.maxBytes
  }, 413);
}
