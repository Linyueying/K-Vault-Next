// Compile-only assertions over the real module exports. No browser/Worker module
// imports these tests, and no assertions or compiler suppressions satisfy them.
import type { R2FileLocator, S3FileLocator, TelegramManifestMetadata, Sha256Hex } from '../functions/utils/core-contracts.js';
import type { handleR2File } from '../functions/utils/file-delivery/r2.js';
import type { handleS3File, handleDiscordFile, handleHFFile, handleWebDAVFile, handleGitHubFile } from '../functions/utils/file-delivery/http-providers.js';
import type { handleTelegramFile } from '../functions/utils/file-delivery/telegram.js';
import type { prepareR2Publication } from '../functions/utils/upload-completion/native-r2.js';
import type { prepareNativeS3Publication } from '../functions/utils/upload-completion/native-s3.js';
import type { buildTelegramManifest, prepareTelegramManifest } from '../functions/utils/upload-completion/telegram-manifest.js';
import type { finalizeNativeS3 } from '../functions/utils/s3-native-upload.js';
import type { listTelegramReceipts } from '../functions/utils/telegram-permit.js';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Check<T extends true> = T;
type Prepared<T> = Exclude<Awaited<T>, Response>;

type R2Read = Check<Same<Awaited<ReturnType<typeof handleR2File>>, Response>>;
type S3Read = Check<Same<Awaited<ReturnType<typeof handleS3File>>, Response>>;
type TelegramRead = Check<Same<Awaited<ReturnType<typeof handleTelegramFile>>, Response>>;
type LocatedPhysicalReaders = Check<Same<
  Parameters<typeof handleR2File | typeof handleS3File | typeof handleDiscordFile | typeof handleHFFile |
    typeof handleWebDAVFile | typeof handleGitHubFile>['length'], 3
>>;


type R2Write = Check<Same<Prepared<ReturnType<typeof prepareR2Publication>>['extraMetadata'], R2FileLocator>>;
type S3Write = Check<Same<Prepared<ReturnType<typeof prepareNativeS3Publication>>['extraMetadata'], S3FileLocator>>;
type TelegramWrite = Check<Same<Prepared<ReturnType<typeof prepareTelegramManifest>>['extraMetadata'], TelegramManifestMetadata>>;

// A lookup failure is not a successful upload without a key. A raw string
// is not a verified checksum; old manifest receipts need not have a size.
type NoEmptyS3Result = Check<{} extends Awaited<ReturnType<typeof finalizeNativeS3>> ? false : true>;
type UnverifiedDigest = Check<string extends Sha256Hex ? false : true>;
type LegacyManifestReceipt = Check<{partNumber: number, etag: string} extends Parameters<typeof buildTelegramManifest>[0][number] ? true : false>;
type DurableTelegramRow = Check<Same<Awaited<ReturnType<typeof listTelegramReceipts>>[number]['partNumber'], number>>;

// The encoded status/code pair differs by provider. A recoverable S3 issue
// cannot accidentally become R2_UPLOAD_EXPIRED; a lost TG send cannot retry.
import type { R2PartProblem, NativeS3Problem, NativeS3ErrorCode, TelegramSendProblem } from '../functions/utils/core-contracts.js';
type S3Vocabulary = Check<Same<NativeS3Problem[0], NativeS3ErrorCode>>;
type TruncatedSourceIs502 = Check<Same<Extract<R2PartProblem, [number, 'RANGE_TRUNCATED', string]>[0], 502>>;
type NonRetryableUnknownSend = Check<Same<Extract<TelegramSendProblem, {code: 'TG_RESULT_UNKNOWN'}>['retryable'], false>>;

// The observed direct entry point is also called internally from v1. Its
// pre-parsed multipart input is explicit, never an additional HTTP field.
type DirectEntry = typeof import('../functions/upload.js').onRequestPost;
type DirectOpts = NonNullable<Parameters<DirectEntry>[1]>;
type DirectMultipart = Check<Same<DirectOpts['parsedForm'], FormData | undefined>>;
type ExactUploadBytes = Check<Same<
  Awaited<ReturnType<typeof import('../functions/utils/upload-body.js').readExactUploadBytes>>, ArrayBuffer | null
>>;
type CheckedStaged = Exclude<Awaited<ReturnType<typeof import('../functions/utils/upload-completion/staged.js').prepareStagedPublication>>, Response>;
type StagedBackend = Check<Same<CheckedStaged['staging']['chunkBackend'], string>>;
