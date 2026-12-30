const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { Document, ExternalHyperlink, HeadingLevel, ImageRun, Packer, Paragraph, Table, TableCell, TableRow, TextRun } = require('docx');
const JSZip = require('jszip');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const { createServer, root } = require('./serve-news-usability.cjs');
const requireServer = createRequire(path.join(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const sharp = requireServer('sharp');

const draftKey = 'mamage.aiNewsWriter.draft.v2:71:82:press_release';
const title = '青禾校报活动记录';
const section = '活动现场安排';
const body = '同学分组展示作品，老师现场点评。';
const revised = '同学分组展示作品，老师点评后安排了交流。';
const articleLink = 'https://example.invalid/news/source';
const unavailable = 'AI 写稿暂不可用，请联系管理员检查模型配置。';
const fileName = '活动记录.docx';
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');

let browser, server, dist, base, word, wordPhoto;

before(async () => {
  const width = 120, height = 90, channels = 3;
  const pixels = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const tile = (Math.floor((x + y) / 14) + Math.floor(y / 13)) % 2;
      pixels.set(tile ? [240, 218, 180] : [38, 70, 95], (x + y * width) * channels);
    }
  }
  wordPhoto = await sharp(pixels, { raw: { width, height, channels } }).png().toBuffer();
  const doc = new Document({ sections: [{ children: [
    new Paragraph({ heading: HeadingLevel.TITLE, text: title }),
    new Paragraph({ heading: HeadingLevel.HEADING_1, text: section }),
    new Paragraph(body),
    new Paragraph({ children: [
      new TextRun('查阅'),
      new ExternalHyperlink({ link: articleLink, children: [new TextRun('活动来源')] }),
      new TextRun('了解详细安排。'),
    ] }),
    new Paragraph({ children: [new ImageRun({ type: 'png', data: wordPhoto, transformation: { width, height } })] }),
    new Paragraph('现场照片由活动组提供。'),
  ] }] });
  word = await Packer.toBuffer(doc);
  dist = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-news-intake-'));
  // Only compile the existing writer fixture. The app Webpack config loads local .env settings.
  await new Promise((resolve, reject) => webpack({
    mode: 'development',
    context: root,
    devtool: false,
    entry: './scripts/fixtures/news-writer-switch.jsx',
    output: { path: dist, filename: 'main.js', publicPath: '/' },
    resolve: { extensions: ['.ts', '.tsx', '.js', '.jsx'] },
    module: { rules: [
      { test: /\.[jt]sx?$/, exclude: /node_modules/, use: { loader: 'babel-loader', options: {
        cwd: root, configFile: false, babelrc: false,
        presets: [['@babel/preset-react', { runtime: 'automatic' }], '@babel/preset-typescript'],
      } } },
      { test: /\.css$/, use: ({ resource }) => ['style-loader', 'css-loader',
        ...(resource === path.join(root, 'src/ui/liquidGlassKit.css') ? ['postcss-loader'] : [])] },
    ] },
    plugins: [new HtmlWebpackPlugin({ templateContent: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><div class="mamage-toast-root"><div role="alert" aria-atomic="false"></div><div role="status" aria-atomic="true"></div></div></body></html>' })],
  }, (error, stats) => error || stats.hasErrors()
    ? reject(error || new Error(stats.toString({ all: false, errors: true }))) : resolve()));
  server = createServer({ distDirectory: dist });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  // Use the CSS glass fallback so software WebGL cannot stall dialog clicks in headless CI.
  browser = await chromium.launch({ args: ['--disable-webgl'] });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  if (dist) await fs.rm(dist, { recursive: true, force: true });
});

async function offlineWriter(run) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const errors = [], writes = [], external = [];
  try {
    await context.route('**/*', route => {
      const http = route.request();
      const url = new URL(http.url());
      if (url.origin !== base) {
        external.push(url.href);
        return route.abort();
      }
      if (url.pathname === '/api/ai/news/capabilities') {
        return route.fulfill({ json: { channels: [{ key: 'press_release', name: '新闻稿' }],
          generationAvailable: false, reason: unavailable } });
      }
      if (url.pathname.startsWith('/api/')) {
        if (http.method() !== 'GET') writes.push(`${http.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: {} });
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.getByRole('status').filter({ hasText: unavailable }).waitFor();
    assert.equal(await button(page, '生成初稿').isEnabled(), false);
    assert.equal(await button(page, '导入文稿').isEnabled(), true);
    assert.equal(await button(page, '直接写稿').isEnabled(), true);
    await run(page);
  } finally {
    await context.close();
    assert.deepEqual(errors, [], 'editor runtime errors');
    assert.deepEqual(writes, [], 'the manual path must not write to the API');
    assert.deepEqual(external, [], 'import and preview must not request external assets');
  }
}

function button(scope, name) {
  return scope.getByRole('button', { name, exact: true });
}

function result(page) {
  return page.getByRole('region', { name: '稿件', exact: true });
}

function paragraph(page) {
  return result(page).getByRole('textbox', { name: '正文段落 1', exact: true });
}

function material(page) {
  return page.getByRole('textbox', { name: '采访记录', exact: true });
}

async function chooseManuscript(page, file) {
  const chosen = page.waitForEvent('filechooser');
  await button(page, '导入文稿').click();
  await (await chosen).setFiles(file);
  return page.getByRole('dialog', { name: '导入文稿', exact: true });
}

async function chooseWord(page) {
  const dialog = await chooseManuscript(page, {
    name: fileName, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: word,
  });
  await dialog.getByText(title, { exact: true }).waitFor();
  await dialog.getByText('未确认的 1 张配图将略过。', { exact: true }).waitFor();
  assert.match(await dialog.innerText(), new RegExp(section));
  return dialog;
}

async function mockWordPhotoPermissions(page, lookup) {
  await page.route('**/api/photos/station-items', async route => {
    const request = route.request();
    assert.equal(request.method(), 'POST');
    assert.equal(request.headers()['x-mamage-unit-id'], '82');
    const { photoIds, projection } = request.postDataJSON();
    await route.fulfill({ json: { items: photoIds.flatMap(id => lookup(id, projection) || []) } });
  });
}

async function savedDraft(page, text) {
  await page.waitForFunction(({ key, text }) => JSON.parse(localStorage.getItem(key) || '{}')
    .channelContent?.press_release?.markdownText.includes(text), { key: draftKey, text });
  return page.evaluate(key => JSON.parse(localStorage.getItem(key)), draftKey);
}

test('AI 未配置时从文件选择器导入 Word，预览正文与链接，再编辑、撤销并刷新', async () => offlineWriter(async page => {
  const dialog = await chooseWord(page);
  await button(dialog, '直接编辑').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await paragraph(page).innerText(), body);

  await result(page).getByRole('tab', { name: '预览', exact: true }).click();
  const preview = result(page).getByRole('tabpanel', { name: '稿件预览' });
  await preview.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor();
  await preview.getByRole('heading', { name: section, exact: true, level: 2 }).waitFor();
  assert.equal(await preview.getByRole('link', { name: '活动来源' }).getAttribute('href'), articleLink);
  assert.equal(await preview.getByRole('img').count(), 0, 'Word 图片不会混入图库或预览');
  await preview.getByText('现场照片由活动组提供。', { exact: true }).waitFor();

  await result(page).getByRole('tab', { name: '编辑', exact: true }).click();
  await paragraph(page).fill(revised);
  assert.equal(await paragraph(page).innerText(), revised);
  await button(result(page), '撤销编辑').click();
  assert.equal(await paragraph(page).innerText(), body);
  const saved = await savedDraft(page, body);
  assert.deepEqual(saved.selectedPhotos, []);
  assert.match(saved.channelContent.press_release.markdownText, /\[活动来源\]\(<https:\/\/example\.invalid\/news\/source>\)/);
  await page.reload();
  await paragraph(page).waitFor();
  assert.equal(await paragraph(page).innerText(), body);
}));

test('Word 配图只在手动确认后带入原文，替换可以撤销，刷新不存文档图片', async () => offlineWriter(async page => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route('**/api/projects/list**', route => route.fulfill({ json: { list: [{ id: 33, projectName: '活动拍摄', photoCount: 1 }] } }));
  await page.route('**/api/photos?**', route => route.fulfill({ json: { list: [{
    id: 52, projectId: 33, url: '/api/image/52.png?ma=test', thumbUrl: '/api/image/52-thumb.png?ma=test',
  }] } }));
  await page.route('**/api/image/**', route => route.fulfill({ contentType: 'image/png', body: pixel }));
  await mockWordPhotoPermissions(page, id => id === 52 && [{
    id, projectId: 33, url: '/api/image/52.png?ma=fresh',
  }]);
  await material(page).fill('此前保存的材料');
  await button(page, '直接编辑原文').click();
  await button(page, '补充材料 / 重新生成').click();
  const dialog = await chooseWord(page);
  await button(dialog, '匹配图库照片').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByText('活动拍摄', { exact: true }).click();
  await button(picker, '选择照片 52').click();
  await button(picker, '使用所选照片').click();
  await dialog.getByRole('img', { name: '文档图 1' }).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.equal(await button(dialog, '匹配图库照片 52').getAttribute('aria-pressed'), 'false');
  await button(dialog, '匹配图库照片 52').click();
  await button(dialog, '取消匹配').click();
  await dialog.getByText('未确认的 1 张配图将略过。', { exact: true }).waitFor();
  await button(dialog, '匹配图库照片 52').click();
  await button(dialog, '取消匹配').waitFor();
  await button(dialog, '替换本稿').click();
  await dialog.waitFor({ state: 'hidden' });
  const saved = await savedDraft(page, body);
  assert.deepEqual(saved.selectedPhotos.map(item => item.id), [52]);
  assert.doesNotMatch(JSON.stringify(saved), /blob:|data:image|PHOTO:52/);
  const md = saved.channelContent.press_release.markdownText;
  assert.match(md, /52\.png\?ma=fresh/);
  assert.ok(md.indexOf('/api/image/52.png') > md.indexOf('活动来源'));
  assert.ok(md.indexOf('/api/image/52.png') < md.indexOf('现场照片由活动组提供'));
  await button(result(page), '撤销编辑').click();
  const previous = await savedDraft(page, '此前保存的材料');
  assert.deepEqual(previous.selectedPhotos, []);
  await button(result(page), '重做编辑').click();
  await savedDraft(page, body);
  await page.reload();
  await page.locator('.news-markdown-editor img[src*="/api/image/52.png"]').waitFor();
}));

test('正文单选换图保留手写图题和位置，撤销、重做和刷新只用已核验的原片', async () => offlineWriter(async page => {
  const photo = (id, version) => ({ id, projectId: 33, url: `/api/image/${id}.png?ma=${version}` });
  const calls = [];
  await page.route('**/api/projects/list**', route => route.fulfill({ json: { list: [{ id: 33, projectName: '活动拍摄', photoCount: 2 }] } }));
  await page.route('**/api/photos?**', route => route.fulfill({ json: { list: [photo(72, 'preview'), photo(73, 'preview')] } }));
  await page.route('**/api/image/**', route => route.fulfill({ contentType: 'image/png', body: pixel }));
  await mockWordPhotoPermissions(page, (id, projection) => {
    assert.equal(projection, 'editor');
    calls.push(id);
    return photo(id, 'current' + calls.length);
  });
  await material(page).fill(body);
  await button(page, '直接编辑原文').click();
  await savedDraft(page, body);
  await page.evaluate(({ key, picture, body }) => {
    const saved = JSON.parse(localStorage.getItem(key));
    saved.selectedPhotos = [picture];
    saved.channelContent.press_release.markdownText = body + '\n\n![现场交流](' + picture.url + '#mamage-photo=71)\n\n活动结束。';
    localStorage.setItem(key, JSON.stringify(saved));
  }, { key: draftKey, picture: photo(71, 'old'), body });
  await page.reload();
  const article = result(page);
  const image = article.locator('.news-edit-photo img');
  await image.waitFor();
  const block = button(article, '编辑第 2 个内容块');
  await block.hover();
  await block.click();
  await button(page, '更换此图').click();
  const picker = page.getByRole('dialog', { name: '选择替换照片' });
  await picker.getByRole('button', { name: /活动拍摄/ }).click();
  const confirm = button(picker, '确认更换');
  assert.ok(await confirm.isDisabled());
  assert.equal(await button(picker, '选择本页').count(), 0);
  await button(picker, '选择照片 72').click();
  await button(picker, '选择照片 73').click();
  assert.equal(await button(picker, '选择照片 72').getAttribute('aria-pressed'), 'false');
  await confirm.click();
  await picker.waitFor({ state: 'hidden' });
  const check = async (id, version) => {
    const saved = await savedDraft(page, id + '.png?ma=current' + version);
    const content = saved.channelContent.press_release;
    assert.match(content.markdownText, /同学分组展示作品[\s\S]+!\[现场交流\]\([^)]+\)[\s\S]+活动结束。/);
    assert.deepEqual(content.photos.map(item => item.id), [id]);
    assert.equal(await image.count(), 1);
    assert.ok((await image.getAttribute('src')).includes(id + '.png?ma=current' + version));
  };
  await check(73, 1);
  await button(article, '撤销编辑').click();
  await check(71, 2);
  await button(article, '重做编辑').click();
  await check(73, 3);
  assert.deepEqual(calls, [73, 71, 73]);
  await page.reload();
  await image.waitFor();
  await check(73, 3);
}));

test('手机 Word 导入一键比对本稿配图，仍可更换候选、逐图确认及撤销', async () => offlineWriter(async page => {
  const galleryPhoto = id => ({
    id, projectId: 33, url: `/api/image/${id}.png?ma=test`, thumbUrl: `/api/image/${id}-thumb.png?ma=test`,
  });
  const selected = [galleryPhoto(52), galleryPhoto(53)];
  const rechecked = [];
  let undoing = false;
  await mockWordPhotoPermissions(page, (id, projection) => {
    if (undoing) rechecked.push([id, projection]);
    const photo = selected.find(photo => photo.id === id);
    return undoing && photo ? { ...photo, url: photo.url.replace('ma=test', 'ma=renewed') } : photo;
  });
  const compared = [];
  await page.route('**/api/image/**', route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.resourceType() === 'fetch') compared.push(pathname);
    return route.fulfill({ contentType: 'image/png', body: pathname.startsWith('/api/image/52') ? wordPhoto : pixel });
  });
  await page.route('**/api/projects/list**', route => route.fulfill({ json: { list: [] } }));
  await page.setViewportSize({ width: 320, height: 800 });
  const previousText = '本稿已有一段原文。';
  await material(page).fill(previousText);
  await button(page, '直接编辑原文').click();
  await savedDraft(page, previousText);
  await page.evaluate(({ key, selected, incompatible }) => {
    const stored = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...stored, selectedPhotos: [...selected, ...incompatible] }));
  }, { key: draftKey, selected, incompatible: [
    { ...galleryPhoto(60), mediaType: 'video' },
    { ...galleryPhoto(61), uploadPlaceholder: true },
    { id: 62, url: '/api/image/62.png' },
  ] });
  await page.reload();
  assert.equal(await paragraph(page).innerText(), previousText);
  await button(page, '补充材料 / 重新生成').click();

  const dialog = await chooseWord(page);
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  const review = dialog.getByRole('region', { name: '匹配文档配图' });
  const compare = button(review, '用本稿 2 张照片比对');
  await compare.click();
  assert.equal(await picker.count(), 0);
  assert.deepEqual(await review.getByRole('button', { name: /^匹配图库照片 / }).evaluateAll(
    buttons => buttons.map(control => control.getAttribute('aria-label'))), ['匹配图库照片 52', '匹配图库照片 53']);
  await review.getByRole('status').filter({ hasText: '已标出相似照片，请核对后点选。' }).waitFor();
  assert.deepEqual(compared.sort(), ['/api/image/52-thumb.png', '/api/image/53-thumb.png']);
  await dialog.getByText('未确认的 1 张配图将略过。', { exact: true }).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));

  await button(review, '更换候选照片').click();
  await button(picker, '移除照片 52').click();
  await button(picker, '使用所选照片').click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await button(review, '匹配图库照片 52').count(), 0);
  const candidate = button(review, '匹配图库照片 53');
  assert.equal(await candidate.getAttribute('aria-pressed'), 'false');
  await candidate.click();
  await button(review, '取消匹配').waitFor();
  assert.equal(await candidate.getAttribute('aria-pressed'), 'true');
  await button(review, '取消匹配').click();
  assert.equal(await candidate.getAttribute('aria-pressed'), 'false');
  await candidate.click();
  await button(review, '取消匹配').waitFor();

  await button(dialog, '替换本稿').click();
  const saved = await savedDraft(page, body);
  const markdown = saved.channelContent.press_release.markdownText;
  assert.match(markdown, /\/api\/image\/53\.png/);
  assert.doesNotMatch(markdown, /\/api\/image\/52\.png|blob:|data:image/);
  assert.deepEqual(saved.selectedPhotos.slice(0, 2).map(photo => photo.id), [52, 53]);
  undoing = true;
  await button(result(page), '撤销编辑').click();
  const previous = await savedDraft(page, previousText);
  assert.equal(previous.channelContent.press_release.markdownText, previousText);
  assert.deepEqual(rechecked, [52, 53, 60, 61, 62].map(id => [id, 'editor']));
  assert.deepEqual(previous.selectedPhotos.map(photo => photo.id), [52, 53],
    '撤销不应重新引入服务端已排除的视频、占位图或失效图片');
  assert.ok(previous.selectedPhotos.every(photo => photo.url.endsWith('ma=renewed')), '撤销采用当前授权的图片地址');
}));

test('Word 配图权限撤回时不确认，重试采用新核验的本地或外部地址', async () => offlineWriter(async page => {
  const externalUrl = 'https://gallery.example.invalid/fresh/52.png';
  const galleryPhoto = { id: 52, projectId: 33, url: '/api/image/52.png?ma=expired' };
  let photoRevoked = false;
  let pickerLookups = 0;
  let approvedUrl, stationLookups = 0, detailLookups = 0, deniedMedia = 0;
  await page.route(externalUrl, route => route.fulfill({ contentType: 'image/png', body: wordPhoto }));
  await page.route('**/api/image/52.png?ma=expired', route => {
    deniedMedia++;
    return route.fulfill({ status: 403 });
  });
  await page.route('**/fixture-media/52.png', route => route.fulfill({ contentType: 'image/png', body: wordPhoto }));
  await page.route('**/api/projects/list**', route => route.fulfill({ json: { list: [{ id: 33, projectName: '含过期照片的相册' }] } }));
  await page.route('**/api/photos?**', route => route.fulfill({ json: { list: [galleryPhoto] } }));
  await mockWordPhotoPermissions(page, (id, projection) => {
    assert.equal(id, 52);
    if (projection === 'editor') pickerLookups++;
    else stationLookups++;
    return photoRevoked ? null : galleryPhoto;
  });
  await page.route('**/api/photos/52', route => {
    assert.equal(route.request().method(), 'GET');
    assert.equal(route.request().headers()['x-mamage-unit-id'], '82');
    detailLookups++;
    return approvedUrl
      ? route.fulfill({ json: { id: 52, projectId: 33, url: approvedUrl } })
      : route.fulfill({ status: 404, json: { error: 'PHOTO_NOT_FOUND' } });
  });

  const dialog = await chooseWord(page);
  await button(dialog, '匹配图库照片').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByText('含过期照片的相册', { exact: true }).click();
  await button(picker, '选择照片 52').click();
  await button(picker, '使用所选照片').click();
  await picker.waitFor({ state: 'hidden' });
  photoRevoked = true;
  const candidate = button(dialog, '匹配图库照片 52');
  await dialog.getByText('请点选对应照片，也可略过。', { exact: true }).waitFor();
  assert.ok(deniedMedia > 0);
  await candidate.click();
  await dialog.getByRole('alert').getByText('这张图库照片已不可用，请更换照片或略过。').waitFor();
  assert.equal(await candidate.getAttribute('aria-pressed'), 'false');
  await dialog.getByText('未确认的 1 张配图将略过。', { exact: true }).waitFor();

  approvedUrl = '/fixture-media/52.png';
  await candidate.click();
  const confirmed = dialog.getByRole('img', { name: '图 1 已确认的图库照片' });
  await confirmed.waitFor();
  assert.equal(new URL(await confirmed.getAttribute('src'), base).pathname, approvedUrl);
  await button(dialog, '取消匹配').click();

  approvedUrl = externalUrl;
  await candidate.click();
  await confirmed.waitFor();
  assert.equal(await confirmed.getAttribute('src'), externalUrl);
  await button(dialog, '直接编辑').click();
  const md = (await savedDraft(page, body)).channelContent.press_release.markdownText;
  assert.ok(md.includes(externalUrl));
  assert.doesNotMatch(md, /ma=expired/);
  assert.equal(pickerLookups, 1);
  assert.equal(stationLookups, 3);
  assert.equal(detailLookups, 3);
}));

test('Word 手机原片按每处旋转比对，同一图库图保留两处替代文字', async () => offlineWriter(async page => {
  const camera = await sharp(wordPhoto).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
  const upright = await sharp(camera).autoOrient().jpeg({ quality: 95 }).toBuffer();
  const rotated = await sharp(upright).rotate(90).jpeg({ quality: 95 }).toBuffer();
  const gallery = [52, 53].map(id => ({ id, url: `/api/image/${id}.jpg?ma=fixture` }));
  await page.route('**/api/image/*.jpg?ma=fixture', route => route.fulfill({
    contentType: 'image/jpeg', body: new URL(route.request().url()).pathname.endsWith('/52.jpg') ? upright : rotated,
  }));
  await mockWordPhotoPermissions(page, id => gallery.find(photo => photo.id === id));
  await page.setViewportSize({ width: 390, height: 800 });
  await page.evaluate(({ key, gallery }) => {
    localStorage.setItem(key, JSON.stringify({ selectedPhotos: gallery, selectedChannels: ['press_release'] }));
  }, { key: draftKey, gallery });
  await page.reload();

  function drawing(description, rotation) {
    return new Paragraph({ children: [new ImageRun({ type: 'jpg', data: camera,
      transformation: { width: 180, height: 120, rotation },
      altText: { name: description, description, title: description },
    })] });
  }
  const buffer = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph({ heading: HeadingLevel.TITLE, text: title }),
    new Paragraph(body), drawing('竖拍展板', 0), new Paragraph('以下按 Word 内旋转核对。'), drawing('横置[展板] <说明> &amp;', 90),
  ] }] }));
  const dialog = await chooseManuscript(page, { name: fileName, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer });
  await button(dialog, '用本稿 2 张照片比对').click();
  const recommendation = dialog.getByRole('button', { name: /^匹配图库照片 / }).filter({ hasText: '相似' });
  await recommendation.waitFor();
  assert.equal(await recommendation.getAttribute('aria-label'), '匹配图库照片 52');
  await button(dialog, '匹配图库照片 52').click();
  const second = dialog.getByRole('img', { name: '文档图 2' });
  await second.waitFor();
  assert.equal(await second.evaluate(image => getComputedStyle(image).transform), 'matrix(0, 1, -1, 0, 0, 0)');
  assert.equal(await recommendation.getAttribute('aria-label'), '匹配图库照片 53');
  // The author's manual choice overrides the suggestion and uses the same photo twice.
  await button(dialog, '匹配图库照片 52').click();
  await dialog.getByText('文档配图 · 已确认 2/2', { exact: true }).waitFor();
  await button(dialog, '直接编辑').click();
  const md = (await savedDraft(page, body)).channelContent.press_release.markdownText;
  assert.match(md, /!\[竖拍展板\]\(.*52\.jpg[^\n]*\).*以下按 Word 内旋转核对。.*!\[横置[^\n]*52\.jpg/s);
  for (const description of ['竖拍展板', '横置[展板] <说明> &amp;']) {
    await result(page).getByRole('img', { name: description, exact: true }).waitFor();
  }
}));

test('空白写作台可将 Word 用作材料，手写和导入仍可使用', async () => offlineWriter(async page => {
  const dialog = await chooseWord(page);
  await button(dialog, '用作材料').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.ok((await material(page).inputValue()).startsWith(`${title}\n\n${section}`));
  assert.equal(await page.getByRole('textbox', { name: '新闻标题' }).inputValue(), '');
  assert.equal(await page.getByRole('textbox', { name: '新闻导语' }).inputValue(), '', '取用材料不应填充正文');
  assert.equal(await paragraph(page).count(), 0, '取用材料不应进入成稿编辑');
  assert.equal(await button(page, '直接编辑原文').isEnabled(), true);
  assert.equal(await button(page, '导入文稿').isEnabled(), true);
  assert.equal(await button(page, '生成初稿').isEnabled(), false);
}));

test('已有手写原文时，取消或追加为材料会保留正文；替换本稿可撤销', async () => offlineWriter(async page => {
  await material(page).fill('原有采访材料。');
  await button(page, '直接编辑原文').click();
  const original = '这是编辑已核实的手写正文。';
  await paragraph(page).fill(original);
  await result(page).getByRole('textbox', { name: '稿件标题', exact: true }).fill('已有手写标题');

  await button(page, '补充材料 / 重新生成').click();
  let dialog = await chooseWord(page);
  await dialog.getByText('替换后可撤销。追加材料会保留现有正文。', { exact: true }).waitFor();
  await button(dialog, '取消').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await material(page).inputValue(), '原有采访材料。');
  assert.equal(await paragraph(page).innerText(), original);

  dialog = await chooseWord(page);
  await button(dialog, '追加为材料').click();
  await dialog.waitFor({ state: 'hidden' });
  const appended = await material(page).inputValue();
  assert.ok(appended.startsWith(`原有采访材料。\n\n${title}`));
  for (const text of [section, body, '活动来源']) assert.ok(appended.includes(text), `追加材料应保留：${text}`);
  assert.equal(await paragraph(page).innerText(), original);
  assert.equal(await result(page).getByRole('textbox', { name: '稿件标题', exact: true }).inputValue(), '已有手写标题');

  dialog = await chooseWord(page);
  await button(dialog, '替换本稿').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await paragraph(page).innerText(), body);
  await button(result(page), '撤销编辑').click();
  assert.equal(await paragraph(page).innerText(), original);
  assert.equal(await result(page).getByRole('textbox', { name: '稿件标题', exact: true }).inputValue(), '已有手写标题');
  await page.reload();
  assert.equal(await paragraph(page).innerText(), original);
  await button(page, '补充材料 / 重新生成').click();
  assert.equal(await material(page).inputValue(), appended);
}));

test('Word 文档标题与正文一级标题应在编辑及保存后保持独立', async () => offlineWriter(async page => {
  // Import saves the draft before the lazy editor mounts. Exercise that ordering even on a fast machine.
  const editorGate = Promise.withResolvers();
  await page.route('**/news-article-editor*.js', route => editorGate.promise.then(() => route.fallback()));
  await button(await chooseWord(page), '直接编辑').click();
  const before = await savedDraft(page, body).finally(editorGate.resolve);
  const titleField = result(page).getByRole('textbox', { name: '稿件标题', exact: true });
  await titleField.waitFor({ state: 'visible' });
  const visibleTitle = await titleField.evaluateAll(nodes => nodes.map(node => node.value ?? node.textContent));
  await paragraph(page).fill(revised);
  const after = await savedDraft(page, revised);
  assert.deepEqual({
    importedTitle: before.channelContent.press_release.title,
    visibleTitle,
    titleAfterBodyEdit: after.channelContent.press_release.title,
    bodyHeadingRetained: after.channelContent.press_release.markdownText.split('\n').includes(`## ${section}`),
  }, {
    importedTitle: title, visibleTitle: [title], titleAfterBodyEdit: title, bodyHeadingRetained: true,
  });
}));

for (const [extension, marker, mimeType] of [['md', '# ', 'text/markdown'], ['txt', '标题：', 'text/plain']]) {
  test(`带明确标题的 .${extension} 文稿在编辑正文后保留原题`, async () => offlineWriter(async page => {
    const dialog = await chooseManuscript(page, {
      name: `活动记录.${extension}`, mimeType,
      buffer: Buffer.from(`${marker}${title}\n\n# ${section}\n\n${body}`),
    });
    await button(dialog, '直接编辑').click();
    assert.equal(await result(page).getByRole('textbox', { name: '稿件标题', exact: true }).inputValue(), title);
    await paragraph(page).fill(revised);
    const saved = (await savedDraft(page, revised)).channelContent.press_release;
    assert.equal(saved.title, title);
    assert.ok(saved.markdownText.split('\n').includes(`## ${section}`));
  }));
}

test('导出长图保留 Word 标题，拒绝无权导出，截图服务不可用时可在本机生成', async () => offlineWriter(async page => {
  const calls = [];
  let status = 200;
  await page.route('**/api/ai/news/render-preview', route => {
    const req = route.request();
    calls.push({ unit: req.headers()['x-mamage-unit-id'], body: req.postDataJSON() });
    return status === 200
      ? route.fulfill({ contentType: 'image/png', body: pixel })
      : route.fulfill({ status, json: { message: '当前工作区无导出权限' } });
  });
  const dialog = await chooseWord(page);
  await button(dialog, '直接编辑').click();
  await result(page).getByRole('tab', { name: '预览', exact: true }).click();
  const download = button(result(page), '导出长图');
  await download.click();
  const preview = page.getByRole('dialog', { name: '预览长图' });
  await preview.waitFor();
  assert.equal(calls[0].unit, '82');
  assert.match(calls[0].body.html, new RegExp('<h1>' + title + '</h1>'));
  assert.ok(calls[0].body.html.includes(body));
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    button(preview, '下载图片').click(),
  ]);
  assert.equal(file.suggestedFilename(), title + '.png');
  assert.deepEqual(await fs.readFile(await file.path()), pixel);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });
  status = 403;
  await download.click();
  await page.getByText('当前工作区无导出权限', { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  status = 501;
  await download.click();
  const image = preview.getByRole('img');
  await image.waitFor();
  assert.ok(await image.evaluate(async el => {
    await el.decode();
    return el.naturalWidth >= 720 && el.naturalHeight > 100;
  }));
  assert.equal(calls.length, 3);
}));

test('手机导入长稿，读到末段收起后回到开头，摘要不残留 Markdown 标记', async () => offlineWriter(async page => {
  await page.setViewportSize({ width: 390, height: 844 });
  const lines = Array.from({ length: 60 }, (_, i) => `第${i + 1}段，校友分享在校期间参与项目的经历。`);
  const dialog = await chooseManuscript(page, {
    name: '采访稿.md', mimeType: 'text/markdown',
    buffer: Buffer.from(['# 校友交流日', '## 现场交流', ...lines].join('\n\n')),
  });
  const more = button(dialog, '展开全文');
  await more.waitFor();
  const id = await more.getAttribute('aria-controls');
  const body = dialog.locator(`p[id="${id}"]`);
  assert.match(await body.textContent(), /^现场交流 第1段/);
  await more.click();
  const scroll = await body.evaluate(node => {
    node.scrollTop = node.scrollHeight;
    return node.scrollTop;
  });
  assert.ok(scroll > 0);
  assert.ok((await body.textContent()).includes(lines.at(-1)));
  await button(dialog, '收起正文').click();
  await more.waitFor();
  assert.equal(await body.evaluate(node => node.scrollTop), 0);
  assert.match(await body.textContent(), /^现场交流 第1段/);
  await more.click();
  assert.equal(await body.evaluate(node => node.scrollTop), 0);
}));

test('手机 eventSpec Word 导入确认保留行列、合并表头和降级提示', async () => offlineWriter(async page => {
  const cell = (text, options = {}) => new TableCell({ ...options, children: [new Paragraph(text)] });
  const row = (values, tableHeader = false) => new TableRow({ tableHeader, children: values.map(text => cell(text)) });
  const headings = ['时间', '环节', '地点', '带队教师', '分工', '备注'];
  const session = ['09:30', '学生交流', '主会场', '周老师', '引导签到', '携带学生证'];
  const doc = new Document({ sections: [{ children: [
    new Paragraph({ heading: HeadingLevel.TITLE, text: '活动执行安排' }),
    new Paragraph('按下表核对活动安排。'),
    new Table({ rows: [row(headings, true), row(session)] }),
    new Table({ rows: [
      new TableRow({ tableHeader: true, children: [cell('人员分工', { columnSpan: 2 })] }),
      row(['签到', '场务组']),
    ] }),
    new Table({ rows: [row(['旧表左列', '旧表右列'], true), row(['左列内容', '右列内容'])] }),
  ] }] });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(doc));
  const xml = await zip.file('word/document.xml').async('string');
  const withLegacyLayout = xml.replace(/<w:trPr><w:tblHeader\/><\/w:trPr>/g, (header, offset) =>
    offset > xml.indexOf('人员分工') ? header.replace('</w:trPr>', '<w:gridBefore w:val="1"/></w:trPr>') : header);
  assert.notEqual(withLegacyLayout, xml, 'the last table exercises Word layout fallback');
  zip.file('word/document.xml', withLegacyLayout);
  const file = { name: 'eventSpec.docx', buffer: await zip.generateAsync({ type: 'nodebuffer' }),
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const dialog = await chooseManuscript(page, file);
    await dialog.getByText('活动执行安排', { exact: true }).waitFor();
    assert.deepEqual(await dialog.getByRole('status').filter({ hasText: '表格的行列或合并布局无法完整导入' }).allTextContents(),
      ['有 1 个表格的行列或合并布局无法完整导入。已按原顺序保留可读取的内容，请核对。']);
    const table = dialog.getByRole('table');
    assert.equal(await table.count(), 3);
    assert.deepEqual(await table.nth(0).getByRole('columnheader').allTextContents(), headings);
    assert.deepEqual(await table.nth(0).getByRole('cell').allTextContents(), session);
    assert.equal(await table.nth(1).getByRole('columnheader', { name: '人员分工' }).getAttribute('colspan'), '2');
    assert.deepEqual((await table.nth(2).getByRole('cell').allTextContents()).map(value => value.trim()), ['左列内容', '右列内容']);
    const firstTable = dialog.getByRole('region', { name: '表格 1', exact: true });
    await firstTable.focus();
    assert.ok(await firstTable.evaluate(el => el.scrollWidth > el.clientWidth));
    await firstTable.press('ArrowRight');
    await page.waitForFunction(el => el.scrollLeft > 0, await firstTable.elementHandle());
    assert.ok(await dialog.evaluate(el => el.getBoundingClientRect().width <= innerWidth && el.scrollWidth <= el.clientWidth + 1));
    await button(dialog, width === 320 ? '取消' : '直接编辑').click();
    await dialog.waitFor({ state: 'detached' });
    if (width === 320) {
      assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.press_release, draftKey), undefined);
    } else {
      const imported = (await savedDraft(page, '学生交流')).channelContent.press_release;
      assert.match(imported.markdownText, /<th colspan="2">/);
      assert.match(imported.markdownText, /左列内容.*右列内容/s);
    }
  }
}));

test('长文编辑器只在编辑时加载，失败后仍能改源码并恢复到最新正文', async () => offlineWriter(async page => {
  const script = 'news-article-editor';
  const preload = await page.evaluate(name => performance.getEntriesByType('resource')
    .some(item => new URL(item.name).pathname.includes(name)), script);
  assert.equal(preload, false, 'collecting material should not load the article editor');
  let attempts = 0;
  await page.route('**/' + script + '*.js', route => ++attempts === 1 ? route.abort() : route.continue());
  await material(page).fill(body);
  await button(page, '直接编辑原文').click();
  const retry = button(page, '重试加载编辑器');
  await retry.waitFor();
  assert.equal(attempts, 1);
  await result(page).getByText('源码与导出', { exact: true }).click();
  const source = result(page).getByRole('textbox', { name: '稿件正文', exact: true });
  assert.ok((await source.inputValue()).includes(body));
  await source.fill(revised);
  await savedDraft(page, revised);
  await retry.click();
  await paragraph(page).waitFor();
  assert.equal(attempts, 2);
  assert.equal(await paragraph(page).innerText(), revised);
  assert.equal(await retry.count(), 0);
}));
