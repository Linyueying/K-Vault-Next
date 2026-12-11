interface LegacyFileApp {
  fileWorkspaceAuth: string;
  folderListReady: boolean;
  fileListReady: boolean;
  openAdminUpload(): void;
  _popHandler?(event: { state: unknown }): void;
}

interface WorkbenchBridge {
  active(): boolean;
  navigate(href: string): void;
  filesReady(): void;
}

declare global {
  interface Window {
    KVaultWorkbench?: WorkbenchBridge;
    kvApp?: LegacyFileApp;
    KVaultQuickLook?: { close(): void };
    KVaultTransferCenter?: { setHistoryEnabled(enabled: boolean): void };
    applySiteBranding?: () => Promise<unknown>;
  }
}

export {};
