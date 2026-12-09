import { onRequestPost as directUpload } from '../../../upload.js';
import { onRequestPost as init } from '../../chunked-upload/init.js';
import { onRequestPost as prepare } from '../../chunked-upload/prepare.js';
import { onRequestPost as chunk } from '../../chunked-upload/chunk.js';
import { onRequestPost as complete } from '../../chunked-upload/complete.js';
import { onRequestPost as abort } from '../../chunked-upload/abort.js';
import { getConfiguredUploadBackends, getUploadLimits } from '../../../utils/upload-capabilities.js';
import { shouldWriteTelegramMetadata } from '../../../utils/telegram.js';

const nodes = [
  ['telegram', 'Telegram'], ['r2', 'R2'], ['s3', 'S3'],
  ['discord', 'Discord'], ['huggingface', 'Hugging Face'],
  ['webdav', 'WebDAV'], ['github', 'GitHub'],
];
const operations = new Map([
  // Recheck inside direct upload too: do not fall back to guest privileges
  // if the original session can no longer be verified.
  ['direct', context => directUpload(context, { adminOnly: true })],
  ['init', init], ['prepare', prepare], ['chunk', chunk], ['complete', complete], ['abort', abort],
]);

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function isAdmin(context) {
  // Server-side identity from /api/manage/_middleware.js, never a client flag.
  return context.data?.manageAuth?.authenticated === true;
}

export function onRequestGet(context) {
  if (!isAdmin(context)) return json({ code: 'LOGIN_REQUIRED' }, 401);
  if (context.params?.operation !== 'options') return json({ code: 'NOT_FOUND' }, 404);
  const configured = getConfiguredUploadBackends(context.env);
  const limits = getUploadLimits();
  const options = nodes.filter(([id]) => configured[id]).map(([id, label]) => {
    const { directThreshold, maxBytes, supportsChunkUpload } = limits[id];
    const capability = limits[id].streamDirect ? { streamDirect: true } : {};
    if (id === 'telegram' && (typeof context.env.DB?.prepare !== 'function' || !shouldWriteTelegramMetadata(context.env))) {
      return { id, label, ...capability, directThreshold, maxBytes: directThreshold, supportsChunkUpload: false };
    }
    return { id, label, ...capability, directThreshold, maxBytes, supportsChunkUpload };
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
