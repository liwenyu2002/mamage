// AI 生成期间手改草稿：结果不得静默覆盖，应进入「待采用」，可选择采用或保留修改。
// 先运行 test-news-gallery-browser.cjs 生成共享的 gallery-dist 产物。
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, output } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(__dirname, '../../server/package.json'))('playwright');

async function compareXhsPages(page, origin, button) {
  // Restore a pending sibling result in the news writer, with no body outside the pages.
  const key = 'mamage.aiNewsWriter.draft.v2:900003:900003:press_release';
  const photos = [51, 52].map(id => ({ id, url: `/comparison-source/${id}` }));
  const generatedPhoto = { id: 51, url: '/comparison-ai-source' };
  let generatedReads = 0;
  await page.route(origin + generatedPhoto.url, route => { generatedReads++; return route.abort(); });
  const card = { kind: 'card', id: 'cover', theme: 'paper', title: '开放日指南', body: '上午九点集合', photoIds: [] };
  const poster = { kind: 'local', id: 'private-id', name: '未发布的海报.png', mime: 'image/png', size: 100 };
  for (const pages of [
    [card, { ...card, id: 'next', title: '', body: '报告厅见', photoIds: [51, 52] }, { kind: 'photo', photoId: 51 }],
    [poster],
  ]) {
    const localOnly = pages[0] === poster;
    const current = { title: '', markdownText: '', manual: true, photos: localOnly ? [] : photos,
      extra: { plainBody: true, xhsPages: pages, deliveryPhotoIds: localOnly ? [] : [51, 52] } };
    const pending = { jobId: 102, title: '生成标题', cleaned: '生成正文',
      result: { photos: [generatedPhoto], extra: { plainBody: true, deliveryPhotoIds: [51] } } };
    await page.evaluate(({ key, current, pending }) => localStorage.setItem(key, JSON.stringify({
      activeChannelKey: 'xiaohongshu', selectedChannels: ['press_release', 'xiaohongshu'],
      channelContent: { xiaohongshu: current }, pendingResults: { xiaohongshu: pending },
    })), { key, current, pending });
    await page.goto(origin + '/?fixture=usability&channel=news');
    await button('查看生成稿').click();
    const dialog = page.getByRole('dialog', { name: '对照生成稿' });
    const before = dialog.getByRole('region', { name: '当前稿', exact: true });
    const after = dialog.getByRole('region', { name: '生成稿', exact: true });
    await before.getByText(`配图（${pages.length} 张）`, { exact: true }).waitFor();
    assert.equal(await before.locator('ol li').count(), pages.length);
    if (localOnly) {
      assert.match(await before.innerText(), /本机图片 · 采用后移除/);
      assert.doesNotMatch(await dialog.innerHTML(), /未发布的海报|private-id/);
    } else {
      assert.match(await before.innerText(), /开放日指南\s+上午九点集合/);
      assert.match(await before.innerText(), /报告厅见/);
      assert.equal(await before.locator('li').filter({ hasText: '图库照片 #51' }).count(), 1);
      assert.doesNotMatch(await before.innerText(), /图库照片 #52/);
    }
    assert.match(await after.innerText(), /生成正文/);
    assert.match(await after.innerText(), localOnly ? /图库照片 #51 · 新增/ : /图库照片 #51 · 原在第 3 张/);
    // The modal shell can use a decorative glass canvas. Both manuscripts
    // must still render as text only, with no linked or fetched media.
    assert.equal(await dialog.locator('img, a, iframe, [src]').count(), 0);
    assert.equal(await before.or(after).locator('canvas').count(), 0);
    await button('关闭对照').click();
    assert.equal(generatedReads, 0);
    await button('保留我的修改').click();
    await page.waitForFunction(key => !JSON.parse(localStorage.getItem(key)).pendingResults?.xiaohongshu, key);
    assert.deepEqual(await page.evaluate(key =>
      JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu.extra.xhsPages, key), pages);
  }
}

(async () => {
  const server = createServer({ syntheticImages: true, distDirectory: path.join(output, 'gallery-dist') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 960 }, isMobile: width === 390, hasTouch: width === 390 });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await page.goto(`${origin}/?channel=wechat`);
      const button = name => page.getByRole('button', { name, exact: true });
      const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
      const pending = page.getByRole('status').filter({ hasText: 'AI 生成结果待采用' });
      const editDuringGeneration = async text => {
        await button('后台生成中').waitFor();
        await title.selectText();
        await page.keyboard.insertText(text);
        await pending.waitFor();
        assert.equal(await title.innerText(), text, `${width}: 结果不得覆盖生成期间的手改`);
      };

      const expand = button('补充材料 / 重新生成');
      await expand.click();
      await button('重新生成').click();
      await editDuringGeneration('生成期间手改标题');
      await pending.getByRole('button', { name: '保留我的修改', exact: true }).click();
      await pending.waitFor({ state: 'detached' });
      assert.equal(await title.innerText(), '生成期间手改标题', `${width}: 保留修改后标题不变`);

      // 已有完成的批次，再次生成需要确认发起新任务。
      if (await expand.isVisible()) await expand.click();
      await Promise.all([
        page.waitForEvent('dialog').then(async dialog => {
          assert.equal(dialog.type(), 'confirm');
          assert.match(dialog.message(), /确认发起新的 AI 任务/);
          await dialog.accept();
        }),
        button('重新生成').click(),
      ]);
      await editDuringGeneration('第二次手改');
      await pending.getByRole('button', { name: '采用生成结果', exact: true }).click();
      await pending.waitFor({ state: 'detached' });
      assert.equal(await title.innerText(), '学生分享实践项目 师生交流推进思路', `${width}: 采用后应换成生成结果标题`);
      await compareXhsPages(page, origin, button);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(JSON.stringify({ passed: true }));
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
