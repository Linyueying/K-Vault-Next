// @ts-check
// Negotiate and render the Telegram browser landing page. Never fetches file bytes.
import { getRuntimeConfig } from '../runtime-config.js';
import { getMimeType, preventDownloadPageCaching } from './responses.js';

/** @param {Request} request @returns {boolean} */
export function isBrowserFileNavigation(request) {
  const { headers } = request;
  const mode = headers.get('Sec-Fetch-Mode')?.toLowerCase();
  const destination = headers.get('Sec-Fetch-Dest')?.toLowerCase();
  if (headers.get('X-Requested-With')?.toLowerCase() === 'xmlhttprequest' ||
      (destination === 'empty' && (mode === 'cors' || mode === 'same-origin'))) {
    return false;
  }

  const agent = headers.get('User-Agent') || '';
  if (!agent.trim() ||
      /\b(?:curl|wget|aria2|IDM|FDM|Thunder|Internet Download Manager|HTTPie|PostmanRuntime|python-requests|libwww-perl|okhttp|Go-http-client|Node|node-fetch|undici|axios)\b/i.test(agent)) {
    return false;
  }

  const acceptedTypes = (headers.get('Accept') || '').toLowerCase().split(',')
    .map(entry => entry.split(';', 1)[0].trim())
    .filter(Boolean);
  if (acceptedTypes.length && acceptedTypes.every(type =>
    type === 'application/json' || type === 'application/octet-stream')) {
    return false;
  }

  return /\b(?:Via|Mozilla|AppleWebKit|Gecko|CriOS|FxiOS|Chrome|Chromium|Safari|Firefox|EdgA?|SamsungBrowser)\b/i.test(agent);
}

/**
 * Opt-in HTML presentation only, after the normal file access checks. Unknown parameters and
 * noninteractive/prerender navigations never initiate a transfer. Never applies to byte requests.
 * @param {Request} request
 * @param {boolean} publicFile Whether this is an unscoped immutable public file.
 * @returns {{autoLink?:boolean, autoPage?:boolean, autoStart?:boolean}}
 */
export function telegramAutoLinkOptions(request, publicFile) {
  const url = new URL(request.url), h = request.headers;
  if (!publicFile || !url.pathname.startsWith('/file/') || url.username || url.password ||
      h.has('Authorization') || !['', '?dl=1', '?autodownload=1'].includes(url.search)) return {};
  const autoPage = url.search === '?autodownload=1';
  return { autoLink: true, autoPage, autoStart: autoPage &&
    h.get('Sec-Fetch-Mode') === 'navigate' && h.get('Sec-Fetch-Dest') === 'document' &&
    h.get('Sec-Fetch-User') === '?1' && !h.has('Sec-Purpose') && !h.has('Purpose') };
}

export async function telegramLiveEnabled(env) {
  try { return (await getRuntimeConfig(env, 'download')).telegramLiveEnabled === true; }
  catch { return false; } // A settings outage must leave the existing download available.
}

/**
 * Android browsers may pass the URL to a separate process which cannot see
 * a Service Worker response. Via can also send a desktop UA and its package ID.
 * @param {Request} request
 * @param {boolean} eligible Whether this file can use a bounded HTTP attachment.
 * @returns {{telegramLiveEnabled:boolean, liveAttachment:boolean}}
 */
export function telegramLivePageOptions(request, eligible) {
  const ua = request.headers.get('User-Agent') || '';
  const external = /\bVia\b|;\s*wv\)/i.test(ua) ||
    /^mark\.via(?:\.gp)?$/i.test(request.headers.get('X-Requested-With') || '');
  return {
    telegramLiveEnabled: !external || eligible,
    liveAttachment: eligible && (external || /\bAndroid\b/i.test(ua)),
  };
}

/**
 * @param {string} fileName
 * @param {number} totalSize
 * @param {{adminReview?:boolean, telegramLiveEnabled?:boolean, liveAttachment?:boolean, autoLink?:boolean, autoPage?:boolean, autoStart?:boolean}} [options]
 * @returns {Response}
 */
export function telegramDownloadPage(fileName, totalSize, { adminReview = false, telegramLiveEnabled = false, liveAttachment = false, autoLink = false, autoPage = false, autoStart = false } = {}) {
  // The collect review handler does not supply the /file route's strong validators.
  const simple = autoLink && autoPage && !adminReview;
  const offerLive = telegramLiveEnabled === true && !adminReview && !simple;
  const liveNote = liveAttachment
    ? '流式下载由系统下载器接收。请在下载列表查看进度、暂停或取消下载。'
    : '流式下载不需要暂存整份文件。下载期间请保持此页面打开，最终保存结果以浏览器下载列表为准。';
  const name = String(fileName).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  const extension = /\.([a-z0-9]{1,12})$/i.exec(String(fileName))?.[1].toLowerCase() || '';
  const mediaType = getMimeType(fileName).split('/', 1)[0];
  const fileKind = ['audio', 'video', 'image'].includes(mediaType) ? mediaType
    : /^(?:zip|rar|7z|tar|gz|bz2|xz|tgz)$/.test(extension) ? 'archive'
    : extension === 'pdf' ? 'pdf'
    : /^(?:docx?|xlsx?|pptx?|odt|ods|txt|md|csv|epub)$/.test(extension) ? 'document' : 'file';
  const fileIcons = {
    audio: '<path d="M10 17V9l6-1v7m-6 2c0 .8-.7 1.5-1.7 1.5S7 18 7 17.4s.7-1.4 1.7-1.4H10Zm6-2c0 .8-.7 1.5-1.7 1.5s-1.3-.5-1.3-1.1.7-1.4 1.7-1.4H16Z"/>',
    video: '<path d="m10 10 5 3-5 3z"/>',
    image: '<path d="m7 17 3-3 2 2 2-2 3 3"/><circle cx="13" cy="10" r="1"/>',
    archive: '<path d="M12 4h2m-4 3h2m0 3h2m-4 3h2v5H9v-3z"/>',
    pdf: '<path d="M8 17c2.5-.8 4.5-3 4.5-5.5 0-1.2-1.2-1.2-1.2 0 0 2.3 2 5 3.7 5 1.3 0 1.2-1.6 0-1.6-2.6 0-5.2 1-6 2.6-.5.9-1.5.2-1-.5Z"/>',
    document: '<path d="M8 11h8M8 14h8m-8 3h5"/>',
    file: '<path d="M8 15h8"/>',
  };
  const size = totalSize >= 1024 * 1024
    ? `${(totalSize / (1024 * 1024)).toFixed(1)} MB`
    : totalSize >= 1024 ? `${(totalSize / 1024).toFixed(1)} KB` : `${totalSize} B`;
  const html = `<!doctype html>
<html lang="zh-CN" data-product-corners data-own-theme-toggle>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>下载 · ${name} · K-Vault</title>
<link rel="icon" href="/assets/img/favicon.ico">
<link rel="stylesheet" href="/assets/css/design-system.css">
<link rel="stylesheet" href="/assets/css/theme.css">
<link rel="stylesheet" href="/assets/css/transfer-console.css">
<link rel="stylesheet" href="/assets/css/direct-download.css">
<script src="/assets/js/theme.js"></script>
<script defer src="/assets/js/app-core.js"></script>
${adminReview ? '<script defer src="/assets/js/transfer-center.js"></script>' : ''}
${offerLive && !liveAttachment ? '<script defer src="/assets/js/telegram-live-session.js"></script>' : ''}
<script defer src="/assets/js/download-engine.js"></script>
<script defer src="/assets/js/direct-download.js"></script>
<script type="module" src="/assets/js/product-corner-path.js"></script>
</head>
<body>
<main class="card download-card" data-direct-download data-file-size="${totalSize}"${simple ? ' data-auto-page="true"' : ''}${simple && autoStart ? ' data-auto-start="true"' : ''}${adminReview ? ' data-admin-review="authenticated"' : ''}${offerLive && liveAttachment ? ' data-live-attachment="true"' : ''}>
  <div class="download-topline">
    <p class="download-brand"><span aria-hidden="true">K</span> K-Vault</p>
    <span class="download-kicker">文件下载</span>
  </div>
  <header class="kv-transfer-card download-file">
    <div id="download-file-icon" class="kv-transfer-card__icon download-file-icon" data-kind="${fileKind}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7"/>
        ${fileIcons[fileKind]}
      </svg>
    </div>
    <div class="kv-transfer-card__body">
      <h1 class="kv-transfer-card__name" id="file-name">${name}</h1>
      <div class="kv-transfer-card__meta">
        <span>${size}</span>
        <span>${extension ? extension.toUpperCase() : '文件'}</span>
      </div>
    </div>
  </header>

  ${simple ? `<div class="download-simple-status">
    <p id="download-status" role="status">尚未启动下载。若无反应，请检查浏览器脚本或打开普通下载页。</p>
    <p id="download-detail"></p>
    <a id="download-auto-manual" class="btn" href="?">打开普通下载页</a>
  </div>` : `<div class="kv-transfer-card kv-transfer-card--stack download-meter">
    <div class="download-meter-heading">
      <p class="kv-transfer-card__name" id="download-status" role="status">等待下载</p>
      <span class="kv-transfer-card__status kv-transfer-card__status--info" id="download-percent" aria-hidden="true">0%</span>
    </div>
    <progress class="download-visually-hidden" id="download-progress" max="${totalSize}" value="0" aria-label="下载进度"></progress>
    <div class="progress kv-transfer-progress" aria-hidden="true"><div class="progress__val" id="download-fill"></div></div>
    <div class="kv-transfer-card__meta download-meter-footer">
      <p id="download-bytes">0 B / ${size}</p>
      <p id="download-detail"></p>
    </div>
    ${offerLive ? '<p class="kv-transfer-card__meta" id="download-live-counts" hidden></p>' : ''}
  </div>`}

  <div class="download-feedback" id="download-feedback" hidden>
    <svg class="download-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <g data-symbol="success"><circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/></g>
      <g data-symbol="notice"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></g>
      <g data-symbol="error"><circle cx="12" cy="12" r="9"/><path d="M12 8v5m0 3h.01"/></g>
    </svg>
    <div class="download-feedback-copy">
      <strong id="download-feedback-title"></strong>
      <p id="download-feedback-message"></p>
      <p id="download-reference" hidden>下载编号 <code id="download-reference-id"></code></p>
      <button class="btn btn--sm download-copy" id="download-copy" type="button" hidden>复制链接</button>
      <p id="download-copy-status" role="status"></p>
    </div>
  </div>

  <div class="kv-transfer-card__actions download-actions">
    <button class="btn btn--primary" id="download-start" type="button"${simple ? ' hidden' : ''} disabled>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>
      </svg>
      <span id="download-start-label">开始下载</span>
    </button>
    <button class="btn" id="download-browser-save" type="button" hidden disabled>由浏览器保存</button>
    ${offerLive ? '<button class="btn" id="download-live" type="button" aria-describedby="download-live-note" hidden disabled>流式下载（实验）</button>' : ''}
    <button class="btn btn--primary" id="download-pause" type="button"
      aria-describedby="download-session-note" hidden disabled>
      <svg class="download-pause-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
        <path d="M9 5v14m6-14v14"/>
      </svg>
      <svg class="download-resume-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 5 11 7-11 7z"/>
      </svg>
      <span id="download-pause-label">暂停</span>
    </button>
    <button class="btn" id="download-cancel" aria-describedby="download-session-note"
      type="button" hidden disabled>取消下载</button>
  </div>
  ${offerLive ? '<p class="download-session-note" id="download-live-note" hidden>' + liveNote + '</p>' : ''}
  ${autoLink && !adminReview && !simple ? '<p class="download-session-note"><button class="btn btn--sm" type="button" id="download-auto-copy">复制自动下载链接</button> <span id="download-auto-copy-status" role="status"></span> <a href="?autodownload=1" id="download-auto-link" hidden>打开或长按复制自动下载链接</a></p>' : ''}
  <p class="download-session-note" id="download-session-note">${simple ? '下载期间请保持此网页打开，不要刷新。' : '下载期间请保持此网页打开。可在本页暂停、继续。取消、刷新或关闭此页后，需重新下载。'}</p>
  <noscript><p class="download-session-note">请启用 JavaScript 以分段下载此文件。</p></noscript>
</main>
</body>
</html>`;
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  preventDownloadPageCaching(headers);
  return new Response(html, { headers });
}
