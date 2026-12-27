const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const png = fs.readFileSync(path.resolve(__dirname, '../public/favicon.png'));
const files = Array.from({ length:54 }, (_, index) => ({
  name:`batch-${String(index + 1).padStart(2, '0')}.png`, mimeType:'image/png', buffer:png,
}));

function media(id, projectId) {
  const url = `/api/image/${id}.png`;
  return { id, projectId, photographerId:7, photographerName:'Fixture', type:'normal', aiStatus:'skipped', width:32, height:32, url, thumbUrl:url };
}

async function scenario(browser, base, mode) {
  const home = mode === 'create';
  const switched = mode === 'switch';
  const filtered = mode === 'search';
  const small = switched || filtered;
  const target = home ? 9100 : 9001;
  const context = await browser.newContext({ viewport:{ width:390, height:900 }, isMobile:true, hasTouch:true,
    reducedMotion:'reduce', serviceWorkers:'block' });
  const writes = [], reads = [], searches = [], errors = [], external = [];
  const projects = new Map([
    [9001, { id:9001, name:'Upload fixture', adminId:7, unitId:1, canEdit:true }],
    [9002, { id:9002, name:'Other album', adminId:7, unitId:1, canEdit:true }],
  ]);
  const records = new Map([[11, media(11, 9001)], [12, media(12, 9002)]]);
  let unblockTail, tailWaiting, rejectTail = home, duplicate = true;
  const blocked = new Promise(resolve => { unblockTail = resolve; });
  const tailStarted = new Promise(resolve => { tailWaiting = resolve; });
  const photos = projectId => [...records.values()].filter(row => row.projectId === projectId).sort((a, b) => a.id - b.id);

  try {
    await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'upload-receipt-fixture'));
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), endpoint = url.pathname;
      if (url.origin !== base) { external.push(url.origin); return route.abort(); }
      if (!endpoint.startsWith('/api/')) return route.continue();
      const send = json => route.fulfill({ json });
      if (endpoint === '/api/users/me') return send({
        id:7, name:'Fixture', role:'admin', activeUnitId:1, workspaceEnabled:true, unitRole:'manager',
        permissions:['projects.view', 'projects.create', 'projects.update', 'photos.view', 'photos.edit', 'upload.photo'],
      });
      if (endpoint === '/api/workspaces') return send({
        enabled:true, activeUnitId:1, units:[{ id:1, name:'Fixture workspace', role:'manager' }],
      });
      if (endpoint === '/api/album-desktop') return send({
        albums:[...projects.values()], groups:[], sharedAlbums:[], sharedFolders:[],
        preferences:{ pins:[], colors:{}, recentItems:[] }, canOrganize:true,
        scope:{ userId:7, organizationId:2, unitId:1 }, workspaceRevision:1, userRevision:1,
      });
      if (endpoint === '/api/projects' && req.method() === 'POST') {
        assert.equal(req.headers()['x-mamage-unit-id'], '1');
        const project = { id:9100, name:req.postDataJSON().projectName, adminId:7, unitId:1, canEdit:true };
        projects.set(project.id, project);
        return send(project);
      }
      if (/^\/api\/projects\/\d+$/.test(endpoint)) {
        const id = Number(endpoint.split('/').at(-1));
        reads.push(id);
        return send({ ...projects.get(id), photos:photos(id),
          // The server's final cover can outrank the receipt fallback.
          ...(id === 9100 && records.has(154) ? { coverThumbUrl:records.get(154).thumbUrl } : {}),
        });
      }
      if (endpoint === '/api/photos/search') {
        const page = Number(url.searchParams.get('page'));
        searches.push(page);
        assert.equal(url.searchParams.get('projectId'), '9001');
        return send({ list:[page === 1 ? records.get(11) : media(13, 9001)], hasMore:page === 1, total:2 });
      }
      if (endpoint === '/api/upload/photo/direct/init') return route.fulfill({
        status:409, json:{ error:'DIRECT_UPLOAD_UNAVAILABLE' },
      });
      if (endpoint === '/api/upload/photo' && req.method() === 'POST') {
        assert.equal(req.headers()['x-mamage-unit-id'], '1');
        const form = await new Response(req.postDataBuffer(), { headers:{ 'Content-Type':req.headers()['content-type'] } }).formData();
        const file = form.get('file'), id = Number(file.name.match(/\d+/)[0]) + 100;
        assert.equal(Number(form.get('projectId')), target);
        writes.push(file.name);
        if (id > 101) {
          tailWaiting();
          await blocked;
        }
        if (id === 154 && rejectTail) {
          rejectTail = false;
          return route.fulfill({ status:422, json:{ error:'fixture rejection before storage' } });
        }
        // Model a replay of an already-confirmed upload in the first attempt.
        if (home && id === 102 && duplicate) {
          duplicate = false;
          return send(records.get(101));
        }
        const photo = media(id, target);
        records.set(id, photo);
        await send(photo).catch(error => {
          if (!switched) throw error;
        });
        return;
      }
      if (endpoint.startsWith('/api/image/')) return route.fulfill({ contentType:'image/png', body:png });
      if (endpoint.endsWith('/previews')) return send({ list:[] });
      if (endpoint === '/api/similarity/groups/simple') return send({ groups:[], photos:{} });
      return send({});
    });

    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(home ? base : `${base}/?projectId=9001${filtered ? '&q=fixture' : ''}`);
    let dialog, picker, submit, staged;
    const card = page.locator('[data-album-id="9100"]');
    const thumbnail = id => (home ? card : page).locator(`img[src*="/api/image/${id}.png"]`).first();
    if (home) {
      await page.getByRole('button', { name:'新建相册或文件夹', exact:true }).click();
      dialog = page.getByRole('dialog', { name:'新建', exact:true });
      await dialog.getByRole('textbox', { name:/相册名称/ }).fill('Receipt fixture');
      picker = dialog.getByRole('button', { name:'添加照片或视频', exact:true });
      submit = dialog.getByRole('button', { name:'创建', exact:true });
      staged = dialog.locator('.cam-preview-item');
    } else {
      await thumbnail(11).waitFor();
      if (filtered) {
        await page.getByRole('button', { name:'加载更多检索结果', exact:true }).click();
        await thumbnail(13).waitFor();
      }
      await page.getByRole('navigation', { name:'相册底部操作' })
        .getByRole('button', { name:'上传照片或视频', exact:true }).click();
      dialog = page.getByRole('dialog', { name:'上传照片与视频', exact:true });
      picker = dialog.locator('.detail-upload-picker');
      submit = dialog.getByRole('button', { name:'确认上传', exact:true });
      staged = dialog.locator('.detail-upload-preview-entry');
    }
    const chooser = page.waitForEvent('filechooser');
    await picker.click();
    await (await chooser).setFiles(small ? files.slice(0, 2) : files);
    await staged.last().waitFor({ state:'attached' });
    assert.equal(await staged.count(), small ? 2 : 54);
    const initialReads = reads.length;
    await submit.click();
    await dialog.getByText(small ? /已完成 1 \/ 2/ : /已完成 1 \/ 54/).waitFor();
    await tailStarted;
    if (filtered) assert.equal(await thumbnail(101).count(), 0);
    else await thumbnail(101).waitFor({ state:'attached' });
    assert.ok(await submit.isDisabled());
    assert.deepEqual(reads.slice(initialReads), [], 'The receipt must render without rereading the gallery');

    if (switched) {
      await page.evaluate(() => {
        history.pushState(null, '', '/?projectId=9002');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await thumbnail(12).waitFor();
      unblockTail();
      await dialog.waitFor({ state:'hidden' });
      await page.waitForLoadState('networkidle');
      assert.equal(await thumbnail(101).count(), 0);
      assert.equal(await thumbnail(102).count(), 0);
      assert.deepEqual(reads.slice(initialReads), [9002]);
    } else if (filtered) {
      unblockTail();
      await dialog.waitFor({ state:'hidden' });
      await page.waitForLoadState('networkidle');
      await thumbnail(13).waitFor();
      assert.equal(await thumbnail(101).count(), 0);
      assert.deepEqual(searches, [1, 2], 'Uploads preserve already loaded search results');
      assert.deepEqual(reads.slice(initialReads), [9001]);
    } else {
      if (home) await card.getByText('1 作品', { exact:true }).waitFor();
      unblockTail();
      if (home) {
        const retry = page.getByRole('dialog', { name:'相册已创建', exact:true });
        const button = retry.getByRole('button', { name:'重试 1 个文件', exact:true });
        await button.waitFor();
        await card.getByText('52 作品', { exact:true }).waitFor();
        assert.deepEqual(reads.slice(initialReads), [target], 'The partial batch also reconciles once');
        await button.click();
        await retry.waitFor({ state:'hidden' });
        await card.getByText('53 作品', { exact:true }).waitFor();
        await thumbnail(154).waitFor();
        assert.deepEqual(writes, [...files.map(file => file.name), files.at(-1).name]);
      } else {
        await dialog.waitFor({ state:'hidden' });
        await thumbnail(154).waitFor({ state:'attached' });
        const columns = await page.locator('.detail-masonry-column').evaluateAll(buckets => buckets.map(bucket =>
          [...bucket.querySelectorAll('[data-photo-id]')].map(item => Number(item.dataset.photoId))));
        const ordered = [11, ...Array.from({ length:54 }, (_, index) => 101 + index)];
        assert.ok(columns.length > 0);
        assert.deepEqual(columns, columns.map((_, column) =>
          ordered.filter((_, index) => index % columns.length === column)));
        assert.deepEqual(writes, files.map(file => file.name));
      }
      assert.deepEqual(reads.slice(initialReads), home ? [target, target] : [target], 'Only one reconciliation read per attempt');
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(`PASS upload receipts: ${mode}`);
  } finally {
    unblockTail();
    await context.close();
  }
}

async function main() {
  const { browser, base, close } = await openOfflineWeb(chromium, fixtureDist('MAMAGE_UPLOAD_RECEIPTS_DIST'));
  try {
    for (const mode of ['detail', 'create', 'switch', 'search']) await scenario(browser, base, mode);
  } finally {
    await close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
