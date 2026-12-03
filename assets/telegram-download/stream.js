// Serves completed OPFS downloads as attachments and releases the source file
// after the browser has consumed the stream or cancelled it.
const pending = new Map();
const fileKey = /^\d{13}-[a-f0-9-]{36}$/;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

self.addEventListener('message', event => {
  const port = event.ports[0];
  const { id, fileName } = event.data || {};
  if (!port || typeof id !== 'string' || !fileKey.test(id) || pending.has(id)) return;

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
  if (event.request.method !== 'GET' || !fileKey.test(id)) return;
  const session = pending.get(id);
  pending.delete(id);
  event.respondWith(session ? serveFile(id, session) : new Response(null, { status: 404 }));
});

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
    const filename = encodeURIComponent(String(session.fileName || 'download').toWellFormed())
      .replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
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
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(file.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    await stop(false);
    return new Response(null, { status: 503 });
  }
}
