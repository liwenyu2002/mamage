const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, root, output } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

const selectedIds = Array.from({ length: 8 }, (_, index) => 9201 + index);
const draftKey = 'mamage.aiNewsWriter.draft.v2:900008:900003';

async function main() {
  const server = createServer({ syntheticImages: true, distDirectory: path.join(output, 'gallery-dist') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 960 }, isMobile: width === 390, hasTouch: width === 390 });
      try {
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await page.goto(`${origin}/?channel=wechat&user=900008`);
        await page.getByRole('button', { name: '添加活动照片', exact: true }).click();
        const picker = page.getByRole('dialog', { name: '选择活动照片' });
        await picker.getByRole('button', { name: /学生实践交流/ }).click();
        // 相册按新到旧分页，最早两张在下一页。
        await picker.getByRole('button', { name: '加载更多', exact: true }).click();
        for (const id of selectedIds) await picker.getByRole('button', { name: `选择照片 ${id}`, exact: true }).click();
        await picker.getByRole('button', { name: '使用所选照片', exact: true }).click();
        await page.getByRole('textbox', { name: '详细信息补充', exact: true }).fill('学校在报告厅举行学生实践交流，同学展示项目，教师现场点评。请保留全部配图。');
        await page.getByRole('button', { name: '生成初稿', exact: true }).click();
        const editor = page.locator('.news-edit-document');
        await editor.waitFor();
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.batchStatus === 'succeeded', draftKey);
        const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key))
          .channelContent.wechat_article.photos.map(photo => ({ id: photo.id, path: new URL(photo.url, location.href).pathname })), draftKey);
        assert.deepEqual(saved.map(photo => photo.id), selectedIds, `${width}: 生成稿应完整保留选图和顺序`);
        const expected = saved.map(photo => photo.path);
        const imagePaths = () => editor.locator('.news-edit-photo img').evaluateAll(images => images.map(img => new URL(img.src).pathname));
        assert.deepEqual(await imagePaths(), expected, `${width}: 编辑器应展示全部所选配图`);
        await page.reload();
        await editor.waitFor();
        const restored = await imagePaths();
        assert.deepEqual(restored, expected, `${width}: 刷新后配图及顺序应保留`);
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ width, selected: selectedIds.length, generated: saved.length, afterReload: restored.length }));
      } finally { await context.close(); }
    }
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
