// @ts-check
import { safeNativeS3Path } from './s3-native-plan.js';

/**
 * S3 兼容存储客户端
 * 使用 AWS Signature V4 签名，纯 Web API 实现
 * 兼容 AWS S3、MinIO、BackBlaze B2、阿里云 OSS 等
 */

/**
 * @typedef {object} S3Credentials
 * @property {string} accessKeyId
 * @property {string} secretAccessKey
 * @property {string} region
 * @property {string} service
 */

/**
 * @typedef {object} S3ClientConfig
 * @property {string} endpoint
 * @property {string} [region]
 * @property {string} bucket
 * @property {string} accessKeyId
 * @property {string} secretAccessKey
 */

/**
 * @typedef {object} S3PutOptions
 * @property {string} [contentType]
 * @property {number} [contentLength]
 * @property {string} [sha256]
 * @property {Record<string, string>} [metadata]
 */

/**
 * @typedef {object} S3MultipartRequestOptions
 * @property {Record<string, string>} [headers]
 * @property {BodyInit | null} [body]
 * @property {string} [sha256]
 * @property {number} [timeout]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {object} S3PartInfo
 * @property {number} partNumber
 * @property {number} size
 * @property {string} etag
 */

// --- 加密工具 ---

/**
 * @param {string | ArrayBuffer | Uint8Array<ArrayBufferLike>} data
 * @returns {Promise<string>}
 */
async function sha256Hex(data) {
    const buffer = typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data;
    // TextEncoder 产出 Uint8Array<ArrayBuffer>，调用方也只传 ArrayBuffer 或
    // Uint8Array<ArrayBuffer>；TS 的 BufferSource 不接受 ArrayBufferLike
    // 泛型，这里在同一点转换，调用不变。
    const hash = await crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (buffer));
    return arrayBufferToHex(hash);
}

/**
 * @param {string | ArrayBuffer | Uint8Array<ArrayBufferLike>} key
 * @param {string | ArrayBuffer | Uint8Array<ArrayBufferLike>} data
 * @returns {Promise<ArrayBuffer>}
 */
async function hmacSha256(key, data) {
    const keyBuffer = typeof key === 'string'
        ? new TextEncoder().encode(key)
        : key;
    const dataBuffer = typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data;

    const cryptoKey = await crypto.subtle.importKey(
        'raw', /** @type {BufferSource} */ (keyBuffer), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    return await crypto.subtle.sign('HMAC', cryptoKey, /** @type {BufferSource} */ (dataBuffer));
}

/**
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function arrayBufferToHex(buffer) {
    return Array.from(new Uint8Array(buffer))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

// URI 编码 (RFC 3986)
/**
 * @param {string} str
 * @returns {string}
 */
function uriEncode(str) {
    // AWS 要求的额外字符编码
    return encodeURIComponent(str).replace(/!/g, '%21')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/\*/g, '%2A');
}

// --- AWS Signature V4 签名 ---

/**
 * @param {string} method
 * @param {string | URL} url
 * @param {Record<string, string>} headers
 * @param {any} body - 调用方传流时已知其哈希（knownHash），这里不哈希流
 * @param {S3Credentials} credentials
 * @param {string} [knownHash]
 * @returns {Promise<Record<string, string>>}
 */
async function signRequest(method, url, headers, body, credentials, knownHash) {
    const { accessKeyId, secretAccessKey, region, service } = credentials;
    const parsedUrl = new URL(url);

    // 时间戳
    const now = new Date();
    const dateStamp = now.toISOString().replace(/[-:.TZ]/g, '').substring(0, 8);
    const amzDate = dateStamp + 'T' + now.toISOString().replace(/[-:.Z]/g, '').substring(9, 15) + 'Z';

    // 计算 payload hash
    const payloadHash = knownHash ?? (body
        ? await sha256Hex(body instanceof ArrayBuffer ? new Uint8Array(body) : body)
        : await sha256Hex(''));

    // 设置必需的头
    headers['x-amz-date'] = amzDate;
    headers['x-amz-content-sha256'] = payloadHash;
    headers['host'] = parsedUrl.host;

    // 1. Canonical Request
    // pathname contains the URL's wire escapes. Encode the raw UTF-8
    // segments once, not the percent characters in their representation.
    const canonicalUri = parsedUrl.pathname.split('/').map(segment => {
        try { return uriEncode(decodeURIComponent(segment)); }
        catch { return uriEncode(segment); } // old keys with a literal percent
    }).join('/');
    const canonicalQueryString = [...parsedUrl.searchParams]
        .map(([k, v]) => [uriEncode(k), uriEncode(v)])
        .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]))
        .map(([k, v]) => `${k}=${v}`).join('&');

    const sortedHeaders = Object.entries(headers)
        .map(([k, v]) => [k.toLowerCase().trim(), v.toString().trim()])
        .sort((a, b) => compare(a[0], b[0]));

    const canonicalHeaders = sortedHeaders.map(([k, v]) => `${k}:${v}\n`).join('');
    const signedHeaders = sortedHeaders.map(([k]) => k).join(';');

    const canonicalRequest = [
        method, canonicalUri, canonicalQueryString,
        canonicalHeaders, signedHeaders, payloadHash
    ].join('\n');

    // 2. String to Sign
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
        'AWS4-HMAC-SHA256', amzDate, credentialScope,
        await sha256Hex(canonicalRequest)
    ].join('\n');

    // 3. Signing Key
    const kDate = await hmacSha256('AWS4' + secretAccessKey, dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, service);
    const kSigning = await hmacSha256(kService, 'aws4_request');

    // 4. Signature
    const signature = arrayBufferToHex(await hmacSha256(kSigning, stringToSign));

    // 5. Authorization Header
    headers['Authorization'] = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return headers;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
/**
 * 非空 ASCII 可见字符 token（uploadId / etag）；作类型谓词，调用方靠它收窄。
 * @param {unknown} value
 * @returns {value is string}
 */
const safeXmlToken = value => typeof value === 'string' && value.length > 0 &&
    value.length <= 1024 && /^[\x21-\x7e]+$/.test(value);
/**
 * @param {string} value
 * @returns {string}
 */
const xmlEscape = value => value.replace(/[<>&"']/g, ch => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]
));
/**
 * @param {string} value
 * @returns {string}
 */
const xmlUnescape = value => value.replace(/&(lt|gt|amp|quot|apos);/g, (_, entity) => (
    { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[entity]
));
/**
 * @param {string} xml
 * @param {string} tag
 * @returns {string | null}
 */
function xmlTag(xml, tag) {
    const value = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
    return value === undefined ? null : xmlUnescape(value.trim());
}

/**
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readXML(response) {
    const limit = 256 * 1024;
    const reader = response.body?.getReader();
    if (!reader) return '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0, xml = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) throw new Error('S3 XML exceeds bounded response size');
            xml += decoder.decode(value, { stream: true });
        }
        return (xml + decoder.decode()).trim().replace(/^<\?xml[^?]*\?>\s*/, '');
    } finally {
        void reader.cancel().catch(() => {});
    }
}

/**
 * @param {Response} response
 * @param {string} xml
 * @param {string} root
 * @returns {string}
 */
function checkXMLResult(response, xml, root) {
    const parsedCode = xmlTag(xml, 'Code');
    if (!response.ok || /^<Error[\s>]/.test(xml)) {
        const code = parsedCode && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(parsedCode) ? parsedCode : 'S3_REQUEST_FAILED';
        throw new S3MultipartError(code, response.status);
    }
    const result = xml.match(new RegExp(`^<${root}(?:\\s[^>]*)?>([\\s\\S]*)</${root}>$`));
    if (!result || /<!|<Error[\s>]/.test(result[1])) throw new S3MultipartError('S3_RESPONSE_INVALID', response.status);
    return result[1];
}

export class S3MultipartError extends Error {
    /**
     * @param {string} code
     * @param {number} status
     */
    constructor(code, status) {
        super('S3 multipart request failed');
        this.code = code;
        this.status = status;
    }
}

// --- S3 Client 类 ---

export class S3Client {
    /**
     * @param {S3ClientConfig} config
     */
    constructor(config) {
        this.endpoint = config.endpoint.replace(/\/$/, '');
        this.region = config.region || 'us-east-1';
        this.bucket = config.bucket;
        this.accessKeyId = config.accessKeyId;
        this.secretAccessKey = config.secretAccessKey;
    }

    /**
     * @param {string} key
     * @returns {string}
     */
    _getUrl(key) {
        // 使用 path-style URL 以兼容所有 S3 服务
        return `${this.endpoint}/${this.bucket}/${key}`;
    }

    /**
     * @returns {S3Credentials}
     */
    _getCredentials() {
        return {
            accessKeyId: this.accessKeyId,
            secretAccessKey: this.secretAccessKey,
            region: this.region,
            service: 's3'
        };
    }

    /**
     * 上传文件
     * @param {string} key
     * @param {BodyInit | null} body - 唯一调用方 buffered-upload.js 在传入
     *   时已把 BufferedBody 转为 BodyInit（TS 5.9 的 BodyInit 只接受
     *   Uint8Array<ArrayBuffer>，而 BufferedBody 用 ArrayBufferLike 泛型；
     *   运行时 fetch 接受任意 Uint8Array）。转换不在本函数内做：fetch 的
     *   init 对象须保持简写形态，否则架构守卫对该调用点的指纹会漂移。
     * @param {S3PutOptions} [options]
     * @returns {Promise<{etag: string | null, versionId: string | null}>}
     */
    async putObject(key, body, options = {}) {
        const url = this._getUrl(key);
        /** @type {Record<string, string>} */
        const headers = {};

        if (options.contentType) {
            headers['content-type'] = options.contentType;
        }
        if (body instanceof ArrayBuffer || body instanceof Uint8Array) {
            headers['content-length'] = (body instanceof ArrayBuffer ? body.byteLength : body.length).toString();
        }

        const streaming = body instanceof ReadableStream;
        if (streaming) {
            if (!Number.isSafeInteger(options.contentLength) || options.contentLength < 0 ||
                !/^[a-f0-9]{64}$/.test(options.sha256 || '')) throw new TypeError('Streamed S3 PUT requires a verified size and SHA-256.');
            headers['content-length'] = String(options.contentLength);
        }

        // 自定义元数据
        if (options.metadata) {
            for (const [k, v] of Object.entries(options.metadata)) {
                const hKey = k.startsWith('x-amz-meta-') ? k : `x-amz-meta-${k}`;
                headers[hKey] = v;
            }
        }

        const signedHeaders = await signRequest('PUT', url, { ...headers }, body, this._getCredentials(), options.sha256);

        const response = await fetch(url, {
            method: 'PUT',
            headers: signedHeaders,
            body,
            ...(streaming ? { duplex: 'half', redirect: 'manual' } : {}),
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`S3 PutObject failed (${response.status}): ${text}`);
        }

        return { etag: response.headers.get('etag'), versionId: response.headers.get('x-amz-version-id') };
    }

    /**
     * 获取文件
     * @param {string} key
     * @param {{range?: string}} [options]
     * @returns {Promise<Response | null>}
     */
    async getObject(key, options = {}) {
        const url = this._getUrl(key);
        /** @type {Record<string, string>} */
        const headers = {};

        if (options.range) {
            headers['range'] = options.range;
        }

        const signedHeaders = await signRequest('GET', url, { ...headers }, null, this._getCredentials());

        const response = await fetch(url, {
            method: 'GET',
            headers: { ...signedHeaders, 'Accept-Encoding': 'identity' }
        });

        if (!response.ok && response.status !== 206) {
            if (response.status === 404) return null;
            const text = await response.text();
            throw new Error(`S3 GetObject failed (${response.status}): ${text}`);
        }

        return response;
    }

    /**
     * 删除文件
     * @param {string} key
     * @param {{versionId?: string | null}} [options]
     * @returns {Promise<boolean>}
     */
    async deleteObject(key, { versionId } = {}) {
        if (!key || key.split('/').some(segment => !segment || /^\.{1,2}$/.test(segment)) || /[?#%\\]/.test(key)) {
            throw new Error('S3 object key cannot be safely resolved');
        }
        const url = new URL(this._getUrl(key));
        if (versionId) url.searchParams.set('versionId', versionId);
        const signedHeaders = await signRequest('DELETE', url, {}, null, this._getCredentials());

        const response = await fetch(url, {
            method: 'DELETE',
            headers: signedHeaders,
            redirect: 'manual',
            signal: AbortSignal.timeout(12_000)
        });

        if (!response.ok && response.status !== 204) {
            const text = await response.text();
            throw new Error(`S3 DeleteObject failed (${response.status}): ${text}`);
        }

        return true;
    }

    /**
     * 获取文件头信息
     * @param {string} key
     * @returns {Promise<{contentLength: number, contentType: string | null, etag: string | null, lastModified: string | null} | null>}
     */
    async headObject(key) {
        const url = this._getUrl(key);
        const signedHeaders = await signRequest('HEAD', url, {}, null, this._getCredentials());

        const response = await fetch(url, {
            method: 'HEAD',
            headers: signedHeaders
        });

        if (!response.ok) {
            if (response.status === 404) return null;
            throw new Error(`S3 HeadObject failed (${response.status})`);
        }

        return {
            contentLength: parseInt(response.headers.get('content-length') || '0'),
            contentType: response.headers.get('content-type'),
            etag: response.headers.get('etag'),
            lastModified: response.headers.get('last-modified')
        };
    }

    /**
     * Metadata for a diagnostics probe: keep the status and headers rather than
     * interpreting a generic 404, and never forward credentials through redirects.
     * @param {string} key - Generated object key in the recorded namespace.
     * @param {{versionId?: string, signal?: AbortSignal}} [options]
     * @returns {Promise<{status: number, headers: Headers}>}
     */
    async headObjectMetadata(key, { versionId, signal } = {}) {
        const response = await this._multipartRequest('HEAD', key, versionId ? { versionId } : {}, { signal });
        void response.body?.cancel().catch(() => {});
        return { status: response.status, headers: response.headers };
    }

    /**
     * @param {string} method
     * @param {string} key
     * @param {Record<string, any>} query
     * @param {S3MultipartRequestOptions} [options]
     * @returns {Promise<Response>}
     */
    async _multipartRequest(method, key, query, options = {}) {
        // These new operations only use generated object keys in safe folder paths.
        if (!safeNativeS3Path(key)) {
            throw new S3MultipartError('S3_KEY_INVALID', 0);
        }
        const url = new URL(this._getUrl(key));
        for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
        const headers = await signRequest(method, url, { ...options.headers }, options.body ?? null,
            this._getCredentials(), options.sha256);
        const signal = AbortSignal.timeout(options.timeout ?? 12000);
        // workerd 要求流式 body 配 duplex: 'half'；TS 5.9 的 DOM 库没有
        // RequestInit.duplex，这里转换同一对象，调用不变。
        const response = await fetch(url, /** @type {RequestInit} */ ({
            method, headers, body: options.body, duplex: 'half', redirect: 'manual',
            signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
        }));
        // workerd supports manual/follow; never resend a signed request to Location.
        if (response.status >= 300 && response.status < 400) {
            void response.body?.cancel().catch(() => {});
            throw new S3MultipartError('S3_REDIRECT_REJECTED', response.status);
        }
        return response;
    }

    /**
     * @param {string} key
     * @param {string} taskId
     * @param {string} contentType
     * @returns {Promise<string>}
     */
    async createMultipart(key, taskId, contentType) {
        const response = await this._multipartRequest('POST', key, { uploads: '' }, { headers: {
            'content-type': contentType, 'x-amz-meta-kvault-upload-id': taskId,
        } });
        const xml = checkXMLResult(response, await readXML(response), 'InitiateMultipartUploadResult');
        const uploadId = xmlTag(xml, 'UploadId');
        if (!safeXmlToken(uploadId) || xmlTag(xml, 'Key') !== key || xmlTag(xml, 'Bucket') !== this.bucket) {
            throw new S3MultipartError('S3_RESPONSE_INVALID', response.status);
        }
        return uploadId;
    }

    /**
     * @param {string} key
     * @param {string} uploadId
     * @param {number} partNumber
     * @param {BodyInit | null} body
     * @param {number} size
     * @param {string} sha256
     * @param {AbortSignal} [signal]
     * @returns {Promise<string>}
     */
    async uploadMultipartPart(key, uploadId, partNumber, body, size, sha256, signal) {
        if (!/^[a-f0-9]{64}$/.test(sha256)) throw new S3MultipartError('S3_CHECKSUM_INVALID', 0);
        // The real SHA-256 of this part is supplied by the current browser
        // protocol. SigV4 binds it without buffering the incoming stream.
        const response = await this._multipartRequest('PUT', key, { partNumber, uploadId }, {
            body, sha256, signal, timeout: 290000, headers: { 'content-length': String(size) },
        });
        if (!response.ok) {
            checkXMLResult(response, await readXML(response), 'UnreachablePartResult');
        }
        const etag = response.headers.get('etag');
        void response.body?.cancel().catch(() => {});
        if (!safeXmlToken(etag)) throw new S3MultipartError('S3_ETAG_MISSING', response.status);
        return etag;
    }

    /**
     * @param {string} key
     * @param {string} uploadId
     * @param {number} maxParts
     * @returns {Promise<S3PartInfo[]>}
     */
    async listMultipartParts(key, uploadId, maxParts) {
        let marker = 0;
        /** @type {S3PartInfo[]} */
        const parts = [];
        for (let page = 0; page <= maxParts; page++) {
            const response = await this._multipartRequest('GET', key,
                { uploadId, 'max-parts': maxParts, ...(marker ? { 'part-number-marker': marker } : {}) });
            const xml = checkXMLResult(response, await readXML(response), 'ListPartsResult');
            if (xmlTag(xml, 'UploadId') !== uploadId || xmlTag(xml, 'Key') !== key ||
                xmlTag(xml, 'Bucket') !== this.bucket) throw new S3MultipartError('S3_RESPONSE_INVALID', response.status);
            for (const entry of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
                const number = xmlTag(entry[1], 'PartNumber');
                const length = xmlTag(entry[1], 'Size');
                const partNumber = Number(number), size = Number(length), etag = xmlTag(entry[1], 'ETag');
                if (!/^\d+$/.test(number ?? '') || !/^\d+$/.test(length ?? '') ||
                    partNumber <= (parts.at(-1)?.partNumber || marker) || partNumber > maxParts ||
                    !Number.isSafeInteger(size) || !safeXmlToken(etag)) {
                    throw new S3MultipartError('S3_PART_LIST_INVALID', response.status);
                }
                parts.push({ partNumber, size, etag });
            }
            const truncated = xmlTag(xml, 'IsTruncated');
            if (truncated === 'false') return parts;
            const next = Number(xmlTag(xml, 'NextPartNumberMarker'));
            if (truncated !== 'true' || !Number.isSafeInteger(next) || next <= marker ||
                next !== parts.at(-1)?.partNumber || next >= maxParts) {
                throw new S3MultipartError('S3_PART_LIST_INVALID', response.status);
            }
            marker = next;
        }
        throw new S3MultipartError('S3_PART_LIST_INVALID', 0);
    }

    /**
     * @param {string} key
     * @param {string} uploadId
     * @param {S3PartInfo[]} parts
     * @returns {Promise<{versionId: string | null}>}
     */
    async completeMultipart(key, uploadId, parts) {
        const body = '<CompleteMultipartUpload>' + parts.map(({ partNumber, etag }) =>
            `<Part><PartNumber>${partNumber}</PartNumber><ETag>${xmlEscape(etag)}</ETag></Part>`
        ).join('') + '</CompleteMultipartUpload>';
        const response = await this._multipartRequest('POST', key, { uploadId }, {
            body, headers: { 'content-type': 'application/xml' }, timeout: 45000,
        });
        // AWS can send HTTP 200 before reporting an embedded XML Error.
        const xml = checkXMLResult(response, await readXML(response), 'CompleteMultipartUploadResult');
        if (xmlTag(xml, 'Bucket') !== this.bucket || xmlTag(xml, 'Key') !== key ||
            !safeXmlToken(xmlTag(xml, 'ETag'))) throw new S3MultipartError('S3_RESPONSE_INVALID', response.status);
        return { versionId: response.headers.get('x-amz-version-id') };
    }

    /**
     * @param {string} key
     * @param {string} uploadId
     * @returns {Promise<void>}
     */
    async abortMultipart(key, uploadId) {
        const response = await this._multipartRequest('DELETE', key, { uploadId });
        if (!response.ok) checkXMLResult(response, await readXML(response), 'UnreachableAbortResult');
        void response.body?.cancel().catch(() => {});
    }

    /**
     * @param {string} key
     * @returns {Promise<{taskId: string | null, length: number, etag: string | null, versionId: string | null} | null>}
     */
    async headMultipartObject(key) {
        const response = await this._multipartRequest('HEAD', key, {});
        if (response.status === 404) return null;
        if (!response.ok) throw new S3MultipartError('S3_HEAD_FAILED', response.status);
        return {
            taskId: response.headers.get('x-amz-meta-kvault-upload-id'),
            length: Number(response.headers.get('content-length')),
            etag: response.headers.get('etag'),
            versionId: response.headers.get('x-amz-version-id'),
        };
    }

    /**
     * @param {string} key
     * @param {string | null} versionId
     * @param {string} etag
     * @param {number} start
     * @param {number} end
     * @param {number} total
     * @returns {Promise<ReadableStream<Uint8Array>>}
     */
    async getMultipartRange(key, versionId, etag, start, end, total) {
        const response = await this._multipartRequest('GET', key, versionId ? { versionId } : {}, {
            headers: { range: `bytes=${start}-${end}`, 'if-match': etag, 'accept-encoding': 'identity' },
        });
        if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end}/${total}` ||
            (response.headers.get('content-encoding') || 'identity') !== 'identity' ||
            Number(response.headers.get('content-length')) !== end - start + 1 || !response.body) {
            void response.body?.cancel().catch(() => {});
            throw new S3MultipartError('S3_RECOVERY_RANGE_INVALID', response.status);
        }
        return response.body;
    }

    /**
     * 检查连接（列出 bucket）
     * @returns {Promise<boolean>}
     */
    async checkConnection() {
        const url = `${this.endpoint}/${this.bucket}?list-type=2&max-keys=1`;
        const signedHeaders = await signRequest('GET', url, {}, null, this._getCredentials());

        const response = await fetch(url, {
            method: 'GET',
            headers: signedHeaders
        });

        return response.ok;
    }
}

/**
 * 创建 S3 客户端实例
 * @param {import('./s3-native-plan.js').S3Env} env
 * @returns {S3Client}
 */
export function createS3Client(env) {
    if (!env.S3_ENDPOINT || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY || !env.S3_BUCKET) {
        throw new Error('S3 配置不完整，需要 S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET');
    }

    return new S3Client({
        endpoint: env.S3_ENDPOINT,
        region: env.S3_REGION || 'us-east-1',
        bucket: env.S3_BUCKET,
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY
    });
}
