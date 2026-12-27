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
  const originalReads = [];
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
    if (pathname.startsWith('/api/image/photo-')) originalReads.push({ id, check: url.searchParams.get('check') });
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
        // Distinguish the freshly authorized URL from the one already in the draft.
        const check = photoIds.length === 1 ? '&check=' + confirmations.length : '';
        return { ...photo, url: photo.url + '?ma=editor-fixture' + check, thumbUrl: photo.thumbUrl + '?ma=editor-fixture' };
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
  return { errors, submissions, deliveries, albumReads, confirmations, originalReads, revoked, polls: () => polls };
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

async function verifyOriginal(page, mock, panel, selectedId) {
  const trigger = panel.getByRole('button', { name: '查看原图', exact: true });
  const viewer = page.getByRole('dialog', { name: '照片预览', exact: true });
  const before = mock.confirmations.length;
  const request = { photoIds: [selectedId], projection: 'editor' };
  const expected = [{ id: selectedId, check: String(before + 1) }];
  assert.deepEqual(mock.originalReads, [], '选图、排序和预览均不应预加载原图');
  await trigger.click();
  const image = viewer.locator('img.viewer-carousel-img');
  await image.waitFor();
  await image.evaluate(img => img.decode());
  assert.deepEqual(mock.confirmations.slice(before), [request]);
  assert.deepEqual(mock.originalReads, expected);
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
  assert.ok(await trigger.evaluate(el => el === document.activeElement));

  mock.revoked.add(selectedId);
  await trigger.click();
  await viewer.getByText('这张照片已移除或当前没有查看权限', { exact: true }).waitFor();
  assert.deepEqual(mock.confirmations.slice(before), [request, request]);
  assert.equal(await viewer.locator('img').count(), 0);
  assert.deepEqual(mock.originalReads, expected, '撤权后不得复用旧原图地址');
  mock.revoked.delete(selectedId);
  await viewer.getByRole('button', { name: '关闭预览' }).click();
  await viewer.waitFor({ state: 'hidden' });
  assert.deepEqual(await imageIds(panel.locator('figure img')), [selectedId]);
}

async function verifyNarrowEditor(page, editor, addTopic) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 320 });
  try {
    const layout = await editor.locator('.news-topic-entry').evaluate(entry => {
      const input = entry.querySelector('input');
      const button = entry.querySelector('button');
      const hint = entry.querySelector('span');
      const field = input.getBoundingClientRect();
      const add = button.getBoundingClientRect();
      const tip = hint.getBoundingClientRect();
      const chips = entry.parentElement.querySelectorAll(':scope > button');
      return {
        separate: chips.length > 0 && [...chips].every(chip => chip.getBoundingClientRect().bottom < field.top),
        readable: field.width >= 120 && parseFloat(getComputedStyle(input).fontSize) >= 16,
        adjacent: field.right < add.left && Math.abs(field.top - add.top) < 2 && add.height >= 40,
        below: tip.top > Math.max(field.bottom, add.bottom),
        fits: [entry, button, hint].every(el => el.scrollWidth <= el.clientWidth + 1) &&
          [field, add, tip].every(rect => rect.left >= 0 && rect.right <= 321),
      };
    });
    assert.deepEqual(layout, { separate: true, readable: true, adjacent: true, below: true, fits: true });
    assert.ok(await editor.locator('.news-note-review summary').evaluate(summary => {
      const stats = summary.querySelector('span');
      return stats.getBoundingClientRect().height < 2 * parseFloat(getComputedStyle(stats).fontSize)
        && summary.scrollWidth <= summary.clientWidth + 1;
    }), '窄屏交付摘要中的字数和图数应保持同一行且不溢出');
    await addTopic.tap();
  } finally { await page.setViewportSize(viewport); }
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
    await editor.waitFor();
    assert.equal(await button('直接写稿').count(), 0);
    const emptyBody = await bodyField.elementHandle();
    order = await selectFromAlbum(page, editor.getByRole('button', { name: '从图库选图', exact: true }));
    await checkOrder(order);
    assert.equal(await emptyBody.evaluate(el => el.isConnected), true, 'An empty draft stays mounted after picking photos');
    if (!weibo && width < 500) {
      const pages = editor.locator('figure');
      await pages.scrollIntoViewIfNeeded();
      const bounds = await pages.boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const swipe = (type, fraction) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: fraction ? [{ x: bounds.x + fraction * bounds.width, y: bounds.y + bounds.height / 2 }] : [],
      });
      await swipe('touchStart', 0.72);
      await swipe('touchMove', 0.28);
      await swipe('touchEnd');
      await cdp.detach();
      await button('上一张配图').click();
      assert.deepEqual(await imageIds(pages.getByRole('img')), [order[0]]);
    }
  } else {
    if (width <= 768) await button('展开素材与生成').click();
    order = await selectFromAlbum(page, button('添加参考图片'));
    assert.equal(await editor.getByRole('button', { name: '已是封面' }).count(), 0, '参考照片不能自动进入手写稿');
    await editor.getByRole('button', { name: /加入素材中的/ }).waitFor();
    await page.locator('#news-source-material').fill(material);
    await button('生成初稿').click();
    // Both social desks now offer a live editor before generation begins.
    await page.waitForFunction(text => document.querySelector('.news-note-body textarea')?.value.includes(text), generatedText);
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
  if (!weibo) {
    const viewport = page.viewportSize();
    const tiles = pictures.getByRole('button');
    const cover = pictures.getByRole('button', { name: '封面图', exact: true });
    try {
      for (const size of width < 500 ? [width, 320] : [width]) {
        if (size !== width) await page.setViewportSize({ ...viewport, width: size });
        const layout = await pictures.evaluate(grid => {
          const style = getComputedStyle(grid);
          const bounds = grid.getBoundingClientRect();
          const boxes = [...grid.children].map(tile => tile.getBoundingClientRect());
          const columns = boxes.filter(box => Math.abs(box.top - boxes[0].top) < 1).length;
          const rows = new Set(boxes.map(box => Math.round(box.top))).size;
          const inner = grid.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const narrow = inner < 4 * 44 + 3 * parseFloat(style.columnGap);
          const fits = grid.scrollWidth <= grid.clientWidth + 1 && boxes.every(box => box.width > 0 && box.height > 0 &&
            box.left >= Math.max(0, bounds.left) - 1 && box.right <= Math.min(innerWidth, bounds.right) + 1);
          return { count: boxes.length, columns, rows, narrow, fits, scrollable: /^(auto|scroll)$/.test(style.overflowY) };
        });
        assert.equal(layout.count, 11);
        assert.ok(layout.fits, `${size}px 缩略图不得横向裁切`);
        assert.ok(layout.columns > 1 && layout.rows > 1);
        assert.ok(layout.rows <= 3 || (layout.narrow && layout.scrollable), `${size}px 仅不足四列时允许滚动到第四行`);
        await cover.click();
        assert.ok(await button('图片前移').isDisabled());
        // Derive the next row from rendered positions, independently of the CSS column count.
        for (let row = 1; row < (layout.narrow ? layout.rows : 2); row++) {
          await tiles.nth((row - 1) * layout.columns).press('ArrowDown');
          const target = tiles.nth(row * layout.columns);
          assert.equal(await target.getAttribute('aria-pressed'), 'true');
          assert.ok(await target.evaluate(tile => {
            const grid = tile.parentElement.getBoundingClientRect();
            const box = tile.getBoundingClientRect();
            return document.activeElement === tile && box.top >= grid.top - 1 && box.bottom <= grid.bottom + 1;
          }), `${size}px 第 ${row + 1} 行应获焦且完整可见`);
        }
      }
    } finally {
      if (width < 500) await page.setViewportSize(viewport);
    }
    await tiles.nth(5).click();
    await button('图片后移').click();
    await checkOrder(order.toSpliced(5, 2, order[6], order[5]));
    assert.equal(await tiles.nth(6).getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await imageIds(editor.locator('figure img')), [order[5]]);
    await button('图片前移').click();
    await checkOrder(order);
  }
  const title = weibo ? '' : '小红书开放日笔记';
  const tag = name => '#' + name + (weibo ? '#' : '');
  const prose = '人工编辑：实践项目在校园开放日展出。 ';
  const body = prose + '#校园开放日，欢迎报名。';
  if (!weibo) await titleField.fill(title);
  await bodyField.fill(body);
  const topic = editor.getByRole('textbox', { name: '添加话题', exact: true });
  const addTopic = editor.getByRole('button', { name: '确认添加话题', exact: true });
  const hint = editor.locator('.news-topic-entry > span');
  assert.ok(await addTopic.isDisabled());
  assert.equal((await addTopic.innerText()).trim(), '添加');
  assert.ok(await addTopic.locator('svg').isVisible());
  assert.doesNotMatch(await topic.getAttribute('placeholder'), /回车/);
  await topic.fill('#校园开放日#，＃实践分享＃');
  assert.ok(await hint.isVisible());
  assert.match(await hint.innerText(), /待确认.*添加.*回车/);
  const hintId = await hint.getAttribute('id');
  assert.ok(hintId && await topic.getAttribute('aria-describedby') === hintId);
  await topic.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(await topic.inputValue(), '#校园开放日#，＃实践分享＃', '输入法选词不能提交话题');
  assert.equal(await button('移除话题 实践分享').count(), 0);
  await topic.press('Enter');
  assert.equal(await topic.inputValue(), '');
  assert.equal(await button('移除话题 实践分享').count(), 1);
  await topic.fill('实践分享，待删话题');
  assert.ok(await addTopic.isEnabled());
  if (width < 500) await verifyNarrowEditor(page, editor, addTopic);
  else await addTopic.click();
  assert.equal(await topic.inputValue(), '');
  assert.ok(await topic.evaluate(input => input === document.activeElement), '添加后可以继续输入下一个话题');
  assert.doesNotMatch(await hint.innerText(), /待确认/);
  assert.ok(await addTopic.isDisabled());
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
  assert.equal(await button('选中第 4 张').getAttribute('aria-pressed'), 'true');
  const checksBeforePreview = mock.confirmations.length;

  const fullCopy = prose + tag('校园开放日') + '，欢迎报名。\n\n' + tag('实践分享');
  if (!weibo) await copy(page, button('复制标题'), title);
  await copy(page, button(weibo ? '复制全文' : '复制正文+话题'), fullCopy);
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '稿件预览' });
  await preview.waitFor();
  assert.equal(await preview.locator('article > p').textContent(), fullCopy);
  const panel = weibo ? page.getByRole('dialog', { name: '查看配图' }) : preview;
  if (weibo) {
    assert.deepEqual(await imageIds(preview.getByRole('img')), order);
    await preview.getByRole('button', { name: '查看第 4 张' }).click();
  }
  assert.deepEqual(await imageIds(panel.getByRole('img')), [order[3]]);
  for (let index = 4; index < order.length; index++) await button('下一张配图').click();
  assert.equal(await button('下一张配图').isDisabled(), true);
  assert.deepEqual(await imageIds(panel.getByRole('img')), [order.at(-1)]);
  await button('上一张配图').click();
  assert.deepEqual(await imageIds(panel.getByRole('img')), [order.at(-2)]);
  assert.equal(mock.confirmations.length, checksBeforePreview);
  await verifyOriginal(page, mock, panel, order.at(-2));
  if (weibo) {
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.ok(await button(`查看第 ${order.length - 1} 张`).evaluate(el => el === document.activeElement));
  }

  await page.getByRole('tab', { name: '编辑', exact: true }).click();
  assert.equal(await button(`选中第 ${order.length - 1} 张`).getAttribute('aria-pressed'), 'true');
  await checkOrder(order);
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

async function verifyPlatformTools(page, mock, channel, bytes) {
  const weibo = channel === 'weibo';
  const title = weibo ? '' : '开放日的三个问题';
  const prose = '校园开放日，欢迎来报告厅。';
  const order = [...selected];
  const pictures = order.map(id => {
    const photo = photos.find(item => item.id === id);
    return { ...photo, url: photo.url + '?ma=editor-fixture',
      manuscriptCaption: id === order.at(-1) ? '学生演示实践项目' : undefined };
  });
  const seed = { activeChannelKey: channel, selectedChannels: [channel], selectedPhotos: pictures,
    channelContent: { [channel]: { title, manual: true, markdownText: prose, photos: pictures,
      extra: { plainBody: true, deliveryPhotoIds: order, hashtags: ['实践分享'] } } } };
  await page.addInitScript(({ channel, seed }) => {
    localStorage.setItem('mamage.aiNewsWriter.draft.v2:71:82:' + channel, JSON.stringify(seed));
  }, { channel, seed });
  await page.goto(origin + '/function/' + channel);
  const editor = page.getByRole('tabpanel', { name: '编辑稿件' });
  const button = name => page.getByRole('button', { name, exact: true });
  const field = editor.getByRole('textbox', { name: weibo ? '微博正文' : '笔记正文', exact: true });
  const group = editor.getByRole('group', { name: '图片顺序' });
  const originalField = await field.elementHandle();
  const [shortHeight, lineHeight] = await field.evaluate(el => [el.clientHeight, parseFloat(getComputedStyle(el).lineHeight)]);
  assert.ok(shortHeight >= 4 * lineHeight && shortHeight <= 6 * lineHeight + 1, '桌面短稿保留四至六行编辑空间');
  await field.focus();
  assert.equal(await field.evaluate(el => el.clientHeight), shortHeight, '聚焦短稿不改变正文高度');
  await field.fill((prose + '\n').repeat(40));
  assert.ok(await originalField.evaluate(el => document.activeElement === el &&
    el.clientHeight >= 9 * parseFloat(getComputedStyle(el).lineHeight) - 1 &&
    el.clientHeight <= innerHeight * 0.6 && el.scrollHeight > el.clientHeight), '长稿原位扩展，超出可视区后内部滚动');
  await field.fill(prose);
  assert.equal(await field.evaluate(el => el.clientHeight), shortHeight);
  for (const width of [860, 610, 320]) {
    const layout = await editor.evaluate((el, width) => {
      el.style.width = width + 'px';
      const [copy, images] = ['.news-note-copy', '.news-note-images'].map(s => el.querySelector(s).getBoundingClientRect());
      const rect = el.getBoundingClientRect();
      return { overflow: el.scrollWidth > el.clientWidth + 1, stacked: Math.abs(copy.top - images.top) > 2,
        textFirst: copy.top < images.top || (copy.top === images.top && copy.left < images.left),
        outside: [copy, images].some(r => r.left < rect.left || r.right > rect.right + 1) };
    }, width);
    assert.deepEqual(layout, { overflow: false, stacked: width === 320, textFirst: weibo, outside: false });
  }
  await editor.evaluate(el => el.style.removeProperty('width'));
  let expected = prose + '\n\n#实践分享';
  if (weibo) {
    assert.equal(await editor.getByRole('textbox', { name: '笔记标题' }).count(), 0);
    assert.equal(await group.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 3);
    await button('封面图').press('ArrowDown');
    assert.equal(await button('选中第 4 张').getAttribute('aria-pressed'), 'true');
    await button('查看整图').click();
    const modal = page.getByRole('dialog', { name: '查看配图' });
    assert.deepEqual(await imageIds(modal.getByRole('img')), [order[3]]);
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    await field.evaluate(el => { el.focus(); el.setSelectionRange(0, 5); });
    await button('选词加话题').click();
    const tagged = '#校园开放日#，欢迎来报告厅。';
    assert.equal(await field.inputValue(), tagged);
    // The editor places the caret after the new tag on the next animation frame.
    // Wait for that move before choosing a different insertion point.
    await page.waitForFunction(end => {
      const input = document.activeElement;
      return input.matches('.news-note-body textarea') && input.selectionStart === end && input.selectionEnd === end;
    }, tagged.indexOf('，'));
    const insert = editor.getByRole('combobox', { name: '将文末话题移到光标处' });
    await field.evaluate(el => { el.focus(); el.setSelectionRange(2, 2); });
    await insert.selectOption('实践分享');
    assert.equal(await field.inputValue(), tagged, 'Moving a footer cannot split a topic');
    await field.evaluate(el => { el.focus(); el.setSelectionRange(0, 0); });
    await insert.selectOption('实践分享');
    expected = '#实践分享#' + tagged;
    assert.equal(await field.inputValue(), expected);
    await button('撤销编辑').click();
    assert.equal(await field.inputValue(), tagged);
    await button('重做编辑').click();
    assert.equal(await field.inputValue(), expected);
  } else {
    await field.fill(title + '\n' + prose);
    await editor.getByText(/首行与笔记标题相同/).waitFor();
    await field.fill(prose);
    await button('下一张配图').click();
    assert.deepEqual(await imageIds(editor.locator('figure img')), [order[1]]);
    await button('选中第 2 张').press('ArrowRight');
    assert.deepEqual(await imageIds(editor.locator('figure img')), [order[2]]);
  }
  await button('从图库选图').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await confirmPhotos(page, picker, order);
  await picker.waitFor({ state: 'hidden' });
  await button('选中第 11 张').click();
  await editor.getByRole('combobox', { name: '移动到指定图位' }).selectOption({ label: '移到第 3 张' });
  order.splice(2, 0, order.pop());
  assert.deepEqual(await imageIds(group.getByRole('img')), order);
  assert.equal(await originalField.evaluate(el => el.isConnected), true);
  const review = editor.locator('.news-note-review');
  const summary = await review.locator('summary').innerText();
  assert.equal(summary.includes('含标题'), !weibo);
  assert.ok(summary.includes(`${[...expected].length} 字`) && summary.includes(`${order.length} 张`));
  await review.locator('summary').click();
  assert.equal(await review.locator(':scope > p').textContent(), expected);
  const caption = '图片/03：学生演示实践项目';
  assert.equal(await review.locator('.news-note-captions p').textContent(), caption);
  const zip = await checkZip(page, mock, order, title, expected, bytes, channel);
  assert.equal(await zip.file('图题.txt').async('string'), caption);
  assert.deepEqual(mock.errors, []);
}

async function verifyAdvisories(page, mock, channel, bytes) {
  const weibo = channel === 'weibo';
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(origin + '/function/' + channel);
  await page.locator('.news-note-editor').waitFor();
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
  const checkSingleCover = async (id, message) => {
    assert.equal(await pictureGroup.count(), 0, '小红书单图封面不显示排序栏');
    assert.deepEqual(await imageIds(editor.locator('figure img')), [id], message);
  };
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
  await page.locator('.news-note-editor').waitFor();
  await field.fill(body);
  await openAlbum();
  await select(101);
  await confirmPhotos(page, picker, [101]);
  await picker.waitFor({ state: 'hidden' });
  await waitSaved([101]);
  await checkSingleCover(101);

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
  await checkSingleCover(101);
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

  // Replace the entire set in one edit. The historical cover must stay first
  // even when the station returns the remaining photos in a different order.
  const previous = [105, 101, 103];
  await openAlbum();
  await select(105);
  await picker.getByRole('button', { name: '将照片 105 移至首位', exact: true }).click();
  await confirmPhotos(page, picker, previous);
  await picker.waitFor({ state: 'hidden' });
  await waitSaved(previous);
  assert.deepEqual(await visibleOrder(), previous);

  await openAlbum();
  await picker.getByRole('button', { name: '清空选择', exact: true }).click();
  await select(106);
  await confirmPhotos(page, picker, [106]);
  await picker.waitFor({ state: 'hidden' });
  await waitSaved([106]);
  await checkSingleCover(106);
  mock.revoked.add(101);

  const station = origin + '/api/photos/station-items';
  const fresh = photos.filter(photo => previous.includes(photo.id) && !mock.revoked.has(photo.id))
    .map(photo => ({ ...photo, url: photo.url + '?ma=undo', thumbUrl: photo.thumbUrl + '?ma=undo' }));
  const release = Promise.withResolvers();
  const requests = [];
  await page.route(station, async route => {
    requests.push(route.request());
    await release.promise;
    await route.fulfill({ json: { items: fresh } });
  });
  const staleReads = [];
  page.on('request', request => {
    const url = new URL(request.url());
    const id = Number(url.pathname.match(/^\/api\/image\/(?:photo|thumb)-(\d+)\.png$/)?.[1]);
    if (previous.includes(id) && (mock.revoked.has(id) || url.searchParams.get('ma') !== 'undo')) staleReads.push(id);
  });
  try {
    const [request] = await Promise.all([page.waitForRequest(station), button('撤销编辑').click()]);
    assert.equal(request.method(), 'POST');
    assert.equal(request.headers()['x-mamage-unit-id'], '82');
    assert.deepEqual(request.postDataJSON(), { photoIds: previous, projection: 'editor' });
    await checkSingleCover(106, '重查完成前不应显示历史照片');
    assert.equal(await field.inputValue(), body);
  } finally {
    release.resolve();
  }
  const pending = editor.getByRole('region', { name: '待核对配图' });
  await pending.getByRole('alert').filter({ hasText: '原第 2 张配图缺失。' }).waitFor();
  assert.match(await editor.locator('.news-note-review summary').innerText(), /缺图 1 张/);
  await waitSaved(previous);
  const pendingPhotos = await page.evaluate(({ key, channel }) =>
    JSON.parse(localStorage.getItem(key)).channelContent[channel].photos, { key, channel });
  assert.doesNotMatch(JSON.stringify(pendingPhotos), /editor-fixture|\/(?:photo|thumb)-101\.png/);
  const slots = pending.getByRole('list', { name: '原配图顺序' }).getByRole('listitem');
  assert.equal(await slots.count(), previous.length);
  assert.match(await slots.nth(1).innerText(), /缺图/);
  assert.equal(await slots.nth(1).getByRole('img').count(), 0);
  assert.deepEqual(await imageIds(slots.getByRole('img')), [105, 103]);
  assert.equal(await field.inputValue(), body);
  await pending.getByRole('button', { name: '使用剩余 2 张', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '确认更新配图？' });
  await confirm.getByRole('button', { name: '确认使用', exact: true }).click();
  await pending.waitFor({ state: 'hidden' });
  await waitSaved([105, 103]);
  assert.equal(requests.length, 1);
  assert.deepEqual(await visibleOrder(), [105, 103]);
  assert.deepEqual(await pictureGroup.getByRole('img').evaluateAll(nodes =>
    nodes.map(img => new URL(img.src).searchParams.get('ma'))), ['undo', 'undo']);
  const saved = await page.evaluate(({ key, channel }) =>
    JSON.parse(localStorage.getItem(key)).channelContent[channel].photos.map(({ id, url }) => ({ id, url })), { key, channel });
  assert.deepEqual(saved, fresh.toReversed().map(({ id, url }) => ({ id, url })));
  assert.deepEqual(staleReads, []);
  assert.equal(await field.inputValue(), body);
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

  const topic = page.getByRole('textbox', { name: '添加话题', exact: true });
  await topic.fill('旧稿待确认');
  await importText('正文.txt', Buffer.from('# 本地标题\n\n另一个原稿的正文。\n\n' + tag('保留')));
  assert.equal(await topic.inputValue(), '', '明确替换本稿时清除原稿未确认的话题');
  assert.equal(await button('移除话题 保留').count(), 0);
  if (!weibo) assert.equal(await page.getByRole('textbox', { name: '笔记标题' }).inputValue(), '本地标题');
  assert.deepEqual(await visibleOrder(), order);
  await page.reload();
  await pictureGroup.getByRole('img').first().waitFor();
  assert.equal(await topic.inputValue(), '');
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
  // With generation unavailable, an empty material panel starts collapsed at both widths.
  const summary = page.locator('.news-social-sources');
  const offline = summary.getByText('自动写稿暂不可用', { exact: true });
  const expand = summary.getByRole('button', { name: '展开素材与生成', exact: true, expanded: false });
  const materials = page.locator('.news-material-surface');
  await offline.waitFor();
  await expand.waitFor();
  assert.equal(await materials.isVisible(), false);
  assert.equal(await page.locator('html').getAttribute('data-glass-theme'), dark ? 'dark' : 'light');
  await checkContrast(page, [
    '.news-social-sources strong', '.news-social-sources .news-source-offline', '.news-social-sources .mamage-button-content',
  ]);
  await expand.click();
  await summary.getByRole('button', { name: '收起材料', exact: true, expanded: true }).waitFor();
  await offline.waitFor({ state: 'hidden' });
  const status = materials.locator('.news-ai-status');
  await status.getByText('暂未配置 AI 写作 · 可直接写稿或导入文稿', { exact: true }).waitFor();
  const retry = status.getByRole('button', { name: '重试', exact: true });
  await retry.waitFor();
  const segments = '.news-delivery-mode button';
  await checkContrast(page, [
    '.news-page-heading h2', '.news-page-heading h2 svg', page.viewportSize().width <= 768
      ? '.news-social-sources strong' : '.news-intake-heading h3', '.news-material-subtitle',
    '.news-intake .mamage-button-content', '.news-intake svg', '.activity-lookup-label button', segments,
    '.news-attachment-count', '.news-photo-empty', '.news-material-label', '.news-material-input',
    '.news-material-input::placeholder', '.news-material-surface > .news-field-count', '.news-ai-status',
    '.news-ai-status > span', '.news-ai-status .mamage-button-content',
    '.news-generate-button', '.news-generate-button svg', '.news-more-options > summary span',
  ]);
  await page.getByRole('button', { name: '导入文稿' }).hover();
  await checkContrast(page, ['.news-intake button:hover .mamage-button-content', '.news-intake button:hover svg']);
  const mode = page.locator(segments).nth(1);
  await mode.hover();
  await checkContrast(page, [segments]);
  await mode.click();
  await mode.locator('.mamage-segment-highlight').waitFor();
  await page.locator('.news-material-input').focus();
  assert.equal(await page.locator('.news-material-input').evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
  await retry.click();
  await status.waitFor({ state: 'hidden' });
  await page.locator('.news-generate-button:enabled').hover();
  await checkContrast(page, [segments, '.news-generate-button', '.news-generate-button svg']);
  await page.locator('.news-note-body textarea').fill('校园初雪');
  await page.reload();
  await page.locator('.news-note-title').waitFor();
  await checkContrast(page, [
    '.news-source-summary .mamage-button-icon', '.news-source-summary .mamage-button-content',
    '.news-document-controls .mamage-segmented button', '.news-note-label > span', '.news-note-title',
    '.news-note-title::placeholder', '.news-note-body textarea', '.news-note-body textarea::placeholder',
    '.news-note-topics input::placeholder', '.news-topic-entry button:disabled', '.news-topic-entry > span',
  ]);
  await page.getByRole('textbox', { name: '添加话题', exact: true }).fill('校园初雪');
  await checkContrast(page, ['.news-topic-entry button:enabled']);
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
      ['xiaohongshu', 'platform', 1280], ['weibo', 'platform', 1280],
      ['xiaohongshu', 'advisories', 390], ['weibo', 'advisories', 390],
      ['xiaohongshu', 'text-reimport', 390], ['weibo', 'text-reimport', 1200],
      ['xiaohongshu', 'topic-source', 390], ['weibo', 'topic-source', 1200],
      ['xiaohongshu', 'permission-revoked', 390],
      ['xiaohongshu', 'picker-undo', 1280], ['weibo', 'picker-undo', 1280],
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
        } else if (mode === 'platform') await verifyPlatformTools(page, mock, channel, bytes);
        else if (mode === 'advisories') await verifyAdvisories(page, mock, channel, bytes);
        else if (mode === 'text-reimport') await verifyTextReimport(page, mock, channel, bytes);
        else if (mode === 'topic-source') await verifySourceTopics(page, mock, channel, bytes);
        else if (mode === 'permission-revoked') await verifyRevokedPhotos(page, mock, channel);
        else if (mode === 'picker-undo') await verifyPickerUndo(page, mock, channel);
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

async function verifySourceTopics(page, mock, channel, bytes) {
  const weibo = channel === 'weibo';
  const other = weibo ? 'xiaohongshu' : 'weibo';
  const base = 'mamage.aiNewsWriter.draft.v2:71:82';
  const key = base + ':' + channel;
  const legacy = { activeChannelKey: other, selectedChannels: [other, channel], formValues: { sourceMaterial: material },
    channelContent: { [other]: { manual: true, markdownText: '校友论坛现场报道' } },
    topicDrafts: { [channel]: '新生', [other]: '校友论坛' } };
  await page.addInitScript(({ base, legacy }) => {
    if (localStorage.getItem(base) === null) localStorage.setItem(base, JSON.stringify(legacy));
  }, { base, legacy });
  await page.goto(origin + '/function/' + channel);
  const button = name => page.getByRole('button', { name, exact: true });
  const topic = page.getByRole('textbox', { name: '添加话题', exact: true });
  const body = page.getByRole('textbox', { name: weibo ? '微博正文' : '笔记正文', exact: true });
  const copyBody = button(weibo ? '复制全文' : '复制正文+话题');
  const pending = '新生开放日';
  assert.equal(await body.inputValue(), '');
  assert.equal(await topic.inputValue(), '新生');
  await topic.fill(pending);
  await button('直接编辑原文').click();
  assert.equal(await body.inputValue(), material);
  assert.equal(await topic.inputValue(), pending);
  await page.waitForFunction(({ key, channel, material }) =>
    JSON.parse(localStorage.getItem(key))?.channelContent?.[channel]?.markdownText === material, { key, channel, material });
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  assert.deepEqual(saved.topicDrafts, { [channel]: pending }, '拆分出的独立稿只保留本渠道输入');
  assert.deepEqual(saved.channelContent[channel].extra.hashtags, []);
  assert.deepEqual(await page.evaluate(base => JSON.parse(localStorage.getItem(base)), base), legacy);
  await page.reload();
  assert.equal(await topic.inputValue(), pending);
  assert.ok(await copyBody.isDisabled());
  assert.ok(await button('下载图文包').isDisabled());
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  assert.equal(await page.getByRole('tabpanel', { name: '稿件预览' }).locator('article > p').textContent(), material);
  await button('话题待确认').click();
  await topic.press('Escape');
  await copy(page, copyBody, material);
  await checkZip(page, mock, [], '', material, bytes, channel);
  await topic.fill('待清空话题');
  await button('清空草稿').click();
  const dialog = page.getByRole('dialog', { name: '清空当前草稿？', exact: true });
  await dialog.getByRole('button', { name: '清空草稿', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.reload();
  assert.equal(await body.inputValue(), '');
  assert.equal(await topic.inputValue(), '', '清空后不得重新带入旧稿话题');
  await verifyFirstEdit(page, channel, key);
  assert.deepEqual(await page.evaluate(base => JSON.parse(localStorage.getItem(base)), base), legacy);
  assert.deepEqual(mock.errors, []);
}

async function verifyFirstEdit(page, channel, key) {
  const button = name => page.getByRole('button', { name, exact: true });
  const body = page.locator('.news-note-body textarea');
  const first = channel === 'weibo' ? body : page.getByRole('textbox', { name: '笔记标题', exact: true });
  const undo = button('撤销编辑'), redo = button('重做编辑');
  assert.ok(await undo.isDisabled() && await redo.isDisabled());
  await first.focus();
  await page.keyboard.insertText('下周');
  await page.keyboard.insertText('开放报名');
  await first.press('Meta+z');
  assert.equal(await first.inputValue(), '', '空稿的第一组输入可以一次撤销');
  assert.ok(await undo.isDisabled() && await redo.isEnabled());
  assert.ok(await button('核对当前稿').isDisabled());
  assert.ok(await button('下载图文包').isDisabled());
  await page.waitForFunction(({ key, channel }) =>
    JSON.parse(localStorage.getItem(key))?.channelContent?.[channel]?.redoHistory?.length === 1, { key, channel });
  const saved = await page.evaluate(({ key, channel }) =>
    JSON.parse(localStorage.getItem(key)).channelContent[channel], { key, channel });
  assert.deepEqual(saved.extra.deliveryPhotoIds, [], '恢复空稿时参考图不能自动变成发布配图');
  await page.reload();
  assert.equal(await first.inputValue(), '');
  assert.equal(await body.inputValue(), '');
  assert.ok(await button('核对当前稿').isDisabled());
  await first.press('Meta+Shift+z');
  assert.equal(await first.inputValue(), '下周开放报名');
  await body.fill('请于周五前提交报名表。');
  await body.press('Control+z');
  assert.equal(await first.inputValue(), '下周开放报名');
  if (channel !== 'weibo') assert.equal(await body.inputValue(), '');
  await undo.click();
  assert.equal(await first.inputValue(), '');
  await first.fill('改为现场报名');
  assert.ok(await redo.isDisabled(), '从空稿重新写作后，不能重做旧稿');
  await first.press('Control+z');
  assert.equal(await first.inputValue(), '');
}

async function verifyPickerUndo(page, mock, channel) {
  const original = '校园开放日周六举行。';
  const edited = original + '请携带学生证。';
  const storageKey = 'mamage.aiNewsWriter.draft.v2:71:82:' + channel;
  await page.addInitScript(({ channel, original, storageKey }) => {
    if (localStorage.getItem(storageKey)) return;
    localStorage.setItem(storageKey, JSON.stringify({
      activeChannelKey: channel, selectedChannels: [channel],
      channelContent: { [channel]: { manual: true, markdownText: original, extra: { plainBody: true } } },
    }));
  }, { channel, original, storageKey });
  await page.goto(origin + '/function/' + channel);
  const editor = page.getByRole('tabpanel', { name: '编辑稿件' });
  const body = editor.getByRole('textbox', { name: channel === 'weibo' ? '微博正文' : '笔记正文', exact: true });
  assert.equal(await body.inputValue(), original);
  await body.fill(edited);
  assert.ok(await page.getByRole('button', { name: '撤销编辑', exact: true }).isEnabled());
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    await body.dispatchEvent('keydown', { key: 'z', ctrlKey: true, ...ime });
    assert.equal(await body.inputValue(), edited, '输入法组词期间不撤销稿件');
  }
  const topic = editor.getByRole('textbox', { name: '添加话题', exact: true });
  await topic.press('a');
  assert.equal(await topic.inputValue(), 'a');
  await topic.press('ControlOrMeta+z');
  assert.equal(await topic.inputValue(), '', '撤销未提交的话题输入');
  assert.equal(await body.inputValue(), edited);
  await topic.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y');
  assert.equal(await topic.inputValue(), 'a', '重做只恢复话题输入');
  await topic.press('ControlOrMeta+z');
  assert.equal(await topic.inputValue(), '');
  assert.ok(await page.getByRole('button', { name: '重做编辑', exact: true }).isDisabled());
  await editor.getByRole('button', { name: '从图库选图', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '选择活动照片', exact: true });
  const search = picker.getByRole('textbox', { name: '搜索活动相册', exact: true });
  await search.click();
  await page.keyboard.type('s');
  assert.equal(await search.inputValue(), 's');
  await search.press('ControlOrMeta+z');
  assert.equal(await search.inputValue(), '', '搜索框保留原生撤销');
  await search.fill('开放日');
  await search.press('Control+z');
  assert.ok(await picker.isVisible());
  // The dialog may make the background inaccessible to role-based queries.
  assert.equal(await page.locator('.news-note-body textarea').inputValue(), edited, '相册搜索撤销不得影响手改稿');
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await body.inputValue(), edited);
  await body.press('Control+z');
  assert.equal(await body.inputValue(), original, '关闭选图后正文仍能撤销');
  assert.ok(await page.getByRole('button', { name: '重做编辑', exact: true }).isEnabled());
  await topic.fill('新生报');
  await body.click();
  const resumeTopic = page.getByRole('button', { name: '话题待确认', exact: true });
  const copyBody = page.getByRole('button', { name: channel === 'weibo' ? '复制全文' : '复制正文+话题', exact: true });
  assert.equal(await topic.inputValue(), '新生报', '焦点变化不提交未完成话题');
  assert.ok(await copyBody.isDisabled());
  assert.ok(await page.getByRole('button', { name: '下载图文包', exact: true }).isDisabled());
  assert.ok(await page.getByRole('button', { name: '重做编辑', exact: true }).isEnabled(), '话题输入不清空重做历史');
  await page.waitForFunction(({ storageKey, channel }) =>
    JSON.parse(localStorage.getItem(storageKey))?.topicDrafts?.[channel] === '新生报', { storageKey, channel });
  await page.reload();
  await resumeTopic.click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '添加话题');
  assert.equal(await topic.inputValue(), '新生报');
  assert.equal(await editor.locator('.news-note-topics > button').count(), 0);
  await topic.press('Escape');
  await resumeTopic.waitFor({ state: 'hidden' });
  assert.equal(await topic.inputValue(), '');
  assert.ok(await copyBody.isEnabled());
  if (channel === 'xiaohongshu') {
    const title = editor.getByRole('textbox', { name: '笔记标题', exact: true });
    await title.press('ControlOrMeta+Shift+z');
    assert.equal(await body.inputValue(), edited, '笔记标题和正文共用稿件历史');
  }
  assert.deepEqual(mock.errors, []);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
