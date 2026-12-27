// @ts-check
import { onRequestPost as directUpload } from '../../../upload.js';
import { onRequestPost as urlUpload } from '../../upload-from-url.js';
import { onRequestPost as init } from '../../chunked-upload/init.js';
import { onRequestPost as prepare } from '../../chunked-upload/prepare.js';
import { onRequestPost as chunk } from '../../chunked-upload/chunk.js';
import { onRequestPost as complete } from '../../chunked-upload/complete.js';
import { onRequestPost as abort } from '../../chunked-upload/abort.js';
import { getConfiguredUploadBackends, getUploadLimits } from '../../../utils/upload-capabilities.js';

/** @type {ReadonlyArray<readonly ['telegram'|'r2'|'s3'|'discord'|'huggingface'|'webdav'|'github', string]>} */
const nodes = [
  ['telegram', 'Telegram'], ['r2', 'R2'], ['s3', 'S3'],
  ['discord', 'Discord'], ['huggingface', 'Hugging Face'],
  ['webdav', 'WebDAV'], ['github', 'GitHub'],
];
const operations = new Map([
  // Recheck inside direct upload too: do not fall back to guest privileges
  // if the original session can no longer be verified.
  ['direct', context => directUpload(context, { adminOnly: true })],
  ['url', context => urlUpload(context, { adminOnly: true })],
  ['init', init], ['prepare', prepare], ['chunk', chunk], ['complete', complete], ['abort', abort],
]);

/** @param {unknown} body @param {number} [status] */
function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** @param {{data?:{manageAuth?:{authenticated?:boolean}}}} context */
function isAdmin(context) {
  // Server-side identity from /api/manage/_middleware.js, never a client flag.
  return context.data?.manageAuth?.authenticated === true;
}

export function onRequestGet(context) {
  if (!isAdmin(context)) return json({ code: 'LOGIN_REQUIRED' }, 401);
  if (context.params?.operation !== 'options') return json({ code: 'NOT_FOUND' }, 404);
  const configured = getConfiguredUploadBackends(context.env);
  const limits = getUploadLimits(context.env);
  const options = nodes.filter(([id]) => configured[id]).map(([id, label]) => {
    const { directThreshold, maxBytes, supportsChunkUpload } = limits[id];
    const capability = limits[id].streamDirect ? { streamDirect: true } : {};
    return { id, label, ...capability, directThreshold, maxBytes, supportsChunkUpload,
      ...(id === 's3' && { stagedMaxBytes: limits.s3.stagedMaxBytes }),
      ...(limits[id].nativeMultipart && { nativeMultipart: limits[id].nativeMultipart }) };
  });
  return json({ options });
}

export function onRequestPost(context) {
  if (!isAdmin(context)) return json({ code: 'LOGIN_REQUIRED' }, 401);
  if (context.request.headers.get('Origin') !== new URL(context.request.url).origin) {
    return json({ code: 'SAME_ORIGIN_REQUIRED' }, 403);
  }
  const handler = operations.get(context.params?.operation);
  if (!handler) return json({ code: 'NOT_FOUND' }, 404);
  return handler(context);
}
