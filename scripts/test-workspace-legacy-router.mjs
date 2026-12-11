import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyDocument, readWorkspaceRoute, workspaceHref, workspaceLogin, workspaceReturn } from '../assets/js/workspace/routes.js';

const origin = 'https://workspace.invalid';
for (const [path, view, section] of [
  ['/admin','files','files'], ['/admin.html','files','files'],
  ['/admin/files','files','files'], ['/admin/shares','files','shares'],
  ['/admin/trash','files','trash'], ['/admin/transfers','files','transfers'],
  ['/admin/system','settings',null], ['/admin/access','settings',null],
  ['/admin/storage/','settings',null], ['/upload','uploads',null], ['/upload.html/','uploads',null],
]) {
  test(path + ' preserves query and same-origin login return', () => {
    const target = path + '?folder=%E5%9B%BE&q=a%26b&locate=f&retry=r&airdrop=123456&view=home#group';
    const route = readWorkspaceRoute(origin + target);
    assert.equal(route.view, view);
    assert.equal(route.params.get('section'), section);
    assert.equal(route.params.get('folder'), '图');
    assert.equal(route.params.get('q'), 'a&b');
    assert.equal(route.params.get('locate'), 'f');
    assert.equal(route.params.get('retry'), 'r');
    assert.equal(route.params.get('airdrop'), '123456');
    assert.equal(route.url.hash, '#group');
    assert.equal(workspaceReturn(target, origin), target);
    assert.equal(new URL(workspaceLogin(origin, target), origin).searchParams.get('redirect'), target);
  });
}

test('independent documents, APIs and assets do not enter the workspace', () => {
  for (const path of ['/promo.html','/share','/collect.html','/preview','/login.html','/vault.html','/show','/api/manage/list','/admin/photo.png','/file/sample','/mcp']) {
    assert.equal(legacyDocument(path), null, path);
    assert.equal(workspaceReturn(path, origin), '/', path);
  }
  assert.equal(workspaceReturn('//external.invalid/admin/files', origin), '/');
});

test('same-document navigation keeps canonical legacy-compatible hrefs', () => {
  assert.equal(workspaceHref('settings', undefined, '#storage-settings'), '/admin/system#storage-settings');
  assert.equal(workspaceHref('uploads', new URLSearchParams({folder:''})), '/upload?folder=');
  assert.equal(workspaceHref('files', new URLSearchParams({section:'shares', tab:'collect'})), '/admin/shares?tab=collect');
  assert.equal(workspaceHref('files', new URLSearchParams({section:'outside', q:'a&b'})), '/admin/files?q=a%26b');
});
