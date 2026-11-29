import assert from 'node:assert/strict';

const origin = process.env.KVAULT_PASSKEY_PREVIEW;
if (!origin || !/^http:\/\/localhost:\d+$/.test(origin)) {
  throw new Error('Set KVAULT_PASSKEY_PREVIEW to a disposable local Wrangler Pages preview on localhost.');
}
const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({
  executablePath: process.env.KVAULT_CHROMIUM || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const password = 'synthetic-site-password';
const admin = '/admin/system';
const login = '/login?redirect=' + encodeURIComponent(admin);

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });

  async function passwordLogin() {
    await page.goto(origin + login);
    await page.locator('#username').fill('vault-test');
    await page.locator('#password').fill(password);
    await page.locator('#loginBtn').click();
    await page.waitForURL('**' + admin);
  }

  await passwordLogin();
  const panel = page.getByRole('region', { name: 'Passkey', exact: true });
  const dialog = page.getByRole('dialog', { name: '二次认证' });
  await panel.getByRole('textbox', { name: 'Passkey 名称' }).fill('虚拟认证器');
  await panel.getByRole('button', { name: '添加 Passkey' }).click();
  await dialog.getByLabel('站点登录密码').fill(password);
  await dialog.getByRole('button', { name: '验证密码' }).click();
  await panel.getByText('虚拟认证器', { exact: true }).waitFor();

  await context.clearCookies();
  await page.goto(origin + login);
  await page.getByRole('button', { name: '使用 Passkey 登录' }).click();
  await page.waitForURL('**' + admin);
  assert.match(await page.getByRole('region', { name: '设备与会话' }).getByText(/Passkey/).first().textContent(), /Passkey/);

  await page.getByRole('button', { name: '退出其他会话' }).click();
  await page.locator('.dialog-panel').getByRole('button', { name: '确认退出' }).click();
  await dialog.getByRole('button', { name: '使用 Passkey', exact: true }).click();
  await page.getByText('会话已退出', { exact: true }).waitFor();

  await panel.getByRole('button', { name: '撤销', exact: true }).click();
  await page.locator('.dialog-panel').getByRole('button', { name: '确认撤销' }).click();
  await dialog.getByRole('button', { name: '使用 Passkey', exact: true }).click();
  await page.waitForURL(url => url.pathname === '/login' || url.pathname === '/login.html');

  await passwordLogin();
  await panel.getByText('此域名尚未登记 Passkey。', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Local Wrangler/D1 and Chromium virtual authenticator: registration, Passkey login, step-up, revocation and password recovery passed.');
} finally {
  await browser.close();
}
