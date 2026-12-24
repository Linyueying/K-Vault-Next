// A lost/incomplete CommonJS inference must not silently turn a classic
// fragment into an unchecked value when allowJs is on and noImplicitAny is off.
type CheckedAdminShape<T,K extends string> =
  0 extends (1 & T) ? false : string extends keyof T ? false : K extends keyof T ? true : false;
type RequireAdminShape<T extends true> = T;
type ClassicAdminShapeChecks = [
  RequireAdminShape<CheckedAdminShape<Window['KVaultAdminFiles']['listComputed'],'filtered'|'sorted'>>,
  RequireAdminShape<CheckedAdminShape<Window['KVaultAdminAccess']['stepUpMethods'],'tokenStepUp'>>,
  RequireAdminShape<CheckedAdminShape<Window['KVaultAdminShares']['formComputed'],'bundleFileNames'|'bundleQr'>>,
  RequireAdminShape<CheckedAdminShape<Window['KVaultAdminStorage']['downloadAndShow'],'saveTelegramLive'|'saveOfficeOnline'>>,
  RequireAdminShape<CheckedAdminShape<Window['KVaultConsistency']['consistencyMethods'],'consistencyFilePage'>>,
  RequireAdminShape<CheckedAdminShape<Window['KVaultAdminUpload']['methods'],'loadAdminUploadTargets'>>
];
