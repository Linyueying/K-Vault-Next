// Resolve navigation to the actual independent documents in Phase 2.
import { existsSync } from 'node:fs';
import { legacyDocument } from '../assets/js/workspace/routes.js';

export function workspaceFixtureFile(path) {
  if (path === '/' || path === '/index') return '/index.html';
  const legacy = legacyDocument(path);
  if (!legacy) return path;
  const name = legacy.view === 'uploads' ? 'upload.html' : 'admin.html';
  return existsSync(new URL('../'+name,import.meta.url)) ? '/'+name : '/index.html';
}
