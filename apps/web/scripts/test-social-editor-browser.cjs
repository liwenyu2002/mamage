const assert = require('node:assert/strict');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const JSZip = require('jszip');

const root = path.resolve(__dirname, '..');
const requireServer = createRequire(path.resolve(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const sharp = requireServer('sharp');
const origin = 'https://social-editor.fixture';
const token = 'isolated-social-editor';
const album = { id: 210, projectName: '校园开放日相册', photoCount: 12, eventDate: '2026-10-24' };
const selected = [109, 102, 111, 101, 107, 104, 110, 108, 103, 106, 105];
const photos = Array.from({ length: 12 }, (_, i) => ({
  id: 101 + i, projectId: album.id, type: 'normal', description: '开放日现场 ' + (i + 1),
  url: '/api/image/photo-' + (101 + i) + '.png', thumbUrl: '/api/image/thumb-' + (101 + i) + '.png',
}));
const material = '校园开放日周六在报告厅举行。学生展示了三个实践项目，随后与新生交流。';
const generatedTitle = '开放日现场纪实';
const generatedText = '同学们演示实践项目，并回答了新生的问题。';

async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: {
      input: path.join(root, 'scripts/fixtures/social-editor.jsx'),
    } },
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => '<link rel="stylesheet" href="/' + file.fileName + '">').join('');
  const darkTheme = readFileSync(path.join(root, 'src/ui/darkTheme.css'), 'utf8');
  const entry = output.find(file => file.isEntry).fileName;
  return {
    html: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      styles + '<style>' + darkTheme + '</style>' +
      '<div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div><div id="root"></div><script type="module" src="/' + entry + '"></script>',
    files: new Map(output.map(file => ['/' + file.fileName, file])),
  };
}

async function mockRequests(page, fixture, bytes, channel) {
  const errors = [], submissions = [], deliveries = [], albumReads = [], confirmations = [];
  const revoked = new Set();
  let polls = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const { pathname } = url;
    if (url.origin !== origin) {
      errors.push('Unexpected origin ' + url.origin);
      return route.abort();
    }
    if (pathname === '/function/' + channel) return route.fulfill({ contentType: 'text/html', body: fixture.html });
    const asset = fixture.files.get(pathname);
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'application/javascript' : 'text/css',
      body: asset.code || asset.source });

    const id = Number(pathname.match(/^\/api\/image\/(?:photo|thumb|delivery)-(\d+)\.png$/)?.[1]);
    if (bytes.has(id)) return revoked.has(id) ? route.fulfill({ status: 403 })
      : route.fulfill({ contentType: 'image/png', body: bytes.get(id) });
    if (req.headers()['x-mamage-unit-id'] !== '82') errors.push('Missing workspace header for ' + pathname);
    if (req.headers().authorization !== 'Bearer ' + token) errors.push('Missing fixture token for ' + pathname);
    if (pathname === '/api/projects/list') return route.fulfill({ json: { list: [album], total: 1, hasMore: false } });
    if (pathname === '/api/photos' && req.method() === 'GET') {
      albumReads.push([Number(url.searchParams.get('projectId')), url.searchParams.get('mediaType')]);
      return route.fulfill({ json: { list: photos, hasMore: false } });
    }
    if (pathname === '/api/photos/station-items' && req.method() === 'POST') {
      const { photoIds, projection } = req.postDataJSON();
      confirmations.push({ photoIds, projection });
      if (projection !== 'editor') return route.fulfill({ status: 400, json: { error: 'INVALID_PROJECTION' } });
      const byId = new Map(photos.map(photo => [photo.id, photo]));
      const items = photoIds.filter(id => byId.has(id) && !revoked.has(id)).map(id => {
        const photo = byId.get(id);
        return { ...photo, url: photo.url + '?ma=editor-fixture', thumbUrl: photo.thumbUrl + '?ma=editor-fixture' };
      });
      return route.fulfill({ json: { items } });
    }
    if (pathname === '/api/ai/news/capabilities') {
      return route.fulfill({ json: { generationAvailable: true, channels: [{ key: 'xiaohongshu' }, { key: 'weibo' }] } });
    }
    if (pathname === '/api/ai/news/generate/batch' && req.method() === 'POST') {
      submissions.push(req.postDataJSON());
      return route.fulfill({ status: 202, json: { batchId: 31, jobs: [{ jobId: 32, channelKey: channel }] } });
    }
    if (pathname === '/api/ai/news/batches/31' && req.method() === 'GET') {
      polls++;
      const ids = submissions[0].selectedPhotos.map(photo => Number(photo.id));
      const result = {
        title: generatedTitle,
        markdown: '# ' + generatedTitle + '\n\n' + generatedText + '\n\n' +
          ids.toReversed().map(photoId => '![活动配图](PHOTO:' + photoId + ')').join('\n\n'),
        photos: ids.map(id => ({ id })), extra: { hashtags: ['模型推荐'] },
      };
      return route.fulfill({ json: { status: 'succeeded', jobs: [{ jobId: 32, channelKey: channel, status: 'succeeded', result }] } });
    }
    if (pathname === '/api/ai/news/jobs/32/references' && req.method() === 'GET') {
      return route.fulfill({ json: { references: [] } });
    }
    if (pathname === '/api/photos/delivery-sources' && req.method() === 'POST') {
      const { photoIds } = req.postDataJSON();
      deliveries.push(photoIds);
      return route.fulfill({ json: { items: photoIds.map(id => ({ id, url: '/api/image/delivery-' + id + '.png?original=1&ma=fixture' })) } });
    }
    errors.push('Unexpected ' + req.method() + ' ' + pathname);
    return route.fulfill({ status: 404, json: {} });
  });
  return { errors, submissions, deliveries, albumReads, confirmations, revoked, polls: () => polls };
}

async function confirmPhotos(page, picker, photoIds) {
  const confirmation = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/photos/station-items' && response.request().method() === 'POST');
  await picker.getByRole('button', { name: '使用所选照片', exact: true }).click();
  const response = await confirmation;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { photoIds, projection: 'editor' });
}

async function selectFromAlbum(page, trigger) {
  await trigger.click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByRole('button', { name: /校园开放日相册/ }).click();
  for (const id of selected) await picker.getByRole('button', { name: '选择照片 ' + id, exact: true }).click();
  await picker.getByRole('status').filter({ hasText: '已选 11 / 30 张' }).waitFor();
  const initial = selected.slice();
  await picker.getByRole('button', { name: '将照片 ' + initial[0] + ' 后移', exact: true }).click();
  [initial[0], initial[1]] = [initial[1], initial[0]];
  assert.deepEqual(await picker.getByRole('list', { name: '已选照片' }).locator('li').evaluateAll(rows =>
    rows.map(row => Number(row.dataset.photoId))), initial);
  await confirmPhotos(page, picker, initial);
  await picker.waitFor({ state: 'hidden' });
  return initial;
}

async function imageIds(images) {
  return images.evaluateAll(nodes => nodes.map(img => Number(new URL(img.src).pathname.match(/-(\d+)\.png$/)?.[1])));
}

async function copy(page, button, expected) {
  await page.evaluate(() => navigator.clipboard.writeText('unmodified clipboard'));
  await button.click();
  await page.waitForFunction(async text => await navigator.clipboard.readText() === text, expected);
}

async function checkZip(page, mock, photosInOrder, title, body, bytes, channel) {
  const waiting = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载图文包', exact: true }).click();
  const download = await waiting;
  assert.equal(download.suggestedFilename(), (title || '图文交付') + '-' + channel + '.zip');
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const zip = await JSZip.loadAsync(Buffer.concat(chunks));
  assert.equal(await zip.file('标题.txt').async('string'), title);
  assert.equal(await zip.file('正文.txt').async('string'), body);
  const names = Object.keys(zip.files).filter(name => name.startsWith('图片/'));
  assert.equal(names.length, photosInOrder.length);
  for (const [index, id] of photosInOrder.entries()) {
    const name = '图片/' + String(index + 1).padStart(2, '0') + (index === 0 ? '_封面' : '') + '.png';
    assert.deepEqual(await zip.file(name).async('nodebuffer'), bytes.get(id), name);
  }
  assert.deepEqual(mock.deliveries, photosInOrder.length ? [photosInOrder] : []);
  await download.delete();
  return zip;
}

async function verifyLargeDelivery(page, order, title, body) {
  const requests = [];
  const start = page.getByRole('button', { name: '下载图文包', exact: true });
  const dialog = page.getByRole('dialog', { name: '照片较大，交给图库打包？' });
  const confirm = dialog.getByRole('button', { name: '交给图库打包', exact: true });
  const image = '**/api/image/delivery-' + order[0] + '.png*';
  await page.route(image, route => route.fulfill({
    contentType: 'image/png', headers: { 'content-length': String(18 * 1024 * 1024) }, body: 'oversized',
  }));
  await page.route('**/api/photos/zip-ticket', route => {
    requests.push(route.request());
    // A server from before publication packs would issue a generic, unordered ZIP here.
    return route.fulfill({ json: { ticket: 'native-' + requests.length, articlePack: requests.length > 1 } });
  });
  // Browser download-manager requests may bypass Playwright's page routes.
  // The server integration test redeems this kind of ticket and verifies its bytes.
  await page.evaluate(() => {
    const click = HTMLAnchorElement.prototype.click;
    window.handoffs = [];
    HTMLAnchorElement.prototype.click = function () {
      if (this.pathname !== '/api/photos/zip') return click.call(this);
      window.handoffs.push([this.pathname, this.search, this.download]);
    };
  });

  await start.click();
  await dialog.getByText(/11 张照片编号和文案/).waitFor();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await start.waitFor();
  assert.equal(requests.length, 0, 'unapproved text stayed in the tab');
  await start.click();
  await confirm.click();
  await page.getByText(/图库暂不支持大稿打包/).first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.handoffs), [], 'a generic ticket cannot silently lose text or order');
  await start.click();
  await confirm.click();
  await page.waitForFunction(() => window.handoffs.length === 1);
  assert.equal(requests.length, 2);
  const request = requests[1];
  assert.equal(request.method(), 'POST');
  assert.equal(request.headers().authorization, 'Bearer ' + token);
  assert.equal(request.headers()['x-mamage-unit-id'], '82');
  const { photoIds, articlePack } = request.postDataJSON();
  assert.deepEqual(photoIds, order);
  assert.deepEqual(articlePack.placements, order.map(id => ({ id, variant: 'display' })));
  assert.deepEqual(articlePack.texts, { title, body });
  assert.equal(articlePack.platform, 'xiaohongshu');
  assert.deepEqual(await page.evaluate(() => window.handoffs), [['/api/photos/zip', '?ticket=native-2', title + '-xiaohongshu.zip']]);
  await page.unroute(image);
}

async function verify(page, mock, { channel, mode, width }, bytes) {
  const weibo = channel === 'weibo';
  const button = name => page.getByRole('button', { name, exact: true });
  const editor = page.getByRole('tabpanel', { name: '编辑稿件' });
  const pictures = editor.getByRole('group', { name: '图片顺序' });
  const titleField = editor.getByRole('textbox', { name: '笔记标题', exact: true });
  const bodyField = editor.getByRole('textbox', { name: weibo ? '微博正文' : '笔记正文', exact: true });
  const visibleOrder = () => imageIds(pictures.getByRole('img'));
  const checkOrder = async expected => {
    await pictures.getByRole('img').nth(expected.length - 1).waitFor({ state: 'attached' });
    assert.deepEqual(await visibleOrder(), expected);
  };
  await page.goto(origin + '/function/' + channel);
  let order;
  if (mode === 'manual') {
    await button('直接写稿').click();
    await editor.waitFor();
    order = await selectFromAlbum(page, editor.getByRole('button', { name: '从图库选图', exact: true }));
  } else {
    order = await selectFromAlbum(page, button('添加活动照片'));
    await page.getByRole('textbox', { name: '写作材料', exact: true }).fill(material);
    await button('生成初稿').click();
    await editor.waitFor();
    assert.deepEqual(mock.submissions.map(item => [item.channels, item.selectedPhotos.map(photo => Number(photo.id))]), [[[channel], order]]);
    assert.ok(mock.polls() > 0);
    order.reverse();
    if (!weibo) assert.equal(await titleField.inputValue(), generatedTitle);
    assert.equal(await bodyField.inputValue(), weibo ? generatedTitle + '\n\n' + generatedText : generatedText);
    assert.equal(await editor.getByRole('button', { name: '移除话题 模型推荐' }).count(), 1);
    await editor.getByRole('button', { name: '移除话题 模型推荐' }).click();
  }
  await checkOrder(order);
  assert.deepEqual(mock.albumReads, [[album.id, 'image']]);
  assert.equal(await titleField.count(), weibo ? 0 : 1);
  const title = weibo ? '' : '小红书开放日笔记';
  const tag = name => '#' + name + (weibo ? '#' : '');
  const prose = '人工编辑：实践项目在校园开放日展出。 ';
  const body = prose + '#校园开放日，欢迎报名。';
  if (!weibo) await titleField.fill(title);
  await bodyField.fill(body);
  const topic = editor.getByRole('textbox', { name: '添加话题', exact: true });
  await topic.fill('#校园开放日#，＃实践分享＃');
  await topic.press('Enter');
  await topic.fill('实践分享，待删话题');
  await editor.getByRole('button', { name: '确认添加话题', exact: true }).click();
  await editor.getByRole('button', { name: '移除话题 待删话题' }).click();
  assert.deepEqual(await editor.locator('.news-note-topics > button').allTextContents().then(labels => labels.map(text => text.trim())),
    [tag('校园开放日'), tag('实践分享')]);

  await pictures.getByRole('button', { name: '选中第 11 张' }).click();
  await button('设为封面').click();
  order.unshift(order.pop());
  await checkOrder(order);
  assert.equal(await pictures.getByRole('button', { name: '封面图' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await button('图片前移').isDisabled(), true);
  await button('图片后移').click();
  [order[0], order[1]] = [order[1], order[0]];
  await checkOrder(order);
  await pictures.getByRole('button', { name: '选中第 5 张' }).click();
  await button('图片前移').click();
  [order[3], order[4]] = [order[4], order[3]];
  await checkOrder(order);

  const fullCopy = prose + tag('校园开放日') + '，欢迎报名。\n\n' + tag('实践分享');
  if (!weibo) await copy(page, button('复制标题'), title);
  await copy(page, button(weibo ? '复制全文' : '复制正文+话题'), fullCopy);
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '稿件预览' });
  await preview.waitFor();
  assert.equal(await preview.locator('article > p').textContent(), fullCopy);
  if (weibo) assert.deepEqual(await imageIds(preview.getByRole('img')), order);
  else {
    assert.deepEqual(await imageIds(preview.getByRole('img')), [order[0]]);
    for (let index = 1; index < order.length; index++) await button('下一张配图').click();
    assert.equal(await button('下一张配图').isDisabled(), true);
    assert.deepEqual(await imageIds(preview.getByRole('img')), [order.at(-1)]);
    await button('上一张配图').click();
    assert.deepEqual(await imageIds(preview.getByRole('img')), [order.at(-2)]);
  }

  await page.getByRole('tab', { name: '编辑', exact: true }).click();
  await pictures.getByRole('button', { name: '选中第 4 张' }).click();
  await button('移除当前配图').click();
  const shortened = order.toSpliced(3, 1);
  await checkOrder(shortened);
  const key = 'mamage.aiNewsWriter.draft.v2:71:82:' + channel;
  await page.waitForFunction(({ key, channel, shortened, body }) => {
    const draft = JSON.parse(localStorage.getItem(key) || '{}').channelContent?.[channel];
    return draft?.markdownText === body && String(draft.extra?.deliveryPhotoIds) === String(shortened);
  }, { key, channel, shortened, body });
  await page.reload();
  await checkOrder(shortened);
  assert.equal(await bodyField.inputValue(), body);
  if (!weibo) assert.equal(await titleField.inputValue(), title);
  await copy(page, button(weibo ? '复制全文' : '复制正文+话题'), fullCopy);
  await button('撤销编辑').click();
  await checkOrder(order);
  if (!weibo && mode === 'manual') {
    await verifyLargeDelivery(page, order, title, fullCopy);
    assert.deepEqual(mock.deliveries.splice(0), [order, order, order], 'each retry reassesses the current gallery renditions');
  }
  if (mode === 'manual') await checkZip(page, mock, order, title, fullCopy, bytes, channel);
  await button('重做编辑').click();
  await checkOrder(shortened);
  assert.equal(mock.submissions.length, mode === 'manual' ? 0 : 1, 'draft reload does not generate another article');
  assert.ok(await editor.evaluate((element, viewport) => element.getBoundingClientRect().right <= viewport + 1, width));
  assert.deepEqual(mock.errors, []);
}

async function verifyAdvisories(page, mock, channel, bytes) {
  const weibo = channel === 'weibo';
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(origin + '/function/' + channel);
  await button('直接写稿').click();
  const advisory = page.getByRole('complementary', { name: '交付提醒' });
  assert.equal(await advisory.count(), 0);
  const field = page.getByRole('textbox', { name: weibo ? '微博正文' : '笔记正文', exact: true });
  await field.fill('正文');
  await advisory.getByText('当前无配图', { exact: false }).waitFor();
  assert.equal(await advisory.getByText(/写作参考/).count(), 0);

  const text = '这段活动记录有意保留全文。'.repeat(90);
  await field.fill(text);
  await advisory.getByText(/写作参考/).waitFor();
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  await advisory.getByText(/写作参考/).waitFor();
  assert.equal(await page.getByRole('tabpanel', { name: '稿件预览' }).locator('article > p').textContent(), text);
  await copy(page, button(weibo ? '复制全文' : '复制正文+话题'), text);
  await checkZip(page, mock, [], '', text, bytes, channel);

  await page.getByRole('tab', { name: '编辑', exact: true }).click();
  await button('从图库选图').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByRole('button', { name: /校园开放日相册/ }).click();
  await picker.getByRole('button', { name: '选择照片 101', exact: true }).click();
  await confirmPhotos(page, picker, [101]);
  await picker.waitFor({ state: 'hidden' });
  await advisory.getByText(/写作参考/).waitFor();
  assert.equal(await advisory.getByText('当前无配图', { exact: false }).count(), 0);
  await field.fill('一张图也能交付。');
  assert.equal(await advisory.count(), 0);
  assert.deepEqual(mock.errors, []);
}

async function verifyRevokedPhotos(page, mock, channel) {
  const button = name => page.getByRole('button', { name, exact: true });
  const editor = page.getByRole('tabpanel', { name: '编辑稿件' });
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  const pictureGroup = editor.getByRole('group', { name: '图片顺序' });
  const field = editor.getByRole('textbox', { name: channel === 'weibo' ? '微博正文' : '笔记正文' });
  const body = '已编辑的开放日记录，撤权核对期间应继续保留。';
  const key = 'mamage.aiNewsWriter.draft.v2:71:82:' + channel;
  const visibleOrder = () => imageIds(pictureGroup.getByRole('img'));
  const openAlbum = async () => {
    await editor.getByRole('button', { name: '从图库选图', exact: true }).click();
    await picker.getByRole('button', { name: /校园开放日相册/ }).click();
  };
  const select = id => picker.getByRole('button', { name: '选择照片 ' + id, exact: true }).click();
  const waitSaved = expected => page.waitForFunction(({ key, channel, body, expected }) => {
    const draft = JSON.parse(localStorage.getItem(key) || '{}').channelContent?.[channel];
    return draft?.markdownText === body && String(draft.extra?.deliveryPhotoIds) === String(expected);
  }, { key, channel, body, expected });

  await page.goto(origin + '/function/' + channel);
  await button('直接写稿').click();
  await field.fill(body);
  await openAlbum();
  await select(101);
  await confirmPhotos(page, picker, [101]);
  await picker.waitFor({ state: 'hidden' });
  await waitSaved([101]);
  assert.deepEqual(await visibleOrder(), [101]);

  await openAlbum();
  await select(102);
  await select(103);
  // Album rows and thumbnail were already available. Only the final workspace
  // projection sees that photo 102 is no longer authorized.
  mock.revoked.add(102);
  await confirmPhotos(page, picker, [101, 102, 103]);
  await picker.getByRole('alert').getByText('原第 2 张照片在当前小组已不可用，已移除。请核对剩余选择后继续。').waitFor();
  assert.deepEqual(await picker.getByRole('list', { name: '已选照片' }).locator('li').evaluateAll(rows =>
    rows.map(row => Number(row.dataset.photoId))), [101, 103]);
  assert.deepEqual(await visibleOrder(), [101]);
  await waitSaved([101]);

  await confirmPhotos(page, picker, [101, 103]);
  await picker.waitFor({ state: 'hidden' });
  await waitSaved([101, 103]);
  await page.reload();
  await pictureGroup.getByRole('img').nth(1).waitFor();
  assert.deepEqual(await visibleOrder(), [101, 103]);
  assert.deepEqual(await pictureGroup.getByRole('img').evaluateAll(nodes =>
    nodes.map(img => new URL(img.src).searchParams.get('ma'))), ['editor-fixture', 'editor-fixture']);
  assert.equal(await field.inputValue(), body);
  assert.deepEqual(mock.confirmations, [[101], [101, 102, 103], [101, 103]].map(photoIds => ({ photoIds, projection: 'editor' })));
  assert.deepEqual(mock.errors, []);
}

async function verifyTextReimport(page, mock, channel, bytes) {
  const weibo = channel === 'weibo';
  const title = weibo ? '' : '活动回顾';
  const text = '# 原样留在正文的标题\n\n活动回顾（#现场）。';
  const tag = name => '#' + name + (weibo ? '#' : '');
  const clipboard = weibo ? '复制全文' : '复制正文+话题';
  const delivered = text.replace('#现场', tag('现场')) + '\n\n' + [tag('待删'), tag('保留')].join(' ');
  const button = name => page.getByRole('button', { name, exact: true });
  const key = 'mamage.aiNewsWriter.draft.v2:71:82:' + channel;
  const editorPhotos = photos.slice(0, 3);
  const order = [103, 101];
  const content = { title, markdownText: text, manual: true, photos: editorPhotos,
    extra: { plainBody: true, deliveryPhotoIds: order, hashtags: ['现场', '待删', '保留'] } };
  const seed = { activeChannelKey: channel, selectedChannels: [channel], selectedPhotos: editorPhotos,
    channelContent: { [channel]: content } };
  await page.addInitScript(({ key, seed }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  }, { key, seed });
  await page.goto(origin + '/function/' + channel);
  const field = page.getByRole('textbox', { name: weibo ? '微博正文' : '笔记正文', exact: true });
  const pictureGroup = page.getByRole('group', { name: '图片顺序' });
  const visibleOrder = () => imageIds(pictureGroup.getByRole('img'));
  const importText = async (name, buffer) => {
    if (await button('补充材料 / 重新生成').isVisible()) await button('补充材料 / 重新生成').click();
    await page.getByLabel('选择本地文稿').setInputFiles({ name, mimeType: 'text/plain', buffer });
    const dialog = page.getByRole('dialog', { name: '导入文稿', exact: true });
    await dialog.getByRole('button', { name: '替换本稿', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const zip = await checkZip(page, mock, order, title, delivered, bytes, channel);
  await importText('正文.txt', await zip.file('正文.txt').async('nodebuffer'));
  assert.equal(await field.inputValue(), text);
  if (!weibo) assert.equal(await page.getByRole('textbox', { name: '笔记标题' }).inputValue(), title);
  for (const name of ['现场', '待删', '保留']) await button('移除话题 ' + name).waitFor();
  assert.deepEqual(await visibleOrder(), order);
  await copy(page, button(clipboard), delivered);

  const trimmed = delivered.replace(tag('待删') + ' ', '');
  await importText('正文.txt', Buffer.from(trimmed));
  assert.equal(await field.inputValue(), text);
  assert.equal(await button('移除话题 待删').count(), 0);
  await copy(page, button(clipboard), trimmed);
  await button('撤销编辑').click();
  await button('移除话题 待删').waitFor();
  await button('重做编辑').click();
  assert.equal(await button('移除话题 待删').count(), 0);
  await page.reload();
  await button('移除话题 保留').waitFor();
  mock.deliveries.length = 0;
  await checkZip(page, mock, order, title, trimmed, bytes, channel);

  await importText('正文.txt', Buffer.from('# 本地标题\n\n另一个原稿的正文。\n\n' + tag('保留')));
  assert.equal(await button('移除话题 保留').count(), 0);
  if (!weibo) assert.equal(await page.getByRole('textbox', { name: '笔记标题' }).inputValue(), '本地标题');
  assert.deepEqual(await visibleOrder(), order);
  await page.reload();
  await pictureGroup.getByRole('img').first().waitFor();
  assert.deepEqual(await visibleOrder(), order);

  await button('移除当前配图').click();
  await button('移除当前配图').click();
  await importText('其他原稿.md', Buffer.from('# Markdown 原稿\n\n段落正文。'));
  assert.deepEqual(await visibleOrder(), []);
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  assert.deepEqual(saved.channelContent[channel].extra.deliveryPhotoIds, []);
  assert.deepEqual(saved.selectedPhotos.map(photo => photo.id), editorPhotos.map(photo => photo.id));
  assert.deepEqual(mock.errors, []);
}

// Composite computed colors over the writer's translucent layers, including disabled controls.
async function checkContrast(page, selectors) {
  const results = await page.evaluate(selectors => {
    const rgb = value => {
      if (!/^rgba?\(/.test(value)) throw new Error('Expected an RGB color, got ' + value);
      return value.match(/[\d.]+/g).map(Number);
    };
    const over = (base, [r, g, b, alpha = 1], opacity = 1) =>
      [r, g, b].map((v, i) => base[i] + (v - base[i]) * alpha * opacity);
    const luminance = color => color.reduce((sum, v, i) => {
      const c = v / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
    }, 0);
    return selectors.flatMap(selector => {
      const [query, pseudo] = selector.split('::');
      const nodes = [...document.querySelectorAll(query)];
      if (!nodes.length) throw new Error('Missing ' + selector);
      return nodes.map(node => {
        const layers = [];
        for (let el = node; el; el = el.parentElement) layers.unshift(getComputedStyle(el));
        const ink = getComputedStyle(node, pseudo ? '::' + pseudo : null);
        let bg = [255, 255, 255];
        const highlight = node.querySelector(':scope > .mamage-segment-highlight');
        if (highlight) layers.push(getComputedStyle(highlight));
        const fades = [];
        for (const layer of layers) {
          if (layer.opacity !== '1') fades.unshift([bg, Number(layer.opacity)]);
          bg = over(bg, rgb(layer.backgroundColor));
        }
        let fg = over(bg, rgb(ink.color), pseudo ? Number(ink.opacity) : 1);
        for (const [base, opacity] of fades) {
          bg = over(base, bg, opacity);
          fg = over(base, fg, opacity);
        }
        const [low, high] = [bg, fg].map(luminance).sort((a, b) => a - b);
        return [selector, (high + .05) / (low + .05)];
      });
    });
  }, selectors);
  for (const [selector, ratio] of results) assert.ok(ratio >= 4.5, selector + ' contrast ' + ratio.toFixed(2));
}

async function verifyContrast(page, dark) {
  await page.addInitScript(dark => localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark })), dark);
  await page.route(origin + '/api/ai/news/capabilities', route => route.fulfill({
    json: { generationAvailable: false, channels: [{ key: 'xiaohongshu' }] },
  }), { times: 1 });
  await page.goto(origin + '/function/xiaohongshu');
  await page.locator('.news-ai-status').waitFor();
  assert.equal(await page.locator('html').getAttribute('data-glass-theme'), dark ? 'dark' : 'light');
  const segments = '.news-delivery-mode button';
  await checkContrast(page, [
    '.news-page-heading h2', '.news-page-heading h2 svg', '.news-intake-heading h3', '.news-material-subtitle',
    '.news-intake .mamage-button-content', '.news-intake svg', '.activity-lookup-label button', segments,
    '.news-attachment-count', '.news-photo-empty', '.news-material-label', '.news-material-input',
    '.news-material-input::placeholder', '.news-material-surface > .news-field-count', '.news-ai-status',
    '.news-generate-button', '.news-generate-button svg', '.news-more-options > summary span',
  ]);
  await page.getByRole('button', { name: '直接写稿' }).hover();
  await checkContrast(page, ['.news-intake button:hover .mamage-button-content', '.news-intake button:hover svg']);
  const mode = page.locator(segments).nth(1);
  await mode.hover();
  await checkContrast(page, [segments]);
  await mode.click();
  await mode.locator('.mamage-segment-highlight').waitFor();
  await page.locator('.news-material-input').focus();
  assert.equal(await page.locator('.news-material-input').evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
  await page.getByRole('button', { name: '重试' }).click();
  await page.locator('.news-generate-button:enabled').hover();
  await checkContrast(page, [segments, '.news-generate-button', '.news-generate-button svg']);
  await page.getByRole('button', { name: '直接写稿' }).click();
  await page.locator('.news-note-title').waitFor();
  await checkContrast(page, [
    '.news-source-summary .mamage-button-icon', '.news-source-summary .mamage-button-content',
    '.news-document-controls .mamage-segmented button', '.news-note-label > span', '.news-note-title',
    '.news-note-title::placeholder', '.news-note-body textarea', '.news-note-body textarea::placeholder',
    '.news-note-topics input::placeholder',
  ]);
}

async function main() {
  const fixture = await bundle();
  const bytes = new Map(await Promise.all(photos.map(async ({ id }) => [id, await sharp({
    create: { width: 48, height: 36, channels: 3, background: { r: id, g: 90, b: 55 } },
  }).png().toBuffer()])));
  const browser = await chromium.launch();
  const failures = [];
  try {
    for (const [channel, mode, width] of [
      ['xiaohongshu', 'dark', 705], ['xiaohongshu', 'light', 1280],
      ['xiaohongshu', 'manual', 390], ['weibo', 'ai', 390],
      ['xiaohongshu', 'ai', 1200], ['weibo', 'manual', 1200],
      ['xiaohongshu', 'advisories', 390], ['weibo', 'advisories', 390],
      ['xiaohongshu', 'text-reimport', 390], ['weibo', 'text-reimport', 1200],
      ['xiaohongshu', 'permission-revoked', 390],
    ]) {
      const height = mode === 'dark' ? 813 : mode === 'light' ? 900 : 844;
      const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 500,
        hasTouch: width < 500, reducedMotion: 'reduce', serviceWorkers: 'block' });
      try {
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
        await context.addInitScript(value => localStorage.setItem('mamage_jwt_token', value), token);
        const page = await context.newPage();
        page.setDefaultTimeout(7500);
        const mock = await mockRequests(page, fixture, bytes, channel);
        if (mode === 'dark' || mode === 'light') {
          await verifyContrast(page, mode === 'dark');
          assert.deepEqual(mock.errors, []);
        } else if (mode === 'advisories') await verifyAdvisories(page, mock, channel, bytes);
        else if (mode === 'text-reimport') await verifyTextReimport(page, mock, channel, bytes);
        else if (mode === 'permission-revoked') await verifyRevokedPhotos(page, mock, channel);
        else await verify(page, mock, { channel, mode, width }, bytes);
        console.log('PASS', channel, mode, width);
      } catch (error) {
        failures.push(error);
        console.error('FAIL', channel, mode, width, error);
      } finally { await context.close(); }
    }
    if (failures.length) throw new AggregateError(failures, 'Social editor browser regressions');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
