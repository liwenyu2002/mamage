const assert = require('node:assert/strict');
const { openOfflineWorkbench, afterLayout } = require('./test-news-draft-setup-browser.cjs');
const draftKey = 'mamage.aiNewsWriter.draft.v2:900003:900003';
const chatKey = draftKey + ':wechat_article:chat';
const revisionPrefix = 'news-usability-fixture:900003:900003:revision:';
const first = '学校在报告厅举行学生实践交流。';
const second = '教师结合项目进展提出建议，师生共同讨论下一步。';
const markdown = '# 学生实践交流\n\n' + first + '\n\n![活动现场](/__news-qa/images/1681.jpg)\n\n' + second;

// Handle only the action that starts a second billable request.
async function confirmNewUsage(page, button, accept = true) {
  const confirmation = page.waitForEvent('dialog').then(async dialog => {
    const expected = dialog.type() === 'confirm' && dialog.message().includes('新任务会另计用量');
    if (expected && accept) await dialog.accept();
    else await dialog.dismiss();
    assert.ok(expected, dialog.message());
  });
  await Promise.all([confirmation, button.click()]);
}

async function waitForRevision(page, mode) {
  // The click precedes the IndexedDB commit. Match the persisted selection
  // to the offline server's receipt before allowing a reload.
  const request = await page.waitForFunction(({ chatKey, revisionPrefix, mode }) => {
    const pending = JSON.parse(localStorage.getItem(chatKey))?.pending;
    if (!pending?.clientRequestId || pending.mode !== mode) return false;
    const task = JSON.parse(localStorage.getItem(revisionPrefix + pending.clientRequestId));
    return task?.payload.clientRequestId === pending.clientRequestId && task.payload.mode === mode && pending.clientRequestId;
  }, { chatKey, revisionPrefix, mode });
  return request.jsonValue();
}

async function assertResolved(page, receipt) {
  const chat = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), chatKey);
  assert.ok(!chat?.pending && !chat?.proposal && !chat?.context && !chat?.question, 'a decision retires the saved suggestion');
  if (receipt) assert.equal(chat.knownReceipt, receipt, 'only the completed request identity should survive a decision');
  assert.equal(await page.getByRole('dialog', { name: 'AI 就地改稿' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '查看修改建议' }).count(), 0);
}

async function select(page, start, end, crossParagraph = false) {
  await page.getByRole('textbox', { name: '正文段落 1', exact: true }).scrollIntoViewIfNeeded();
  await page.evaluate(({ start, end, crossParagraph }) => {
    const paragraphs = document.querySelectorAll('.news-edit-paragraph');
    const point = (element, offset) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (offset <= node.length) return [node, offset];
        offset -= node.length;
      }
      throw Error('Selection offset outside paragraph');
    };
    paragraphs[0].closest('.ProseMirror').focus({ preventScroll: true });
    const range = document.createRange();
    range.setStart(...point(paragraphs[0], start));
    range.setEnd(...point(paragraphs[crossParagraph ? 1 : 0], end));
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }, { start, end, crossParagraph });
  // A keyboard selection gesture reopens the same range after Escape dismissed it.
  await afterLayout(page);
  await page.keyboard.press('Shift');
  await page.getByRole('dialog', { name: 'AI 就地改稿', exact: true }).waitFor();
}

async function verifyRapidBlockInput(page) {
  const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
  const body = page.getByRole('textbox', { name: '正文段落 1', exact: true });
  const headline = '人工修改的标题';
  const replacement = '人工确认：学生在报告厅展示实践成果，教师参与交流。';
  await title.fill(headline);
  await body.evaluate(block => {
    const editor = block.closest('.ProseMirror');
    editor.blur();
    const queued = [];
    const schedule = window.setTimeout;
    // Run callbacks scheduled by focus before the browser can report the new range.
    // This exercises the native input path without a sleep or a scheduling assumption.
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 20) {
        queued.push(() => callback(...args));
        return -1;
      }
      return schedule(callback, delay, ...args);
    };
    try { editor.focus({ preventScroll: true }); }
    finally { window.setTimeout = schedule; }
    const range = document.createRange();
    range.selectNodeContents(block);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    for (const callback of queued) callback();
  });
  await page.keyboard.insertText(replacement);
  assert.equal(await title.textContent(), headline, 'a pending focus callback cannot send body text to the title');
  assert.equal(await body.textContent(), replacement, 'native input replaces the chosen paragraph');
  assert.equal(await page.getByRole('textbox', { name: '正文段落 2', exact: true }).textContent(), second);
}

// Drive Chromium's IME path so the editor sees live composition and candidate replacement.
async function composePinyin(page, spelling, text, whileComposing) {
  const session = await page.context().newCDPSession(page);
  const compose = part => session.send('Input.imeSetComposition', {
    text: part, selectionStart: part.length, selectionEnd: part.length,
  });
  try {
    await compose(spelling);
    if (whileComposing) await whileComposing();
    await compose(text);
    await session.send('Input.insertText', { text });
    await afterLayout(page);
  } finally { await session.detach(); }
}

async function assertRange(block, anchor, head = anchor) {
  const actual = await block.evaluate(el => {
    const sel = getSelection();
    const offset = (node, index) => {
      if (!el.contains(node)) return null;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.setEnd(node, index);
      return range.toString().length;
    };
    return {
      focused: el.closest('.ProseMirror') === document.activeElement,
      visible: !!el.getClientRects().length,
      anchor: offset(sel.anchorNode, sel.anchorOffset), head: offset(sel.focusNode, sel.focusOffset),
    };
  });
  assert.deepEqual(actual, { focused: true, visible: true, anchor, head }, await block.getAttribute('aria-label'));
}

async function verifyInputHistory({ base, newContext }, mobile) {
  const context = await newContext({ viewport: { width: mobile ? 390 : 1440, height: 844 }, isMobile: mobile, hasTouch: mobile });
  try {
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const heading = '从观察到记录';
    const article = ['# 学生实践交流', first, '## ' + heading, second, '![活动现场](/__news-qa/images/1681.jpg)'].join('\n\n');
    await page.addInitScript(({ draftKey, article }) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(draftKey, JSON.stringify({
        channelContent: { wechat_article: { title: '学生实践交流', markdownText: article, manual: true } },
        activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
      }));
    }, { draftKey, article });
    await page.goto(base + '/?channel=wechat');
    const body = page.getByRole('textbox', { name: '正文段落 1', exact: true });
    const subtitle = page.getByRole('textbox', { name: '二级标题', exact: true });
    const captions = page.locator('.news-edit-caption');
    const step = async (redo = false) => {
      await page.keyboard.press(redo ? 'ControlOrMeta+Shift+z' : 'ControlOrMeta+z');
      await afterLayout(page);
    };
    await body.waitFor();
    if (mobile) {
      await page.getByRole('button', { name: '编辑第 2 个内容块', exact: true }).tap();
      await page.getByRole('dialog', { name: '段落操作' }).getByRole('button', { name: '在下方插入图片' }).tap();
      const picker = page.getByRole('dialog');
      await picker.getByRole('button', { name: /学生实践交流/ }).tap();
      await picker.getByRole('button', { name: '选择照片 9240' }).tap();
      await picker.getByRole('button', { name: /使用所选照片/ }).tap();
      await picker.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 390, height: 468 });
      await afterLayout(page);
      const caption = captions.first();
      await assertRange(caption, 0);
      assert.ok(await caption.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      }), 'the empty caption stays reachable above the keyboard after the picker closes');
      await composePinyin(page, 'yanhecaiyang', '沿河采样');
      assert.deepEqual(await captions.allTextContents(), ['沿河采样', '活动现场']);
      assert.equal(await subtitle.textContent(), heading);
      await step();
      await assertRange(caption, 0);
      await step();
      assert.deepEqual(await captions.allTextContents(), ['活动现场']);
      await step(true);
      await assertRange(caption, 0);
      await step(true);
      await assertRange(caption, 4);
      for (const [name, offset] of [['撤销编辑', 0], ['重做编辑', 4]]) {
        await page.getByRole('button', { name, exact: true }).tap();
        await page.locator('.ProseMirror').focus();
        await afterLayout(page);
        await assertRange(caption, offset);
      }
      await body.tap();
      await caption.tap({ position: { x: 6, y: 10 } });
      await assertRange(caption, 0);
      await composePinyin(page, 'tongxue', '同学');
      await page.reload();
      await caption.waitFor();
      assert.deepEqual(await captions.allTextContents(), ['同学沿河采样', '活动现场']);
      assert.equal(await body.textContent(), first);
      assert.equal(await subtitle.textContent(), heading);
    } else {
      await body.click();
      await page.keyboard.press('End');
      await assertRange(body, first.length);
      await composePinyin(page, 'zhiyuanzhezaichang', '志愿者在场。');
      assert.equal(await body.textContent(), first + '志愿者在场。');
      await step();
      assert.equal(await body.textContent(), first);
      await assertRange(body, first.length);
      await step(true);
      await assertRange(body, first.length + 6);
      await step();
      await composePinyin(page, 'shishengtongxing', '师生同行');
      assert.equal(await body.textContent(), first + '师生同行');
      assert.equal(await subtitle.textContent(), heading);
      await page.reload();
      await body.click();
      await page.keyboard.press('End');
      await afterLayout(page);
      await step();
      await assertRange(body, first.length);
      await step(true);
      await assertRange(body, first.length + 4);
      await subtitle.click();
      await page.keyboard.press('End');
      await page.keyboard.press('Shift+ArrowLeft');
      await page.keyboard.press('Shift+ArrowLeft');
      await assertRange(subtitle, 6, 4);
      await composePinyin(page, 'faxian', '发现');
      assert.equal(await subtitle.textContent(), '从观察到发现');
      await step();
      assert.equal(await subtitle.textContent(), heading);
      await assertRange(subtitle, 6, 4);
      await step(true);
      await assertRange(subtitle, 6);
      await step();
      await composePinyin(page, 'shijian', '实践');
      // Returning to identical Markdown must not conflate two different ranges.
      await page.keyboard.press('Shift+ArrowLeft');
      await page.keyboard.press('Shift+ArrowLeft');
      await afterLayout(page);
      await assertRange(subtitle, 6, 4);
      await page.keyboard.insertText('践');
      await afterLayout(page);
      await page.keyboard.press('ArrowLeft');
      await afterLayout(page);
      await assertRange(subtitle, 4);
      await composePinyin(page, 'shi', '实');
      await step();
      await assertRange(subtitle, 4);
      await step();
      await assertRange(subtitle, 6, 4);
      await step(true);
      await assertRange(subtitle, 5);
      await step(true);
      await assertRange(subtitle, 5);
      await page.reload();
      await subtitle.waitFor();
      assert.equal(await subtitle.textContent(), '从观察到实践');
      assert.equal(await body.textContent(), first + '师生同行');
      assert.equal(await captions.textContent(), '活动现场');
      await captions.click();
      await page.keyboard.press('End');
      await afterLayout(page);
      for (let i = 0; i < '活动现场'.length; i++) await page.keyboard.press('Backspace');
      await afterLayout(page);
      await assertRange(captions, 0);
      await composePinyin(page, 'jiaoliu', '交流');
      assert.equal(await captions.textContent(), '交流');
      assert.equal(await subtitle.textContent(), '从观察到实践');
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ mobile, pinyin: true, undoSelection: true, captionInput: true }));
  } finally { await context.close(); }
}

async function main() {
  const { base, newContext, close } = await openOfflineWorkbench('news-editor-selection');
  try {
    await verifyInputHistory({ base, newContext }, false);
    await verifyInputHistory({ base, newContext }, true);
    for (const width of [1440, 390]) {
      const context = await newContext({ viewport: { width, height: 960 } });
      try {
        const page = await context.newPage(), errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(({ draftKey, markdown, width }) => {
          if (sessionStorage.getItem('seeded')) return;
          sessionStorage.setItem('seeded', '1');
          localStorage.setItem('news-preview-real-backend:900003:900003', '1');
          localStorage.setItem('news-preview-live-revision:900003:900003', '1');
          localStorage.setItem(draftKey, JSON.stringify({ channelContent: { wechat_article: { title: '学生实践交流', markdownText: markdown, photos: [] } },
            activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'] }));
          // Legacy mock results may have exactly the same manuscript signature.
          localStorage.setItem(draftKey + ':wechat_article:chat', JSON.stringify({ version: 2, execution: width === 390 ? 'sandbox-api' : undefined, proposal: {
            title: '旧模拟建议', markdown: '不应恢复', base: { title: '学生实践交流', markdown }, changes: [{ text: '旧模拟建议' }],
          } }));
        }, { draftKey, markdown, width });
        await page.goto(base + '/?channel=wechat');
        await page.getByRole('textbox', { name: '正文段落 1', exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: '查看修改建议', exact: true }).count(), 0, 'old unscoped mock suggestions are not resumed');
        const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article, draftKey);
        assert.equal(saved.markdownText, markdown, 'cache migration preserves the manuscript');
        const highlight = page.locator('.news-ai-selection');
        await page.getByRole('textbox', { name: '正文段落 1', exact: true }).click();
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => window.getSelection()?.isCollapsed);
        await afterLayout(page);
        assert.equal(await page.getByRole('dialog', { name: 'AI 就地改稿', exact: true }).count(), 0, 'ordinary clicks and caret movement never open AI');
        await select(page, 0, 2);
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('写清楚是什么学校');
        assert.deepEqual(await highlight.allTextContents(), ['学校']);
        assert.equal(await highlight.evaluate(element => getComputedStyle(element).backgroundColor === 'rgba(0, 0, 0, 0)'), false);
        await page.getByRole('button', { name: '关闭 AI 浮窗', exact: true }).click();
        assert.equal(await highlight.count(), 0);
        assert.equal(await page.getByRole('textbox', { name: '正文段落 1', exact: true }).textContent(), first);
        assert.equal(await page.getByRole('button', { name: '撤销编辑', exact: true }).isDisabled(), true, 'selection paint never enters undo history');

        const shorten = page.getByRole('button', { name: '精简', exact: true });
        const polish = page.getByRole('button', { name: '润色', exact: true });
        const apply = page.getByRole('button', { name: '采用修改', exact: true });
        const paragraph = page.getByRole('textbox', { name: '正文段落 1', exact: true });
        const tasks = () => page.evaluate(prefix => Object.keys(localStorage).filter(k => k.startsWith(prefix)), revisionPrefix);
        const selectAcrossPhoto = async () => {
          await select(page, 2, 3, true);
          await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('精简选中内容');
        };
        await selectAcrossPhoto();
        assert.deepEqual(await highlight.allTextContents(), [first.slice(2), second.slice(0, 3)]);
        assert.equal(await page.locator('.news-edit-photo .news-ai-selection').count(), 0, 'cross-photo selections never paint excluded captions');
        await shorten.click();
        const firstId = await waitForRevision(page, 'shorten');
        assert.equal(await highlight.count(), 2, 'pending requests keep the original target highlighted');
        await page.reload();
        await apply.waitFor();
        assert.deepEqual(await highlight.allTextContents(), [first.slice(2), second.slice(0, 3)], 'the same execution can resume its real selection snapshot');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '查看修改建议', exact: true }).click();
        const other = width === 1440 ? await context.newPage() : null;
        if (other) {
          await other.goto(page.url());
          await other.getByRole('button', { name: '采用修改', exact: true }).waitFor();
          await page.bringToFront();
        }
        await page.getByRole('button', { name: '放弃建议', exact: true }).click();
        assert.equal(await highlight.count(), 0);
        await assertResolved(page, firstId);
        await page.reload();
        await paragraph.waitFor();
        await assertResolved(page, firstId);
        assert.equal(await paragraph.textContent(), first);

        // A deliberate repeat with identical input still requires a fresh usage confirmation.
        await selectAcrossPhoto();
        await confirmNewUsage(page, shorten, false);
        assert.deepEqual(await tasks(), [revisionPrefix + firstId]);
        await page.keyboard.press('Escape');

        await select(page, 0, 2);
        await page.evaluate(() => {
          const write = Storage.prototype.setItem;
          window.failChat = 'pending';
          Storage.prototype.setItem = function(key, value) {
            if (String(key).endsWith(':chat') && (window.failChat === 'all' || JSON.parse(value)[window.failChat])) {
              if (window.failChat === 'pending') window.failedRequestId = JSON.parse(value).pending.clientRequestId;
              throw new DOMException('fixture storage full', 'QuotaExceededError');
            }
            return write.call(this, key, value);
          };
        });
        await confirmNewUsage(page, polish);
        await page.getByRole('alert').filter({ hasText: '无法保存改稿进度' }).waitFor();
        assert.deepEqual(await tasks(), [revisionPrefix + firstId], 'a failed pending snapshot cannot start a billable request');
        assert.equal(await apply.count(), 0);
        assert.equal(await page.getByText(/采用或复制建议/).count(), 0);
        await page.evaluate(() => { window.failChat = 'proposal'; });
        await polish.click(); // retry the already confirmed intent
        const retryId = await waitForRevision(page, 'polish');
        assert.equal(retryId, await page.evaluate(() => window.failedRequestId), 'retry uses the original confirmed receipt');
        assert.notEqual(retryId, firstId);
        await page.getByText('浏览器未能保存这次改稿，离开页面前请先采用或复制建议。', { exact: true }).waitFor();
        await apply.waitFor();
        if (other) {
          const newer = await page.evaluate(key => localStorage.getItem(key), chatKey);
          for (const name of ['采用修改', '放弃建议']) {
            await other.getByRole('button', { name, exact: true }).click();
            await other.getByRole('alert').filter({ hasText: /其他页面/ }).waitFor();
            assert.equal(await other.getByRole('textbox', { name: '正文段落 1', exact: true }).textContent(), first);
            assert.equal(await page.evaluate(key => localStorage.getItem(key), chatKey), newer);
          }
          await other.close();
        }
        await page.evaluate(() => { window.failChat = 'all'; });
        await apply.click();
        await page.getByRole('alert').filter({ hasText: /保存.*处理结果/ }).waitFor();
        assert.equal(await paragraph.textContent(), first);
        await page.evaluate(() => { window.failChat = 'proposal'; });
        await apply.click();
        assert.notEqual(await paragraph.textContent(), first);
        assert.equal(await highlight.count(), 0);
        await assertResolved(page, retryId);
        await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
        assert.equal(await paragraph.textContent(), first);
        assert.equal(await highlight.count(), 0);
        await page.reload();
        await paragraph.waitFor();
        await assertResolved(page, retryId);
        assert.equal(await paragraph.textContent(), first);
        assert.equal((await tasks()).length, 2);
        await select(page, 0, 2);
        await confirmNewUsage(page, polish, false);
        await page.keyboard.press('Escape');
        assert.equal((await tasks()).length, 2);

        await select(page, 0, 2);
        await page.keyboard.press('Escape');
        assert.equal(await highlight.count(), 0);
        await select(page, 0, 2);
        await page.keyboard.type('本校');
        assert.equal(await highlight.count(), 0, 'manual editing invalidates the previous target');
        assert.equal(await page.getByRole('dialog', { name: 'AI 就地改稿', exact: true }).isVisible(), false);
        await verifyRapidBlockInput(page);
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ width, passed: true, legacySuggestionDiscarded: true, persistentSelection: true }));
      } finally { await context.close(); }
    }
  } finally { await close(); }
}
module.exports = { confirmNewUsage, waitForRevision, assertResolved, composePinyin, assertRange };
if (require.main === module) main().catch(error => { console.error(error.stack); process.exitCode = 1; });
