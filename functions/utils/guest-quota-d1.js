// @ts-check

/** @typedef {{bind: (...values: (string|number)[]) => GuestQuotaStatement,
 * first: () => Promise<Record<string, unknown>|null>}} GuestQuotaStatement */
/** @typedef {{prepare: (sql: string) => GuestQuotaStatement}} GuestQuotaDatabase */

/**
 * A day-scoped pseudonym prevents the new table from retaining verbatim IPs.
 * Not an anonymity guarantee: low-entropy addresses can still be guessed.
 * @param {string} day
 * @param {string} ip
 */
async function subjectFor(day, ip) {
    const bytes = new TextEncoder().encode(`guest-upload:\u0000${day}\u0000${ip}`);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

/**
 * Across all Workers sharing this primary D1, only a successful conditional
 * mutation grants a new destination attempt. The old KV tally is a separate
 * floor, not a mirror: adding it repeatedly would charge the same files twice.
 * @param {GuestQuotaDatabase} db
 * @param {{day:string,ip:string,legacy:number,limit:number,reserve:boolean}} options
 * @returns {Promise<number>} Non-negative remaining slots after an allowed decision; -1 on exhaustion.
 */
export async function guestD1Remaining(db, { day, ip, legacy, limit, reserve }) {
    const subject = await subjectFor(day, ip);
    // Import an observed old tally even if it already exhausts the quota.
    // KV may subsequently expose an older, lower value; never let it reduce
    // the known floor. A seed records historical usage, not a new admission.
    // Future UTC days normally have no legacy key and skip this mutation.
    if (legacy > 0) {
        const floor = await db.prepare(`INSERT INTO guest_upload_daily(quota_day,subject,legacy_floor,admitted)
            VALUES(?,?,?,0)
            ON CONFLICT(quota_day,subject) DO UPDATE SET legacy_floor=excluded.legacy_floor
            WHERE guest_upload_daily.legacy_floor < excluded.legacy_floor
            RETURNING legacy_floor`).bind(day, subject, legacy).first();
        if (floor !== null && (typeof floor?.legacy_floor !== 'number' ||
            !Number.isSafeInteger(floor.legacy_floor) || floor.legacy_floor < legacy)) {
            throw new Error('Invalid guest quota historical floor receipt');
        }
    }
    if (reserve) {
        const row = await db.prepare(`INSERT INTO guest_upload_daily(quota_day,subject,legacy_floor,admitted)
            SELECT ?,?,?,1 WHERE ? < ?
            ON CONFLICT(quota_day,subject) DO UPDATE SET
                legacy_floor=MAX(legacy_floor,excluded.legacy_floor), admitted=admitted+1
            WHERE MAX(legacy_floor,excluded.legacy_floor)+admitted < ?
            RETURNING legacy_floor+admitted AS used`)
            .bind(day, subject, legacy, legacy, limit, limit).first();
        if (row === null) return -1;
        if (typeof row.used !== 'number' || !Number.isSafeInteger(row.used) || row.used < 1 || row.used > limit) {
            throw new Error('Invalid guest quota admission receipt');
        }
        return limit - row.used;
    }
    const row = await db.prepare(`SELECT MAX(legacy_floor,?)+admitted AS used FROM guest_upload_daily
        WHERE quota_day=? AND subject=?`).bind(legacy, day, subject).first();
    const used = row === null ? legacy : row.used;
    if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) throw new Error('Invalid guest quota count');
    return used >= limit ? -1 : limit - used;
}
