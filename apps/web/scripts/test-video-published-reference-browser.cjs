// node scripts/test-video-published-reference-browser.cjs [dist]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const endpoint = '/api/ai/news/publications';
const item = {
  id: 31, platform: 'douyin', title: '毕业生重回实验室', publishedOn: '2026-06-08',
  url: 'https://example.test/films/31', excerpt: '校友们回到实验室。', canRemove: false,
};
const paragraph = '他们把第一台样机捐给了学院。';
const fullText = item.excerpt + '\n\n' + paragraph;
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function publishedLibrary(page, recheck) {
  const origin = new URL(page.url()).origin;
  const requests = [];
  let reads = 0;
  await page.route(url => url.origin === origin && url.pathname.startsWith(endpoint), async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    requests.push([request.method(), pathname, request.headers()['x-mamage-unit-id']]);
    if (request.method() !== 'GET') return route.abort();
    if (pathname === endpoint) return route.fulfill({ json: { items: [item], hasMore: false } });
    if (pathname === endpoint + '/' + item.id) {
      if (++reads === 2) await recheck;
      return route.fulfill({ json: { ...item, body: fullText } });
    }
    return route.abort();
  });
  return requests;
}

async function run(page) {
  const requests = await publishedLibrary(page);
  await button(page, '发布文案').click();
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const select = key => panel.getByRole('combobox', { name: '发布平台' }).selectOption(key);
  const field = name => panel.getByRole('textbox', { name, exact: true });
  const open = button(panel, '参考已发稿');
  const others = { douyin: '还记得第一台样机吗？', xiaohongshu: '重返母校的第一站' };
  for (const [platform, text] of Object.entries(others)) {
    await select(platform);
    await open.waitFor();
    await field('正文').fill(text);
  }
  await select('wechat');
  await field('标题').fill('校友返校纪实');
  await field('正文').fill('开放日现场。');
  await field('摄制署名').fill('学生记者团');
  await field('话题').fill('校园开放日');
  const before = '开放日现场。\n\n摄制｜学生记者团';
  assert.deepEqual(requests, [], '进入和编辑视频文案不读取已发稿');

  await open.click();
  await page.getByRole('button', { name: new RegExp(item.title) }).click();
  const append = button(page, '追加到文案');
  await append.waitFor();
  const detail = ['GET', endpoint + '/' + item.id, '11'];
  assert.deepEqual(requests, [['GET', endpoint, '11'], detail]);
  assert.equal(await page.locator('.ve-publication textarea[aria-label="正文"]').inputValue(), before);
  await append.click();
  await append.waitFor({ state: 'hidden' });
  assert.equal(await field('正文').inputValue(), before + '\n\n' + fullText);
  assert.equal(await field('标题').inputValue(), '校友返校纪实');
  assert.equal(await field('摄制署名').inputValue(), '学生记者团');
  assert.equal(await field('话题').inputValue(), '校园开放日');
  await panel.getByText('文案出处（1）', { exact: true }).click();
  const reference = panel.locator('li').filter({ hasText: item.title });
  const description = await reference.locator('small').innerText();
  for (const part of [item.title, '抖音', item.publishedOn, item.url]) assert.ok(description.includes(part), part);
  assert.equal(await reference.locator('p').textContent(), fullText);
  for (const [platform, text] of Object.entries(others)) {
    await select(platform);
    assert.equal(await field('正文').inputValue(), text);
    assert.equal(await panel.getByText(/文案出处（/).count(), 0);
  }
  assert.deepEqual(requests, [['GET', endpoint, '11'], detail, detail], '追加前再核对一次已发版本');
}

async function cloudDuringAppend(page) {
  const origin = new URL(page.url()).origin;
  const project = '/api/video-projects/42';
  const cloud = Promise.withResolvers(), recheck = Promise.withResolvers();
  const draft = {
    title: '返校日纪实', body: '实验室向校友开放。', topics: '#校友 #开放日',
    references: [{ kind: 'manuscript', text: '实验室向校友开放。', sourceTitle: '现场采访' }],
  };
  const writes = [];
  await page.route(url => url.origin === origin && url.pathname.startsWith(project), async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === project && request.method() === 'GET') {
      return route.fulfill({ json: { project: { id: '42', version: 1 }, renderHistory: { jobs: [], nextBeforeId: null } } });
    }
    if (path === project + '/publications' && request.method() === 'GET') {
      await cloud.promise;
      return route.fulfill({ json: { items: [{ platform: 'wechat', revision: 7, draft }] } });
    }
    if (path === project + '/publications/wechat' && request.method() === 'PUT') {
      const data = request.postDataJSON();
      writes.push(data);
      return route.fulfill({ json: { item: { platform: 'wechat', revision: 8, draft: data.draft } } });
    }
    return route.fallback();
  });
  await publishedLibrary(page, recheck.promise);
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const append = button(page, '追加到文案');
  try {
    await page.locator('.ve-save-status.is-saved').waitFor();
    // Keep slow picker interactions from consuming the cloud GET deadline while we hold its response.
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await button(page, '发布文案').click();
    await panel.getByText('正在读取云端文案…').waitFor();
    await button(panel, '参考已发稿').click();
    await page.getByRole('button', { name: new RegExp(item.title) }).click();
    await page.getByRole('checkbox', { name: paragraph, exact: true }).check();
    await Promise.all([
      page.waitForRequest(origin + endpoint + '/' + item.id),
      append.click(),
    ]);
    await page.clock.resume();
    cloud.resolve();
    await page.waitForFunction(body => document.querySelector('.ve-publication textarea[aria-label="正文"]')?.value === body, draft.body);
    assert.deepEqual(writes, [], '仅读取云稿不应触发回写');
  } finally {
    cloud.resolve();
    recheck.resolve();
  }
  await append.waitFor({ state: 'hidden' });
  const expected = { ...draft, body: draft.body + '\n\n' + paragraph, references: [
    ...draft.references, { kind: 'manuscript', text: paragraph, sourceTitle: item.title, sourceUrl: item.url,
      sourceVersion: '已发稿 · 抖音 · ' + item.publishedOn },
  ] };
  for (const [label, value] of [['标题', expected.title], ['正文', expected.body], ['话题', expected.topics]]) {
    assert.equal(await panel.getByRole('textbox', { name: label, exact: true }).inputValue(), value, label);
  }
  await panel.getByText('文案出处（2）', { exact: true }).waitFor();
  await panel.getByText('文案已同步到云端').waitFor();
  assert.deepEqual(writes, [{ expectedRevision: 7, draft: expected }]);
}

async function recordingLibrary(page) {
  const origin = new URL(page.url()).origin;
  const saved = [], reads = [];
  await page.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === endpoint && request.method() === 'POST') {
      const record = { ...request.postDataJSON(), id: saved.length + 51 };
      saved.push(record);
      return route.fulfill({ status: 201, json: record });
    }
    if (request.method() !== 'GET') return route.abort();
    if (path === endpoint) return route.fulfill({ json: { items: saved, hasMore: false } });
    const record = saved.find(row => path === endpoint + '/' + row.id);
    if (!record) return route.abort();
    reads.push(record.id);
    return route.fulfill({ json: record });
  });
  return { saved, reads };
}

async function collectCurrent(page, url) {
  await button(page, '收录本稿').click();
  if (url) await page.getByLabel(/原文链接（可选）/).fill(url);
  await button(page, '收录到工作空间').click();
  await button(page, '确认收录').click();
  await page.getByText('用这篇写其他平台').waitFor();
  return page.getByRole('dialog', { name: '已收录到工作空间' });
}

async function betweenVideoPlatforms(page) {
  const { saved, reads } = await recordingLibrary(page);
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const platform = panel.getByRole('combobox', { name: '发布平台' });
  const field = name => panel.getByRole('textbox', { name, exact: true });
  const review = page.getByRole('dialog', { name: '取用已发稿' });
  const opening = '你还记得第一台样机吗？', note = '重返母校的第一站';
  await button(page, '发布文案').click();
  await platform.selectOption('xiaohongshu');
  await field('标题').fill('返校攻略');
  await field('正文').fill(note);
  await field('话题').fill('校友日');
  await platform.selectOption('douyin');
  await field('标题').fill(item.title);
  await field('正文').fill(opening + '\n\n' + paragraph);
  await platform.selectOption('wechat');
  await field('正文').fill(fullText);
  const historyLength = await page.evaluate(() => history.length);
  await button(panel, '参考已发稿').click();
  const first = await collectCurrent(page);
  assert.equal(await button(first, '视频号').count(), 0);
  await button(first, '抖音').click();
  await review.getByRole('checkbox', { name: item.excerpt, exact: true }).check();
  await review.getByText('视频号 → 抖音').waitFor();
  // Change the source before applying. Closing this picker must not dismiss the next ID.
  await button(review, '返回').click();
  const second = await collectCurrent(page, item.url);
  assert.equal(await button(second, '抖音').count(), 0);
  await button(second, '小红书视频').click();
  await review.getByText('抖音 → 小红书视频').waitFor();
  await review.getByRole('checkbox', { name: opening, exact: true }).waitFor();
  await review.getByRole('checkbox', { name: paragraph, exact: true }).check();
  assert.deepEqual(saved.map(record => record.platform), ['wechat_video', 'douyin']);
  assert.deepEqual(reads, [51, 52]);
  await button(review, '追加到文案').click();
  await review.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => history.length), historyLength);
  async function verifyDrafts() {
    assert.equal(await platform.inputValue(), 'xiaohongshu');
    assert.equal(await field('标题').inputValue(), '返校攻略');
    assert.equal(await field('正文').inputValue(), note + '\n\n' + paragraph);
    assert.equal(await field('话题').inputValue(), '校友日');
    await panel.getByText('文案出处（1）', { exact: true }).click();
    const reference = panel.locator('li').filter({ hasText: item.title });
    assert.equal(await reference.locator('p').textContent(), paragraph);
    const description = await reference.locator('small').innerText();
    for (const part of [item.title, '已发稿 · 抖音', item.url]) assert.ok(description.includes(part), part);
    for (const [key, body] of [['douyin', opening + '\n\n' + paragraph], ['wechat', fullText]]) {
      await platform.selectOption(key);
      assert.equal(await field('正文').inputValue(), body);
      assert.equal(await panel.getByText(/文案出处（/).count(), 0);
    }
  }
  await verifyDrafts();
  await page.reload();
  await button(page, '发布文案').click();
  await platform.selectOption('xiaohongshu');
  await verifyDrafts();
  assert.deepEqual(reads, [51, 52, 52], '仅在取用前复核新稿，恢复时不重放');

  await button(panel, '参考已发稿').click();
  const targets = await collectCurrent(page);
  await button(targets, '微博').click();
  await review.getByRole('checkbox', { name: paragraph, exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/function/weibo');
  assert.equal(reads.at(-1), 53, '图文平台继续通过编辑台接收新稿');
}

async function cancelLoadingTransfer(page, check) {
  const { reads } = await recordingLibrary(page);
  const origin = new URL(page.url()).origin;
  const load = Promise.withResolvers();
  await page.route(url => url.origin === origin && /\/bundle\.video-publication\.[^/]+\.js$/.test(url.pathname),
    async route => { await load.promise; await route.fallback(); });
  await page.getByRole('textbox', { name: '笔记标题', exact: true }).fill('开放日现场');
  await page.getByRole('textbox', { name: '笔记正文', exact: true }).fill(fullText);
  await button(page, '参考已发稿').click();
  const targets = await collectCurrent(page);
  await check('collected', 'materials', 'writer', { restart: true });
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  try {
    await button(targets, '抖音').click();
    await panel.getByText('正在打开发布文案…').waitFor();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
  } finally { load.resolve(); }
  await page.getByRole('button', { name: /切换编辑类型/ }).click();
  await page.getByRole('menuitem', { name: '视频号', exact: true }).click();
  await button(panel, '参考已发稿').waitFor();
  await check('reopened', 'video', 'video-editor');
  assert.deepEqual(reads, [], '取消加载后不应再读取原稿');
  assert.equal(await page.getByRole('dialog', { name: '取用已发稿' }).count(), 0);
  assert.equal(await panel.getByRole('combobox', { name: '发布平台' }).inputValue(), 'wechat');
  assert.equal(await panel.getByRole('textbox', { name: '正文', exact: true }).inputValue(), '');
}

runCases([
  { name: 'video-published-between-platforms', route: 'video', seed: {}, run: betweenVideoPlatforms },
  { name: 'video-published-cancel-loading', route: 'xiaohongshu', seed: {}, run: cancelLoadingTransfer },
  { name: 'video-published-reference', route: 'video', seed: {}, run },
  { name: 'video-published-cloud', route: 'video', run: cloudDuringAppend, seed: {
    'mamage_video_editor_project_v2:7:11': { name: '返校日', clips: [], serverProjectId: '42', cloudVersion: 1, cloudSynced: true },
  } },
])
  .catch(error => { console.error(error); process.exitCode = 1; });
