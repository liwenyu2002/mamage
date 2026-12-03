const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

const serverRequire = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = serverRequire('playwright');
const sharp = serverRequire('sharp');
const dist = path.resolve(process.env.MAMAGE_DEPARTMENT_SHARE_DIST || path.join(__dirname, '../dist'));
const artifacts = process.env.MAMAGE_DEPARTMENT_SHARE_ARTIFACTS;
const baseline = process.env.MAMAGE_DEPARTMENT_SHARE_BASELINE === '1';
const albumName = '校园开放日影像';
const longPrefix = '校级活动与跨部门协调工作组 / 学生活动统筹办公室 / ';
const units = [
  { id: 1, name: '校媒中心', role: 'manager' },
  { id: 2, name: '宣传组' },
  { id: 3, name: '宣传组' },
  { id: 4, name: longPrefix + '东区宣传组' },
  { id: 5, name: longPrefix + '西区宣传组' },
];
const permissions = ['photos.view', 'projects.view', 'projects.update', 'photos.edit', 'upload.photo'];
const byName = (name, exact = true) => ({ name, exact });

function serveBuild() {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Build the web app first');
  return http.createServer((req, res) => {
    const file = path.join(dist, new URL(req.url, 'http://fixture.test').pathname);
    const target = file.startsWith(dist + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
      ? file : path.join(dist, 'index.html');
    const contentType = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html' };
    res.setHeader('Content-Type', contentType[path.extname(target)] || 'application/octet-stream');
    fs.createReadStream(target).pipe(res);
  });
}

async function shareScenario(browser, base, image, { width, height }) {
  const posts = [];
  const records = [];
  const errors = [];
  const steps = [];
  let failFirstSend = true;
  const contextOptions = {
    viewport: { width, height }, reducedMotion: 'reduce', locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  };
  const context = await browser.newContext(contextOptions);
  const recipientContext = await browser.newContext(contextOptions);
  const source = { id: 76, name: albumName, title: albumName, projectName: albumName,
    unitId: 1, adminId: 7, count: 1, canEdit: true, createdAt: '2026-10-01' };
  const copy = { ...source, id: 81, unitId: 5, adminId: 8,
    name: albumName + '（副本）', title: albumName + '（副本）', projectName: albumName + '（副本）' };
  const photo = { id: 101, projectId: 76, type: 'normal', title: '开放日现场',
    url: '/api/image/fixture.jpg', thumbUrl: '/api/image/fixture.jpg', tags: [], aiStatus: 'done' };
  const shot = async (page, name) => {
    if (artifacts) await page.screenshot({ path: path.join(artifacts, `${width}-${name}.png`), animations: 'disabled' });
  };
  try {
    for (const [session, token] of [[context, 'fixture-sender'], [recipientContext, 'fixture-recipient']]) {
      await session.addInitScript(token => localStorage.setItem('mamage_jwt_token', token), token);
    }
    const handleApi = async route => {
      const req = route.request();
      const p = new URL(req.url()).pathname;
      const receiving = req.headers().authorization === 'Bearer fixture-recipient';
      const userId = receiving ? 8 : 7;
      const activeUnit = receiving ? { ...units[4], role: 'manager' } : units[0];
      if (p === '/api/image/fixture.jpg') return route.fulfill({ contentType: 'image/jpeg', body: image });
      if (p === '/api/internal-shares' && req.method() === 'POST') {
        const body = req.postDataJSON();
        posts.push(body);
        if (failFirstSend) {
          failFirstSend = false;
          return route.fulfill({ status: 503, json: { error: '暂时无法发送，请重试' } });
        }
        const record = { id: 20 + records.length, projectId: 76, shareType: 'album', albumName, mode: body.mode,
          sourceUnitName: units[0].name, targetUnitName: units.find(unit => unit.id === body.targetUnitId).name,
          sharedByName: '发送人',
          expiresAt: body.permanent ? null : new Date(Date.now() + body.expiresInDays * 86400000).toISOString(),
          ...(body.mode === 'copy' ? { copyStatus: 'ready', copyResult: { projectId: 81 } } : {}) };
        records.push({ body, record });
        return route.fulfill({ status: 201, json: { id: record.id } });
      }
      if (/^\/api\/internal-shares\/\d+\/revoke$/.test(p) && req.method() === 'POST') {
        records.find(entry => entry.record.id === Number(p.split('/')[3])).record.revokedAt = new Date().toISOString();
        posts.push(p);
        return route.fulfill({ json: { success: true } });
      }
      if (req.method() !== 'GET') {
        errors.push(`Unexpected write ${req.method()} ${p}`);
        return route.abort();
      }
      let data = {};
      if (p === '/api/users/me') data = { id: userId, name: receiving ? '接收人' : '发送人', role: 'admin',
        activeUnitId: activeUnit.id, permissions, metadataEditScope: 'unit' };
      else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: activeUnit.id, units: [activeUnit],
        shareTargets: units.map(({ id, name }) => ({ id, name })), access: { canShare: !receiving, canManageMembers: !receiving } };
      else if (p === '/api/workspaces/2/recipients') data = [{ id: 72, name: '东组同学' }];
      else if (p === '/api/workspaces/5/recipients') data = [{ id: 75, name: '西区同学' }];
      else if (/\/recipients$/.test(p)) data = [];
      else if (p === '/api/internal-shares/sent') data = records.map(({ record }) => record);
      else if (p === '/api/internal-shares/received') data = records
        .filter(({ body, record }) => receiving && body.targetUnitId === activeUnit.id && !record.revokedAt)
        .map(({ record }) => record);
      else if (p === '/api/folder-shares/received' || p === '/api/share/mine') data = [];
      else if (p === '/api/album-desktop') data = { albums: receiving ? [copy] : [source], groups: [],
        scope: { organizationId: 2, unitId: activeUnit.id, userId }, workspaceRevision: 1, userRevision: 1,
        preferences: { pins: [], recentItems: [], colors: {}, dismissed: [] } };
      else if (p === '/api/projects/list') data = { list: receiving ? [copy] : [source], total: 1, hasMore: false };
      else if (p === '/api/projects') data = receiving ? [copy] : [source];
      else if (p === '/api/projects/76') data = { ...source, photos: [photo] };
      else if (p === '/api/projects/81') data = { ...copy, photos: [{ ...photo, id: 102, projectId: 81 }] };
      return route.fulfill({ json: data });
    };
    await context.route('**/api/**', handleApi);
    await recipientContext.route('**/api/**', handleApi);
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/?projectId=76');
    const click = async (locator, step) => {
      await locator.click();
      steps.push(step);
    };
    const dialog = page.getByRole('dialog', byName('分享相册'));
    const button = name => dialog.getByRole('button', byName(name));
    const menu = name => page.getByRole('listbox', byName(name));
    const pressTab = name => dialog.getByRole('tab', byName(name)).click();
    const choose = async (field, name) => {
      await click(button(field), `展开${field}`);
      await click(menu(field).getByRole('option', byName(name)), `选中${name}`);
    };

    await click(page.getByRole('button', byName('打开功能')), '打开功能');
    await click(page.getByRole('button', byName('分享当前相册')), '分享当前相册');
    await dialog.getByText(albumName, byName(albumName)).waitFor();
    assert.equal(await button('分享给部门').isEnabled(), false);
    await click(button('接收部门'), '展开接收部门');
    const departmentOptions = menu('接收部门').getByRole('option');
    assert.equal(await departmentOptions.count(), 4);
    const departmentLabels = await departmentOptions.locator('span:first-child').allTextContents();
    await shot(page, 'departments');
    assert.deepEqual(departmentLabels, baseline ? units.slice(1).map(unit => unit.name)
      : ['宣传组 · 部门编号 2', '宣传组 · 部门编号 3', units[3].name, units[4].name]);
    await click(menu('接收部门').getByRole('option', byName(units[4].name)), '选择西区宣传组');
    await click(button('可复制'), '选择可复制');
    await choose('有效期', '永久');

    const departmentControl = button('接收部门').locator('span').first();
    const selectedDepartment = await departmentControl.evaluate(el => ({
      text: el.textContent, clipped: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
    }));
    assert.equal(selectedDepartment.text, units[4].name);
    assert.equal(selectedDepartment.clipped, baseline);
    const footer = dialog.locator('.mamage-modal-footer');
    assert.equal(await dialog.getByRole('button', byName('可复制')).getAttribute('aria-pressed'), 'true');
    assert.equal(await button('有效期').innerText(), '永久');
    assert.equal(await button('接收人').innerText(), '部门所有成员');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const toFirstSend = steps.length + 1;
    await shot(page, 'ready');
    await pressTab('部门记录');
    await dialog.getByText('还没有发出的部门分享', { exact: true }).waitFor();
    await pressTab('部门分享');
    assert.equal(await departmentControl.innerText(), units[4].name);
    assert.equal(await button('有效期').innerText(), '永久');
    assert.equal(await button('可复制').getAttribute('aria-pressed'), 'true');

    const send = footer.getByRole('button', byName('分享给部门'));
    await click(send, '发送');
    await page.getByText('暂时无法发送，请重试', { exact: true }).waitFor();
    assert.equal(await departmentControl.innerText(), units[4].name);
    assert.equal(await button('有效期').innerText(), '永久');
    assert.equal(await button('可复制').getAttribute('aria-pressed'), 'true');
    await shot(page, 'error');
    await click(send, '重试发送');
    await dialog.getByText('副本已就绪', { exact: true }).waitFor();
    await dialog.getByText('永久有效', { exact: true }).waitFor();
    assert.deepEqual(posts, Array(2).fill({ shareType: 'album', projectId: 76, targetUnitId: 5,
      targetUserId: null, mode: 'copy', permanent: true }));
    await shot(page, 'sent');

    // Open the existing workspace inbox as the recipient and follow its link to the independent copy.
    const inbox = await recipientContext.newPage();
    inbox.setDefaultTimeout(7000);
    inbox.on('pageerror', error => errors.push(error.message));
    await inbox.goto(base);
    await inbox.getByRole('button', byName(/账户菜单/)).click();
    await inbox.getByRole('button', byName('工作空间管理')).click();
    const workspace = inbox.getByRole('dialog', byName(units[4].name));
    const received = workspace.locator('.workspace-row').filter({ hasText: albumName });
    await received.getByText('永久有效', { exact: true }).waitFor();
    await shot(inbox, 'received');
    await received.getByRole('button', byName('打开副本')).click();
    await inbox.waitForURL(url => url.searchParams.get('projectId') === '81');
    await inbox.locator('.detail-photo-item').first().waitFor();
    await inbox.close();

    const extraModes = [];
    if (width === 1440) {
      await pressTab('部门分享');
      await button('接收部门').click();
      const matchingDepartments = menu('接收部门').getByRole('option', { name: /^宣传组/ });
      await (baseline ? matchingDepartments.nth(1)
        : menu('接收部门').getByRole('option', byName('宣传组 · 部门编号 3'))).click();
      assert.equal(await departmentControl.innerText(), baseline ? '宣传组' : '宣传组 · 部门编号 3');
      await button('只读').click();
      await send.click();
      await dialog.getByText('只读', { exact: true }).waitFor();
      assert.deepEqual(posts.at(-1), { shareType: 'album', projectId: 76, targetUnitId: 3,
        targetUserId: null, mode: 'read', permanent: true });
      extraModes.push('read/permanent');

      await pressTab('部门分享');
      await button('共同编辑').click();
      assert.equal(await button('有效期').innerText(), '30 天');
      await button('有效期').click();
      assert.deepEqual(await menu('有效期').getByRole('option').locator('span:first-child').allTextContents(),
        ['7 天', '30 天', '90 天']);
      await menu('有效期').getByRole('option', byName('90 天')).click();
      await shot(page, 'collaborate');
      await send.click();
      const row = dialog.locator('.workspace-row').filter({ hasText: '共同编辑' });
      await row.getByText(/到期$/).waitFor();
      assert.deepEqual(posts.at(-1), { shareType: 'album', projectId: 76, targetUnitId: 3,
        targetUserId: null, mode: 'collaborate', expiresInDays: 90 });
      extraModes.push('collaborate/90');

      await row.getByRole('button', byName('撤销')).click();
      const confirm = page.getByRole('dialog', byName('撤销部门分享'));
      assert.equal(await confirm.getByText('撤销后，接收方将不能继续访问此分享。').count(), 1);
      await page.keyboard.press('Escape');
      await confirm.waitFor({ state: 'detached' });
      assert.equal(posts.length, 4);
      await row.getByRole('button', byName('撤销')).click();
      await confirm.getByRole('button', byName('撤销分享')).click();
      await dialog.getByText('已撤销', { exact: true }).waitFor();
      assert.equal(posts.at(-1), '/api/internal-shares/22/revoke');
    }
    assert.deepEqual(errors, []);
    return { width, height, departmentLabels, selectedDepartment, steps, toFirstSend,
      actionsToRetry: 1, recordRoundTripActions: 2, fieldsReentered: 0, recipientOpenedCopy: true, extraModes };
  } finally {
    await context.close();
    await recipientContext.close();
  }
}

(async () => {
  if (artifacts) fs.mkdirSync(artifacts, { recursive: true });
  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#7f9a92' } }).jpeg().toBuffer();
  const server = serveBuild();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch();
    const base = `http://127.0.0.1:${server.address().port}`;
    const cases = [];
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      cases.push(await shareScenario(browser, base, image, viewport));
    }
    console.log(JSON.stringify({ baseline, cases }, null, 2));
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
