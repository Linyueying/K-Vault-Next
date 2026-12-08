import { envValue } from './env-config.js';

// This module exists only in the main-derived emergency rollback build.
// It deliberately provides no "enable" option: writes resume on the corrected
// release, not by disabling the guard on an incompatible worker.
const READ_API = new Set([
  // Recorded health uses /api/version. Old /api/status could sweep uploads,
  // and /api/admin/db-status?apply=1 could write schema metadata on GET.
  '/api/version', '/api/site-branding', '/api/share-info',
  '/api/auth/check', '/api/manage/login', '/api/manage/list',
  '/api/v1/files', '/api/v1/me', '/api/v1/capabilities',
]);
const AUTH_SESSION = new Set(['/api/auth/login', '/api/auth/logout']);
const WEBHOOK = '/api/telegram/webhook';
const READ = new Set(['GET', 'HEAD', 'OPTIONS']);
const inPath = (path, base) => path === base || path.startsWith(base + '/');
export const COLLECT_FRAGMENT_PREFIX = 'kvault-collect-';
const ACCEPTED_KEY = /^collect-[a-f0-9]{32}\.bin$/i;

export function rollbackRouteAllowed(paths, method) {
  return paths.every(value => {
    const path = value.replace(/\/+$/, '') || '/';
    if (path === WEBHOOK) return method === 'POST' || READ.has(method);
    if (AUTH_SESSION.has(path)) return method === 'POST' || READ.has(method);
    if (inPath(path, '/dav')) return READ.has(method) || method === 'PROPFIND';
    if (!READ.has(method)) return false;

    if (path === '/collect' || path === '/collect.html' ||
        path === '/collect-admin' || path === '/collect-admin.html' ||
        inPath(path, '/upload') || path === '/upload.html' || inPath(path, '/mcp')) return false;
    if (inPath(path, '/api')) return READ_API.has(path) ||
      path.startsWith('/api/file-info/') || path.startsWith('/api/v1/file/');
    return true;
  });
}

export function rollbackUnavailable(method = 'GET') {
  return new Response(method === 'HEAD' ? null : JSON.stringify({
    code: 'COMPAT_ROLLBACK_UNAVAILABLE',
    error: '暂时处于只读兼容模式，此操作须等恢复新版后继续。',
  }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'CDN-Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-store',
    },
  });
}

export function rollbackNoStore(response) {
  if (!response?.headers) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function fragmentName(name) {
  return typeof name === 'string' && name.startsWith(COLLECT_FRAGMENT_PREFIX);
}

export function isIntakeFragmentMessage(message) {
  return [message.caption, message.document?.file_name, message.video?.file_name,
    message.audio?.file_name, message.animation?.file_name, message.voice?.file_name,
    message.video_note?.file_name, message.sticker?.file_name].some(fragmentName);
}

// Cover native accepted records, older stripped identities with the reserved key,
// and quarantined provider fragment names that were previously indexed by old main.
export function isRollbackTelegramIntake(metadata, key = '') {
  if (metadata && Object.hasOwn(metadata, 'collectTelegram')) return true;
  if (fragmentName(metadata?.fileName)) return true;
  const storage = String(metadata?.storageType || metadata?.storage || '').toLowerCase();
  return (!storage || storage === 'telegram' || storage === 'kv') && ACCEPTED_KEY.test(String(key));
}

export function intakeIdentityMatches(env, identity) {
  const token = envValue(env, 'TG_BOT_TOKEN');
  const chat = envValue(env, 'TG_CHAT_ID');
  const bot = /^([1-9]\d{2,15}):[A-Za-z0-9_-]{16,128}$/.exec(token)?.[1];
  return Boolean(identity && bot && chat && bot === String(identity.botId) && chat === String(identity.chatId));
}
