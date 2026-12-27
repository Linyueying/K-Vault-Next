import assert from 'node:assert/strict';
import fs from 'node:fs';

const { chromium, devices } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
const origin = process.env.KVAULT_VAULT_PREVIEW;
if (!origin || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
  throw new Error(
    'Set KVAULT_VAULT_PREVIEW=http://localhost:<port> to a disposable local Wrangler Pages preview ' +
    '(e.g. npx wrangler pages dev ./ --kv img_url --d1 DB --r2 R2_BUCKET --port 8099 ' +
    '--binding BASIC_USER=vault-test --binding BASIC_PASS=synthetic-site-password).'
  );
}

const user = process.env.KVAULT_TEST_USER || process.env.BASIC_USER || 'vault-test';
const sitePassword = process.env.KVAULT_TEST_PASS || process.env.BASIC_PASS || 'synthetic-site-password';
const vaultPassword = 'local synthetic Vault main passphrase';
const backupPassword = 'local synthetic Vault backup passphrase';
const executablePath = [
  process.env.KVAULT_CHROMIUM,
  process.env.CHROME_PATH,
  // In CI, Playwright owns the installed browser; don't pick system Chrome.
  ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? [] : [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ]),
].find((p) => p && fs.existsSync(p));
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const errors = [];
function monitor(page) {
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (/violat(?:es|ion).*Content Security Policy|Refused to (?:execute|evaluate)/i.test(message.text())) {
      errors.push(message.text());
    }
  });
}

async function login(page) {
  monitor(page);
  await page.goto(origin + '/login.html?redirect=%2Fvault.html');
  await page.locator('#username').fill(user);
  await page.locator('#password').fill(sitePassword);
  await page.locator('#loginBtn').click();
  await page.waitForURL(/\/vault(?:\.html)?$/);
}

async function openMoreTool(page, name) {
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

async function restrictToFixture(context) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
}

async function completePasswordStepUp(page) {
  const dialog = page.getByRole('dialog', { name: '二次认证' });
  await dialog.getByLabel('站点登录密码').fill(sitePassword);
  await dialog.getByRole('button', { name: '验证密码' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function cloudRecord(context) {
  const response = await context.request.get(origin + '/api/manage/vault', {
    headers: { 'Cache-Control': 'no-cache' },
  });
  assert.equal(response.status(), 200, await response.text());
  const record = await response.json();
  assert.equal(record.ok, true);
  return record;
}

function waitForMutation(page, method) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === '/api/manage/vault' &&
      response.request().method() === method;
  });
}

async function assertMutationOk(response) {
  assert.equal(response.status(), 200, await response.text());
  const result = await response.json();
  assert.equal(result.ok, true);
  return result;
}

// UI import and unlock finish before the encrypted cloud write/read. Bind
// test phases to the actual receipt and the revision applied by the client.
async function waitForSyncedRevision(page, revision) {
  assert.ok(Number.isSafeInteger(revision) && revision > 0);
  await page.waitForFunction(v =>
    document.querySelector('.sync-trigger')?.getAttribute('title') === '已同步 v' + v, revision);
}

async function waitForCommittedMutation(page, response) {
  const result = await assertMutationOk(await response);
  await waitForSyncedRevision(page, result.revision);
  return result;
}

async function unlock(page) {
  await page.locator('#unlock-master').fill(vaultPassword);
  await page.getByRole('button', { name: '解锁', exact: true }).click();
  await page.getByRole('button', { name: '更多', exact: true }).waitFor();
}

try {
  const desktop = await browser.newContext({ acceptDownloads: true });
  await restrictToFixture(desktop);
  const page = await desktop.newPage();
  await login(page);
  const headers = (await desktop.request.get(origin + '/vault.html')).headers();
  assert.match(headers['content-security-policy'], /script-src 'self'/);
  assert.doesNotMatch(headers['content-security-policy'], /unsafe-eval|script-src[^;]*unsafe-inline/);
  assert.match(headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(headers['cache-control'], 'no-store');
  const cookies = await desktop.cookies();
  const session = cookies.find(cookie => cookie.name === 'k_vault_session');
  assert.ok(session?.httpOnly && session.secure && session.sameSite === 'Strict');
  // This suite deliberately deletes the cloud vault it creates. Refuse any
  // pre-existing vault or tombstone, even when pointed at a loopback URL.
  const initialCloud = await cloudRecord(desktop);
  assert.equal(initialCloud.revision, 0, 'Vault browser tests require fresh disposable D1 state');
  assert.equal(initialCloud.exists, false);
  assert.equal(initialCloud.envelope, null);
  const uploaded = await desktop.request.post(origin + '/upload', { multipart: {
    storageMode: 'r2',
    file: { name: 'synthetic-isolation.html', mimeType: 'text/html', buffer: Buffer.from('<p>synthetic isolation fixture</p>') },
  } });
  assert.equal(uploaded.status(), 200, await uploaded.text());
  const [{ src }] = await uploaded.json();
  for (const [method, extra] of [['GET', {}], ['HEAD', {}], ['GET', { Range: 'bytes=0-2' }]]) {
    const response = await desktop.request.fetch(origin + src, { method, headers: extra });
    assert.equal(response.status(), extra.Range ? 206 : 200);
    assert.match(response.headers()['content-disposition'], /^attachment/);
    assert.equal(response.headers()['content-type'], 'application/octet-stream');
    assert.match(response.headers()['content-security-policy'], /^sandbox/);
  }
  await page.locator('#setup-master, #unlock-master').waitFor();
  if (await page.locator('#setup-master').isVisible()) {
    await page.locator('#setup-master').fill(vaultPassword);
    await page.locator('#setup-confirm').fill(vaultPassword);
    const creating = waitForMutation(page, 'PUT');
    await page.getByRole('button', { name: '创建密码库' }).click();
    await page.getByRole('button', { name: '更多', exact: true }).waitFor();
    await waitForCommittedMutation(page, creating);
  } else {
    await unlock(page);
  }

  await openMoreTool(page, '导入导出');
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'synthetic.csv', mimeType: 'text/csv',
    buffer: Buffer.from('name,login_username,login_password\nSynthetic browser entry,user,synthetic-entry-secret\n'),
  });
  const importingCsv = waitForMutation(page, 'PUT');
  await page.getByRole('button', { name: '导入', exact: true }).last().click();
  await page.getByText('Synthetic browser entry', { exact: true }).first().waitFor();
  const csvReceipt = await waitForCommittedMutation(page, importingCsv);

  await openMoreTool(page, '导入导出');
  await page.getByRole('button', { name: '导出', exact: true }).click();
  await page.locator('#vault-backup-export').fill(backupPassword);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出并下载' }).click(),
  ]);
  const buffer = await download.createReadStream();
  const chunks = [];
  for await (const chunk of buffer) chunks.push(chunk);
  const backupText = Buffer.concat(chunks).toString();
  const backup = JSON.parse(backupText);
  assert.equal(backup.format, 'kvault-encrypted');
  assert.equal(backup.envelope.context.purpose, 'backup');
  assert.doesNotMatch(backupText, /synthetic-entry-secret/);
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await desktop.grantPermissions(['clipboard-write'], { origin });
  await page.clock.install();
  await page.getByText('Synthetic browser entry', { exact: true }).first().click();
  await page.getByTitle('复制密码', { exact: true }).click();
  await page.getByText('密码已复制', { exact: true }).waitFor();
  await page.clock.fastForward(31_000);
  await page.getByText('剪贴板权限未授予，请手动清除。', { exact: true }).waitFor();
  await page.clock.resume();

  // A second tab shares the session but must unlock independently.
  const second = await desktop.newPage();
  monitor(second);
  await second.goto(origin + '/vault');
  await unlock(second);
  await page.getByRole('button', { name: '锁定', exact: true }).click();
  await second.locator('#unlock-master').waitFor();

  const mobile = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: 'chromium' });
  await restrictToFixture(mobile);
  const phone = await mobile.newPage();
  await login(phone);
  await unlock(phone);
  await phone.getByText('Synthetic browser entry', { exact: true }).first().waitFor();
  await openMoreTool(phone, '导入导出');
  await phone.getByRole('button', { name: '导入', exact: true }).click();
  await phone.locator('input[type=file]').setInputFiles({
    name: 'synthetic-encrypted.json', mimeType: 'application/json', buffer: Buffer.from(backupText),
  });
  await phone.locator('#vault-backup-import').fill(backupPassword);
  const importingPhone = waitForMutation(phone, 'PUT');
  await phone.getByRole('button', { name: '导入', exact: true }).last().click();
  await phone.getByText(/已导入 \d+ 条记录/).waitFor();
  // The import toast only confirms the local document edit, not its debounced
  // cloud save. Do not race that write against later destructive actions.
  const phoneReceipt = await waitForCommittedMutation(phone, importingPhone);
  assert.equal(phoneReceipt.revision, csvReceipt.revision + 1);
  await phone.clock.install();
  await openMoreTool(phone, '设置');
  const picker = phone.getByRole('button', { name: /^自动锁定：/ });
  const savingLockSetting = waitForMutation(phone, 'PUT');
  await picker.press('Enter');
  await phone.keyboard.press('Home');
  await phone.keyboard.press('Enter');
  assert.equal(await picker.getAttribute('aria-label'), '自动锁定：1 分钟');
  // Auto-lock settings are part of the encrypted Vault document too.
  const lockSettingReceipt = await waitForCommittedMutation(phone, savingLockSetting);
  assert.equal(lockSettingReceipt.revision, phoneReceipt.revision + 1);
  await phone.clock.fastForward(61_000);
  await phone.locator('#unlock-master').waitFor();

  // A real, step-up-protected cloud delete establishes a durable tombstone.
  // Use the second desktop tab without a virtual clock for the authenticated actions.
  await unlock(second);
  // Unlock renders immediately, then asynchronously pulls the new cloud version.
  await waitForSyncedRevision(second, lockSettingReceipt.revision);
  const beforeDelete = await cloudRecord(desktop);
  assert.equal(beforeDelete.revision, lockSettingReceipt.revision);
  assert.equal(beforeDelete.exists, true);
  assert.ok(beforeDelete.revision > 0);
  assert.equal(beforeDelete.envelope.context.purpose, 'sync');
  assert.doesNotMatch(JSON.stringify(beforeDelete), /synthetic-entry-secret/);
  await openMoreTool(second, '设置');
  const deleting = waitForMutation(second, 'DELETE');
  second.once('dialog', async dialog => {
    assert.match(dialog.message(), /确认删除云端密码库/);
    await dialog.accept();
  });
  await second.getByRole('button', { name: '删除云端密码库' }).click();
  await completePasswordStepUp(second);
  assert.equal((await assertMutationOk(await deleting)).deleted, true);
  await second.getByText('云端密码库已删除，当前仅保留本地加密副本。', { exact: true }).waitFor();
  const tombstone = await cloudRecord(desktop);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.exists, false);
  assert.equal(tombstone.envelope, null);
  assert.equal(tombstone.revision, beforeDelete.revision + 1);

  // Create a new vault chained to the tombstone, then restore the encrypted backup.
  await second.keyboard.press('Escape');
  await second.getByRole('button', { name: '新建云端密码库' }).click();
  await second.locator('#setup-master').fill(vaultPassword);
  await second.locator('#setup-confirm').fill(vaultPassword);
  const recreating = waitForMutation(second, 'PUT');
  second.once('dialog', async dialog => {
    assert.match(dialog.message(), /确认创建新的云端密码库/);
    await dialog.accept();
  });
  await second.getByRole('button', { name: '创建密码库' }).click();
  await completePasswordStepUp(second);
  assert.equal((await assertMutationOk(await recreating)).revision, tombstone.revision + 1);
  await second.getByText('密码库已创建并同步至云端', { exact: true }).waitFor();
  const recreated = await cloudRecord(desktop);
  assert.notEqual(recreated.envelope.context.id, beforeDelete.envelope.context.id);
  assert.equal(recreated.envelope.context.generation, 1);
  assert.equal(recreated.envelope.context.parent, await second.evaluate(
    revision => window.VaultEnvelope.tombstoneDigest(revision), tombstone.revision));
  await second.getByText('暂无记录，点击「新建」添加第一条。', { exact: true }).waitFor();

  await openMoreTool(second, '导入导出');
  await second.getByRole('button', { name: '导入', exact: true }).click();
  await second.locator('input[type=file]').setInputFiles({
    name: 'synthetic-encrypted.json', mimeType: 'application/json', buffer: Buffer.from(backupText),
  });
  await second.locator('#vault-backup-import').fill(backupPassword);
  const restoring = waitForMutation(second, 'PUT');
  await second.getByRole('button', { name: '导入', exact: true }).last().click();
  await second.getByText('已从加密备份恢复密码库', { exact: true }).waitFor();
  assert.equal((await assertMutationOk(await restoring)).revision, recreated.revision + 1);
  const restored = await cloudRecord(desktop);
  assert.equal(restored.revision, recreated.revision + 1);
  assert.equal(restored.envelope.context.id, recreated.envelope.context.id);
  assert.doesNotMatch(JSON.stringify(restored), /synthetic-entry-secret/);

  const fresh = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: 'chromium' });
  await restrictToFixture(fresh);
  const restoredPhone = await fresh.newPage();
  await login(restoredPhone);
  await unlock(restoredPhone);
  await restoredPhone.getByText('Synthetic browser entry', { exact: true }).first().waitFor();

  assert.deepEqual(errors, []);
  console.log('Local Pages preview: Chromium Vault sync, cloud delete, and encrypted backup recovery passed.');
} finally {
  await browser.close();
}
