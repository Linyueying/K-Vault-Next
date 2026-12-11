// @ts-check
/** Both our small collection endpoints and the outer auth middleware can
 * produce an error envelope; only human-readable strings belong in the UI.
 * @param {any} payload - 解析后的响应体（错误信封或任意 JSON）
 * @param {string} fallback - 无可读错误信息时显示的文案
 * @returns {string} 可读错误信息；没有时返回 fallback
 */
export function collectMessage(payload, fallback) {
  const error=payload?.error;
  if(typeof error==='string' && error.trim()) return error;
  if(typeof error?.message==='string' && error.message.trim()) return error.message;
  return fallback;
}
