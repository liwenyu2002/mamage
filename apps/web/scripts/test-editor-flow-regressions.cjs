// 推文编辑流程回归：自动保存可见、样式步骤主按钮可见、排版稿导出入口可见、手机端样式抽屉可关闭。
// 先运行 test-news-gallery-browser.cjs 生成共享的 gallery-dist 产物。
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, output } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(__dirname, '../../server/package.json'))('playwright');

// gallery-dist 在当前用户的默认文章中写入测试稿。只检查这份排版稿，避免误读历史或备份。
const draftKey = 'wechat-composer-draft.v2:900003:900003:ai';

const assertFirstScreen = async (button, message) => {
  await button.waitFor();
  const accessible = await button.evaluate(el => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    return left >= 0 && top >= 0 && right <= innerWidth + 1 && bottom <= innerHeight + 1
      && el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  });
  assert.ok(accessible && await button.isEnabled(), message);
};

(async () => {
  const server = createServer({ distDirectory: path.join(output, 'gallery-dist') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    // 中间图片拆组时，前五张图的高度在解码后会变化，操作栏必须留在当前图片旁边。
    for (const [width, height, splitIndex] of [[1440, 960, 0], [390, 960, 0], [375, 667, 5]]) {
      const mobile = width < 600;
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block' });
      await page.route(url => url.origin !== origin, route => route.abort());
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + '/?channel=wechat');
      // 内容稿：自动保存状态可见，图片数量不再误导为 0 张
      const autosave = page.locator('.wechat-autosave');
      const confirmContent = page.getByRole('button', { name: '确认内容，选择样式', exact: true });
      await autosave.waitFor();
      assert.match(await autosave.innerText(), /自动保存/);
      const summary = page.locator('.news-source-summary > div > span');
      await summary.waitFor();
      assert.equal(await summary.innerText(), '已选素材 0 张 · 正文 30 张图');
      await confirmContent.click();
      // 样式步骤：模板名可见 + 主按钮 sticky 在视口内
      const template = page.locator('.wechat-layout-templates button').filter({ hasText: '· 组图' }).first();
      await template.locator('.wechat-template-name').waitFor();
      const apply = page.getByRole('button', { name: '整篇试排', exact: true });
      await assertFirstScreen(apply, `${width}: 样式步骤主按钮应在首屏可用`);
      await template.click();
      assert.equal(await template.getAttribute('aria-pressed'), 'true');
      await apply.click();
      await page.locator('.wechat-trial-article').filter({ hasText: '校园交流活动' }).waitFor();
      const useLayout = page.getByRole('button', { name: '使用此排版', exact: true });
      await assertFirstScreen(useLayout, `${width}: 试排确认按钮应在首屏可用`);
      await useLayout.click();
      const canvas = page.locator('.cve-canvas');
      await canvas.waitFor();
      // 在任何画布操作触发自动滚动之前，检查发布入口。
      const copy = page.getByRole('button', { name: '复制到公众号', exact: true });
      await assertFirstScreen(copy, `${width}: 排版稿导出入口应在首屏可用`);
      assert.match(await autosave.innerText(), /自动保存/);
      // 手机端样式抽屉：关闭键和 Esc 均应退出，并恢复焦点。
      if (mobile) {
        const toggle = page.locator('.wxc-lib-toggle-mobile');
        const drawer = page.getByRole('dialog', { name: '样式面板', exact: true });
        const close = drawer.getByRole('button', { name: '关闭样式面板' });
        await assertFirstScreen(toggle, '手机端样式入口应在首屏可用');
        for (const byEscape of [false, true]) {
          await toggle.tap();
          await drawer.waitFor();
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
          await assertFirstScreen(close, '手机端抽屉关闭键应在首屏可用');
          assert.ok(await close.evaluate(el => el === document.activeElement));
          if (byEscape) await page.keyboard.press('Escape');
          else await close.tap();
          await drawer.waitFor({ state: 'hidden' });
          await page.locator('.wxc-side-lib').waitFor({ state: 'hidden' });
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          assert.ok(await toggle.evaluate(el => el === document.activeElement));
        }
      }
      // 桌面左右对照：内容稿只读预览与画布并排；手机端不显示该入口
      const splitToggle = page.getByRole('button', { name: '左右对照', exact: true });
      if (width >= 1200) {
        await splitToggle.click();
        await page.locator('.wechat-split-reference').waitFor();
        assert.match(await page.locator('.wechat-split-reference').innerText(), /校园交流活动/);
        await page.getByRole('button', { name: '关闭左右对照', exact: true }).click();
        await page.locator('.wechat-split-reference').waitFor({ state: 'detached' });
      } else {
        assert.equal(await splitToggle.isVisible(), false, `${width}: 手机端不显示左右对照入口`);
      }
      // 组图拆分：以画布中真实存在的整组为准，保存后逐块核对，缺块不能算作已拆分。
      const group = canvas.locator('.cve-image-group').first();
      await group.waitFor();
      const uids = await group.locator('[data-cve-uid]').evaluateAll(nodes => nodes.map(node => node.dataset.cveUid));
      assert.ok(uids.length > splitIndex + 1, `${width}: 测试组图必须包含当前图及下一张`);
      const savedGroup = await page.waitForFunction(({ key, uid }) => {
        const draft = JSON.parse(localStorage.getItem(key));
        return draft?.doc.find(block => block.uid === uid)?.galleryId;
      }, { key: draftKey, uid: uids[0] });
      const galleryId = await savedGroup.jsonValue();
      const waitForGroup = expected => page.waitForFunction(({ key, uids, expected }) => {
        const doc = JSON.parse(localStorage.getItem(key))?.doc;
        return doc && uids.every(uid => doc.some(block => block.uid === uid && block.galleryId === expected));
      }, { key: draftKey, uids, expected });
      await waitForGroup(galleryId);
      // 窄屏组图的留白可能命中换图入口，弹窗按需加载，不能在点击后立刻用 count 判断。
      const picker = page.getByRole('dialog', { name: '选择照片（替换当前图片）' });
      await page.addLocatorHandler(picker, () => page.keyboard.press('Escape'), { times: 1 });
      await group.locator('[data-cve-uid]').nth(splitIndex).click({ position: { x: 4, y: 4 } });
      await page.getByRole('button', { name: '拆分组图', exact: true }).click();
      await page.removeLocatorHandler(picker);
      await waitForGroup(undefined);
      const undo = page.getByRole('button', { name: '撤销', exact: true });
      if (mobile) {
        if (splitIndex === 0) await assertFirstScreen(undo, '拆组后浮动工具栏不得遮挡撤销按钮');
        const selected = canvas.locator(`[data-cve-uid="${uids[splitIndex]}"]`);
        const next = canvas.locator(`[data-cve-uid="${uids[splitIndex + 1]}"] img`);
        const actions = selected.getByRole('group', { name: '图片操作' });
        assert.ok(await actions.evaluate(el => document.activeElement === el), '拆组后焦点应保留在所选图的操作栏');
        const buttons = actions.getByRole('button');
        assert.equal(await buttons.count(), 5);
        for (const action of await buttons.all()) await assertFirstScreen(action, '拆分后可直接操作当前照片');
        const boxes = await buttons.evaluateAll(nodes => nodes.map(button => button.getBoundingClientRect()));
        assert.ok(boxes.every(box => box.width >= 44 && box.height >= 44 && box.top === boxes[0].top));
        await actions.getByRole('button', { name: '更多', expanded: false }).click();
        await selected.getByRole('button', { name: '复制此图' }).waitFor();
        await selected.getByRole('button', { name: '替代文本' }).waitFor();
        const tools = await selected.locator('.cve-toolbar').boundingBox();
        assert.ok(tools.y + tools.height <= (await next.boundingBox()).y, '图片操作不得挡住下一张图');
        const photo = await selected.locator('img').boundingBox();
        const visibleHeight = Math.min(photo.y + photo.height, height) - Math.max(photo.y, 0);
        assert.ok(visibleHeight >= Math.min(photo.height, 100), '展开更多后能看到正在调节的照片');
        await actions.getByRole('button', { name: '收起', expanded: true }).click();
      }
      await undo.click();
      await waitForGroup(galleryId);
      // 修改内容稿后同步到现有排版稿。
      const step = name => page.locator('.wechat-workflow-bar nav button').filter({ hasText: name });
      const syncDialog = page.getByRole('dialog', { name: '内容稿有改动，如何应用到排版稿？' });
      const content = page.locator('.news-edit-document');
      await step('内容草稿').click();
      const paragraph = content.getByRole('textbox').filter({ hasText: '这是一份用于检查配图排版' }).first();
      await paragraph.click();
      await page.keyboard.type(' 同步测试');
      await content.filter({ hasText: '同步测试' }).waitFor();
      await confirmContent.click();
      await syncDialog.waitFor();
      await syncDialog.getByRole('button', { name: '同步到现有排版稿', exact: true }).click();
      await canvas.filter({ hasText: '同步测试' }).waitFor();
      assert.equal(await step('选择样式').isDisabled(), false);
      // 已同步的稿件再次确认时直接进入样式步骤。
      const confirmSynced = async () => {
        await confirmContent.click();
        await page.locator('.wechat-layout-selection').waitFor();
        assert.equal(await syncDialog.count(), 0);
        await step('排版稿').click();
        await canvas.waitFor();
      };
      await step('内容草稿').click();
      await confirmSynced();
      // 排版稿改字后回到内容稿，按提示同步回写。
      const editCanvas = async text => {
        await canvas.locator('[contenteditable="true"]').first().click();
        await page.keyboard.type(' ' + text);
        await page.locator('#wxc-title-input').click();
        await canvas.filter({ hasText: text }).waitFor();
      };
      await editCanvas('回写测试');
      await step('内容草稿').click();
      await page.getByText('排版稿有未回写的文字改动。').first().waitFor();
      await page.getByRole('button', { name: '同步回内容稿', exact: true }).click();
      await content.filter({ hasText: '回写测试' }).waitFor();
      await confirmSynced();
      // 刷新前必须等到正文和同一版本的撤销历史都已落盘。
      const beforeEdit = await canvas.innerText();
      await editCanvas('撤销测试');
      await page.waitForFunction(key => {
        const draft = JSON.parse(localStorage.getItem(key));
        if (!draft?.doc.some(block => (block.html || block.content || '').includes('撤销测试'))) return false;
        const history = JSON.parse(localStorage.getItem(key + ':history'));
        return history?.undo.length > 0 && history.revision && history.revision === draft.composerHistoryRevision;
      }, draftKey);
      await page.reload();
      await canvas.filter({ hasText: '撤销测试' }).waitFor();
      assert.equal(await undo.isDisabled(), false, `${width}: 刷新后撤销应可用`);
      await undo.click();
      await canvas.filter({ hasText: '撤销测试' }).waitFor({ state: 'hidden' });
      assert.equal(await canvas.innerText(), beforeEdit, `${width}: 撤销应回退刷新前的编辑`);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(JSON.stringify({ passed: true }));
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
