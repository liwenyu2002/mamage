// node scripts/test-studio-video-routes-browser.cjs [dist] [scenario ...]
// runCases resolves argv[2] or MAMAGE_WEB_DIST and blocks non-fixture traffic.
const assert = require('node:assert/strict');
const { runCases, denySave, expectProtected } = require('./test-studio-entry-budget.cjs');

const projectKey = 'mamage_video_editor_project_v2:7:11';
const localCopyPrefix = 'mamage_video_publication_v1:["7","11","local",';
const readLocal = page => page.evaluate(({ projectKey, localCopyPrefix }) => ({
  project: JSON.parse(localStorage.getItem(projectKey)),
  revisions: Object.keys(localStorage).filter(key => key.startsWith(localCopyPrefix) && key.includes(':revision:'))
    .map(key => ({ key, ...JSON.parse(localStorage.getItem(key)) })),
}), { projectKey, localCopyPrefix });

const platforms = {
  wechat: ['视频号', '现场报道', '摄制署名'],
  douyin: ['抖音', '开场与收尾', '开场一句'],
  xiaohongshu: ['小红书视频', '视频笔记'],
};
const field = (root, name) => root.getByRole('textbox', { name, exact: true });
const button = (root, name) => root.getByRole('button', { name, exact: true });
const dialog = page => page.getByRole('dialog', { name: '发布文案', exact: true });

async function mobileInput(page) {
  await page.setViewportSize({ width: 375, height: 812 });
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  return async locator => {
    await locator.click({ trial: true });
    const box = await locator.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 376, '触控入口超出手机宽度');
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
}

async function verify(page, key) {
  const panel = dialog(page);
  const [, tool, input] = platforms[key];
  const selector = panel.getByRole('combobox', { name: '发布平台', exact: true });
  await selector.waitFor();
  assert.equal(new URL(page.url()).pathname, '/function/video');
  assert.equal(await selector.inputValue(), key);
  assert.equal(await panel.locator('.ve-publication-tool').count(), 1);
  await panel.getByRole('region', { name: tool, exact: true }).waitFor();
  if (input) assert.ok(await field(panel, input).isEditable());
  else {
    await panel.locator('.ve-publication-cover[open]').waitFor();
    assert.ok(await button(panel, '复制正文与话题').isVisible());
  }
  assert.ok(await panel.locator('.ve-publication').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  return panel;
}

async function enter(page, key, activate) {
  await activate(page.getByRole('button', { name: /切换编辑类型/ }));
  const menu = page.getByRole('menu', { name: '切换编辑类型' });
  await activate(menu.getByRole('menuitem', { name: platforms[key][0], exact: true }));
  return verify(page, key);
}

async function close(panel, activate) {
  await activate(button(panel, '取消'));
  await panel.waitFor({ state: 'hidden' });
}

const cases = [];
for (const key of Object.keys(platforms)) for (const mobile of [false, true]) cases.push({
  name: 'direct-' + key + (mobile ? '-mobile' : ''), route: key === 'xiaohongshu' ? 'xiaohongshu' : 'weibo', seed: {},
  async run(page, check) {
    const activate = mobile ? await mobileInput(page) : locator => locator.press('Enter');
    const writer = field(page, key === 'xiaohongshu' ? '笔记正文' : '微博正文');
    await writer.waitFor();
    await check('writer', 'materials', 'writer', { restart: true });
    const panel = await enter(page, key, activate);
    assert.equal(await field(panel, '正文').inputValue(), '');
    assert.equal(await field(panel, '标题').inputValue(), '');
    await check('direct-' + key, 'video', 'video-editor', { restart: true });
    assert.deepEqual(await readLocal(page), { project: null, revisions: [] }, '仅直达平台不应创建工程或文案');
    const backAndForward = async () => {
      await page.goBack();
      await writer.waitFor();
      await page.goForward();
    };
    if (mobile) {
      await backAndForward();
      await verify(page, key);
      await check('forward-' + key, 'video', 'video-editor', { restart: true });
      assert.deepEqual(await readLocal(page), { project: null, revisions: [] }, '前进恢复平台不应写入空工程');
    }
    await close(panel, activate);
    assert.deepEqual(await readLocal(page), { project: null, revisions: [] }, '关闭未编辑的文案不应保存空工程');
    if (mobile && key === 'douyin') {
      const reopened = await enter(page, key, activate);
      await reopened.getByRole('combobox', { name: '发布平台' }).selectOption('wechat');
      await backAndForward();
      await close(await verify(page, 'wechat'), activate);
      await backAndForward();
      await field(page, '工程名称').waitFor();
      await check('closed-forward', 'video', 'video-editor', { restart: true });
      assert.equal(await dialog(page).count(), 0, '主动关闭后前进不应重新打开');
      await page.reload();
      await field(page, '工程名称').waitFor();
      await check('closed-refresh', 'video', 'video-editor');
      assert.equal(await dialog(page).count(), 0, '主动关闭后刷新不应重新打开');
      assert.deepEqual(await readLocal(page), { project: null, revisions: [] });
    }
  },
});

cases.push({
  name: 'first-copy-refresh', route: 'weibo', seed: {},
  async run(page, check) {
    const activate = locator => locator.click();
    await field(page, '微博正文').waitFor();
    await check('writer', 'materials', 'writer', { restart: true });
    const panel = await enter(page, 'douyin', activate);
    assert.deepEqual(await readLocal(page), { project: null, revisions: [] });
    const body = '校运会接力赛，最后一棒冲线！';
    await field(panel, '正文').fill(body);
    await check('first-edit', 'video', 'video-editor', { idle: true, restart: true });
    const { project, revisions } = await readLocal(page);
    assert.ok(project?.creationKey, '首次编辑文案后，应在关闭前保存父工程的本机标识');
    assert.equal(project.serverProjectId, null);
    assert.equal(revisions.length, 1);
    const [copy] = revisions;
    const scope = JSON.stringify(['7', '11', 'local', project.creationKey]);
    assert.equal(copy.key, 'mamage_video_publication_v1:' + scope + ':revision:douyin:' + copy.id);
    assert.equal(copy.platform, 'douyin');
    assert.equal(copy.draft.body, body);

    // Reload with the dialog still open. Closing must not be required for recovery.
    await page.reload();
    await field(page, '工程名称').waitFor();
    await check('restored-editor', 'video', 'video-editor', { restart: true });
    assert.equal(await dialog(page).count(), 0, '未关闭时刷新也应手动重开文案');
    const reopened = await enter(page, 'douyin', activate);
    assert.equal(await field(reopened, '正文').inputValue(), body);
    const restored = await readLocal(page);
    assert.equal(restored.project?.creationKey, project.creationKey);
    assert.deepEqual(restored.revisions, revisions, '刷新后应复用同一份文案，不应生成新副本');
    await check('restored-copy', 'video', 'video-editor');
    await close(reopened, activate);

    // A copywriter may start on a phone before the camera team supplies any clips.
    const writes = [];
    let saved;
    await page.route(url => /^\/api\/video-projects(?:\/42(?:\/publications)?)?$/.test(url.pathname), route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path === '/api/video-projects') {
        const payload = request.postDataJSON();
        writes.push(payload);
        saved = { id: '42', version: 1, project: payload.project, name: payload.name };
        return route.fulfill({ json: { project: saved } });
      }
      if (request.method() !== 'GET') return route.fallback();
      if (path === '/api/video-projects') return route.fulfill({ json: { projects: saved ? [saved] : [] } });
      if (path.endsWith('/publications')) return route.fulfill({ json: { items: [] } });
      return route.fulfill({ json: { project: saved, renderHistory: { jobs: [] } } });
    });
    await button(page, '新建工程').click();
    await page.waitForFunction(key => localStorage.getItem(key) === null, projectKey);
    assert.deepEqual(writes.map(item => item.clientRequestId), [project.creationKey]);
    assert.deepEqual(saved.project.clips, []);
    assert.ok(!JSON.stringify(writes).includes(body), '本机文案不会随剪辑工程提交');
    const select = page.getByLabel('载入云端工程');
    await select.selectOption('42');
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.serverProjectId === '42', projectKey);
    assert.equal(await field(await enter(page, 'douyin', activate), '正文').inputValue(), body,
      '切回先写文案的工程可继续编辑原稿');
    await check('reopen-after-switch', 'video', 'video-editor');
  },
});

cases.push({
  name: 'caption-refresh', route: 'video',
  seed: { [projectKey]: { name: '校运会', clips: [{ id: 'shot', kind: 'blank', inPoint: 0, outPoint: 5 }],
    serverProjectId: '18', cloudVersion: 1, cloudSynced: true } },
  async run(page, check) {
    await page.route(url => url.pathname === '/api/video-projects/18', route => route.request().method() === 'GET'
      ? route.fulfill({ json: { project: { id: '18', version: 1 }, renderHistory: { jobs: [] } } }) : route.fallback());
    const input = page.getByPlaceholder(/添加字幕/);
    const text = '接力赛最后一棒';
    await button(page, '到结尾').click();
    const position = await input.getAttribute('placeholder');
    assert.match(position, /05/);
    await input.fill(text);
    assert.ok(!JSON.stringify((await readLocal(page)).project).includes(text), '未添加的字幕不能进入时间线');
    await check('typing', 'video', 'video-editor', { restart: true });
    await page.reload();
    await page.locator('.ve-save-status.is-saved').waitFor();
    assert.equal(await input.inputValue(), text);
    assert.equal(await input.getAttribute('placeholder'), position);
    await button(page, '新建工程').click();
    assert.equal((await readLocal(page)).project.serverProjectId, '18');
    await input.fill('');
    await button(page, '新建工程').click();
    await page.waitForFunction(key => localStorage.getItem(key) === null, projectKey);
    await check('cleared', 'video', 'video-editor', { restart: true });
    await page.reload();
    assert.equal(await input.inputValue(), '');
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage) throw new DOMException('Full', 'QuotaExceededError');
        return save.call(this, key, value);
      };
    });
    await input.fill(text);
    await expectProtected(page);
    await input.fill('');
    assert.ok(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));
    await check('blank', 'video', 'video-editor');
  },
});

cases.push({
  name: 'unsaved-project-back', route: 'weibo',
  seed: { [projectKey]: { name: '校运会初剪', clips: [], serverProjectId: '18', cloudVersion: 1, cloudSynced: true } },
  async run(page, check) {
    const activate = await mobileInput(page);
    await field(page, '微博正文').waitFor();
    await check('writer', 'materials', 'writer', { restart: true });
    const receipt = Promise.withResolvers(), writes = [];
    await page.route(url => url.pathname === '/api/video-projects/18', async route => {
      if (route.request().method() === 'PUT') {
        writes.push(route.request().postDataJSON().name);
        await receipt.promise;
      } else if (route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({ json: { project: { id: '18', version: 1 + writes.length } } });
    });
    await denySave(page, projectKey);
    await activate(page.getByRole('button', { name: /切换编辑类型/ }));
    await activate(page.getByRole('menuitemradio', { name: '视频剪辑', exact: true }));
    const name = field(page, '工程名称');
    const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    await page.locator('.ve-save-status.is-saved').waitFor();
    assert.equal(await canLeave(), true, '只恢复工程不应拦截工作空间切换');
    await name.fill('校运会精剪');
    try {
      await expectProtected(page);
      assert.deepEqual(writes, [], '自动保存发出前就应保护本机未存的修改');
      const cancel = page.waitForEvent('dialog').then(dialog => dialog.dismiss());
      await Promise.all([cancel, page.goBack()]);
      await page.waitForURL('**/function/video');
      assert.equal(await name.inputValue(), '校运会精剪');
      await page.locator('.ve-save-status.is-saving').waitFor();
      await expectProtected(page);
    } finally { receipt.resolve(); }
    await page.locator('.ve-save-status.is-saved').waitFor();
    assert.deepEqual(writes, ['校运会精剪']);
    assert.equal(await canLeave(), true, '云端已确认当前版本，不应继续拦截');
    await check('saved', 'video', 'video-editor');
    await page.goBack();
    await field(page, '微博正文').waitFor();
  },
});

// An existing local clip keeps edits local, including an unsynced project rename.
const project = {
  name: '迎新采访初剪', creationKey: 'studio-local-cut', aspectRatio: '9:16',
  sources: [{ id: 'camera', name: '迎新采访原片', duration: 12 }],
  clips: [{ id: 'intro', sourceId: 'camera', title: '迎新现场', inPoint: 2, outPoint: 8 }],
};
for (const mobile of [false, true]) cases.push({
  name: mobile ? 'edited-mobile' : 'edited-desktop', route: 'video',
  seed: { [projectKey]: project },
  async run(page, check) {
    const activate = mobile ? await mobileInput(page) : locator => locator.click();
    const name = field(page, '工程名称');
    await page.waitForFunction(value => document.querySelector('input[aria-label="工程名称"]')?.value === value, project.name);
    await name.fill('迎新采访精剪');
    const editor = await name.elementHandle();
    await check('local-cut', 'video', 'video-editor', { restart: true });
    const copies = {};
    for (const key of ['douyin', 'wechat', 'xiaohongshu']) {
      const panel = await enter(page, key, activate);
      assert.equal(await field(panel, '正文').inputValue(), key === 'xiaohongshu' ? '' : '迎新现场');
      const title = platforms[key][0] + '迎新手记';
      await field(panel, '标题').fill(title);
      await field(panel, '话题').fill('#' + key);
      let body = '手写采访段落';
      await field(panel, '正文').fill(body);
      if (key === 'douyin') {
        await field(panel, '开场一句').fill('你还记得报到那天吗？');
        body = '你还记得报到那天吗？';
      } else if (key === 'wechat') {
        await field(panel, '摄制署名').fill('校记者团');
        body += '\n\n摄制｜校记者团';
      } else {
        await activate(panel.getByText('选段生成时间目录', { exact: true }));
        await panel.getByRole('checkbox', { name: /迎新现场/ }).check();
        await activate(button(panel, '按时间追加到笔记（1）'));
        body += '\n\n00:00  迎新现场';
      }
      assert.equal(await field(panel, '正文').inputValue(), body);
      copies[key] = [title, body, '#' + key];
      await close(panel, activate);
    }
    await check('three-tools', 'video', 'video-editor');
    async function expectCopy(panel, key) {
      assert.deepEqual(await Promise.all(['标题', '正文', '话题'].map(label => field(panel, label).inputValue())), copies[key]);
    }
    // Re-enter the last selected channel, then switch inside the same dialog.
    for (const [key, next] of [['xiaohongshu', 'douyin'], ['douyin', 'wechat'], ['wechat', 'xiaohongshu']]) {
      const panel = await enter(page, key, activate);
      await expectCopy(panel, key);
      await panel.getByRole('combobox', { name: '发布平台', exact: true }).selectOption(next);
      await verify(page, next);
      await expectCopy(panel, next);
      await close(panel, activate);
    }
    assert.ok(await editor.evaluate(el => el.isConnected && el.value === '迎新采访精剪'), '切换频道不得重建工程');
    await check('reopen', 'video', 'video-editor', { delta: 0 });
  },
});

runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
