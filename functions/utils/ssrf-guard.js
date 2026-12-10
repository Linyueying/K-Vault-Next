// @ts-check

/**
 * SSRF guard for remote URL imports (requirement #6).
 *
 * This is a lexical host and protocol policy, not a guarantee about the
 * network address chosen by fetch for a DNS name. Callers must revalidate
 * every redirect before fetching it.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.internal',
]);

/** @param {string} host @returns {number|null} */
function ipv4ToInt(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/** @param {number} value @returns {boolean} */
function isPrivateIPv4(value) {
  const a = (value / 16777216) | 0;               // first octet
  const second = (value / 65536) | 0;
  const b = second % 256;                         // second octet
  if (a === 0) return true;                       // 0.0.0.0/8 "this network"
  if (a === 10) return true;                      // RFC1918 10/8
  if (a === 127) return true;                     // loopback
  if (a === 169 && b === 254) return true;        // link-local + AWS/GCP metadata
  if (a === 172 && (b >= 16 && b <= 31)) return true; // RFC1918 172.16/12
  if (a === 192 && b === 168) return true;        // RFC1918 192.168/16
  if (a === 100 && (b >= 64 && b <= 127)) return true; // CGNAT 100.64/10
  if (a >= 224) return true;                      // multicast + reserved
  return false;
}

/**
 * Let the WHATWG URL implementation validate and serialize the IPv6 literal,
 * including compressed and dotted forms, then expand its 16-bit words.
 * @param {string} host IPv6 literal without brackets
 * @returns {number[]|null}
 */
function ipv6Words(host) {
  if (!/^[0-9a-f:.]+$/.test(host)) return null;
  let literal;
  try {
    literal = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = literal.split('::');
  const words = (/** @type {string} */ part) => part ? part.split(':').map(word => Number.parseInt(word, 16)) : [];
  const first = words(head);
  if (tail === undefined) return first;
  const last = words(tail);
  return [...first, ...Array(8 - first.length - last.length).fill(0), ...last];
}

/** @param {string} host @returns {boolean} */
function isPrivateIPv6(host) {
  const words = ipv6Words(host);
  if (!words) return true;
  const first = words[0];
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8

  // IPv4-mapped and deprecated IPv4-compatible literals share the IPv4
  // policy, including unspecified (::) and loopback (::1) in its 0/8 block.
  if (words.slice(0, 5).every(word => word === 0) && (words[5] === 0 || words[5] === 0xffff)) {
    return isPrivateIPv4(words[6] * 65536 + words[7]);
  }
  return false;
}

/**
 * Classify a literal or DNS name without making a network request.
 * A final DNS root dot does not change the host's policy classification.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isPrivateHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (host.includes(':')) {
    const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    return isPrivateIPv6(literal);
  }
  const name = host.replace(/\.+$/, '');
  if (!name) return true;
  if (BLOCKED_HOSTNAMES.has(name)) return true;
  if (name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal')) return true;
  const ipv4 = ipv4ToInt(name);
  return ipv4 != null && isPrivateIPv4(ipv4);
}

/**
 * @typedef {import('./core-contracts.js').RemoteImportErrorCode} RemoteImportErrorCode
 * @typedef {import('./core-contracts.js').Result<{url: URL}, RemoteImportErrorCode>} RemoteUrlValidation
 */

/**
 * Validate an https? URL for remote import.
 * @param {unknown} rawUrl
 * @returns {RemoteUrlValidation}
 */
export function validateRemoteUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'Invalid URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_URL', message: 'Only http/https URLs are allowed.' };
  }

  const hostname = parsed.hostname;
  if (!hostname) {
    return { ok: false, code: 'INVALID_URL', message: 'URL has no hostname.' };
  }
  if (isPrivateHost(hostname)) {
    return { ok: false, code: 'SSRF_BLOCKED', message: 'Requests to private, loopback or metadata addresses are blocked.' };
  }

  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    return { ok: false, code: 'INVALID_URL', message: 'Invalid port.' };
  }
  if (port !== 80 && port !== 443 && port !== 8080 && port !== 8443) {
    return { ok: false, code: 'SSRF_BLOCKED', message: 'Only ports 80, 443, 8080 and 8443 are allowed for remote import.' };
  }

  return { ok: true, url: parsed };
}

export const MAX_REDIRECTS = 5;

/**
 * Resolve a redirect target and re-validate it (call for every hop).
 * @param {string|null} location
 * @param {URL|string} previousUrl
 * @returns {RemoteUrlValidation}
 */
export function validateRedirectLocation(location, previousUrl) {
  let next;
  try {
    next = new URL(String(location || ''), previousUrl);
  } catch {
    return { ok: false, code: 'INVALID_REDIRECT', message: 'Invalid redirect location.' };
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') {
    return { ok: false, code: 'SSRF_BLOCKED', message: 'Redirects to non-http(s) protocols are blocked.' };
  }
  const check = validateRemoteUrl(next.href);
  if (!check.ok) return check;
  return { ok: true, url: next };
}

/**
 * Sniff image MIME from magic bytes (requirement: never trust Content-Type alone).
 * @param {Uint8Array|null|undefined} bytes
 * @returns {string|null}
 */
export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const b = bytes;
  const startsWith = (arr, offset = 0) => arr.every((byte, index) => b[offset + index] === byte);

  if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (startsWith([0x66, 0x74, 0x79, 0x70], 4) && startsWith([0x61, 0x76, 0x69, 0x66], 8)) return 'image/avif';
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (startsWith([0x42, 0x4d])) return 'image/bmp';
  if (startsWith([0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  return null;
}
