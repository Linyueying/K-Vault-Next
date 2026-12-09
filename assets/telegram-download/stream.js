// Scoped, one-use attachment URLs. Old pages register an OPFS file; opted-in
// pages transfer a live ReadableStream instead. Neither mode fetches a source URL.
const BASE = '/assets/telegram-download/';
const LIVE = 'kvault.telegram.live';
const VERSION = 1;
const liveKey = /^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const recentlyClosed = new Map(); // Replay guard: opaque IDs only, never a stream/port.
const pending = new Map();
const fileKey = /^\d{13}-[a-f0-9-]{36}$/;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

function packet(id, state) { return { type: LIVE, version: VERSION, id, state }; }
function post(port, data) { try { port?.postMessage(data); } catch { /* peer gone */ } }
function cancelStream(stream) {
  try { stream?.cancel().catch(() => {}); } catch { /* not a usable stream */ }
}
function sameOrigin(event) {
  const origin = self.location?.origin;
  if (!origin) return true;
  if (event.origin && event.origin !== origin) return false;
  try { return !event.source?.url || new URL(event.source.url).origin === origin; }
  catch { return false; }
}
function rememberClosed(id) {
  recentlyClosed.set(id, Date.now() + 60000);
  if (recentlyClosed.size > 256) recentlyClosed.delete(recentlyClosed.keys().next().value);
}

self.addEventListener('message', event => {
  const port = event.ports?.[0];
  const { id, fileName, type, version, size, readable } = event.data || {};
  // A typed registration must never be interpreted as an old OPFS request.
  const typed = type !== undefined || version !== undefined || readable !== undefined;
  const available = port && typeof id === 'string' && fileKey.test(id) && !pending.has(id) &&
    !(recentlyClosed.get(id) > Date.now()) && sameOrigin(event);
  if (typed) {
    if (!available || type !== LIVE || version !== VERSION || !liveKey.test(id) ||
        !Number.isSafeInteger(size) || size <= 0 || typeof fileName !== 'string' ||
        !(readable instanceof ReadableStream) || readable.locked) {
      cancelStream(readable);
      post(port, packet(typeof id === 'string' && liveKey.test(id) ? id : null, 'failed'));
      port?.close();
      return;
    }
    registerLive(event, port, id, fileName, size, readable);
    return;
  }
  if (!available) { port?.close(); return; }
  let finish;
  event.waitUntil(new Promise(resolve => { finish = resolve; }));
  const timeout = setTimeout(() => close(false), 15000);
  const session = { fileName, attachCancel };
  let cancel;
  let closed = false;

  function close(ok) {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    pending.delete(id);
    port.postMessage(ok ? 'done' : 'failed');
    port.close();
    finish();
  }

  function attachCancel(handler) {
    clearTimeout(timeout);
    cancel = handler;
    port.postMessage('started');
    return close;
  }

  port.onmessage = () => {
    if (cancel) void cancel();
    else close(false);
  };
  pending.set(id, session);
  port.postMessage('ready');
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const id = url.pathname.split('/').pop();
  if ((self.location?.origin && url.origin !== self.location.origin) || !url.pathname.startsWith(BASE) ||
      url.pathname === BASE + 'stream.js') return;
  const session = fileKey.test(id) && url.pathname === BASE + id && !url.search && pending.get(id);
  const reject = (status, headers = {}) => event.respondWith(new Response(null, {
    status, headers: { 'Cache-Control': 'no-store', ...headers },
  }));
  if (!session || session.claimed) { reject(404); return; }
  // HEAD, speculative Range retries and other probes cannot claim or replay the attachment.
  if (event.request.method !== 'GET') { reject(405, { Allow: 'GET' }); return; }
  const headers = event.request.headers;
  if (headers.has('Range')) {
    reject(416, session.size ? { 'Content-Range': 'bytes */' + session.size } : {});
    return;
  }
  if (/prefetch|prerender/i.test([headers.get('Sec-Purpose'), headers.get('Purpose')].join(' '))) {
    reject(404); return;
  }
  session.claimed = true;
  if (session.serve) {
    event.waitUntil?.(session.lifetime);
    event.respondWith(session.serve());
  } else {
    event.respondWith(serveFile(id, session));
  }
});

function attachmentHeaders(fileName, size) {
  const filename = encodeURIComponent(String(fileName || 'download').toWellFormed())
    .replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(size),
    'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
    'Cache-Control': 'no-store',
  };
}

function registerLive(event, port, id, fileName, size, readable) {
  const reader = readable.getReader();
  let finish;
  const lifetime = new Promise(resolve => { finish = resolve; });
  event.waitUntil(lifetime);
  const timer = setTimeout(() => stop('failed'), 15000); // unclaimed only
  let controller, ended = false, emitted = 0;
  const session = { serve, size, lifetime };
  pending.set(id, session);

  function stop(state) {
    if (ended) return;
    ended = true;
    pending.delete(id);
    rememberClosed(id);
    clearTimeout(timer);
    // Notify before cancelling the source so the producer can distinguish a
    // browser cancellation from a read error while its write is backpressured.
    post(port, packet(id, state));
    if (state !== 'done') {
      const error = new Error(state === 'cancelled' ? 'Download cancelled' : 'Download interrupted');
      if (state === 'cancelled') error.name = 'AbortError';
      controller?.error(error);
      reader.cancel(error).catch(() => {});
    }
    reader.releaseLock();
    port.onmessage = port.onmessageerror = null;
    port.removeEventListener('close', onPortClose);
    port.close();
    finish();
  }
  function onPortClose() { stop('failed'); }
  port.onmessage = ({ data }) => {
    if (data?.type !== LIVE || data.version !== VERSION || data.id !== id) return;
    if (data.state === 'cancelled' || data.state === 'failed') stop(data.state);
  };
  port.onmessageerror = onPortClose;
  port.addEventListener('close', onPortClose);
  post(port, packet(id, 'registered'));

  function serve() {
    clearTimeout(timer);
    try {
      const body = new ReadableStream({
        start(value) { controller = value; },
        async pull() {
          try {
            const { done, value } = await reader.read();
            if (ended) return;
            if (done || !(value instanceof Uint8Array) || value.byteLength > size - emitted) {
              stop('failed'); // short EOF, non-bytes or overflow
              return;
            }
            if (value.byteLength === 0) return;
            if (value.byteLength === size - emitted) {
              // Browsers can stop pulling at Content-Length. Confirm source EOF
              // *before* releasing the final block, without waiting for another pull.
              let tail;
              do {
                tail = await reader.read();
                if (ended) return;
                if (!tail.done && (!(tail.value instanceof Uint8Array) || tail.value.byteLength !== 0)) {
                  stop('failed'); return;
                }
              } while (!tail.done);
              controller.enqueue(value);
              emitted += value.byteLength;
              controller.close();
              stop('done');
            } else {
              controller.enqueue(value);
              emitted += value.byteLength;
            }
          } catch { stop('failed'); }
        },
        cancel() { stop('cancelled'); },
      }, { highWaterMark: 0 });
      const response = new Response(body, { headers: attachmentHeaders(fileName, size) });
      post(port, packet(id, 'started'));
      return response;
    } catch {
      stop('failed');
      return new Response(null, { status: 503 });
    }
  }
}

async function serveFile(id, session) {
  let reader;
  let folder;
  let stopped = false;
  let streamController;
  const close = session.attachCancel(async () => {
    streamController?.error(new Error('Download cancelled'));
    await stop(false);
  });

  async function stop(ok) {
    if (stopped) return;
    stopped = true;
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (folder) await folder.removeEntry(id).catch(() => {});
    close(ok);
  }

  try {
    const root = await navigator.storage.getDirectory();
    folder = await root.getDirectoryHandle('kvault-telegram-downloads');
    const handle = await folder.getFileHandle(id);
    const file = await handle.getFile();
    if (stopped) return new Response(null, { status: 410 });
    reader = file.stream().getReader();
    return new Response(new ReadableStream({
      start(controller) { streamController = controller; },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (stopped) return;
          if (done) {
            await stop(true);
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          if (!stopped) {
            await stop(false);
            controller.error(error);
          }
        }
      },
      cancel() { return stop(false); },
    }), {
      headers: attachmentHeaders(session.fileName, file.size),
    });
  } catch {
    await stop(false);
    return new Response(null, { status: 503 });
  }
}
