const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const { userAccessProfile } = require('../../server/lib/access_policy');
const dist = path.resolve(process.env.MAMAGE_DETAIL_QA_DIST || path.join(__dirname, '../dist'));
const output = path.resolve(process.env.MAMAGE_DETAIL_QA_DIR || path.join(__dirname, '../../../.local/project-detail-integration-qa'));

async function assertLayout(page, locator) {
  const box = await locator.boundingBox(), viewport = page.viewportSize();
  assert.ok(box && box.width > 100 && box.height > 30, 'Surface must be nonblank and measurable');
  assert.ok(box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1
    && box.y + box.height <= viewport.height + 1, `Surface must fit viewport: ${JSON.stringify(box)}`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal overflow');
}

async function modalChrome(dialog) {
  return dialog.evaluate(root => {
    const measure = (selector, property) => getComputedStyle(root.querySelector(selector))[property];
    return {
      radius: measure('.mamage-modal-content', 'borderTopLeftRadius'),
      headline: measure('.mamage-modal-title', 'fontSize'),
      gutter: measure('.mamage-modal-header', 'paddingLeft'),
      bodyGutter: measure('.mamage-modal-body', 'paddingLeft'),
      footerGutter: measure('.mamage-modal-footer', 'paddingLeft'),
      actionHeight: measure('.mamage-modal-footer > .mamage-button-primary', 'height'),
    };
  });
}

function imageFileTransfer(page, picture, name) {
  return page.evaluateHandle(({ bytes, name }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(bytes)], name, { type: 'image/jpeg' }));
    return transfer;
  }, { bytes: [...picture], name });
}

async function dragPhotoToStation(page, picture) {
  const source = page.locator('[data-photo-id="11"] .detail-photo-img').first();
  const station = page.locator('[data-transfer-station-root="1"]').getByTitle('中转站', { exact: true });
  await station.waitFor();
  const unrelated = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.setData('text/plain', '相册名称');
    return data;
  });
  try {
    await station.dispatchEvent('dragover', { dataTransfer: unrelated });
    assert.equal(await page.locator('.station-launcher.is-drag-over').count(), 0, 'dragging text past the station leaves it closed');
  } finally { await unrelated.dispose(); }
  const dataTransfer = await imageFileTransfer(page, picture, 'already-in-album.jpg');
  try {
    await source.dispatchEvent('dragstart', { dataTransfer });
    const types = await dataTransfer.evaluate(transfer => Array.from(transfer.types));
    assert.ok(types.includes('Files') && types.includes('application/x-mamage-photo'));
    const upload = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname.startsWith('/api/upload/'),
      { timeout: 1200 }).then(() => true, err => {
      if (err.name !== 'TimeoutError') throw err;
      return false;
    });
    await station.dispatchEvent('dragenter', { dataTransfer });
    await station.dispatchEvent('dragover', { dataTransfer });
    await station.dispatchEvent('drop', { dataTransfer });
    await source.dispatchEvent('dragend', { dataTransfer });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:2:1') || '[]')
      .some(photo => Number(photo.id) === 11));
    assert.equal(await upload, false, 'Dragging an existing photo into the station must not upload a copy to the album');
    assert.equal(await page.getByRole('dialog', { name: '上传照片与视频', exact: true }).count(), 0);
  } finally { await dataTransfer.dispose(); }
}

async function dragLocalImageToAlbum(page, picture, timeline) {
  const target = timeline ? page.locator('.detail-timeline-rail-item').filter({ hasText: 'Closing' }) : page.locator('.detail-page');
  const dataTransfer = await imageFileTransfer(page, picture, 'file-from-computer.jpg');
  try {
    await target.dispatchEvent('dragenter', { dataTransfer });
    await page.locator('.detail-file-drop-overlay').waitFor();
    await target.dispatchEvent('dragover', { dataTransfer });
    await target.dispatchEvent('drop', { dataTransfer });
    await page.locator('[data-photo-id="93"]').waitFor();
    await page.locator('.detail-file-drop-overlay').waitFor({ state: 'detached' });
    await page.getByRole('dialog', { name: '上传照片与视频', exact: true }).waitFor({ state: 'hidden' });
  } finally { await dataTransfer.dispose(); }
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const picture = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#638d83' } }).jpeg().toBuffer();
  const server = http.createServer((req, res) => {
    const file = path.join(dist, new URL(req.url, 'http://fixture').pathname);
    const target = file.startsWith(dist + '/') && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    res.setHeader('Content-Type', target.endsWith('.js') ? 'application/javascript' : target.endsWith('.css') ? 'text/css' : target.endsWith('.png') ? 'image/png' : 'text/html');
    fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(), results = [];
  try {
    const widths = process.env.MAMAGE_DETAIL_QA_WIDTH ? [Number(process.env.MAMAGE_DETAIL_QA_WIDTH)] : [1440, 390];
    const scopes = process.env.MAMAGE_DETAIL_QA_SCOPE ? [process.env.MAMAGE_DETAIL_QA_SCOPE] : ['own', 'unit', 'organization', 'none'];
    for (const width of widths) for (const scope of scopes) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      const errors = [], unexpected = [], writes = [], visualFindings = [];
      const timeline = scope === 'unit';
      const workspace = { userId: 7, orgId: 2, enabled: true, unitId: 1,
        userRole: scope === 'organization' ? 'superadmin' : scope === 'none' ? 'visitor' : 'admin',
        role: scope === 'unit' ? 'manager' : scope === 'none' ? 'viewer' : 'editor', collegeAdmin: scope === 'organization' };
      const access = userAccessProfile(workspace, ['projects.view', 'photos.view', 'photos.zip'], { search: false, manage: false });
      const user = { id: 7, name: 'Integration user', role: workspace.userRole, organization_id: 2, activeUnitId: 1,
        workspaceEnabled: true, unitRole: workspace.role, collegeAdmin: workspace.collegeAdmin, ...access };
      let photos = [
        { id: 11, photographerId: 7, type: 'normal', title: 'Own photo', tags: ['运动会'], faceNames: ['甲同学'], photographerName: '供图甲' },
        { id: 12, photographerId: 8, type: 'normal', title: 'Peer photo' },
        { id: 13, photographerId: 7, type: 'video', title: 'Own video', processingStatus: 'failed' },
        { id: 14, photographerId: 8, type: 'video', title: 'Peer video', processingStatus: 'failed' },
        { id: 15, photographerId: null, type: 'normal', title: 'Unknown owner' },
      ].map(photo => ({ ...photo, projectId: 9001, unitId: 1, url: `/api/image/${photo.id}.jpg`,
        thumbUrl: `/api/image/${photo.id}.jpg`, aiStatus: 'skipped', ...(timeline ? { timelineSectionId: 21 } : {}) }));
      const similar = [
        ['并列第一 A', 84], ['并列第一 B', 84], ['尚未评分', null],
        ['已加推荐', 70, ['推荐']], ['本人较低分', 63], ['同组较低分', 60],
      ].map(([title, aiScore, tags = []], index) => {
        const id = 201 + index;
        return { ...photos[0], id, photographerId: index === 5 ? 8 : 7, title, aiScore, tags,
          url: `/api/image/${id}.jpg`, thumbUrl: `/api/image/${id}.jpg`,
          ...(index === 0 ? {aiQuality:{tier:'recommended',dims:{sharpness:86},reason:'主体清晰，发言动作完整'}} : {}) };
      });
      photos.push(...similar);
      const lateSimilar = { ...similar[0], id: 207, title: '新加入的相似照片',
        url: '/api/image/207.jpg', thumbUrl: '/api/image/207-thumb.jpg' };
      const similarityReads = [];
      let rejectSimilarityBatch = scope === 'none';
      let project = { id: 9001, title: 'Integration album', name: 'Integration album', adminId: 7, unitId: 1,
        description: 'Original description', eventDate: '2026-10-30', tags: ['original'], timelineEnabled: timeline,
        timelineSections: timeline ? [{ id: 21, name: 'Opening', sortOrder: 0 }, { id: 22, name: 'Closing', sortOrder: 1 }] : [] };
      let sectionRefreshFailures = 0, holdSectionRetry = null;
      const sectionReads = [];
      let rejectDelete = false, rejectAlbumDelete = true, albumDeleted = false;
      let rejectTransfer = false, holdTargets = null, holdTransfer = null;
      const transferRequestIds = [];
      let holdUpload = null, holdVideo = null, holdEdit = null, holdAlbumDelete = null, page;
      let findMeChrome;
      const base = `http://127.0.0.1:${server.address().port}`;
      const snapshot = () => ({ ...project, images: photos, count: photos.length });
      try {
        await context.addInitScript(() => {
          localStorage.setItem('mamage_jwt_token', 'isolated-project-detail-integration');
          window.__MAMAGE_DISABLE_DIRECT_UPLOAD__ = true;
        });
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url()), p = url.pathname;
          if (url.origin !== base) { unexpected.push(`External request ${url.origin}`); return route.abort(); }
          if (!p.startsWith('/api/')) return route.continue();
          const send = json => route.fulfill({ json });
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: picture });
          if (p === '/api/faces/find-me') return send({ matches: [{photoId: 12, title: '唯一命中', thumbUrl: '/api/image/12.jpg'}] });
          if (p === '/api/photos/album-transfer-targets') {
            if (holdTargets) await holdTargets.promise;
            assert.equal(req.headers()['x-mamage-unit-id'], '1');
            assert.ok(url.searchParams.get('photoIds'));
            return send({ albums: [
              { id: 9002, name: '本部门相册', unitName: 'Integration group', date: '2026-10-31' },
              { id: 9003, name: '共同编辑相册', unitName: 'Other group', date: '2026-10-31', shared: true },
            ] });
          }
          if (p === '/api/photos/album-transfer') {
            const { clientRequestId, ...body } = req.postDataJSON();
            assert.match(clientRequestId || '', /^[a-zA-Z0-9_-]{16,64}$/);
            transferRequestIds.push(clientRequestId);
            writes.push({ kind: 'transfer', body, unit: req.headers()['x-mamage-unit-id'] });
            if (holdTransfer) await holdTransfer.promise;
            if (rejectTransfer) return route.fulfill({ status: 502, json: { error: 'ALBUM_TRANSFER_STORAGE_ERROR' } });
            if (body.mode === 'move') photos = photos.filter(photo => !body.photoIds.includes(photo.id));
            return send({ ...body, photoIds: body.mode === 'copy' ? body.photoIds.map(id => id + 10000) : body.photoIds });
          }
          if (p.startsWith('/api/projects/9001/timeline-sections') && req.method() !== 'GET') {
            const body = req.postDataJSON();
            writes.push({kind:'timeline', path:p, method:req.method(), body});
            sectionRefreshFailures = 1;
            const rows = project.timelineSections;
            if (p.endsWith('/reorder')) {
              project.timelineSections = body.sectionIds.map((id, index) => ({...rows.find(row => String(row.id) === String(id)), sortOrder:index}));
              return send({ok:true});
            }
            if (req.method() === 'DELETE') {
              project.timelineSections = rows.filter(row => row.id !== 23);
              return send({ok:true});
            }
            const changed = req.method() === 'POST' ? {id:23, projectId:9001, sortOrder:rows.length, ...body}
              : {...rows.find(row => row.id === 23), ...body};
            project.timelineSections = req.method() === 'POST' ? [...rows, changed]
              : rows.map(row => row.id === 23 ? changed : row);
            return send(changed);
          }
          if (req.method() === 'POST' && p === '/api/photos/assign-section') {
            const body = req.postDataJSON();
            writes.push({ kind:'section', body });
            photos = photos.map(photo => body.photoIds.includes(photo.id) ? { ...photo, timelineSectionId:body.timelineSectionId } : photo);
            sectionRefreshFailures = 2;
            return send({ ok:true, updated:body.photoIds.length, timelineSectionId:body.timelineSectionId, notFoundIds:[] });
          }
          if (req.method() === 'POST' && p === '/api/photos/delete') {
            const body = req.postDataJSON(); writes.push({ kind: 'delete', path: p, method: req.method(), body });
            if (rejectDelete) { rejectDelete = false; return route.fulfill({ status: 403, json: { error: 'PHOTO_DELETE_FORBIDDEN' } }); }
            photos = photos.filter(photo => !body.photoIds.includes(photo.id));
            return send({ deletedIds: body.photoIds });
          }
          if (req.method() === 'DELETE' && p === '/api/projects/9001') {
            writes.push({ kind: 'album-delete', authorization: req.headers().authorization, unit: req.headers()['x-mamage-unit-id'] });
            if (rejectAlbumDelete) {
              rejectAlbumDelete = false;
              return route.fulfill({ status: 403, json: { error: 'FORBIDDEN' } });
            }
            if (holdAlbumDelete) await holdAlbumDelete.promise;
            albumDeleted = true;
            return send({ success: true, deletedProjectId: 9001 });
          }
          if (req.method() === 'POST' && p === '/api/projects/9001/update') {
            const body = req.postDataJSON(); writes.push({ kind: 'edit', path: p, method: req.method(), body, authorization: req.headers().authorization });
            if (holdEdit) await holdEdit.promise;
            project = { ...project, ...body, title: body.projectName, name: body.projectName };
            return send({ ok: true });
          }
          if (req.method() === 'POST' && p === '/api/upload/video/direct/init') {
            writes.push({ kind: 'video-init', path: p, method: req.method(), body: req.postDataJSON() });
            return route.fulfill({ status: 409, json: { error: 'DIRECT_UPLOAD_UNAVAILABLE' } });
          }
          if (req.method() === 'POST' && ['/api/upload/photo', '/api/upload/video'].includes(p)) {
            const form = await new Response(req.postDataBuffer(), { headers: { 'Content-Type': req.headers()['content-type'] } }).formData();
            const fields = Object.fromEntries([...form.entries()].filter(([key]) => key !== 'file'));
            const file = form.get('file');
            writes.push({ kind: 'upload', path: p, method: req.method(), fields, name: file.name, size: file.size,
              clientRequestIds: form.getAll('clientRequestId'),
              authorization: req.headers().authorization, unit: req.headers()['x-mamage-unit-id'] });
            if (holdUpload) await holdUpload.promise;
            const video = p.endsWith('/video');
            if (video && holdVideo) await holdVideo.promise;
            const photo = { id: video ? 92 : file.name === 'file-from-computer.jpg' ? 93 : 91, projectId: 9001, unitId: 1, photographerId: 7,
              type: video ? 'video' : 'normal', title: file.name, ...(video ? { processingStatus: 'failed' } : {}),
              ...(fields.timelineSectionId ? { timelineSectionId: Number(fields.timelineSectionId) } : {}),
              url: '/api/image/91.jpg', thumbUrl: '/api/image/91.jpg', aiStatus: 'skipped' };
            photos = [photo, ...photos]; return send(photo);
          }
          if (p === '/api/photos/station-items' && req.method() === 'POST') {
            const { photoIds } = req.postDataJSON();
            const unit = req.headers()['x-mamage-unit-id'];
            if (req.headers().authorization !== 'Bearer isolated-project-detail-integration') {
              return route.fulfill({ status: 401, json: { error: 'Missing Authorization Bearer token' } });
            }
            if (unit !== '1') return route.fulfill({ status: 403, json: { error: 'UNIT_FORBIDDEN' } });
            if (photoIds.includes(lateSimilar.id)) {
              similarityReads.push({ method: 'POST', photoIds, unit });
              if (rejectSimilarityBatch) {
                rejectSimilarityBatch = false;
                return route.fulfill({ status: 403, json: { error: 'UNIT_FORBIDDEN' } });
              }
            }
            return send({ items: photoIds.flatMap(id => {
              const photo = photos.find(item => item.id === id);
              if (!photo) return [];
              const video = photo.type === 'video';
              return [{ id, projectId: photo.projectId, projectTitle: project.name, originalFilename: photo.title,
                url: photo.url, thumbUrl: photo.thumbUrl, playbackUrl: null,
                mediaType: video ? 'video' : 'image', mimeType: video ? 'video/mp4' : 'image/jpeg',
                ...(video ? {} : { description: null, tags: photo.tags || [] }) }];
            }) });
          }
          if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
            unexpected.push(`${req.method()} ${p}`); return route.fulfill({ status: 500, json: { error: 'UNEXPECTED_WRITE' } });
          }
          if (p === '/api/users/me') return send(user);
          if (p === '/api/workspaces') return send({ enabled: true, activeUnitId: 1, collegeAdmin: workspace.collegeAdmin,
            units: [{ id: 1, name: 'Integration group', role: workspace.role }], shareTargets: [] });
          if (p === '/api/album-desktop') return send({ albums: [
            { id: 9002, name: 'Remaining album', count: 0 },
            ...(albumDeleted ? [] : [{ id: project.id, name: project.name, count: photos.length }]),
          ], groups: [], sharedAlbums: [], sharedFolders: [], preferences: { pins: [], colors: {}, recentItems: [] },
          workspaceRevision: 1, userRevision: 1, canOrganize: false, canDeleteFolders: false,
          scope: { userId: 7, organizationId: 2, unitId: 1 } });
          if (p === '/api/projects/9001') {
            if (sectionRefreshFailures) {
              sectionRefreshFailures--;
              sectionReads.push(503);
              return route.fulfill({ status:503, body:'<html>unavailable</html>', contentType:'text/html' });
            }
            sectionReads.push(200);
            if (holdSectionRetry) await holdSectionRetry.promise;
            return send(snapshot());
          }
          if (p === '/api/photos') return send({ list: photos, total: photos.length });
          if (/^\/api\/photos\/\d+$/.test(p)) {
            const photo = photos.find(item => item.id === Number(p.split('/').at(-1)));
            return photo ? send(photo) : route.fulfill({ status: 404, json: { error: 'Photo not found' } });
          }
          if (p === '/api/projects/import-status') return send({ statuses: {} });
          if (p === '/api/similarity/groups/simple' && req.method() === 'GET') {
            const projectId = url.searchParams.get('projectId');
            const unit = req.headers()['x-mamage-unit-id'];
            similarityReads.push({ method: 'GET', projectId, unit });
            if (projectId !== '9001' || unit !== '1') return route.fulfill({ status: 404, json: { error: 'Project not found' } });
            // The latest grouping can include a photo added after the initial album snapshot.
            if (!photos.some(photo => photo.id === lateSimilar.id)) photos.push(lateSimilar);
            return send({ modelName: 'resnet50', threshold: 0.6, minSize: 2, mode: 'clique',
              groups: [similar.map(photo => photo.id), [11, lateSimilar.id]] });
          }
          return send([]);
        });
        page = await context.newPage(); page.setDefaultTimeout(8000);
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(base + '/?projectId=9001');
        const dock = page.getByRole('navigation', { name: '相册底部操作', exact: true });
        await dock.waitFor();
        await page.locator('[data-photo-id="11"]').waitFor();
        const functions = dock.getByRole('button', { name: '打开功能', exact: true });
        await functions.click();
        const actions = page.getByRole('dialog', { name: '相册操作', exact: true });
        await actions.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)));
        await assertLayout(page, actions);
        const pane = await actions.boundingBox(), dockBox = await dock.boundingBox();
        assert.ok(Math.abs(pane.x + pane.width / 2 - (await page.evaluate(() => document.documentElement.clientWidth)) / 2) <= 1,
          'The panel is centered on the page');
        assert.ok(dockBox.y - pane.y - pane.height >= 8, 'The panel clears the top of the dock');
        const media = actions.getByRole('radiogroup', { name: '媒体类型筛选' });
        assert.equal(await media.getByRole('radio', { name: /^全部/ }).getAttribute('aria-checked'), 'true');
        const recommendations = actions.getByRole('button', { name: '查看 AI 推荐照片' });
        assert.ok(await recommendations.isVisible());
        if (scope === 'none') {
          assert.equal(await actions.getByRole('button', { name: '从外部链接转存照片' }).count(), 0);
        }
        const close = actions.getByRole('button', { name: '关闭', exact: true });
        assert.ok(await close.evaluate(node => document.activeElement === node));
        await page.keyboard.press('Shift+Tab');
        assert.ok(await actions.evaluate(node => node.contains(document.activeElement)), 'Tab stays inside the dialog');
        await page.keyboard.press('Escape');
        await actions.waitFor({ state: 'hidden' });
        assert.ok(await functions.evaluate(node => document.activeElement === node), 'Escape restores focus to the dock');
        await functions.click();
        await recommendations.click();
        await page.getByRole('heading', { name: 'AI 推荐照片', exact: true }).waitFor();
        await page.getByRole('button', { name: '返回相册', exact: true }).click();
        await functions.waitFor();
        await dock.getByRole('button', { name: '选择', exact: true }).click();
        await functions.click();
        await actions.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)));
        const batchPane = await actions.boundingBox(), batchDock = await dock.boundingBox();
        assert.ok(batchDock.y - batchPane.y - batchPane.height >= 8, 'The panel also clears the batch toolbar');
        await page.keyboard.press('Escape');
        await actions.waitFor({ state: 'hidden' });
        assert.ok(await functions.evaluate(node => document.activeElement === node), 'Escape returns to the batch toolbar');
        await dock.getByRole('button', { name: '完成选择', exact: true }).click();
        await functions.click();
        await page.getByRole('button', { name: '查看相似照片', exact: true }).click();
        const comparison = page.getByRole('dialog', { name: '相似照片分组', exact: true });
        const ranked = comparison.locator('.similarity-group').first();
        const late = comparison.getByRole('link', { name: '打开照片 新加入的相似照片', exact: true });
        if (scope === 'none') {
          const retry = comparison.getByRole('button', { name: '重试', exact: true });
          await retry.waitFor();
          assert.equal(await comparison.locator('.similarity-thumb').count(), 0, 'Denied hydration cannot expose earlier rows');
          await retry.click();
        }
        await late.locator('img[src$="/207-thumb.jpg"]').waitFor();
        await late.locator('img').evaluate(img => img.decode());
        assert.equal(await late.getAttribute('href'), '/?projectId=9001&focusPhotoId=207');
        assert.equal(await ranked.locator('.similarity-thumb').count(), 6);
        assert.equal(await comparison.locator('.similarity-group').last().locator('.similarity-thumb-ai').count(), 0);
        const groupRead = { method: 'GET', projectId: '9001', unit: '1' };
        const batchRead = { method: 'POST', photoIds: [207], unit: '1' };
        assert.deepEqual(similarityReads, [...(scope === 'none' ? [groupRead, batchRead] : []), groupRead, batchRead, groupRead]);
        if (scope === 'unit') {
          const top = ranked.locator('.similarity-thumb').first();
          const reason = top.locator('summary[aria-label*="选片依据"]');
          await reason.focus(); await reason.press('Enter');
          assert.ok(await top.getByText('主体清晰，发言动作完整', {exact:false}).isVisible());
          await page.screenshot({path:path.join(output, 'similarity-reason-' + width + '.png'), animations:'disabled'});
          await reason.press('Enter');
          const locate = top.getByRole('link', { name: '打开原册并定位 并列第一 A', exact: true });
          assert.equal(await locate.getAttribute('href'), '/?projectId=9001&focusPhotoId=201');
          const [target] = await Promise.all([
            context.waitForEvent('page', { timeout: 8000 }), locate.press('Enter'),
          ]);
          try {
            await target.locator('.detail-photo-item.is-photo-focused[data-photo-id="201"]').waitFor({ timeout: 8000 });
          } finally { await target.close(); }
          assert.ok(await comparison.isVisible());
        }
        const bulk = comparison.getByRole('button', { name: '批量选择', exact: true });
        if (scope === 'none') {
          assert.equal(await bulk.count(), 0);
          assert.equal(await comparison.locator('.similarity-thumb-delete').count(), 0);
        } else {
          await bulk.click();
          await comparison.locator('.similarity-group-keepbest').click();
          const checked = await comparison.locator('.similarity-thumb.is-selected .similarity-thumb-title').allTextContents();
          assert.deepEqual(checked, scope === 'own' ? ['本人较低分'] : ['本人较低分', '同组较低分'],
            'Tied highest, unscored and previously recommended photos stay available for individual review');
          assert.equal(await comparison.locator('.similarity-thumb-ai.is-best').count(), 2);
          await page.screenshot({ path: path.join(output, scope + '-' + width + '-similarity.png'), animations: 'disabled' });
        }
        await comparison.getByRole('button', { name: '关闭', exact: true }).click();
        assert.deepEqual(writes, [], 'Assisted selection never issues a delete request');
        if (scope === 'unit') {
          await dock.getByRole('button', { name: '打开功能', exact: true }).click();
          const entry = page.getByRole('button', { name: '拍照找我', exact: true });
          await entry.locator('.album-functions-action-icon svg').waitFor();
          await entry.click();
          const findMe = page.getByRole('dialog', { name: '拍照找我', exact: true });
          findMeChrome = await modalChrome(findMe);
          assert.equal(await findMe.getByRole('button', { name: '开始找我' }).isDisabled(), true);
          assert.equal(await findMe.getByRole('button', { name: '拍照', exact: true }).locator('svg').count(), 1);
          const fileChooser = page.waitForEvent('filechooser');
          await findMe.getByRole('button', { name: '从相册选择', exact: true }).click();
          assert.match(await (await fileChooser).element().getAttribute('accept'), /image/);
          await findMe.locator('input[type=file]:not([capture])').setInputFiles({name: 'test.jpg', mimeType: 'image/jpeg', buffer: picture});
          await findMe.getByRole('button', {name: '开始找我'}).click();
          await findMe.getByRole('button', {name: '唯一命中'}).click();
          await page.getByText('1 / 1 · 找我结果', {exact: true}).waitFor();
          await page.keyboard.press('ArrowRight');
          assert.equal(new URL(page.url()).searchParams.get('photoId'), '12');
          await page.keyboard.press('Escape');
          await page.waitForURL(url => !url.searchParams.has('photoId'));
          assert.deepEqual(writes, []);
        }
        assert.ok((await dock.getAttribute('class')).includes('album-action-bar'));
        await assertLayout(page, dock);
        const rendered = await sharp(await dock.screenshot({ animations: 'disabled' })).stats();
        assert.ok(rendered.channels.some(channel => channel.stdev > 5), 'Dock screenshot must have visible controls');
        if (width > 1024 && ['own', 'unit'].includes(scope)) {
          const beforeDrop = photos.length;
          await dragPhotoToStation(page, picture);
          assert.equal(photos.length, beforeDrop, 'The album count must not change on drop into the station');
          assert.deepEqual(writes, []);
        }
        const select = () => dock.getByRole('button', { name: /^选择$|^完成选择/ });
        const check = id => {
          const tile = page.locator(`[data-photo-id="${id}"] button[aria-pressed]`);
          const isChecked = async () => await tile.getAttribute('aria-pressed') === 'true';
          const set = async value => {
            if (await isChecked() !== value) await tile.click();
            assert.equal(await isChecked(), value);
          };
          return { check: () => set(true), uncheck: () => set(false), isChecked };
        };
        const remove = dock.getByRole('button', { name: '删除所选内容', exact: true });
        await select().click();
        if (scope === 'none') assert.equal(await page.getByRole('button', { name: '转到相册', exact: true }).count(), 0);
        if (scope === 'none') assert.equal(await remove.count(), 0);
        else assert.equal(await remove.isDisabled(), true);
        const deletionAvailable = async () => await remove.count() > 0 && await remove.isEnabled();
        await check(12).check();
        assert.equal(await deletionAvailable(), ['unit', 'organization'].includes(scope), 'Peer photo deletion follows scope');
        await check(11).check();
        assert.equal(await deletionAvailable(), ['unit', 'organization'].includes(scope), 'Mixed selection cannot expand own-only access');
        await check(12).uncheck();
        assert.equal(await deletionAvailable(), scope !== 'none');
        await check(13).check();
        assert.equal(await deletionAvailable(), scope !== 'none', 'Own video has the same permission as own photo');
        if (width > 1024 && scope === 'own') {
          const drag = await page.evaluateHandle(() => new DataTransfer());
          const source = page.locator('[data-photo-id="11"] .detail-photo-img').first();
          try {
            await source.dispatchEvent('dragstart', { dataTransfer: drag });
            const items = await drag.evaluate(value => JSON.parse(value.getData('application/x-mamage-photo')));
            assert.deepEqual(items.map(item => [Number(item.id), item.mediaType]), [[11, 'image'], [13, 'video']]);
            assert.ok(items.every(item => Number(item.projectId) === 9001 && item.eventDate === '2026-10-30'));
            assert.deepEqual(items[0].faceNames, ['甲同学']);
            assert.deepEqual(items[0].tags, ['运动会']);
            assert.equal(items[0].photographerName, '供图甲');
          } finally {
            await source.dispatchEvent('dragend', { dataTransfer: drag });
            await drag.dispose();
          }
        }
        await check(14).check();
        assert.equal(await deletionAvailable(), ['unit', 'organization'].includes(scope), 'Peer video cannot bypass ownership');
        await check(14).uncheck();
        await check(15).check();
        assert.equal(await deletionAvailable(), ['unit', 'organization'].includes(scope), 'Missing uploader fails closed for ordinary users');
        await check(15).uncheck();
        if (['unit', 'organization'].includes(scope)) { await check(12).check(); await check(14).check(); }
        await page.screenshot({ path: path.join(output, `${scope}-${width}-selection.png`), animations: 'disabled' });
        if (scope !== 'none') {
          const ids = ['unit', 'organization'].includes(scope) ? [11, 12, 13, 14] : [11, 13];
          await remove.click();
          const confirmation = page.getByRole('dialog', { name: '确认删除所选照片', exact: true });
          await confirmation.waitFor();
          assert.equal(writes.length, 0, 'Opening confirmation does not delete');
          await confirmation.getByRole('button', { name: '取消', exact: true }).click();
          assert.equal(writes.length, 0, 'Cancelling does not delete');
          rejectDelete = true;
          const beforeDelete = photos.length;
          await remove.click(); await confirmation.getByRole('button', { name: '删除所选内容', exact: true }).click();
          await confirmation.waitFor({ state: 'hidden' });
          assert.equal(writes.length, 1, '403 must not retry through a legacy endpoint');
          assert.deepEqual(writes[0], { kind: 'delete', path: '/api/photos/delete', method: 'POST', body: { photoIds: ids } });
          assert.equal(photos.length, beforeDelete, 'Rejected deletion preserves media');
          assert.equal(await check(11).isChecked(), true, 'Rejected deletion preserves selection');
          await remove.click(); await confirmation.getByRole('button', { name: '删除所选内容', exact: true }).click();
          await confirmation.waitFor({ state: 'hidden' });
          await page.locator('[data-photo-id="11"]').waitFor({ state: 'detached' });
          assert.deepEqual(writes[1].body, { photoIds: ids });
        } else await select().click();

        const upload = dock.locator('.album-action-bar__primary');
        if (scope === 'none') {
          assert.equal(await upload.count(), 0);
          await dock.getByRole('button', { name: '打开功能', exact: true }).click();
          assert.equal(await page.getByRole('button', { name: '修改相册信息', exact: true }).count(), 0);
          assert.deepEqual(writes, []);
        } else {
          await upload.click();
          const dialog = page.getByRole('dialog', { name: '上传照片与视频', exact: true });
          await dialog.waitFor();
          await page.waitForFunction(() => document.getElementById('root').inert);
          assert.equal(await dock.isVisible(), false, 'Dock is hidden under the upload dialog');
          assert.equal(await dialog.getByRole('button', { name: '确认上传', exact: true }).isDisabled(), true);
          await assertLayout(page, dialog);
          await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
          await page.waitForFunction(() => !document.getElementById('root').inert && document.body.style.overflow !== 'hidden');
          await upload.click(); await dialog.waitFor();
          if (timeline) await dialog.getByRole('radio', { name: 'Opening', exact: true }).click();
          const picker = dialog.locator('.detail-upload-dropzone, .detail-upload-picker');
          const [chooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
          await chooser.setFiles([{ name: 'integration.jpg', mimeType: 'image/jpeg', buffer: picture },
            { name: 'integration.mp4', mimeType: 'video/mp4', buffer: Buffer.from('isolated-video-fixture') }]);
          await dialog.getByRole('button', { name: '确认上传', exact: true }).waitFor();
          await page.waitForFunction(() => {
            const preview = document.querySelector('.detail-upload-preview-media');
            return preview && preview.complete && preview.naturalWidth > 0;
          });
          const videoCard = dialog.locator('.detail-upload-preview-item.is-video');
          await videoCard.locator('.detail-upload-preview-video-badge').waitFor();
          for (const card of await dialog.locator('.detail-upload-preview-item').all()) {
            const controls = [];
            for (const name of ['video-badge', 'section', 'remove']) {
              const control = card.locator(`.detail-upload-preview-${name}`);
              if (await control.count()) {
                const box = await control.boundingBox();
                assert.ok(box, `${name} must be visible`);
                controls.push({ name, ...box });
              }
            }
            for (let i = 0; i < controls.length; i += 1) for (let j = i + 1; j < controls.length; j += 1) {
              const a = controls[i], b = controls[j];
              if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) {
                visualFindings.push({ issue: `${a.name} overlaps ${b.name}`, first: a, second: b });
              }
            }
          }
          await page.screenshot({ path: path.join(output, `${scope}-${width}-upload.png`), animations: 'disabled' });
          assert.deepEqual(visualFindings, [], 'Preview badge, section selector and remove button must not overlap');
          await videoCard.getByRole('button', { name: '移除媒体', exact: true }).click();
          await videoCard.waitFor({ state: 'detached' });
          const [reselect] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
          await reselect.setFiles([{ name: 'integration.mp4', mimeType: 'video/mp4', buffer: Buffer.from('isolated-video-fixture') }]);
          await videoCard.waitFor();
          assert.equal(writes.filter(write => write.kind === 'upload').length, 0, 'Staging files never writes');
          holdUpload = gate();
          holdVideo = gate();
          await dialog.getByRole('button', { name: '确认上传', exact: true }).click();
          await poll(() => writes.some(write => write.kind === 'upload'));
          assert.ok(await dialog.getByRole('button', { name: '取消', exact: true }).isDisabled());
          await page.keyboard.press('Escape');
          assert.equal(await dialog.isVisible(), true, 'An in-flight upload cannot be dismissed');
          holdUpload.resolve();
          await poll(() => writes.filter(write => write.kind === 'upload').length === 2);
          await videoCard.locator('.detail-upload-preview-status').waitFor();
          assert.equal(await videoCard.locator('.detail-upload-preview-video-badge').count(), 0, 'Upload status replaces the video badge');
          assert.equal(await videoCard.getByRole('button', { name: '移除媒体', exact: true }).isDisabled(), true);
          const uploads = writes.filter(write => write.kind === 'upload');
          for (const sent of uploads) {
            const { clientRequestId, ...fields } = sent.fields;
            assert.deepEqual(fields, { projectId: '9001', ...(timeline ? { timelineSectionId: '21' } : {}) });
            if (sent.path === '/api/upload/photo') {
              assert.match(clientRequestId || '', /^[a-zA-Z0-9_-]{16,64}$/);
              assert.deepEqual(sent.clientRequestIds, [clientRequestId]);
            } else {
              assert.deepEqual(sent.clientRequestIds, []);
            }
            assert.equal(sent.authorization, 'Bearer isolated-project-detail-integration');
          }
          const photoUpload = uploads.find(write => write.path === '/api/upload/photo');
          const videoUpload = uploads.find(write => write.path === '/api/upload/video');
          assert.equal(photoUpload.name, 'integration.jpg'); assert.equal(photoUpload.size, picture.length);
          assert.equal(videoUpload.name, 'integration.mp4');
          assert.deepEqual(writes.find(write => write.kind === 'video-init').body, {
            projectId: '9001', ...(timeline ? { timelineSectionId: '21' } : {}), type: 'video',
            fileName: 'integration.mp4', fileSize: 22, mimeType: 'video/mp4', clientProtocol: 'http:',
          });
          holdVideo.resolve();
          await dialog.waitFor({ state: 'hidden' });
          await page.waitForFunction(() => !document.getElementById('root').inert);
          await page.locator('[data-photo-id="91"]').waitFor();
          await page.locator('[data-photo-id="92"]').waitFor();

          await select().click();
          await check(91).check();
          await check(92).check();
          if (width > 1024 && ['own', 'unit'].includes(scope)) {
            await dragLocalImageToAlbum(page, picture, timeline);
            assert.equal(await check(91).isChecked(), true, 'Earlier selected photo survives a prepend');
            assert.equal(await check(92).isChecked(), true, 'Earlier selected video survives a prepend');
            assert.equal(await check(93).isChecked(), false, 'A new upload must never inherit an existing selection');
            const externalUploads = writes.filter(write => write.name === 'file-from-computer.jpg');
            assert.equal(externalUploads.length, 1, 'Dragging a local file into the album still uploads once');
            const { clientRequestId, ...fields } = externalUploads[0].fields;
            assert.deepEqual(fields, { projectId: '9001', ...(timeline ? { timelineSectionId: '22' } : {}) });
            assert.match(clientRequestId || '', /^[a-zA-Z0-9_-]{16,64}$/);
            assert.deepEqual(externalUploads[0].clientRequestIds, [clientRequestId]);
            assert.notEqual(clientRequestId, photoUpload.fields.clientRequestId, 'A newly dropped photo has a separate upload intent');
          }

          const transferButton = page.getByRole('button', { name: '转到相册', exact: true });
          const transfer = page.getByRole('dialog', { name: '转到相册', exact: true });
          const transferWrites = () => writes.filter(write => write.kind === 'transfer');
          holdTargets = gate();
          await transferButton.click();
          const status = transfer.getByRole('status');
          await status.waitFor();
          if (findMeChrome) assert.deepEqual(await modalChrome(transfer), findMeChrome);
          assert.equal(await status.innerText(), '正在加载相册');
          const loader = status.locator('svg[aria-hidden="true"]');
          const { width: loaderWidth, height: loaderHeight } = await loader.boundingBox();
          assert.deepEqual([loaderWidth, loaderHeight], [24, 24]);
          holdTargets.resolve();
          await transfer.getByText('不含 1 个视频或未入库项目', { exact: true }).waitFor();
          assert.equal(await transfer.getByRole('button', { name: '复制', exact: true }).getAttribute('aria-pressed'), 'true');
          await transfer.getByRole('searchbox').fill('Other group');
          await transfer.getByRole('radio', { name: /^共同编辑相册/ }).check();
          assert.equal(await transfer.getByRole('radio').count(), 1);
          await assertLayout(page, transfer);
          await page.screenshot({ path: path.join(output, `${scope}-${width}-transfer.png`), animations: 'disabled' });
          holdTransfer = gate();
          await transfer.getByRole('button', { name: '复制 1 张照片', exact: true }).click();
          assert.equal(await transfer.getByRole('button', { name: '移动', exact: true }).isDisabled(), true);
          holdTransfer.resolve();
          await transfer.waitFor({ state: 'hidden' });
          assert.deepEqual(transferWrites()[0], { kind: 'transfer', body: { mode: 'copy', photoIds: [91], targetProjectId: 9003 }, unit: '1' });
          await page.locator('[data-photo-id="91"]').waitFor();

          const stationMenu = width < 900 ? page.getByRole('button', { name: '中转站菜单', exact: true })
            : page.getByTitle('中转站', { exact: true });
          const showStationAction = async action => {
            if (!await action.isVisible() || await action.evaluate(el => getComputedStyle(el).pointerEvents === 'none')) {
              await stationMenu.click();
            }
            await action.click();
          };
          const stationStore = width < 900 ? page.getByRole('button', { name: '存入', exact: true })
            : page.getByTitle('存入当前选择', { exact: true });
          const stationPreview = width < 900 ? page.getByRole('button', { name: '预览', exact: true })
            : page.getByTitle('展开中转预览', { exact: true });
          await select().click();
          await check(91).check();
          await showStationAction(stationStore);
          await page.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:2:1') || '[]').some(photo => Number(photo.id) === 91));
          const stationIds = await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:2:1') || '[]').map(photo => Number(photo.id)));
          assert.ok(stationIds.includes(91));
          const storedPhoto = await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:2:1')).find(photo => Number(photo.id) === 91));
          assert.equal(Number(storedPhoto.projectId), 9001);
          assert.equal(storedPhoto.eventDate, '2026-10-30');
          await showStationAction(stationStore);
          await page.getByText('1 项已在中转站', { exact: true }).waitFor();
          await showStationAction(stationPreview);
          await page.getByRole('button', { name: '复制到相册', exact: true }).click();
          const stationCopy = page.getByRole('dialog', { name: '复制到相册', exact: true });
          await stationCopy.getByRole('radio', { name: /^本部门相册/ }).check();
          assert.equal(await stationCopy.getByRole('button', { name: '移动', exact: true }).count(), 0);
          await assertLayout(page, stationCopy);
          await stationCopy.getByRole('button', { name: /^复制 \d+ 张照片$/ }).click();
          await stationCopy.waitFor({ state: 'hidden' });
          assert.deepEqual(transferWrites()[1], { kind: 'transfer', body: { mode: 'copy', photoIds: stationIds, targetProjectId: 9002 }, unit: '1' });
          assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:2:1')).map(photo => Number(photo.id))), stationIds);

          await transferButton.click();
          await transfer.getByRole('button', { name: '移动', exact: true }).click();
          await transfer.getByRole('radio', { name: /^共同编辑相册/ }).check();
          rejectTransfer = true;
          const move = transfer.getByRole('button', { name: '移动 1 张照片', exact: true });
          await move.click();
          await transfer.getByText(/本次没有改变相册/).waitFor();
          assert.equal(await check(91).isChecked(), true);
          rejectTransfer = false;
          await move.click();
          await transfer.waitFor({ state: 'hidden' });
          await page.locator('[data-photo-id="91"]').waitFor({ state: 'detached' });
          assert.deepEqual(transferWrites()[3], { kind: 'transfer', body: { mode: 'move', photoIds: [91], targetProjectId: 9003 }, unit: '1' });
          assert.equal(transferRequestIds[3], transferRequestIds[2], 'Retry uses the same operation ID');
          assert.equal(new Set(transferRequestIds.slice(0, 3)).size, 3, 'Independent operations have distinct IDs');
          if (timeline) {
            const functions = dock.getByRole('button', { name: '打开功能', exact: true });
            const editor = page.getByRole('dialog', { name: '编辑时间线', exact: true });
            const failure = page.getByRole('alert').filter({ hasText: '服务暂时不可用' });
            const retry = failure.getByRole('button', { name: '重试加载相册', exact: true });
            const gallery = page.locator('.detail-gallery');
            const sectionTitles = () => gallery.locator('.detail-timeline-title > span').allTextContents();
            const galleryIds = async () => gallery.locator('.detail-photo-item[data-photo-id]')
              .evaluateAll(rows => rows.map(row => Number(row.dataset.photoId)).sort((a, b) => a - b));
            const expectedIds = photos.map(photo => photo.id).sort((a, b) => a - b);
            const movedPhoto = gallery.locator('.detail-timeline-section').filter({ hasText: 'Closing' })
              .locator('[data-photo-id="15"]');
            const focused = locator => locator.evaluate(el => el === document.activeElement);
            const waitForFocus = locator => locator.and(page.locator(':focus')).waitFor();
            const edits = () => writes.filter(write => write.kind === 'timeline');

            async function assertFailed(titles) {
              await retry.and(page.locator(':not([aria-disabled="true"])')).waitFor();
              await editor.waitFor({ state: 'detached' });
              assert.equal(await functions.count(), 0, 'Album operations stay locked after a failed refresh');
              await waitForFocus(retry);
              assert.deepEqual(await sectionTitles(), titles);
              assert.deepEqual(await galleryIds(), expectedIds, 'A failed refresh keeps each saved photo exactly once');
              assert.equal(await movedPhoto.count(), 1, 'Photo 15 stays in its saved section');
            }

            async function recover(titles, { hold = false } = {}) {
              const beforeRead = sectionReads.length;
              const beforeWrites = writes.length;
              const refreshedCredit = '重试期间更新的署名';
              if (hold) holdSectionRetry = gate();
              try {
                await retry.press('Enter');
                await poll(() => sectionReads.length > beforeRead);
                if (hold) {
                  assert.equal(await retry.getAttribute('aria-disabled'), 'true');
                  assert.equal(await focused(retry), true, 'Focus stays on retry while the read is pending');
                  assert.equal(await functions.count(), 0);
                  assert.deepEqual(await galleryIds(), expectedIds);
                  assert.equal(await movedPhoto.getByText(refreshedCredit, { exact: true }).count(), 0);
                  photos = photos.map(photo => photo.id === 15 ? { ...photo, photographerName: refreshedCredit } : photo);
                }
              } finally {
                holdSectionRetry?.resolve();
                holdSectionRetry = null;
              }
              await failure.waitFor({ state: 'detached' });
              if (hold) await movedPhoto.getByText(refreshedCredit, { exact: true }).waitFor({ state: 'attached' });
              await waitForFocus(functions);
              assert.deepEqual(sectionReads.slice(beforeRead), [200], 'Retry issues one read');
              assert.equal(writes.length, beforeWrites, 'Retry never repeats the successful write');
              assert.deepEqual(await sectionTitles(), titles);
              assert.deepEqual(await galleryIds(), expectedIds);
              assert.equal(await movedPhoto.count(), 1);
            }

            async function openTimeline() {
              await functions.press('Enter');
              await page.getByRole('button', { name: '编辑时间线环节', exact: true }).press('Enter');
              await editor.waitFor();
              await editor.and(page.locator(':focus, :has(:focus)')).waitFor();
            }

            await select().click();
            await check(15).check();
            await page.getByRole('button', { name: '移入环节', exact: true }).click();
            const picker = page.getByRole('dialog', { name: /移入环节/ });
            await picker.getByRole('button', { name: 'Closing', exact: true }).click();
            await picker.waitFor({ state: 'hidden' });
            await movedPhoto.waitFor();
            await page.getByText('修改已保存，相册信息暂未刷新', { exact: true }).waitFor();
            assert.deepEqual(writes.filter(write => write.kind === 'section').map(write => write.body), [{ photoIds: [15], timelineSectionId: 22 }]);
            await assertFailed(['Opening', 'Closing']);
            const beforeFailedRetry = sectionReads.length;
            await retry.press('Enter');
            await poll(() => sectionReads.length > beforeFailedRetry);
            assert.deepEqual(sectionReads.slice(beforeFailedRetry), [503]);
            await assertFailed(['Opening', 'Closing']);
            assert.equal(writes.filter(write => write.kind === 'section').length, 1);
            await recover(['Opening', 'Closing'], { hold: true });

            await openTimeline();
            await editor.getByRole('textbox', { name: '新环节名称' }).fill('颁奖');
            await editor.getByRole('button', { name: '添加环节' }).click();
            await assertFailed(['Opening', 'Closing', '颁奖']);
            await failure.getByText('修改已保存，相册信息暂未刷新', { exact: true }).waitFor();
            await recover(['Opening', 'Closing', '颁奖']);

            await openTimeline();
            const award = editor.locator('.timeline-editor-row').filter({ has: page.getByRole('group', { name: '调整环节顺序：颁奖' }) });
            await award.getByRole('textbox').fill('颁奖典礼');
            await award.getByRole('button', { name: '保存' }).click();
            await assertFailed(['Opening', 'Closing', '颁奖典礼']);
            await recover(['Opening', 'Closing', '颁奖典礼']);

            await openTimeline();
            const ceremony = editor.locator('.timeline-editor-row').filter({ has: page.getByRole('group', { name: '调整环节顺序：颁奖典礼' }) });
            await ceremony.getByRole('button', { name: '上移环节' }).press('Enter');
            await assertFailed(['Opening', '颁奖典礼', 'Closing']);
            await failure.getByText('修改已保存，相册信息暂未刷新', { exact: true }).waitFor();
            assert.equal(await page.locator('.mamage-toast').filter({ hasText: '环节顺序已更新' }).count(), 0);
            await recover(['Opening', '颁奖典礼', 'Closing']);

            await openTimeline();
            assert.equal(await editor.locator('.timeline-editor-row input[type=text]').nth(1).inputValue(), '颁奖典礼');
            await page.waitForFunction(() => !document.querySelector('.mamage-toast'));
            await assertLayout(page, editor);
            await editor.screenshot({ path: path.join(output, 'timeline-editor-' + width + '.png'), animations: 'disabled' });
            await ceremony.getByRole('button', { name: '删除', exact: true }).click();
            await page.getByRole('dialog', { name: /删除环节「颁奖典礼」/ }).getByRole('button', { name: '删除', exact: true }).click();
            await assertFailed(['Opening', 'Closing']);
            await recover(['Opening', 'Closing']);

            await openTimeline();
            assert.equal(await ceremony.count(), 0);
            await editor.getByRole('button', { name: '完成', exact: true }).press('Enter');
            await editor.waitFor({ state: 'detached' });
            await waitForFocus(functions);
            assert.deepEqual(edits().map(write => write.method), ['POST', 'PATCH', 'POST', 'DELETE']);
            assert.deepEqual(project.timelineSections.map(section => section.name), ['Opening', 'Closing']);
          }

          await dock.getByRole('button', { name: '打开功能', exact: true }).click();
          await page.getByRole('button', { name: '修改相册信息', exact: true }).click();
          const edit = page.getByRole('dialog', { name: '编辑相册', exact: true });
          if (findMeChrome) assert.deepEqual(await modalChrome(edit), findMeChrome);
          await edit.waitFor(); await assertLayout(page, edit);
          const deleteAlbum = edit.getByRole('button', { name: '删除相册', exact: true });
          assert.equal(await deleteAlbum.count(), access.permissions.includes('projects.delete') ? 1 : 0);
          assert.equal(await dock.isVisible(), false);
          await edit.locator('.mamage-dtp-trigger').click();
          const calendar = page.getByRole('dialog', { name: '选择日期时间', exact: true });
          await calendar.waitFor(); await assertLayout(page, calendar);
          await calendar.getByRole('button', { name: '完成', exact: true }).click();
          await calendar.waitFor({ state: 'hidden' });
          await edit.getByRole('textbox', { name: /^相册名称/ }).fill('Updated album');
          await edit.getByRole('textbox', { name: /^相册描述/ }).fill('Updated description');
          holdEdit = gate();
          await edit.getByRole('button', { name: '保存', exact: true }).click();
          await poll(() => writes.some(write => write.kind === 'edit'));
          assert.ok(await edit.getByRole('button', { name: '取消', exact: true }).isDisabled());
          assert.equal(await edit.isVisible(), true, 'An in-flight edit cannot be dismissed');
          const saved = writes.find(write => write.kind === 'edit');
          assert.deepEqual(saved.body, { projectName: 'Updated album', description: 'Updated description' });
          assert.equal(saved.authorization, 'Bearer isolated-project-detail-integration');
          holdEdit.resolve(); await edit.waitFor({ state: 'hidden' });
          await page.waitForFunction(() => !document.getElementById('root').inert);
          assert.equal(project.eventDate, '2026-10-30');
          assert.deepEqual(project.tags, ['original']);
          await assertLayout(page, dock);

          if (access.permissions.includes('projects.delete')) {
            await dock.getByRole('button', { name: '打开功能', exact: true }).click();
            await page.getByRole('button', { name: '修改相册信息', exact: true }).click();
            const confirmation = page.getByRole('dialog', { name: '确认删除相册', exact: true });
            await deleteAlbum.click();
            await confirmation.getByRole('button', { name: '取消', exact: true }).click();
            assert.ok(!writes.some(write => write.kind === 'album-delete'), 'cancelling does not delete the album');
            await deleteAlbum.click();
            const approve = confirmation.getByRole('button', { name: '删除相册', exact: true });
            assert.match(await approve.getAttribute('class'), /mamage-button-danger/);
            await Promise.all([page.waitForRequest(req => req.method() === 'DELETE' && new URL(req.url()).pathname === '/api/projects/9001', { timeout: 3500 }),
              approve.click()]);
            await page.getByText('没有权限删除此相册', { exact: true }).waitFor();
            await confirmation.waitFor({ state: 'hidden' });
            assert.equal(new URL(page.url()).searchParams.get('projectId'), '9001');
            assert.equal(await page.evaluate(() => Boolean(localStorage.getItem('mamage_jwt_token'))), true, '403 does not sign the user out');

            holdAlbumDelete = gate();
            await deleteAlbum.click();
            await approve.click();
            await poll(() => writes.filter(write => write.kind === 'album-delete').length === 2);
            assert.deepEqual(writes.filter(write => write.kind === 'album-delete'), Array.from({ length: 2 }, () =>
              ({ kind: 'album-delete', authorization: 'Bearer isolated-project-detail-integration', unit: '1' })));
            assert.equal(await page.getByText('相册已删除', { exact: true }).count(), 0, 'do not report success before the response');
            assert.equal(new URL(page.url()).searchParams.get('projectId'), '9001');
            holdAlbumDelete.resolve();
            await page.getByText('相册已删除', { exact: true }).waitFor();
            await page.waitForURL(url => !url.searchParams.has('projectId'));
            await page.getByText('Remaining album', { exact: true }).waitFor();
            assert.equal(await page.getByText('Updated album', { exact: true }).count(), 0);
          }
        }
        assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
        results.push({ width, scope, timeline, passed: true, visualFindings, writes });
        console.log(JSON.stringify({ width, scope, passed: true, visualFindings }));
      } catch (error) {
        results.push({ width, scope, timeline, passed: false, error: error.message, errors, unexpected, visualFindings, writes });
        console.log(JSON.stringify({ width, scope, passed: false, error: error.message }));
        if (page) await page.screenshot({ path: path.join(output, `${scope}-${width}-failure.png`), animations: 'disabled' }).catch(() => {});
      } finally {
        holdTargets?.resolve(); holdTransfer?.resolve();
        holdUpload?.resolve(); holdVideo?.resolve(); holdEdit?.resolve(); holdAlbumDelete?.resolve(); await context.close();
      }
    }
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  const result = { passed: results.every(item => item.passed), visualPassed: results.every(item => !item.visualFindings.length), results };
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  assert.equal(result.passed, true, 'See per-scenario findings in results.json');
  assert.equal(result.visualPassed, true, 'See visual findings in results.json');
}

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function poll(predicate) {
  const deadline = Date.now() + 8000;
  while (!predicate()) { if (Date.now() > deadline) throw Error('Expected API request was not observed'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
