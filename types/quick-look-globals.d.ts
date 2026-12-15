/**
 * Type-only view of the classic-script global used by quick-look.js.
 * app-core.js installs the core; download-engine.js extends the same object.
 * Keep runtime lookups in quick-look.js intact: this declaration emits no code
 * and does not capture, create, replace or augment window.KVault at runtime.
 * This is the subset consumed by quick look, not the complete shared core API.
 */
declare const KVault: {
  /** Number() conversion in app-core.js also accepts persisted numeric strings. */
  formatBytes(bytes: string | number, options?: { zero?: string }): string;
  fileIconClass(name: string): string;
  thumbUrl(source: string): string;
  /** The core resolves false for empty text or a failed clipboard write. */
  copy(text?: string | null): Promise<boolean>;
  /** Reuse the scheduler's shared request/outcome types; quick look uses the URL branch. */
  scheduleDownload(
    input: KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest | null | undefined>
  ): Promise<KVaultDownloadOutcome>;
};
