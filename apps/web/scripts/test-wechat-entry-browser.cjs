const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, root } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const output = path.resolve(root, '../../.local/wechat-entry-qa');
const manualKey = 'wechat-composer-draft.v2:900003:900003';
const aiKey = `${manualKey}:ai`;
const old = { id: 401, name: '原有推文', title: '原有推文标题', draftKind: 'layout',
  doc: [{ uid: 'old-paragraph', kind: 'para', html: '原有正文不能丢失。' }], updatedAt: new Date().toISOString() };

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const config = require('../webpack.config')({}, { mode: 'development' });
  await new Promise((resolve, reject) => require('webpack')({ ...config, context: root,
    entry: './scripts/fixtures/news-usability.jsx', devtool: false,
    output: { ...config.output, path: path.join(output, 'dist') }, optimization: { splitChunks: false } }, (error, stats) =>
    error || stats.hasErrors() ? reject(error || Error(stats.toString({ all: false, errors: true }))) : resolve()));
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
  const server = createServer({ syntheticImages: true, distDirectory: path.join(output, 'dist') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 960 } }), page = await context.newPage(), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.addInitScript(old => {
          if (!sessionStorage.getItem('entry-seeded')) {
            localStorage.setItem('news-usability-fixture:900003:900003:backups', JSON.stringify([old]));
            localStorage.setItem('wechat-composer-draft', JSON.stringify({ title: '旧版未保存推文', markdown: '保留旧版未保存的正文。' }));
            sessionStorage.setItem('entry-seeded', '1');
          }
        }, old);
        await page.goto(base + '/?channel=wechat&entry=library');
        const create = page.getByRole('button', { name: '新建推文', exact: true });
        await create.waitFor();
        await page.getByTitle('打开「原有推文」', { exact: true }).click();
        assert.equal(await page.locator('#wxc-title-input').inputValue(), old.title);
        await page.getByRole('button', { name: '← 文件管理', exact: true }).click();
        await create.click();
        const chooser = page.getByRole('dialog', { name: '新建推文', exact: true });
        await chooser.waitFor();
        assert.equal(await chooser.getByRole('button', { name: 'AI 工作流', exact: true }).count(), 1);
        assert.equal(await chooser.getByRole('button', { name: '自定义编辑台', exact: true }).count(), 1);
        assert.ok(await chooser.locator('svg').evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().width <= 24)));
        await page.screenshot({ path: path.join(output, `choose-${width}.png`), fullPage: true });
        await chooser.getByRole('button', { name: '自定义编辑台', exact: true }).click();
        await page.locator('#wxc-title-input').fill('手动创建的推文');
        await page.getByRole('button', { name: '保存到文件', exact: true }).click();
        await page.getByRole('dialog', { name: '保存推文文件', exact: true }).getByRole('button', { name: '保存', exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('.wxc-dirty-dot'));
        await page.getByRole('button', { name: '← 文件管理', exact: true }).click();
        await page.getByTitle('打开「手动创建的推文」', { exact: true }).waitFor();
        const manual = { v: 4, openId: old.id, title: '自定义草稿保持', doc: old.doc, digest: '' };
        await page.evaluate(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: manualKey, value: manual });
        await create.click();
        await chooser.getByRole('button', { name: 'AI 工作流', exact: true }).click();
        await page.getByRole('button', { name: '添加活动照片', exact: true }).click();
        const picker = page.getByRole('dialog');
        await picker.getByRole('button', { name: /学生实践交流/ }).click();
        for (const id of [9201,9202]) await picker.getByRole('button', { name: '选择照片 ' + id, exact: true }).click();
        await picker.getByRole('button', { name: '使用所选照片' }).click();
        if (width === 1440) await page.getByRole('textbox', { name: '详细信息补充', exact: true }).fill('学校举行学生实践交流，学生分享项目过程，老师现场点评。');
        await page.getByRole('button', { name: '查看有效信息' }).click();
        const evidence = await page.getByRole('region', { name: '有效信息', exact: true }).innerText();
        assert.match(evidence, /相册日期 2026-10-24/);
        if (width === 1440) assert.match(evidence, /人工补充/);
        const source = page.getByRole('button', { name: '查看照片 2', exact: true });
        await source.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(output, `material-sources-${width}.png`) });
        await source.focus();
        await source.press('Enter');
        const preview = page.getByRole('dialog', { name: '照片预览' });
        await preview.waitFor();
        assert.match(await preview.locator('img').getAttribute('src'), /1682\.jpg\?original=1&fresh=1$/);
        await preview.locator('img').evaluate(image => image.decode());
        assert.equal(await preview.locator('img').getAttribute('alt'), '编辑刚核实的活动现场画面');
        const info = preview.getByRole('button', { name: '显示信息', exact: true });
        if (await info.count()) await info.click();
        assert.deepEqual(await preview.locator('.viewer-metadata-source').allInnerTexts(), ['图注 · 人工编辑', '标签 · AI 生成']);
        await page.screenshot({ path: path.join(output, `material-photo-${width}.png`) });
        await page.keyboard.press('Escape');
        await preview.waitFor({ state: 'hidden' });
        assert.ok(await source.evaluate(button => document.activeElement === button));
        await page.evaluate(() => { window.__denyMaterialSource = true; });
        await source.press('Enter');
        await preview.getByText('这张照片已移除或当前没有查看权限', { exact: true }).waitFor({timeout: 3000});
        assert.equal(await preview.locator('img').count(), 0);
        await page.keyboard.press('Escape');
        await preview.waitFor({ state: 'hidden' });
        await page.evaluate(() => { window.__denyMaterialSource = false; });
        await page.evaluate(() => { window.__reviewedPerson = '编辑重新确认的人物'; });
        await page.getByRole('button', { name: '收起有效信息' }).click();
        await page.getByRole('button', { name: '查看有效信息' }).click();
        assert.equal(await page.evaluate(() => window.__materialReviewCalls), 1);
        await page.getByRole('button', { name: '重新核对资料', exact: true }).click();
        const report = page.getByRole('region', { name: '有效信息', exact: true });
        await report.getByText('编辑重新确认的人物', { exact: true }).waitFor();
        assert.equal(await report.getByText('待复核的候选人物', { exact: true }).count(), 0);
        assert.equal(await page.evaluate(() => window.__materialReviewCalls), 2);
        if (width === 1440) assert.match(await page.getByRole('textbox', { name: '详细信息补充' }).inputValue(), /老师现场点评/);
        await page.getByRole('button', { name: '生成初稿', exact: true }).click();
        await page.getByRole('textbox', { name: '稿件标题', exact: true }).waitFor();
        if (width === 1440) {
          await page.getByRole('button', { name: '补充材料 / 重新生成' }).click();
          await page.getByRole('button', { name: '重新生成', exact: true }).click();
          const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
          await title.fill('人工修改的测试标题');
          await title.press('Tab');
          const keep = page.getByRole('button', { name: '保留我的修改' });
          await keep.waitFor();
          await page.reload();
          await keep.click();
          await page.reload();
          assert.equal(await title.innerText(), '人工修改的测试标题');
          assert.equal(await keep.count(), 0);
          await title.fill('学生分享实践项目 师生交流推进思路');
          await title.press('Tab');
        }
        await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
        const trialButton = page.getByRole('button', { name: '整篇试排', exact: true });
        const trial = page.getByRole('dialog', { name: '整篇试排', exact: true });
        await trialButton.click();
        assert.match(await trial.locator('article').innerText(), /学生分享实践项目/);
        assert.equal(await trial.locator('article img').count(), 2);
        await trial.screenshot({ path: path.join(output, 'article-trial-' + width + '.png') });
        await trial.getByRole('button', { name: '取消试排' }).click();
        assert.equal(await page.locator('#wxc-title-input').count(), 0);
        await trialButton.click();
        await trial.getByRole('button', { name: '使用此排版' }).click();
        await page.locator('#wxc-title-input').waitFor();
        assert.equal(await page.locator('#wxc-title-input').inputValue(), '学生分享实践项目 师生交流推进思路');
        if (width === 1440) {
          await page.getByRole('button', { name: '推文预览', exact: true }).click();
          const preview = page.getByRole('dialog', { name: '推文预览' });
          await preview.getByRole('button', { name: '复制效果' }).click();
          assert.equal(await preview.locator('.wx-preview-body img').count(), 2);
          await page.keyboard.press('Escape');
          await page.getByRole('button', { name: /2\s*选择样式/ }).click();
          await page.getByRole('button', { name: 'AI 排版', exact: true }).click();
          await page.getByRole('textbox', { name: '排版风格描述' }).fill('简洁的校园纪实风格');
          await page.getByRole('button', { name: 'AI 自动排版' }).click();
          await page.getByRole('button', { name: '试排 AI 结果' }).waitFor();
          await page.reload();
          await page.getByRole('button', { name: '试排 AI 结果' }).click();
          await trial.getByRole('button', { name: '当前排版' }).click();
          assert.equal(await trial.locator('article img').count(), 2);
          await trial.getByRole('button', { name: '试排效果' }).click();
          await trial.getByRole('button', { name: '使用此排版' }).click();
          await page.locator('#wxc-title-input').waitFor();
        }
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), manualKey), manual,
          'AI layout must not overwrite the independent custom-editor draft');
        const articleId = await page.evaluate(() => JSON.parse(localStorage.getItem('mamage.wechat.workflow.v1:900003:900003:active-article')));
        assert.ok(articleId);
        assert.ok(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc.length > 0, aiKey + ':article:' + articleId));
        await page.reload();
        await page.locator('#wxc-title-input').waitFor();
        const back = page.getByRole('button', { name: '回到草稿库', exact: true });
        await back.click();
        await create.click();
        await chooser.getByRole('button', { name: 'AI 工作流', exact: true }).click();
        assert.equal(await page.getByRole('textbox', { name: '详细信息补充', exact: true }).inputValue(), '');
        assert.equal(await page.getByRole('textbox', { name: '稿件标题', exact: true }).count(), 0);
        if (width === 1440) {
          await page.evaluate(() => {
            const put = Storage.prototype.setItem;
            Storage.prototype.setItem = function(key, value) {
              if (window.qaFull && key.startsWith('mamage.aiNewsWriter.draft.v2:')) throw Error('quota');
              return put.call(this, key, value);
            };
            window.qaFull = true;
          });
          const notes = page.getByRole('textbox', { name: '详细信息补充', exact: true });
          await notes.fill('尚未保存的材料');
          const download = page.waitForEvent('download');
          await page.getByRole('button', { name: '下载草稿副本' }).click();
          assert.match((await download).suggestedFilename(), /\.json$/);
          assert.match(await page.locator('.wechat-autosave').innerText(), /保存失败/);
          await page.evaluate(() => { window.qaFull = false; });
          await notes.fill('第二篇材料');
          await page.waitForFunction(() => document.querySelector('.wechat-autosave')?.textContent.includes('已自动保存'));
        }
        await back.click();
        await page.getByTitle('打开「学生分享实践项目 师生交流推进思路」', { exact: true }).click();
        assert.equal(await page.locator('#wxc-title-input').inputValue(), '学生分享实践项目 师生交流推进思路');
        await back.click();
        await create.waitFor();
        await page.getByTitle('打开「原有推文」', { exact: true }).waitFor();
        await page.getByTitle('打开「手动创建的推文」', { exact: true }).waitFor();
        await page.getByRole('button', { name: '导入本机旧草稿', exact: true }).click();
        await page.getByRole('dialog', { name: '导入本机旧草稿？', exact: true }).getByRole('button', { name: '确认导入', exact: true }).click();
        assert.equal(await page.locator('#wxc-title-input').inputValue(), '旧版未保存推文');
        assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem('wechat-composer-draft')).markdown.includes('未保存')));
        assert.deepEqual(errors, []);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        console.log(JSON.stringify({ width, originalEntry: true, customSaved: true, aiWorkflow: true,
          independentDrafts: true, reloadAndReturn: true, legacyDraftRetained: true }));
      } catch (error) {
        await page.screenshot({ path: path.join(output, `failure-${width}.png`), fullPage: true });
        console.error(JSON.stringify({ width, dialogs: await page.getByRole('dialog').allTextContents(), errors }));
        throw error;
      } finally { await context.close(); }
    }
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
