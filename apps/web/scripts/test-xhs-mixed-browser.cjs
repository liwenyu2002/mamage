// node apps/web/scripts/test-xhs-mixed-browser.cjs [dist]
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const JSZip = require('jszip');
const sharp = createRequire(path.resolve(__dirname, '../../server/package.json'))('sharp');
const { runCases } = require('./test-studio-entry-budget.cjs');

const key = 'mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const album = { id: 210, projectName: '校园开放日相册', photoCount: 2 };
const photos = [109, 102].map(id => ({
  id, projectId: album.id, type: 'normal', url: '/api/image/photo-' + id + '.png?ma=fixture',
  thumbUrl: '/api/image/thumb-' + id + '.png?ma=fixture',
}));
// 图题来自编辑过的旧稿，图库重新授权时只返回素材。
const authored = photos.map(photo => ({ ...photo, manuscriptCaption: photo.id === 109 ? '学生演示机器人' : '新生体验操控' }));
const draft = { manual: true, markdownText: '开放日回顾。', photos: authored,
  extra: { plainBody: true, deliveryPhotoIds: [109, 102] } };
const seed = { [key]: { activeChannelKey: 'xiaohongshu', selectedChannels: ['xiaohongshu'],
  channelContent: { xiaohongshu: draft } } };
const title = '开放日现场', body = '同学们带着新生体验机器人操控。';
const heading = '动手试一试', copy = '先看演示，再来挑战。';

async function run(page) {
  const deliveries = [], reads = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => errors.push(new URL(request.url()).pathname));
  const images = new Map();
  for (const [id, background] of [[109, '#df3020'], [102, '#2070df']]) {
    images.set(id, await sharp({ create: { width: 80, height: 120, channels: 3, background } }).png().toBuffer());
  }
  const base = new URL(page.url()).origin;
  await page.route(base + '/api/projects/list*', route => route.fulfill({ json: { list: [album], total: 1, hasMore: false } }));
  await page.route(url => url.origin === base && url.pathname === '/api/photos',
    route => route.fulfill({ json: { list: photos, hasMore: false } }));
  await page.route(base + '/api/photos/station-items', route => {
    const { photoIds } = route.request().postDataJSON();
    return route.fulfill({ json: { items: photoIds.map(id => photos.find(photo => photo.id === id)) } });
  });
  await page.route(base + '/api/photos/delivery-sources', route => {
    const request = route.request().postDataJSON();
    deliveries.push(request);
    return route.fulfill({ json: { items: request.photoIds.map(id => ({
      id, url: '/api/image/delivery-' + id + '.png?original=1&ma=fixture',
    })) } });
  });
  await page.route(base + '/api/image/**', route => {
    const [, kind, id] = new URL(route.request().url()).pathname.match(/\/(thumb|photo|delivery)-(\d+)\.png$/);
    if (kind !== 'thumb') reads.push([kind, Number(id)]);
    return route.fulfill({ contentType: 'image/png', body: images.get(Number(id)) });
  });

  const editor = page.getByRole('tabpanel', { name: '编辑稿件' });
  await editor.getByLabel('笔记标题', { exact: true }).fill(title);
  await editor.getByLabel('笔记正文', { exact: true }).fill(body);
  await button(editor, '封面图').click();
  await button(editor, '设计配图').click();
  const dialog = page.getByRole('dialog', { name: '设计配图' });
  await dialog.getByLabel('图上标题', { exact: true }).fill(heading);
  await dialog.getByLabel('图上正文', { exact: true }).fill(copy);
  assert.equal(await button(dialog, '配图素材 1').getAttribute('aria-pressed'), 'true');
  await button(dialog, '配图素材 2').click();
  await button(dialog, '加入笔记').click();
  await dialog.waitFor({ state: 'hidden' });

  // 两张原片合成一页后，重新从相册添加原片，再把末张提到拼图前面。
  const strip = editor.getByRole('group', { name: '图片顺序' });
  await editor.locator('figure canvas').waitFor();
  assert.equal(await strip.count(), 0, '拼成一页后无多余的原片和缩略图');
  assert.equal(await button(editor, '编辑图卡').count(), 1);
  await button(editor, '从图库选图').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await button(picker, '相册').click();
  await picker.getByRole('button', { name: /校园开放日相册/ }).click();
  for (const id of [109, 102]) await button(picker, '选择照片 ' + id).click();
  await button(picker, '使用所选照片').click();
  await picker.waitFor({ state: 'hidden' });
  await button(editor, '选中第 3 张').click();
  await button(editor, '设为封面').click();
  await page.waitForFunction(key => {
    const pages = JSON.parse(localStorage.getItem(key))?.channelContent?.xiaohongshu?.extra?.xhsPages;
    return pages?.[0]?.photoId === 102 && pages[1]?.kind === 'card';
  }, key);
  const note = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu, key);
  assert.deepEqual(note.extra.xhsPages.map(p => p.photoId ?? p.kind), [102, 'card', 109]);
  const card = note.extra.xhsPages[1];
  assert.deepEqual([card.photoIds, card.title, card.body], [[109, 102], heading, copy]);
  assert.deepEqual(note.extra.deliveryPhotoIds, [102, 109]);
  assert.deepEqual(note.photos.map(p => p.id), [102, 109]);
  assert.deepEqual(reads, [], '拼图预览只加载缩略图');

  const captions = ['图片/01_封面：新生体验操控', '图片/03：学生演示机器人'];
  await editor.locator('.news-note-review summary').click();
  const lines = editor.locator('.news-note-captions p');
  await lines.first().waitFor();
  assert.deepEqual(await lines.allTextContents(), captions);
  await checkArchive(page, images, captions);
  assert.deepEqual(deliveries, [{ photoIds: [102, 109] }]);
  assert.deepEqual(reads.sort(), [['delivery', 102], ['delivery', 109]]);
  assert.deepEqual(errors, []);
}

async function checkArchive(page, images, captions) {
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, '下载图文包').click()]);
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  await file.delete();
  const zip = await JSZip.loadAsync(Buffer.concat(chunks), { checkCRC32: true });
  assert.equal(await zip.file('标题.txt').async('string'), title);
  assert.equal(await zip.file('正文.txt').async('string'), body);
  assert.equal(await zip.file('图题.txt').async('string'), captions.join('\n\n'));
  const names = ['图片/01_封面.png', '图片/02.png', '图片/03.png'];
  assert.deepEqual(zip.file(/^图片\//).map(entry => entry.name).sort(), names);
  const bytes = await Promise.all(names.map(name => zip.file(name).async('nodebuffer')));
  assert.ok(bytes[0].equals(images.get(102)) && bytes[2].equals(images.get(109)), '封面和末页应保留对应原片');
  const collage = sharp(bytes[1]);
  const { width, height } = await collage.metadata();
  assert.deepEqual([width, height], [1080, 1440]);
  // 两张竖图左右并排。采样照片内部，避开边框和文字。
  const row = await collage.extract({ left: 270, top: 360, width: 541, height: 1 }).removeAlpha().raw().toBuffer();
  assert.deepEqual([...row.subarray(0, 3), ...row.subarray(-3)], [223, 48, 32, 32, 112, 223]);
}

runCases([{ name: 'xhsMixed', route: 'xiaohongshu', seed, run }])
  .catch(error => { console.error(error); process.exitCode = 1; });
