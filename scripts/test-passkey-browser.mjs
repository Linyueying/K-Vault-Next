import assert from 'node:assert/strict';
import fs from 'node:fs';

const origin = process.env.KVAULT_PASSKEY_PREVIEW;
if (!origin || !/^http:\/\/localhost:\d+$/.test(origin)) {
  throw new Error(
    'Set KVAULT_PASSKEY_PREVIEW=http://localhost:<port> to a disposable local Wrangler Pages preview ' +
    '(e.g. npx wrangler pages dev ./ --kv img_url --d1 DB --r2 R2_BUCKET --port 8099 ' +
    '--binding BASIC_USER=vault-test --binding BASIC_PASS=synthetic-site-password).'
  );
}
const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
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
const user = process.env.KVAULT_TEST_USER || process.env.BASIC_USER || 'vault-test';
const password = process.env.KVAULT_TEST_PASS || process.env.BASIC_PASS || 'synthetic-site-password';
const admin = '/admin/system#security-settings';
const login = '/login?redirect=' + encodeURIComponent(admin);

try {
  const context = await browser.newContext();
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });

  async function passwordLogin(followExistingRedirect = false) {
    if (!followExistingRedirect) await page.goto(origin + login);
    await page.locator('#username').fill(user);
    await page.locator('#password').fill(password);
    await page.locator('#loginBtn').click();
    await page.waitForURL('**' + admin);
  }

  const settings = page.locator('[data-native-settings]');
  const panel = settings.locator('[data-settings-panel="passkeys"]');
  const key = panel.getByRole('listitem').filter({ hasText: '虚拟认证器' });
  const dialog = page.getByRole('dialog', { name: '二次认证' });

  // The old bookmark must open Security directly; navigating there by hand
  // would mask a broken deep link. Its management panels load on demand.
  async function openPasskeys() {
    await settings.getByRole('heading', { name: '访问与安全', exact: true }).waitFor();
    await settings.getByRole('button', { name: '通行密钥', exact: true }).click();
    await panel.getByRole('heading', { name: '通行密钥', exact: true }).waitFor();
  }

  await passwordLogin();
  await openPasskeys();
  await panel.getByLabel('新通行密钥备注', { exact: true }).fill('虚拟认证器');
  await panel.getByRole('button', { name: '登记通行密钥', exact: true }).click();
  await panel.getByRole('button', { name: '确认操作', exact: true }).click();
  await dialog.getByLabel('站点登录密码').fill(password);
  await dialog.getByRole('button', { name: '验证密码' }).click();
  await key.getByText('虚拟认证器', { exact: true }).waitFor();

  await context.clearCookies();
  await page.goto(origin + login);
  await page.getByRole('button', { name: '使用 Passkey 登录' }).click();
  await page.waitForURL('**' + admin);

  await openPasskeys();
  await key.getByRole('button', { name: '撤销此通行密钥', exact: true }).click();
  await panel.getByRole('button', { name: '确认操作', exact: true }).click();
  await dialog.getByRole('button', { name: '使用 Passkey', exact: true }).click();

  // Revoking the key used for this session signs it out. Follow the real
  // anonymous landing page and keep the original security bookmark intact.
  await page.waitForURL(url => url.pathname === '/promo' || url.pathname === '/promo.html');
  assert.equal(new URL(page.url()).searchParams.get('from'), admin);
  const session = await context.request.get(origin + '/api/auth/check');
  assert.equal(session.status(), 200);
  assert.equal((await session.json()).authenticated, false);
  await page.locator('[data-promo-login]').click();
  await page.waitForURL(url => url.pathname === '/login' || url.pathname === '/login.html');
  assert.equal(new URL(page.url()).searchParams.get('redirect'), admin);
  await passwordLogin(true);
  await openPasskeys();
  await panel.getByText('还没有通行密钥。', { exact: true }).waitFor();
  assert.equal(await key.count(), 0);
  assert.deepEqual(errors, []);
  console.log('Local Wrangler/D1 and Chromium virtual authenticator: registration, Passkey login, step-up, revocation and password recovery passed.');
} finally {
  await browser.close();
}
