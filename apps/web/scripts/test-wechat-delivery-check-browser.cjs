const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://wechat-delivery.test';
const heading = (uid, content) => ({ uid, kind: 'styled', type: 'h2', content });
const paragraph = (uid, html) => ({ uid, kind: 'para', html });
const longDraft = {
  title: ' ', digest: '测'.repeat(121),
  doc: [
    heading('opening', '开幕'),
    ...Array.from({ length: 30 }, (_, index) => paragraph(`opening-${index}`, '编辑已核实开幕环节的内容。')),
    heading('roundtable', '圆桌交流'),
    paragraph('missing-speaker', '{{嘉宾姓名}} 参与交流。'),
    paragraph('needs-review', '终审：待确认'),
    { uid: 'missing-photo', kind: 'styled', type: 'imageCard', src: '' },
    { uid: 'unsafe-link', kind: 'raw', html: '<p><a href="javascript:void(0)">请核对链接</a></p>' },
  ],
};

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-delivery-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'delivery-check-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { layoutPurifier as DOMPurify } from './wechat/articleMarkup';
          import defaultPurifier from './utils/articlePurifier';
          if (defaultPurifier === DOMPurify || defaultPurifier.__mamageSvgAttrHook) {
            throw new Error('WeChat layout hooks must remain isolated from the general editor');
          }
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import WechatComposer from './WechatComposer';
          import { bindTabWorkspace, setToken } from './services/sessionToken';
          if (window.fixtureClipboardSession) {
            setToken('synthetic-session');
            bindTabWorkspace({ 'x-mamage-unit-id': '23' });
          }
          import { checkDelivery, inspectClipboardOutput } from './wechat/deliveryCheck';
          const app = createAppRoot();
          window.inspectClipboardOutput = inspectClipboardOutput;
          window.measureDeliveryCheck = (doc, renderOptions) => {
            const sanitize = DOMPurify.sanitize;
            let passes = 0;
            DOMPurify.sanitize = (...args) => { passes++; return sanitize(...args); };
            try {
              const issues = checkDelivery({ doc, title: '定稿', digest: '', titleLimit: 64, digestLimit: 120, renderOptions });
              return { passes, issues };
            } finally { DOMPurify.sanitize = sanitize; }
          };
          window.renderArticle = (initialArticle, key) => app.render(
            <WechatComposer key={key} guided initialArticle={initialArticle} />);
          window.renderArticle(window.fixtureDraft, 'long');
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(asset => asset.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>' +
    '<script type="module" src="/' + output.find(chunk => chunk.isEntry).fileName + '"></script>';
  return { html, files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function verifyPublishingTools(page, compact) {
  const rail = page.getByRole('complementary', { name: '排版工具栏' });
  const copy = rail.getByRole('button', { name: '复制到公众号', exact: true });
  assert.match(await copy.getAttribute('aria-description'), /正文.*公众号后台粘贴/);
  const box = await copy.boundingBox();
  assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box));
  const hasContrast = () => copy.evaluate(button => {
    const { color, backgroundColor } = getComputedStyle(button);
    const luminance = rgb => rgb.match(/\d+/g).slice(0, 3).reduce((sum, channel, i) => {
      const c = channel / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
    const a = luminance(color), b = luminance(backgroundColor);
    return backgroundColor.startsWith('rgb(') && backgroundColor !== getComputedStyle(button.previousElementSibling).backgroundColor
      && (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5;
  });
  assert.ok(await hasContrast(), '复制按钮应与普通操作区分，文字对比度至少为 4.5:1');
  if (!compact) {
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 521, height: viewport.height });
    for (const label of ['复制推文', '本页预览', '扫码预览']) {
      const text = rail.getByText(label, { exact: true });
      await text.waitFor();
      assert.ok(await text.evaluate(el => el.offsetWidth <= el.parentElement.clientWidth), label);
    }
    await rail.evaluate(el => el.dataset.glassTheme = 'dark');
    await copy.hover();
    assert.ok(await hasContrast(), '深色模式下悬停复制按钮仍需保持文字对比度');
    await rail.evaluate(el => delete el.dataset.glassTheme);
    await page.setViewportSize(viewport);
  }
  if (compact) await copy.tap();
  else await copy.click();
  await page.waitForFunction(() => window.copied?.includes('已经核实的稿件'));
  assert.equal(await page.getByRole('dialog').count(), 0);

  for (const [name, hint] of [['推文预览', /本页.*文章效果.*复制效果/], ['手机预览', /二维码.*链接.*20 分钟/]]) {
    if (compact) await rail.getByRole('button', { name: '更多', exact: true }).tap();
    const action = rail.getByRole(compact ? 'menuitem' : 'button', { name, exact: true });
    assert.match(await action.getAttribute('aria-description'), hint);
    if (compact) {
      await action.getByText(hint).waitFor();
      await action.tap();
    } else {
      assert.match(await action.getAttribute('title'), hint);
      await action.click();
    }
    const dialog = page.getByRole('dialog', { name, exact: true });
    if (name === '推文预览') await dialog.getByText('复制效果', { exact: true }).waitFor();
    else await dialog.getByText(origin + '/wechat-preview/fixture', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
}

async function verify(browser, app, width) {
  const page = await browser.newPage({ viewport: { width, height: 650 }, isMobile: width === 320,
    hasTouch: width === 320, reducedMotion: 'reduce' });
  page.setDefaultTimeout(7500);
  let releaseCover;
  const coverResponse = new Promise(resolve => { releaseCover = resolve; });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.addInitScript(draft => {
      window.fixtureDraft = draft;
      document.execCommand = command => {
        if (command !== 'copy') return false;
        const clipboardData = new DataTransfer();
        document.dispatchEvent(new ClipboardEvent('copy', { clipboardData, cancelable: true }));
        window.copied = clipboardData.getData('text/html');
        return true;
      };
    }, longDraft);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
      if (url.pathname === '/fixture/revoked-cover.jpg') return coverResponse.then(() => route.fulfill({ status: 403 }));
      if (url.pathname === '/fixture/corrupt-cover.jpg') return route.fulfill({ contentType: 'image/jpeg', body: 'invalid JPEG' });
      if (url.pathname === '/api/wechat-preview') return route.fulfill({ json: { path: '/wechat-preview/fixture' } });
      const asset = app.files.get(url.pathname);
      if (asset) return route.fulfill({ contentType: asset.fileName.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: asset.source || asset.code });
      if (url.pathname === '/api/wechat-style/blocks') return route.fulfill({ json: { blocks: [
        { id: 21, type: 'h2', name: '库里的新版标题', htmlTemplate: '<h2 style="color:#b00000">{{content}}</h2>' },
      ] } });
      return route.fulfill({ json: { items: [], list: [] } });
    });
    await page.goto(origin);
    const entry = page.getByRole('button', { name: '交稿前检查', exact: true });
    const dialog = page.getByRole('dialog', { name: '交稿前检查' });
    if (width === 320) await entry.tap();
    else await entry.click();
    await dialog.getByText('标题为空').waitFor();
    await dialog.getByText('摘要 121 字，超过编辑器建议的 120 字').waitFor();
    await dialog.getByText('待补字段：终审').waitFor();
    await dialog.getByText('有图片缺少地址').waitFor();
    await dialog.getByText('有不安全的正文链接，请核对地址').waitFor();
    const recheck = dialog.getByRole('button', { name: '重新检查', exact: true });
    const footerButton = await recheck.boundingBox();
    assert.ok(footerButton.x >= 0 && footerButton.x + footerButton.width <= width);
    assert.ok(footerButton.y >= 0 && footerButton.y + footerButton.height <= 650);
    await recheck.click();
    assert.equal(await dialog.getByText('有占位文字待填写').count(), 1);
    await dialog.getByRole('button', { name: '定位到标题', exact: true }).click();
    await page.waitForFunction(() => document.activeElement.id === 'wxc-title-input');
    await page.locator('#wxc-title-input').fill('校园交流活动回顾');
    await entry.click();
    assert.equal(await dialog.getByText('标题为空').count(), 0);
    await dialog.getByRole('button', { name: '定位到圆桌交流 · 第 33 块', exact: true }).click();
    await page.waitForFunction(() => document.activeElement.dataset.cveUid === 'missing-speaker');
    const block = page.locator('[data-cve-uid="missing-speaker"]');
    const blockBox = await block.boundingBox();
    assert.ok(blockBox.y >= 0 && blockBox.y < 650);
    await block.locator('[contenteditable="true"]').fill('王老师参与圆桌交流。');
    await entry.click();
    assert.equal(await dialog.getByText('有占位文字待填写').count(), 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '交稿前检查');

    await page.evaluate(() => window.renderArticle({
      title: '空白正文', doc: [{ uid: 'empty', kind: 'para', html: '<p>&nbsp;<br></p>' }],
    }, 'blank'));
    await entry.click();
    await dialog.getByText('正文为空，请添加文字或配图').waitFor();
    await page.keyboard.press('Escape');

    await page.evaluate(() => window.renderArticle({
      title: '缺图样式',
      doc: [{ uid: 'dropped-photo', kind: 'styled', type: 'imageCard', blockId: 'no-photo',
        src: 'https://mmbiz.qpic.cn/image.jpg' }],
      sourceDocument: { styleBlocks: { 'no-photo': { type: 'imageCard', htmlTemplate: '<p>{{未填写样式位}}</p>' } } },
    }, 'dropped'));
    await page.waitForFunction(() => document.getElementById('wxc-title-input').value === '缺图样式');
    await entry.click();
    const droppedProblem = dialog.getByRole('listitem').filter({ hasText: '1 张图片未进入复制内容' });
    await droppedProblem.getByText('复制内容中有未替换的占位符', { exact: false }).waitFor();
    await droppedProblem.getByRole('button', { name: '定位到第 1 块' }).click();
    await page.waitForFunction(() => document.activeElement.dataset.cveUid === 'dropped-photo');
    await page.getByRole('button', { name: '复制到公众号', exact: true }).click();
    const confirmCopy = page.getByRole('dialog', { name: '导出前检查发现问题' });
    await confirmCopy.getByText(/1 张图片未进入复制内容/).waitFor();
    await confirmCopy.getByRole('button', { name: '先修改' }).click();

    await page.evaluate(() => window.renderArticle({
      title: '可复制稿件', digest: '长'.repeat(121),
      doc: [{ uid: 'copy', kind: 'para', html: '已经核实的稿件。' }],
    }, 'advisory'));
    await page.waitForFunction(() => document.getElementById('wxc-title-input')?.value === '可复制稿件');
    await verifyPublishingTools(page, width === 320);
    await entry.click();
    await dialog.getByText('摘要 121 字，超过编辑器建议的 120 字').waitFor();
    await dialog.getByRole('button', { name: '定位到摘要', exact: true }).click();
    await page.waitForFunction(() => document.activeElement.id === 'wxc-digest-input');
    await page.locator('#wxc-digest-input').fill('');
    await entry.click();
    await dialog.getByText('本次检查未发现待处理项。').waitFor();
    assert.deepEqual(await page.evaluate(() => window.inspectClipboardOutput({
      html: '<img src="/photo.jpg"><img src="https://mmbiz.qpic.cn.evil.test/wrong.jpg">{{待补}}', imageCount: 3,
    })), { missingImages: 1, hasPlaceholder: true, imageProblems: ['有非完整图片地址，公众号粘贴时可能失效', '有外链图片，公众号可能无法转存'] });
    await page.keyboard.press('Escape');
    const renderCovers = (title, meta) => page.evaluate(({ title, meta }) =>
      window.renderArticle({ title, meta, doc: [{ uid: 'copy', kind: 'para', html: '已经核实的稿件。' }] }, title), { title, meta });
    await renderCovers('失效封面', {
      coverBig: '/fixture/revoked-cover.jpg#photo-7',
      coverSmall: '/fixture/corrupt-cover.jpg',
    });
    await page.waitForFunction(() => document.getElementById('wxc-title-input').value === '失效封面');
    await entry.click();
    await dialog.getByText('正在检查封面…').waitFor();
    assert.equal(await dialog.getByText('本次检查未发现待处理项。').count(), 0);
    releaseCover();
    const unavailable = '封面无法加载，可能已失效，请重新选图';
    for (const label of ['大图封面', '小图封面']) {
      await dialog.getByRole('listitem').filter({ hasText: label }).getByText(unavailable, { exact: true }).waitFor();
    }
    assert.equal(await dialog.getByText('本次检查未发现待处理项。').count(), 0);
    await dialog.getByRole('button', { name: '定位到大图封面', exact: true }).click();
    const picker = page.getByRole('dialog', { name: '选择照片（替换当前图片）' });
    await picker.waitFor();
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });

    await renderCovers('保留裁剪封面', {
      coverBig: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==',
      coverSmall: '',
    });
    await page.waitForFunction(() => document.getElementById('wxc-title-input').value === '保留裁剪封面');
    await entry.click();
    await dialog.getByText('本次检查未发现待处理项。').waitFor();
    if (width === 1440) {
      const measurement = await page.evaluate(() => {
        const doc = Array.from({ length: 300 }, (_, i) => ({ kind: 'para', uid: `p${i}`, html: '长稿正文' }));
        const clean = window.measureDeliveryCheck(doc);
        doc.splice(197, 0, { kind: 'styled', type: 'h2', uid: 'bad-template', blockId: 'broken', content: '现场' });
        const broken = window.measureDeliveryCheck(doc, { blocksById: {
          broken: { type: 'h2', htmlTemplate: '<h2>{{content}} {{待补槽位}}</h2>' },
        } });
        return { clean, broken };
      });
      assert.equal(measurement.clean.passes, 1);
      assert.equal(measurement.broken.passes, measurement.clean.passes);
      assert.deepEqual(measurement.broken.issues, [{ target: 'block', uid: 'bad-template', label: '现场 · 第 198 块',
        problems: ['复制内容中有未替换的占位符'] }]);
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.renderArticle({
        title: '样式快照', sourceDocument: { markdown: '正文', styleBlocks: {
          'db-21': { id: 'db-21', type: 'h2', name: '已应用的标题', htmlTemplate: '<h2 style="color:#008000">{{content}}</h2>' },
        } }, doc: [
          { uid: 'frozen-style', kind: 'styled', type: 'h2', content: '已冻结的栏目', blockId: 'db-21' },
          { uid: 'frozen-peer', kind: 'styled', type: 'h2', content: '同样式的其他栏目', blockId: 'db-21' },
        ],
      }, 'frozen'));
      const heading = page.locator('[data-cve-uid="frozen-style"] h2');
      await heading.waitFor();
      await page.locator('.wxc-lib-tabs').getByRole('button', { name: '标题', exact: true }).click();
      await page.getByRole('button', { name: '库里的新版标题', exact: true }).waitFor();
      assert.equal(await heading.evaluate(el => el.style.color), 'rgb(0, 128, 0)');
      await page.getByRole('button', { name: '复制到公众号', exact: true }).click();
      await page.waitForFunction(() => window.copied?.includes('已冻结的栏目'));
      assert.equal(await page.evaluate(() => new DOMParser().parseFromString(window.copied, 'text/html').querySelector('h2').style.color),
        'rgb(0, 128, 0)');

      await heading.click();
      await page.getByRole('button', { name: '替换样式', exact: true }).click();
      await page.getByRole('button', { name: '库里的新版标题', exact: true }).click();
      const preview = page.getByRole('dialog', { name: '应用此样式？', exact: true });
      await preview.getByRole('button', { name: '应用样式', exact: true }).click();
      assert.equal(await heading.evaluate(el => el.style.color), 'rgb(176, 0, 0)');
      assert.equal(await page.locator('[data-cve-uid="frozen-peer"] h2').evaluate(el => el.style.color), 'rgb(0, 128, 0)');
    }
    assert.deepEqual(errors, []);
    console.log(`交稿前检查通过（${width}px）`);
  } finally {
    releaseCover();
    await page.close();
  }
}

async function verifyDelayedHttpCopy(browser, app) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(9000);
  const release = Promise.withResolvers();
  let manifests = 0;
  try {
    await page.addInitScript(() => {
      window.fixtureClipboardSession = true;
      window.fixtureDraft = { title: '延迟验权', doc: [
        { kind: 'para', uid: 'intro', html: '已经核实的正文。' },
        { kind: 'styled', type: 'imageCard', uid: 'gallery', photoId: 52, src: '/api/image/52.png?ma=old-fixture' },
      ] };
      window.actualCopies = [];
      document.addEventListener('copy', event => {
        const html = event.clipboardData.getData('text/html');
        window.actualCopies.push({ active: navigator.userActivation.isActive, renewed: html.includes('ma=new-fixture') });
      });
    });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
      const asset = app.files.get(url.pathname);
      if (asset) return route.fulfill({ contentType: asset.fileName.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: asset.source || asset.code });
      if (url.pathname === '/api/photos/delivery-sources') {
        manifests++;
        assert.deepEqual(route.request().postDataJSON().photoIds, [52]);
        await release.promise;
        return route.fulfill({ json: { items: [{ id: 52, url: '/api/image/52.png?ma=new-fixture&original=1' }] } });
      }
      if (url.pathname === '/api/image/52.png') return route.fulfill({ status: 403 });
      return route.fulfill({ json: { items: [], list: [] } });
    });
    await page.goto(origin);
    assert.equal(await page.evaluate(() => window.isSecureContext), false);
    const authorizing = page.waitForRequest(request => new URL(request.url()).pathname === '/api/photos/delivery-sources');
    await page.getByRole('button', { name: '复制到公众号', exact: true }).click();
    await authorizing;
    // Let Chromium's real activation expire before fulfilling the request.
    const cdp = await page.context().newCDPSession(page);
    await new Promise(resolve => setTimeout(resolve, 5600));
    const activation = await cdp.send('Runtime.evaluate', { expression: 'navigator.userActivation.isActive' });
    assert.equal(activation.result.value, false);
    release.resolve();
    // Playwright locator evaluations can themselves grant activation while waiting.
    // Observe the result through CDP without a user gesture before locating the button.
    let state;
    for (let attempt = 0; attempt < 40; attempt++) {
      const { result } = await cdp.send('Runtime.evaluate', { expression:
        "({ ready: [...document.querySelectorAll('[role=dialog]')].some(dialog => dialog.textContent.includes('配图已核验')), copies: window.actualCopies.length })",
        returnByValue: true,
      });
      state = result.value;
      if (state.ready || state.copies) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(state, { ready: true, copies: 0 });
    const confirmation = page.getByRole('dialog', { name: '配图已核验' });
    await confirmation.getByRole('button', { name: '继续复制', exact: true }).click();
    await confirmation.waitFor({ state: 'hidden' });
    assert.equal(manifests, 1, 'the new gesture only writes the prepared payload');
    assert.deepEqual(await page.evaluate(() => window.actualCopies), [{ active: true, renewed: true }]);
    await page.getByText(/^已复制正文，去公众号后台粘贴/).waitFor();
    console.log('HTTP 延迟验权后用新点击复制通过');
  } finally {
    release.resolve();
    await page.close();
  }
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    for (const width of [1440, 320]) await verify(browser, app, width);
    await verifyDelayedHttpCopy(browser, app);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
