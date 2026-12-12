// Actual Stage 4 navigation versus explicit historic component characterization.
export {historicDocumentBytes} from './historic-document.mjs';
import { legacyDocument } from '../assets/js/workspace/routes.js';

export function workspaceFixtureFile(path) {
  const name=new URL(path,'https://fixture.invalid').pathname;
  return name==='/' || name==='/index' || legacyDocument(name) ? '/index.html' : name;
}

// Test-only. A passing old widget characterization is not a native route acceptance.
export function historicWorkspaceFixtureFile(path) {
  if (path === '/' || path === '/index') return '/index.html';
  const legacy = legacyDocument(path);
  if (!legacy) return path;
  const name = legacy.view === 'uploads' ? 'upload.html' : 'admin.html';
  return '/'+name;
}
