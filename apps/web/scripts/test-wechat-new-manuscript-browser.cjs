const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { openOfflineWorkbench, afterLayout } = require('./test-news-draft-setup-browser.cjs');

const button = (parent, name) => parent.getByRole('button', { name, exact: true });

// Include translucent input surfaces, step opacity and the library's fixed white cards.
async function checkContrast(page, ...selectors) {
  const ratios = await page.evaluate(selectors => {
    const probe = document.body.appendChild(document.createElement('span'));
    const srgb = color => {
      // Glass inputs can use oklab() alongside rgb() and rgba().
      probe.style.color = `color(from ${color} srgb r g b)`;
      return getComputedStyle(probe).color.match(/[\d.]+/g).map(Number);
    };
    const over = (base, [r, g, b, alpha = 1], opacity = 1) =>
      [r, g, b].map((c, i) => base[i] + (c - base[i]) * alpha * opacity);
    const luminance = rgb => rgb.reduce((sum, c, i) =>
      sum + [.2126, .7152, .0722][i] * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4), 0);
    const results = selectors.flatMap(selector => {
      const [query, pseudo] = selector.split('::');
      const nodes = [...document.querySelectorAll(query)];
      if (!nodes.length) throw Error('Missing ' + selector);
      return nodes.map(node => {
        if (!node.checkVisibility({ visibilityProperty: true })) throw Error('Hidden ' + selector);
        const layers = [];
        for (let el = node; el; el = el.parentElement) layers.unshift(getComputedStyle(el));
        let bg = [1, 1, 1], opacity = 1;
        for (const layer of layers) {
          bg = over(bg, srgb(layer.backgroundColor));
          opacity *= Number(layer.opacity);
        }
        const ink = getComputedStyle(node, pseudo ? '::' + pseudo : null);
        const fg = over(bg, srgb(ink.color), opacity * (pseudo ? Number(ink.opacity) : 1));
        const [low, high] = [bg, fg].map(luminance).sort((a, b) => a - b);
        return [selector, (high + .05) / (low + .05)];
      });
    });
    probe.remove();
    return results;
  }, selectors);
  for (const [name, ratio] of ratios) assert.ok(ratio >= 4.5, name + ' contrast ' + ratio.toFixed(2));
}

test('公众号从新建弹窗直接导入、写稿或整理材料，不改上篇稿件', async t => {
  const { base, newContext, close } = await openOfflineWorkbench('wechat-new-manuscript');
  t.after(close);
  for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [320, 'light'], [320, 'dark']]) {
    const context = await newContext({ viewport: { width, height: 660 }, hasTouch: width === 320, colorScheme });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/?channel=wechat&entry=library');
    // The standalone writer fixture skips the app entry point and its theme setup.
    await page.addStyleTag({ path: path.resolve(__dirname, '../src/ui/darkTheme.css') });
    await page.evaluate(theme => { document.documentElement.dataset.glassTheme = theme; }, colorScheme);
    const chooser = page.getByRole('dialog', { name: '新建推文', exact: true });
    const open = async () => {
      const create = button(page, '新建推文');
      if (width === 320) await create.tap();
      else await create.press('Enter');
      await chooser.waitFor();
      await afterLayout(page);
    };
    await open();
    for (const name of ['直接写稿', '导入文稿', 'AI 工作流', '自定义编辑台']) {
      const rect = await button(chooser, name).boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.y >= 0 && rect.y + rect.height <= 660, name);
    }
    const heading = '自然科学社的同学们走进河畔开展水环境调查与记录';
    const load = () => chooser.getByLabel('选择本地文稿').setInputFiles({
      name: '校园通讯.md', mimeType: 'text/markdown', buffer: Buffer.from(`# 校园通讯\n\n## ${heading}\n\n同学们在河边测量水温。`),
    });
    const review = page.getByRole('dialog', { name: '导入文稿', exact: true });
    await load();
    await button(review, '取消').click();
    assert.ok(await chooser.isVisible());
    await load();
    await button(review, '直接编辑').click();
    const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
    await title.waitFor();
    assert.equal(await title.inputValue(), '校园通讯');
    await page.getByText('同学们在河边测量水温。', { exact: true }).first().waitFor();
    const articleId = () => page.evaluate(() => JSON.parse(localStorage.getItem('mamage.wechat.workflow.v1:900003:900003:active-article')));
    const first = await articleId();
    const checkStep = async name => {
      await page.locator('.wechat-workflow-bar nav [aria-current="step"]').filter({ hasText: name }).waitFor();
      await checkContrast(page, '.wechat-workflow-bar nav button', '.wechat-workflow-bar nav button > span', '.wechat-autosave');
    };
    await checkStep('内容草稿');
    // Keep the observed-library path in light mode and exercise all five fallback presets in dark mode.
    const presets = colorScheme === 'dark';
    if (presets) await page.evaluate(() => { window.__newsObservedLibrary = { blocks: [], templates: [] }; });
    await button(page, '确认内容，选择样式').click();
    await checkStep('选择样式');
    await button(page, '返回内容稿').waitFor();
    await checkContrast(page, '.wechat-layout-actions > button:first-child .mamage-button-content',
      '.wechat-layout-actions > button:first-child svg', '.wechat-layout-heading > div > span', '.wechat-layout-hint');
    const cards = page.locator('.wechat-layout-templates > button');
    const selected = page.locator('.wechat-layout-templates > button[aria-pressed="true"]');
    const applied = cards.filter({ hasText: '已用' });
    const trial = page.getByRole('dialog', { name: '整篇试排' });
    await selected.waitFor();
    await afterLayout(page);
    assert.equal(await cards.count(), presets ? 5 : 1);
    assert.match(await selected.innerText(), presets ? /极简黑/ : /论坛推文/);
    assert.match(await selected.innerText(), /✓ 已选/);
    await checkContrast(page, '.wechat-template-name', '.wechat-template-name strong', '.wechat-layout-templates small', '.wechat-template-sample > p');
    const samples = await cards.evaluateAll(items => items.map(card => {
      const sample = card.querySelector('.wechat-template-sample');
      return { title: sample.firstElementChild.innerText, body: sample.querySelector(':scope > p').innerText,
        overflow: Math.max(sample.scrollHeight - sample.clientHeight, sample.scrollWidth - sample.clientWidth,
          card.getBoundingClientRect().right - innerWidth), images: sample.querySelectorAll('img').length };
    }));
    for (const sample of samples) {
      assert.equal(sample.title, heading);
      assert.equal(sample.body, '同学们在河边测量水温。');
      assert.ok(sample.overflow <= 1, JSON.stringify(sample));
      assert.equal(sample.images, 0);
    }
    if (presets) {
      const red = cards.filter({ hasText: '庄重红' });
      await red.click();
      assert.match(await selected.innerText(), /庄重红/);
      assert.equal(await trial.count(), 0);
      assert.equal(await selected.locator('.wechat-template-sample > p').evaluate(p => getComputedStyle(p).textIndent), '30px');
      await button(page, '整篇试排').click();
      await button(trial, '取消试排').click();
      await cards.filter({ hasText: '极简黑' }).click();
      assert.match(await selected.innerText(), /极简黑/);
      assert.notEqual(await selected.evaluate(el => getComputedStyle(el).boxShadow), await red.evaluate(el => getComputedStyle(el).boxShadow));
      if (width === 320) await red.click();
    }
    assert.equal(await applied.count(), 0);
    await button(page, '整篇试排').click();
    await button(page, '使用此排版').click();
    const layoutTitle = page.locator('#wxc-title-input');
    const digest = page.locator('#wxc-digest-input');
    await layoutTitle.waitFor();
    await checkStep('排版稿');
    await page.locator('.wechat-workflow-bar nav button').filter({ hasText: '选择样式' }).click();
    await checkStep('选择样式');
    if (presets) {
      await cards.filter({ hasText: '学院蓝' }).click();
      assert.match(await selected.innerText(), /学院蓝/);
      await button(page, '整篇试排').click();
      await button(trial, '取消试排').click();
    }
    assert.match(await applied.innerText(), !presets ? /论坛推文/ : width === 320 ? /庄重红/ : /极简黑/);
    await checkContrast(page, '.wechat-layout-templates small strong');
    await page.locator('.wechat-workflow-bar nav button').filter({ hasText: '排版稿' }).click();
    await checkStep('排版稿');
    if (width === 320) await page.locator('.wxc-digest-toggle').click();
    assert.equal(await layoutTitle.inputValue(), '校园通讯');
    await digest.fill('同学们在河边测量水温。');
    await afterLayout(page);
    await checkContrast(page, '.wxc-field-label', '.wxc-field-count', '#wxc-title-input', '#wxc-digest-input');
    await layoutTitle.fill('');
    await digest.fill('');
    await checkContrast(page, '#wxc-title-input::placeholder', '#wxc-digest-input::placeholder');
    await layoutTitle.fill('长'.repeat(65));
    await checkContrast(page, '.wxc-title-field .wxc-field-count.is-over');
    await layoutTitle.fill('校园通讯');
    const back = button(page, '回到草稿库');
    await back.click();
    await page.locator('.wxc-manager-draft-delete svg').first().waitFor();
    await checkContrast(page, '.wxc-manager-draft-delete svg');
    await open();
    await load();
    await button(review, '用作材料').click();
    const material = page.getByRole('textbox', { name: '详细信息补充', exact: true });
    await material.waitFor();
    assert.match(await material.inputValue(), /测量水温/);
    assert.notEqual(await articleId(), first);
    await back.click();
    await open();
    await button(chooser, '直接写稿').click();
    await title.waitFor();
    assert.equal(await title.inputValue(), '');
    assert.match(await page.evaluate(id => localStorage.getItem('mamage.aiNewsWriter.draft.v2:900003:900003:article:' + id), first), /测量水温/);
    assert.deepEqual(errors, []);
    await context.close();
  }
});
