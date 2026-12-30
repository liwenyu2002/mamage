const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const JSZip = require('jszip');
const { createRequire } = require('node:module');
const { test, before, after } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://media-transfer.test';
const draftBase = 'mamage.aiNewsWriter.draft.v2:7:11';
const workflowBase = 'mamage.wechat.workflow.v1:7:11';
const priorId = 'prior-wechat';
const priorTitle = '已有公众号独立稿';
const priorBody = '这份旧稿必须保留，取消传稿或确认新稿均不能覆盖它。';
const articlePrefix = draftBase + ':article:';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const textbox = (scope, name) => scope.getByRole('textbox', { name, exact: true });

let app, browser;

before(async () => {
  // Bundle the actual App in memory with no environment files, sign-in or server.
  const { build } = await import('vite');
  const { output } = await build({ root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: path.join(root, 'src/index.jsx') } },
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  const entry = output.find(file => file.isEntry).fileName;
  app = {
    html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<div id="root"></div><div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div><script type="module" src="/${entry}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])),
  };
  browser = await chromium.launch();
});

after(async () => { await browser?.close(); });

async function setup(t, { seedWechat = false, drafts = [], routeFixture, deliverySources } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [], external = [], mutations = [], generation = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(external, [], 'App must stay within the intercepted fixture origin');
    assert.deepEqual(generation, [], 'direct editing and transfers must never generate or poll a task');
    assert.deepEqual(mutations, [], 'this flow must make no backend writes');
    assert.deepEqual(errors, [], 'App must complete without browser errors');
  });
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(({ entries }) => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      return key === 'mamage_jwt_token' ? true : get.call(this, key);
    };
    if (!sessionStorage.getItem('media-transfer-seeded')) {
      for (const [key, value] of entries) if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(value));
      sessionStorage.setItem('media-transfer-seeded', '1');
    }
  }, { entries: seedWechat ? [
    [`${workflowBase}:active-article`, priorId],
    [`${workflowBase}:article:${priorId}`, { mode: 'ai', stage: 'content' }],
    [articlePrefix + priorId, { activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
      channelContent: { wechat_article: { title: priorTitle, markdownText: priorBody, manual: true } } }],
  ] : drafts });
  await context.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), pathname = url.pathname;
    if (url.origin !== origin) {
      external.push(url.origin);
      return route.abort();
    }
    if (/^\/api\/ai\/news\/(?:generate|batches|jobs)(?:\/|$)|^\/api\/wechat-compositions\/(?:layout|revision|content-template)(?:\/|$)/.test(pathname)) {
      generation.push(`${req.method()} ${pathname}`);
      return route.fulfill({ status: 501, json: { message: 'Unexpected generation request' } });
    }
    if (pathname === '/api/photos/delivery-sources' && req.method() === 'POST' && deliverySources) {
      const { photoIds } = req.postDataJSON();
      return route.fulfill({ json: { items: deliverySources(photoIds, req.headers()['x-mamage-unit-id']) } });
    }
    if (req.method() !== 'GET') {
      mutations.push(`${req.method()} ${pathname}`);
      return route.fulfill({ status: 501, json: { message: 'Unexpected mutation' } });
    }
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(pathname);
    if (asset) return route.fulfill({ contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body: asset.code || asset.source });
    if (pathname.startsWith('/test-image/')) return route.fulfill({ contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64') });
    if (pathname === '/api/users/me') return route.fulfill({ json: {
      id: 7, name: '本地编辑', activeUnitId: 11, permissions: ['photos.view', 'projects.view', 'ai.generate'],
    } });
    if (pathname === '/api/workspaces') return route.fulfill({ json: {
      enabled: true, activeUnitId: 11, units: [{ id: 11, name: '本地测试组' }],
    } });
    if (pathname === '/api/ai/news/capabilities') return route.fulfill({ json: {
      generationAvailable: false, channels: ['press_release', 'xiaohongshu', 'wechat_article', 'weibo'].map(key => ({ key })),
    } });
    if (pathname === '/api/ai/news/recoverable-drafts') return route.fulfill({ json: { items: [] } });
    const fixture = routeFixture?.(url, req);
    if (fixture) return route.fulfill(fixture);
    if (pathname.startsWith('/api/')) return route.fulfill({ json: { list: [], total: 0 } });
    return route.fulfill({ status: 404, body: '' });
  });
  return page;
}

async function markdownField(page) {
  const input = textbox(page, '稿件正文');
  if (!await input.isVisible()) await page.locator('.news-source-editor summary').click();
  await input.waitFor();
  return input;
}

async function readTitle(page) {
  return textbox(page, '稿件标题').evaluate(element => element.value ?? element.textContent);
}

async function switchPlatform(page, label, slug) {
  if (new URL(page.url()).pathname === '/function/' + slug) return;
  const nav = page.getByRole('navigation', { name: '媒体平台' });
  await nav.getByRole('button', { name: /切换编辑类型/ }).click();
  await page.getByRole('menuitemradio', { name: label, exact: true }).click();
  await page.waitForURL(origin + '/function/' + slug);
}

async function transfer(page, label, slug, incomingTitle, manuscriptTitle, manuscriptText) {
  await button(page, '转到其他平台').click();
  await button(page.getByRole('dialog', { name: '选一个编辑台' }), label).click();
  await page.waitForURL(origin + '/function/' + slug);
  const incoming = page.getByRole('dialog', { name: incomingTitle, exact: true });
  await incoming.getByText(manuscriptTitle, { exact: true }).waitFor();
  assert.ok((await incoming.innerText()).includes(manuscriptText), 'incoming preview shows the current source text');
  return incoming;
}

const persistedWechat = page => page.evaluate(prefix =>
  Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => {
    try { return [key.slice(prefix.length), JSON.parse(localStorage.getItem(key))?.channelContent?.wechat_article]; }
    catch { return [key, null]; }
  }).filter(([, draft]) => draft?.markdownText).map(([id, draft]) => [id, draft.title, draft.markdownText]), articlePrefix);

test('直接写稿从空白建立新闻稿，刷新保留手工正文', async t => {
  const page = await setup(t);
  await page.goto(origin + '/function/news');
  await button(page, '直接写稿').click();
  const title = '不经生成的手写新闻';
  const body = '在编辑区从空白手工写下第一段。\n\n第二段也保留。';
  await textbox(page, '稿件标题').fill(title);
  await (await markdownField(page)).fill(body);
  await page.reload();
  assert.equal(await readTitle(page), title);
  assert.equal(await (await markdownField(page)).inputValue(), body);
});

test('直接编辑原文后，从新闻稿到小红书，再传为独立公众号稿', async t => {
  const page = await setup(t, { seedWechat: true });
  await page.goto(origin + '/function/news');
  const title = '校园开放日手记';
  const original = '学生在开放日向来访家长演示作品。';
  const material = `# ${title}\n\n${original}`;
  await page.locator('#news-source-material').fill(material);
  await button(page, '直接编辑原文').click();
  assert.equal(await readTitle(page), title);
  const news = await markdownField(page);
  assert.equal(await news.inputValue(), material);
  const newsBody = original + '\n\n志愿者协助观众入场。';
  await news.fill(newsBody);

  await button(page, '转到其他平台').click();
  const chooser = page.getByRole('dialog', { name: '选一个编辑台' });
  await chooser.waitFor();
  await page.keyboard.press('Escape');
  await chooser.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).pathname, '/function/news');
  assert.equal(await news.inputValue(), newsBody);

  const toNote = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', title, original);
  await button(toNote, '直接编辑').click();
  const noteTitle = textbox(page, '笔记标题'), noteBody = textbox(page, '笔记正文');
  assert.equal(await noteTitle.inputValue(), title);
  assert.equal(await noteBody.inputValue(), newsBody);
  const editedTitle = '开放日体验笔记';
  const editedBody = newsBody + '\n\n这是笔记里独有的现场感受。';
  await noteTitle.fill(editedTitle);
  await noteBody.fill(editedBody);
  const topic = textbox(page, '添加话题');
  for (const tag of ['待删除话题', '校园开放日', '作品分享']) {
    await topic.fill(tag);
    await topic.press('Enter');
  }
  await button(page, '移除话题 待删除话题').click();

  const toWechat = () => transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件',
    editedTitle, '这是笔记里独有的现场感受。');
  const first = await toWechat();
  await button(first, '取消').click();
  await first.waitFor({ state: 'hidden' });
  assert.deepEqual(await persistedWechat(page), [[priorId, priorTitle, priorBody]], '取消不得修改现有稿件或留下已导入的新稿');

  await switchPlatform(page, '小红书', 'xiaohongshu');
  assert.equal(await noteBody.inputValue(), editedBody);
  await button(page, '移除话题 校园开放日').waitFor();
  await button(page, '移除话题 作品分享').waitFor();
  assert.equal(await button(page, '移除话题 待删除话题').count(), 0);
  const second = await toWechat();
  await button(second, '直接编辑').click();
  await second.waitFor({ state: 'hidden' });
  assert.equal(await readTitle(page), editedTitle);
  assert.equal(await (await markdownField(page)).inputValue(), editedBody);
  await page.reload();
  assert.equal(await readTitle(page), editedTitle);
  const drafts = await persistedWechat(page);
  assert.equal(drafts.length, 2, '公众号必须为这次传稿创建恰好一份独立稿件');
  assert.deepEqual(drafts.find(([id]) => id === priorId), [priorId, priorTitle, priorBody]);
  assert.deepEqual(drafts.find(([id]) => id !== priorId)?.slice(1), [editedTitle, editedBody]);

  await switchPlatform(page, '新闻稿', 'news');
  assert.equal(await readTitle(page), title);
  assert.equal(await (await markdownField(page)).inputValue(), newsBody);
  await switchPlatform(page, '小红书', 'xiaohongshu');
  assert.equal(await noteTitle.inputValue(), editedTitle);
  assert.equal(await noteBody.inputValue(), editedBody);
  await button(page, '移除话题 校园开放日').waitFor();
  await button(page, '移除话题 作品分享').waitFor();
  assert.equal(await button(page, '移除话题 待删除话题').count(), 0);
});

const newsKey = draftBase + ':press_release';
const noteKey = draftBase + ':xiaohongshu';
const exampleTitle = '校友交流日';
const exampleText = '校友与在校生交流了实习经历。';
const draftWith = (key, photos = []) => ({ activeChannelKey: key, selectedChannels: [key], selectedPhotos: photos,
  channelContent: { [key]: { title: exampleTitle, markdownText: exampleText, manual: true, photos,
    extra: { deliveryPhotoIds: photos.map(p => p.id), plainBody: true } } } });
const testImage = id => ({ id, url: `/test-image/${id}`, type: 'normal' });

test('小红书手写纯文字后导入 TXT，刷新和撤销均不把活动参考图用作发布配图', async t => {
  // Start with activity material only. No post or delivery order has been saved yet.
  const draft = { activeChannelKey: 'xiaohongshu', selectedChannels: ['xiaohongshu'],
    selectedPhotos: [testImage(301)], channelContent: {} };
  const page = await setup(t, { drafts: [[noteKey, draft]] });
  await page.goto(origin + '/function/xiaohongshu');
  const body = textbox(page, '笔记正文');
  const pictures = page.getByRole('region', { name: '发布配图', exact: true });
  const checkTextOnly = async text => {
    await button(pictures, '加入素材中的 1 张图').waitFor();
    assert.equal(await body.inputValue(), text);
    assert.equal(await pictures.getAttribute('data-empty'), 'true');
    assert.equal(await pictures.locator('img').count(), 0);
  };
  const reloadSaved = async text => {
    await page.waitForFunction(([key, expected]) =>
      JSON.parse(localStorage.getItem(key))?.channelContent?.xiaohongshu?.markdownText === expected, [noteKey, text]);
    await page.reload();
    await checkTextOnly(text);
    const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), noteKey);
    assert.deepEqual(saved.selectedPhotos, draft.selectedPhotos);
    assert.deepEqual(saved.channelContent.xiaohongshu.photos, []);
    assert.deepEqual(saved.channelContent.xiaohongshu.extra.deliveryPhotoIds, []);
  };

  await checkTextOnly('');
  await body.fill(exampleText);
  await checkTextOnly(exampleText);
  await reloadSaved(exampleText);

  const imported = '交流结束后，校友为同学们解答了求职问题。';
  await page.getByLabel('选择本地文稿').setInputFiles({
    name: '交流会简讯.txt', mimeType: 'text/plain', buffer: Buffer.from(imported),
  });
  const dialog = page.getByRole('dialog', { name: '导入文稿', exact: true });
  await button(dialog, '替换本稿').click();
  await dialog.waitFor({ state: 'hidden' });
  await checkTextOnly(imported);
  await reloadSaved(imported);
  await button(page, '撤销编辑').click();
  await checkTextOnly(exampleText);
  await reloadSaved(exampleText);
});

async function stepWithPhotoCheck(page, action, photoIds, draft) {
  const url = origin + '/api/photos/station-items';
  const items = draft.selectedPhotos.filter(photo => photoIds.includes(photo.id));
  await page.route(url, route => route.fulfill({ json: { items } }), { times: 1 });
  const [response] = await Promise.all([page.waitForResponse(url), button(page, action).click()]);
  const request = response.request();
  assert.equal(request.method(), 'POST');
  assert.equal(request.headers()['x-mamage-unit-id'], '11');
  assert.deepEqual(request.postDataJSON(), { photoIds, projection: 'editor' });
  assert.equal(response.status(), 200);
  assert.equal(await response.finished(), null);
}

for (const ids of [[], [303, 302]]) {
  test(`从新闻稿直接编辑空白笔记，保留相册选图，仅交付来稿的 ${ids.length} 张配图`, async t => {
    const target = { selectedPhotos: [testImage(301), testImage(302)], channelContent: {} };
    const source = draftWith('press_release', ids.map(testImage));
    source.channelContent.press_release.markdownText += ids.map(id => '\n\n![现场](PHOTO:' + id + ')').join('');
    const page = await setup(t, { drafts: [[noteKey, target], [newsKey, source]] });
    await page.goto(origin + '/function/news');
    const dialog = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
    await button(dialog, '直接编辑').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.reload();
    assert.equal(await textbox(page, '笔记正文').inputValue(), exampleText);
    const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), noteKey);
    assert.deepEqual(saved.selectedPhotos.map(photo => photo.id), [...new Set([301, 302, ...ids])]);
    assert.deepEqual(saved.channelContent.xiaohongshu.extra.deliveryPhotoIds, ids);
  });
}

test('目标平台恢复过其他渠道的结果，无图转稿不会借用旧图，撤销和重做一起还原选图', async t => {
  const original = draftWith('xiaohongshu', [testImage(302)]);
  original.channelContent.report_brief = { title: '另一份简报', markdownText: '独立内容' };
  original.activeChannelKey = 'report_brief';
  const page = await setup(t, { drafts: [[noteKey, original], [newsKey, draftWith('press_release')]] });
  await page.goto(origin + '/function/news');
  const dialog = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
  await button(dialog, '替换本稿').click();
  await page.locator('.news-note-images[data-empty=true]').waitFor();
  assert.equal(await textbox(page, '笔记正文').inputValue(), exampleText);
  await stepWithPhotoCheck(page, '撤销编辑', [302], original);
  await page.locator('.news-note-cover-label').getByText('封面', { exact: true }).waitFor();
  await page.reload();
  await page.locator('.news-note-cover-label').getByText('封面', { exact: true }).waitFor();
  await button(page, '重做编辑').click();
  await page.locator('.news-note-images[data-empty=true]').waitFor();
  await page.reload();
  const restored = await page.evaluate(k => JSON.parse(localStorage.getItem(k)), noteKey);
  assert.deepEqual(restored.selectedPhotos, []);
  assert.equal(restored.channelContent.report_brief.markdownText, '独立内容');
  assert.equal(restored.activeChannelKey, 'xiaohongshu');
});

test('另一个标签页只查看不改版本，编辑冲突时可留在原平台并下载副本', async t => {
  const page = await setup(t, { drafts: [[newsKey, draftWith('press_release')]] });
  await page.goto(origin + '/function/news');
  const editor = await markdownField(page);
  const second = await page.context().newPage();
  second.setDefaultTimeout(7500);
  await second.goto(origin + '/function/news');
  const otherEditor = await markdownField(second);
  const own = '第一份更新稿';
  await editor.fill(own);
  await page.waitForFunction(({ key, text }) =>
    JSON.parse(localStorage.getItem(key)).channelContent.press_release.markdownText === text, { key: newsKey, text: own });
  const other = '另一位编辑做了小改动';
  await otherEditor.fill(other);
  const nav = second.getByRole('navigation', { name: '媒体平台' });
  await nav.getByRole('button', { name: /切换编辑类型/ }).click();
  const dialogs = [];
  second.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
  await second.getByRole('menuitemradio', { name: '小红书', exact: true }).click();
  const backup = button(second, '下载草稿副本');
  await backup.waitFor();
  assert.equal(dialogs.length, 1);
  assert.equal(await otherEditor.inputValue(), other);
  assert.equal(await second.evaluate(k => JSON.parse(localStorage.getItem(k)).channelContent.press_release.markdownText, newsKey), own);
  const downloaded = second.waitForEvent('download');
  await backup.click();
  const file = await downloaded;
  const copy = JSON.parse(await require('node:fs/promises').readFile(await file.path(), 'utf8'));
  assert.equal(copy.channelContent.press_release.markdownText, other);
});

test('本机空间不足时保住最后一次输入，释放空间后原地重试成功才换平台', async t => {
  const page = await setup(t, { drafts: [[newsKey, draftWith('press_release')]] });
  await page.goto(origin + '/function/news');
  const editor = await markdownField(page);
  await page.evaluate(k => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === k) throw new DOMException('full', 'QuotaExceededError');
      return set.call(this, key, value);
    };
    window.resetQuota = () => { Storage.prototype.setItem = set; };
  }, newsKey);
  const latest = '最后一行也要保存';
  await editor.fill(latest);
  const nav = page.getByRole('navigation', { name: '媒体平台' });
  await nav.getByRole('button', { name: /切换编辑类型/ }).click();
  const dialogs = [];
  page.on('dialog', dialog => { dialogs.push(dialog.type()); dialog.dismiss(); });
  await page.getByRole('menuitemradio', { name: '小红书', exact: true }).click();
  await button(page, '重试保存').waitFor();
  assert.deepEqual(dialogs, ['confirm']);
  assert.equal(await editor.inputValue(), latest);
  await page.evaluate(() => window.resetQuota());
  await button(page, '重试保存').click();
  await button(page, '重试保存').waitFor({ state: 'hidden' });
  await switchPlatform(page, '小红书', 'xiaohongshu');
  await switchPlatform(page, '新闻稿', 'news');
  assert.equal(await (await markdownField(page)).inputValue(), latest);
  assert.equal(dialogs.length, 1);
});


test('小红书转公众号后，封面顺序与图题进入可编辑正文，用作材料不带图片地址', async t => {
  const note = draftWith('xiaohongshu', [{ ...testImage(7), description: '视觉索引内容' }, { ...testImage(8), caption: '与学生交流' }]);
  note.channelContent.xiaohongshu.extra.deliveryPhotoIds = [8, 7];
  const page = await setup(t, { drafts: [[noteKey, note]] });
  await page.goto(origin + '/function/xiaohongshu');
  const open = () => transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  const first = await open();
  await button(first, '直接编辑').click();
  const text = await (await markdownField(page)).inputValue();
  assert.equal(text.includes('视觉索引内容'), false);
  assert.match(text, /与学生交流/);
  assert.ok(text.indexOf('/test-image/8') > 0 && text.indexOf('/test-image/8') < text.indexOf('/test-image/7'));
  assert.equal(await page.locator('.news-markdown-editor img[src*="/test-image/"]').count(), 2);
  await switchPlatform(page, '小红书', 'xiaohongshu');
  const second = await open();
  await button(second, '用作材料').click();
  const material = page.locator('#news-source-material');
  await material.waitFor();
  assert.equal(await material.inputValue(), exampleTitle + '\n\n' + exampleText);
  assert.equal(await page.evaluate(({ workflowBase, articlePrefix }) => {
    const id = JSON.parse(localStorage.getItem(workflowBase + ':active-article'));
    return JSON.parse(localStorage.getItem(articlePrefix + id))?.channelContent?.wechat_article?.extra?.socialCoverCandidate ?? null;
  }, { workflowBase, articlePrefix }), null);
});

for (const [channel, name, width] of [['xiaohongshu', '小红书笔记', 1400], ['weibo', '微博', 390]]) {
  test(`${name}来稿首图仅在确认后用于公众号封面`, async t => {
    const first = { ...testImage(8), projectId: 71, caption: '来稿首图图题' };
    const source = draftWith(channel, [testImage(7), first]);
    source.channelContent[channel].extra.deliveryPhotoIds = [8, 7];
    const page = await setup(t, { drafts: [[draftBase + ':' + channel, source]] });
    await page.setViewportSize({ width, height: 800 });
    const reads = [];
    const imageReads = [];
    page.on('response', response => {
      if (new URL(response.url()).pathname === first.url && response.request().resourceType() === 'fetch' && response.ok()) {
        imageReads.push(response.url());
      }
    });
    await page.route('**/api/photos/station-items', route => {
      const request = route.request();
      assert.equal(request.method(), 'POST');
      assert.equal(request.headers()['x-mamage-unit-id'], '11');
      const { photoIds } = request.postDataJSON();
      assert.deepEqual(photoIds, [8]);
      reads.push(photoIds);
      if (reads.length === 1 && channel === 'weibo') return route.fulfill({ json: { items: [] } });
      const projectId = reads.length === 1 ? 72 : 71;
      return route.fulfill({ json: { items: [{ ...first, projectId, url: first.url + '?verified=' + reads.length }] } });
    });
    await page.goto(origin + '/function/' + channel);
    const incoming = await transfer(page, '公众号推文', 'wechat-composer', `取用${name}稿件`,
      channel === 'weibo' ? name : exampleTitle, exampleText);
    await button(incoming, '直接编辑').click();
    const field = await markdownField(page);
    assert.match(await field.inputValue(), /来稿首图图题/);
    await button(page, '确认内容，选择样式').click();
    await page.locator('.wechat-layout-templates > button').first().click();
    await button(page, '整篇试排').click();
    const trial = page.getByRole('dialog', { name: '整篇试排', exact: true });
    await button(trial, '使用此排版').click();
    await trial.waitFor({ state: 'hidden' });
    const toolbar = page.getByRole('complementary', { name: '排版工具栏', exact: true });
    const publishing = toolbar.getByRole('group', { name: '发布操作', exact: true });
    if (width <= 520) {
      await button(publishing, '更多').click();
      await toolbar.getByRole('menu', { name: '更多排版工具', exact: true })
        .getByRole('menuitem', { name: '推文预览', exact: true }).click();
    } else await button(publishing, '推文预览').click();
    const preview = page.getByRole('dialog', { name: '推文预览', exact: true });
    if (width > 768) await button(preview, '推文信息').click();
    const big = button(preview, '用来稿首图作大图封面');
    const small = button(preview, '用来稿首图作小图封面');
    const share = preview.getByRole('group', { name: '单图文分享卡片' }).locator('img');
    const list = preview.getByRole('group', { name: '次条列表卡片' }).locator('img');
    await big.waitFor();
    assert.ok(await small.evaluate(control => control.getBoundingClientRect().right <= control.parentElement.getBoundingClientRect().right + 1));
    assert.equal(await share.count(), 0);
    assert.equal(await list.count(), 0);
    assert.deepEqual(reads, []);
    await big.click();
    await page.getByText(channel === 'weibo' ? '所选照片已无法在当前小组使用，请重新选图'
      : '来稿首图已移至其他相册，请重新选图', { exact: true }).waitFor();
    assert.equal(await share.count(), 0);
    await big.click();
    const loaded = locator => locator.and(page.locator('img')).evaluate(img => img.decode().then(() => img.naturalWidth > 0));
    assert.equal(await loaded(share), true);
    const wideImageReads = imageReads.length;
    assert.ok(wideImageReads > 0);
    assert.equal(await big.count(), 0);
    await small.click();
    await small.waitFor({ state: 'detached' });
    assert.equal(await loaded(button(preview, '更换小图封面').locator('img')), true);
    assert.equal(await loaded(list), true);
    assert.equal(await loaded(share), true);
    assert.ok(imageReads.length > wideImageReads);
    await page.waitForFunction(workflow => {
      const id = JSON.parse(localStorage.getItem(workflow + ':active-article'));
      const meta = JSON.parse(localStorage.getItem('wechat-composer-draft.v2:7:11:ai:article:' + id))?.meta;
      return meta?.coverBigPhotoId === '8' && meta.coverSmallPhotoId === '8' && Boolean(meta.coverBig && meta.coverSmall);
    }, workflowBase);
    assert.deepEqual(reads, [[8], [8], [8]]);
  });
}


test('观察库为空时直接用本稿标题试排，手机上能滚到最后一个模板并应用', async t => {
  const page = await setup(t, { drafts: [[noteKey, draftWith('xiaohongshu', [testImage(9)])]] });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(origin + '/function/xiaohongshu');
  const dialog = await transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  await button(dialog, '直接编辑').click();
  await button(page, '确认内容，选择样式').click();
  const templates = page.locator('.wechat-layout-templates > button');
  await templates.first().waitFor();
  assert.ok(await templates.count() > 1);
  assert.match(await templates.first().locator('.wechat-template-sample').innerText(), /校友交流日/);
  const last = templates.last();
  await last.click();
  assert.equal(await last.getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForFunction(() => {
    const buttons = document.querySelectorAll('.wechat-layout-templates > button');
    return buttons[buttons.length - 1].getBoundingClientRect().bottom <= document.querySelector('.wechat-layout-actions').getBoundingClientRect().top + 1;
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  await button(page, '整篇试排').click();
  const trial = page.getByRole('dialog', { name: '整篇试排' });
  assert.ok((await trial.innerText()).includes(exampleText));
  await button(trial, '使用此排版').click();
  await page.locator('#wxc-title-input').waitFor();
  assert.equal(await page.locator('#wxc-title-input').inputValue(), exampleTitle);
});


test('长稿转小红书后，可从本稿配图找回删掉的图，再按新封面顺序带图题转回公众号', async t => {
  const draft = draftWith('press_release', [testImage(9), testImage(7)]);
  draft.channelContent.press_release.markdownText = [
    exampleText, '![体验交流](/test-image/9)', '![现场问答](/test-image/7)',
  ].join('\n\n');
  const page = await setup(t, { drafts: [[newsKey, draft]] });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(origin + '/function/news');
  const note = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
  await button(note, '直接编辑').click();
  await button(page, '移除当前配图').click();
  await page.reload();
  await button(page, '从图库选图').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByText('本稿配图').waitFor();
  await button(picker, '选择照片 9').click();
  assert.equal(await button(picker, '选择照片 7').getAttribute('aria-pressed'), 'true');
  // The picker rechecks access. Gallery records do not contain the author's captions.
  let checked;
  await page.route('**/api/photos/station-items', route => {
    checked = route.request().postDataJSON();
    return route.fulfill({ json: { items: [testImage(7), testImage(9)] } });
  });
  await button(picker, '使用所选照片').click();
  await picker.waitFor({ state: 'hidden' });
  assert.deepEqual(checked, { photoIds: [7, 9], projection: 'editor' });
  const wechat = await transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  await button(wechat, '直接编辑').click();
  const raw = await (await markdownField(page)).inputValue();
  const at = label => raw.indexOf('![' + label + ']');
  assert.ok(at('现场问答') > 0 && at('体验交流') > at('现场问答'));
  assert.equal((raw.match(/!\[/g) || []).length, 2);
});


test('转小红书后按原文顺序选段，话题与封面不动，刷新仍可撤销', async t => {
  const draft = draftWith('press_release', [testImage(9), testImage(7)]);
  draft.channelContent.press_release.markdownText = [
    exampleText, '![现场问答](/test-image/7)', '参加者依次提问。', '![体验交流](/test-image/9)', '校友还分享了毕业后的经历。',
  ].join('\n\n');
  const page = await setup(t, { drafts: [[newsKey, draft]] });
  await page.setViewportSize({ width: 360, height: 764 });
  await page.goto(origin + '/function/news');
  const note = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
  await button(note, '直接编辑').click();
  await button(page, '选中第 2 张').click();
  await button(page, '设为封面').click();
  const topics = textbox(page, '添加话题');
  await topics.fill('校友交流日');
  await topics.press('Enter');
  const body = textbox(page, '笔记正文');
  const original = await body.inputValue();
  const pick = () => button(page, '从原稿选段').click();
  await pick();
  const dialog = page.getByRole('dialog', { name: '从原稿选段', exact: true });
  const choose = text => dialog.getByRole('checkbox', { name: text, exact: true }).check();
  await choose('校友还分享了毕业后的经历。');
  await choose(exampleText);
  await button(dialog, '只看已选').click();
  assert.deepEqual(await dialog.locator('.news-excerpt label span').allTextContents(),
    [exampleText, '校友还分享了毕业后的经历。']);
  await button(dialog, '查看全部').click();
  assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), 2);
  await button(dialog, '只看已选').click();
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await button(dialog, '替换正文').click();
  const extracted = exampleText + '\n\n校友还分享了毕业后的经历。';
  assert.equal(await body.inputValue(), extracted);
  await page.reload();
  await button(page, '移除话题 校友交流日').waitFor();
  assert.equal(await body.inputValue(), extracted);
  assert.match(await page.locator('.news-note-main-photo img').getAttribute('src'), /test-image\/9/);
  await button(page, '撤销编辑').click();
  assert.equal(await body.inputValue(), original);
  await button(page, '重做编辑').click();
  assert.equal(await body.inputValue(), extracted);
  await pick();
  await choose('参加者依次提问。');
  await button(dialog, '追加到末尾').click();
  assert.equal(await body.inputValue(), extracted + '\n\n参加者依次提问。');
  assert.equal(await page.evaluate(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    return draft.channelContent.xiaohongshu.history.filter(v => v.original?.body).length;
  }, noteKey), 0);
});


for (const [label, slug, field] of [['小红书笔记', 'xiaohongshu', '笔记正文'], ['微博', 'weibo', '微博正文']]) {
  test(`${label}再次接稿用作材料后可选新版或转入时原稿，追加保留手改、配图、话题和撤销`, async t => {
    const source = draftWith('press_release', [testImage(7), testImage(8)]);
    const old = '报名截至7月6日。';
    const updated = '报名延至7月9日。';
    const custom = '记得带上学生证。';
    source.channelContent.press_release.markdownText = [old, '![开场](/test-image/7)', '![展台](/test-image/8)'].join('\n\n');
    const page = await setup(t, { drafts: [[newsKey, source]] });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(origin + '/function/news');
    const offer = text => transfer(page, label, slug, '取用新闻稿稿件', exampleTitle, text);
    await button(await offer(old), '直接编辑').click();
    const body = textbox(page, field);
    await body.fill(custom);
    await button(page, '选中第 2 张').click();
    await button(page, '设为封面').click();
    await textbox(page, '添加话题').fill('校友日');
    await textbox(page, '添加话题').press('Enter');
    await switchPlatform(page, '新闻稿', 'news');
    await (await markdownField(page)).fill(updated);
    await button(await offer(updated), '用作材料').click();
    await page.reload();
    assert.equal(await body.inputValue(), custom);
    await button(page, '从原稿选段').click();
    const dialog = page.getByRole('dialog', { name: '从原稿选段' });
    const original = dialog.getByRole('checkbox', { name: old, exact: true });
    await original.check();
    await button(dialog, '当前材料').click();
    const newer = dialog.getByRole('checkbox', { name: updated, exact: true });
    await newer.check();
    await button(dialog, '转入时原稿').click();
    assert.equal(await original.isChecked(), true);
    await button(dialog, '当前材料').click();
    assert.equal(await newer.isChecked(), true);
    assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
    await button(dialog, '追加到末尾').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.reload();
    assert.equal(await body.inputValue(), custom + '\n\n' + updated);
    await button(page, '移除话题 校友日').waitFor();
    assert.match(await page.locator('.news-note-main-photo img').getAttribute('src'), /test-image\/8/);
    await button(page, '撤销编辑').click();
    assert.equal(await body.inputValue(), custom);
    await button(page, '重做编辑').click();
    assert.equal(await body.inputValue(), custom + '\n\n' + updated);
  });
}

async function openLocalExcerpt(page) {
  const entry = button(page, '从本机稿件选段');
  if (await button(page, '补充材料 / 重新生成').isVisible()) await button(page, '补充材料 / 重新生成').click();
  await entry.click();
  const dialog = page.getByRole('dialog', { name: '从本机稿件选段', exact: true });
  await dialog.waitFor();
  return dialog;
}

test('图文本机选段只列同用户同组的其他平台，追加材料和正文保留目标封面、话题和撤销', async t => {
  const source = draftWith('press_release', [testImage(9)]);
  const last = '随后同学们提问。';
  source.channelContent.press_release.markdownText = [exampleText, '![新闻稿配图](/test-image/9)', '不摘录这一段。', last].join('\n\n');
  const note = draftWith('xiaohongshu', [testImage(1), testImage(2)]);
  note.formValues = { sourceMaterial: '手头已有的采访资料' };
  const content = note.channelContent.xiaohongshu;
  content.title = '原笔记标题';
  content.markdownText = '手写开头';
  content.extra = { plainBody: true, deliveryPhotoIds: [2, 1], hashtags: ['校园生活'] };
  const page = await setup(t, { drafts: [
    [noteKey, note], [newsKey, source], [workflowBase + ':active-article', priorId],
    [articlePrefix + priorId, draftWith('wechat_article')], [articlePrefix + 'archived', draftWith('wechat_article')],
    [draftBase.replace(':7:', ':8:') + ':press_release', source],
    [draftBase.replace(':11', ':12') + ':press_release', source],
    [draftBase + ':report_brief', { pendingResults: { report_brief: source } }],
  ] });
  await page.setViewportSize({ width: 360, height: 764 });
  await page.goto(origin + '/function/xiaohongshu');
  await textbox(page, '笔记正文').waitFor();
  const picker = await openLocalExcerpt(page);
  const list = picker.getByRole('combobox', { name: '选择本机稿件' });
  assert.equal(await list.locator('option').count(), 2);
  const options = await list.locator('option').allTextContents();
  assert.ok(options.some(text => text.includes('公众号推文') && text.includes('内容稿')));
  const index = options.findIndex(text => text.includes('新闻稿'));
  await list.selectOption(String(index));
  assert.equal(await picker.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  const check = text => picker.getByRole('checkbox', { name: text, exact: true }).check();
  await check(last);
  await check(exampleText);
  await button(picker, '追加到材料').click();
  const material = note.formValues.sourceMaterial + '\n\n' + exampleText + '\n\n' + last;
  assert.equal(await page.locator('#news-source-material').inputValue(), material);
  assert.equal(await textbox(page, '笔记正文').inputValue(), '手写开头');
  const afterMaterial = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), noteKey);
  assert.deepEqual(afterMaterial.selectedPhotos, note.selectedPhotos);
  assert.deepEqual(afterMaterial.channelContent.xiaohongshu, content);
  await openLocalExcerpt(page);
  await list.selectOption(String(index));
  const search = picker.getByRole('searchbox', { name: '按人名或关键词查找段落' });
  const paragraphs = picker.locator('.news-excerpt label span');
  await search.fill('提问');
  assert.deepEqual(await paragraphs.allTextContents(), [last]);
  await check(last);
  await search.fill('实习');
  assert.deepEqual(await paragraphs.allTextContents(), [exampleText]);
  await check(exampleText);
  await search.fill('运动会');
  await picker.getByRole('status').filter({ hasText: /没有匹配的段落.*另有 2 段已选/ }).waitFor();
  assert.equal(await picker.getByRole('checkbox').count(), 0);
  await button(picker, '只看已选').click();
  assert.deepEqual(await paragraphs.allTextContents(), [exampleText, last]);
  assert.equal(await picker.getByRole('checkbox', { checked: true }).count(), 2);
  await button(picker, '稿件正文').click();
  await button(picker, '追加到正文末尾').click();
  await picker.waitFor({ state: 'hidden' });
  await page.reload();
  const appended = ['手写开头', exampleText, last].join('\n\n');
  assert.equal(await textbox(page, '笔记正文').inputValue(), appended);
  assert.equal(await textbox(page, '笔记标题').inputValue(), content.title);
  const [saved, original] = await page.evaluate(keys => keys.map(key => JSON.parse(localStorage.getItem(key))), [noteKey, newsKey]);
  assert.deepEqual(original, source);
  assert.equal(saved.formValues.sourceMaterial, material);
  assert.deepEqual(saved.selectedPhotos, note.selectedPhotos);
  assert.deepEqual(saved.channelContent.xiaohongshu.photos, content.photos);
  assert.deepEqual(saved.channelContent.xiaohongshu.extra, content.extra);
  assert.equal(JSON.stringify(saved).includes('/test-image/9'), false);
  await button(page, '撤销编辑').click();
  assert.equal(await textbox(page, '笔记正文').inputValue(), '手写开头');
  await button(page, '重做编辑').click();
  assert.equal(await textbox(page, '笔记正文').inputValue(), appended);
});

test('图文本机选段复查来源版本和删除，社交稿字面标记安全插入空白新闻稿', async t => {
  const note = draftWith('xiaohongshu', [testImage(3)]);
  const literal = '# 手写说明 ![示例](/test-image/3) <b>文字</b>';
  note.channelContent.xiaohongshu.markdownText = literal;
  const page = await setup(t, { drafts: [[noteKey, note], [newsKey, draftWith('press_release')]] });
  await page.goto(origin + '/function/news');
  await button(page, '清空草稿').click();
  await button(page.getByRole('dialog', { name: '清空当前草稿？' }), '清空草稿').click();
  const picker = await openLocalExcerpt(page);
  const box = picker.getByRole('checkbox', { name: literal, exact: true });
  const search = picker.getByRole('searchbox', { name: '按人名或关键词查找段落' });
  await search.fill('手写说明');
  await box.check();
  await button(picker, '稿件正文').click();
  await page.evaluate(key => {
    const source = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...source, localDraftRevision: 'updated' }));
  }, noteKey);
  await button(picker, '插入正文').click();
  assert.equal(await search.inputValue(), '');
  assert.equal(await box.isChecked(), false, 'same text in a new revision still needs a new confirmation');
  assert.equal(await button(picker, '插入正文').isDisabled(), true);
  await box.check();
  await button(picker, '插入正文').click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await readTitle(page), '');
  assert.equal(await page.locator('.news-markdown-editor img').count(), 0);
  await page.getByText('预览', { exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '稿件预览' });
  await preview.getByText(literal, { exact: true }).waitFor();
  assert.equal(await preview.locator('img, b').count(), 0);
  await openLocalExcerpt(page);
  await box.check();
  await page.evaluate(key => localStorage.removeItem(key), noteKey);
  await button(picker, '追加到材料').click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#news-source-material').inputValue(), '');
});

test('图文本机选段按追加后的完整长度校验，拒绝超长后可减少选段重试', async t => {
  const source = draftWith('press_release');
  source.channelContent.press_release.markdownText = '甲乙丙\n\n甲乙';
  const note = draftWith('xiaohongshu');
  const before = '稿'.repeat(19996);
  note.channelContent.xiaohongshu.markdownText = before;
  note.formValues = { sourceMaterial: before };
  const page = await setup(t, { drafts: [[noteKey, note], [newsKey, source]] });
  await page.goto(origin + '/function/xiaohongshu');
  await textbox(page, '笔记正文').waitFor();
  const picker = await openLocalExcerpt(page);
  const original = await page.evaluate(key => localStorage.getItem(key), noteKey);
  const long = picker.getByRole('checkbox', { name: '甲乙丙', exact: true });
  await long.check();
  await button(picker, '追加到材料').click();
  await page.getByText(/材料超过 20000 字/).first().waitFor();
  await button(picker, '稿件正文').click();
  await button(picker, '追加到正文末尾').click();
  await page.getByText(/正文超过 20000 字/).first().waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), noteKey), original);
  await long.uncheck();
  await picker.getByRole('checkbox', { name: '甲乙', exact: true }).check();
  await button(picker, '追加到正文末尾').click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await textbox(page, '笔记正文').inputValue(), before + '\n\n甲乙');
});

test('图文本机选段不能覆盖另一页刚保存的目标稿，账号失效后不能继续取用', async t => {
  const target = draftWith('press_release', [testImage(7)]);
  target.channelContent.press_release.markdownText = '原正文\n\n![现场](/test-image/7)';
  const page = await setup(t, { drafts: [[newsKey, target], [noteKey, draftWith('xiaohongshu')]] });
  await page.goto(origin + '/function/news');
  await page.locator('.news-markdown-editor img[src="/test-image/7"]').waitFor();
  const picker = await openLocalExcerpt(page);
  await picker.getByRole('checkbox', { name: exampleText }).check();
  await button(picker, '稿件正文').click();
  const other = await page.context().newPage();
  await other.goto(origin + '/function/news');
  const revision = '另一页核实的正文\n\n![现场](/test-image/7)';
  await (await markdownField(other)).fill(revision);
  await other.waitForFunction(({ key, text }) =>
    JSON.parse(localStorage.getItem(key)).channelContent.press_release.markdownText === text, { key: newsKey, text: revision });
  const saved = await page.evaluate(key => localStorage.getItem(key), newsKey);
  await button(picker, '追加到正文末尾').click();
  await picker.getByRole('alert').filter({ hasText: /其他页面/ }).waitFor();
  assert.equal(await picker.getByRole('checkbox', { name: exampleText }).isChecked(), true);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), newsKey), saved);
  await button(picker, '取消').click();
  await page.reload();
  await page.locator('.news-markdown-editor img[src="/test-image/7"]').waitFor();
  await openLocalExcerpt(page);
  await picker.getByRole('checkbox', { name: exampleText }).check();
  await page.evaluate(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      return key === 'mamage_jwt_token' ? null : read.call(this, key);
    };
  });
  await button(picker, '追加到材料').click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(key => localStorage.getItem(key), newsKey), saved);
});

test('图文本机选段在没有工作台权限时不开放', async t => {
  const page = await setup(t, { drafts: [[noteKey, draftWith('xiaohongshu')]] });
  let checked = false;
  await page.route('**/api/users/me', route => {
    checked = true;
    return route.fulfill({ json: { id: 7, name: '本地读者', activeUnitId: 11, permissions: ['photos.view', 'projects.view'] } });
  });
  await page.goto(origin + '/function/news', { waitUntil: 'networkidle' });
  assert.equal(checked, true);
  assert.equal(await button(page, '从本机稿件选段').count(), 0);
});

test('图文本机选段写入公众号失败可重试，追加后保留原稿中的配图和图题', async t => {
  const article = draftWith('wechat_article', [testImage(5)]);
  const before = '已有推文\n\n![交流现场](/test-image/5)';
  article.channelContent.wechat_article.markdownText = before;
  const key = articlePrefix + priorId;
  const page = await setup(t, { drafts: [
    [workflowBase + ':active-article', priorId], [workflowBase + ':article:' + priorId, { mode: 'ai', stage: 'content' }],
    [key, article], [draftBase + ':weibo', draftWith('weibo', [testImage(9)])],
  ] });
  await page.goto(origin + '/function/wechat-composer');
  await page.locator('.news-markdown-editor img[src="/test-image/5"]').waitFor();
  const picker = await openLocalExcerpt(page);
  await picker.getByRole('checkbox', { name: exampleText }).check();
  await button(picker, '稿件正文').click();
  await page.evaluate(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k !== key) return write.call(this, k, v);
      Storage.prototype.setItem = write;
      throw new DOMException('模拟写入失败', 'QuotaExceededError');
    };
  }, key);
  await button(picker, '追加到正文末尾').click();
  await picker.getByRole('alert').filter({ hasText: /未能保存/ }).waitFor();
  const read = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article, key);
  assert.equal((await read()).markdownText, before);
  await button(picker, '追加到正文末尾').click();
  await picker.waitFor({ state: 'hidden' });
  const saved = await read();
  assert.equal(saved.markdownText, before + '\n\n' + exampleText);
  assert.deepEqual(saved.photos, article.channelContent.wechat_article.photos);
  await page.reload();
  assert.equal(await (await markdownField(page)).inputValue(), saved.markdownText);
});

test('为短视频从来稿或同小组稿件选择具体段落，按平台保留已写文案，不串到其他组', async t => {
  const title = '学长学姐回校交流';
  const event = '会后同学们分组交流。';
  const note = draftWith('xiaohongshu');
  const news = draftWith('press_release', [testImage(9)]);
  news.channelContent.press_release.markdownText = [exampleText, '![现场](/test-image/9)', event].join('\n\n');
  note.channelContent.xiaohongshu.title = title;
  note.channelContent.xiaohongshu.markdownText = '如果有机会，你会问学长学姐什么？';
  const standaloneBrief = '独立编辑台的简报正文。';
  const batchBrief = '同批生成的简报正文。';
  const batchWeibo = '同批生成的微博正文。';
  const briefKey = draftBase + ':report_brief';
  const brief = draftWith('report_brief');
  brief.channelContent.report_brief.markdownText = standaloneBrief;
  news.channelContent.report_brief = { title: exampleTitle, markdownText: batchBrief,
    history: [{ markdownText: '简报历史正文。' }] };
  news.channelContent.weibo = { title: '', markdownText: batchWeibo };
  const page = await setup(t, { drafts: [
    [newsKey, news], [noteKey, note], [briefKey, brief],
    [draftBase.replace(':11', ':12') + ':press_release', news],
    [draftBase.replace(':7:', ':8:') + ':press_release', news],
    [draftBase, draftWith('report_brief')],
    [articlePrefix + 'inactive', draftWith('wechat_article')],
  ] });
  await page.goto(origin + '/function/news');
  await button(page, '转到其他平台').click();
  await button(page.getByRole('dialog', { name: '选一个编辑台' }), '视频发布文案').click();
  await page.waitForURL(origin + '/function/video');
  await button(page, '选段写视频文案').click();
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const body = textbox(panel, '正文');
  const select = page.getByRole('dialog', { name: '选段写视频文案' });
  await body.fill('视频开场');
  await button(panel, '从来稿选段').click();
  await select.getByRole('checkbox', { name: event, exact: true }).check();
  await button(select, '追加到文案').click();
  assert.equal(await body.inputValue(), '视频开场\n\n' + event);
  await panel.getByRole('combobox', { name: '发布平台' }).selectOption('douyin');
  assert.equal(await body.inputValue(), '');
  await button(panel, '从本机稿件选段').click();
  const options = select.getByRole('combobox', { name: '选择本机稿件' });
  await options.waitFor();
  const titles = await options.locator('option').allTextContents();
  assert.deepEqual(titles.slice().sort(), [
    `新闻稿 · ${exampleTitle}`, `小红书笔记 · ${title}`, `工作简报 · ${exampleTitle}`,
    `工作简报 · 来自新闻稿编辑台 · ${exampleTitle}`, `微博 · 来自新闻稿编辑台 · ${batchWeibo}`,
  ].sort());
  const chooseSource = label => options.selectOption({ label });
  await chooseSource(`工作简报 · ${exampleTitle}`);
  const standalone = select.getByRole('checkbox', { name: standaloneBrief, exact: true });
  await standalone.check();
  await chooseSource(`工作简报 · 来自新闻稿编辑台 · ${exampleTitle}`);
  assert.equal(await button(select, '追加到文案').isEnabled(), false);
  await select.getByRole('checkbox', { name: batchBrief, exact: true }).check();
  assert.equal(await standalone.count(), 0);
  assert.equal(await select.getByRole('checkbox', { name: '简报历史正文。', exact: true }).count(), 0);
  await button(select, '追加到文案').click();
  assert.equal(await body.inputValue(), batchBrief);
  await button(panel, '从本机稿件选段').click();
  await chooseSource(`微博 · 来自新闻稿编辑台 · ${batchWeibo}`);
  await select.getByRole('checkbox', { name: batchWeibo, exact: true }).check();
  await button(select, '追加到文案').click();
  assert.equal(await body.inputValue(), [batchBrief, batchWeibo].join('\n\n'));
  await panel.getByText('文案出处（2）', { exact: true }).click();
  await panel.getByText(/微博 · 来自新闻稿编辑台/).waitFor();
  await button(panel, '从本机稿件选段').click();
  await chooseSource(`小红书笔记 · ${title}`);
  await select.getByRole('checkbox', { name: note.channelContent.xiaohongshu.markdownText, exact: true }).check();
  await button(select, '追加到文案').click();
  assert.equal(await body.inputValue(), [batchBrief, batchWeibo, note.channelContent.xiaohongshu.markdownText].join('\n\n'));
  await panel.getByRole('combobox', { name: '发布平台' }).selectOption('wechat');
  assert.equal(await body.inputValue(), '视频开场\n\n' + event);
  await button(panel, '取消').click();
  await button(page, '移除来稿').click();
  await page.reload();
  await button(page, '发布文案').click();
  assert.equal(await button(panel, '从来稿选段').count(), 0);
  assert.equal(await body.inputValue(), '视频开场\n\n' + event);
  const sourceDrafts = await page.evaluate(keys =>
    keys.map(key => JSON.parse(localStorage.getItem(key)).channelContent), [newsKey, briefKey]);
  assert.equal(sourceDrafts[0].press_release.markdownText, news.channelContent.press_release.markdownText);
  assert.deepEqual(sourceDrafts[0].report_brief, news.channelContent.report_brief);
  assert.deepEqual(sourceDrafts[0].weibo, news.channelContent.weibo);
  assert.deepEqual(sourceDrafts[1].report_brief, brief.channelContent.report_brief);
});

test('添加前阻止另一标签页更新过的本机稿件，并允许重新选段', async t => {
  const page = await setup(t, { drafts: [[newsKey, draftWith('press_release')]] });
  const other = await page.context().newPage();
  await page.goto(origin + '/function/video');
  await other.goto(origin + '/function/news');
  await button(page, '发布文案').click();
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const body = textbox(panel, '正文');
  await body.fill('保留视频开场');
  await button(panel, '从本机稿件选段').click();
  const picker = page.getByRole('dialog', { name: '选段写视频文案' });
  await picker.getByRole('checkbox', { name: exampleText, exact: true }).check();
  const revision = '另一个标签页更新了报道正文。';
  await (await markdownField(other)).fill(revision);
  await other.waitForFunction(({ key, revision }) =>
    JSON.parse(localStorage.getItem(key))?.channelContent?.press_release?.markdownText === revision, { key: newsKey, revision });
  await button(picker, '追加到文案').click();
  const fresh = picker.getByRole('checkbox', { name: revision, exact: true });
  await fresh.waitFor();
  assert.equal(await fresh.isChecked(), false);
  assert.equal(await body.inputValue(), '保留视频开场');
  await fresh.check();
  await button(picker, '追加到文案').click();
  assert.equal(await body.inputValue(), '保留视频开场\n\n' + revision);
});

test('已发稿链接只直达唯一同址报道，预览和复核都不读活动其他文章', async t => {
  const report = { id: 42, title: '校友圆桌实录', url: 'https://news.example.org/post/42' };
  const event = { id: 24, name: '校友圆桌', albums: [], reports: [report] };
  const shared = 'https://news.example.org/post/43';
  const version = 'c'.repeat(64);
  const queries = [], reads = [];
  const page = await setup(t, { routeFixture({ pathname, searchParams }) {
    if (pathname === '/api/ai/news/publications') return { json: { items: [] } };
    if (pathname === '/api/activity-assets/search') {
      const q = searchParams.get('q');
      queries.push(q);
      const reports = q === shared ? [41, 43].map(id => ({ ...report, id, url: shared })) : [report];
      return { json: { events: [{ ...event, reports }] } };
    }
    if (pathname === '/api/activity-assets/events/24/material') {
      reads.push(Object.fromEntries(searchParams));
      return { json: searchParams.get('ifVersion') === version ? { unchanged: true }
        : { ...report, version, hasOriginal: true, text: [report.title, report.url, '', '存档原文', '开场。', exampleText].join('\n') } };
    }
  } });
  await page.goto(origin + '/function/news');
  const field = page.locator('#news-source-material');
  await field.fill('手写记录');
  await button(page, '参考已发稿').click();
  const library = page.getByRole('dialog', { name: '参考已发稿' });
  await library.getByRole('searchbox', { name: '搜索已发稿' }).fill(report.url);
  await button(library, '从活动报道选').click();
  const preview = page.getByRole('dialog', { name: '预览活动资料' });
  await button(preview, '选段追加').click();
  assert.equal(await field.inputValue(), '手写记录');
  const picker = page.getByRole('dialog', { name: '选择报道原文段落' });
  await picker.getByRole('checkbox', { name: exampleText }).check();
  await button(picker, '确认选段').click();
  await button(preview, '追加到写作材料').click();
  await preview.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), ['手写记录', exampleText, report.url].join('\n\n'));
  const single = { versioned: '1', assetId: '42' };
  assert.deepEqual(reads, [single, { ...single, ifVersion: version }]);

  await button(page, '参考已发稿').click();
  await library.getByRole('searchbox', { name: '搜索已发稿' }).fill(shared);
  await button(library, '从活动报道选').click();
  const lookup = page.getByRole('dialog', { name: '取用活动资料' });
  await lookup.getByText('命中 2 篇报道').waitFor();
  const input = textbox(lookup, '报道标题、正文、要点或链接');
  const citation = 'https://news.example.org/post/4';
  await input.fill(citation);
  await input.press('Enter');
  await lookup.getByText('命中 1 篇报道').waitFor();
  assert.deepEqual(queries, [report.url, shared, citation]);
  assert.equal(reads.length, 2);
});

test('短视频按报道只取命中篇目，抖音和小红书独立追加，失效报道不写入', async t => {
  const report = { id: 42, title: '实习经验交流', url: 'https://report.invalid/42' };
  const event = { id: 24, name: '校友圆桌', albums: [], reports: [report] };
  const version = 'd'.repeat(64);
  const reads = [];
  let revoked = false;
  const page = await setup(t, { routeFixture({ pathname, searchParams }) {
    if (pathname === '/api/activity-assets/events') return { json: { events: [] } };
    if (pathname === '/api/activity-assets/search') return { json: { events: [event] } };
    if (pathname === '/api/activity-assets/events/24') return { json: event };
    if (pathname === '/api/activity-assets/events/24/material') {
      const checked = searchParams.get('ifVersion');
      reads.push([searchParams.get('assetId'), checked]);
      if (revoked) return { status: 404, json: { message: '该报道已不可用' } };
      return { json: checked === version ? { unchanged: true }
        : { ...report, version, hasOriginal: false, text: [report.title, exampleText, report.url].join('\n') } };
    }
  } });
  await page.goto(origin + '/function/video');
  await button(page, '发布文案').click();
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const body = textbox(panel, '正文');
  const picker = page.getByRole('dialog', { name: '选段写视频文案' });
  for (const [platform, intro] of [['douyin', '抖音开场'], ['xiaohongshu', '笔记开场']]) {
    await panel.getByRole('combobox', { name: '发布平台' }).selectOption(platform);
    assert.equal(await body.inputValue(), '');
    await body.fill(intro);
    await button(panel, '从活动报道选段').click();
    const lookup = page.getByRole('dialog', { name: '取用活动资料' });
    await button(lookup, '按报道').click();
    const query = textbox(lookup, '报道标题、正文、要点或链接');
    await query.fill('实习');
    await query.press('Enter');
    await button(lookup, '选段 实习经验交流').click();
    await picker.getByRole('checkbox', { name: exampleText }).check();
    if (platform === 'douyin') {
      revoked = true;
      await button(picker, '追加到文案').click();
      await picker.getByText('该报道已不可用').waitFor();
      assert.equal(await body.inputValue(), intro);
      revoked = false;
    }
    await button(picker, '追加到文案').click();
    await picker.waitFor({ state: 'detached' });
    assert.equal(await body.inputValue(), intro + '\n\n' + exampleText);
  }
  assert.deepEqual(reads, [['42', null], ['42', version], ['42', version], ['42', null], ['42', version]]);
});

test('视频号活动报道只选一次段，版本变化须重选，出处可恢复，原相册环节只在点选后载入', async t => {
  const articleUrl = 'https://report.invalid/42';
  const event = { id: 24, name: '校友圆桌', linkedCount: 2, albums: [
    { projectId: 55, title: '活动相册', sectionId: 8, sectionName: '圆桌交流' },
    { projectId: 56, title: '旧相册', sectionId: 9, needsReview: true },
  ] };
  const report = { id: 42, title: '校友活动报道', url: articleUrl, hasOriginal: true };
  const firstText = '旧稿记载有十位校友参加。';
  const newText = '复核后确认有十二位校友参加。';
  const closing = '交流结束后，校友与同学们合影。';
  const archived = paragraph => [event.name, report.title, articleUrl, '', '存档原文', paragraph, '略去这段。', closing].join('\n');
  const first = { ...report, text: archived(firstText), version: 'a'.repeat(64) };
  const latest = { ...first, text: archived(newText), version: 'b'.repeat(64) };
  const requests = [];
  let activeReport = first;
  let changedBinding = false;
  const page = await setup(t, { routeFixture(url, req) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/activity-assets/') && pathname !== '/api/photos') return;
    requests.push({ path: pathname, query: Object.fromEntries(url.searchParams), scope: req.headers()['x-mamage-unit-id'] });
    if (pathname.endsWith('/events')) return { json: { events: [event] } };
    if (pathname.endsWith('/events/24/material')) {
      if (url.searchParams.get('catalog') === '1') return { json: { sources: [
        { id: 41, title: '活动预告', url: 'https://report.invalid/41' }, report,
      ] } };
      const match = url.searchParams.get('ifVersion');
      return { json: match === activeReport.version ? { unchanged: true } : activeReport };
    }
    if (pathname.endsWith('/events/24')) return { json: changedBinding
      ? { ...event, albums: [{ ...event.albums[0], sectionId: 88 }] } : event };
    if (pathname === '/api/photos') return { json: { list: [
      { id: 70, projectId: 55, timelineSectionId: 8, title: '圆桌原片', playbackUrl: '/media/70', duration: 10 },
      { id: 71, projectId: 55, timelineSectionId: 99, title: '其他环节原片', playbackUrl: '/media/71', duration: 10 },
    ] } };
  } });
  await page.goto(origin + '/function/video');
  await button(page, '发布文案').click();
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const body = textbox(panel, '正文');
  await body.fill('手写开场  ');
  await textbox(panel, '话题').fill('#校友');
  await button(panel, '从活动报道选段').click();
  await button(page.getByRole('dialog', { name: '取用活动资料' }), '选择报道').click();
  const activity = page.getByRole('dialog', { name: '选择活动报道' });
  await button(activity, '选段 活动预告').waitFor();
  assert.equal(await button(activity, '追加到写作材料').count(), 0);
  const reads = () => requests.filter(r => r.path.endsWith('/material') && !r.query.catalog)
    .map(({ query }) => [query.assetId, query.versioned, query.ifVersion]);
  assert.deepEqual(reads(), []);
  await button(activity, '选段 校友活动报道').click();
  const picker = page.getByRole('dialog', { name: '选段写视频文案' });
  await picker.getByRole('checkbox', { name: firstText, exact: true }).check();
  assert.equal(await picker.getByRole('checkbox').count(), 3);
  assert.deepEqual(reads(), [['42', '1', undefined]]);
  activeReport = latest;
  await button(picker, '追加到文案').click();
  await picker.getByRole('alert').getByText('报道已更新，请按新版本重新选择段落。').waitFor();
  const fresh = picker.getByRole('checkbox', { name: newText, exact: true });
  assert.equal(await fresh.isChecked(), false);
  assert.equal(await body.inputValue(), '手写开场  ');
  await picker.getByRole('checkbox', { name: closing, exact: true }).check();
  await fresh.check();
  await button(picker, '追加到文案').click();
  await picker.waitFor({ state: 'hidden' });
  await activity.waitFor({ state: 'detached' });
  assert.deepEqual(reads(), [['42', '1', undefined], ['42', '1', first.version], ['42', '1', latest.version]]);
  assert.equal(await body.inputValue(), ['手写开场  ', newText, closing].join('\n\n'));
  assert.equal(await textbox(panel, '话题').inputValue(), '#校友');
  assert.equal(requests.filter(request => request.path === '/api/photos').length, 0);
  await page.reload();
  await button(page, '发布文案').click();
  await panel.getByText('文案出处（1）', { exact: true }).click();
  await panel.getByText(/活动报道 · 校友活动报道 · https:\/\/report.invalid\/42 · 活动相册 · 圆桌交流/).waitFor();
  const loadAlbum = button(panel, '载入活动相册 · 圆桌交流的视频');
  assert.equal(await panel.getByText(/旧相册/).count(), 0);
  changedBinding = true;
  await loadAlbum.click();
  await page.getByText('报道的相册或环节关联已变化，请重新取用报道', { exact: true }).waitFor();
  assert.equal(requests.filter(request => request.path === '/api/photos').length, 0);
  changedBinding = false;
  await loadAlbum.click();
  await page.getByText('已从 1 个相册载入 1 个视频', { exact: true }).waitFor();
  await button(panel, '取消').click();
  assert.equal(await page.locator('.ve-media-card').count(), 1);
  assert.match(await page.locator('.ve-media-card').innerText(), /圆桌原片/);
  assert.ok(requests.every(request => request.scope === '11'));
  assert.ok(requests.some(request => request.query.ifVersion === latest.version && request.query.assetId === '42'));
});

for (const key of ['xiaohongshu', 'weibo']) {
  test(`${key} 核对使用完整交付文案，同一词可分别定位至标题、正文、话题`, async t => {
    const micro = key === 'weibo';
    const draft = draftWith(key, [testImage(13)]);
    const content = draft.channelContent[key];
    content.title = '春日校园';
    content.markdownText = '校园里的 #春日 🍃校园';
    content.extra = { plainBody: true, hashtags: ['春日', '校园'], deliveryPhotoIds: [] };
    const page = await setup(t, { drafts: [[draftBase + ':' + key, draft]] });
    if (micro) await page.setViewportSize({ width: 390, height: 844 });
    const text = micro ? '校园里的 #春日# 🍃校园\n\n#校园#' : '校园里的 #春日 🍃校园\n\n#校园';
    const hits = [
      { target: 'body', index: text.indexOf('校园', 1), word: '校园' },
      { target: 'body', index: text.lastIndexOf('校园'), word: '校园' },
    ];
    if (!micro) hits.unshift({ target: 'title', index: 2, word: '校园' });
    const checks = [];
    await page.route('**/api/ai/news/check', route => {
      checks.push(route.request().postDataJSON());
      return route.fulfill({ json: { forbiddenHits: hits } });
    });
    await page.goto(origin + '/function/' + key);
    await button(page, '核对当前稿').click();
    const jump = page.locator('.news-fact-locate');
    await jump.last().waitFor();
    assert.equal(checks.length, 1);
    assert.deepEqual(checks[0].photoIds, [13]);
    assert.equal(checks[0].title, micro ? '' : content.title);
    assert.equal(checks[0].markdown, text);
    const focus = () => page.evaluate(() => {
      const field = document.activeElement;
      return [field.getAttribute('aria-label'), field.selectionStart ?? null, field.selectionEnd ?? null];
    });
    if (!micro) {
      await jump.first().click();
      assert.deepEqual(await focus(), ['笔记标题', 2, 4]);
    }
    await jump.nth(micro ? 0 : 1).click();
    const end = content.markdownText.length;
    assert.deepEqual(await focus(), [micro ? '微博正文' : '笔记正文', end - 2, end]);
    await jump.last().click();
    assert.deepEqual(await focus(), ['移除话题 校园', null, null]);
    await textbox(page, micro ? '微博正文' : '笔记正文').fill('修改后的稿件');
    assert.equal(await jump.count(), 0, '修改后旧定位无效');
  });
}


for (const mode of ['替换本稿', '用作材料']) {
  test(`跨平台${mode}确认前来源已改期，保留来稿、手改正文、材料和封面`, async t => {
    const source = draftWith('press_release');
    const target = draftWith('xiaohongshu', [testImage(8), testImage(7)]);
    target.formValues = { sourceMaterial: '手头的采访提纲' };
    target.channelContent.xiaohongshu.markdownText = '在入口等你，带好学生证。';
    const page = await setup(t, { drafts: [[newsKey, source], [noteKey, target]] });
    await page.goto(origin + '/function/news');
    const dialog = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
    const other = await page.context().newPage();
    await other.goto(origin + '/function/news');
    const changed = '报名延至7月9日，地点改为西报告厅。';
    await (await markdownField(other)).fill(changed);
    await other.waitForFunction(([key, text]) =>
      JSON.parse(localStorage.getItem(key)).channelContent.press_release.markdownText === text, [newsKey, changed]);
    const read = () => page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [newsKey, noteKey]);
    const before = await read();
    await button(dialog, mode === '用作材料' ? '追加为材料' : mode).click();
    assert.deepEqual(await read(), before);
    await dialog.getByRole('alert').filter({ hasText: /来源.*更新/ }).waitFor();
    assert.ok((await dialog.innerText()).includes(exampleText));
    await button(dialog, '取消').click();
    await page.reload();
    assert.equal(await textbox(page, '笔记正文').inputValue(), target.channelContent.xiaohongshu.markdownText);
    assert.deepEqual(await read(), before);
    await other.close();
  });

  test(`跨平台${mode}时其他页面刚更新目标稿，确认框保留来稿且不覆盖编辑`, async t => {
    const target = draftWith('xiaohongshu', [testImage(27)]);
    target.channelContent.xiaohongshu.markdownText = '待确认的笔记底稿';
    const page = await setup(t, { drafts: [[newsKey, draftWith('press_release')], [noteKey, target]] });
    await page.goto(origin + '/function/news');
    const dialog = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
    const second = await page.context().newPage();
    second.setDefaultTimeout(7500);
    await second.goto(origin + '/function/xiaohongshu');
    const edit = '另一个标签页刚核实的笔记正文';
    await textbox(second, '笔记正文').fill(edit);
    await second.waitForFunction(({ k, text }) =>
      JSON.parse(localStorage.getItem(k)).channelContent.xiaohongshu.markdownText === text, { k: noteKey, text: edit });
    const saved = await page.evaluate(k => localStorage.getItem(k), noteKey);
    await button(dialog, mode).click();
    await dialog.getByRole('alert').filter({ hasText: /其他页面/ }).waitFor();
    assert.ok((await dialog.innerText()).includes(exampleText));
    assert.equal(await page.evaluate(k => localStorage.getItem(k), noteKey), saved);
    await button(dialog, '取消').click();
    assert.equal(await textbox(page, '笔记正文').inputValue(), '待确认的笔记底稿');
    await page.locator('.news-note-cover-label').getByText('封面', { exact: true }).waitFor();
    await page.reload();
    assert.equal(await textbox(page, '笔记正文').inputValue(), edit);
    await second.close();
  });
}

const layoutKey = 'wechat-composer-draft.v2:7:11:ai:article:' + priorId;
const layoutDrafts = doc => [
  [workflowBase + ':active-article', priorId],
  [workflowBase + ':article:' + priorId, { mode: 'ai', stage: 'styled' }],
  [articlePrefix + priorId, draftWith('wechat_article')],
  [layoutKey, { title: '开放日安排', v: 5, dirty: true, doc }],
];

for (const source of ['新闻稿', '公众号内容稿', '公众号排版稿']) {
  test(`${source}同图不同题保留社交入口，手动选择时说明冲突且不改源稿`, async t => {
    const news = source === '新闻稿';
    const key = news ? 'press_release' : 'wechat_article';
    const draft = draftWith(key, [testImage(7)]);
    draft.channelContent[key].markdownText = '开场。\n\n![集体合影](/test-image/7)\n\n答疑。\n\n![志愿者合影](/test-image/7)';
    const drafts = news ? [[newsKey, draft]] : source === '公众号内容稿'
      ? [[workflowBase + ':active-article', priorId], [workflowBase + ':article:' + priorId, { mode: 'ai', stage: 'content' }],
        [articlePrefix + priorId, draft]]
      : layoutDrafts(['集体合影', '志愿者合影'].map((caption, i) => ({
        uid: 'img' + i, kind: 'styled', type: 'imageCard', photoId: 7, src: '/test-image/7', caption,
      })));
    const page = await setup(t, { drafts });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(origin + (news ? '/function/news' : '/function/wechat-composer'));
    await button(page, '转到其他平台').click();
    const choices = page.getByRole('dialog', { name: '选一个编辑台' });
    await choices.waitFor();
    const read = () => page.evaluate(keys => keys.map(key => localStorage.getItem(key)), drafts.map(([key]) => key));
    const before = await read();
    assert.equal(await button(choices, '小红书笔记').count(), 1);
    await button(choices, '微博').click();
    await page.getByRole('alert').getByText(/第 1、2 处.*图题不同/).waitFor();
    assert.equal(await choices.isVisible(), true);
    assert.deepEqual(await read(), before);
  });
}

test('同图同题在目标确认框提示合并，刷新后两处正文和图题均保留', async t => {
  const source = draftWith('press_release', [testImage(7)]);
  source.channelContent.press_release.markdownText = '开场。\n\n![全景](/test-image/7)\n\n答疑。\n\n![全景](/test-image/7)';
  const page = await setup(t, { drafts: [[newsKey, source]] });
  await page.goto(origin + '/function/news');
  const dialog = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, '开场。');
  assert.match(await dialog.innerText(), /1 处重复配图.*首次/);
  await button(dialog, '直接编辑').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.reload();
  assert.equal(await textbox(page, '笔记正文').inputValue(), '开场。\n\n答疑。');
  const note = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu, noteKey);
  assert.deepEqual(note.photos.map(p => [p.id, p.caption]), [[7, '全景']]);
});

test('排版转稿按实际排版记录复核，兼容无版本号的旧稿，不跟随内容稿和活动指针', async t => {
  const intro = '第一场在东报告厅。';
  const page = await setup(t, { drafts: layoutDrafts([{ uid: 'intro', kind: 'para', html: intro }]) });
  const open = async () => {
    await page.goto(origin + '/function/wechat-composer');
    await page.locator('#wxc-title-input').waitFor();
    return transfer(page, '微博', 'weibo', '取用公众号推文稿件', '开放日安排', intro);
  };
  const dialog = await open();
  const original = await page.evaluate(key => localStorage.getItem(key), layoutKey);
  await page.evaluate(key => {
    const next = JSON.parse(localStorage.getItem(key));
    next.doc[0].html = '第一场改在西报告厅。';
    localStorage.setItem(key, JSON.stringify(next));
  }, layoutKey);
  await button(dialog, '直接编辑').click();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), draftBase + ':weibo'), null);
  await dialog.getByRole('alert').filter({ hasText: /来源.*更新/ }).waitFor();
  await button(dialog, '取消').click();
  await page.evaluate(([key, raw]) => localStorage.setItem(key, raw), [layoutKey, original]);
  await open();
  await page.evaluate(([key, active]) => {
    localStorage.removeItem(key);
    localStorage.setItem(active, JSON.stringify('another-article'));
  }, [articlePrefix + priorId, workflowBase + ':active-article']);
  await button(dialog, '直接编辑').click();
  assert.equal(await textbox(page, '微博正文').inputValue(), '开放日安排\n\n' + intro);
});

test('来源删除后公众号不能创建新稿，之前的手改稿仍在', async t => {
  const page = await setup(t, { drafts: [[noteKey, draftWith('xiaohongshu')],
    [workflowBase + ':active-article', priorId], [articlePrefix + priorId, draftWith('wechat_article')]] });
  await page.goto(origin + '/function/xiaohongshu');
  const dialog = await transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  await page.evaluate(key => localStorage.removeItem(key), noteKey);
  await button(dialog, '直接编辑').click();
  await dialog.getByRole('alert').filter({ hasText: /来源.*移除/ }).waitFor();
  assert.deepEqual(await persistedWechat(page), [[priorId, exampleTitle, exampleText]]);
});

test('仅来源版本变化或会话失效时，转稿确认不能写入且可安全取消', async t => {
  const source = draftWith('weibo');
  const key = draftBase + ':weibo';
  const page = await setup(t, { drafts: [[key, source]] });
  await page.goto(origin + '/function/weibo');
  const dialog = await transfer(page, '新闻稿', 'news', '取用微博稿件', '微博', exampleText);
  await page.evaluate(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...draft, localDraftRevision: 'different' }));
  }, key);
  await button(dialog, '直接编辑').click();
  await dialog.getByRole('alert').filter({ hasText: /来源.*更新/ }).waitFor();
  await page.evaluate(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      return key === 'mamage_jwt_token' ? null : read.call(this, key);
    };
  });
  await button(dialog, '用作材料').click();
  await dialog.getByRole('alert').filter({ hasText: /账号或工作空间/ }).waitFor();
  await button(dialog, '取消').click();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), newsKey), null);
});

test('封面和正文图库编号相同但版本不同时停留在选择框，仍能仅转正文', async t => {
  const drafts = layoutDrafts([{ uid: 'p', kind: 'para', html: '保留正文。' },
    { uid: 'picture', kind: 'styled', type: 'imageCard', photoId: 7, src: '/test-image/7?v=1', caption: '正文图题' }]);
  drafts.at(-1)[1].meta = { coverBig: '/test-image/7?v=2#mamage-photo=7' };
  const page = await setup(t, { drafts, deliverySources: ids => ids.map(id => ({
    id, url: '/api/image/uploads/7.jpg?ma=fixture&original=1',
  })) });
  await page.route('**/api/photos/station-items', route => {
    assert.deepEqual(route.request().postDataJSON(), { photoIds: [7], projection: 'editor' });
    return route.fulfill({ json: { items: [{ ...testImage(7), projectId: 71, url: '/test-image/7?v=2' }] } });
  });
  await page.goto(origin + '/function/wechat-composer');
  await button(page, '转到其他平台').click();
  await button(page.getByRole('dialog', { name: '选一个编辑台' }), '小红书笔记').click();
  const covers = page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  await button(covers, '用大图封面原片作首图').click();
  await covers.getByRole('alert').filter({ hasText: /封面和正文.*不同版本/ }).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), noteKey), null);
  await button(covers, '仅转正文').click();
  await button(page.getByRole('dialog', { name: '取用公众号推文稿件' }), '直接编辑').click();
  assert.equal(await textbox(page, '笔记正文').inputValue(), '保留正文。');
  const note = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu, noteKey);
  assert.deepEqual(note.photos.map(p => [p.url, p.caption]), [['/test-image/7?v=1', '正文图题']]);
});

test('磁盘写入失败时保留确认框，重试成功立即保存正文和封面', async t => {
  const source = draftWith('press_release', [testImage(3)]);
  source.channelContent.press_release.markdownText += '\n\n![会场](/test-image/3)';
  const page = await setup(t, { drafts: [[newsKey, source]] });
  await page.goto(origin + '/function/news');
  const dialog = await transfer(page, '小红书笔记', 'xiaohongshu', '取用新闻稿稿件', exampleTitle, exampleText);
  await dialog.getByText('带入 1 张图库照片。').waitFor();
  await page.evaluate(key => {
    const original = Storage.prototype.setItem;
    window.restoreSpace = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function (k, value) {
      if (key === k) throw new DOMException('模拟写入失败', 'QuotaExceededError');
      original.call(this, k, value);
    };
  }, noteKey);
  await button(dialog, '直接编辑').click();
  await dialog.getByRole('alert').filter({ hasText: /保存/ }).waitFor();
  await page.evaluate(() => window.restoreSpace());
  const immediate = await button(dialog, '直接编辑').evaluate((node, key) => {
    node.click();
    return JSON.parse(localStorage.getItem(key));
  }, noteKey);
  assert.equal(immediate.channelContent.xiaohongshu.markdownText, exampleText);
  assert.deepEqual(immediate.channelContent.xiaohongshu.extra.deliveryPhotoIds, [3]);
  await page.reload();
  assert.equal(await textbox(page, '笔记正文').inputValue(), exampleText);
  await page.locator('.news-note-cover-label').getByText('封面', { exact: true }).waitFor();
});


test('微博转工作简报保留正文标记的字面文字和图库配图顺序', async t => {
  const weiboKey = draftBase + ':weibo';
  const draft = draftWith('weibo', [testImage(7), { ...testImage(8), caption: '封面图题' }]);
  const literal = '![示例写法](/test-image/99)';
  const heading = '# 这行是纯文字';
  const prose = '**保留星号**和原样的 &amp;';
  const text = [heading, literal, prose].join('\n\n');
  draft.channelContent.weibo = { ...draft.channelContent.weibo, title: '', markdownText: text };
  draft.channelContent.weibo.extra.deliveryPhotoIds = [8, 7];
  const page = await setup(t, { drafts: [[weiboKey, draft]] });
  await page.goto(origin + '/function/weibo');
  assert.equal(await textbox(page, '微博正文').inputValue(), text);
  await button(page, '转到其他平台').click();
  await button(page.getByRole('dialog', { name: '选一个编辑台' }), '工作简报').click();
  await page.waitForURL(origin + '/function/brief');
  const incoming = page.getByRole('dialog', { name: '取用微博稿件' });
  await incoming.getByText('带入 2 张图库照片。', { exact: true }).waitFor();
  await button(incoming, '直接编辑').click();
  await page.reload();
  const editor = page.locator('.news-markdown-editor');
  // The source panel is usable before the interactive editor finishes loading.
  await editor.getByText('封面图题', { exact: true }).waitFor();
  const images = await editor.locator('img').evaluateAll(nodes => nodes.map(node => node.getAttribute('src').split('#')[0]));
  assert.deepEqual(images, ['/test-image/8', '/test-image/7']);
  await page.getByText('预览', { exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '稿件预览' });
  for (const line of [heading, literal, prose]) await preview.getByText(line, { exact: true }).waitFor();

  await button(page, '转到其他平台').click();
  await button(page.getByRole('dialog', { name: '选一个编辑台' }), '微博').click();
  const returned = page.getByRole('dialog', { name: '取用工作简报稿件' });
  await returned.getByText('带入 2 张图库照片。', { exact: true }).waitFor();
  assert.equal(await returned.getByText(/未关联可用图库照片/).count(), 0);
  await button(returned, '替换本稿').click();
  const returnedText = await textbox(page, '微博正文').inputValue();
  for (const line of [heading, literal, prose]) assert.ok(returnedText.includes(line), returnedText);
  const photos = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.weibo.extra.deliveryPhotoIds, weiboKey);
  assert.deepEqual(photos, [8, 7]);
});

test('新闻稿转微博确认前提示无法带入的正文配图并保留已关联图库图', async t => {
  const weiboKey = draftBase + ':weibo';
  const news = draftWith('press_release', [testImage(7)]);
  news.channelContent.press_release.markdownText = [exampleText, '![已关联](/test-image/7)',
    '![没有绑定图库记录](/test-image/99)', '`![示例](/test-image/88)`'].join('\n\n');
  const page = await setup(t, { drafts: [[newsKey, news]] });
  await page.goto(origin + '/function/news');
  await page.locator('.news-markdown-editor img[src="/test-image/99"]').waitFor();
  const incoming = await transfer(page, '微博', 'weibo', '取用新闻稿稿件', exampleTitle, exampleText);
  await incoming.getByText('带入 1 张图库照片。', { exact: true }).waitFor();
  const notice = incoming.getByText('有 1 张正文配图未关联可用图库照片，将略过。可从相册重新选图。', { exact: true });
  await notice.waitFor();
  const readTarget = () => page.evaluate(key => localStorage.getItem(key), weiboKey);
  // Stay in the preview past the writer's 350 ms autosave, then exercise the navigation flush.
  await page.waitForTimeout(500);
  assert.equal(await readTarget(), null, '预览来稿不能创建空白目标稿');
  await button(incoming, '取消').click();
  assert.equal(await readTarget(), null);
  await page.reload();
  await button(page, '展开素材与生成').click();
  const material = textbox(page, '内容要点');
  await material.waitFor();
  assert.equal(await readTarget(), null, '取消后离开页面也不能写入空草稿');
  const source = '仅补充材料，尚未写正文';
  await material.fill(source);
  await switchPlatform(page, '新闻稿', 'news');
  assert.equal(JSON.parse(await readTarget())?.formValues.sourceMaterial, source);
  const retry = await transfer(page, '微博', 'weibo', '取用新闻稿稿件', exampleTitle, exampleText);
  await button(retry, '直接编辑').click();
  const body = textbox(page, '微博正文');
  assert.match(await body.inputValue(), new RegExp(exampleText));
  const drafts = await page.evaluate(keys => keys.map(key => JSON.parse(localStorage.getItem(key))), [newsKey, weiboKey]);
  assert.equal(drafts[0].channelContent.press_release.markdownText, news.channelContent.press_release.markdownText);
  assert.deepEqual(drafts[1].channelContent.weibo.extra.deliveryPhotoIds, [7]);
  await body.fill('');
  await page.reload();
  assert.equal(await body.inputValue(), '', '主动删空正文后刷新不能恢复旧稿');
  assert.deepEqual(JSON.parse(await readTarget()).channelContent.weibo.extra.deliveryPhotoIds, [7]);
});

test('小红书话题经简报刷新后交付给微博，已删除话题不恢复，作者顺序不变', async t => {
  const note = draftWith('xiaohongshu');
  note.channelContent.xiaohongshu.extra.hashtags = ['待删话题', '第二话题', '第一话题'];
  const page = await setup(t, { drafts: [[noteKey, note]] });
  await page.goto(origin + '/function/xiaohongshu');
  await button(page, '移除话题 待删话题').click();
  const brief = await transfer(page, '工作简报', 'brief', '取用小红书笔记稿件', exampleTitle, exampleText);
  await button(brief, '直接编辑').click();
  await page.reload();
  const weibo = await transfer(page, '微博', 'weibo', '取用工作简报稿件', exampleTitle, exampleText);
  await button(weibo, '直接编辑').click();
  await page.reload();
  assert.equal(await textbox(page, '微博正文').inputValue(), exampleTitle + '\n\n' + exampleText);
  const topics = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.weibo.extra.hashtags, draftBase + ':weibo');
  assert.deepEqual(topics, ['第二话题', '第一话题']);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async value => { window.copiedHandoff = value; } },
  }));
  await button(page, '复制全文').click();
  const copied = await page.waitForFunction(() => window.copiedHandoff).then(result => result.jsonValue());
  assert.equal(copied, [exampleTitle, exampleText, '#第二话题# #第一话题#'].join('\n\n'));
});

test('纯图稿可接力并保留封面和 ZIP 顺序，须确认替换，撤销可恢复旧稿', async t => {
  const note = draftWith('xiaohongshu', [
    { ...testImage(7), manuscriptCaption: '第二张图' }, { ...testImage(8), manuscriptCaption: '新封面' },
  ]);
  Object.assign(note.channelContent.xiaohongshu, { title: '', markdownText: '' });
  const weiboKey = draftBase + ':weibo';
  const prior = draftWith('weibo', [testImage(9)]);
  Object.assign(prior.channelContent.weibo, { title: '', markdownText: '已有微博正文' });
  const manifests = [];
  const page = await setup(t, { drafts: [[noteKey, note], [weiboKey, prior]], deliverySources(ids, unit) {
    manifests.push([ids, unit]);
    return ids.map(id => ({ id, url: `/api/image/fixture/${id}.png?ma=fixture&original=1` }));
  }, routeFixture(url) {
    if (url.pathname.startsWith('/api/image/fixture/')) {
      return { contentType: 'image/png', body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64') };
    }
  } });
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.weibo, weiboKey);
  await page.goto(origin + '/function/xiaohongshu');
  await button(page, '选中第 2 张').click();
  await button(page, '设为封面').click();

  const open = async () => {
    await button(page, '转到其他平台').click();
    const destinations = page.getByRole('dialog', { name: '选一个编辑台' });
    assert.equal(await button(destinations, '视频发布文案').count(), 0);
    await button(destinations, '微博').click();
    const incoming = page.getByRole('dialog', { name: '取用小红书笔记稿件' });
    await incoming.getByText('带入 2 张图库照片。', { exact: true }).waitFor();
    assert.equal(await button(incoming, '用作材料').isDisabled(), true);
    assert.equal(await button(incoming, '替换本稿').isEnabled(), true);
    return incoming;
  };
  let incoming = await open();
  await button(incoming, '取消').click();
  assert.equal((await saved()).markdownText, '已有微博正文');
  assert.deepEqual((await saved()).extra.deliveryPhotoIds, [9]);
  await switchPlatform(page, '小红书', 'xiaohongshu');
  incoming = await open();
  await button(incoming, '替换本稿').click();
  await page.reload();
  assert.equal(await textbox(page, '微博正文').inputValue(), '');
  assert.deepEqual((await saved()).extra.deliveryPhotoIds, [8, 7]);
  await stepWithPhotoCheck(page, '撤销编辑', [9], prior);
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent?.weibo?.markdownText === '已有微博正文', weiboKey);
  assert.equal(await textbox(page, '微博正文').inputValue(), '已有微博正文');
  assert.deepEqual((await saved()).extra.deliveryPhotoIds, [9]);
  await stepWithPhotoCheck(page, '重做编辑', [8, 7], note);
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent?.weibo?.markdownText === '', weiboKey);
  assert.equal(await textbox(page, '微博正文').inputValue(), '');
  assert.deepEqual((await saved()).extra.deliveryPhotoIds, [8, 7]);
  const downloading = page.waitForEvent('download', { timeout: 7500 });
  await button(page, '下载图文包').click();
  const archive = await JSZip.loadAsync(await fs.readFile(await (await downloading).path()));
  assert.deepEqual(manifests, [[[8, 7], '11']]);
  assert.equal(await archive.file('正文.txt').async('string'), '');
  assert.equal(await archive.file('图题.txt').async('string'), '图片/01_封面：新封面\n\n图片/02：第二张图');
  assert.ok(archive.file('图片/01_封面.png') && archive.file('图片/02.png'));
});

test('仅话题可转到社交稿，清空后备用照片与旧话题都不会恢复', async t => {
  const note = draftWith('xiaohongshu', [testImage(7)]);
  const content = note.channelContent.xiaohongshu;
  Object.assign(content, { title: '', markdownText: '' });
  content.extra.deliveryPhotoIds = [];
  const weiboKey = draftBase + ':weibo';
  const page = await setup(t, { drafts: [[noteKey, note]] });
  await page.goto(origin + '/function/xiaohongshu');
  const send = button(page, '转到其他平台');
  await send.waitFor();
  assert.equal(await send.isDisabled(), true);
  const topic = textbox(page, '添加话题');
  await topic.fill('已确认话题');
  await topic.press('Enter');
  await send.click();
  const destinations = page.getByRole('dialog', { name: '选一个编辑台' });
  assert.equal(await button(destinations, '工作简报').count(), 0);
  assert.equal(await button(destinations, '公众号推文').count(), 0);
  assert.equal(await button(destinations, '视频发布文案').count(), 0);
  await button(destinations, '微博').click();
  const incoming = page.getByRole('dialog', { name: '取用小红书笔记稿件' });
  await incoming.getByText('带入话题：已确认话题', { exact: true }).waitFor();
  const useMaterial = button(incoming, '用作材料');
  assert.equal(await useMaterial.isDisabled(), true);
  await useMaterial.dispatchEvent('click');
  assert.equal(await incoming.isVisible(), true);
  assert.equal(await incoming.getByText(/图库照片/).count(), 0);
  await button(incoming, '直接编辑').click();
  await page.reload();
  assert.equal(await textbox(page, '微博正文').inputValue(), '');
  await button(page, '移除话题 已确认话题').click();
  assert.equal(await send.isDisabled(), true);
  await send.dispatchEvent('click');
  assert.equal(await destinations.count(), 0);
  const read = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.weibo, weiboKey);
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent?.weibo?.extra?.hashtags?.length === 0, weiboKey);
  await page.reload();
  assert.equal(await send.isDisabled(), true);
  assert.deepEqual((await read()).extra.deliveryPhotoIds, []);
  assert.deepEqual((await read()).extra.hashtags, []);
});

test('仅标题的新闻稿可接到简报作为稿件或写作材料，视频仍要求正文', async t => {
  const news = draftWith('press_release');
  news.channelContent.press_release.markdownText = '';
  const briefKey = draftBase + ':report_brief';
  const page = await setup(t, { drafts: [[newsKey, news]] });
  await page.goto(origin + '/function/news');
  await button(page, '转到其他平台').click();
  const destinations = page.getByRole('dialog', { name: '选一个编辑台' });
  assert.equal(await button(destinations, '视频发布文案').count(), 0);
  await button(destinations, '工作简报').click();
  const incoming = page.getByRole('dialog', { name: '取用新闻稿稿件' });
  await incoming.getByText(exampleTitle, { exact: true }).waitFor();
  await button(incoming, '用作材料').click();
  assert.equal(await page.locator('#news-source-material').inputValue(), exampleTitle);
  assert.equal(await textbox(page, '稿件标题').count(), 0);

  await switchPlatform(page, '新闻稿', 'news');
  await button(page, '转到其他平台').click();
  await button(destinations, '工作简报').click();
  await button(incoming, '直接编辑').click();
  await page.reload();
  assert.equal(await readTitle(page), exampleTitle);
  const draft = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.report_brief, briefKey);
  assert.equal(draft.markdownText, '');
  assert.deepEqual(draft.photos, []);
});

test('小红书经公众号编辑和刷新再转微博，复制全文保留独立话题和顺序', async t => {
  const note = draftWith('xiaohongshu');
  note.channelContent.xiaohongshu.extra.hashtags = ['待删话题', '第二话题', '第一话题'];
  const page = await setup(t, { drafts: [[noteKey, note]] });
  await page.goto(origin + '/function/xiaohongshu');
  await button(page, '移除话题 待删话题').click();

  const wechat = await transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  await button(wechat, '直接编辑').click();
  const revised = '公众号编辑后补充了校友的现场交流。';
  await (await markdownField(page)).fill(revised);
  await page.waitForFunction(({ workflowBase, articlePrefix, revised }) => {
    const id = JSON.parse(localStorage.getItem(workflowBase + ':active-article'));
    return JSON.parse(localStorage.getItem(articlePrefix + id))?.channelContent?.wechat_article?.markdownText === revised;
  }, { workflowBase, articlePrefix, revised });
  await page.reload();

  const weibo = await transfer(page, '微博', 'weibo', '取用公众号推文稿件', exampleTitle, revised);
  await button(weibo, '直接编辑').click();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async value => { window.copiedHandoff = value; } },
  }));
  await button(page, '复制全文').click();
  const copied = await page.waitForFunction(() => window.copiedHandoff).then(result => result.jsonValue());
  assert.equal(copied, [exampleTitle, revised, '#第二话题# #第一话题#'].join('\n\n'));
});

test('公众号内容稿转微博时提示未关联配图，并交接已关联的图库图', async t => {
  const weiboKey = draftBase + ':weibo';
  const page = await setup(t, { drafts: [[noteKey, draftWith('xiaohongshu', [testImage(7)])]] });
  await page.goto(origin + '/function/xiaohongshu');
  const wechat = await transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  await button(wechat, '直接编辑').click();
  const revised = [exampleText, '![已关联](/test-image/7)', '![未关联](/test-image/99)',
    '`![示例](/test-image/88)`'].join('\n\n');
  await (await markdownField(page)).fill(revised);
  await page.locator('.news-markdown-editor img[src="/test-image/99"]').waitFor();
  const weibo = await transfer(page, '微博', 'weibo', '取用公众号推文稿件', exampleTitle, exampleText);
  await weibo.getByText('带入 1 张图库照片。', { exact: true }).waitFor();
  await weibo.getByText('有 1 张正文配图未关联可用图库照片，将略过。可从相册重新选图。', { exact: true }).waitFor();
  await button(weibo, '直接编辑').click();
  assert.match(await textbox(page, '微博正文').inputValue(), new RegExp(exampleText));
  const photos = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.weibo.extra.deliveryPhotoIds, weiboKey);
  assert.deepEqual(photos, [7]);
});

async function copyForDelivery(page, label) {
  await page.evaluate(() => {
    window.copiedHandoff = undefined;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async value => { window.copiedHandoff = value; } },
    });
  });
  await button(page, label).click();
  await page.waitForFunction(() => typeof window.copiedHandoff === 'string');
  return page.evaluate(() => window.copiedHandoff);
}

async function downloadDeliveryText(page) {
  const downloading = page.waitForEvent('download', { timeout: 7500 });
  await button(page, '下载图文包').click();
  const download = await downloading;
  const archive = await JSZip.loadAsync(await fs.readFile(await download.path()));
  await download.delete();
  return archive.file('正文.txt').async('string');
}

test('小红书经公众号排版和刷新再转微博，保留选定的话题和作者顺序', async t => {
  const note = draftWith('xiaohongshu');
  note.channelContent.xiaohongshu.extra.hashtags = ['待删话题', '第二话题', '第一话题'];
  const page = await setup(t, { drafts: [[noteKey, note]] });
  await page.goto(origin + '/function/xiaohongshu');
  await button(page, '移除话题 待删话题').click();
  const wechat = await transfer(page, '公众号推文', 'wechat-composer', '取用小红书笔记稿件', exampleTitle, exampleText);
  await button(wechat, '直接编辑').click();
  await button(page, '确认内容，选择样式').click();
  await page.locator('.wechat-layout-templates > button').first().click();
  await button(page, '整篇试排').click();
  await button(page.getByRole('dialog', { name: '整篇试排' }), '使用此排版').click();
  await page.locator('#wxc-title-input').waitFor();
  await page.reload();

  const weibo = await transfer(page, '微博', 'weibo', '取用公众号推文稿件', exampleTitle, exampleText);
  await weibo.getByText('带入话题：第二话题、第一话题', { exact: true }).waitFor();
  await button(weibo, '直接编辑').click();
  assert.equal(await copyForDelivery(page, '复制全文'), [exampleTitle, exampleText, '#第二话题# #第一话题#'].join('\n\n'));
});

test('小红书转微博时只合并相同的首行长标题，复制与 ZIP 一致', async t => {
  const title = '冬令营宣讲开放报名｜三场答疑的时间、面向对象和报名截止日期请查收';
  const line = '第一场周三、第二场周五，报名以通知为准。';
  const body = [title, line, title].join('\n\n');
  const note = draftWith('xiaohongshu');
  Object.assign(note.channelContent.xiaohongshu, { title, markdownText: body });
  const page = await setup(t, { drafts: [[noteKey, note]] });
  await page.goto(origin + '/function/xiaohongshu');
  const weibo = await transfer(page, '微博', 'weibo', '取用小红书笔记稿件', title, line);
  await button(weibo, '直接编辑').click();
  assert.equal(await textbox(page, '微博正文').inputValue(), body);
  assert.equal(await copyForDelivery(page, '复制全文'), body);
  assert.equal(await downloadDeliveryText(page), body);
});

for (const channel of ['weibo', 'xiaohongshu']) {
  test(`${channel} 移除已在正文的话题前可定位，确认后交付不再附带话题`, async t => {
    const tag = channel === 'weibo' ? '#校园初雪#' : '#校园初雪';
    const untouched = '保留 https://example.test/story#校园初雪 和 #校园初雪记。';
    const body = `拍摄记录（${tag}）。\n${untouched}`;
    const draft = draftWith(channel);
    Object.assign(draft.channelContent[channel], { title: '', markdownText: body });
    draft.channelContent[channel].extra.hashtags = ['校园初雪', '冬日摄影'];
    const page = await setup(t, { drafts: [[draftBase + ':' + channel, draft]] });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(origin + '/function/' + channel);
    const chip = button(page, '移除话题 校园初雪');
    const dialog = page.getByRole('dialog', { name: '移除正文话题？' });
    const field = textbox(page, channel === 'weibo' ? '微博正文' : '笔记正文');
    await chip.click();
    await button(dialog, '定位到正文').click();
    await page.waitForFunction(tag => {
      const active = document.activeElement;
      return active.tagName === 'TEXTAREA' && active.value.slice(active.selectionStart, active.selectionEnd) === tag;
    }, tag);
    assert.equal(await field.inputValue(), body);
    await chip.click();
    await button(dialog, '同时移除').click();
    const edited = `拍摄记录（）。\n${untouched}`;
    assert.equal(await field.inputValue(), edited);
    await page.reload();
    assert.equal(await field.inputValue(), edited);
    assert.equal(await chip.count(), 0);
    const expected = edited + (channel === 'weibo' ? '\n\n#冬日摄影#' : '\n\n#冬日摄影');
    assert.equal(await copyForDelivery(page, channel === 'weibo' ? '复制全文' : '复制正文+话题'), expected);
    assert.equal(await downloadDeliveryText(page), expected);
  });
}
