const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const { fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const publications = '/api/ai/news/publications';
const item = { id: 31, platform: 'wechat_article', title: '河畔自然课堂', publishedOn: '2026-03-15',
  url: 'https://example.test/river', canRemove: false, excerpt: '同学们重访河岸。' };
const paragraphs = ['同学们重访河岸，记录候鸟的变化。', '去年的报名方式。', '观测记录：2 < 3，**保留原样**。'];
const archive = { id: 42, name: '手工排版稿', title: '本周观察', digest: '活动简报', revision: 1,
  doc: [{ uid: 'opening', kind: 'para', html: '<strong>现场记录</strong>' },
    { uid: 'tail', kind: 'para', html: '初稿结尾。' }] };
const activeKey = 'mamage.wechat.workflow.v1:7:11:active-article';
const contentPrefix = 'mamage.aiNewsWriter.draft.v2:7:11:article:';
const old = { activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
  channelContent: { wechat_article: { title: '上周观察', markdownText: '上周已写好的正文。', manual: true } } };

test('已发稿可作新稿材料，排版追加只复制正文，撤销、重做和重开本机稿后可核对出处', async t => {
  const { base, browser, close } = await openOfflineWeb(chromium, process.argv[2] || fixtureDist('MAMAGE_STUDIO_DIST'));
  t.after(close);
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [], reads = [], writes = [], sourceChunks = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ activeKey, contentPrefix, old }) => {
    localStorage.setItem('mamage_jwt_token', 'offline-wechat-editor');
    if (localStorage.getItem(activeKey)) return;
    localStorage.setItem(activeKey, JSON.stringify('previous'));
    localStorage.setItem(contentPrefix + 'previous', JSON.stringify(old));
  }, { activeKey, contentPrefix, old });
  await page.route('**/*', route => {
    const request = route.request(), { origin, pathname } = new URL(request.url());
    if (origin !== base || request.resourceType() === 'image') return route.abort();
    if (pathname.includes('bundle.wechat-publication-sources.') && pathname.endsWith('.js')) sourceChunks.push(pathname);
    if (!pathname.startsWith('/api/')) return route.continue();
    if (request.method() !== 'GET') {
      writes.push(pathname);
      return route.abort();
    }
    const reply = json => route.fulfill({ json });
    if (pathname === '/api/users/me') return reply({ id: 7, name: '编辑', activeUnitId: 11, permissions: ['ai.generate'] });
    if (pathname === '/api/workspaces') return reply({ enabled: true, activeUnitId: 11, units: [{ id: 11, name: '校报' }] });
    if (pathname === '/api/ai/news/capabilities') return reply({ generationAvailable: false, channels: [{ key: 'wechat_article' }] });
    if (pathname === '/api/wechat-compositions') return reply({ items: [archive] });
    if (pathname === '/api/wechat-compositions/42') return reply(archive);
    if (pathname.startsWith(publications)) {
      reads.push([pathname, request.headers()['x-mamage-unit-id']]);
      if (pathname === publications) return reply({ items: [item], hasMore: false });
      if (pathname === publications + '/31') return reply({ ...item, body: paragraphs.join('\n\n') });
    }
    return reply({ items: [], list: [], total: 0 });
  });
  await page.goto(base + '/function/wechat-composer');
  await button(page, '新建推文').click();
  const create = page.getByRole('dialog', { name: '新建推文', exact: true });
  await create.waitFor();
  assert.deepEqual(reads, []);
  const library = page.getByRole('dialog', { name: '参考已发稿', exact: true });
  const source = library.getByRole('button', { name: /河畔自然课堂/ });
  await button(create, '参考已发稿').click();
  await source.click();
  await button(page, '加入写作材料').click();
  const material = page.locator('#news-source-material');
  await material.waitFor();
  assert.ok((await material.inputValue()).includes(paragraphs.join('\n\n')));
  assert.equal(await create.isVisible(), false);
  const read = key => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  const id = await read(activeKey);
  assert.ok(id && id !== 'previous');
  await button(page, '回到草稿库').click();
  await page.getByTitle('打开「手工排版稿」').click();
  assert.deepEqual(await read(contentPrefix + 'previous'), old);
  const draft = await read(contentPrefix + id);
  assert.ok(draft.formValues.sourceMaterial.includes(paragraphs[0]));
  assert.ok(!draft.channelContent?.wechat_article?.markdownText);

  const canvas = page.locator('.wxc-canvas-region');
  const lines = canvas.locator('.cve-para');
  const sources = button(page, '已发稿出处（1）');
  const dialog = page.getByRole('dialog', { name: '已发稿出处', exact: true });
  async function checkSource() {
    await sources.click();
    const link = dialog.getByRole('link');
    assert.equal(await link.getAttribute('href'), item.url);
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    const text = await dialog.innerText();
    for (const part of [item.title, '公众号', item.publishedOn, item.url, paragraphs[0], paragraphs[2]]) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.includes(paragraphs[1]));
    await button(dialog, '关闭').click();
  }
  const before = ['现场记录', '手改后的结尾。{{待填时间}}PHOTO:17'];
  await lines.last().fill(before[1]);
  assert.equal(await sources.count(), 0);
  await button(page, '参考已发稿').click();
  await button(page, '收录本稿').click();
  assert.equal(await page.getByLabel('原稿标题').inputValue(), archive.title);
  assert.equal(await page.getByLabel('已发正文').inputValue(), '现场记录\n\n手改后的结尾。');
  await button(page.getByRole('dialog', { name: '核对已发版本' }), '返回').click();
  await source.click();
  for (const index of [0, 2]) await page.getByRole('checkbox', { name: paragraphs[index], exact: true }).check();
  assert.deepEqual(await lines.allTextContents(), before);
  assert.deepEqual(sourceChunks, [], '首次追加前不加载出处组件');
  await button(page, '追加到正文末尾').click();
  await lines.nth(3).waitFor();
  assert.deepEqual(await lines.allTextContents(), [...before, paragraphs[0], paragraphs[2]]);
  assert.equal(await canvas.locator('.cve-para strong').textContent(), before[0]);
  assert.equal(await page.locator('#wxc-title-input').inputValue(), archive.title);
  assert.equal(await page.locator('#wxc-digest-input').inputValue(), archive.digest);
  const readCount = reads.length;
  await checkSource();
  assert.equal(sourceChunks.length, 1);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedMarkdown = text; } } });
  });
  await button(page, '更多').click();
  await page.getByRole('menuitem', { name: '复制 Markdown' }).click();
  const markdown = await page.evaluate(() => window.copiedMarkdown);
  assert.ok(markdown.includes(paragraphs[0]));
  for (const part of [item.title, item.publishedOn, item.url, paragraphs[1]]) assert.ok(!markdown.includes(part), part);
  await button(page, '撤销').click();
  assert.deepEqual(await lines.allTextContents(), before);
  assert.equal(await sources.count(), 0);
  await button(page, '重做').click();
  await sources.waitFor();
  await lines.nth(2).fill('这次重访河岸时，学生们再次记录候鸟。');
  await lines.nth(2).press('Tab');
  await page.reload();
  await button(page, '继续手动草稿').click();
  await lines.nth(3).waitFor();
  assert.deepEqual(await lines.allTextContents(), [...before, '这次重访河岸时，学生们再次记录候鸟。', paragraphs[2]]);
  await checkSource();
  assert.equal(reads.length, readCount, '核对本机出处不重新读取已发稿库');
  assert.ok(reads.some(([path]) => path === publications + '/31'));
  assert.ok(reads.every(([, workspace]) => workspace === '11'));
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});
