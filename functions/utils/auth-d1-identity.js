// @ts-check
import { d1Unavailable, readCurrentD1Markers, readD1UpgradeIdentity } from './d1-authority.js';

/**
 * Authentication and explicit schema repair must work before D1 takeover, but
 * must never trust a different bound database once we have an expected owner.
 * Only the marker-less idle state (or a genuinely absent singleton) can
 * bootstrap. Matching maintenance also permits a verified pre-ready database.
 * No cross-request cache: even a previously warmed auth schema has to prove
 * its current database identity before any auth query or schema write.
 * @param {Parameters<typeof readCurrentD1Markers>[0] & Parameters<typeof readD1UpgradeIdentity>[0]} env
 * @returns {Promise<void>}
 */
export async function requireAuthD1Identity(env) {
  try {
    const { authority, maintenance } = await readCurrentD1Markers(env);
    if (authority && maintenance !== null && authority.databaseId !== maintenance) throw d1Unavailable();
    const expected = authority?.databaseId ?? maintenance;
    const identity = await readD1UpgradeIdentity(env);
    if (!identity) {
      if (expected !== null) throw d1Unavailable();
      return;
    }
    if (typeof identity.database_id !== 'string' || !identity.database_id.trim() ||
        (identity.active !== 0 && identity.active !== 1)) throw d1Unavailable();
    const ready = typeof identity.ready_at === 'number' && Number.isSafeInteger(identity.ready_at) &&
      identity.ready_at > 0 && identity.active === 0;
    if ((authority || identity.ready_at !== null) && !ready) throw d1Unavailable();
    if (expected === null) {
      if (identity.ready_at !== null || identity.active !== 0) throw d1Unavailable();
    } else if (identity.database_id !== expected) {
      throw d1Unavailable();
    }
  } catch {
    // Never expose an upstream binding error, stored identity, or credentials.
    throw d1Unavailable();
  }
}
