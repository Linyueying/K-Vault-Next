/// <reference path="./admin-fragments.test.d.ts" />
/// <reference path="./classic-vue.d.ts" />
// Classic scripts are loaded separately. Use the actual producers for fragments;
// their computed functions become values on a mounted Vue component, not methods.
// app-core installs these methods before download-engine augments the same object.
type ClassicInitialCore = Pick<KVaultClassicApi,'formatBytes'|'fileIconClass'|'thumbUrl'|'copy'|'errorMessage'|
  'fetchJSON'|'showToast'|'createSyncTracker'|'createSyncVerifier'> & Partial<KVaultClassicApi>;
interface Window {
  KVault?: ClassicInitialCore;
  KVaultAdminAccess: typeof import('../assets/js/admin-settings-access.js');
  KVaultAdminAirdrop: AdminAirdropFragment;
  KVaultAdminBrand: AdminBrandFragment;
  KVaultAdminFiles: typeof import('../assets/js/admin-files.js');
  KVaultAdminFolderNode: AdminFolderNodeComponent;
  KVaultAdminFormat: AdminFormatApi;
  KVaultAdminShares: typeof import('../assets/js/admin-shares.js');
  KVaultAdminStorage: typeof import('../assets/js/admin-settings-storage.js');
  KVaultAdminUpload: typeof import('../assets/js/admin-upload-ui.js');
  KVaultConsistency: typeof import('../assets/js/admin-consistency.js');
  KVaultAdminWorkspace: {mount(host: HTMLElement, workspace: ClassicAdminWorkspaceContext): ClassicMountedAdmin};
  kvApp?: ClassicMountedAdmin;
  KVaultSettingsGroups: {
    data():{settingsGroup:string}; methods:{enterSettingsGroup():Promise<void>;leaveSettingsGroup():void;settingsHref(group:string):string};
    fromRoute(path:string,hash:string):string;
  };
  KVaultCollectAdmin: {
    data():{collectAdmin:CollectAdminState};
    methods:object;
  };
  KVaultPasskey: ClassicPasskey;
  KVaultQuickLook: ClassicQuickLook;
  KVaultTransferCenter?: TransferRegistry;
  QRCode?: ClassicQr;
}

type ClassicWorkspaceRoute = import('../assets/js/workspace/routes.js').WorkspaceRoute;
interface ClassicAdminWorkspaceContext {
  session: import('../assets/js/workspace/session.js').Auth & {passkeyAvailable?:boolean;tokenStepUpRequired?:boolean};
  sectionOf(route:ClassicWorkspaceRoute):string;
  adminHref(section:string, source?:string|null):string;
  navigate(path:string):unknown;
  goHome():void;
  getRoute():ClassicWorkspaceRoute;
}
interface ClassicMountedAdmin {
  activateWorkspaceAdmin(route:ClassicWorkspaceRoute, historyReplay?:boolean):Promise<void>;
  deactivateWorkspaceAdmin():void;
}

interface ClassicPasskey {
  supported(): boolean;
  login(options?: {remember?: boolean}): Promise<void>;
  register(label: string): Promise<void>;
  revoke(id: string): Promise<{signedOut: boolean}>;
  stepUp(target: string): Promise<string>;
  header: string;
  cancelStepUp(): void;
  list(): Promise<{credentials: import("../functions/utils/passkey-store.js").PasskeySummary[];rpID:string}>;
}
declare var KVaultPasskey: ClassicPasskey;

interface ClassicQuickLookItem {
  key?:string;url:string;name:string;size?:string|number;
  nativeImage?:boolean;useStoredThumbnail?:boolean;copyUrl?:string;downloadUrl?:string;
  download?:()=>void;mayPlay?:()=>boolean;
}
interface ClassicQuickLook {
  open(items:ClassicQuickLookItem[], index:number, source:Element|null):void;
  open<T>(items:T[], index:number, source:Element|null, describe:(item:T)=>ClassicQuickLookItem):void;
  close():void;
  tracksFor(frame:Document):{name:string;source:()=>string}[];
}
declare var KVaultQuickLook: ClassicQuickLook;
/** The local QR renderer does not contact an external image service. */
interface ClassicQrOptions {ecl?:'L'|'M'|'Q'|'H';margin?:number;size?:number;dark?:string;light?:string;}
interface ClassicQr {
  toSvg(text:string, options?:ClassicQrOptions):string;
  canEncode(text:string, ecl?:ClassicQrOptions['ecl']):boolean;
  renderTo<E extends Element>(element:E|null,text:string,options?:ClassicQrOptions):E|null;
}
declare var QRCode: ClassicQr;
declare var KVaultTransferCenter: TransferRegistry;

interface KVaultClassicApi {
  errorMessage(payload:unknown, fallback?:string):string;
  showToast(message:string,type?:string,opts?:{action?:()=>void;actionLabel?:string;duration?:number;
    dialog?:HTMLDialogElement;onProgressReady?:(controls:{update:(message:string)=>void;dismiss:()=>void})=>void}):boolean;
  createSyncTracker(options?:SyncTrackerOptions):SyncTracker;
  createSyncVerifier(options:SyncVerifierOptions):SyncVerifier;
  fetchJSON(url:`/api/manage/list?${string}`,options?:FetchJsonOptions):Promise<{keys?:{name:string;metadata?:ClassicFileMetadata}[];success?:boolean;after?:string|null}>;
  fetchJSON(url:`/api/manage/trash?offset=${string}`,options?:FetchJsonOptions):Promise<{success?:boolean;entries:ClassicTrashEntry[];next:number|null}>;
  fetchJSON(url:'/api/manage/trash',options?:FetchJsonOptions):Promise<{success?:boolean;pending?:boolean;entry?:ClassicTrashEntry;retryAfter?:number;completedAction?:string;restoredPath?:string;restoredFilePath?:string;telegramCleanup?:unknown[]}>;
  fetchJSON(url:'/api/manage/settings', options?:FetchJsonOptions):Promise<{success?:boolean;download?:{telegramLiveEnabled:boolean};office?:{enabled:boolean}}>;
  fetchJSON(url:'/api/admin/d1-upgrade', options?:FetchJsonOptions):Promise<{busy?:boolean;phase:string;retryAfter?:number;cleanup?:{phase:string}}>;
  fetchJSON(url:RequestInfo|URL, options?:FetchJsonOptions):Promise<unknown>;
}
interface ClassicFileMetadata { id?:string;storage?:string; fileName?:string;fileSize?:number|string;TimeStamp?:number|string;liked?:boolean;folderPath?:string;fileType?:string;storageType?:string; }
interface ClassicTrashEntry {id:string;kind:string;trashedAt:number;folderPath?:string;processing?:boolean;}

type ClassicListedFile = {name:string;id?:string;selected:boolean;__isFolder?:false;metadata:ClassicFileMetadata};
type ClassicFolderRow = {name:string;id:string;selected:boolean;__isFolder:true;path:string;folderName:string;fileCount:number;folderCount:number};
type ClassicBrowserRow = ClassicListedFile|ClassicFolderRow;
type ClassicFileActionsView = {
  fileActionItem?: (ClassicBrowserRow & {trashEntry?:never}) |
    {name:string;trashEntry:ClassicTrashEntry & {operation?:string;purging?:boolean};__isFolder?:never};
  selectedFiles:ClassicListedFile[]; selectedFolders:string[];selectedCount:number;showBusy:boolean;trashBusy:boolean;
  r2Move:{name:string;bytes:number;total:number}|null;
  applyTrash(action:string,items:ClassicTrashEntry[]):void;confirmPurge(item:ClassicTrashEntry):void;
  openEntry(item:ClassicBrowserRow,trigger?:Element):void;openEntryConsistency(item:ClassicBrowserRow):void;
  openFolderShare(path:string,name:string):void;openCollectFolder(path:string):void;
  renameFolderAt(path:string):void;openMoveFolder(path:string):void;deleteFolderAt(path:string):void;
  openBundleShare(items?:ClassicListedFile[]):void;copy(file:ClassicListedFile):void;isShowMedia(file:ClassicListedFile):boolean;
  publishShow(items?:ClassicListedFile[]):void;downloadEntry(item:ClassicListedFile):void;
  editName(item:ClassicListedFile):void;toggleLike(item:ClassicListedFile):void;openMove(item:ClassicListedFile):void;
  storageType(name:string):string;moveToR2(item:ClassicListedFile):void;deleteFile(item:ClassicListedFile):void;
  batchCopy():void;openMoveSelected():void;renameSelectedSingle():void;batchDownload():void;batchDeleteSelected():void;
};
interface ClassicShowForm {
  enabled:boolean;style:string;title:string;eyebrow:string;intro:string;pageSize:number;
  showShareButton:boolean;showTagFilter:boolean;showCaptions:boolean;allowDownload:boolean;
}
interface ClassicStorageView {
  telegramLiveSaving:boolean;telegramLiveEnabled:boolean|null;officeOnlineSaving:boolean;officeOnlineEnabled:boolean;
  settingsSource:string;settingsEnvBaseline:{enabled:boolean;maxFileSize:number;dailyLimit:number};
  guestForm:{enabled:boolean;maxFileSizeMb:number;dailyLimit:number};
  storageSource:string;storageForm:{writeKvLegacy:boolean}; showConfigSaving:boolean;showConfigSource:string;
  showConfigEnvBaseline:ClassicShowForm; showForm:ClassicShowForm;
  cfgSnapshots:{guest:string;show:string;storage:string}; settingsDraft(group:string):string;
  hotlinkForm:{enabled:boolean;origins:string};
}

// These auxiliary scripts are installed separately; no declaration here installs
// their bindings or requires other pages to load the admin facade.
interface ClassicAdminExtensions {
  KVaultUploadEngine?: typeof import('../assets/js/upload-engine.js');
  KVaultTransferRecords?: UploadTransferRecordStore;
  KVaultControls?: {installVue(app:{directive(name:string,hooks:object):unknown}):void};
}

type AdminLoadPanel = 'settings'|'thumb'|'airdrop'|'airdropStats';
type AdminSaveGroup = 'guest'|'storage'|'thumb'|'airdrop'|'branding'|'show'|'session';
/** Fields introduced by the admin setup/mixins, not entries in the root data factory. */
interface ClassicAdminRuntime {
  syncTracker:SyncTracker|null;syncVerifier:SyncVerifier|null;
  transferLiveRows:readonly TransferView[];
  $refs: {dialogInput?:HTMLInputElement;adminUploadDialog?:HTMLDialogElement;d1LocatorKey?:HTMLInputElement;transferHeading?:HTMLElement};
  _updateDragPointer:()=>void; _detachDragPointer?:()=>void; _syncUnsub?:()=>void;
  _closeMenusHandler:()=>void; _escHandler:(event:KeyboardEvent)=>void; _popHandler:(event:PopStateEvent)=>void;
  _schemeHandler?:(event:MediaQueryListEvent)=>void; _settingsHashHandler:()=>void;
  _noteWorkspacePublish?:(event:Event)=>void; _unsubscribeTransfers?:()=>void;
  _trashListSeq:number; _passkeyReadSeq:number;_groupVisit:number;
  _settingsLoadSeq:Partial<Record<AdminLoadPanel,number>>;_settingsHintTimers:Partial<Record<AdminLoadPanel,number>>;
  _settingsEnterTimers:Partial<Record<AdminLoadPanel,number>>;_cfgSaveTimers:Partial<Record<AdminSaveGroup,number>>;
  _cfgSaveInFlight:Partial<Record<AdminSaveGroup,boolean>>;
  _d1UpgradeStopped:boolean;_d1UpgradeTimer:number;_fileListingStarted:boolean;
  _workspaceFilesDirty:boolean;_workspaceAdminInactive:boolean;_workspaceAdminRoute:string;
  _explicitFileQuery:boolean;_explicitScopedSearch:boolean;_temporaryFileFilters:boolean;
  _noticeFocused:boolean;_scopedFileTimer:number;_stageLockTimer:number;
  _stagePreRaf:number;_stageSettleRaf:number;_transferNoteDelay:number;_transferNoticeEnd:number;
  _pendingTransferNotes:Map<string,{type:string;row:TransferView}>;
  settingsGroup:string;settingsHref(group:string):string;enterSettingsGroup():Promise<void>;leaveSettingsGroup():void;
  unconf(info:{message?:string}|null|undefined):boolean;formatDateTime(value:string|number):string;normalizeFolderPath(path:unknown):string;
  entryParent(item:AdminDisplayEntry):string;escapeHtml(text:string):string;
  transferKindLabel(kind:TransferKind):string;transferStatusLabel(status:TransferStatus):string;
  readCollectShareRoute():void;clearCollectSecret():void;activateCollectPanel():void;
  closeAdminUpload():void;collectAdmin:CollectAdminState;
  collectTabHref(tab:string):string; applyAirdropView(view:object):void;
  saveAirdropSettings(draft:string):Promise<boolean|void>;saveBrandingSettings(draft:string):Promise<boolean|void>;
}
