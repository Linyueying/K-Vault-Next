// @ts-check

// The only fields in these events are two static labels. Never extend this
// interface with an Error, Request, arbitrary payload or spread metadata.
const SCOPES = /** @type {const} */ ({
  auth_throttled: ['admin', 'manage_basic', 'manage_anonymous', 'manage_login', 'webdav', 'login_ip', 'login_password', 'login_account'],
  auth_error: ['basic_decode', 'session', 'login'],
  upstream_timeout: ['url_probe', 'url_origin', 'url_telegram', 'url_chunk', 'chunk'],
  upstream_failure: ['url_fetch', 'url_probe', 'url_mirror', 'url_stream', 'url_telegram_notice', 'url_r2_abort', 'url_r2_write'],
  chunk_failure: ['chunk', 'url_chunk', 'url_telegram', 'url_telegram_rollback', 'part_table', 'part_read_d1', 'part_read_kv',
    'part_write_d1', 'part_write_kv', 'part_list_d1', 'part_list_kv', 'part_list_r2',
    'part_cleanup_d1', 'part_cleanup_kv', 'task_cleanup', 'resume_cleanup'],
  d1_unavailable: ['request', 'admin_status', 'consistency', 'chunk_prepare'],
  migration_failure: ['schema', 'upgrade', 'legacy_cleanup', 'maintenance_cleanup'],
  consistency_anomaly: ['records', 'sessions', 'parts', 'objects'],
});

/**
 * Emit a bounded machine-readable event. Runtime validation is exact and
 * independent of types so arbitrary labels or injected values are dropped.
 * Logging is best-effort: a sink failure cannot override a business response.
 * @template {keyof typeof SCOPES} Event
 * @param {Event} event
 * @param {(typeof SCOPES)[Event][number]} scope
 * @returns {void}
 */
export function emitOperationalEvent(event, scope) {
  if (typeof event !== 'string' || !Object.hasOwn(SCOPES, event) || typeof scope !== 'string') return;
  const allowed = /** @type {readonly string[]} */ (SCOPES[event]);
  if (!allowed.includes(scope)) return;
  try {
    console.warn(JSON.stringify({ event, scope }));
  } catch {
    // Observability is not part of the request or storage contract.
  }
}
