const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const requireServer = createRequire(path.join(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const origin = 'http://wechat-layout-transfer.fixture';
const id = 'transfer';
const flowBase = 'mamage.wechat.workflow.v1:901:902';
const layoutKey = 'wechat-composer-draft.v2:901:902:ai:article:' + id;
const contentKey = 'mamage.aiNewsWriter.draft.v2:901:902:article:' + id;
const savedContent = { selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
  channelContent: { wechat_article: { title: '旧内容稿标题', markdownText: '旧正文原样保留。', photos: [] } } };
const photo = (photoId, caption, extra) => ({ uid: `photo-${photoId}`, kind: 'styled', type: 'imageCard',
  src: `/fixture/${photoId}.jpg`, photoId, caption, ...extra });
const draft = { title: '排版旧标题', v: 5, dirty: true, sourceDocument: { photos: [
  { id: 21, url: '/fixture/old-21.jpg', caption: '旧图注' },
  { id: 22, url: '/fixture/22.jpg' }, { id: 23, url: '/fixture/unused.jpg' },
] }, doc: [
  { uid: 'first', kind: 'para', html: '实际开头。' },
  photo(22, '第二张移到前面'),
  { uid: 'middle', kind: 'para', html: '实际中段。' },
  photo(21, '待改图注'),
  { uid: 'tail', kind: 'para', html: '实际结尾。' },
] };

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-layout-transfer-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'wechat-layout-transfer',
      resolveId: file => file === input ? file : null,
      load: file => file === input ? `
        import React from 'react';
        import './ui/liquidGlassKit.css';
        import './global.css';
        import { createAppRoot } from './createAppRoot';
        import WechatWorkspace from './WechatWorkspace';
        import { getNavigation } from './utils/navigation';
        import { articleBlocks } from './utils/newsArticle';
        window.readHandoff = articleBlocks;
        const onTransfer = (destination, draft) => {
          if (!getNavigation().navigate(destination.path)) return false;
          window.handoff = { destination, draft };
          return true;
        };
        createAppRoot().render(<WechatWorkspace currentUser={{ id: 901, permissions: ['ai.generate'] }}
          workspaceId={902} onTransfer={onTransfer} />);
      ` : null,
    }],
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  return { html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
    <div id="root"></div><div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>
    <script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>`,
  files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function withDraft(browser, app, layout, mobile, verify, { content = savedContent, layoutDirty = false, galleryImage } = {}) {
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: 840 },
    isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  try {
    await page.addInitScript(({ id, flowBase, layoutKey, contentKey, layout, content, layoutDirty }) => {
      if (localStorage.getItem(flowBase + ':active-article')) return;
      localStorage.setItem(flowBase + ':active-article', JSON.stringify(id));
      localStorage.setItem(flowBase + ':article:' + id, JSON.stringify({ mode: 'ai', stage: 'styled', layoutDirty }));
      localStorage.setItem(layoutKey, JSON.stringify(layout));
      localStorage.setItem(contentKey, JSON.stringify(content));
    }, { id, flowBase, layoutKey, contentKey, layout, content, layoutDirty });
    await page.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
      if (galleryImage && url.pathname.startsWith('/api/image/')) {
        return url.pathname + url.search === galleryImage.url
          ? route.fulfill({ contentType: 'image/png', body: galleryImage.bytes }) : route.fulfill({ status: 403 });
      }
      const file = app.files.get(url.pathname);
      if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
        body: file.code || file.source });
      return route.fulfill({ json: { items: [], list: [] } });
    });
    await page.goto(origin + '/function/wechat-composer');
    await verify(page);
  } finally { await page.close(); }
}

async function choose(page, destination) {
  await page.getByRole('button', { name: '转到其他平台', exact: true }).click();
  await page.getByRole('dialog', { name: '选一个编辑台' }).getByRole('button', { name: destination, exact: true }).click();
}

async function verifyTransfer(page, name, key) {
  await page.locator('#wxc-title-input').fill('排版定稿标题');
  await page.locator('[data-cve-uid="first"] .cve-para').fill('排版后才改的开头。');
  const caption = page.locator('[data-cve-uid="photo-21"] [data-cve-slot="caption"]');
  await caption.fill('修改后的图题 [东门]');
  await choose(page, name);
  await page.waitForFunction(() => window.handoff);
  const result = await page.evaluate(({ layoutKey, contentKey }) => {
    const { destination, draft } = window.handoff;
    return { key: destination.key, title: draft.title,
      blocks: window.readHandoff(draft.markdown).filter(block => block.type !== 'space')
        .map(block => [block.type, block.text]),
      photos: draft.photos.map(({ id, caption, url }) => [id, caption, url]),
      stored: JSON.parse(localStorage.getItem(layoutKey)), original: JSON.parse(localStorage.getItem(contentKey)) };
  }, { layoutKey, contentKey });
  assert.equal(result.key, key);
  assert.equal(result.title, '排版定稿标题');
  assert.deepEqual(result.blocks, [['paragraph', '排版后才改的开头。'], ['image', '第二张移到前面'],
    ['paragraph', '实际中段。'], ['image', '修改后的图题 [东门]'], ['paragraph', '实际结尾。']]);
  assert.deepEqual(result.photos, [[22, '第二张移到前面', '/fixture/22.jpg'], [21, '修改后的图题 [东门]', '/fixture/21.jpg']]);
  assert.equal(result.stored.title, result.title);
  assert.equal(result.stored.doc[3].caption, '修改后的图题 [东门]');
  assert.deepEqual(result.original, savedContent);
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    for (const [name, key] of [['小红书笔记', 'xiaohongshu'], ['微博', 'weibo'], ['新闻稿', 'press_release'], ['工作简报', 'report_brief']]) {
      await withDraft(browser, app, draft, key === 'xiaohongshu', page => verifyTransfer(page, name, key));
    }
    const sharp = requireServer('sharp');
    const crop = await sharp({ create: { width: 9, height: 7, channels: 3, background: '#ed6534' } }).png().toBuffer();
    const cropUrl = 'data:image/png;base64,' + crop.toString('base64');
    const originalUrl = '/api/image/uploads/original.jpg?ma=old';
    const originalPhotos = [{ id: 25, url: originalUrl }];
    const originalArticle = { title: '活动图文', markdown: `裁切前正文。\n\n![展览现场](${originalUrl})\n\n原来的结尾。`, photos: originalPhotos };
    const editedMarkdown = originalArticle.markdown.replace('原来的结尾。', '内容稿已经单独编辑了结尾。');
    const originalContent = { ...savedContent, selectedPhotos: originalPhotos,
      channelContent: { wechat_article: { title: originalArticle.title, markdownText: editedMarkdown,
        manual: true, photos: originalPhotos } } };
    const croppedLayout = { title: originalArticle.title, v: 5, dirty: true,
      sourceDocument: { ...originalArticle, contentOrder: ['opening', 'photo-25', 'ending'] }, doc: [
        { uid: 'opening', kind: 'para', html: '排版稿更新了现场文字。' },
        photo(25, '展览现场', { src: cropUrl, originalImageSrc: originalUrl }),
        { uid: 'ending', kind: 'para', html: '原来的结尾。' },
      ] };
    const cropOptions = { content: originalContent, layoutDirty: true };
    await withDraft(browser, app, croppedLayout, false, async page => {
      const image = page.locator('[data-cve-uid="photo-25"] img');
      await image.waitFor();
      assert.deepEqual(await image.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }), [9, 7]);
      await page.getByRole('button', { name: '文字回写内容稿', exact: true }).click();
      await page.getByRole('alert').getByText(/第 2 块的排版裁切版本无法回写.*本次未更新内容稿/).waitFor();
      assert.equal(await image.getAttribute('src'), cropUrl);
      const state = await page.evaluate(({ layoutKey, contentKey, flowKey }) => ({
        layout: JSON.parse(localStorage.getItem(layoutKey)), content: JSON.parse(localStorage.getItem(contentKey)),
        flow: JSON.parse(localStorage.getItem(flowKey)),
      }), { layoutKey, contentKey, flowKey: flowBase + ':article:' + id });
      assert.equal(state.layout.doc[1].src, cropUrl);
      assert.equal(state.content.channelContent.wechat_article.markdownText, editedMarkdown);
      assert.equal(state.flow.stage, 'styled');
      assert.ok(!state.flow.pendingContent);

      await choose(page, '新闻稿');
      await page.getByRole('alert').getByText(/第 2 块的排版裁切效果无法随稿带走.*保存到图库/).waitFor();
      assert.equal(await page.evaluate(() => window.handoff), undefined);
      assert.equal(await image.getAttribute('src'), cropUrl);

      await page.reload();
      await image.waitFor();
      assert.equal(await image.getAttribute('src'), cropUrl);
      const restored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.markdownText, contentKey);
      assert.equal(restored, editedMarkdown);
    }, cropOptions);

    const galleryCrop = '/api/image/uploads/gallery-crop.png?ma=fresh';
    const savedCropLayout = { ...croppedLayout, doc: [
      croppedLayout.doc[0], { ...croppedLayout.doc[1], src: galleryCrop }, croppedLayout.doc[2],
    ] };
    await withDraft(browser, app, savedCropLayout, false, async page => {
      await page.getByRole('button', { name: '文字回写内容稿', exact: true }).click();
      await page.waitForFunction(({ contentKey, galleryCrop }) => {
        const md = JSON.parse(localStorage.getItem(contentKey))?.channelContent?.wechat_article?.markdownText;
        return md?.includes(galleryCrop) && md.includes('排版稿更新了现场文字');
      }, { contentKey, galleryCrop });
      const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article, contentKey);
      assert.match(saved.markdownText, /gallery-crop\.png\?ma=fresh/);
      assert.doesNotMatch(saved.markdownText, /original\.jpg|data:image/);
      assert.match(saved.markdownText, /内容稿已经单独编辑了结尾。/);
      const image = page.locator('.news-markdown-editor img[src*="gallery-crop.png"]');
      await image.waitFor();
      assert.deepEqual(await image.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }), [9, 7]);
    }, { ...cropOptions, galleryImage: { url: galleryCrop, bytes: crop } });

    const raw = { uid: 'raw', kind: 'raw', html: '<h2>复刻小节</h2><p>复刻内容 <a href="/fixture/ref">材料</a></p>'
      + '<p><a href="/fixture/linked"><img alt="已选图" src="/fixture/unused.jpg"></a><img src="/fixture/raw.jpg"></p>'
      + '<table><tr><td>不可转表格</td></tr></table><svg><text>不可转 SVG</text></svg>' };
    const mixed = { ...draft, doc: [{ ...draft.doc[0], blockId: 'db-observed-body' }, ...draft.doc.slice(1), raw] };
    await withDraft(browser, app, mixed, false, async page => {
      await choose(page, '新闻稿');
      const review = page.getByRole('dialog', { name: '核对转稿内容' });
      await review.getByText(/第 6 块.*无法核对图库记录的配图/).waitFor();
      await review.getByText(/第 6 块.*表格/).waitFor();
      await review.getByText(/第 6 块.*SVG/).waitFor();
      assert.equal(await page.evaluate(() => window.handoff), undefined);
      await review.getByRole('button', { name: '转出可用内容' }).click();
      await page.waitForFunction(() => window.handoff);
      const result = await page.evaluate(() => window.handoff.draft);
      assert.deepEqual(result.photos.map(photo => photo.id), [22, 21, 23]);
      assert.match(result.markdown, /复刻小节/);
      assert.match(result.markdown, /实际开头/);
      assert.match(result.markdown, /\/fixture\/ref/);
      assert.match(result.markdown, /\/fixture\/linked/);
      assert.doesNotMatch(result.markdown, /不可转|<svg|<table|raw\.jpg/);
    });
    for (const [block, message] of [
      [photo(undefined, '外部照片', { src: 'https://other.invalid/photo.jpg' }), /图片无法随稿带走/],
      [photo(25, '裁切图', { imgStyle: { aspect: '16:9' } }), /裁切效果无法随稿带走/],
    ]) {
      await withDraft(browser, app, { ...draft, doc: [...draft.doc, block] }, false, async page => {
        await choose(page, '小红书笔记');
        await page.getByRole('alert').getByText(message).waitFor();
        assert.equal(await page.evaluate(() => window.handoff), undefined);
      });
    }
    await withDraft(browser, app, { ...draft, doc: [...draft.doc, photo(22, '同图异图题', { uid: 'repeat' })] }, false, async page => {
      await page.getByRole('button', { name: '转到其他平台', exact: true }).click();
      const destinations = page.getByRole('dialog', { name: '选一个编辑台' });
      await destinations.getByRole('button', { name: '新闻稿', exact: true }).waitFor();
      await destinations.getByRole('button', { name: '小红书笔记', exact: true }).click();
      await page.getByRole('alert').getByText(/图题不同.*只能出现一次/).waitFor();
      assert.equal(await page.evaluate(() => window.handoff), undefined);
    });
    await withDraft(browser, app, draft, false, async page => {
      const field = page.locator('#wxc-title-input');
      await field.waitFor();
      await page.evaluate(key => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) throw new DOMException('fixture quota failure', 'QuotaExceededError');
          return write.call(this, name, value);
        };
      }, layoutKey);
      await field.fill('未能写出的修改');
      await choose(page, '新闻稿');
      await page.getByRole('alert').getByText('排版稿尚未保存，请先备份或释放本机空间。').waitFor();
      assert.equal(await page.evaluate(() => window.handoff), undefined);
      assert.equal(await field.inputValue(), '未能写出的修改');
    });
    await withDraft(browser, app, draft, false, async page => {
      const field = page.locator('#wxc-title-input');
      await field.waitFor();
      await page.evaluate(key => {
        const other = JSON.parse(localStorage.getItem(key));
        localStorage.setItem(key, JSON.stringify({ ...other, title: '另一页的定稿' }));
      }, layoutKey);
      await field.fill('本页的定稿');
      await choose(page, '新闻稿');
      await page.waitForFunction(() => window.handoff);
      const copies = await page.evaluate(key => ({
        title: window.handoff.draft.title, canonical: JSON.parse(localStorage.getItem(key)).title,
        recovered: Object.keys(localStorage).filter(name => /^wechat-composer-draft\.v2:901:902:article:[\w-]+$/.test(name))
          .map(name => JSON.parse(localStorage.getItem(name)).title),
      }), layoutKey);
      assert.deepEqual(copies, { title: '本页的定稿', canonical: '另一页的定稿', recovered: ['本页的定稿'] });
    });
    console.log('通过：四个编辑台接收最终排版、原稿留存、复杂或不可转配图、写入失败保护');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
