const assert = require('node:assert/strict');
const { openOfflineWorkbench, afterLayout } = require('./test-news-draft-setup-browser.cjs');

async function main() {
  const { base, newContext, close } = await openOfflineWorkbench('wechat-layout-loading');
  try {
    for (const width of [1440, 390]) {
      const context = await newContext({ viewport: { width, height: 900 } });
      try {
        const page = await context.newPage();
        await page.addInitScript(() => localStorage.setItem('mamage.aiNewsWriter.draft.v2:900003:900003', JSON.stringify({
          channelContent: { wechat_article: { title: '测试稿', markdownText: '# 测试稿\n\n这是一段用于测试的文字。', photos: [] } },
          activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'], formValues: { sourceMaterial: '测试材料' },
        })));
        await page.goto(base + '/?channel=wechat');
        await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
        await page.getByRole('button', { name: 'AI 排版', exact: true }).click();
        await page.getByRole('textbox', { name: '排版风格描述', exact: true }).fill('简洁校园风');
        await page.getByRole('button', { name: 'AI 自动排版', exact: true }).click();
        const status = page.getByRole('status').filter({ hasText: '正在从样式库匹配排版' });
        await status.waitFor();
        await afterLayout(page);
        const rect = await status.locator('svg').evaluate(element => {
          const box = element.getBoundingClientRect(); return { width: box.width, height: box.height };
        });
        assert.ok(rect.width > 0 && rect.height > 0 && rect.width <= 24 && rect.height <= 24,
          `width ${width}: loading icon must stay within 24px, got ${JSON.stringify(rect)}`);
        assert.ok((await status.boundingBox()).height <= 80, `width ${width}: loading status must not expand vertically`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        console.log(JSON.stringify({ width, icon: rect }));
      } finally { await context.close(); }
    }
  } finally { await close(); }
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
