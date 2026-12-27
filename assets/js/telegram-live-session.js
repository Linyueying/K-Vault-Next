// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
// Experimental, same-page sequential download. No provider URL, credentials or
// file contents are placed in the attachment URL or the control channel.
(function (scope) {
  'use strict';

  const TYPE = 'kvault.telegram.live';
  const VERSION = 1;
  const BASE = '/assets/telegram-download/';
  const noop = () => {};

  function supported() {
    try {
      return scope.isSecureContext === true && typeof navigator.serviceWorker?.register === 'function' &&
        typeof MessageChannel === 'function' && typeof TransformStream === 'function' &&
        typeof crypto.randomUUID === 'function' && typeof document.createElement === 'function';
    } catch { return false; }
  }

  function fault(code, message, attempted) {
    /** @type {Error & {code?:string, attachmentAttempted?:boolean}} */
    const error = new Error(message);
    error.code = code;
    error.attachmentAttempted = attempted;
    if (code === 'LIVE_STREAM_CANCELLED') error.name = 'AbortError';
    return error;
  }

  /** @param {Partial<LiveSessionOptions>} [options] Invalid/missing sizes reject before registration. @returns {Promise<BrowserLiveSession>} */
  function open({ size, fileName, signal, onAttachmentAttempt, registerTimeoutMs = 15000, startTimeoutMs = 20000 } = {}) {
    return new Promise((started, rejectStart) => {
      let attempted = false;
      let active = false;
      let ended = false;
      let handedOff = false;
      let closingWriter = false;
      let worker, port, peer, frame, timer, readable, writer, output, id;
      let complete, rejectDone;
      /** @type {Promise<void>} */
      const done = new Promise((resolve, reject) => { complete = resolve; rejectDone = reject; });
      // The browser may cancel before the caller even receives the started session.
      done.catch(noop);

      function interrupted() {
        return attempted
          ? fault('LIVE_STREAM_INTERRUPTED', '流式下载已中断，请检查浏览器下载列表', true)
          : fault('LIVE_STREAM_UNAVAILABLE', '当前浏览器无法启动实验流式下载', false);
      }
      function cancel() { end(fault('LIVE_STREAM_CANCELLED', '已取消流式下载', attempted)); }
      function abort(reason) {
        if (!reason || reason.name === 'AbortError') cancel();
        else end(interrupted());
      }
      function message(state) { return { type: TYPE, version: VERSION, id, state }; }

      // Mark terminal first; notify the consumer AND break local backpressure
      // synchronously. Never await a stalled writer before cancelling its reader.
      function end(error, legacy = false) {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        scope.removeEventListener?.('pagehide', cancel);
        worker?.removeEventListener?.('statechange', onState);
        if (error) {
          try { port?.postMessage(legacy ? 'cancel' : message(error.name === 'AbortError' ? 'cancelled' : 'failed')); } catch { /* peer gone */ }
          output?.error(error);
          if (!handedOff && readable && !readable.locked) readable.cancel(error).catch(noop);
          if (writer) writer.abort(error).catch(noop);
        }
        if (port) {
          port.onmessage = port.onmessageerror = null;
          port.removeEventListener('close', onPortClose);
          port.close();
        }
        if (!handedOff) peer?.close();
        frame?.remove();
        writer?.releaseLock();
        if (error) {
          rejectStart(error);
          rejectDone(error);
        } else {
          complete();
        }
      }
      function onPortClose() { end(interrupted()); }
      function deadline(ms) {
        clearTimeout(timer);
        timer = setTimeout(() => end(interrupted()), ms);
      }

      function onMessage(event) {
        if (ended) return;
        const data = event.data;
        // An old OPFS worker accepts unknown registration shapes and sends
        // this string. Explicitly release its entry; do NOT create the iframe.
        if (data === 'ready' && !attempted) { end(interrupted(), true); return; }
        if (!data || data.type !== TYPE || data.version !== VERSION || data.id !== id) return;
        if (data.state === 'registered' && !attempted) {
          try {
            frame = document.createElement('iframe');
            frame.hidden = true;
            frame.referrerPolicy = 'no-referrer';
            deadline(startTimeoutMs);
            attempted = true; // Navigation may already create a download, even with zero emitted bytes.
            try { onAttachmentAttempt?.(); } catch { /* observer only */ }
            if (ended) return;
            frame.src = BASE + id;
            document.body.appendChild(frame);
          } catch { end(interrupted()); }
        } else if (data.state === 'started' && attempted && !active) {
          active = true;
          clearTimeout(timer); // No idle-transfer deadline: pause, backpressure and 429 may be long.
          started({
            writer: {
              write(bytes) {
                if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]') {
                  const error = interrupted();
                  end(error);
                  return Promise.reject(error);
                }
                // Stream transfer serializes each backing buffer, not just the
                // view. Never copy an entire physical part per output block or
                // send unrelated bytes outside the intended slice to the worker.
                return writer.write(bytes.byteLength === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes));
              },
              close() { closingWriter = true; return writer.close(); },
              abort,
            },
            done, abort,
          });
        } else if (data.state === 'done') {
          if (!active || !closingWriter) end(interrupted());
          else end();
        } else if (data.state === 'cancelled') {
          cancel();
        } else if (data.state === 'failed') {
          end(interrupted());
        }
      }

      function onState() {
        if (ended || !worker) return;
        if (worker.state === 'redundant') { end(interrupted()); return; }
        if (worker.state !== 'activated' || handedOff) return;
        try {
          const stream = new TransformStream({ start(controller) { output = controller; } });
          readable = stream.readable;
          writer = stream.writable.getWriter();
          writer.closed.catch(noop);
          const channel = new MessageChannel();
          port = channel.port1; peer = channel.port2;
          port.onmessage = onMessage;
          port.onmessageerror = onPortClose;
          port.addEventListener('close', onPortClose);
          // A real transfer + matching ACK (not API detection) proves support.
          worker.postMessage({ type: TYPE, version: VERSION, id, fileName: fileName || 'download', size, readable },
            [readable, peer]);
          handedOff = true;
        } catch { end(interrupted()); }
      }

      if (signal?.aborted) { cancel(); return; }
      if (!Number.isSafeInteger(size) || size <= 0 || (fileName != null && typeof fileName !== 'string')) {
        end(fault('LIVE_STREAM_INVALID', '无效的流式下载信息', false));
        return;
      }
      if (!supported()) { end(interrupted()); return; }
      signal?.addEventListener('abort', cancel, { once: true });
      scope.addEventListener?.('pagehide', cancel, { once: true });
      // Bound register() as well as worker activation and protocol confirmation.
      deadline(registerTimeoutMs);
      try {
        id = Date.now() + '-' + crypto.randomUUID();
        navigator.serviceWorker.register(BASE + 'stream.js').then(registration => {
          if (ended) return;
          worker = registration.active || registration.installing || registration.waiting;
          if (!worker) { end(interrupted()); return; }
          worker.addEventListener('statechange', onState);
          onState();
        }).catch(() => end(interrupted()));
      } catch { end(interrupted()); }
    });
  }

  scope.KVaultTelegramLiveSession = Object.freeze({ supported, open });
})(window);
