/** Both our small collection endpoints and the outer auth middleware can
 * produce an error envelope; only human-readable strings belong in the UI. */
export function collectMessage(payload, fallback) {
  const error=payload?.error;
  if(typeof error==='string' && error.trim()) return error;
  if(typeof error?.message==='string' && error.message.trim()) return error.message;
  return fallback;
}
