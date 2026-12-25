// @ts-check

/**
 * 访客上传工具模块
 * 提供访客上传的权限检查和速率限制
 *
 * 配置来源：后台可写的 KV 运行时配置优先，未保存过时回退环境变量。
 * 见 ./runtime-config.js
 */
import { getGuestConfigResolved } from './runtime-config.js';
import { getClientIp } from './ratelimit.js';
import { isD1Required, requireOperationalD1 } from './d1-authority.js';
import { guestD1Remaining } from './guest-quota-d1.js';

/** @typedef {import('./d1-authority.js').D1AuthorityEnv & {
 * DB?: import('./guest-quota-d1.js').GuestQuotaDatabase}} GuestEnv */
/** @typedef {{allowed:boolean, reason?:string, code?:string, status?:number,
 * remaining?:number, maxFileSize?:number, legacyKey?:string}} GuestDecision */

const unavailable = () => ({ allowed: false, reason: '访客限额校验暂不可用，请登录后上传',
    code: 'GUEST_LIMIT_UNAVAILABLE', status: 503 });
/** @param {number} limit */
const exhausted = limit => ({ allowed: false, reason: `访客每日上传上限 ${limit} 次，今日已用完`,
    code: 'GUEST_DAILY_LIMIT_REACHED', status: 429, remaining: 0 });

/** @param {unknown} value */
function legacyCount(value) {
    if (value === null) return 0;
    if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new Error('Invalid legacy guest quota count');
    }
    return Number(value);
}

/**
 * 解析后的访客上传配置（getRuntimeConfig 的 guest 组：fromEnv 与
 * normalize 都产出这三个字段，另带 source 标记）。
 * @typedef {object} GuestConfig
 * @property {boolean} enabled
 * @property {number} maxFileSize
 * @property {number} dailyLimit
 * @property {string} source
 */

/** Validate a known size with the existing preflight snapshot; no extra KV/D1 read.
 * @param {number} fileSize @param {number} maxSize @returns {GuestDecision|null} */
export function checkGuestSize(fileSize, maxSize) {
    if (fileSize > maxSize) {
        const maxMB = (maxSize / 1024 / 1024).toFixed(0);
        return {
            allowed: false,
            reason: `访客上传限制：文件大小不能超过 ${maxMB}MB`,
            code: 'GUEST_FILE_TOO_LARGE',
            status: 413
        };
    }
    return null;
}

/**
 * 检查访客上传权限
 *
 * `fileSize` 传 0 表示「只做前置门禁」（是否启用 / 是否超每日次数），
 * 用于上传入口在解析 multipart 之前就短路被禁的访客；文件大小限制在读到
 * 文件对象之后再补一次。
 *
 * @param {Request} request
 * @param {GuestEnv} env
 * @param {number} fileSize
 * @returns {Promise<GuestDecision>}
 */
export async function checkGuestUpload(request, env, fileSize) {
    return decideGuestUpload(request, env, fileSize, false);
}

/** @param {Request} request @param {GuestEnv} env @param {number} fileSize @param {boolean} reserve
 * @returns {Promise<GuestDecision>} */
async function decideGuestUpload(request, env, fileSize, reserve) {
    /** @type {GuestConfig} */
    const config = await getGuestConfigResolved(env);

    // 检查是否启用了访客上传。未开启 = 访客一律不允许上传，前端应引导登录。
    if (!config.enabled) {
        return {
            allowed: false,
            reason: '访客上传已关闭，请登录后上传',
            code: 'GUEST_UPLOAD_DISABLED',
            status: 401
        };
    }

    // 前置门禁（fileSize 为 0）时跳过文件大小校验，交由调用方在拿到文件后补做。
    const maxSize = config.maxFileSize;
    const sizeDenial = checkGuestSize(fileSize, maxSize);
    if (sizeDenial) return sizeDenial;

    const { dailyLimit } = config;
    const ip = getClientIp(request);
    const day = new Date().toISOString().slice(0, 10);
    const key = `guest:${ip}:${day}`;

    try {
        const required = await isD1Required(env);
        // Retain the original lightweight preflight for unbound legacy installs;
        // do not start an unmetered anonymous write without a usable ledger.
        if (!env.img_url) return !required && !reserve ? { allowed: true, maxFileSize: maxSize } : unavailable();
        // A cached absent KV marker must not reopen the KV writer when a
        // cut-over/maintenance database is already active. The router checks
        // this too, but remote reads may separate preflight and dispatch.
        if (required || reserve) await requireOperationalD1(env);
        const legacy = legacyCount(await env.img_url.get(key));
        if (required) {
            if (!env.DB) return unavailable();
            const remaining = await guestD1Remaining(env.DB, { day, ip, limit: dailyLimit, legacy, reserve });
            return remaining < 0 ? exhausted(dailyLimit) : { allowed: true, maxFileSize: maxSize, remaining };
        }
        return legacy >= dailyLimit ? exhausted(dailyLimit)
            : { allowed: true, maxFileSize: maxSize, remaining: dailyLimit - legacy, legacyKey: key };
    } catch {
        // No fallback from an unavailable/wrong authoritative D1 to legacy KV.
        return unavailable();
    }
}

export class GuestAdmissionDenied extends Error {
    /** @param {GuestDecision} decision */
    constructor(decision) {
        super(decision.reason);
        this.code = decision.code || 'GUEST_UPLOAD_FORBIDDEN';
        this.status = decision.status || 403;
    }
    toResponse() {
        return Response.json({ error: this.message, code: this.code, requireLogin: true }, {status: this.status});
    }
}

/**
 * One request may send several chunks, retry a known provider rejection, or
 * change transport. Share this gate across those writes. A lost receipt can
 * conceal a mutation: never issue a blind refund (D1) or charge twice here.
 * @param {Request} request @param {GuestEnv} env
 */
export function createGuestAdmission(request, env) {
    /** @type {Promise<GuestDecision>|undefined} */
    let admission;
    let settled = false;
    return {
        /** @param {number} [knownSize] */
        async beforeWrite(knownSize = 0) {
            const decision = await (admission ??= decideGuestUpload(request, env, knownSize, true));
            if (!decision.allowed) throw new GuestAdmissionDenied(decision);
        },
        async afterSuccess() {
            if (settled) return;
            settled = true;
            const key = (await admission)?.legacyKey;
            if (!key || !env.img_url) return;
            // KV-only compatibility counts successes, not attempts. It is
            // best effort across isolates, never a global atomic reservation.
            try {
                const used = legacyCount(await env.img_url.get(key));
                await env.img_url.put(key, String(used + 1), { expirationTtl: 86400 });
            } catch { console.warn('Guest legacy quota update unavailable'); }
        },
    };
}

/**
 * 获取访客配置信息（供前端展示）
 *
 * 读取走 getGuestConfigResolved → getRuntimeConfig，后者有 **30 秒**
 * 进程内缓存（见 runtime-config.js 的 CACHE_TTL_MS）。后台保存/重置时
 * 会主动失效缓存，因此**同 isolate 内改完即时生效**；跨 isolate 最坏
 * 有 30 秒延迟 —— 这是为了抵消配置读取的读放大，可接受。
 *
 * ⚠️ 此前这里的注释写的是「不做缓存以免后台改完开关前台不生效」，
 *    与代码实际行为不符（缓存一直存在）。已按真实行为改写，
 *    避免下一个人据此"修掉"缓存而重新引入读放大。
 * @param {import('./runtime-config.js').ConfigReadEnv} env
 * @returns {Promise<{enabled: boolean, maxFileSize: number, dailyLimit: number}>}
 */
export async function getGuestConfig(env) {
    /** @type {GuestConfig} */
    const config = await getGuestConfigResolved(env);
    return {
        enabled: config.enabled,
        maxFileSize: config.enabled ? config.maxFileSize : 0,
        dailyLimit: config.enabled ? config.dailyLimit : 0
    };
}
