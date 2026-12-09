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

// Recovery only: a lost R2 Complete acknowledgement requires hashing each
// stored range, but nothing downstream needs its bytes. Do not hash uploads
// in flight or put a JS reader/relay between the range and the native sink.
export async function chunkStreamSha256(body) {
  const stream = new crypto.DigestStream('SHA-256');
  // A source error also aborts the sink. Observe both rejections, and wait
  // for the pipe (including cancellation) before inspecting its digest.
  const digest = stream.digest;
  digest.catch(() => {});
  await body.pipeTo(stream);
  return asHex(await digest);
}
