// Browser fixtures must serve the actual shell and view modules, not a fabricated
// concatenation of template markup and classic scripts.
import { legacyDocument } from '../assets/js/workspace/routes.js';
export function workspaceFixtureFile(path) {
  return path === '/' || path === '/index' || legacyDocument(path) ? '/index.html' : path;
}
