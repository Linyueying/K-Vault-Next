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

// 注意：本函数只在 complete 的「R2 合并结果核对」恢复路径使用
// （mp.complete 抛错但对象已存在时，逐片确认合并结果）。
// 分片上行热路径（chunk.js / telegram-transfer.js）禁止调用：对整片做摘要
// 会额外占用内存与 CPU，是 Workers 触发 1102（128MB / CPU 上限）的直接诱因。
// 上行完整性改为：HTTPS + FixedLengthStream 精确长度 + R2 ETag + 客户端
// X-Chunk-SHA256 回执（仅比对元数据，不重算正文）。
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
