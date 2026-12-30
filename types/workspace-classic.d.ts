/** Type-only browser/Worker bridges for separately loaded classic scripts. No globals are installed by this file. */
type BrowserUploadEngine = typeof import('../assets/js/upload-engine.js');
declare var KVaultUploadEngine: BrowserUploadEngine;
interface KVaultClassicApi {
    escapeHtml(value: unknown): string;
    formatTime(input: string | number | Date, options?: {
        empty?: string;
        dateOnly?: boolean;
    }): string;
    measureBottomDock(dock: HTMLElement | null): {
        r: DOMRect;
        pad: number;
        gap: number;
        slotW: number;
        inner: number;
        step: number;
        count: number;
    } | null;
    focusBottomDock(event: KeyboardEvent): void;
    debounce<A extends unknown[]>(fn: (...args: A) => unknown, wait: number): (...args: A) => void;
    clearToasts(): void;
    downloadBlobBudget: number;
    canOfferTelegramLive(attachment?: boolean): boolean;
    canStageTelegramDownload(): boolean;
    isChunkedTelegramDownload(file: KVaultDownloadFile, url: string | URL): boolean;
    detectInAppBrowser(): {
        key: string;
        name: string;
    } | null;
    downloadGuideUrl(url: string | URL): string;
}
type BrowserAirdropNode = {
    key: string;
    label: string;
    maxBytes: number;
};
interface BrowserAirdropWire {
    nodes(value: unknown): BrowserAirdropNode[];
    request(options?: RequestInit): RequestInit;
    jsonPost(body: object): RequestInit;
    confirmed(response: Pick<Response, 'ok'>, data: unknown): boolean;
    requireReceipt(response: Response, previous?: string): string;
    sendPendingFile<T>(send: () => Promise<{status: number; ok: boolean; data: T; retryAfter: string | null}>, options: {
        telegram: boolean; active: () => boolean; expiresAt: () => number; onWaiting: (seconds: number) => void;
    }): Promise<{status: number; ok: boolean; data: T; retryAfter: string | null} | null>;
    acknowledge(url: string, receipt: string, active: () => boolean): Promise<boolean>;
    complete(url: string, code: string, token: string, active: () => boolean): Promise<boolean>;
    status(code: string, token: string): string;
    upload(code: string, token: string, node: string, final: boolean): string;
    download(code: string, token: string, idx: number): string;
}
interface LiveSessionOptions {
    size: number;
    fileName?: string;
    signal?: AbortSignal;
    onAttachmentAttempt?: () => void;
    registerTimeoutMs?: number;
    startTimeoutMs?: number;
}
interface BrowserLiveSession {
    writer: {
        write(bytes: Uint8Array): Promise<void>;
        close(): Promise<void>;
        abort(reason?: unknown): void;
    };
    done: Promise<void>;
    abort(reason?: unknown): void;
}
interface Window {
    KVaultUploadEngine?: BrowserUploadEngine;
    KVaultAirdropWire?: BrowserAirdropWire;
    KVaultTransferRecords?: UploadTransferRecordStore;
    KVaultUploadMetrics?: KVaultUploadMetricsApi;
    KVaultControls?: ProductControlsApi;
    AirdropPanel?: object;
    KVaultUploadConsole?: object;
    KVaultUploadQueueView?: (perf: {
        batchOp: boolean;
    }, limit: number) => QueueViewComponent;
    KVaultUploadFolderComponents?: {
        'folder-node': object;
    };
    KVaultUploadDialog?: {
        data(): {
            dlg: DialogState;
            dlgQueue: {
                options: Record<string, unknown>;
                resolve(result: unknown): void;
            }[];
            dlgBusy: boolean;
        };
        computed: object;
        clipboard: object;
        links: object;
        dialogs: {
            confirmDialog(message: string, opts?: object | string): Promise<unknown>;
            confirmDanger(message: string, opts?: object | string): Promise<unknown>;
            promptDialog(message: string, opts?: object | string): Promise<unknown>;
            alertDialog(message: string, opts?: object | string): Promise<unknown>;
            dlgHandleGlobalKey(e: KeyboardEvent): void;
        };
    };
    KVaultUploadThumb?: UploadThumbMixin;
    KVaultHomeWorkbench?: (session: import('../assets/js/workspace/session.js').Session, active: () => boolean, first: Promise<import('../assets/js/workspace/home.js').HomeStatus> | undefined, goUploads: () => void) => {
        onRoute: (route: import('../assets/js/workspace/routes.js').WorkspaceRoute) => void;
        deactivate: () => void;
    };
    KVaultTelegramLiveSession?: {
        supported(): boolean;
        open(options: LiveSessionOptions): Promise<BrowserLiveSession>;
    };
    webkitAudioContext?: typeof AudioContext;
    showSaveFilePicker?: (options?: {
        suggestedName?: string;
    }) => Promise<FileSystemFileHandle>;
}
interface Navigator {
    readonly deviceMemory?: number;
}
interface FileSystemDirectoryHandle {
    entries(): AsyncIterableIterator<[
        string,
        FileSystemFileHandle | FileSystemDirectoryHandle
    ]>;
}
declare const KVaultPreviewText: PreviewTextApi;
declare const KVaultPreviewRead: KVaultPreviewReadApi;
declare const KVaultPreviewGestures: KVaultPreviewGesturesApi;
interface Window {
    /** Installed by show.html before its deferred gallery controller. */
    applyShowStyle(style?: string): void;
    showStartup?: Promise<{
        page: {
            settings?: object;
            items?: object[];
            next?: string | null;
            enabled?: boolean;
        };
        coverImage: {
            id: string;
            image: HTMLImageElement;
        } | null;
    } | null>;
    ThemeManager?: {
        getTheme(): string;
        setTheme(theme: string): string;
        refreshToggles(): void;
        toggleTheme(): string;
    };
}
interface Permissions {
    /** Chromium's Clipboard API descriptor is not yet in lib.dom PermissionName. */
    query(descriptor: {
        name: "clipboard-read";
    }): Promise<PermissionStatus>;
}
/** Public composition points read by the classic upload console. Fragments supply methods via object spread. */
interface BrowserHistoryEntry {
    id?: string;
    name?: string;
    fileName?: string;
    url?: string;
    uploadTime?: number;
    size?: number;
    selected?: boolean;
}
interface BrowserHistoryGetters {
    historyFiltered: BrowserHistoryEntry[];
    historySorted: BrowserHistoryEntry[];
    historySort: string;
    getDisplayName(item: BrowserHistoryEntry): string;
}
interface Window {
    KVaultUploadHistory: typeof import('../assets/js/index-history.js');
    KVaultUploadShare: typeof import('../assets/js/index-share.js');
    KVaultUploadUrlTransfer: typeof import('../assets/js/index-url-transfer.js');
    BarcodeDetector?: new (options: {
        formats: string[];
    }) => {
        detect(video: HTMLVideoElement): Promise<{
            rawValue: string;
        }[]>;
    };
}
/** Props injected by workspace/uploads.js into the classic upload component. */
interface BrowserUploadHost {
    routeHref: string;
    workspaceRole: string;
    workspaceActive: boolean;
    $refs: {
        dockEl?: HTMLElement;
        drawerSheet?: HTMLElement;
        newFolderInput?: HTMLInputElement;
        fileInput?: HTMLInputElement;
    };
    syncDetail: Partial<SyncDetail>;
    syncVerifier?: SyncVerifier;
    fileResumeNamespace?: string;
    _recentFolderOps?: Array<{
        type: "create" | "delete" | "rename";
        path?: string;
        to?: string;
        until: number;
    }>;
    _drawerTrigger?: Element | null;
    _dockGeo?: ReturnType<KVaultClassicApi["measureBottomDock"]>;
    _dockSuppressClick?: boolean;
    _pickerUploadEpoch?: number;
    _pumpFileTasks?: ReturnType<BrowserUploadEngine["createTaskScheduler"]>;
    _uploadAuthRun?: Promise<void> | null;
    _uploadAuthDirty?: boolean;
    _syncUnsub?: () => void;
    _dlgKeyHandler?: (e: KeyboardEvent) => void;
    _workspaceSessionLost?: () => void;
    _workspacePreferenceChanged?: (e: Event & {
        key?: string | null;
        detail?: {
            key?: string;
        };
    }) => void;
    _pageHideHandler?: () => void;
    _dockGeoHandler?: () => void;
    globalPasteHandler?: (e: ClipboardEvent) => void;
    globalDragGuard?: (e: DragEvent) => void;
    resultMenuCloseHandler?: (e: MouseEvent) => void;
    _urlProbeAbort?: AbortController;
    _urlAborts?: Map<string, AbortController>;
}
interface BrowserUrlTransferDeps {
    UploadEngine: BrowserUploadEngine;
    r2UploadWindow: ReturnType<BrowserUploadEngine["createR2UploadWindow"]>;
    withR2RequestSlot: ReturnType<BrowserUploadEngine["createR2UploadWindow"]>["withSlot"];
    withTelegramSlot: ReturnType<BrowserUploadEngine["createRequestSemaphore"]>;
    workbenchSnapshot(task: object, url: boolean): TransferPatch;
    settledUpload: Set<string>;
    trackWorkbenchUpload(app: object, task: object, url?: boolean): void;
    finishWorkbenchUpload(task: object, patch: TransferPatch): void;
}
