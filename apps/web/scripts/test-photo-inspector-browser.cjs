const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const dist = path.resolve(process.env.MAMAGE_VIEWER_QA_DIST || path.join(__dirname, '../dist'));
const artifacts = process.env.MAMAGE_VIEWER_QA_DIR;
const baseline = process.env.MAMAGE_VIEWER_QA_BASELINE === '1';
const phase = baseline ? 'before' : 'after';
const prefix = 'photo-inspector';
const filename = '相机原片文件名_'.repeat(8) + 'landscape.JPG';
const description = '活动现场，两名工作人员正在整理物资，桌面摆有证件和资料。';
const caption = '我记录的合影时刻';
const peerCaption = '同事核对了开幕时间';
const viewports = [[1440, 960], [390, 844], [320, 640]];

async function serveBuild() {
  await fs.access(path.join(dist, 'index.html'));
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      const file = path.resolve(dist, '.' + pathname);
      const type = { '.js': 'application/javascript', '.css': 'text/css' }[path.extname(file)];
      const target = type && file.startsWith(dist + path.sep) ? file : path.join(dist, 'index.html');
      response.setHeader('Content-Type', type || 'text/html');
      response.end(await fs.readFile(target));
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function fixture(context, pixels, editable) {
  const photo = {
    id: 11, projectId: 9001, title: '校园活动纪实照片', originalFilename: filename,
    type: 'normal', url: '/api/image/fixture.jpg', thumbUrl: '/api/image/fixture.jpg', unitId: 1,
    photographerId: editable ? 7 : 8, photographerName: '摄影老师',
    description, descriptionSource: 'editor', tags: ['校园活动', '纪实', '多人', '物资整理', 'AI recommended'],
    tagsSource: 'ai', aiStatus: 'done', detailedDescription: description.repeat(8),
  };
  const nextPhoto = { ...photo, id: 12, title: '活动准备', originalFilename: 'IMG_0012.JPG' };
  const album = { id: 9001, name: '校园活动图库', images: [photo, nextPhoto], count: 2, adminId: 7, unitId: 1 };
  const actor = { id: 7, name: '本地编辑', role: 'admin', activeUnitId: 1, metadataEditScope: 'own',
    permissions: ['projects.view', 'photos.view', 'photos.edit', 'photos.zip', 'upload.photo', 'tags.edit'] };
  const edits = [];
  await context.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === 'PATCH' && pathname === '/api/photos/11') {
      assert.ok(editable);
      const { expectedMetadata, ...changes } = request.postDataJSON();
      const fields = Object.keys(expectedMetadata).filter(key => photo[key + 'Source'] !== 'ai'
        && JSON.stringify(photo[key]) !== JSON.stringify(expectedMetadata[key])
        && JSON.stringify(photo[key]) !== JSON.stringify(changes[key]));
      if (fields.length) {
        return route.fulfill({ status: 409, json: { error: 'PHOTO_METADATA_CHANGED', fields, current: photo } });
      }
      edits.push({ expectedMetadata, ...changes });
      Object.assign(photo, changes);
      for (const field of Object.keys(changes)) photo[field + 'Source'] = 'editor';
      return route.fulfill({ json: photo });
    }
    assert.equal(request.method(), 'GET', pathname);
    if (pathname.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: pixels });
    if (pathname === '/api/photos/search') return route.fulfill({
      contentType: 'application/x-ndjson',
      body: [
        { type: 'results', data: { list: [photo], search: { aiUsed: false, chips: [] }, total: 1 } },
        { type: 'complete', data: { total: 1, hasMore: false, search: {} } },
      ].map(frame => JSON.stringify(frame)).join('\n') + '\n',
    });
    const responses = {
      '/api/users/me': actor,
      '/api/workspaces': { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '校园媒体组', role: 'manager' }] },
      '/api/projects/9001': album,
      '/api/photos': { list: album.images, total: 2, hasMore: false },
      '/api/photos/11': photo,
      '/api/photos/12': nextPhoto,
      '/api/album-desktop': { albums: [album], groups: [], preferences: { pins: [], recentItems: [], colors: {}, dismissed: [] } },
    };
    return route.fulfill({ json: responses[pathname] || {} });
  });
  return { photo, edits };
}

async function openInspector(context, url) {
  const page = await context.newPage();
  await page.goto(url + '/?projectId=9001&photoId=11');
  const media = page.locator('.viewer-slide.is-active img.viewer-carousel-img');
  await media.evaluate(img => img.decode());
  const toggle = page.getByRole('button', { name: '显示信息', exact: true });
  if (await toggle.count()) await toggle.click();
  await page.getByRole('complementary', { name: '媒体信息' }).waitFor();
  return page;
}

async function checkDisclosure(page, width) {
  const disclosure = page.locator('.viewer-filename-toggle');
  const name = page.locator('.viewer-sidebar-head strong');
  const collapsed = await name.evaluate(el => ({
    width: el.clientWidth, scrollWidth: el.scrollWidth, height: el.getBoundingClientRect().height,
  }));
  assert.ok(collapsed.scrollWidth > collapsed.width, 'The long name is shortened on first view');
  assert.ok(collapsed.height <= 21, 'The filename uses one line');
  assert.equal(await disclosure.getAttribute('aria-controls'), await name.getAttribute('id'));
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  const target = await disclosure.boundingBox();
  assert.ok(target.width >= 44 && target.height >= 44);
  if (width < 500) {
    await disclosure.tap();
  } else {
    await disclosure.focus();
    await page.keyboard.press('Enter');
  }
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(await name.textContent(), filename);
  assert.ok(await name.evaluate(el => el.clientWidth >= el.scrollWidth && el.clientHeight >= el.scrollHeight));
  await capture(page, width, 'filename');
  if (width < 500) await disclosure.tap();
  else await page.keyboard.press('Space');
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
}

async function checkGlassPanel(viewer) {
  const panel = viewer.getByRole('complementary', { name: '媒体信息' });
  await panel.waitFor();
  assert.equal(await panel.getAttribute('data-glass-css'), 'panel');
  assert.equal(await panel.evaluate(el => getComputedStyle(el).borderRadius), '26px');
  const shadows = await panel.evaluate(el => {
    const actual = getComputedStyle(el).boxShadow;
    el.style.boxShadow = 'var(--glass-floating-edge)';
    const glassEdge = getComputedStyle(el).boxShadow;
    el.style.removeProperty('box-shadow');
    return { actual, glassEdge };
  });
  assert.equal(shadows.actual, shadows.glassEdge, 'The inset viewer panel uses the shared glass edge');
  assert.ok(await panel.evaluate(el => Math.abs(el.getBoundingClientRect().height - el.parentElement.clientHeight) <= 1),
    'The panel fills the space allocated by the viewer');
  const close = panel.getByRole('button', { name: '关闭信息', exact: true });
  const hitArea = await close.boundingBox();
  assert.ok(hitArea.width >= 44 && hitArea.height >= 44);
  await close.click();
  await panel.waitFor({ state: 'hidden' });
  const toggle = viewer.getByRole('button', { name: '显示信息', exact: true });
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
  await toggle.click();
  await panel.waitFor();
}

async function checkReadOnly(browser, url, pixels) {
  const context = await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true,
    isMobile: true, reducedMotion: 'reduce' });
  try {
    await context.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort());
    await context.addInitScript(() => {
      localStorage.setItem('mamage_jwt_token', 'local-photo-inspector');
      localStorage.setItem('mamage-ui-zoom', '1');
      localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: true, blur: 20 }));
    });
    const { edits } = await fixture(context, pixels, false);
    const page = await openInspector(context, url);
    const info = page.getByRole('complementary', { name: '媒体信息' });
    assert.equal(await info.locator('#viewer-description').count(), 0);
    assert.equal(await info.getByText(description, { exact: true }).count(), 1);
    const expand = info.getByRole('button', { name: '查看全名' });
    await expand.tap();
    assert.equal(await info.locator('strong').first().textContent(), filename);
    await page.getByRole('button', { name: '下一张', exact: true }).tap();
    await expand.waitFor({ state: 'hidden' });
    assert.equal(await info.locator('.viewer-sidebar-head strong').textContent(), 'IMG_0012.JPG');
    assert.equal(await info.locator('button[aria-expanded="true"]').count(), 0);
    await page.goto(url);
    const search = page.getByRole('textbox', { name: '用自然语言搜索项目、照片、人物或场景', exact: true });
    await search.fill('校园活动');
    await search.press('Enter');
    await page.getByTitle('点击预览大图', { exact: true }).tap();
    const preview = page.getByRole('dialog', { name: '照片预览', exact: true });
    await preview.getByRole('button', { name: '显示信息', exact: true }).tap();
    await checkGlassPanel(preview);
    await preview.getByRole('button', { name: '查看全名' }).tap();
    assert.equal(await preview.locator('.viewer-sidebar-head strong').textContent(), filename);
    assert.equal(await preview.locator('#viewer-description').count(), 0);
    await capture(page, 320, 'readonly-dark');
    assert.deepEqual(edits, []);
  } finally {
    await context.close();
  }
}

function capture(page, width, state) {
  if (artifacts) return page.screenshot({
    path: path.join(artifacts, `${prefix}-${phase}-${width}-${state}.png`), animations: 'disabled',
  });
}

async function measure(page) {
  return page.locator('.viewer-details-panel').evaluate(panel => {
    const bounds = el => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), bottom: Math.round(r.bottom) };
    };
    const head = panel.querySelector('.viewer-sidebar-head');
    const name = head.querySelector('strong');
    const info = panel.querySelector('.viewer-info-card');
    const field = panel.querySelector('#viewer-description');
    const media = document.querySelector('.viewer-slide.is-active .viewer-carousel-img');
    const visibleField = field ? Math.max(0, Math.min(bounds(field).bottom, bounds(info).bottom) - Math.max(bounds(field).y, bounds(info).y)) : null;
    return { header: bounds(head), filenameHeight: bounds(name).height, scrollArea: bounds(info),
      horizontalOverflow: Math.max(0, info.scrollWidth - info.clientWidth, panel.scrollWidth - panel.clientWidth),
      description: field ? bounds(field) : null, visibleDescriptionHeight: visibleField, image: bounds(media) };
  });
}

async function run() {
  if (artifacts) await fs.mkdir(artifacts, { recursive: true });
  const pixels = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#6b968e' } })
    .composite([{ input: { create: { width: 1600, height: 32, channels: 3, background: '#e3b372' } }, top: 0, left: 0 },
      { input: { create: { width: 1600, height: 32, channels: 3, background: '#bf7683' } }, top: 868, left: 0 }]).jpeg().toBuffer();
  const { server, url } = await serveBuild();
  const browser = await chromium.launch();
  const results = [];
  try {
    for (const [width, height] of viewports) {
      const context = await browser.newContext({
        viewport: { width, height }, reducedMotion: 'reduce', hasTouch: width < 500, isMobile: width < 500,
      });
      try {
        await context.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort());
        await context.addInitScript(() => {
          localStorage.setItem('mamage_jwt_token', 'local-photo-inspector');
          localStorage.setItem('mamage-ui-zoom', '1');
          localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: false, blur: 20 }));
        });
        const { photo, edits } = await fixture(context, pixels, true);
        const page = await openInspector(context, url);
        const editor = page.locator('#viewer-description');
        await editor.waitFor();
        assert.equal(await editor.inputValue(), description);
        assert.equal(await page.locator('.viewer-sidebar-head strong').textContent(), filename);
        await capture(page, width, 'landing');
        const landing = await measure(page);
        if (!baseline) {
          await checkGlassPanel(page);
          await checkDisclosure(page, width);
        }

        const peer = await openInspector(context, url);
        await editor.fill(caption);
        const tags = page.locator('#viewer-tag-input');
        await tags.fill('晚场活动');
        await peer.locator('#viewer-description').fill(peerCaption);
        await peer.getByRole('button', { name: '保存', exact: true }).click();
        await peer.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '保存', exact: true }).click();
        const conflict = page.getByRole('alert').filter({ hasText: '这张照片的资料已有更新' });
        await conflict.getByText(new RegExp(peerCaption)).waitFor();
        assert.equal(await editor.inputValue(), caption);
        const keep = page.getByRole('button', { name: '保存我的修改', exact: true });
        if (!baseline) assert.equal(await conflict.locator('strong').evaluate(el => el === document.activeElement), true);
        await keep.evaluate(el => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
        await capture(page, width, 'conflict');
        const conflictLayout = await measure(page);
        results.push({ width, height, landing, conflict: conflictLayout });
        if (!baseline) {
          // Interaction and geometry checks share the exact fixture used for the baseline captures.
          assert.equal(landing.horizontalOverflow, 0);
          assert.equal(conflictLayout.horizontalOverflow, 0);
          assert.ok(landing.visibleDescriptionHeight >= landing.description.height - 1);
          if (width < 500) assert.ok(landing.image.bottom <= landing.header.y);
          const accept = page.getByRole('button', { name: '采用已保存内容', exact: true });
          for (const button of [keep, accept]) {
            const box = await button.boundingBox();
            assert.ok(box.height >= 44 && box.width >= 44);
            assert.ok(await button.evaluate(el => {
              const { x, y, width, height } = el.getBoundingClientRect();
              return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
            }));
          }
          await page.keyboard.press('Tab');
          assert.equal(await accept.evaluate(el => el === document.activeElement), true);
          await page.keyboard.press('Enter');
          assert.equal(await editor.inputValue(), peerCaption);
          assert.equal(await tags.inputValue(), '晚场活动');
          await page.getByRole('button', { name: '保存', exact: true }).click();
          await page.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
          assert.ok(photo.tags.includes('晚场活动') && photo.tags.includes('AI recommended'));
          await editor.fill(caption);
          const peerEdit = async current => {
            await peer.locator('#viewer-description').fill(current);
            await peer.getByRole('button', { name: '保存', exact: true }).click();
            await peer.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
          };
          await peerEdit('校对组补充了闭幕时间');
          await page.getByRole('button', { name: '保存', exact: true }).click();
          await conflict.getByText(/校对组补充了闭幕时间/).waitFor();
          await peerEdit('校对组再次更新');
          if (width < 500) await keep.tap();
          else await keep.press('Enter');
          await conflict.getByText(/校对组再次更新/).waitFor();
          await keep.click();
          await conflict.waitFor({ state: 'detached' });
          assert.equal(photo.description, caption);
          assert.equal(edits.at(-1).expectedMetadata.description, '校对组再次更新');
        }
      } finally {
        await context.close();
      }
    }
    if (!baseline) await checkReadOnly(browser, url, pixels);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  if (artifacts) await fs.writeFile(path.join(artifacts, `${prefix}-${phase}-metrics.json`), JSON.stringify(results, null, 2) + '\n');
  console.log(`Photo inspector ${phase} passed at ${results.map(result => result.width).join(', ')} CSS px`);
}

run().catch(error => { console.error(error); process.exitCode = 1; });
