// @ts-check
// HTTP-backed storage adapters. Keep each provider’s metadata, HEAD and Range behavior explicit.
import { getDiscordFileUrl } from '../discord.js';
import { upstreamByteLength } from '../download-length.js';
import { getGitHubFile } from '../github.js';
import { getHuggingFaceFile } from '../huggingface.js';
import { createS3Client } from '../s3client.js';
import { getWebDAVFile, headWebDAVFile } from '../webdav.js';
import {
  addResponseHeaders,
  errorResponse,
  getMimeType,
  headOnlyResponse,
  isHeadRequest,
} from './responses.js';

/** @typedef {import('../metadata-d1.js').FileMetadata} FileMetadata */
/** @typedef {import('../core-contracts.js').LegacyFileLookup<FileMetadata>} MetadataLookup */
/** @typedef {MetadataLookup & import('../s3-native-plan.js').S3Env} S3ReadEnv */
/** @typedef {import('../core-contracts.js').FileDeliveryAdapter<S3ReadEnv, FileMetadata>} S3Reader */

/** @param {Parameters<S3Reader>[0]} context @param {string} fileId @param {Parameters<S3Reader>[2]} [record] @returns {ReturnType<S3Reader>} */
export async function handleS3File(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['s3:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const s3Key = record.metadata.s3Key || fileId.replace(/^s3:/, '');
  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const s3 = createS3Client(env);

  // HEAD 只问「在不在、多大」：走 S3 的 HeadObject，不要把整个对象拉回来。
  if (isHeadRequest(request)) {
    try {
      const meta = await s3.headObject(s3Key);
      if (!meta) return errorResponse('File not found in S3', 404);
      return headOnlyResponse(fileName, mimeType, meta.contentLength);
    } catch (error) {
      console.warn('S3 headObject failed:', error?.message || error);
      return errorResponse(`S3 元数据探测失败: ${error?.message || error}`, 502);
    }
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await s3.getObject(s3Key, rangeHeader ? { range: rangeHeader } : {});

  if (!upstream) return errorResponse('File not found in S3', 404);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function handleDiscordFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['discord:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const { discordChannelId, discordMessageId } = record.metadata;
  if (!discordChannelId || !discordMessageId) {
    return errorResponse('Discord metadata incomplete', 500);
  }

  const fileInfo = await getDiscordFileUrl(discordChannelId, discordMessageId, env);
  if (!fileInfo) return errorResponse('File not found on Discord', 404);

  // HEAD 只问元数据：对附件直链发 HEAD，不下载字节
  if (isHeadRequest(request)) {
    try {
      const probe = await fetch(fileInfo.url, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
      if (!probe.ok && probe.status !== 206) {
        return errorResponse('File not found on Discord', probe.status === 404 ? 404 : 502);
      }
      return headOnlyResponse(
        record.metadata.fileName || fileInfo.filename || fileId,
        getMimeType(record.metadata.fileName || fileInfo.filename || fileId),
        upstreamByteLength(probe, fileInfo.size)
      );
    } catch (error) {
      console.warn('Discord HEAD failed:', error?.message || error);
      return errorResponse(`Discord 元数据探测失败: ${error?.message || error}`, 502);
    }
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await fetch(fileInfo.url, {
    headers: { 'Accept-Encoding': 'identity', ...(rangeHeader ? { Range: rangeHeader } : {}) },
  });

  if (!upstream.ok && upstream.status !== 206) {
    return errorResponse('Error fetching file from Discord', 502);
  }

  const fileName = record.metadata.fileName || fileInfo.filename || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream, fileInfo.size);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function handleHFFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['hf:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const hfPath = record.metadata.hfPath;
  if (!hfPath) return errorResponse('HuggingFace path missing', 500);

  // HEAD 只问元数据
  if (isHeadRequest(request)) {
    const probe = await getHuggingFaceFile(hfPath, env, { method: 'HEAD' });
    if (!probe.ok && probe.status !== 206) {
      return errorResponse('File not found on HuggingFace', probe.status || 404);
    }
    return headOnlyResponse(
      record.metadata.fileName || fileId,
      getMimeType(record.metadata.fileName || fileId),
      upstreamByteLength(probe)
    );
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await getHuggingFaceFile(hfPath, env, rangeHeader ? { range: rangeHeader } : {});

  if (!upstream.ok && upstream.status !== 206) {
    return errorResponse('File not found on HuggingFace', upstream.status || 404);
  }

  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function handleWebDAVFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['webdav:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const webdavPath = record.metadata.webdavPath || fileId.replace(/^webdav:/, '');
  if (!webdavPath) return errorResponse('WebDAV path missing', 500);

  // HEAD 只取响应头，不下载字节
  if (isHeadRequest(request)) {
    try {
      const meta = await headWebDAVFile(webdavPath, env);
      if (!meta) return errorResponse('File not found on WebDAV', 404);
      return headOnlyResponse(record.metadata.fileName || fileId, getMimeType(record.metadata.fileName || fileId), meta.contentLength);
    } catch (error) {
      console.warn('WebDAV HEAD failed:', error?.message || error);
      return errorResponse(`WebDAV 元数据探测失败: ${error?.message || error}`, 502);
    }
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await getWebDAVFile(webdavPath, env, rangeHeader ? { range: rangeHeader } : {});
  if (!upstream) return errorResponse('File not found on WebDAV', 404);

  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function handleGitHubFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['github:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const githubStorageKey = record.metadata.githubStorageKey || fileId.replace(/^github:/, '');
  const rangeHeader = request.headers.get('Range');
  const upstream = await getGitHubFile(
    githubStorageKey,
    record.metadata || {},
    env,
    rangeHeader ? { range: rangeHeader } : {}
  );

  if (!upstream) return errorResponse('File not found on GitHub', 404);

  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

/** @param {MetadataLookup} env @param {string} fileId @param {string[]} [prefixes] @returns {Promise<{metadata: FileMetadata|null}|null>} */
async function findRecordByPrefixes(env, fileId, prefixes = []) {
  if (!env.img_url) return null;

  // 并发探测：串行版本最坏要把 prefixes.length 次 KV 往返叠起来。
  // 命中判定仍按 prefixes 的原顺序取第一个，语义与串行版一致。
  const keys = prefixes.map((prefix) => `${prefix}${fileId}`);
  const probed = await Promise.all(
    keys.map((key) => env.img_url.getWithMetadata(key).catch(() => null))
  );
  return probed.find((record) => record?.metadata) || null;
}
