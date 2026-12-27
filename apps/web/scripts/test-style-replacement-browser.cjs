// Run test-news-gallery-browser.cjs first to build the shared local fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, root, output } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

const draftKey = 'wechat-composer-draft.v2:900003:900003:ai';
const readDoc = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc, draftKey);
const readSource = page => page.evaluate(() => {
  const { title, markdownText } = JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:900003:900003')).channelContent.wechat_article;
  return { title, markdownText };
});

// Wait for the write that contains this edit. A remount or blur can save first.
async function waitForSavedDraft(page, previous, target, text) {
  const saved = await page.waitForFunction(({ key, revision, uid, blockId, text }) => {
    const draft = JSON.parse(localStorage.getItem(key));
    if (!draft?.workspaceSavedRevision || draft.workspaceSavedRevision === revision) return false;
    if (uid && !draft.doc.some(item => item.uid === uid && item.blockId === blockId && (!text || item.html.includes(text)))) return false;
    return { doc: draft.doc, revision: draft.workspaceSavedRevision };
  }, { key: draftKey, revision: previous?.revision, uid: target?.uid, blockId: target?.blockId, text });
  try { return await saved.jsonValue(); } finally { await saved.dispose(); }
}

async function main() {
  const server = createServer({ distDirectory: path.join(output, 'gallery-dist'), syntheticImages: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  fs.mkdirSync(path.join(output, 'style-replacement-shots'), { recursive: true });
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.goto(`${origin}/?channel=wechat`);
        await page.locator('.news-edit-document').waitFor();
        const sourceArticle = await readSource(page);
        assert(sourceArticle.title && sourceArticle.markdownText);
        await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
        await page.locator('.wechat-layout-templates button').filter({ hasText: '· 组图' }).first().click();
        await page.getByRole('button', { name: '整篇试排', exact: true }).click();
        await page.getByRole('button', { name: '使用此排版', exact: true }).click();
        await page.locator('.cve-canvas').waitFor();
        const initial = await waitForSavedDraft(page);
        assert.equal(initial.doc.filter(item => item.type === 'imageCard').length, 30);
        const intro = initial.doc.find(item => item.kind === 'para');
        const introBlock = page.locator(`[data-cve-uid="${intro.uid}"]`);
        const editor = introBlock.locator('[contenteditable="true"]');
        const introText = await editor.innerText();
        const note = '活动纪要已核对。';
        await editor.click();
        await editor.press('ControlOrMeta+a');
        await editor.press('ArrowRight');
        await introBlock.getByTitle('加粗', { exact: true }).click();
        await page.keyboard.insertText(note);
        await editor.press('Tab');
        let saved = await waitForSavedDraft(page, initial, intro, note);
        const original = saved.doc;
        const paragraph = original.find(item => item.uid === intro.uid);
        assert.match(paragraph.html, /font-weight:\s*(bold|700)|<strong>/);
        assert.deepEqual(original, initial.doc.map(item => item.uid === intro.uid ? { ...item, html: paragraph.html } : item));
        await page.reload();
        await page.locator('.cve-canvas').waitFor();
        assert.deepEqual(await readDoc(page), original, 'reopen the saved article before replacing styles');
        assert.equal(await editor.innerText(), introText + note);

        const confirm = page.getByRole('dialog', { name: '应用此样式？' });
        const alternateStyle = item => page.locator(`.wxc-lib-block:not([data-style-id="${item.blockId}"])`).first();
        const applyAndUndo = async (item, blockId) => {
          assert(blockId && blockId !== item.blockId);
          const replacement = { ...item, blockId, manualStyle: true };
          await confirm.getByRole('button', { name: '应用样式', exact: true }).click();
          saved = await waitForSavedDraft(page, saved, replacement);
          assert.deepEqual(saved.doc, original.map(block => block.uid === item.uid ? replacement : block),
            'only the target style changes, preserving text, formatting, images, captions and grouping');
          await page.locator('.wxc-undo-group').getByRole('button', { name: '撤销', exact: true }).click();
          saved = await waitForSavedDraft(page, saved, item);
          assert.deepEqual(saved.doc, original, 'one undo restores the entire edited draft');
        };
        const target = original.find(block => block.type === 'h2');
        const block = page.locator(`[data-cve-uid="${target.uid}"]`);
        await block.locator('[data-cve-slot="content"]').click();
        await page.getByRole('button', { name: '替换样式', exact: true }).click();
        const heading = block.locator('.cve-block-body');
        const headingHtml = await heading.innerHTML();
        const style = alternateStyle(target);
        const styleId = await style.getAttribute('data-style-id');
        await style.locator('.wxc-card-action').click();
        await confirm.waitFor();
        assert((await confirm.locator('.wxc-style-confirm-preview').innerText()).includes(target.content));
        assert.deepEqual(await readDoc(page), original, 'preview cannot mutate the draft');
        await page.waitForFunction(() => document.querySelectorAll('.mamage-toast').length === 0);
        await page.screenshot({ caret: 'initial', path: path.join(output, `style-replacement-shots/${width}-confirm.png`) });
        await confirm.getByRole('button', { name: '取消', exact: true }).click();
        await confirm.waitFor({ state: 'hidden' });
        assert.equal(await heading.innerHTML(), headingHtml, 'cancel leaves the visible heading unchanged');
        assert.deepEqual(await readDoc(page), original);
        await style.locator('.wxc-card-action').click();
        await applyAndUndo(target, styleId);

        // A regular paragraph can also use a body style without losing inline formatting.
        await editor.click();
        await page.getByRole('button', { name: '替换样式', exact: true }).click();
        const bodyStyle = alternateStyle(paragraph);
        const bodyStyleId = await bodyStyle.getAttribute('data-style-id');
        await bodyStyle.locator('.wxc-card-action').click();
        assert((await confirm.locator('.wxc-style-confirm-preview').innerText()).includes(introText + note));
        await applyAndUndo(paragraph, bodyStyleId);

        if (width > 968) {
          await page.locator('.wxc-lib-tab').getByText('标题', { exact: true }).click();
          await block.scrollIntoViewIfNeeded();
          const drag = async (source, destination) => {
            await source.scrollIntoViewIfNeeded();
            const a = await source.boundingBox(); const b = await destination.boundingBox();
            await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
            await page.mouse.down();
            await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 15 });
          };
          const source = page.locator(`.wxc-lib-block[data-style-id="${styleId}"]`);
          await drag(source, block);
          await page.locator('.cve-style-drop-target:not(.is-incompatible)').waitFor();
          await page.screenshot({ path: path.join(output, 'style-replacement-shots/1440-drag.png') });
          await page.mouse.up();
          await confirm.waitFor();
          assert.deepEqual(await readDoc(page), original);
          await applyAndUndo(target, styleId);

          const photo = original.find(item => item.type === 'imageCard');
          const photoEl = page.locator(`[data-cve-uid="${photo.uid}"]`);
          await photoEl.scrollIntoViewIfNeeded();
          await drag(source, photoEl);
          await page.locator('.cve-style-drop-target.is-incompatible').waitFor();
          await page.mouse.up();
          await page.getByText('样式类型不匹配，请选择同类型的样式', { exact: true }).waitFor();
          assert.equal(await confirm.count(), 0);
          assert.deepEqual(await readDoc(page), original, 'incompatible drop must not insert or replace');

          await page.locator('.wxc-lib-tab').getByText('图片卡', { exact: true }).click();
          const imageStyle = alternateStyle(photo);
          const imageStyleId = await imageStyle.getAttribute('data-style-id');
          await drag(imageStyle, photoEl);
          await page.locator('.cve-style-drop-target:not(.is-incompatible)').waitFor();
          await page.mouse.up();
          await confirm.waitFor();
          assert.equal(await confirm.locator('img').getAttribute('src'), photo.src);
          assert((await confirm.locator('.wxc-style-confirm-preview').innerText()).includes(photo.caption));
          await page.waitForFunction(() => document.querySelectorAll('.mamage-toast').length === 0);
          await page.screenshot({ path: path.join(output, 'style-replacement-shots/1440-photo-preview.png') });
          assert.deepEqual(await readDoc(page), original, 'image preview cannot mutate the draft');
          await applyAndUndo(photo, imageStyleId);
        }
        assert.deepEqual(await readSource(page), sourceArticle, 'layout changes preserve the original content draft');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ width, confirmCancel: true, clickReplace: true, undo: true, paragraph: true, drag: width > 968 }));
      } finally { await context.close(); }
    }
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
