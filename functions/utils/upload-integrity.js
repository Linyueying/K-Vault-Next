export function isSampledUpload(fileId) {
  return typeof fileId === 'string' && /^sha256-sample-v1-[a-f0-9]{64}$/.test(fileId);
}

export function isChunkSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function asHex(digest) {
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function chunkSha256(bytes) {
  return asHex(await crypto.subtle.digest('SHA-256', bytes));
}

// Workers DigestStream preserves backpressure and avoids buffering a full R2
// or Telegram part on the edge. A mismatch errors the stream before EOF.
export function verifyChunkStream(body, expected) {
  const hash = new crypto.DigestStream('SHA-256');
  const sink = hash.getWriter();
  const digest = hash.digest;
  digest.catch(() => {});
  const source = body.getReader();
  const verification = { invalid: false };
  verification.body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await source.read();
        if (done) {
          await sink.close();
          verification.invalid = asHex(await digest) !== expected;
          if (verification.invalid) throw new Error('CHUNK_SHA256_MISMATCH');
          controller.close();
        } else {
          await sink.write(value);
          controller.enqueue(value);
        }
      } catch (error) {
        void source.cancel(error).catch(() => {});
        void sink.abort(error).catch(() => {});
        controller.error(error);
      }
    },
    async cancel(reason) {
      await Promise.allSettled([source.cancel(reason), sink.abort(reason)]);
    },
  }, { highWaterMark: 0 });
  return verification;
}
