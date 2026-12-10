// @ts-check
import { envValue } from './env-config.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

/**
 * 上传给 Discord 的 body。流在上游 writeBufferedObject 已被拒绝，只有前三种会到这里。
 * @typedef {Uint8Array<ArrayBufferLike> | ArrayBuffer | Blob | ReadableStream<Uint8Array>} DiscordUploadBody
 */

/**
 * Discord 消息的第一个附件。
 * @typedef {object} DiscordAttachmentInfo
 * @property {string} url
 * @property {string} filename
 * @property {number} size
 * @property {string} [contentType]
 * @property {string} attachmentId
 */

/**
 * 上传成功（不含 mode；mode 由 uploadToDiscord 补）。
 * @typedef {object} DiscordUploadSuccess
 * @property {true} success
 * @property {string} channelId
 * @property {string} messageId
 * @property {string} attachmentId
 * @property {string} filename
 * @property {number} size
 * @property {string} sourceUrl
 */

/**
 * @typedef {DiscordUploadSuccess & {mode: 'bot' | 'webhook', webhookId?: string | null}} DiscordUploadOk
 */

/**
 * @typedef {object} DiscordUploadFailure
 * @property {false} success
 * @property {string} error
 * @property {boolean} [canFallback]
 */

/** @typedef {DiscordUploadOk | DiscordUploadFailure} DiscordUploadResult */

/**
 * @typedef {object} DiscordDeleteOptions
 * @property {boolean} [missingIsSuccess]
 * @property {string} [mode]
 * @property {string | null} [webhookId]
 */

/**
 * @typedef {object} DiscordConnectionInfo
 * @property {string} [mode] - 未连接时无 mode
 * @property {string} [name]
 * @property {string} [channelId]
 */

/**
 * @typedef {DiscordConnectionInfo & {connected: boolean}} DiscordConnection
 */

/**
 * 上传文件到 Discord。
 * 策略：优先 Bot（与读取链路一致），确认 Bot 拒绝请求后可回退 Webhook。
 * @param {DiscordUploadBody} fileBuffer
 * @param {string} filename
 * @param {string} contentType
 * @param {any} env
 * @returns {Promise<DiscordUploadResult>}
 */
export async function uploadToDiscord(fileBuffer, filename, contentType, env) {
    /** @type {string[]} */
    const errors = [];

    if (env.DISCORD_BOT_TOKEN && env.DISCORD_CHANNEL_ID) {
        const botResult = await uploadViaBot(
            // 流在上游已被拒绝（见 DiscordUploadBody），这里只会是前三种。
            /** @type {Uint8Array<ArrayBuffer> | ArrayBuffer | Blob} */ (fileBuffer),
            filename,
            contentType,
            env.DISCORD_BOT_TOKEN,
            env.DISCORD_CHANNEL_ID
        );
        if (botResult.success === true) return { ...botResult, mode: 'bot' };
        if (!botResult.canFallback) return botResult;
        errors.push(`Bot: ${botResult.error}`);
    }

    if (env.DISCORD_WEBHOOK_URL) {
        const webhookResult = await uploadViaWebhook(/** @type {Uint8Array<ArrayBuffer> | ArrayBuffer | Blob} */ (fileBuffer), filename, contentType, env.DISCORD_WEBHOOK_URL);
        if (webhookResult.success === true) {
            return { ...webhookResult, mode: 'webhook', webhookId: discordWebhookId(env.DISCORD_WEBHOOK_URL) };
        }
        errors.push(`Webhook: ${webhookResult.error}`);
    }

    if (errors.length > 0) {
        return { success: false, error: errors.join(' | ') };
    }

    return { success: false, error: 'Discord 未配置（需要 Bot 或 Webhook）' };
}

/**
 * @param {string} webhookUrl
 * @returns {string | null}
 */
function discordWebhookId(webhookUrl) {
    try {
        return new URL(webhookUrl).pathname.match(/\/webhooks\/(\d+)\//)?.[1] || null;
    } catch {
        return null;
    }
}

/**
 * @param {string} webhookUrl
 * @param {string | null} [messageId]
 * @returns {URL}
 */
function buildWebhookMessageUrl(webhookUrl, messageId = null) {
    const base = new URL(webhookUrl);
    const path = base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname;
    const target = messageId
        ? new URL(`${base.origin}${path}/messages/${messageId}`)
        : new URL(`${base.origin}${path}`);

    // 保留 thread_id 等参数，移除 wait，避免污染消息查询请求。
    base.searchParams.forEach((value, key) => {
        if (key !== 'wait') target.searchParams.set(key, value);
    });
    return target;
}

/**
 * @param {any} message
 * @returns {DiscordAttachmentInfo | null}
 */
function getAttachmentInfo(message) {
    const attachment = message?.attachments?.[0];
    if (!attachment) return null;

    return {
        url: attachment.url,
        filename: attachment.filename,
        size: attachment.size,
        contentType: attachment.content_type,
        attachmentId: attachment.id
    };
}

/**
 * @param {Uint8Array<ArrayBuffer> | ArrayBuffer | Blob} fileBuffer
 * @param {string} filename
 * @param {string} contentType
 * @param {string} webhookUrl
 * @returns {Promise<DiscordUploadSuccess | DiscordUploadFailure>}
 */
async function uploadViaWebhook(fileBuffer, filename, contentType, webhookUrl) {
    try {
        const formData = new FormData();
        formData.append('files[0]', new Blob([fileBuffer], { type: contentType }), filename);
        formData.append('payload_json', JSON.stringify({
            content: '',
            attachments: [{ id: 0, filename }]
        }));

        const uploadUrl = buildWebhookMessageUrl(webhookUrl);
        uploadUrl.searchParams.set('wait', 'true');

        const response = await fetch(uploadUrl.toString(), {
            method: 'POST',
            body: formData
        });

        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            return { success: false, error: err.message || `HTTP ${response.status}` };
        }

        const message = await response.json();
        const attachmentInfo = getAttachmentInfo(message);
        if (!attachmentInfo) {
            return { success: false, error: '未获取到 Discord 附件信息' };
        }

        return {
            success: true,
            channelId: message.channel_id,
            messageId: message.id,
            attachmentId: attachmentInfo.attachmentId,
            filename: attachmentInfo.filename,
            size: attachmentInfo.size,
            sourceUrl: attachmentInfo.url
        };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * @param {Uint8Array<ArrayBuffer> | ArrayBuffer | Blob} fileBuffer
 * @param {string} filename
 * @param {string} contentType
 * @param {string} botToken
 * @param {string} channelId
 * @returns {Promise<DiscordUploadSuccess | DiscordUploadFailure>}
 */
async function uploadViaBot(fileBuffer, filename, contentType, botToken, channelId) {
    try {
        const formData = new FormData();
        formData.append('files[0]', new Blob([fileBuffer], { type: contentType }), filename);
        formData.append('payload_json', JSON.stringify({
            content: '',
            attachments: [{ id: 0, filename }]
        }));

        const response = await fetch(
            `${DISCORD_API_BASE}/channels/${channelId}/messages`,
            {
                method: 'POST',
                headers: { 'Authorization': `Bot ${botToken}` },
                body: formData
            }
        );

        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            return { success: false, error: err.message || `HTTP ${response.status}`,
                canFallback: [400, 401, 403, 404, 413].includes(response.status) };
        }

        const message = await response.json();
        const attachmentInfo = getAttachmentInfo(message);
        if (!attachmentInfo) {
            return { success: false, error: '未获取到 Discord 附件信息' };
        }

        return {
            success: true,
            channelId: message.channel_id,
            messageId: message.id,
            attachmentId: attachmentInfo.attachmentId,
            filename: attachmentInfo.filename,
            size: attachmentInfo.size,
            sourceUrl: attachmentInfo.url
        };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * @param {string} channelId
 * @param {string} messageId
 * @param {string} botToken
 * @returns {Promise<DiscordAttachmentInfo | null>}
 */
async function getDiscordFileViaBot(channelId, messageId, botToken) {
    const response = await fetch(
        `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`,
        { headers: { 'Authorization': `Bot ${botToken}` } }
    );

    if (!response.ok) {
        if (response.status === 404) return null;
        throw new Error(`Discord Bot API error: ${response.status}`);
    }

    const message = await response.json();
    return getAttachmentInfo(message);
}

/**
 * @param {string} messageId
 * @param {string} webhookUrl
 * @returns {Promise<DiscordAttachmentInfo | null>}
 */
async function getDiscordFileViaWebhook(messageId, webhookUrl) {
    const messageUrl = buildWebhookMessageUrl(webhookUrl, messageId);
    const response = await fetch(messageUrl.toString());

    if (!response.ok) {
        if (response.status === 404) return null;
        throw new Error(`Discord Webhook API error: ${response.status}`);
    }

    const message = await response.json();
    return getAttachmentInfo(message);
}

/**
 * 获取 Discord 文件可访问 URL。
 * 先尝试 Bot 查询，再回退到 Webhook 查询，解决“上传成功但读取失败”链路不一致问题。
 * @param {string} channelId
 * @param {string} messageId
 * @param {any} env
 * @returns {Promise<DiscordAttachmentInfo | null>}
 */
export async function getDiscordFileUrl(channelId, messageId, env) {
    /** @type {string[]} */
    const lookupErrors = [];
    let attempted = false;

    if (env.DISCORD_BOT_TOKEN && channelId) {
        attempted = true;
        try {
            const file = await getDiscordFileViaBot(channelId, messageId, env.DISCORD_BOT_TOKEN);
            if (file) return file;
        } catch (error) {
            lookupErrors.push(`bot=${error.message}`);
        }
    }

    if (env.DISCORD_WEBHOOK_URL) {
        attempted = true;
        try {
            const file = await getDiscordFileViaWebhook(messageId, env.DISCORD_WEBHOOK_URL);
            if (file) return file;
        } catch (error) {
            lookupErrors.push(`webhook=${error.message}`);
        }
    }

    if (!attempted) {
        throw new Error('未配置 DISCORD_BOT_TOKEN 或 DISCORD_WEBHOOK_URL，无法获取 Discord 文件');
    }

    if (lookupErrors.length > 0) {
        throw new Error(`Discord 文件查询失败: ${lookupErrors.join(' | ')}`);
    }

    return null;
}

/**
 * 删除 Discord 消息（附件随消息删除）。
 * @param {string} channelId
 * @param {string} messageId
 * @param {any} env
 * @param {DiscordDeleteOptions} [options]
 * @returns {Promise<boolean>}
 */
export async function deleteDiscordMessage(channelId, messageId, env, { missingIsSuccess = false, mode, webhookId } = {}) {
    const signal = AbortSignal.timeout(12_000);
    /**
     * @param {string} url
     * @param {Record<string, string>} [headers]
     * @returns {Promise<boolean>}
     */
    const remove = async (url, headers) => {
        try {
            const response = await fetch(url, { method: 'DELETE', headers, signal, redirect: 'manual' });
            if (response.ok) return true;
            if (missingIsSuccess && response.status === 404) {
                const error = await response.json().catch(() => null);
                return error?.code === 10008; // Unknown Message. Unknown Channel/Webhook are ambiguous.
            }
        } catch {
            return false;
        }
        return false;
    };

    const configuredWebhook = discordWebhookId(env.DISCORD_WEBHOOK_URL);
    const confirmedWebhook = webhookId ? webhookId === configuredWebhook :
        envValue(env, 'ALLOW_UNVERIFIED_LEGACY_PURGE').toLowerCase() === 'true';
    if (mode === 'webhook' && configuredWebhook && confirmedWebhook) {
        const url = buildWebhookMessageUrl(env.DISCORD_WEBHOOK_URL, messageId);
        if (await remove(url.toString())) return true;
    }
    if (env.DISCORD_BOT_TOKEN && channelId) {
        const url = `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`;
        return remove(url, { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` });
    }
    return false;
}

/**
 * 检查 Discord 连接状态。
 * @param {any} env
 * @returns {Promise<DiscordConnection>}
 */
export async function checkDiscordConnection(env) {
    /** @type {DiscordConnectionInfo | null} */
    let webhookInfo = null;
    /** @type {DiscordConnectionInfo | null} */
    let botInfo = null;

    if (env.DISCORD_WEBHOOK_URL) {
        try {
            const response = await fetch(env.DISCORD_WEBHOOK_URL);
            if (response.ok) {
                const data = await response.json();
                webhookInfo = {
                    mode: 'webhook',
                    name: data.name,
                    channelId: data.channel_id
                };
            }
        } catch (e) {
            // ignore
        }
    }

    if (env.DISCORD_BOT_TOKEN) {
        try {
            const response = await fetch(`${DISCORD_API_BASE}/users/@me`, {
                headers: { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}` }
            });
            if (response.ok) {
                const data = await response.json();
                botInfo = {
                    mode: 'bot',
                    name: data.username,
                    channelId: env.DISCORD_CHANNEL_ID
                };
            }
        } catch (e) {
            // ignore
        }
    }

    if (webhookInfo && botInfo) {
        return {
            connected: true,
            mode: 'bot+webhook',
            name: `${botInfo.name} / ${webhookInfo.name}`,
            channelId: botInfo.channelId || webhookInfo.channelId
        };
    }

    if (botInfo) return { connected: true, ...botInfo };
    if (webhookInfo) return { connected: true, ...webhookInfo };
    return { connected: false };
}
