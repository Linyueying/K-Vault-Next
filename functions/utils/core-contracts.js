// @ts-check

/**
 * Supported destinations for new uploads. Old KV-index labels are separate.
 * @typedef {'telegram'|'r2'|'s3'|'discord'|'huggingface'|'webdav'|'github'} StorageBackend
 */

/** @typedef {StorageBackend|'kv'} StoredFileBackend */

/**
 * Method used to mint a site session; not the request-authentication verdict.
 * @typedef {'password'|'passkey'} SessionMethod
 */

/** @typedef {'INVALID_URL'|'INVALID_REDIRECT'|'SSRF_BLOCKED'} RemoteImportErrorCode */

/**
 * @typedef {'PASSKEY_ACTION'|'PASSKEY_BODY_LIMIT'|'PASSKEY_JSON'|'PASSKEY_LABEL'|
 * 'PASSKEY_LIMIT'|'PASSKEY_MEDIA_TYPE'|'PASSKEY_NONE'|'PASSKEY_NOT_FOUND'|
 * 'PASSKEY_ORIGIN'|'PASSKEY_PASSWORD'|'PASSKEY_RATE_LIMIT'|'PASSKEY_REAUTH'|
 * 'PASSKEY_REGISTER_CONFLICT'|'PASSKEY_TARGET'|'PASSKEY_UNAVAILABLE'|
 * 'PASSKEY_VERIFICATION'} PasskeyErrorCode
 */

/**
 * @typedef {'CHUNK_MISSING'|'CHUNKS_INCOMPLETE'|'UPLOAD_EXPIRED'|'R2_UPLOAD_EXPIRED'|
 * 'UPLOAD_CONTENT_CHANGED'|'UPLOAD_RESULT_UNKNOWN'|'STAGED_COMMIT_UNAVAILABLE'|
 * 'R2_COMPLETE_RETRY'|'S3_COMPLETE_RETRY'|'TG_TASK_RETRY'} UploadRecoveryErrorCode
 */

/**
 * Initial shared code vocabulary, not an exhaustive union of route-local codes.
 * @typedef {RemoteImportErrorCode|PasskeyErrorCode|UploadRecoveryErrorCode|
 * 'PREVIEW_AUTH_NOT_CONFIGURED'|'D1_UNAVAILABLE'|'METADATA_WRITE_FAILED'} StableErrorCode
 */

/**
 * Internal discriminated result. Success/failure extensions must not replace
 * ok, code or message. Existing HTTP envelopes are intentionally separate.
 * @template {object} Success
 * @template {string} Code
 * @template {object} [Failure=object]
 * @typedef {({ok: true, code?: never, message?: never} & Success) |
 * ({ok: false, code: Code, message: string} & Failure)} Result
 */

/**
 * v1 wire error body; an extension may carry extra route-specific details.
 * @template {string} [Code=string]
 * @typedef {{success: false, error: {code: Code, message: string} & Record<string, unknown>}} ApiErrorBody
 */

export {};
