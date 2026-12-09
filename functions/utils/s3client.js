import { safeNativeS3Path } from './s3-native-plan.js';

/**
 * S3 兼容存储客户端
 * 使用 AWS Signature V4 签名，纯 Web API 实现
 * 兼容 AWS S3、MinIO、BackBlaze B2、阿里云 OSS 等
 */

// --- 加密工具 ---

async function sha256Hex(data) {
    const buffer = typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data;
    const hash = await crypto.subtle.digest('SHA-256', buffer);
    return arrayBufferToHex(hash);
}

async function hmacSha256(key, data) {
    const keyBuffer = typeof key === 'string'
        ? new TextEncoder().encode(key)
        : key;
    const dataBuffer = typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data;

    const cryptoKey = await crypto.subtle.importKey(
        'raw', keyBuffer, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    return await crypto.subtle.sign('HMAC', cryptoKey, dataBuffer);
}

function arrayBufferToHex(buffer) {
    return Array.from(new Uint8Array(buffer))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

// URI 编码 (RFC 3986)
function uriEncode(str) {
    // AWS 要求的额外字符编码
    return encodeURIComponent(str).replace(/!/g, '%21')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/\*/g, '%2A');
}

// --- AWS Signature V4 签名 ---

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

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const safeXmlToken = value => typeof value === 'string' && value.length > 0 &&
    value.length <= 1024 && /^[\x21-\x7e]+$/.test(value);
const xmlEscape = value => value.replace(/[<>&"']/g, ch => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]
));
const xmlUnescape = value => value.replace(/&(lt|gt|amp|quot|apos);/g, (_, entity) => (
    { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[entity]
));
function xmlTag(xml, tag) {
    const value = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
    return value === undefined ? null : xmlUnescape(value.trim());
}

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

function checkXMLResult(response, xml, root) {
    const parsedCode = xmlTag(xml, 'Code');
    if (!response.ok || /^<Error[\s>]/.test(xml)) {
        const code = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(parsedCode || '') ? parsedCode : 'S3_REQUEST_FAILED';
        throw new S3MultipartError(code, response.status);
    }
    const result = xml.match(new RegExp(`^<${root}(?:\\s[^>]*)?>([\\s\\S]*)</${root}>$`));
    if (!result || /<!|<Error[\s>]/.test(result[1])) throw new S3MultipartError('S3_RESPONSE_INVALID', response.status);
    return result[1];
}

export class S3MultipartError extends Error {
    constructor(code, status) {
        super('S3 multipart request failed');
        this.code = code;
        this.status = status;
    }
}

// --- S3 Client 类 ---

export class S3Client {
    constructor(config) {
        this.endpoint = config.endpoint.replace(/\/$/, '');
        this.region = config.region || 'us-east-1';
        this.bucket = config.bucket;
        this.accessKeyId = config.accessKeyId;
        this.secretAccessKey = config.secretAccessKey;
    }

    _getUrl(key) {
        // 使用 path-style URL 以兼容所有 S3 服务
        return `${this.endpoint}/${this.bucket}/${key}`;
    }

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
     */
    async putObject(key, body, options = {}) {
        const url = this._getUrl(key);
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
     */
    async getObject(key, options = {}) {
        const url = this._getUrl(key);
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
        const response = await fetch(url, {
            method, headers, body: options.body, duplex: 'half', redirect: 'manual',
            signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
        });
        // workerd supports manual/follow; never resend a signed request to Location.
        if (response.status >= 300 && response.status < 400) {
            void response.body?.cancel().catch(() => {});
            throw new S3MultipartError('S3_REDIRECT_REJECTED', response.status);
        }
        return response;
    }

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

    async listMultipartParts(key, uploadId, maxParts) {
        let marker = 0;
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

    async abortMultipart(key, uploadId) {
        const response = await this._multipartRequest('DELETE', key, { uploadId });
        if (!response.ok) checkXMLResult(response, await readXML(response), 'UnreachableAbortResult');
        void response.body?.cancel().catch(() => {});
    }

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
