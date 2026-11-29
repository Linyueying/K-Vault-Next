(function (global) {
  "use strict";

  const MIN_ITERATIONS = 600000;
  const MAX_ITERATIONS = 2000000;
  const MAX_BYTES = 2 * 1024 * 1024;
  const utf8 = new TextEncoder();
  const hex = /^[0-9a-f]{64}$/;
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  function base64Length(value) {
    if (typeof value !== "string" || !value.length || value.length > MAX_BYTES || value.length % 4 !== 0) return -1;
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    return /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? value.length / 4 * 3 - padding : -1;
  }

  function validate(envelope) {
    const { v, kdf, enc, ct, context } = envelope || {};
    if ((v !== 1 && v !== 2) || !kdf || !enc ||
        kdf.name !== "PBKDF2" || kdf.hash !== "SHA-256" ||
        !Number.isInteger(kdf.iterations) || kdf.iterations < (v === 2 ? MIN_ITERATIONS : 1) ||
        kdf.iterations > MAX_ITERATIONS || base64Length(kdf.salt) !== 16 ||
        enc.name !== "AES-GCM" || base64Length(enc.iv) !== 12 ||
        enc.tagLength !== 128 || base64Length(ct) <= 16) return false;
    if (v === 1) return true;
    if (Object.keys(envelope).length !== 5 || Object.keys(kdf).length !== 4 ||
        Object.keys(enc).length !== 3 || Object.keys(context || {}).length !== 5) return false;
    if (!context || !["sync", "backup", "local"].includes(context.purpose) ||
        typeof context.id !== "string" || !id.test(context.id) ||
        !Number.isSafeInteger(context.generation) || context.generation < 1 ||
        !Number.isSafeInteger(context.revision) || context.revision < 0 ||
        typeof context.parent !== "string" || (context.parent !== "" && !hex.test(context.parent))) return false;
    return context.purpose === "sync"
      ? context.revision > 0 && (context.revision === 1 ? context.parent === "" : hex.test(context.parent))
      : context.revision === 0 && context.parent === "";
  }

  // The ordered JSON array fixes field boundaries independently of property order.
  function header(envelope) {
    const { v, kdf, enc, context } = envelope;
    return [v, kdf.name, kdf.hash, kdf.iterations, kdf.salt, enc.name, enc.iv, enc.tagLength,
      ...(v === 2 ? [context.purpose, context.id, context.generation, context.revision, context.parent] : [])];
  }

  async function digest(envelope) {
    const hash = await global.crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify([...header(envelope), envelope.ct])));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function tombstoneDigest(revision) {
    const hash = await global.crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(["vault-tombstone", revision])));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  global.VaultEnvelope = Object.freeze({
    validate, digest, tombstoneDigest, MIN_ITERATIONS, MAX_ITERATIONS, MAX_BYTES,
    aad: value => utf8.encode(JSON.stringify(header(value))),
  });
})(globalThis);
