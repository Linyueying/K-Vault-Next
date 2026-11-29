export function normalizeRangeValidator(value) {
  const validator = typeof value === 'string' ? value.trim() : '';
  if (!validator || validator.length > 512) return '';
  if (/^"[^"\r\n]*"$/.test(validator)) return validator;
  return '';
}

export async function rangeUploadSourceId(url, validator) {
  if (typeof url !== 'string' || url.length > 8192) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  parsed.hash = '';
  const version = normalizeRangeValidator(validator);
  if (!version) return null;
  const input = JSON.stringify([parsed.href, version]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
