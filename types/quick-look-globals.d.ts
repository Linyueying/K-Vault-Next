/// <reference path="./admin-window.d.ts" />
/**
 * Shared, declaration-mergeable type for consumers of the fully assembled classic global.
 * app-core.js installs the core; download-engine.js extends the same object.
 * Keep runtime lookups in quick-look.js intact: this declaration emits no code
 * and does not capture, create, replace or augment window.KVault at runtime.
 * The window installation hook has a distinct shape: a download engine may attach later.
 */
interface KVaultClassicApi {
  /** Number() conversion in app-core.js also accepts persisted numeric strings. */
  formatBytes(bytes: string | number, options?: { zero?: string }): string;
  fileIconClass(name: string, mime?: string, isFolder?: boolean): string;
  thumbUrl(source: string): string;
  /** The core resolves false for empty text or a failed clipboard write. */
  copy(text?: string | null): Promise<boolean>;
  /** Reuse the scheduler's shared request/outcome types; quick look uses the URL branch. */
  scheduleDownload(input: KVaultDownloadRequest): Promise<Exclude<KVaultDownloadOutcome, {kind: "batch"}>>;
  scheduleDownload(
    input: KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest | null | undefined>
  ): Promise<KVaultDownloadOutcome>;
}

declare var KVault: { [K in keyof KVaultClassicApi]: KVaultClassicApi[K] };
