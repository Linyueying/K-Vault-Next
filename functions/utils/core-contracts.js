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

/** A lowercase 64-hex string, after validation; raw stored strings are not proofs.
 * @typedef {string & {readonly __kvSha256: unique symbol}} Sha256Hex
 */

/**
 * A stored checksum concerns one one-based part. D1 can return SQL NULL; an
 * older KV receipt can omit the checksum. Neither proves a successful send.
 * @template {string|null} [Digest=string|null]
 * @typedef {{partNumber: number, sha256?: Digest}} PartProof
 */

/**
 * Telegram parts use the same one-based receipt coordinates, but etag is an
 * encoded message locator, not an R2/S3 ETag. D1 size is NOT NULL (old rows
 * can be zero); the SQL checksum column is nullable.
 * @typedef {PartProof & {etag: string, size: number, sha256: string|null}} TelegramPartReceipt
 */

/**
 * Normalized size, file locator and zero-based position written to a virtual
 * file. The legacy locator decoder only validates fileId, not message IDs.
 * @typedef {{i: number, fileId: string, size: number, msgId?: unknown}} TelegramManifestPart
 */

/** @typedef {{r2Key: string}} R2FileLocator */
/** @typedef {{s3Key: string, s3VersionId?: string}} S3FileLocator */
/**
 * @typedef {{telegramChunked: true, telegramChunkSize: number, telegramChunks: TelegramManifestPart[],
 *   telegramFileId: string, telegramMessageId?: unknown, signedLink: false}} TelegramManifestMetadata
 */

/**
 * Fields read from the heterogeneous persistent file record. Missing or
 * legacy metadata is not itself evidence of a verified part, or a locator.
 * @typedef {Partial<R2FileLocator & S3FileLocator> & {
 *   completionSha256?: string|null, telegramFileId?: string, telegramChunked?: boolean,
 *   telegramChunkSize?: number, telegramChunks?: unknown, telegramMessageId?: unknown
 * }} TransferFileFields
 */

/** @typedef {'S3_PART_INVALID'|'S3_PART_RETRY'|'CHUNK_BYTES_MISMATCH'|'S3_COMPLETE_CONFLICT'|
 * 'S3_SHARE_PUBLISH_PENDING'|'CHUNK_SHA256_REQUIRED'|Extract<UploadRecoveryErrorCode,'S3_COMPLETE_RETRY'>} NativeS3ErrorCode */

/**
 * The wire status and public code form one inseparable pair. A consumed S3
 * UploadId can mean Complete already succeeded: it has no R2 "expired" case.
 * @typedef {[status: 400, code: 'CHUNK_BYTES_MISMATCH'|'R2_PART_INVALID', message: string] |
 * [status: 404, code: 'R2_UPLOAD_EXPIRED', message: string] |
 * [status: 409, code: 'UPLOAD_RESULT_UNKNOWN', message: string] |
 * [status: 502, code: 'RANGE_TRUNCATED', message: string] |
 * [status: 503, code: 'R2_PART_RETRY', message: string]} R2PartProblem
 */
/** @typedef {[code: 'CHUNK_BYTES_MISMATCH'|'S3_PART_INVALID'|'CHUNK_SHA256_REQUIRED', status: 400, message: string] |
 * [code: 'S3_COMPLETE_CONFLICT'|'S3_SHARE_PUBLISH_PENDING', status: 409, message: string] |
 * [code: 'S3_PART_RETRY'|'S3_COMPLETE_RETRY', status: 503, message: string]} NativeS3Problem
 */
/**
 * Telegram reports an acknowledged flood wait in seconds. A pending send
 * fence allows a recheck, not a new send; an unknown send forbids retry.
 * @typedef {{code: 'TG_RATE_LIMITED', retryable: true, retryAfter: number, error: string, cooldownSource?: 'shared'} |
 * {code: 'TG_TASK_BUSY', retryable: true, uploadId: string, chunkIndex: number, error: string} |
 * {code: 'TG_RESULT_UNKNOWN', retryable: false, uploadId: string, chunkIndex: number, error: string, causeCode?: string}} TelegramSendProblem
 */

/** @typedef {{code: Extract<UploadRecoveryErrorCode, 'CHUNKS_INCOMPLETE'>, error: string, missingChunks: number[], retryable: true}} MissingPartError */

/**
 * Only the legacy lookup operation used by physical file readers. The whole
 * binding can be absent, and a lookup may return no record or null metadata.
 * @template {object} Metadata
 * @typedef {{img_url?: {getWithMetadata: (key: string) => Promise<{metadata: Metadata|null}|null>}}} LegacyFileLookup
 */

/**
 * Provider readers return the actual HTTP Response (including a 4xx/5xx,
 * partial stream or bodyless HEAD), not a "successful bytes" envelope.
 * The R2 argument is an object key; S3 and Telegram receive the file ID.
 * @template {object} Env
 * @template {object} Metadata
 * @typedef {(context: {request: Request, env: Env, waitUntil?: (job: Promise<unknown>) => void,
 *     __kvEntityTag?: string|null, __kvLastModifiedMs?: number},
 *   key: string, record?: {metadata: Metadata|null}|null) => Promise<Response>} FileDeliveryAdapter
 */

export {};
