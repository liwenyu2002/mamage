const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const requireServer = createRequire(path.join(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const sharp = requireServer('sharp');
const origin = 'http://wechat-workspace.fixture';
const state = 'mamage.wechat.workflow.v1:900003:900003';
const content = 'mamage.aiNewsWriter.draft.v2:900003:900003';
const layout = 'wechat-composer-draft.v2:900003:900003:ai';
const articleKey = (key, id = 'long') => key + ':article:' + id;
const canvasParagraph = '.cve-para, .cve-block [data-cve-slot="content"][contenteditable]';

async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({ root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input: path.join(root, 'scripts/fixtures/news-usability.jsx') } },
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  const js = output.find(file => file.isEntry).fileName;
  return {
    html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div><script type="module" src="/${js}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])),
  };
}

async function checkDraftContrast(page, cards) {
  // The standalone workspace fixture skips the app's theme entry point.
  await page.addStyleTag({ path: path.join(root, 'src/ui/darkTheme.css') });
  for (const theme of ['dark', 'light']) {
    const readings = await cards.evaluateAll((buttons, theme) => {
      Object.assign(document.documentElement.dataset, { theme, glassTheme: theme });
      const luminance = rgb => rgb.match(/\d+/g).reduce((sum, channel, i) => {
        const c = channel / 255;
        return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      }, 0);
      return buttons.map(button => {
        const bg = luminance(getComputedStyle(button.closest('.wxc-manager-card')).backgroundColor);
        const contrast = part => {
          const node = button.querySelector('.wxc-manager-card-' + part);
          if (!node.innerText.trim() || !node.checkVisibility({ visibilityProperty: true })) throw Error('Missing card ' + part);
          const fg = luminance(getComputedStyle(node).color);
          return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
        };
        return { name: button.title, status: contrast('meta'), time: contrast('time') };
      });
    }, theme);
    assert.equal(readings.length, 2);
    for (const { name, status, time } of readings) {
      assert.ok(status > time && time >= 4.5, `${theme} ${name} 状态 ${status.toFixed(2)}，时间 ${time.toFixed(2)}`);
    }
  }
}

async function main() {
  const { html, files } = await bundle();
  const image = await sharp({ create: { width: 30, height: 24, channels: 3, background: '#88a090' } }).jpeg().toBuffer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 960 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { errors.push('Unexpected request ' + url.origin); return route.abort(); }
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (url.pathname === '/__news-qa/config') return route.fulfill({ json: { liveRevision: false } });
      if (url.pathname.startsWith('/__news-qa/images/')) return route.fulfill({ contentType: 'image/jpeg', body: image });
      const file = files.get(url.pathname);
      if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
        body: file.code || file.source });
      if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
      errors.push('Unexpected fixture request ' + url.pathname);
      return route.abort();
    });
    const title = '公众号长稿回归';
    const photos = Array.from({ length: 6 }, (_, index) => ({ id: index + 10, url: `/__news-qa/images/${index}.jpg`,
      altText: `现场描述 ${index}` }));
    const tail = Array.from({ length: 82 }, (_, index) => `第 ${index + 1} 节。${'活动现场记录和采访原文。'.repeat(23)}`)
      .concat('尾段完整保留。');
    tail[0] = '请看[活动说明](https://campus.test/guide?a=1&b=2)，**保留原文**。';
    const markdown = ['原第一段。', '原第二段。', ...photos.map((photo, i) => `![现场图 ${i}](${photo.url})`), ...tail].join('\n\n');
    const doc = (title, markdownText, selectedPhotos = []) => ({ selectedPhotos, selectedChannels: ['wechat_article'],
      activeChannelKey: 'wechat_article', channelContent: { wechat_article: { title, markdownText } } });
    const short = '另一篇推文';
    const shortLayout = { title: short, doc: [{ kind: 'para', uid: 'short-body', html: '短稿独立正文。' }],
      sourceDocument: { title: short, markdown: '短稿独立正文。' } };
    const jobStatuses = { pending: '等待生成', running: '生成中', failed: '生成失败' };
    await page.addInitScript(({ state, records }) => {
      if (!sessionStorage.getItem('workspace-persistence-seeded')) {
        for (const [key, value] of records) localStorage.setItem(key, JSON.stringify(value));
        sessionStorage.setItem('workspace-persistence-seeded', '1');
      }
      window.workflowWrites = [];
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === state) window.workflowWrites.push(value.length);
        return set.call(this, key, value);
      };
    }, { state: articleKey(state), records: [
      [state + ':active-article', 'long'], [articleKey(content), doc(title, markdown, photos)],
      [articleKey(content, 'short'), doc(short, '短稿独立正文。')],
      [articleKey(layout, 'short') + ':previous', shortLayout],
      [articleKey(layout, 'short') + ':history', shortLayout],
      [articleKey(layout.replace(':900003:ai', ':900004:ai'), 'short'), shortLayout],
      [articleKey(layout.replace('900003:', '900004:'), 'short'), shortLayout],
      [articleKey(layout, 'other'), shortLayout],
      [content + ':before-recovery', doc('恢复前副本', '短稿独立正文。')],
      [layout, { ...shortLayout, sourceDocument: { ...shortLayout.sourceDocument, title: '恢复前副本' } }],
      [articleKey(content, 'handoff'), { ...doc('交接稿', '短稿独立正文。'), savedAt: Date.now() }],
      [articleKey(state, 'handoff'), { pendingLayout: true, styled: { ...shortLayout,
        sourceDocument: { ...shortLayout.sourceDocument, title: '交接稿', workspaceLayoutRevision: 'accepted' } } }],
      ...Object.keys(jobStatuses).flatMap((batchStatus, i) => [
        [articleKey(content, batchStatus), { ...doc(batchStatus, '短稿独立正文。'), batchId: 200 + i, batchStatus }],
        [articleKey(layout, batchStatus), { ...shortLayout, sourceDocument: { ...shortLayout.sourceDocument, title: batchStatus } }],
      ]),
    ] });
    await page.goto(origin + '/?channel=wechat');
    const button = name => page.getByRole('button', { name, exact: true });
    const card = name => page.getByTitle(`打开「${name}」`, { exact: true });
    const expectStatus = (name, status) => card(name).getByText(status, { exact: true }).waitFor();
    const steps = page.getByRole('navigation', { name: '公众号制作进度' });
    const monitor = page.getByRole('tab', { name: '推文观察', exact: true });
    const writing = page.getByRole('tab', { name: '内容创作', exact: true });
    const openContent = () => steps.getByRole('button', { name: /内容草稿/ }).click();
    const openLayout = () => steps.getByRole('button', { name: /排版稿/ }).click();
    const canvas = page.locator(canvasParagraph);
    const source = page.getByRole('textbox', { name: '稿件正文', exact: true });
    const openSource = async () => {
      if (!await source.isVisible()) await page.locator('details.news-source-editor summary').click();
    };
    const findText = (index, value) => page.waitForFunction(({ index, value, selector }) =>
      document.querySelectorAll(selector)[index]?.textContent === value, { index, value, selector: canvasParagraph });
    await button('确认内容，选择样式').click();
    await button('AI 排版').click();
    await page.getByRole('textbox', { name: '排版风格描述' }).fill('黑白简洁，正文留白。');
    await button('AI 自动排版').click();
    await button('取消这次 AI 排版').waitFor();
    await monitor.click();
    await page.getByRole('heading', { name: '推文观察', exact: true }).waitFor();
    await page.waitForFunction(key => localStorage.getItem(key) !== null, articleKey(state) + ':layout-job:finished');
    await writing.click();
    await button('试排 AI 结果').waitFor();
    await button('忽略').click();
    await button('已有模板').click();
    await button('整篇试排').click();
    await button('使用此排版').click();
    await canvas.first().waitFor();
    await canvas.nth(0).fill('排版第一段。');
    await canvas.nth(1).fill('排版第二段。');
    await canvas.nth(1).press('Tab');
    await button('文字回写内容稿').waitFor();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.pendingLayout === false, articleKey(state));
    await page.evaluate(() => { window.workflowWrites.length = 0; });
    await canvas.nth(0).fill('排版第一段最终版。');
    await canvas.nth(0).press('Tab');
    await page.waitForFunction(({ key }) => JSON.parse(localStorage.getItem(key))?.doc[0].html.includes('排版第一段最终版'), { key: articleKey(layout) });
    assert.deepEqual(await page.evaluate(() => window.workflowWrites), [], 'typing in a dirty layout does not rewrite the workflow snapshot');
    const mountedParagraph = await canvas.first().elementHandle();
    const region = page.locator('.wxc-canvas-region');
    const selection = page.locator('.cve-multibar-count');
    await region.press('ControlOrMeta+a');
    await selection.waitFor();
    assert.ok(await region.evaluate(node => document.activeElement === node));
    await monitor.click();
    await page.getByRole('heading', { name: '推文观察', exact: true }).waitFor();
    await monitor.press('Delete');
    await monitor.press('Backspace');
    assert.equal(await selection.count(), 1, '观察页删除键不应清空隐藏画布的选区');
    await page.goBack();
    await findText(0, '排版第一段最终版。');
    assert.equal(await mountedParagraph.evaluate((node, selector) => node === document.querySelector(selector), canvasParagraph), true);
    await page.locator('.cve-multibar').getByRole('button', { name: '取消', exact: true }).click();

    await openContent();
    await steps.getByRole('button', { name: /内容草稿/ }).press('ControlOrMeta+a');
    assert.equal(await selection.count(), 0, '内容稿全选不应选中隐藏的排版块');
    await openSource();
    const edited = markdown.replace('原第一段。', '内容第一段。').replace('原第二段。', '内容第二段。')
      .replace('尾段完整保留。', '内容稿尾段新改动。');
    await source.fill(edited);
    await button('同步回内容稿').click();
    let conflict = page.getByRole('dialog', { name: '选择冲突段落的版本' });
    await conflict.waitFor();
    assert.equal(await conflict.getByRole('group').count(), 2);
    assert.equal(await conflict.getByRole('button', { name: '按所选版本合并' }).isEnabled(), false);
    await conflict.getByText('排版第一段最终版。', { exact: true }).waitFor();
    await conflict.getByRole('button', { name: '先不合并' }).click();
    await page.reload();
    await button('同步回内容稿').click();
    conflict = page.getByRole('dialog', { name: '选择冲突段落的版本' });
    await conflict.getByRole('group').nth(0).getByRole('radio', { name: /排版稿/ }).check();
    await conflict.getByRole('group').nth(1).getByRole('radio', { name: /内容稿/ }).check();
    await conflict.getByRole('button', { name: '按所选版本合并' }).click();
    await page.reload();

    await openSource();
    const merged = (await source.inputValue()).split('\n\n');
    assert.deepEqual(merged.slice(0, 2), ['排版第一段最终版。', '内容第二段。']);
    assert.equal(merged.filter(part => part.startsWith('![')).length, 6);
    for (const paragraph of tail.slice(0, -1)) assert.ok(merged.includes(paragraph));
    assert.equal(merged.at(-1), '内容稿尾段新改动。');
    await openLayout();
    await findText(0, '排版第一段最终版。');
    await findText(1, '内容第二段。');
    assert.equal(await page.locator('.cve-block img[src*="/__news-qa/images/"]').count(), 6);

    await openContent();
    await button('回到草稿库').click();
    await expectStatus(title, '有排版稿');
    await expectStatus(short, '内容稿');
    await expectStatus('恢复前副本', '内容稿');
    await expectStatus('交接稿', '有排版稿');
    for (const [name, status] of Object.entries(jobStatuses)) await expectStatus(name, status);
    // Another tab has flushed the same handoff revision with an older source document.
    await page.evaluate(({ tracked, key, saved }) => {
      const get = Storage.prototype.getItem;
      window.longDraftReads = 0;
      window.finishReadCount = () => { Storage.prototype.getItem = get; return window.longDraftReads; };
      Storage.prototype.getItem = function (key) {
        if (tracked.includes(key)) window.longDraftReads++;
        return get.call(this, key);
      };
      const newValue = JSON.stringify(saved);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
    }, { tracked: [content, state, layout].map(base => articleKey(base)), key: articleKey(layout, 'handoff'),
      saved: { ...shortLayout, sourceDocument: { title: '交接稿', markdown: '上一版正文。', workspaceLayoutRevision: 'accepted' } } });
    await expectStatus('交接稿', '排版待更新');
    assert.equal(await page.evaluate(() => window.finishReadCount()), 0, '跨页更新单篇排版不应重新读取长稿');
    await checkDraftContrast(page, card(title).or(card('交接稿')));
    await card(title).click();
    await openSource();
    const final = (await source.inputValue()) + '\n\n离开前最后录入。';
    await source.fill(final);
    await button('回到草稿库').click();
    await expectStatus(title, '排版待更新');
    await card(short).click();
    await page.getByRole('textbox', { name: '稿件标题' }).waitFor();
    await openSource();
    assert.equal(await source.inputValue(), '短稿独立正文。');
    await button('恢复上一份排版草稿').click();
    await button('确认恢复').click();
    await findText(0, '短稿独立正文。');
    await button('回到草稿库').click();
    await expectStatus(short, '有排版稿');
    await page.reload();
    await expectStatus(short, '有排版稿');
    await expectStatus(title, '排版待更新');
    await card(title).click();
    await openSource();
    assert.equal(await source.inputValue(), final);
    await openLayout();
    await findText(1, '内容第二段。');
    await canvas.nth(1).fill('焦点留在排版段落时刷新。');
    await page.reload();
    await findText(1, '焦点留在排版段落时刷新。');
    await button('文字回写内容稿').waitFor();

    // Unmount the real workspace via its fixture navigation, then restore it after a full refresh.
    await button('新闻稿').click();
    await page.reload();
    await button('公众号图文').click();
    await findText(1, '焦点留在排版段落时刷新。');
    assert.equal(await page.locator('.cve-block img[src*="/__news-qa/images/"]').count(), 6);
    await openContent();
    await openSource();
    assert.equal(await source.inputValue(), final);

    // An unload can flush the editors without notifying React to remove their handoff journals.
    await page.evaluate(({ stateKey, layoutKey, contentKey }) => {
      const workflow = JSON.parse(localStorage.getItem(stateKey));
      const canvas = JSON.parse(localStorage.getItem(layoutKey));
      const writer = JSON.parse(localStorage.getItem(contentKey)).channelContent.wechat_article;
      canvas.doc[1].html = '已过期的排版交接。';
      localStorage.setItem(stateKey, JSON.stringify({ ...workflow, styled: canvas, pendingLayout: true,
        pendingContent: { restoreId: writer.extra.workspaceRestoreId, article: { title: writer.title, markdown: '已过期的内容交接。' } },
      }));
    }, { stateKey: articleKey(state), layoutKey: articleKey(layout), contentKey: articleKey(content) });
    await page.reload();
    await openSource();
    assert.equal(await source.inputValue(), final);
    await openLayout();
    await findText(1, '焦点留在排版段落时刷新。');
    assert.deepEqual(errors, []);
    console.log('通过：稿件库区分内容稿、当前排版、待更新排版及生成状态，恢复后刷新并隔离账号、空间与历史副本');
    console.log('通过：观察页切换保留排版编辑器与后台 AI 排版任务');
    console.log('通过：长稿与六张配图、两段冲突、即时刷新、草稿库切稿、离开页重返、工作流写入去重');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
