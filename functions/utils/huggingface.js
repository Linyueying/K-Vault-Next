// @ts-check
import { base64RequestBody } from './upload-byte-stream.js';
/**
 * HuggingFace Datasets 存储工具模块
 * 使用 HF Hub API 上传/下载/删除文件
 */

import { validateRedirectLocation } from './ssrf-guard.js';

/**
 * @typedef {object} HuggingFaceConfig
 * @property {string} token
 * @property {string} repo
 * @property {boolean} configured
 */

/**
 * preupload 探测的返回：成功时带服务端判定的上传模式。
 * @typedef {{success: true, uploadMode: string} | {success: false, error: string}} HfDetectResult
 */

/** @typedef {{success: true} | {success: false, error: string}} HfSimpleResult */

/**
 * LFS 握手的返回：成功时带对象 id 与字节数。
 * @typedef {{success: true, oid: string, size: number} | {success: false, error: string}} HfLfsResult
 */

/**
 * @typedef {{success: true, commitOid?: string} | {success: false, error: string}} HfUploadResult
 */

/**
 * LFS batch 响应里单个对象的 actions.upload。
 * @typedef {object} HfLfsUploadAction
 * @property {string} [href]
 * @property {Record<string, string>} [header]
 */

/**
 * @typedef {{connected: true, repoId: string, isPrivate: boolean} | {connected: false, error: string}} HfConnectionResult
 */

/**
 * @typedef {object} HfFileOptions
 * @property {string} [range]
 * @property {string} [method]
 */

const HF_BASE_URL = 'https://huggingface.co';

/**
 * @param {string} value
 * @returns {string}
 */
function stripWrappingQuotes(value) {
    return value.replace(/^['"]+|['"]+$/g, '');
}

/**
 * @param {unknown} rawToken
 * @returns {string}
 */
function normalizeHFToken(rawToken) {
    if (!rawToken) return '';
    let token = stripWrappingQuotes(String(rawToken).trim());
    token = token.replace(/^Bearer\s+/i, '').trim();
    return token;
}

/**
 * @param {unknown} rawRepo
 * @returns {string}
 */
function normalizeHFRepo(rawRepo) {
    if (!rawRepo) return '';

    let repo = stripWrappingQuotes(String(rawRepo).trim());

    // 允许填写完整 URL / datasets 前缀 / 纯 repoId
    repo = repo
        .replace(/^https?:\/\/huggingface\.co\//i, '')
        .replace(/^datasets\//i, '')
        .replace(/^\/+|\/+$/g, '');

    const parts = repo.split('/').filter(Boolean);
    if (parts.length < 2) return '';

    return `${parts[0]}/${parts[1]}`;
}

/**
 * @param {string} repoId
 * @param {string} [branch]
 * @returns {string}
 */
function getCommitUrl(repoId, branch = 'main') {
    return `${HF_BASE_URL}/api/datasets/${repoId}/commit/${encodeURIComponent(branch)}`;
}

/**
 * @param {string} repoId
 * @returns {string}
 */
function getLfsBatchUrl(repoId) {
    return `${HF_BASE_URL}/datasets/${repoId}.git/info/lfs/objects/batch`;
}

/**
 * 统一解析配置，避免因空格、引号、Bearer 前缀等导致误判
 * @param {any} [env]
 * @returns {HuggingFaceConfig}
 */
export function getHuggingFaceConfig(env = {}) {
    const token = normalizeHFToken(env.HF_TOKEN);
    const repo = normalizeHFRepo(env.HF_REPO);

    return {
        token,
        repo,
        configured: Boolean(token && repo)
    };
}

/**
 * @param {any} [env]
 * @returns {boolean}
 */
export function hasHuggingFaceConfig(env = {}) {
    return getHuggingFaceConfig(env).configured;
}

/**
 * @param {unknown[]} lines
 * @returns {string}
 */
function createCommitBody(lines) {
    return lines.map(line => JSON.stringify(line)).join('\n');
}

/**
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readHFError(response) {
    const text = await response.text();
    if (!text) return '未知错误';

    try {
        const data = JSON.parse(text);
        return data.error || data.message || text;
    } catch {
        return text;
    }
}

/**
 * @param {string} pathInRepo
 * @param {ArrayBuffer} fileBuffer
 * @param {string} token
 * @param {string} repo
 * @returns {Promise<HfDetectResult>}
 */
async function detectUploadMode(pathInRepo, fileBuffer, token, repo) {
    const bytes = new Uint8Array(fileBuffer);
    const sampleBytes = bytes.slice(0, Math.min(bytes.byteLength, 512));
    const sampleBase64 = btoa(String.fromCharCode(...sampleBytes));

    const response = await fetch(
        `${HF_BASE_URL}/api/datasets/${repo}/preupload/main`,
        {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                files: [{
                    path: pathInRepo,
                    size: bytes.byteLength,
                    sample: sampleBase64
                }]
            })
        }
    );

    if (!response.ok) {
        const errorText = await readHFError(response);
        return {
            success: false,
            error: `HF 预上传检查失败 (${response.status}): ${errorText}`
        };
    }

    const data = await response.json();
    const files = Array.isArray(data?.files) ? data.files : [];
    const fileInfo = files.find((item) => item.path === pathInRepo) || files[0];

    return {
        success: true,
        uploadMode: fileInfo?.uploadMode || 'regular'
    };
}

/**
 * @param {ArrayBuffer} arrayBuffer
 * @returns {Promise<string>}
 */
async function sha256Hex(arrayBuffer) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
    const hashBytes = new Uint8Array(hashBuffer);

    return Array.from(hashBytes)
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * LFS 上传地址附带的 header 里混着分片序号键（chunk_size / "1" / "2" ...），
 * 只把真正的请求头留下来，序号键由调用方另外处理。
 * @param {Record<string, string>} [header]
 * @returns {Record<string, string>}
 */
function getUploadHeaders(header = {}) {
    /** @type {Record<string, string>} */
    const result = {};

    for (const [key, value] of Object.entries(header)) {
        if (key === 'chunk_size' || /^\d+$/.test(key)) {
            continue;
        }
        if (value != null) {
            result[key] = value;
        }
    }

    return result;
}

/**
 * @param {ArrayBuffer} fileBuffer
 * @param {string} oid
 * @param {HfLfsUploadAction} uploadAction
 * @returns {Promise<HfSimpleResult>}
 */
async function uploadLfsObject(fileBuffer, oid, uploadAction) {
    if (!uploadAction?.href) {
        return { success: false, error: 'HF LFS 返回了无效的上传地址' };
    }

    const header = uploadAction.header || {};
    const chunkSize = Number(header.chunk_size || 0);
    const partKeys = Object.keys(header)
        .filter((key) => /^\d+$/.test(key))
        .sort((a, b) => Number(a) - Number(b));

    if (chunkSize > 0 && partKeys.length > 0) {
        /** @type {{oid: string, parts: Array<{partNumber: number, etag: string}>}} */
        const completeReq = {
            oid,
            parts: []
        };

        for (const part of partKeys) {
            const index = Number(part) - 1;
            const start = index * chunkSize;
            const end = Math.min(start + chunkSize, fileBuffer.byteLength);
            const chunk = fileBuffer.slice(start, end);

            const partResponse = await fetch(header[part], {
                method: 'PUT',
                body: chunk
            });

            if (!partResponse.ok) {
                const errorText = await readHFError(partResponse);
                return {
                    success: false,
                    error: `HF LFS 分片上传失败 (${partResponse.status}): ${errorText}`
                };
            }

            const eTag = partResponse.headers.get('ETag');
            if (!eTag) {
                return { success: false, error: 'HF LFS 分片上传缺少 ETag' };
            }

            completeReq.parts.push({
                partNumber: Number(part),
                etag: eTag
            });
        }

        const completeResponse = await fetch(uploadAction.href, {
            method: 'POST',
            headers: {
                'Accept': 'application/vnd.git-lfs+json',
                'Content-Type': 'application/vnd.git-lfs+json'
            },
            body: JSON.stringify(completeReq)
        });

        if (!completeResponse.ok) {
            const errorText = await readHFError(completeResponse);
            return {
                success: false,
                error: `HF LFS 分片合并失败 (${completeResponse.status}): ${errorText}`
            };
        }

        return { success: true };
    }

    const uploadResponse = await fetch(uploadAction.href, {
        method: 'PUT',
        headers: getUploadHeaders(header),
        body: fileBuffer
    });

    if (!uploadResponse.ok) {
        const errorText = await readHFError(uploadResponse);
        return {
            success: false,
            error: `HF LFS 上传失败 (${uploadResponse.status}): ${errorText}`
        };
    }

    return { success: true };
}

/**
 * @param {ArrayBuffer} fileBuffer
 * @param {string} token
 * @param {string} repo
 * @param {string} [knownSha256]
 * @returns {Promise<HfLfsResult>}
 */
async function uploadToLfs(fileBuffer, token, repo, knownSha256) {
    const oid = knownSha256 ?? await sha256Hex(fileBuffer);
    const size = fileBuffer.byteLength;

    const response = await fetch(getLfsBatchUrl(repo), {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/vnd.git-lfs+json',
            'Content-Type': 'application/vnd.git-lfs+json'
        },
        body: JSON.stringify({
            operation: 'upload',
            transfers: ['basic', 'multipart'],
            hash_algo: 'sha_256',
            ref: { name: 'main' },
            objects: [{ oid, size }]
        })
    });

    if (!response.ok) {
        const errorText = await readHFError(response);
        return {
            success: false,
            error: `HF LFS 批量握手失败 (${response.status}): ${errorText}`
        };
    }

    const data = await response.json();
    const object = Array.isArray(data?.objects) ? data.objects[0] : null;

    if (!object) {
        return { success: false, error: 'HF LFS 返回数据格式异常' };
    }

    if (object.error) {
        const message = object.error.message || JSON.stringify(object.error);
        return { success: false, error: `HF LFS 错误: ${message}` };
    }

    // actions.upload 不存在时，表示对象已在 LFS 中，无需重复上传
    if (object.actions?.upload) {
        const uploadResult = await uploadLfsObject(fileBuffer, oid, object.actions.upload);
        // success 是 true/false 字面量联合；strictNullChecks 关时真值判断
        // 不收窄 else 分支，须用 === false 显式比较（第 9 批做法）。
        if (uploadResult.success === false) {
            return uploadResult;
        }
    }

    return { success: true, oid, size };
}

/**
 * 上传文件到 HuggingFace Dataset
 *
 * fileBuffer 的类型约定是 ArrayBuffer（与旧 JSDoc 一致）：内部用
 * `new Uint8Array(fileBuffer)` / `.slice` / fetch body，Uint8Array 在
 * 运行时同样成立；调用方 buffered-upload.js 传入 BufferedBody，
 * 在调用点转换（见该文件 huggingface 分支的注释）。
 * @param {ArrayBuffer} fileBuffer - 文件内容
 * @param {string} pathInRepo - 在仓库中的路径，如 "uploads/abc.png"
 * @param {string} fileName - 原始文件名
 * @param {any} env - 环境变量 (HF_TOKEN, HF_REPO)
 * @param {string} [knownSha256]
 * @returns {Promise<HfUploadResult>}
 */
export async function uploadToHuggingFace(fileBuffer, pathInRepo, fileName, env, knownSha256) {
    const { token, repo, configured } = getHuggingFaceConfig(env);

    if (!configured) {
        return { success: false, error: 'HuggingFace 配置不完整，请检查 HF_TOKEN 和 HF_REPO' };
    }

    try {
        // 与官方 SDK 一致，先做 preupload 让服务端判定 regular / lfs
        const preupload = await detectUploadMode(pathInRepo, fileBuffer, token, repo);
        // success 是 true/false 字面量联合；strictNullChecks 关时真值判断
        // 不收窄 else 分支，须用 === false 显式比较（第 9 批做法）。
        if (preupload.success === false) {
            return { success: false, error: preupload.error };
        }

        const commitHeader = JSON.stringify({ key: 'header', value: { summary: `Upload ${fileName || pathInRepo}` } });
        /** @type {string | ReadableStream<Uint8Array<ArrayBuffer>>} */
        let body;
        /** @type {number | undefined} */
        let length;
        if (preupload.uploadMode === 'lfs') {
            const lfsUpload = await uploadToLfs(fileBuffer, token, repo, knownSha256);
            if (lfsUpload.success === false) {
                return { success: false, error: lfsUpload.error };
            }

            body = commitHeader + '\n' + JSON.stringify({
                key: 'lfsFile',
                value: {
                    path: pathInRepo,
                    algo: 'sha256',
                    size: lfsUpload.size,
                    oid: lfsUpload.oid
                }
            });
        } else {
            const prefix = commitHeader + '\n{"key":"file","value":{"content":"';
            const suffix = '","path":' + JSON.stringify(pathInRepo) + ',"encoding":"base64"}}';
            ({ body, length } = base64RequestBody(fileBuffer, prefix, suffix));
        }

        const response = await fetch(getCommitUrl(repo), {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/x-ndjson',
                ...(length !== undefined ? { 'Content-Length': String(length) } : {}),
            },
            body,
            ...(body instanceof ReadableStream ? { duplex: 'half', redirect: 'manual' } : {}),
        });

        if (!response.ok) {
            const errorText = await readHFError(response);
            return { success: false, error: `HF 上传失败 (${response.status}): ${errorText}` };
        }

        const result = await response.json();
        return { success: true, commitOid: result.commitOid };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * 从 HuggingFace Dataset 获取文件
 * 返回一个可以直接代理给客户端的 Response
 * @param {string} pathInRepo - 文件在仓库中的路径
 * @param {any} env - 环境变量
 * @param {HfFileOptions} [options] - 可选参数 { range, method }
 * @returns {Promise<Response>}
 */
export async function getHuggingFaceFile(pathInRepo, env, options = {}) {
    const { token, repo } = getHuggingFaceConfig(env);
    if (!repo) {
        return new Response('HuggingFace 仓库未配置', { status: 500 });
    }

    const url = `${HF_BASE_URL}/datasets/${repo}/resolve/main/${pathInRepo}`;
    /** @type {Record<string, string>} */
    const headers = { 'Accept-Encoding': 'identity' };

    // 私有仓库需要 Token
    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }
    if (options.range) {
        headers['Range'] = options.range;
    }

    // 服务端代理 fetch：禁止自动跟随重定向（否则可能被上游 302 诱导到
    // 内网 / 元数据地址造成 SSRF）。改为手动校验每一跳目标主机后再跟随。
    // method 由调用方指定：HEAD 探测不需要下载字节。
    return fetchWithSafeRedirect(url, headers, 5, options.method || 'GET');
}

/**
 * 手动跟随重定向，并对每一跳的 Location 重新跑 SSRF 校验。
 * 复用 ssrf-guard 的 validateRedirectLocation（校验私有 / 环回 / 元数据地址与端口）。
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {number} [redirectBudget]
 * @param {string} [method]
 * @returns {Promise<Response>}
 */
async function fetchWithSafeRedirect(url, headers, redirectBudget = 5, method = 'GET') {
    const response = await fetch(url, { headers, method, redirect: 'manual' });

    // 非重定向（含 200/206/4xx/5xx）直接透传给调用方。
    if (response.status < 300 || response.status >= 400) {
        return response;
    }
    if (redirectBudget <= 0) {
        return new Response('Too many redirects.', { status: 502 });
    }

    const location = response.headers.get('Location');
    const check = validateRedirectLocation(location, url);
    // ok 是 true/false 字面量联合；strictNullChecks 关时真值判断不收窄
    // else 分支，后面要读 check.url，须用 === false 显式比较（第 9 批做法）。
    if (check.ok === false) {
        return new Response(
            JSON.stringify({ error: check.message || 'Blocked redirect to untrusted host.' }),
            { status: 502, headers: { 'Content-Type': 'application/json' } }
        );
    }
    return fetchWithSafeRedirect(check.url.href, headers, redirectBudget - 1);
}

/**
 * 从 HuggingFace Dataset 删除文件
 * @param {string} pathInRepo
 * @param {any} env - 环境变量
 * @returns {Promise<boolean>}
 */
export async function deleteHuggingFaceFile(pathInRepo, env) {
    const { token, repo, configured } = getHuggingFaceConfig(env);
    if (!configured) {
        return false;
    }

    try {
        const body = createCommitBody([
            {
                key: 'header',
                value: { summary: `Delete ${pathInRepo}` }
            },
            {
                key: 'deletedFile',
                value: { path: pathInRepo }
            }
        ]);

        const response = await fetch(getCommitUrl(repo), {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/x-ndjson'
            },
            body,
            signal: AbortSignal.timeout(12_000)
        });

        return response.ok;
    } catch (error) {
        console.error('HF delete error:', error);
        return false;
    }
}

/**
 * 检查 HuggingFace 连接状态
 * @param {any} env - 环境变量
 * @returns {Promise<HfConnectionResult>}
 */
export async function checkHuggingFaceConnection(env) {
    const { token, repo, configured } = getHuggingFaceConfig(env);
    if (!configured) {
        return { connected: false, error: '未配置 HF_TOKEN 或 HF_REPO' };
    }

    try {
        const response = await fetch(
            `${HF_BASE_URL}/api/datasets/${repo}`,
            { headers: { 'Authorization': `Bearer ${token}` } }
        );

        if (response.ok) {
            const data = await response.json();
            return {
                connected: true,
                repoId: data.id,
                isPrivate: data.private
            };
        }

        const errorText = await readHFError(response);
        return { connected: false, error: `HTTP ${response.status}: ${errorText}` };
    } catch (e) {
        return { connected: false, error: e.message };
    }
}
export { deleteHuggingFaceFile as deleteFromHuggingFace };