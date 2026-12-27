// @ts-check

/**
 * Non-browser clients can omit provenance headers. Reject conflicting browser
 * signals, including sibling origins. WebAuthn always requires an explicit origin.
 * @param {Request} request
 * @param {string} [requiredOrigin]
 * @returns {boolean}
 */
export function validAuthOrigin(request, requiredOrigin) {
  const origin = request.headers.get('Origin');
  const site = request.headers.get('Sec-Fetch-Site');
  if (site !== null && site !== 'same-origin') return false;
  if (requiredOrigin !== undefined) return origin === requiredOrigin;
  const expected = new URL(request.url).origin;
  if (origin !== null) return origin === expected;
  const referer = request.headers.get('Referer');
  if (referer === null) return true;
  try {
    return new URL(referer).origin === expected;
  } catch {
    return false;
  }
}

/**
 * Enforce the byte limit while reading, including chunked bodies without a declared length.
 * @param {Request} request
 * @returns {Promise<{body: Record<string, any>, status: 200} | {body?: never, status: 400|413|415}>}
 */
export async function readAuthJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return { status: 415 };
  }
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 32_768) return { status: 413 };
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400 };
    return { body, status: 200 };
  } catch {
    return { status: 400 };
  } finally {
    await reader.cancel().catch(() => {});
  }
}
