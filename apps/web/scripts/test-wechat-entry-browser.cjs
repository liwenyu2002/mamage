const assert = require('node:assert/strict');
const { openOfflineWorkbench, afterLayout } = require('./test-news-draft-setup-browser.cjs');
const { confirmNewUsage, composePinyin } = require('./test-news-editor-selection.cjs');
const manualKey = 'wechat-composer-draft.v2:900003:900003';
const aiKey = `${manualKey}:ai`;
const old = { id: 401, name: '原有推文', title: '原有推文标题', draftKind: 'layout',
  doc: [{ uid: 'old-paragraph', kind: 'para', html: '原有正文不能丢失。' }], updatedAt: new Date().toISOString() };

const backupsKey = 'news-usability-fixture:900003:900003:backups';

async function moveToFieldEnd(page) {
  // Collapse the full selection since Ctrl+Right on Linux only moves one word.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ArrowRight');
}

async function verifyFocusedSave({ base, newContext }) {
  const context = await newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const url = base + '/?channel=wechat&entry=library';
  const file = { ...old, doc: [
    { uid: 'heading', kind: 'styled', type: 'h2', blockId: 'builtin-h2-minimal', content: '河岸观察' },
    { uid: 'photo', kind: 'styled', type: 'imageCard', blockId: 'builtin-imageCard-minimal-underline',
      src: '/__news-qa/images/1681.jpg', caption: '同学们采样' },
  ] };
  const slot = (p, key) => p.locator(`[data-cve-slot="${key}"][contenteditable=true]:visible`).first();
  const open = async p => {
    await p.goto(url);
    await p.getByTitle('打开「原有推文」', { exact: true }).click();
    await slot(p, 'content').waitFor();
  };
  try {
    await page.addInitScript(({ key, file }) => localStorage.setItem(key, JSON.stringify([file])), { key: backupsKey, file });
    await open(page);
    for (const [key, index, spelling, text] of [['content', 0, 'riji', '日记'], ['caption', 1, 'ceshuiwen', '测水温']]) {
      const field = slot(page, key);
      await field.click();
      await moveToFieldEnd(page);
      await composePinyin(page, spelling, text);
      const expected = file.doc[index][key] + text;
      assert.equal(await field.innerText(), expected);
      assert.ok(await field.evaluate(element => element === document.activeElement));
      await page.keyboard.press('ControlOrMeta+s');
      await page.waitForFunction(({ key, backupsKey, index, expected }) =>
        JSON.parse(localStorage.getItem(backupsKey))[0]?.doc[index]?.[key] === expected, { key, backupsKey, index, expected });
      assert.ok(await field.evaluate(element => element === document.activeElement), '快捷保存不能打断继续输入');
    }
    const reopened = await context.newPage();
    await open(reopened);
    assert.equal(await slot(reopened, 'content').innerText(), '河岸观察日记');
    assert.equal(await slot(reopened, 'caption').innerText(), '同学们采样测水温');
  } finally { await context.close(); }
}

async function verifyPendingOpens({ base, newContext }) {
  const context = await newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(({ key, file }) => {
      localStorage.setItem(key, JSON.stringify([file]));
      localStorage.setItem('mamage.aiNewsWriter.draft.v2:900003:900003:article:pending', JSON.stringify({
        batchId: 71, channelContent: { wechat_article: { title: '待核验的采访稿', markdownText: '校运会采访' } },
      }));
    }, { key: backupsKey, file: old });
    await page.goto(base + '/?channel=wechat&entry=library');
    const archive = page.getByTitle('打开「原有推文」', { exact: true });
    const draft = page.getByTitle('打开「待核验的采访稿」', { exact: true });
    await archive.waitFor();
    await page.evaluate(file => {
      const fetchFixture = window.fetch;
      window.pendingOpens = {};
      window.fetch = (url, options) => {
        const path = new URL(url, location.origin).pathname;
        if (path === '/api/wechat-monitor/overview') return Promise.resolve(Response.json({ accounts: [], jobs: [] }));
        const kind = path === '/api/wechat-compositions/' + file.id ? 'archive'
          : path === '/api/ai/news/batches/71' ? 'draft' : null;
        if (!kind) return fetchFixture(url, options);
        // 故意让取消后的请求也能返回，检查旧结果不会切稿。
        return new Promise(resolve => {
          window.pendingOpens[kind] = () => resolve(Response.json(kind === 'archive' ? file : {
            batchId: 71, recovery: { selectedPhotoIds: [] }, jobs: [{ channelKey: 'wechat_article', jobId: 72, status: 'succeeded' }],
          }));
        });
      };
    }, old);
    const release = async kind => {
      await page.evaluate(kind => { window.pendingOpens[kind](); delete window.pendingOpens[kind]; }, kind);
      await afterLayout(page);
      assert.equal(await page.evaluate(() => localStorage.getItem('mamage.wechat.workflow.v1:900003:900003:active-article')), null);
    };
    const tab = name => page.getByRole('tab', { name, exact: true });
    for (const [card, kind] of [[archive, 'archive'], [draft, 'draft']]) {
      await card.click();
      await tab('推文观察').click();
      await release(kind);
      assert.equal(await tab('推文观察').getAttribute('aria-selected'), 'true');
      await tab('内容创作').click();
      await card.waitFor();
      assert.ok(await card.isEnabled());
    }
    // 存档和草稿交替打开，两个旧响应都不能抢在最后一次选择之前切稿。
    await archive.click();
    await draft.click();
    await release('archive');
    assert.ok(await archive.isEnabled());
    await archive.click();
    await release('draft');
    await release('archive');
    assert.equal(await page.locator('#wxc-title-input').inputValue(), old.title);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

async function main() {
  const { base, newContext, close } = await openOfflineWorkbench('wechat-entry-browser');
  try {
    await verifyPendingOpens({ base, newContext });
    await verifyFocusedSave({ base, newContext });
    for (const width of [1440, 390]) {
      const context = await newContext({ viewport: { width, height: 960 } }), page = await context.newPage(), errors = [];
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
        const manualTitle = page.locator('#wxc-title-input');
        const files = page.getByRole('button', { name: '← 文件管理', exact: true });
        assert.equal(await manualTitle.inputValue(), old.title);
        await manualTitle.fill('将丢弃的临时标题');
        await files.click();
        const discard = page.getByRole('dialog', { name: '有未保存的更改', exact: true });
        await discard.getByRole('button', { name: '取消', exact: true }).click();
        assert.equal(await manualTitle.inputValue(), '将丢弃的临时标题');
        await files.click();
        await discard.getByRole('button', { name: '不保存离开', exact: true }).click();
        assert.equal(await page.getByTitle('打开「原有推文」', { exact: true }).count(), 1);
        await create.click();
        const chooser = page.getByRole('dialog', { name: '新建推文', exact: true });
        await chooser.waitFor();
        await afterLayout(page);
        assert.equal(await chooser.getByRole('button', { name: 'AI 工作流', exact: true }).count(), 1);
        assert.equal(await chooser.getByRole('button', { name: '自定义编辑台', exact: true }).count(), 1);
        assert.ok(await chooser.locator('svg').evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().width <= 24)));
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
        const more = picker.getByRole('button', { name: '加载更多', exact: true });
        await more.click();
        await picker.getByRole('button', { name: '选择照片 9201', exact: true }).waitFor();
        assert.equal(await picker.getByRole('button', { name: /^选择照片 \d+$/ }).count(), 42);
        assert.equal(await picker.getByRole('button', { name: '选择照片 9211', exact: true }).count(), 0);
        for (const id of [9201,9202]) await picker.getByRole('button', { name: '选择照片 ' + id, exact: true }).click();
        await picker.getByRole('button', { name: '使用所选照片' }).click();
        if (width === 1440) await page.getByRole('textbox', { name: '详细信息补充', exact: true }).fill('学校举行学生实践交流，学生分享项目过程，老师现场点评。');
        await page.getByRole('button', { name: '查看有效信息' }).click();
        const evidence = await page.getByRole('region', { name: '有效信息', exact: true }).innerText();
        assert.match(evidence, /相册日期 2026-10-24/);
        if (width === 1440) assert.match(evidence, /人工补充/);
        const source = page.getByRole('button', { name: '查看照片 2', exact: true });
        await source.scrollIntoViewIfNeeded();
        await source.focus();
        await source.press('Enter');
        const preview = page.getByRole('dialog', { name: '照片预览' });
        await preview.waitFor();
        await preview.locator('img[src*="fresh=1"]').waitFor();
        assert.match(await preview.locator('img').getAttribute('src'), /1682\.jpg\?original=1&fresh=1$/);
        await preview.locator('img').evaluate(image => image.decode());
        assert.equal(await preview.locator('img').getAttribute('alt'), '编辑刚核实的活动现场画面');
        const info = preview.getByRole('button', { name: '显示信息', exact: true });
        if (await info.count()) await info.click();
        assert.deepEqual(await preview.locator('.viewer-metadata-source').allInnerTexts(), ['图注 · 人工编辑', '标签 · AI 生成']);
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
        const generate = page.getByRole('button', { name: '生成初稿', exact: true });
        await generate.click();
        if (width === 390) {
          await page.getByRole('alert').filter({ hasText: '现有图库材料不足以起稿' }).waitFor();
          assert.equal(await page.getByRole('textbox', { name: '稿件标题', exact: true }).count(), 0);
          await page.getByRole('textbox', { name: '详细信息补充', exact: true }).fill('学校举行学生实践交流，学生分享项目过程。');
          await generate.click();
        }
        await page.getByRole('textbox', { name: '稿件标题', exact: true }).waitFor();
        if (width === 1440) {
          await page.getByRole('button', { name: '补充材料 / 重新生成' }).click();
          const batchKey = 'news-usability-fixture:900003:900003';
          const previous = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).payload.clientRequestId, batchKey);
          assert.ok(previous);
          await confirmNewUsage(page, page.getByRole('button', { name: '重新生成', exact: true }));
          await page.waitForFunction(({ batchKey, previous }) => {
            const batch = JSON.parse(localStorage.getItem(batchKey));
            const article = JSON.parse(localStorage.getItem('mamage.wechat.workflow.v1:900003:900003:active-article'));
            const draft = JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:900003:900003:article:' + article));
            return batch?.payload.clientRequestId && batch.payload.clientRequestId !== previous && batch.id === draft?.batchId;
          }, { batchKey, previous });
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
        await trial.locator('article img').nth(1).waitFor();
        assert.match(await trial.locator('article').innerText(), /学生分享实践项目/);
        assert.equal(await trial.locator('article img').count(), 2);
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
        const steps = page.getByRole('navigation', { name: '公众号制作进度' });
        const first = steps.getByRole('button', { name: /1\s*内容草稿/ });
        const field = page.locator('.cve-block [contenteditable=true]:visible').first();
        const box = await first.boundingBox();
        await field.click();
        await moveToFieldEnd(page);
        await composePinyin(page, 'jiaodui', '校对');
        await first.click();
        await page.getByRole('button', { name: '同步回内容稿', exact: true }).waitFor();
        assert.match(await steps.locator('[aria-current="step"]').innerText(), /内容草稿/);
        await steps.getByRole('button', { name: /3\s*排版稿/ }).click();
        await field.waitFor();
        assert.match(await field.innerText(), /校对/);
        const changed = await first.boundingBox();
        assert.ok(Math.abs(changed.x - box.x) <= 1, '首次输入与启用回写不能横移进度按钮');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        const back = page.getByRole('button', { name: '回到草稿库', exact: true });
        await back.click();
        await create.click();
        // Returning to the library exposes the independently parked manual draft.
        await discard.getByRole('button', { name: '不保存离开', exact: true }).click();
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
        assert.equal(await page.getByRole('button', { name: '导入本机旧草稿', exact: true }).count(), 0);
        assert.equal(await page.locator('#wxc-title-input').count(), 0);
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('wechat-composer-draft'))),
          { title: '旧版未保存推文', markdown: '保留旧版未保存的正文。' });
        assert.deepEqual(errors, []);
        await afterLayout(page);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        console.log(JSON.stringify({ width, originalEntry: true, customSaved: true, aiWorkflow: true,
          independentDrafts: true, reloadAndReturn: true, legacyDraftRetained: true }));
      } catch (error) {
        console.error(JSON.stringify({ width, dialogs: await page.getByRole('dialog').allTextContents(), errors }));
        throw error;
      } finally { await context.close(); }
    }
  } finally { await close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
