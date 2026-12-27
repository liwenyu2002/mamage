// node apps/web/scripts/test-studio-publication-cycle-browser.cjs [dist]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const endpoint = '/api/ai/news/publications', id = 41, detail = endpoint + '/' + id;
const key = 'mamage.aiNewsWriter.draft.v2:7:11:';
const title = '校园观鸟笔记', body = '清晨六点，大家在湖边集合。';
const selected = '同学们用望远镜记录了三种候鸟。';
const published = {
  platform: 'xiaohongshu', title: '校园观鸟第一课', publishedOn: '2026-05-18',
  url: 'https://xhslink.com/o/Abc', body: [body, selected, '#校园观察'].join('\n\n'),
};
const material = '下次活动改在北岸集合。';
const pending = '周末观鸟报名即将开始。';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const seed = {
  [key + 'xiaohongshu']: {
    activeChannelKey: 'xiaohongshu', selectedChannels: ['xiaohongshu'],
    formValues: { sourceMaterial: '内部采访提纲，未发表。' },
    channelContent: { xiaohongshu: { manual: true, title, markdownText: body,
      extra: { plainBody: true, hashtags: ['校园观察'], deliveryPhotoIds: [17, 26] } } },
  },
  [key + 'weibo']: {
    activeChannelKey: 'weibo', selectedChannels: ['weibo'], formValues: { sourceMaterial: material },
    channelContent: { weibo: { manual: true, markdownText: pending, extra: { plainBody: true } } },
  },
};

async function run(p, check) {
  const origin = new URL(p.url()).origin, calls = [];
  let record, submitted;
  await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    const method = req.method();
    calls.push([method, path, req.headers()['x-mamage-unit-id']]);
    if (method === 'POST' && path === endpoint && !record) {
      submitted = req.postDataJSON();
      record = { ...submitted, id, canRemove: true, excerpt: submitted.body.replace(/\s+/g, ' ') };
      return route.fulfill({ status: 201, json: record });
    }
    if (method === 'GET' && path === endpoint) {
      const items = record ? [{ ...record, body: undefined }] : [];
      return route.fulfill({ json: { items, hasMore: false } });
    }
    if (method === 'GET' && path === detail && record) return route.fulfill({ json: record });
    if (method === 'DELETE' && path === detail && record) {
      record = null;
      return route.fulfill({ json: { ok: true } });
    }
    return route.abort();
  });
  const list = ['GET', endpoint, '11'], read = ['GET', detail, '11'];
  const expectCalls = (...expected) => assert.deepEqual(calls.splice(0), expected);
  const open = p.locator('.news-page-header button[aria-label="参考已发稿"]');
  const dialog = p.getByRole('dialog');
  const choice = dialog.getByRole('button', { name: new RegExp(published.title) });
  const empty = dialog.getByText('这里还没有收录的稿件');
  const original = p.getByRole('textbox', { name: '笔记正文', exact: true });
  assert.equal(await original.inputValue(), body);
  await check('entry', 'materials', 'writer');
  expectCalls();
  await open.click();
  await empty.waitFor();
  await button(dialog, '收录本稿').click();
  await dialog.getByText(/请核对平台上最终发布的内容/).waitFor();
  assert.equal(await dialog.getByLabel('发布平台').inputValue(), published.platform);
  assert.equal(await dialog.getByLabel('原稿标题').inputValue(), title);
  assert.equal(await dialog.getByLabel('已发正文').inputValue(), body + '\n\n#校园观察');
  await dialog.getByLabel('原稿标题').fill(published.title);
  await dialog.getByLabel('已发正文').fill(published.body);
  await dialog.getByLabel('发布日期').fill(published.publishedOn);
  await dialog.getByLabel('原文链接').fill(published.url + '?share_from=copy');
  await button(dialog, '收录到工作空间').click();
  await dialog.getByText(/当前工作空间的编辑可以查看和摘用/).waitFor();
  assert.equal(await dialog.locator('.pr-confirm').textContent(), published.body);
  await check('review', 'materials', 'writer', { restart: true });
  expectCalls(list);
  await button(dialog, '确认收录').click();
  await dialog.getByText('用这篇写其他平台').waitFor();
  expectCalls(['POST', endpoint, '11']);
  assert.deepEqual(submitted, published, '只提交核对后的五个公开字段');
  await button(dialog, '微博').click();
  const post = p.getByRole('textbox', { name: '微博正文', exact: true });
  const source = p.locator('#news-source-material');
  const clip = p.getByRole('region', { name: '已发稿参考' });
  const credit = clip.getByText(published.title, { exact: true });
  await dialog.getByText(published.title, { exact: true }).waitFor();
  assert.equal(await post.inputValue(), pending);
  expectCalls(read);
  const inHistory = await p.evaluate(() => JSON.stringify([location.href, history.state]));
  for (const privateValue of [published.title, published.url, selected]) assert.equal(inHistory.includes(privateValue), false);
  const edit = pending;
  await dialog.getByRole('checkbox', { name: selected, exact: true }).check();
  await dialog.getByText('已选 1 段').waitFor();
  await button(dialog, '加入写作材料').click();
  await credit.click();
  expectCalls(read);
  const excerpt = published.title + '\n\n' + selected;
  async function intact() {
    assert.equal(await post.inputValue(), edit);
    assert.equal(await source.inputValue(), material + '\n\n' + excerpt);
    await clip.getByText('写作材料 · 小红书').waitFor();
    await clip.getByText('发布于 ' + published.publishedOn).waitFor();
    assert.equal(await clip.getByRole('link', { name: '查看原文' }).getAttribute('href'), published.url);
    assert.equal(await clip.locator('.news-published-text').textContent(), excerpt);
  }
  await intact();
  await open.click();
  await choice.click();
  await button(dialog, '更多').click();
  await button(dialog, '移出已发稿库').click();
  await dialog.getByText(/平台上的原文和已经摘用的内容会保留/).waitFor();
  expectCalls(list, read);
  await button(dialog, '确认移出').click();
  await empty.waitFor();
  await p.getByText('已移出已发稿库', { exact: true }).waitFor();
  expectCalls(['DELETE', detail, '11'], list);
  await button(dialog, '关闭').click();
  await intact();
  await check('removed', 'materials', 'writer', { delta: 0, restart: true });

  await p.reload();
  await credit.click();
  await intact();
  await button(clip, '移除参考').click();
  await clip.waitFor({ state: 'detached' });
  assert.equal(await source.inputValue(), material);
  assert.equal(await post.inputValue(), edit);
  await check('unlinked', 'materials', 'writer');
  const saved = await p.evaluate(k => JSON.parse(localStorage.getItem(k)), key + 'weibo');
  assert.equal(saved.formValues.sourceMaterial, material);
  assert.equal(saved.channelContent.weibo.markdownText, edit);
  assert.deepEqual(saved.publicationClips ?? [], []);
  expectCalls();
}

// A colleague has already collected the same link, with newer copy.
// The verified library version, not the current local text, must be used.
async function duplicate(p, check) {
  const record = { ...published, id, canRemove: false };
  const requests = [];
  const origin = new URL(p.url()).origin;
  await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    requests.push([req.method(), path]);
    if (req.method() === 'POST' && path === endpoint) {
      return route.fulfill({ status: 409, json: { message: '该稿件或原文链接已收录', existingId: id } });
    }
    if (req.method() !== 'GET') return route.abort();
    if (path === endpoint) return route.fulfill({ json: { items: [], hasMore: false } });
    if (path === detail) return route.fulfill({ json: record });
    return route.abort();
  });
  const dialog = p.getByRole('dialog');
  await button(p, '参考已发稿').click();
  await button(dialog, '收录本稿').click();
  await dialog.getByLabel('原文链接').fill(record.url);
  await button(dialog, '收录到工作空间').click();
  await check('review', 'materials', 'writer', { restart: true });
  const [response] = await Promise.all([
    p.waitForResponse(r => r.url() === origin + endpoint && r.request().method() === 'POST'),
    button(dialog, '确认收录').click(),
  ]);
  assert.equal(response.status(), 409);
  await button(dialog, '查看库中版本').click();
  await dialog.getByText(record.title, { exact: true }).waitFor();
  const paragraph = dialog.getByRole('checkbox', { name: selected, exact: true });
  await paragraph.check();
  await button(dialog, '用到其他平台').click();
  await button(dialog, '返回').click();
  assert.equal(await paragraph.isChecked(), true);
  await button(dialog, '用到其他平台').click();
  await button(dialog, '微博').click();
  await dialog.getByText('已选 1 段', { exact: true }).waitFor();
  assert.equal(await paragraph.isChecked(), true, '跨平台打开时保留同事选好的段落');
  const post = p.getByRole('textbox', { name: '微博正文', exact: true });
  assert.equal(await post.inputValue(), pending);
  await button(dialog, '加入写作材料').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await p.locator('#news-source-material').inputValue(), [material, published.title, selected].join('\n\n'));
  assert.equal(await post.inputValue(), pending);
  assert.deepEqual(requests, [['GET', endpoint], ['POST', endpoint], ['GET', detail], ['GET', detail], ['GET', detail]]);
  const notebook = await p.evaluate(k => JSON.parse(localStorage.getItem(k)), key + 'xiaohongshu');
  assert.equal(notebook.channelContent.xiaohongshu.markdownText, body);
}

runCases([{ name: 'publicationCycle', route: 'xiaohongshu', seed, run },
  { name: 'publicationDuplicate', route: 'xiaohongshu', seed, run: duplicate }])
  .catch(error => { console.error(error); process.exitCode = 1; });
