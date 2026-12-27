const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const requireServer = createRequire(path.resolve(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const sharp = requireServer('sharp');
const source = 'https://wechat-export.fixture';
const target = 'https://paste-target.fixture';

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat/clipboard-export-fixture.js');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'wechat-clipboard-export-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id === input) return `
          import { renderClipboardArticle, copyWechatRichText, copyWechatSvgSource } from './wechatExport';
          import { buildWechatMobilePreview } from './wechatMobilePreview';
          import { semanticLayoutExport } from './layoutSemanticExport';
          import { docToPlainText } from './docModel';
          import { checkDelivery } from './deliveryCheck';
          import { freezeContent, templateLayout, materializeLayout } from '../utils/wechatWorkflow';
          import { THEME_PRESETS } from './themes';
          import { bindTabWorkspace, setToken } from '../services/sessionToken';
          setToken('synthetic-session');
          bindTabWorkspace({ 'x-mamage-unit-id': '23' });
          window.fixture = { renderClipboardArticle, copyWechatRichText, copyWechatSvgSource, docToPlainText, checkDelivery,
            freezeContent, templateLayout, materializeLayout, THEME_PRESETS, buildWechatMobilePreview, semanticLayoutExport };
        `;
      },
    }],
    build: { write: false, rolldownOptions: { input } },
  });
  return output.find(asset => asset.isEntry).code;
}

test('WeChat rich-text export retains article semantics in an offline clipboard round trip', async t => {
  const [script, png] = await Promise.all([
    bundle(), sharp({ create: { width: 20, height: 12, channels: 3, background: '#2a5b88' } }).png().toBuffer(),
  ]);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: source });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: target });
  const errors = [], requested = [], manifests = [], stationReads = [];
  let publicHtml = '';
  const denied = new Set();
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/' && [source, target].includes(url.origin)) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><main></main>' +
        (url.origin === source ? '<script type="module" src="/fixture.js"></script>' : '') });
    }
    if (url.href === source + '/fixture.js') return route.fulfill({ contentType: 'application/javascript', body: script });
    if (url.origin === target && url.pathname === '/preview/fixture') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: publicHtml });
    }
    if (url.origin === source && url.pathname === '/api/photos/station-items') {
      const { photoIds, projection } = route.request().postDataJSON();
      assert.equal(route.request().headers()['x-mamage-unit-id'], '23');
      stationReads.push({ photoIds, projection });
      return route.fulfill({ json: { items: photoIds.filter(id => !denied.has(id)).map(id => ({
        id, url: '/api/image/' + id + '.png?ma=fresh-editor',
      })) } });
    }
    if (url.origin === source && url.pathname === '/api/photos/delivery-sources') {
      const { photoIds } = route.request().postDataJSON();
      manifests.push(photoIds);
      assert.equal(route.request().headers()['x-mamage-unit-id'], '23');
      if (photoIds.some(id => denied.has(id))) return route.fulfill({ status: 404, json: { error: 'PHOTO_NOT_FOUND' } });
      return route.fulfill({ json: { items: photoIds.map(id => ({
        id, url: '/api/image/' + id + '.png?ma=renewed-fixture&original=1',
      })) } });
    }
    if (url.origin === source && url.pathname.startsWith('/api/image/')) {
      requested.push(url.pathname + url.search);
      if (url.searchParams.get('ma') === 'expired-fixture') return route.fulfill({ status: 403 });
      return route.fulfill({ contentType: 'image/png', body: png });
    }
    errors.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(source);
  await page.waitForFunction(() => window.fixture);
  const title = '公众号原标题';
  const options = { globalAccent: '#9a1638', blocksById: {
    colored: { id: 'colored', type: 'h2', htmlTemplate: '<h2 style="color:{{accent}}">{{content}}</h2>', accentEditable: true },
  } };
  const photos = [3, 1, 2].map(id => ({
    uid: 'image-' + id, kind: 'styled', type: 'imageCard', src: '/api/image/' + id + '.png?e=1&s=fixture',
    caption: '图题 ' + id, altText: '画面 ' + id, galleryId: 'triptych', galleryColumns: 3,
  }));
  const sections = [
    { uid: 'heading', kind: 'styled', type: 'h2', blockId: 'colored', content: '活动现场' },
    { uid: 'para', kind: 'para', html: '正文<br>换行 <a href="/schedule?a=1&amp;b=2">活动链接</a>' },
    { uid: 'empty', kind: 'para', html: '' },
    { uid: 'after', kind: 'para', html: '空行之后' },
    { uid: 'table', kind: 'raw', html: '<table><thead><tr><th>时间</th><th>安排</th></tr></thead><tbody><tr><td>09:00</td><td>展览</td></tr></tbody></table>' },
  ];
  for (const count of [1, 2, 3]) await t.test(count + ' 张图保留顺序、图题与可读的正文', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    await page.evaluate(async ({ sections, photos, title, options }) => {
      const blocks = [...sections, ...photos];
      const { html } = window.fixture.renderClipboardArticle(blocks, options);
      await window.fixture.copyWechatRichText({ html, plainText: [title, window.fixture.docToPlainText(blocks)].join('\n\n') });
    }, { sections, photos: photos.slice(0, count), options, title });
    requested.length = 0;
    await page.goto(target);
    const copied = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      const html = await (await item.getType('text/html')).text();
      const plain = await (await item.getType('text/plain')).text();
      const template = document.createElement('template');
      template.innerHTML = html;
      // Model only the known lossy cases: SVG and empty paragraphs. This is not a WeChat emulator.
      template.content.querySelectorAll('svg').forEach(node => node.remove());
      template.content.querySelectorAll('p').forEach(node => {
        if (!node.children.length && !node.textContent.trim()) node.remove();
      });
      const main = document.querySelector('main');
      main.append(template.content);
      return {
        plain, headline: main.querySelector('h2')?.textContent,
        color: main.querySelector('h2')?.style.color,
        href: main.querySelector('a')?.href,
        breaks: [...main.querySelectorAll('p')].slice(0, 3).map(node => [node.textContent, node.querySelectorAll('br').length]),
        cells: [...main.querySelectorAll('th,td')].map(node => node.textContent),
        images: [...main.querySelectorAll('img')].map(img => [img.src, img.alt]),
        columnWidths: [...main.querySelectorAll('section')].filter(node => node.style.display === 'inline-block' &&
          node.style.width.endsWith('%') && node.querySelector('img')).map(node => Number.parseFloat(node.style.width)),
        captions: [...main.querySelectorAll('span')].map(node => node.textContent).filter(text => text.startsWith('图题 ')),
      };
    });
    assert.ok(copied.plain.startsWith(title + '\n\n'));
    assert.equal(copied.headline, '活动现场');
    assert.equal(copied.color, 'rgb(154, 22, 56)');
    assert.deepEqual(copied.cells, ['时间', '安排', '09:00', '展览']);
    assert.deepEqual(copied.captions, photos.slice(0, count).map(photo => photo.caption));
    assert.deepEqual(copied.breaks, [['正文换行 活动链接', 1], ['', 1], ['空行之后', 0]]);
    assert.equal(copied.href, source + '/schedule?a=1&b=2');
    assert.deepEqual(copied.images, photos.slice(0, count).map(photo => [source + photo.src, photo.altText]));
    if (count > 1) {
      assert.equal(copied.columnWidths.length, count);
      assert.ok(copied.columnWidths.every(width => Math.abs(width - 100 / count) < 0.01));
    }
    await page.waitForFunction(() => [...document.querySelectorAll('main img')].every(img => img.naturalWidth === 20));
    assert.deepEqual(new Set(requested), new Set(photos.slice(0, count).map(photo => photo.src)));
  });

  await t.test('mixed SVG keeps visible text and pictures in order, including repeated backgrounds', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const result = await page.evaluate(() => {
      const html = '<svg viewBox="0 0 300 100"><image href="/api/image/2.png?a=1&amp;b=2" width="100" height="100" aria-label="第二张" />'
        + '<image xlink:href="/api/image/1.png" x="100" width="100" height="100" /><image href="/api/image/2.png?a=1&amp;b=2" x="200" width="100" height="100" /></svg>'
        + '<svg><text x="0" y="12">原文 SVG 标题</text><g style="background-image:url(/api/image/bg.png)"></g>'
        + '<image href="/api/image/mixed.png"></image><g style="background-image:url(/api/image/bg.png)"></g></svg>';
      const output = window.fixture.renderClipboardArticle([{ uid: 'svg', kind: 'raw', html }]);
      const template = document.createElement('template');
      template.innerHTML = output.html;
      return {
        pictures: [...template.content.querySelectorAll('img')].map(img => [img.getAttribute('src'), img.getAttribute('alt')]),
        labels: [...template.content.querySelectorAll('p')].map(el => el.textContent),
        svgCount: template.content.querySelectorAll('svg').length,
        flattened: output.diagnostics[0]?.flattenedSvg,
      };
    });
    assert.deepEqual(result.pictures, [
      ['/api/image/2.png?a=1&b=2', '第二张'], ['/api/image/1.png', null], ['/api/image/2.png?a=1&b=2', null],
      ['/api/image/bg.png', null], ['/api/image/mixed.png', null], ['/api/image/bg.png', null],
    ]);
    assert.deepEqual(result.labels, ['原文 SVG 标题']);
    assert.equal(result.svgCount, 0);
    assert.equal(result.flattened, true);
  });

  await t.test('confirmed body preserves inline and linked photos, reference links and unfilled photo slots', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const report = await page.evaluate(async () => {
      const { freezeContent, templateLayout, materializeLayout, THEME_PRESETS, checkDelivery, renderClipboardArticle,
        copyWechatRichText } = window.fixture;
      const markdown = '## [日程][ref]\n\n图前 [![活动合影](/api/image/a.png)](<https://example.test/a(b)c?x=1&y=2>) **图后**。\n\n'
        + '[公开资料](<https://example.test/v(a)b>)\n\n![待选图](PHOTO:77)\n\n[ref]: https://example.test/s(a)b';
      const article = freezeContent({ title: '推文标题', markdown });
      const layout = materializeLayout(article, templateLayout(article.source, THEME_PRESETS.minimal));
      const inspect = checkDelivery({ doc: layout.doc, title: '推文标题', digest: '', titleLimit: 64, digestLimit: 120 });
      const output = renderClipboardArticle(layout.doc);
      await copyWechatRichText({ html: output.html, plainText: '推文标题' });
      const [item] = await navigator.clipboard.read();
      const html = await (await item.getType('text/html')).text();
      const root = document.createElement('template'); root.innerHTML = html;
      return {
        text: root.content.textContent, links: [...root.content.querySelectorAll('a[href]')].map(el => el.getAttribute('href')),
        pictures: [...root.content.querySelectorAll('img[src]')].map(el => el.getAttribute('src')),
        missing: inspect.find(issue => issue.uid === layout.doc.find(block => block.photoId === 77).uid)?.problems,
      };
    });
    assert.ok(report.text.indexOf('图前') < report.text.indexOf('活动合影') && report.text.indexOf('活动合影') < report.text.indexOf('图后'));
    assert.deepEqual(report.links, ['https://example.test/s(a)b', 'https://example.test/a(b)c?x=1&y=2', 'https://example.test/v(a)b']);
    assert.deepEqual(report.pictures, [source + '/api/image/a.png']);
    assert.ok(report.missing.includes('1 张图片未进入复制内容'));
  });

  await t.test('copies repeated Word placements with separate alt and preserves explicit layout descriptions', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const result = await page.evaluate(async () => {
      const { freezeContent, templateLayout, materializeLayout, THEME_PRESETS, renderClipboardArticle, copyWechatRichText } = window.fixture;
      const src = '/api/image/52.png?ma=fixture';
      const article = freezeContent({ title: '校园通讯', photos: [{ id: 52, url: src }],
        markdown: ['展板记录', ...['展板全景', '展板细节', '图题与替代文字不同', '装饰图'].map(label =>
          `![${label}](${src}#mamage-photo=52)`)].join('\n\n') });
      const layout = materializeLayout(article, templateLayout(article.source, THEME_PRESETS.minimal));
      const photos = layout.doc.filter(block => block.type === 'imageCard');
      photos[2].altText = '作者填写的替代文字';
      photos[3].altText = '';
      const output = renderClipboardArticle(layout.doc);
      await copyWechatRichText({ html: output.html, plainText: article.article.title });
      const [item] = await navigator.clipboard.read();
      const root = document.createElement('template');
      root.innerHTML = await (await item.getType('text/html')).text();
      return { pictures: [...root.content.querySelectorAll('img')].map(img => [img.getAttribute('src'), img.getAttribute('alt')]),
        captions: photos.map(photo => root.content.textContent.includes(photo.caption)), missing: output.diagnostics.some(item => item.missingImages) };
    });
    assert.deepEqual(result.pictures, ['展板全景', '展板细节', '作者填写的替代文字', ''].map(alt => [
      source + '/api/image/52.png?ma=renewed-fixture#mamage-photo=52', alt,
    ]));
    assert.deepEqual(result.captions, [true, true, true, true]);
    assert.equal(result.missing, false);
  });

  await t.test('duplicated template photos cannot hide a missing photo; usable pictures fall back in order', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const result = await page.evaluate(() => {
      const doc = [{ uid: 'first', type: 'imageCard', kind: 'styled', src: '/api/image/first.png', caption: '图一', blockId: 'repeat' },
        { uid: 'second', type: 'imageCard', kind: 'styled', src: '/api/image/second.png', caption: '图二', blockId: 'omit' }];
      const options = { blocksById: {
        repeat: { type: 'imageCard', htmlTemplate: '<img src="{{src}}"><img src="{{src}}">' },
        omit: { type: 'imageCard', htmlTemplate: '<p>{{caption}}</p>' },
      } };
      return window.fixture.renderClipboardArticle(doc, options);
    });
    assert.deepEqual(result.imageSources, ['/api/image/first.png', '/api/image/second.png']);
    assert.ok(result.html.includes('图一') && result.html.includes('图二'));
    assert.deepEqual(result.diagnostics.map(item => [item.index, item.missingImages, item.simplifiedStyle]), [[0, 0, true], [1, 0, true]]);
  });

  await t.test('a three-column template reaches HTML and a reversed gallery falls back in manuscript order', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const result = await page.evaluate(() => {
      const { freezeContent, templateLayout, materializeLayout, THEME_PRESETS, renderClipboardArticle } = window.fixture;
      const article = freezeContent({ title: '三联图', markdown: [1, 2, 3].map(i => `![图${i}](/api/image/${i}.png)`).join('\n\n') });
      const plan = templateLayout(article.source, { ...THEME_PRESETS.minimal, imageGroup: { columns: 3, insetPercent: 4 } });
      const layout = materializeLayout(article, plan);
      const output = renderClipboardArticle(layout.doc);
      const node = document.createElement('template'); node.innerHTML = output.html;
      const widths = [...node.content.querySelectorAll('section')].filter(el => el.style.display === 'inline-block').map(el => el.style.width);
      const gallery = { id: 'reversed', type: 'imageGroup', source: 'observed', slots: 3,
        htmlTemplate: '<img src="{{photo_2}}"><img src="{{photo_1}}"><img src="{{photo_0}}">' };
      const reversed = renderClipboardArticle(layout.doc.map(block => ({ ...block, galleryStyle: gallery.id, galleryTemplate: gallery })));
      return { widths, diagnostics: reversed.diagnostics, photos: reversed.imageSources };
    });
    assert.equal(result.widths.length, 3);
    assert.ok(result.widths.every(width => Math.abs(Number.parseFloat(width) - 100 / 3) < 0.01));
    assert.deepEqual(result.photos, [1, 2, 3].map(i => `/api/image/${i}.png`));
    assert.equal(result.diagnostics[0]?.simplifiedStyle, true);
    assert.equal(result.diagnostics[0]?.missingImages, 0);
  });
  await t.test('semantic Markdown keeps surrounding links and pictures while listing unsupported blocks', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const result = await page.evaluate(() => window.fixture.semanticLayoutExport([
      { uid: 'h', kind: 'styled', type: 'h2', blockId: 'db-heading', html: '<strong>小节</strong>' },
      { uid: 'pic', kind: 'styled', type: 'imageCard', src: '/api/image/first.png', linkHref: '/photo/ref', caption: '第一图' },
      { uid: 'raw', kind: 'raw', html: '<p><a href="/ref">出处</a> <a href="javascript:void(0)">安全保留文字</a></p>'
        + '<figure><img src="/api/image/second.png"><figcaption>第二图</figcaption></figure>'
        + '<table><tr><td>表格内文</td></tr></table><svg><text>SVG 内文</text></svg>' },
    ]));
    assert.match(result.markdown, /## \*\*小节\*\*/);
    assert.match(result.markdown, /\[!\[第一图\]\(\/api\/image\/first.png\)\]\(<\/photo\/ref>\)/);
    assert.match(result.markdown, /\[出处\]\(<\/ref>\)/);
    assert.match(result.markdown, /!\[第二图\]\(\/api\/image\/second.png\)/);
    assert.match(result.markdown, /安全保留文字/);
    assert.doesNotMatch(result.markdown, /javascript:|表格内文|SVG 内文|<table|<svg/);
    assert.deepEqual(result.omissions, [{ block: 3, reasons: ['不安全或不可移植的链接', '表格', 'SVG 图形或交互'] }]);
  });

  await t.test('phone preview keeps SVG slot links and refuses oversized content without dropping anything', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const result = await page.evaluate(async () => {
      const { buildWechatMobilePreview } = window.fixture;
      const template = { id: 'linked-svg', type: 'imageGroup', source: 'observed', slots: 2,
        htmlTemplate: '<svg><image data-gallery-slot="1" href="{{photo_1}}"></image><image data-gallery-slot="0" href="{{photo_0}}"></image></svg>' };
      const doc = [1, 2].map(n => ({ uid: String(n), kind: 'styled', type: 'imageCard',
        galleryId: 'pair', galleryStyle: template.id, galleryTemplate: template,
        src: '/api/image/same.png', linkHref: 'https://campus.example.edu/' + n }));
      const root = document.createElement('template');
      root.innerHTML = await buildWechatMobilePreview(doc);
      const links = [...root.content.querySelectorAll('svg a image')].map(node => node.parentElement.getAttribute('href'));
      const oversized = [{ kind: 'para', html: '字'.repeat(700000) }];
      try {
        await buildWechatMobilePreview(oversized);
        return { links };
      } catch (error) {
        return { links, error: error.message, originalLength: oversized[0].html.length };
      }
    });
    assert.deepEqual(result.links, ['https://campus.example.edu/2', 'https://campus.example.edu/1']);
    assert.match(result.error, /超过 2 MiB/);
    assert.equal(result.originalLength, 700000);
  });
  assert.deepEqual(errors, []);
  await t.test('mobile preview publishes renewed editor URLs and source-relative raw links', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    manifests.length = 0;
    stationReads.length = 0;
    const doc = [
      { uid: 'intro', kind: 'para', html: '图前' },
      { uid: 'display', kind: 'styled', type: 'imageCard', photoId: 52,
        src: '/api/image/52.png?ma=expired-fixture', caption: '展示图' },
      { uid: 'original', kind: 'styled', type: 'imageCard', photoId: 52,
        src: '/api/image/52.png?ma=expired-fixture&original=1', caption: '原图' },
      { uid: 'source', kind: 'raw', sampleReference: { sourceUrl: 'https://mp.weixin.qq.com/s/sample' },
        html: '<p>图后</p><svg viewBox="0 0 20 20"><a href="/s/related"><image href="/api/image/9.png"></image></a></svg>' },
    ];
    publicHtml = await page.evaluate(doc => window.fixture.buildWechatMobilePreview(doc, undefined, undefined, 23), doc);
    assert.doesNotMatch(publicHtml, /expired-fixture/);
    assert.deepEqual(stationReads, [{ photoIds: [52], projection: 'editor' }]);
    assert.deepEqual(manifests, [], 'preview must not depend on five-minute delivery links');
    await page.goto(target + '/preview/fixture');
    const published = await page.evaluate(async () => {
      const images = [...document.images];
      await Promise.all(images.map(image => image.decode()));
      return {
        urls: images.map(image => image.src),
        svgLink: document.querySelector('svg a').getAttribute('href'),
        text: document.body.textContent,
      };
    });
    assert.deepEqual(published.urls, [
      source + '/api/image/52.png?ma=fresh-editor',
      source + '/api/image/52.png?ma=fresh-editor&original=1',
    ]);
    assert.equal(published.svgLink, 'https://mp.weixin.qq.com/s/related');
    assert.match(published.text, /图前[\s\S]*展示图[\s\S]*原图[\s\S]*图后/);

    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    denied.add(52);
    try {
      await assert.rejects(page.evaluate(doc => window.fixture.buildWechatMobilePreview(doc, undefined, undefined, 23), doc),
        /第 1、2 张图库配图.*再生成手机预览/);
    } finally { denied.delete(52); }
  });

  await t.test('raw links use the source article and cropped SVG keeps the image link and viewport', async () => {
    await page.goto(source);
    await page.waitForFunction(() => window.fixture);
    const details = await page.evaluate(async () => {
      const { renderClipboardArticle, copyWechatRichText } = window.fixture;
      const sampleReference = { sourceUrl: 'https://mp.weixin.qq.com/s/source/article' };
      const doc = [{ uid: 'raw', kind: 'raw', sampleReference,
        html: '<p><a href="?x=2">原文</a></p><svg viewBox="0 0 20 20"><a href="/s/join">'
          + '<image href="/api/image/1.png" width="40" height="20" x="-20" aria-label="报名图"></image></a></svg>' }];
      const output = renderClipboardArticle(doc);
      const template = document.createElement('template');
      await copyWechatRichText({ html: output.html, plainText: '原文和报名图' });
      const [item] = await navigator.clipboard.read();
      template.innerHTML = await (await item.getType('text/html')).text();
      const img = template.content.querySelector('img');
      return { links: [...template.content.querySelectorAll('a')].map(anchor => anchor.getAttribute('href')),
        crop: [img.style.left, img.style.width, img.style.height], count: output.imageCount, alt: img.alt };
    });
    assert.deepEqual(details, {
      links: ['https://mp.weixin.qq.com/s/source/article?x=2', 'https://mp.weixin.qq.com/s/join'],
      crop: ['-100%', '200%', '100%'], count: 1, alt: '报名图',
    });
  });

  await t.test('raw crop backgrounds retain sizing and ignore hidden placeholder images', async () => {
    const details = await page.evaluate(() => {
      const output = window.fixture.renderClipboardArticle([{ uid: 'poster', kind: 'raw', html:
        '<section style="background-image:url(/api/image/1.png);background-size:40px 20px;background-position:right center">'
        + '<img src="/api/image/placeholder.png" style="opacity:0"><img src="/api/image/2.png"></section>' }]);
      return { html: output.html, sources: output.imageSources, imageCount: output.imageCount };
    });
    assert.match(details.html, /background-image:url/);
    assert.match(details.html, /background-position:right center/);
    assert.doesNotMatch(details.html, /placeholder/);
    assert.deepEqual(details.sources, ['/api/image/1.png', '/api/image/2.png']);
    assert.equal(details.imageCount, 2);
  });

  await t.test('SVG source preserves authored picture links and uses a current authorized display or original URL', async () => {
    const { text } = await page.evaluate(async () => {
      const result = window.fixture.freezeContent({
        title: '测试', photos: [{ id: 52, url: '/api/image/52.png?ma=old-fixture&original=1' }],
        markdown: '[![报名](PHOTO:52)](https://public.fixture/apply)',
      });
      await window.fixture.copyWechatSvgSource(result.source.doc);
      return { text: await navigator.clipboard.readText() };
    });
    assert.match(text, /href="https:\/\/public\.fixture\/apply"/);
    assert.match(text, /https:\/\/wechat-export\.fixture\/api\/image\/52\.png\?ma=renewed-fixture&amp;original=1#mamage-photo=52/);
    assert.doesNotMatch(text, /old-fixture/);
  });

  await t.test('a revoked gallery source identifies the missing occurrence and leaves the clipboard untouched', async () => {
    manifests.length = 0;
    denied.add(53);
    try {
      const result = await page.evaluate(async () => {
        const { copyWechatRichText, renderClipboardArticle } = window.fixture;
        const previous = await navigator.clipboard.readText();
        const doc = [52, 53, 53].map((id, index) => ({ uid: String(index), kind: 'styled', type: 'imageCard',
          src: '/api/image/' + id + '.png?ma=old-fixture', photoId: id }));
        try {
          await copyWechatRichText({ html: renderClipboardArticle(doc).html, plainText: '不得写入' });
          return { copied: true };
        } catch (error) {
          return { message: error.message, positions: error.positions, unchanged: await navigator.clipboard.readText() === previous };
        }
      });
      assert.match(result.message, /第 2、3 张图库配图/);
      assert.deepEqual(result.positions, [2, 3]);
      assert.equal(result.unchanged, true);
      assert.deepEqual(manifests, [[52, 53], [52], [53]]);
    } finally { denied.delete(53); }
  });

});
