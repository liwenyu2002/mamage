const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = path.resolve(process.env.MAMAGE_WEB_DIST || path.join(__dirname, '../dist'));
const origin = 'http://account-password.fixture';
const token = 'synthetic-account-token';
const policyError = '密码须为8-16位，且为字母和数字的组合';
const assetTypes = { '.js': 'text/javascript', '.css': 'text/css' };

async function main() {
  const browser = await chromium.launch();
  let finishUpdate;
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce' });
    await context.addInitScript(value => localStorage.setItem('mamage_jwt_token', value), token);
    const requests = [], errors = [], unexpectedWrites = [];
    let savedPassword;
    let pendingUpdate;
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const { pathname } = url;
      if (request.isNavigationRequest()) {
        return route.fulfill({ path: path.join(dist, 'index.html'), contentType: 'text/html' });
      }
      if (/^\/bundle\.[\w.-]+\.(js|css)$/.test(pathname)) {
        return route.fulfill({ path: path.join(dist, path.basename(pathname)), contentType: assetTypes[path.extname(pathname)] });
      }
      if (pathname === '/api/users/me/password' && request.method() === 'PUT') {
        const body = request.postDataJSON();
        requests.push({ authorization: request.headers().authorization, body });
        if (savedPassword && !body.currentPassword) {
          return route.fulfill({ status: 400, json: { error: 'MISSING_CURRENT_PASSWORD' } });
        }
        if (savedPassword && body.currentPassword !== savedPassword) {
          return route.fulfill({ status: 401, json: { error: 'INVALID_CURRENT_PASSWORD' } });
        }
        if (body.newPassword === 'Policy123') {
          return route.fulfill({ status: 400, json: { error: 'INVALID_PASSWORD', message: policyError } });
        }
        if (body.newPassword === 'Network123') return route.abort('failed');
        if (pendingUpdate) await pendingUpdate;
        savedPassword = body.newPassword;
        return route.fulfill({ json: { success: true } });
      }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        unexpectedWrites.push({ method: request.method(), pathname });
        return route.abort();
      }
      if (pathname === '/api/users/me') {
        return route.fulfill({ json: { id: 67, name: '样例用户', iamManaged: true, organization_id: 2,
          activeUnitId: 1, permissions: ['photos.view', 'projects.view'] } });
      }
      if (pathname === '/api/workspaces') {
        return route.fulfill({ json: { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '样例工作组' }] } });
      }
      return route.fulfill({ json: [] });
    });

    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/account');
    const current = page.getByPlaceholder('输入当前密码');
    const next = page.getByPlaceholder('输入 8–16 位字母和数字组合');
    const confirm = page.getByRole('button', { name: '确认修改', exact: true });
    await page.getByText('新密码（8–16 位，需同时包含字母和数字）：', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /至少\s*6\s*位|少于\s*6\s*位/);

    async function expectFailure(oldPassword, newPassword, message, expectedBody) {
      await current.fill(oldPassword);
      await next.fill(newPassword);
      const count = requests.length;
      await confirm.click();
      await page.getByText(message, { exact: true }).waitFor();
      assert.deepEqual(requests.slice(count), expectedBody ? [{ authorization: `Bearer ${token}`, body: expectedBody }] : []);
      assert.equal(await current.inputValue(), oldPassword);
      assert.equal(await next.inputValue(), newPassword);
      assert.equal(await confirm.isEnabled(), true);
    }

    for (const password of ['', 'abc123', 'abc1234', '12345678', 'abcdefgh', 'abc12345!', ' abc12345', 'abc12345 ', 'abcdefgh123456789', 'abc123中文']) {
      await expectFailure('Oldpass123', password, password
        ? '新密码须为 8–16 位，需同时包含字母和数字，不含空格或特殊符号'
        : '请输入新密码');
    }

    async function expectSuccess(count, body) {
      await page.getByText('密码已更新，下次登录请使用新密码', { exact: true }).waitFor();
      assert.deepEqual(requests.slice(count), [{ authorization: `Bearer ${token}`, body }]);
      assert.equal(await current.inputValue(), '');
      assert.equal(await next.inputValue(), '');
      assert.equal(await confirm.isEnabled(), true);
    }

    await current.fill('');
    await next.fill('abcd1234');
    await confirm.click();
    await page.getByText('密码修改成功', { exact: true }).waitFor();
    await expectSuccess(0, { newPassword: 'abcd1234' });

    await expectFailure('', 'abcdefgh12345678', '请输入当前密码', { newPassword: 'abcdefgh12345678' });
    await expectFailure(' abcd1234 ', 'abcdefgh12345678', '当前密码错误，请重新输入',
      { currentPassword: ' abcd1234 ', newPassword: 'abcdefgh12345678' });
    await expectFailure('abcd1234', 'Policy123', policyError, { currentPassword: 'abcd1234', newPassword: 'Policy123' });
    await expectFailure('abcd1234', 'Network123', '网络错误，请重试', { currentPassword: 'abcd1234', newPassword: 'Network123' });

    pendingUpdate = new Promise(resolve => { finishUpdate = resolve; });
    await current.fill('abcd1234');
    await next.fill('abcdefgh12345678');
    const count = requests.length;
    const submitted = page.waitForRequest(request => request.url() === origin + '/api/users/me/password');
    await confirm.click();
    await submitted;
    assert.equal(await confirm.isDisabled(), true);
    const { x, y, width, height } = await confirm.boundingBox();
    await page.mouse.dblclick(x + width / 2, y + height / 2);
    await confirm.evaluate(button => button.click());
    finishUpdate();
    await expectSuccess(count, { currentPassword: 'abcd1234', newPassword: 'abcdefgh12345678' });

    pendingUpdate = undefined;
    await current.fill('abcdefgh12345678');
    await next.fill('A1234567');
    await confirm.click();
    await expectSuccess(count + 1, { currentPassword: 'abcdefgh12345678', newPassword: 'A1234567' });
    assert.deepEqual(unexpectedWrites, []);
    assert.deepEqual(errors, []);
    console.log('PASS: account password policy, input retention, first setup, updates and pending submit protection');
  } finally {
    finishUpdate?.();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
