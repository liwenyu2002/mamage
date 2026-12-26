const assert = require('node:assert/strict');
const { openObservationFixture } = require('./fixtures/wechat-observation.cjs');

async function main() {
  const { base, browser, close } = await openObservationFixture('news-usability');
  try {
    for (const width of [1440, 1050, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      try {
        const page = await context.newPage(), errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(() => { if (window !== window.top || sessionStorage.getItem('insights-seeded')) return;
          sessionStorage.setItem('insights-seeded', '1'); localStorage.setItem('mamage.aiNewsWriter.draft.v2:900003:900003', JSON.stringify({
          channelContent: { wechat_article: { title: '测试文章', markdownText: '# 测试文章\n\n这是可以继续编辑的内容。', photos: [],
            extra: { reviewNotes: ['确认活动日期', '补充活动地点'] }, references: [{ id: 771, revisionId: 1, title: '校园交流范例' }], sourceJobId: 10 } },
          activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
          formValues: { sourceMaterial: '测试材料', monitorReferences: [{ id: 999, revisionId: 3, title: '后来改选的文章' }] },
        })); });
        await page.goto(`${base}/?channel=wechat`);
        const sidebar = page.getByRole('complementary', { name: 'AI 建议补充' });
        await sidebar.getByText('确认活动日期').waitFor();
        assert.equal(await sidebar.getByText('补充活动地点').count(), 1);
        assert.equal(await sidebar.getByText('后来改选的文章').count(), 0, 'a later selection is not attributed to the existing draft');
        await sidebar.getByRole('button', { name: '校园交流范例' }).click();
        const reference = page.getByRole('complementary', { name: '参考文章' });
        await reference.getByText('测试公众号').waitFor();
        const iframe = reference.locator('iframe');
        assert.equal(await iframe.getAttribute('sandbox'), '');
        await iframe.contentFrame().getByText('这是一篇参考推文的原文。').waitFor();
        assert.equal(await page.evaluate(() => Boolean(window.__unsafe)), false);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        if (width >= 1250) {
          const mainBox = await page.locator('.news-document-main').boundingBox();
          const sidebarBox = await sidebar.boundingBox(), refBox = await reference.boundingBox();
          assert.ok(mainBox.x + mainBox.width <= sidebarBox.x + 1 && sidebarBox.x + sidebarBox.width <= refBox.x + 1,
            'desktop reference panel must be a separate right column');
        }
        await reference.getByRole('button', { name: '关闭参考文章' }).click();
        assert.equal(await reference.count(), 0);
        assert.ok(await page.getByRole('textbox', { name: '正文段落 1', exact: true }).isVisible());
        await page.reload();
        await sidebar.getByRole('button', { name: '校园交流范例' }).waitFor();
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ width, sidebar: true, recordedReference: true, safePreview: true }));
      } finally { await context.close(); }
    }
    const old = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await old.addInitScript(() => { if (window !== window.top) return; localStorage.setItem('mamage.aiNewsWriter.draft.v2:900003:900003', JSON.stringify({
        channelContent: { wechat_article: { title: '旧稿', markdownText: '# 旧稿\n\n旧正文', photos: [], extra: {} } },
        activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
        formValues: { monitorReferences: [{ id: 771, revisionId: 1, title: '校园交流范例' }] },
      })); });
      await old.goto(`${base}/?channel=wechat`);
      const sidebar = old.getByRole('complementary', { name: 'AI 建议补充' });
      await sidebar.getByText('此稿未记录参考文章').waitFor();
      assert.equal(await sidebar.getByRole('button', { name: '校园交流范例' }).count(), 0);
    } finally { await old.close(); }
    const noMatch = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await noMatch.addInitScript(() => { if (window !== window.top) return; localStorage.setItem('mamage.aiNewsWriter.draft.v2:900003:900003', JSON.stringify({
        channelContent: { wechat_article: { title: '无参考稿', markdownText: '# 无参考稿\n\n正文', photos: [], extra: {}, references: [], referenceStatus: 'no_match' } },
        activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'], formValues: {},
      })); });
      await noMatch.goto(`${base}/?channel=wechat`);
      const references = noMatch.getByRole('region', { name: '文本参考' });
      await references.getByText('暂未匹配到合适的参考文章').waitFor();
      assert.equal((await references.innerText()).includes('0'), false);
    } finally { await noMatch.close(); }
    const recover = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await recover.addInitScript(() => { if (window !== window.top) return; localStorage.setItem('mamage.aiNewsWriter.draft.v2:900003:900003', JSON.stringify({
        channelContent: { wechat_article: { title: '旧稿', markdownText: '# 旧稿\n\n旧正文', photos: [], extra: {}, sourceJobId: 777 } },
        activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'], formValues: {},
      })); });
      await recover.goto(`${base}/?channel=wechat`);
      await recover.getByRole('complementary', { name: 'AI 建议补充' }).getByRole('button', { name: '校园交流范例' }).waitFor();
    } finally { await recover.close(); }
    for (const width of [1440, 390]) await verifyUnavailableReferences(browser, base, width);
  } finally { await close(); }
}
async function verifyUnavailableReferences(browser, base, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    const page = await context.newPage();
    const key = 'mamage.aiNewsWriter.draft.v2:900003:900003';
    await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({
      activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
      formValues: { monitorReferences: [
        { id: 772, revisionId: 1, title: '原已选参考' },
        { id: 773, revisionId: 1, title: '已移出列表的参考' },
      ] },
    })), key);
    await page.goto(`${base}/?channel=wechat`);
    const trigger = page.getByRole('button', { name: '选择参考文章', exact: true });
    await trigger.getByText('原已选参考、已移出列表的参考').waitFor();
    // Simulate the same selected reference entering a new, unfinished revision.
    await page.evaluate(() => {
      const load = window.fetch;
      window.fetch = (input, options) => {
        if (new URL(typeof input === 'string' ? input : input.url, location.origin).pathname === '/api/wechat-monitor/articles/772') {
          return Promise.resolve(new Response(JSON.stringify({ id: 772, revisionId: 2, analysisState: 'pending' }),
            { headers: { 'Content-Type': 'application/json' } }));
        }
        if (new URL(typeof input === 'string' ? input : input.url, location.origin).pathname === '/api/wechat-monitor/articles/773') {
          return Promise.resolve(new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
        }
        return load(input, options);
      };
    });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '选择参考文章' });
    const stale = dialog.getByRole('checkbox', { name: /未分析的范例/ });
    const missing = dialog.getByRole('checkbox', { name: /已移出列表的参考/ });
    await stale.waitFor();
    await missing.waitFor();
    await dialog.getByRole('button', { name: '使用参考', exact: true }).click();
    await dialog.getByRole('alert').getByText('所选文章尚未完成分析，请选择已分析的文章', { exact: true }).waitFor();
    assert.ok(await stale.isChecked());
    await stale.uncheck();
    assert.ok(await stale.isDisabled(), 'an unready reference can be removed but cannot be added again');
    await missing.click();
    await missing.waitFor({ state: 'detached' });
    await dialog.getByRole('checkbox', { name: /校园交流范例/ }).check();
    await dialog.getByRole('button', { name: '使用参考', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.formValues?.monitorReferences?.map(item => item.id).join() === '771', key);
    console.log(JSON.stringify({ width, unavailableReferencesRemovable: true }));
  } finally { await context.close(); }
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
