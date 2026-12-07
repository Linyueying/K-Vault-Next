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
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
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

async function unlock(page) {
  await page.locator('#unlock-master').fill(vaultPassword);
  await page.getByRole('button', { name: '解锁', exact: true }).click();
  await page.getByRole('button', { name: '更多', exact: true }).waitFor();
}

try {
  const desktop = await browser.newContext({ acceptDownloads: true });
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
    await page.getByRole('button', { name: '创建密码库' }).click();
    await page.getByRole('button', { name: '更多', exact: true }).waitFor();
  } else {
    await unlock(page);
  }

  await openMoreTool(page, '导入导出');
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'synthetic.csv', mimeType: 'text/csv',
    buffer: Buffer.from('name,login_username,login_password\nSynthetic browser entry,user,synthetic-entry-secret\n'),
  });
  await page.getByRole('button', { name: '导入', exact: true }).last().click();
  await page.getByText('Synthetic browser entry', { exact: true }).first().waitFor();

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
  await phone.getByRole('button', { name: '导入', exact: true }).last().click();
  await phone.getByText(/已导入 \d+ 条记录/).waitFor();
  await phone.clock.install();
  await openMoreTool(phone, '设置');
  const picker = phone.getByRole('button', { name: /^自动锁定：/ });
  await picker.press('Enter');
  await phone.keyboard.press('Home');
  await phone.keyboard.press('Enter');
  assert.equal(await picker.getAttribute('aria-label'), '自动锁定：1 分钟');
  await phone.clock.fastForward(61_000);
  await phone.locator('#unlock-master').waitFor();
  assert.deepEqual(errors, []);
  console.log('Local Pages preview: desktop and mobile-emulated Chromium Vault flow passed.');
} finally {
  await browser.close();
}
