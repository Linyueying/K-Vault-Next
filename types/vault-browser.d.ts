/** Classic browser vault scripts are loaded in order by vault.html; nothing here installs a runtime global. */
/** The validator checks the crypto fields in v1, but not arbitrary extra metadata or context. */
type VaultCheckedWire = Pick<VaultEnvelopeData, 'kdf'|'enc'|'ct'> & ({v: 1} | {v: 2; context: VaultEnvelopeContext});
type VaultWrittenEnvelope = VaultEnvelopeData & VaultCheckedWire;
type VaultBrowserEnvelopeVerifier = Omit<VaultEnvelopeApi, 'validate'> & {validate(value: unknown): value is VaultCheckedWire};
type VaultMemoryKdf = {iterations: number; salt: Uint8Array<ArrayBuffer>};
type VaultUnlockedKey = {key: CryptoKey; kdf: VaultMemoryKdf};
type VaultSeal = VaultUnlockedKey & {envelope: VaultWrittenEnvelope};
type VaultPlainInput = {items?: unknown[]; folders?: unknown[]; deleted?: unknown[]; updatedAt?: unknown};
/** decryptVault verifies these three arrays, not the shape of their entries. */
type VaultDecodedDocument = VaultPlainInput & {items: unknown[]; folders: unknown[]; deleted: unknown[]};
type VaultTotpConfig = {secret: string; digits: number; period: number; algorithm: string; issuer: string; label: string};
type VaultGeneratorOptions = {
  mode: string; length: number; uppercase: boolean; lowercase: boolean; numbers: boolean; special: boolean;
  avoidAmbiguous: boolean; minUppercase: number; minLowercase: number; minNumbers: number; minSpecial: number;
  words: number; separator: string; capitalize: boolean; includeNumber: boolean; pinLength: number;
};
type VaultTotpResult = {code: string; secondsLeft: number; period: number; config: VaultTotpConfig};
type VaultPasswordEntry = {id: string; name?: string; type: string; login?: {username?: string; password?: string}};
type VaultPasswordReport = {checked: number; weak: number; reused: number; results: {
  id: string; name: string; username: string; password: string; weak: boolean; reused: boolean; reusedCount: number;
}[]};
interface VaultCoreBrowserApi {
  KDF_ITERATIONS: number;
  isWebCryptoAvailable(): boolean;
  randomBytes(length: number): Uint8Array<ArrayBuffer>;
  randomInt(max: number): number;
  uuid(): string;
  b64encode(bytes: Uint8Array | ArrayBuffer): string;
  b64decode(text: string): Uint8Array<ArrayBuffer>;
  b64urlEncode(bytes: Uint8Array | ArrayBuffer): string;
  deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations?: number): Promise<CryptoKey>;
  encryptVault(doc: VaultPlainInput, key: CryptoKey, kdf: VaultMemoryKdf, context?: VaultEnvelopeContext): Promise<VaultWrittenEnvelope>;
  decryptVault(envelope: unknown, key: CryptoKey): Promise<VaultDecodedDocument>;
  openVault(password: string, envelope: unknown): Promise<VaultUnlockedKey & {doc: VaultDecodedDocument}>;
  sealVault(doc: VaultPlainInput, password: string, iterations?: number, context?: VaultEnvelopeContext): Promise<VaultSeal>;
  base32ToBytes(input: string): Uint8Array<ArrayBuffer>;
  parseTotpConfig(input: string): VaultTotpConfig;
  calcTotpNow(input: string, options?: Partial<VaultTotpConfig>, timeMs?: number): Promise<VaultTotpResult>;
  CHARSET: Record<'uppercase' | 'lowercase' | 'numbers' | 'special', string>; AMBIGUOUS: string;
  defaultGeneratorSettings(): VaultGeneratorOptions;
  normalizeGeneratorSettings(raw?: Partial<VaultGeneratorOptions>): VaultGeneratorOptions;
  generatePassword(raw?: Partial<VaultGeneratorOptions>): string;
  generatePassphrase(raw?: Partial<VaultGeneratorOptions>, wordlist?: readonly string[]): string;
  generatePin(raw?: Partial<VaultGeneratorOptions>): string;
  estimateStrength(password: string): number;
  strengthLabel(level: number): string;
  isWeakPassword(password: string, context?: {username?: string}): boolean;
  analyzePasswords(items: VaultPasswordEntry[]): Promise<VaultPasswordReport>;
  mergeVaultDocs(local: VaultDecodedDocument | null, remote: VaultDecodedDocument | null): VaultDecodedDocument;
  mergeProtected(local: VaultDecodedDocument, remote: VaultDecodedDocument, base?: VaultDecodedDocument | null): VaultDecodedDocument;
  TYPE_TO_BW: Record<'login'|'note'|'card'|'identity', number>; BW_TO_TYPE: Record<1|2|3|4, string>;
  nativeExport(doc: VaultPlainInput): string;
  nativeImport(parsed: unknown): {items: unknown[]; folders?: unknown; deleted?: unknown; updatedAt?: unknown};
  toBitwardenJson(doc: VaultPlainInput): {encrypted: boolean; folders: object[]; items: object[]};
  fromBitwardenJson(parsed: unknown): VaultDecodedDocument;
  toBitwardenCsv(doc: VaultPlainInput): string;
  fromBitwardenCsv(text: string): VaultDecodedDocument;
  parseCsv(text: string): string[][];
}

type VaultBrowserStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
interface VaultSyncOptions {
  endpoint?: string; storage?: VaultBrowserStorage; fetchImpl?: typeof fetch; core?: VaultCoreBrowserApi;
  deviceId?: string; onUnauthorized?: () => void; protocol?: number;
}
type VaultHttpError = Error & {status?: number; code?: unknown};
type VaultSyncHeaders = Record<string, string>;
interface VaultLocalWrite { revision?: unknown; envelope?: VaultEnvelopeData | null; updatedAt?: unknown; pendingPush?: unknown }
/** Old pending journals are returned as stored after just validating their envelope. */
interface VaultLocalRead {revision?: unknown; envelope: VaultCheckedWire | null; updatedAt?: unknown; pendingPush?: unknown}
type VaultSnapshot = {
  exists: boolean; revision: number; updatedAt: number; updatedBy: string; byteSize: number;
  envelope?: VaultCheckedWire | null; deleted?: boolean; digest?: unknown; metaOnly?: boolean;
};
type VaultPull = VaultSnapshot & {writable: boolean; envelopeVersion: number; deleted: boolean};
type VaultPushInput = {envelope: VaultEnvelopeData; expectedRevision: unknown; recreate?: boolean; headers?: VaultSyncHeaders};
type VaultPushConflict = {status: 'conflict'; remote: VaultSnapshot & {deleted: boolean}};
type VaultPushOk = {status: 'ok'; revision: number; updatedAt: number; updatedBy: string; byteSize: number};
type VaultCommitOk = VaultPushOk & {exists: boolean; envelope: VaultWrittenEnvelope};
type VaultSyncParams = VaultUnlockedKey & {doc: VaultDecodedDocument; revision?: unknown; hasLocalChanges?: unknown; force?: boolean; upgrade?: VaultUnlockedKey};
type VaultSyncData = {
  doc?: VaultDecodedDocument; envelope?: VaultCheckedWire | null; key?: CryptoKey; kdf?: VaultMemoryKdf;
  updatedAt?: number; remote?: VaultSnapshot;
};
type VaultSyncOutcome = VaultSyncData & (
  // Only these short-circuits can forward the previous, possibly legacy journal revision unchanged.
  {action: 'local'; revision: unknown} |
  {action: 'noop'; revision: unknown; updatedAt: number} |
  {action: 'deleted'; revision: number} |
  {action: 'reauth_required'; revision: number; updatedAt: number} |
  {action: 'pulled'; revision: number; updatedAt: number; doc: VaultDecodedDocument} |
  {action: 'pushed' | 'merged'; revision: number; updatedAt: number; doc: VaultDecodedDocument; envelope: VaultWrittenEnvelope}
);
// These internal consumers work with the standard application envelope format, including old v1 records.
type VaultInspectInput = Pick<VaultSnapshot, 'exists'|'revision'|'updatedAt'|'deleted'|'digest'|'metaOnly'> & {envelope?: VaultEnvelopeData | null};
interface VaultSyncClient {
  deviceId: string; endpoint: string; stop(): void;
  readLocalState(): VaultLocalRead; writeLocalState(state: VaultLocalWrite): void;
  readRecovery(): unknown[]; preserveRecovery(envelope: VaultEnvelopeData): void; removeRecovery(envelope: VaultEnvelopeData): void;
  deleteCloud(revision: unknown, headers?: VaultSyncHeaders): Promise<unknown>;
  inspectRemote(remote: VaultInspectInput): Promise<string | null>;
  acceptRemote(remote: VaultInspectInput, keepPending?: boolean): Promise<void>;
  commitEnvelope(doc: VaultPlainInput, key: CryptoKey, kdf: VaultMemoryKdf, base: VaultInspectInput, recreate?: boolean, headers?: VaultSyncHeaders): Promise<VaultCommitOk | VaultPushConflict>;
  pull(options?: {metaOnly?: boolean}): Promise<VaultPull>;
  push(input: VaultPushInput): Promise<VaultPushOk | VaultPushConflict>;
  sync(params: VaultSyncParams): Promise<VaultSyncOutcome>;
}
interface VaultSyncBrowserApi {
  DEFAULT_ENDPOINT: string; createClient(options?: VaultSyncOptions): VaultSyncClient; getOrCreateDeviceId(storage?: VaultBrowserStorage): string;
}
declare var VaultCore: VaultCoreBrowserApi;
declare var VaultSync: VaultSyncBrowserApi;
/** Precompiled from the two vault templates (no compiler bundled in the page). */
declare var VaultRender: {page: (ctx: object, cache: unknown[]) => unknown; seal: (ctx: object, cache: unknown[]) => unknown};

type VaultPageSyncOptions = Partial<VaultUnlockedKey> & {
  doc?: VaultDecodedDocument; upgrade?: VaultUnlockedKey; epoch?: number;
  detached?: boolean; push?: boolean; manual?: boolean; silent?: boolean;
};
interface VaultPageBindings {
  $refs: Partial<Record<'newMenu'|'moreMenu'|'filterMenu'|'newTrigger'|'moreTrigger'|'filterTrigger'|'detailTitle'|'searchInput'|'recordName'|'folderInput', HTMLElement>>;
  $watch<T>(read: () => T, changed: (next: T, previous: T) => void, opts?: {flush?: 'pre'|'post'|'sync'}): () => void;
}
interface KVaultClassicApi {
  fetchJSON(url: './api/auth/check'): Promise<{authRequired?: unknown; authenticated?: unknown} | null>;
}
