const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const root = path.resolve(__dirname, '..');
const { fixtureArtifacts, fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const dist = fixtureDist('MAMAGE_MOBILE_UPLOAD_DIST');
const output = fixtureArtifacts('mobile-upload', { required: true });
const png = fs.readFileSync(path.join(root, 'public/favicon.png'));
const media = [{ name: 'fixture.png', mimeType: 'image/png', buffer: png },
  { name: 'fixture.mp4', mimeType: 'video/mp4', buffer: Buffer.from('local video fixture') }];

const sectionTime = '2026-03-08 10:00';
const sections = ['Opening', 'Closing', ...Array.from({ length: 10 }, (_, i) => i === 3 ? '正式会议' : `分会场 ${i + 1}`),
  '大会总结与嘉宾合影及后续交流 InternationalPhotographyWorkshopClosingSession']
  .map((name, i) => ({ id: 21 + i, name, sectionTime, sortOrder: i }));
const lastSection = sections.at(-1);

async function assertUploadLayout(modal, mobile) {
  const overflow = await modal.evaluate(dialog => {
    const targets = [dialog, ...dialog.querySelectorAll('.mamage-modal-body, .detail-upload-body, .detail-upload-timeline, ' +
      '.detail-upload-node-label, .detail-upload-main, .detail-upload-destination, ' +
      '.detail-upload-preview-grid, .detail-upload-preview-filename, .upload-summary')];
    return targets.filter(node => node.scrollWidth > node.clientWidth + 1)
      .map(node => ({ element: node.className, available: node.clientWidth, content: node.scrollWidth }));
  });
  assert.deepEqual(overflow, [], 'Long names and previews must fit without horizontal scrolling');
  const box = await modal.boundingBox();
  assert.ok(box.x >= -1 && box.x + box.width <= modal.page().viewportSize().width + 1);
  const list = modal.getByRole('radiogroup', { name: '上传环节' });
  if (!await list.count()) return;
  const rail = await list.boundingBox();
  const main = await modal.locator('.detail-upload-main').boundingBox();
  assert.ok(mobile ? rail.y + rail.height <= main.y : rail.x + rail.width <= main.x);
  assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight), 'Long list scrolls vertically');
  assert.ok(await list.locator('.detail-upload-node-label').last().evaluate(node =>
    getComputedStyle(node).whiteSpace !== 'nowrap' && node.scrollHeight <= node.clientHeight + 1),
    'The long section name wraps without being clipped');
}

async function checkSectionList(modal, mobile) {
  const list = modal.getByRole('radiogroup', { name: '上传环节' });
  const visibleRows = () => list.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return [...node.querySelectorAll('.detail-upload-node-label')].flatMap(label => {
      const row = label.getBoundingClientRect();
      if (row.bottom <= bounds.top || row.top >= bounds.bottom) return [];
      return [{ name: label.textContent, whole: row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1 }];
    });
  });
  const initial = await visibleRows();
  assert.ok(initial.every(row => row.whole), 'No partial section names at the bottom of the list');
  if (!mobile) assert.ok(initial.some(row => row.name === '正式会议'), 'The sixth desktop section fits');
  if (mobile) {
    const fourth = list.getByRole('radio').nth(3);
    await fourth.tap();
    assert.ok(await fourth.isChecked());
    await list.getByRole('radio').first().tap();
    await fourth.hover();
    const highlighted = await list.evaluate(node => [...node.children]
      .filter(row => getComputedStyle(row).backgroundColor !== 'rgba(0, 0, 0, 0)')
      .map(row => row.querySelector('input').value));
    assert.deepEqual(highlighted, ['21'], 'A touch hover must not look like a second selection');
  }
  await list.evaluate(node => { node.scrollTop = node.firstElementChild.offsetHeight * 2.4; });
  const scrolled = await visibleRows();
  assert.notEqual(scrolled[0].name, initial[0].name);
  assert.ok(scrolled.every(row => row.whole), 'Section scrolling settles on full rows');
}

async function main() {
  const index = fs.readFileSync(path.join(dist, 'index.html'));
  const { base, browser, close } = await openOfflineWeb(chromium, dist);
  const rotatedPhoto = { name: 'rotated-exif.jpg', mimeType: 'image/jpeg',
    buffer: await sharp({ create: { width: 900, height: 600, channels: 3, background: '#62877f' } })
      .jpeg().withMetadata({ orientation: 6 }).toBuffer() };
  const results = [];
  try {
    const widths = process.env.MAMAGE_MOBILE_UPLOAD_WIDTH ? [Number(process.env.MAMAGE_MOBILE_UPLOAD_WIDTH)] : [390, 320, 1440];
    for (const width of widths) for (const dark of (process.env.MAMAGE_MOBILE_UPLOAD_THEME
      ? [process.env.MAMAGE_MOBILE_UPLOAD_THEME === 'dark'] : [false, true])) {
      const mobile = width <= 768;
      const label = `${width}-${dark ? 'dark' : 'light'}`;
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile,
        reducedMotion: 'reduce', serviceWorkers: 'block' });
      const errors = [], unexpected = [], uploads = [], creates = [];
      const lostCreate = width === 390 && dark;
      let timeline = false, releaseUploads = null, uploadGate = null, rejectNextFile = '';
      const reassignMissing = width === 320 && dark;
      const incompleteSections = width === 1440 || reassignMissing;
      let canReadSections = false;
      let lostReceipt = false, directParts = 0;
      const completionSessions = [];
      let photos = [{ id: 11, projectId: 9001, unitId: 1, photographerId: 7, type: 'normal',
        url: '/api/image/fixture.png', thumbUrl: '/api/image/fixture.png', aiStatus: 'skipped' }];
      const projects = [{ id: 9001, name: 'Upload fixture', title: 'Upload fixture', adminId: 7, unitId: 1, canEdit: true }];
      const album = () => ({ ...projects[0], images: photos, count: photos.length, timelineEnabled: timeline, timelineSections: timeline ? sections : [] });
      try {
        await context.addInitScript(dark => {
          const revoke = URL.revokeObjectURL.bind(URL);
          window.releasedPreviews = [];
          URL.revokeObjectURL = url => { window.releasedPreviews.push(url); revoke(url); };
          localStorage.setItem('mamage_jwt_token', 'isolated-mobile-upload-fixture');
          localStorage.setItem('mamage-folder-style:v1:7', 'glass');
          localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark, blur: 20 }));
        }, dark);
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url()), p = url.pathname;
          if (url.origin !== base) { unexpected.push(`${req.method()} ${url.origin}${p}`); return route.abort(); }
          if (!p.startsWith('/api/')) return route.continue();
          const send = json => route.fulfill({ json });
          if (p === '/api/projects' && req.method() === 'POST') {
            const body = req.postDataJSON(); creates.push(body);
            if (lostCreate && creates.length > 1) {
              assert.deepEqual(creates[1], creates[0], 'Retry sends the identical creation ID and album fields');
              return send(projects.find(item => item.id === 9100));
            }
            const project = { id: 9100, name: body.projectName, title: body.projectName, adminId: 7, unitId: 1, canEdit: true,
              timelineEnabled: body.timelineEnabled, timelineSections: (body.timelineSections || []).map((section, index) => ({ ...section, id: 201 + index })) };
            projects.push(project);
            if (lostCreate) return route.fulfill({ status:200, contentType:'text/html', body:'<html>upstream unavailable</html>' });
            return send(incompleteSections ? {...project, timelineSections:project.timelineSections.slice(0,1)} : project);
          }
          if (lostReceipt && p === '/api/upload/video/direct/init') return send({
            sessionId:'fixture-session', transport:'proxy', partSize:5242880, partCount:1, partUploadUrlPath:'/api/upload/video/direct/fixture-part/{partNumber}',
          });
          if (lostReceipt && p === '/api/upload/video/direct/fixture-part/1') {
            directParts++;
            return send({etag:'fixture-etag'});
          }
          if (lostReceipt && p === '/api/upload/video/direct/complete') {
            const {sessionId, parts} = req.postDataJSON();
            completionSessions.push(sessionId);
            assert.deepEqual(parts, [{partNumber:1, etag:'fixture-etag'}]);
            if (completionSessions.length === 1) uploads.push({path:p, name:'fixture.mp4', projectId:'9100', timelineSectionId:'202'});
            return route.fulfill({status:503, json:{error:'fixture lost receipt after commit'}});
          }
          if (/^\/api\/upload\/(photo|video)\/direct\/init$/.test(p)) return route.fulfill({ status: 409, json: { error: 'DIRECT_UPLOAD_UNAVAILABLE' } });
          if (['/api/upload/photo', '/api/upload/video'].includes(p) && req.method() === 'POST') {
            const form = await new Response(req.postDataBuffer(), { headers: { 'Content-Type': req.headers()['content-type'] } }).formData();
            const file = form.get('file');
            const fields = Object.fromEntries([...form.entries()].filter(([key]) => key !== 'file'));
            if (file.name === rejectNextFile) {
              rejectNextFile = '';
              return route.fulfill({status:422,json:{error:'fixture rejection before storage'}});
            }
            uploads.push({ path: p, name: file.name, ...fields });
            if (uploadGate) await uploadGate;
            const photo = { id: 100 + uploads.length, projectId: Number(fields.projectId), unitId: 1, photographerId: 7,
              type: p.endsWith('video') ? 'video' : 'normal', processingStatus: 'failed', title: file.name,
              timelineSectionId: Number(fields.timelineSectionId) || undefined, url: '/api/image/fixture.png', thumbUrl: '/api/image/fixture.png', aiStatus: 'skipped' };
            if (photo.projectId === 9001) photos.push(photo);
            return send(photo);
          }
          if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) { unexpected.push(`${req.method()} ${p}`); return route.abort(); }
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/png', body: png });
          if (p === '/api/users/me') return send({ id: 7, name: 'Fixture', role: 'admin', activeUnitId: 1, workspaceEnabled: true, unitRole: 'manager',
            metadataEditScope: 'unit', photoDeleteScope: 'unit', permissions: ['projects.view', 'projects.create', 'projects.update', 'photos.view', 'photos.edit', 'photos.zip', 'upload.photo', 'tags.edit'] });
          if (p === '/api/workspaces') return send({ enabled: true, activeUnitId: 1, units: [{ id: 1, name: 'Fixture workspace', role: 'manager' }] });
          if (p === '/api/album-desktop') return send({ albums: [album()], groups: [], sharedAlbums: [], sharedFolders: [],
            preferences: { pins: [], colors: {}, recentItems: [] }, canOrganize: true, canDeleteFolders: true,
            scope: { userId: 7, organizationId: 2, unitId: 1 }, workspaceRevision: 1, userRevision: 1 });
          if (p === '/api/projects/9001') return send(album());
          if (p === '/api/projects/9100' && incompleteSections && !canReadSections) return send({...projects.at(-1), timelineSections:projects.at(-1).timelineSections.slice(0,1)});
          if (p === '/api/projects/9100') return send({ ...projects.at(-1), photoCount: uploads.filter(item => item.projectId === '9100').length });
          if (p === '/api/projects/list') return send({ list: projects, total: projects.length, hasMore: false });
          if (p === '/api/photos') return send({ list: photos, total: photos.length, hasMore: false });
          if (p === '/api/projects/import-status') return send({ statuses: {} });
          if (p === '/api/similarity/groups/simple') return send({ groups: [], photos: {} });
          if (p.endsWith('/previews')) return send({ list: [] });
          return send({});
        });
        const page = await context.newPage(); page.setDefaultTimeout(12000);
        page.on('pageerror', error => errors.push(error.message));
        const chooseFiles = async (button, files) => {
          const chooser = page.waitForEvent('filechooser'); await button.click(); await (await chooser).setFiles(files);
        };
        let drag;
        const addDragFile = async (mixed = false) => {
          await drag?.dispose();
          drag = await page.evaluateHandle(({ data, mixed }) => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'drag.png', { type: 'image/png' }));
            if (mixed) transfer.items.add(new File(['local video fixture'], 'drag.mp4', { type: 'video/mp4' }));
            return transfer;
          }, { data: png.toString('base64'), mixed });
        };
        const dropFiles = async (target, transfer = drag) => {
          await target.dispatchEvent('dragenter', { dataTransfer: transfer });
          await target.dispatchEvent('dragover', { dataTransfer: transfer });
          assert.equal(await page.locator('.detail-file-drop-overlay').count(), 0, 'Dialog owns the drag gesture');
          await target.dispatchEvent('drop', { dataTransfer: transfer });
        };
        const noDropPresentation = async surface => {
          assert.doesNotMatch(await surface.innerText(), /拖入|拖拽|松手|松开/);
          const dashed = await surface.evaluate(node => [node, ...node.querySelectorAll('*')].filter(element => {
            const rect = element.getBoundingClientRect(), css = getComputedStyle(element);
            return rect.width && rect.height && css.visibility !== 'hidden' && ['dashed', 'dotted'].includes(css.borderTopStyle);
          }).map(element => element.className));
          assert.deepEqual(dashed, [], 'Mobile upload must not look like a drop area');
        };
        await page.goto(base);
        await page.getByRole('button', { name: '新建相册或文件夹', exact: true }).click();
        let modal = page.getByRole('dialog', { name: '新建', exact: true }); await modal.waitFor();
        const theme = await page.locator('html').getAttribute('data-glass-theme');
        if (dark) assert.equal(theme, 'dark'); else assert.ok(theme === null || theme === 'light');
        const add = modal.getByRole('button', { name: '添加照片或视频', exact: true });
        if (width === 390 && !dark) {
          await chooseFiles(add, [media[0]]);
          const preview = await modal.locator('.cam-preview-media').getAttribute('src');
          await page.evaluate(() => {
            history.pushState(null, '', '/?projectId=9001');
            window.dispatchEvent(new PopStateEvent('popstate'));
          });
          await page.getByRole('navigation', {name:'相册底部操作'}).waitFor();
          assert.ok(await page.evaluate(url => window.releasedPreviews.includes(url), preview),
            'Navigating away must release a staged blob without a full document reload');
          await page.goBack();
          await page.getByRole('button', {name:'新建相册或文件夹', exact:true}).click();
          await modal.waitFor();
        }
        if (mobile) {
          await noDropPresentation(modal);
          const bounds = await add.boundingBox(); assert.ok(bounds.height >= 44 && bounds.height <= 56, 'Mobile picker is a tap button, not a dropzone');
        }
        const albumName = modal.getByRole('textbox', { name: /相册名称/ });
        const title = 'Created upload fixture';
        const create = modal.getByRole('button', { name: '创建', exact: true });
        await albumName.click();
        await albumName.fill(title);
        assert.ok(await create.isEnabled(), 'The album name alone enables creation before staging files');
        await addDragFile(!mobile);
        await modal.locator('.cam-upload-group').first().dispatchEvent('dragover', { dataTransfer: drag });
        assert.equal(await modal.locator('.cam-upload-group.is-drag-over').count(), mobile ? 0 : 1);
        await modal.locator('.cam-upload-group').first().dispatchEvent('drop', { dataTransfer: drag });
        assert.equal(await modal.locator('.cam-preview-item').count(), mobile ? 0 : 2);
        if (!mobile) { await modal.getByRole('button', { name: '移除媒体' }).first().click(); await modal.getByRole('button', { name: '移除媒体' }).click(); }
        await chooseFiles(add, media);
        assert.equal(await modal.locator('.cam-preview-item').count(), 2);
        if (width === 390 && !dark) {
          await page.setViewportSize({ width: 769, height: 900 });
          await modal.locator('.cam-upload-block:not(.is-mobile-upload)').waitFor();
          assert.equal(await modal.locator('.cam-preview-item').count(), 2);
          await page.setViewportSize({ width: 768, height: 900 });
          await modal.locator('.cam-upload-block.is-mobile-upload').waitFor();
          assert.equal(await modal.locator('.cam-preview-item').count(), 2);
          await page.setViewportSize({ width, height: 900 });
        }
        const accept = await modal.locator('input[type=file]').getAttribute('accept');
        if (mobile) assert.equal(accept, 'image/*,video/*'); else assert.match(accept, /\.heic/);
        await modal.getByRole('button', { name: '时间轴', exact: true }).click();
        await modal.locator('.cam-timeline-toggle input[type=checkbox]').check();
        const firstSection = modal.getByPlaceholder('环节 1', { exact: true });
        await firstSection.fill('Opening');
        await modal.getByRole('button', { name: '添加环节', exact: true }).click();
        await modal.getByPlaceholder('环节 2', { exact: true }).fill('Closing');
        await modal.locator('.cam-preview-section').first().selectOption('1');
        await modal.locator('.cam-preview-section').last().selectOption('2');
        await firstSection.click();
        await firstSection.fill('');
        assert.equal(await firstSection.inputValue(), '');
        assert.equal(await albumName.inputValue(), title, 'Clearing a section must preserve the album name');
        if (width === 1440) {
          await modal.getByRole('status').filter({ hasText: '正在检查所选文件' }).waitFor({ state: 'detached' });
          assert.ok(await create.isEnabled(), 'An unnamed assigned section is validated on submit');
          await create.click();
          await page.getByText('请先为已分配媒体的环节填写名称', {exact:true}).waitFor();
          assert.equal(creates.length, 0);
          await firstSection.fill('Closing');
          await create.click();
          await page.getByText('环节名称重复，请改名后再创建', {exact:true}).waitFor();
          assert.equal(creates.length, 0);
        }
        await firstSection.fill('Opening');
        assert.equal(await modal.locator('.cam-upload-group').filter({has:page.getByText('Opening',{exact:true}).and(page.locator('.cam-upload-group-title > span'))}).locator('.cam-preview-item').count(), 1,
          'Editing a section name must retain its selected photos');
        await modal.getByRole('button', { name: '移除媒体' }).last().click();
        const closing = modal.locator('.cam-upload-group').filter({ has: page.locator('.cam-upload-group-title', { hasText: 'Closing' }) });
        await chooseFiles(closing.getByRole('button', { name: '添加', exact: true }), [media[1]]);
        assert.equal(await modal.locator('.cam-preview-item').count(), 2);
        if (mobile) await noDropPresentation(modal);
        await page.screenshot({ path: path.join(output, `create-staged-${label}.png`) });
        const retryCreated = width === 390 && !dark;
        if (retryCreated) {
          rejectNextFile = 'fixture.mp4';
          await page.evaluate(() => {
            // A routed request does not stream its body to the fixture server.
            const send = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.send = function (body) {
              send.call(this, body);
              if (body instanceof FormData && body.get('file')?.name === 'fixture.png') {
                this.upload.dispatchEvent(new ProgressEvent('load'));
              }
            };
          });
        }
        lostReceipt = width === 320 && !dark;
        uploadGate = new Promise(resolve => { releaseUploads = resolve; });
        await create.click();
        if (lostCreate) {
          await page.getByText('尚未收到建册确认，可以重试本次创建', {exact:true}).waitFor();
          assert.equal(uploads.length, 0);
          assert.match(creates[0].clientRequestId, /^[a-zA-Z0-9_-]{16,64}$/);
          await create.click();
        }
        if (incompleteSections) {
          const recovery = page.getByRole('dialog', {name:'相册已创建'});
          await recovery.getByRole('alert').filter({hasText:'尚未确认媒体对应的环节'}).waitFor();
          assert.equal(creates.length, 1); assert.equal(uploads.length, 0);
          if (reassignMissing) {
            await recovery.getByRole('button', {name:'将「Closing」的 1 个文件放入未归类', exact:true}).click();
            await recovery.getByRole('status').filter({hasText:'已保留 2 个待上传文件'}).waitFor();
          } else canReadSections = true;
          await recovery.getByRole('button', {name:'重试 2 个文件', exact:true}).click();
        }
        for (let i = 0; i < 150 && !uploads.length; i++) await page.waitForTimeout(50);
        assert.ok(uploads.length > 0); assert.ok(await (incompleteSections ? page.getByRole('dialog', {name:'相册已创建'}).getByRole('button', {name:/重试/}) : modal.getByRole('button', { name: /创建/ }).last()).isDisabled());
        if (retryCreated) {
          const progress = modal.getByRole('region', {name:'上传进度'});
          await progress.getByText(/等待服务器确认 · fixture.png/).waitFor();
          await progress.getByText(/已等待 \d+秒/).waitFor();
          assert.equal(await progress.getByText(/^约剩/).count(), 0);
        }
        releaseUploads(); uploadGate = null; releaseUploads = null;
        if (retryCreated) {
          const recovery = page.getByRole('dialog', {name:'相册已创建'});
          await recovery.waitFor();
          assert.equal(creates.length, 1);
          assert.equal(uploads.length, 1);
          assert.ok(await recovery.getByText('fixture.mp4', {exact:true}).first().isVisible());
          await recovery.getByRole('button', {name:'重试 1 个文件', exact:true}).click();
          await recovery.waitFor({state:'detached'});
        }
        if (lostReceipt) {
          const recovery = page.getByRole('dialog', {name:'相册已创建'});
          await recovery.getByRole('link', {name:/打开相册核对/}).waitFor();
          assert.equal(await recovery.getByRole('link', {name:/打开相册核对/}).getAttribute('href'), '/?projectId=9100');
          assert.equal(await recovery.getByRole('button', {name:/重试/}).count(), 0);
          assert.ok(await recovery.getByRole('status').getByText('fixture.mp4').isVisible());
          assert.deepEqual(completionSessions, ['fixture-session','fixture-session']);
          assert.equal(directParts, 1);
          await recovery.getByRole('button', {name:'完成', exact:true}).click();
          await recovery.waitFor({state:'detached'});
          lostReceipt = false;
        }
        if (incompleteSections) await page.getByRole('dialog', {name:'相册已创建'}).waitFor({state:'detached'});
        await modal.waitFor({ state: 'detached' });
        assert.equal(creates.length, lostCreate ? 2 : 1);
        assert.equal(projects.filter(item => item.id === 9100).length, 1);
        assert.deepEqual(uploads.map(item => [item.name, item.projectId, item.timelineSectionId]), [['fixture.png', '9100', '201'], ['fixture.mp4', '9100', reassignMissing ? undefined : '202']]);

        for (timeline of [false, true]) {
          const before = uploads.length;
          await page.goto(`${base}/?projectId=9001`);
          const dock = page.getByRole('navigation', { name: '相册底部操作', exact: true }); await dock.waitFor();
          if (mobile) assert.doesNotMatch(await dock.getByRole('button', { name: '上传照片或视频', exact: true }).getAttribute('title') || '', /拖|松/);
          await addDragFile(); await page.locator('body').dispatchEvent('dragenter', { dataTransfer: drag });
          assert.equal(await page.locator('.detail-file-drop-overlay').count(), mobile ? 0 : 1);
          await page.locator('body').dispatchEvent('dragleave', { dataTransfer: drag });
          if (mobile) { await page.locator('body').dispatchEvent('drop', { dataTransfer: drag }); assert.equal(uploads.length, before); }
          await dock.getByRole('button', { name: '上传照片或视频', exact: true }).click();
          modal = page.getByRole('dialog', { name: '上传照片与视频', exact: true }); await modal.waitFor();
          if (mobile) { await noDropPresentation(modal); assert.equal(await modal.locator('.detail-upload-dropzone').count(), 0); }
          else assert.equal(await modal.locator('.detail-upload-dropzone').count(), 1);
          const picker = modal.locator('.detail-upload-picker, .detail-upload-dropzone');
          const radios = modal.getByRole('radio');
          const confirm = modal.getByRole('button', { name: '确认上传', exact: true });
          assert.equal(await radios.count(), timeline ? sections.length : 0);
          assert.equal(await modal.locator('.detail-upload-section-group, .detail-upload-section-empty, .detail-upload-preview-grid').count(), 0);
          assert.ok(await confirm.isDisabled());
          assert.ok(await picker.evaluate(node => node.offsetHeight >= 44 && node.offsetHeight <= 56));
          await assertUploadLayout(modal, mobile);
          if (timeline) {
            const opening = modal.getByRole('radio', { name: 'Opening', exact: true });
            assert.ok(await opening.isChecked());
            await checkSectionList(modal, mobile);
            assert.ok((await modal.innerText()).split(sectionTime).length <= 2, 'The same date is shown at most once');
            const last = modal.getByRole('radio', { name: lastSection.name, exact: true });
            await last.click();
            assert.ok(await last.isChecked());
            assert.equal(await modal.getByRole('radio', { checked: true }).count(), 1);
            await assertUploadLayout(modal, mobile);
            if (!mobile) {
              await last.press('ArrowUp');
              assert.ok(await radios.nth(sections.length - 2).isChecked());
            }
            await opening.click();
          }
          await dropFiles(picker);
          assert.equal(await modal.locator('.detail-upload-preview-item').count(), mobile ? 0 : 1);
          if (!mobile) {
            if (timeline) assert.equal(await modal.locator('.detail-upload-preview-section').inputValue(), '21');
            await modal.getByRole('button', { name: '移除媒体' }).click();
          }
          assert.equal(uploads.length, before, 'The main picker never starts an upload');
          await chooseFiles(picker, media);
          assert.equal(await modal.locator('.detail-upload-preview-item').count(), 2);
          const retainedPreview = await modal.locator('.detail-upload-preview-media').getAttribute('src');
          await modal.locator('.detail-upload-preview-media').evaluate(image => image.decode());
          const ink = await picker.evaluate(node => getComputedStyle(node).color.match(/[\d.]+/g).slice(0, 3).map(Number));
          assert.ok(dark ? ink.every(channel => channel > 160) : ink.every(channel => channel < 100), 'Picker text follows global theme');
          if (mobile) {
            await dropFiles(modal.locator('.detail-upload-preview-grid'));
            if (timeline) await dropFiles(radios.nth(1));
            assert.equal(await modal.locator('.detail-upload-preview-item').count(), 2);
            assert.equal(uploads.length, before, 'Accidental mobile drop cannot auto-upload');
          }
          await modal.getByRole('button', { name: '移除媒体', exact: true }).last().click();
          if (timeline) await modal.getByRole('radio', { name: 'Closing', exact: true }).click();
          await chooseFiles(picker, [media[1]]);
          if (timeline) {
            const assignment = modal.locator('.detail-upload-preview-section').first();
            const counts = modal.locator('.detail-upload-node-count');
            await assignment.selectOption('22');
            assert.deepEqual(await counts.allTextContents(), ['2']);
            await assignment.selectOption('');
            assert.ok(await confirm.isDisabled(), 'Unassigned files block batch confirmation');
            await assignment.selectOption('21');
            assert.ok(await confirm.isEnabled());
            assert.deepEqual(await counts.allTextContents(), ['1', '1']);
          }
          assert.ok(await page.evaluate(async src => {
            // Load a fresh image so revoked URLs cannot pass via an existing image's
            // cache, while respecting production CSP (blob images, not blob fetch).
            try { const image = new Image(); image.src = src; await image.decode(); return image.naturalWidth > 0; }
            catch (_) { return false; }
          }, retainedPreview), 'Removing another file must not revoke the retained photo preview');
          await modal.locator('.detail-upload-preview-media').evaluate(image => image.decode());
          if (mobile) await noDropPresentation(modal);
          await assertUploadLayout(modal, mobile);
          assert.equal(uploads.length, before, 'Picking, switching and reassigning are staging operations');
          await page.screenshot({ path: path.join(output, `project-${timeline ? 'timeline' : 'plain'}-${label}.png`) });
          if (!timeline && width === 390 && !dark) {
            rejectNextFile = 'fixture.mp4';
            await modal.getByRole('button', { name: '确认上传', exact:true }).click();
            await page.waitForFunction(() => document.querySelectorAll('.detail-upload-preview-item').length === 1 &&
              !document.querySelector('.detail-upload-preview-item select:disabled'));
            assert.equal(await modal.getByRole('group', { name: 'fixture.mp4', exact: true }).count(), 1);
            assert.equal(uploads.slice(before).filter(row => row.name === 'fixture.png').length,1);
          }
          await modal.getByRole('button', { name: '确认上传', exact: true }).click();
          await modal.waitFor({ state: 'detached' });
          const uploaded = uploads.slice(before);
          assert.equal(uploaded.length, 2);
          assert.deepEqual(uploaded.map(item => item.name).sort(), ['fixture.mp4', 'fixture.png']);
          assert.ok(uploaded.every(item => item.projectId === '9001'));
          if (timeline) assert.deepEqual(uploaded.map(item => [item.name, item.timelineSectionId]).sort(), [['fixture.mp4', '22'], ['fixture.png', '21']]);
          if (timeline && dark) {
            if (mobile) await page.setViewportSize({ width, height: 568 });
            if (width === 320) await page.evaluate(() => { window.createImageBitmap = undefined; });
            await dock.getByRole('button', { name: '上传照片或视频', exact: true }).click();
            await radios.last().click();
            const longFilename = '活动合影' + 'InternationalPhotographyWorkshop'.repeat(4) + '.png';
            await chooseFiles(picker, [...Array.from({ length: 53 }, (_, i) =>
              ({ ...media[0], name: i === 0 ? longFilename : `queue-${i}.png` })), rotatedPhoto]);
            const grid = modal.locator('.detail-upload-preview-grid');
            assert.equal(await grid.getByRole('group').count(), 54);
            const firstPreview = grid.getByRole('group', { name: longFilename, exact: true }).locator('img');
            const retainedThumb = await firstPreview.getAttribute('src');
            const lastPreview = grid.getByRole('group', { name: rotatedPhoto.name, exact: true }).locator('img');
            assert.equal(await lastPreview.count(), 0, 'The offscreen photo has no eagerly decoded preview');
            await assertUploadLayout(modal, mobile);
            const destination = modal.locator('.detail-upload-destination strong');
            assert.equal(await destination.textContent(), lastSection.name);
            assert.ok(await destination.isVisible());
            assert.ok(await destination.evaluate(label => {
              const bounds = label.parentElement.getBoundingClientRect();
              const text = document.createRange();
              text.selectNodeContents(label);
              const lines = [...text.getClientRects()];
              return lines.length > 0 && lines.every(line =>
                line.left >= bounds.left - 1 && line.right <= bounds.right + 1 &&
                line.top >= bounds.top - 1 && line.bottom <= bounds.bottom + 1);
            }), 'The full destination name fits inside the upload controls');
            if (mobile) assert.equal(await grid.locator('.detail-upload-preview-filename').first().textContent(), longFilename);
            assert.ok(await grid.evaluate(node => {
              const cards = [...node.children].map(card => card.getBoundingClientRect());
              return node.scrollHeight > node.clientHeight && cards.every((card, i) =>
                !i || card.top === cards[i - 1].top || card.top >= cards[i - 1].bottom - 1);
            }), 'A full preview grid scrolls without shrinking or overlapping rows');
            const finalSelect = grid.locator('.detail-upload-preview-section').last();
            await finalSelect.scrollIntoViewIfNeeded();
            assert.deepEqual(await lastPreview.evaluate(async img => {
              await img.decode();
              return [img.naturalWidth, img.naturalHeight];
            }), [256, 384], 'A scrolled-in preview is resized and uses the EXIF orientation');
            const lastThumb = await lastPreview.getAttribute('src');
            assert.equal(await finalSelect.inputValue(), String(lastSection.id));
            assert.ok(await radios.last().evaluate(input => {
              const list = input.closest('[role=radiogroup]').getBoundingClientRect();
              const row = input.closest('label').getBoundingClientRect();
              return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
            }), 'The last selected section still fits after the staged count changes');
            await modal.getByRole('button', { name: '取消', exact: true }).click();
            await modal.waitFor({ state: 'detached' });
            assert.ok(await page.evaluate(urls => urls.every(url => window.releasedPreviews.includes(url)),
              [retainedThumb, lastThumb]), 'Closing the batch releases previews from both ends of the grid');
            assert.equal(uploads.length, before + 2, 'Cancelling the queue must not upload it');
            if (mobile) await page.setViewportSize({ width, height: 900 });
          }
        }
        if (!mobile) {
          const start = uploads.length;
          await page.getByRole('navigation', { name: '相册底部操作' }).getByRole('button', { name: '上传照片或视频' }).click();
          const last = modal.getByRole('radio', { name: lastSection.name, exact: true });
          await last.click();
          const closing = modal.getByRole('radio', { name: 'Closing', exact: true });
          await addDragFile();
          await dropFiles(modal.locator('.mamage-modal-title'));
          await dropFiles(modal.locator('.detail-upload-dropzone'));
          assert.equal(await modal.locator('.detail-upload-preview-section').inputValue(), String(lastSection.id));

          // An unsupported or duplicate-only drop must not commit already staged media.
          const notes = await page.evaluateHandle(() => {
            const data = new DataTransfer();
            data.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
            return data;
          });
          await closing.scrollIntoViewIfNeeded();
          await dropFiles(closing, notes);
          await notes.dispose();
          await dropFiles(closing);
          await page.getByText('已跳过 1 个重复文件', { exact: true }).waitFor();
          assert.equal(await modal.locator('.detail-upload-preview-item').count(), 1);
          assert.equal(uploads.length, start, 'Only a valid drop on a specific section starts an upload');

          const video = await page.evaluateHandle(() => {
            const data = new DataTransfer();
            data.items.add(new File(['local video fixture'], 'section.mp4', { type: 'video/mp4' }));
            return data;
          });
          await last.click();
          await closing.scrollIntoViewIfNeeded();
          const beforeHover = await closing.boundingBox();
          await closing.dispatchEvent('dragover', { dataTransfer: video });
          assert.equal(await modal.locator('.detail-upload-timeline-node.is-drag-over').count(), 1);
          assert.ok(await last.isChecked(), 'Hover must not change the selected section');
          assert.match(await modal.getByRole('status').innerText(), /Closing[\s\S]*松开上传全部/);
          assert.deepEqual(await closing.boundingBox(), beforeHover, 'Changing the drag hint must not move the target');
          uploadGate = new Promise(resolve => { releaseUploads = resolve; });
          rejectNextFile = 'section.mp4';
          await closing.dispatchEvent('drop', { dataTransfer: video });
          await video.dispose();
          const progress = modal.getByRole('region', { name: '上传进度' });
          await progress.waitFor();
          assert.ok(await closing.isChecked());
          assert.ok(await closing.isDisabled());
          assert.equal(await modal.locator('.detail-upload-preview-section:disabled').count(), 2);
          await assertUploadLayout(modal, false);
          releaseUploads(); uploadGate = null; releaseUploads = null;
          await progress.locator('.upload-summary-file.is-failed').waitFor();
          await modal.locator('.detail-upload-preview-status.is-failed').waitFor();
          assert.equal(await modal.locator('.detail-upload-preview-section:enabled').inputValue(), '22');
          assert.deepEqual(uploads.slice(start).map(row => [row.name, row.timelineSectionId]), [['drag.png', String(lastSection.id)]]);
          await modal.getByRole('button', { name: '确认上传', exact: true }).click();
          await modal.waitFor({ state: 'detached' });
          assert.deepEqual(uploads.slice(start).map(row => [row.name, row.timelineSectionId]),
            [['drag.png', String(lastSection.id)], ['section.mp4', '22']], 'Retry only sends the failed item to its drop target');

          const before = uploads.length;
          await addDragFile(true);
          await drag.evaluate(transfer => {
            transfer.items.add(new File(['camera fixture'], 'camera.DNG', {type:''}));
            transfer.items.add(new File(['notes'], 'notes.txt', {type:'text/plain'}));
          });
          const target = page.locator('.detail-timeline-section').filter({ has: page.locator('.detail-timeline-title', { hasText: 'Opening' }) });
          await target.dispatchEvent('dragenter', { dataTransfer: drag });
          await target.dispatchEvent('dragover', { dataTransfer: drag });
          await target.dispatchEvent('drop', { dataTransfer: drag });
          for (let i = 0; i < 150 && uploads.length < before + 3; i++) await page.waitForTimeout(50);
          assert.equal(uploads.length, before + 3, 'Desktop mixed-media drop uploads exactly once');
          assert.deepEqual(uploads.slice(before).map(item => [item.name, item.timelineSectionId]).sort(), [['camera.DNG', '21'], ['drag.mp4', '21'], ['drag.png', '21']]);
          await page.getByRole('dialog', { name: '上传照片与视频', exact: true }).waitFor({ state: 'hidden' });
        }
        assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
        results.push({ width, dark, mobile, createAndProject: true, multiMedia: true, removal: true, timelineAssignment: true, uploads: uploads.length, desktopDragRetained: !mobile });
        await drag.dispose();
      } catch (error) {
        if (context.pages()[0]) await context.pages()[0].screenshot({ path: path.join(output, `failure-${label}.png`) }).catch(() => {});
        console.error({ width, dark, errors, unexpected, uploads }); throw error;
      } finally { releaseUploads?.(); await context.close(); }
    }
    await checkRefreshRecovery({ base, browser, fullApp: true });
    console.log(JSON.stringify({ passed: true, results, refreshRecovery: true, output, dist, indexSha256: createHash('sha256').update(index).digest('hex'), fixtureOnly: true, buildRun: false }));
  } finally {
    await close();
  }
}
async function refreshRecovery() {
  const { build } = await import('vite');
  const outDir = path.join(output, 'refresh-fixture');
  const entry = 'virtual:upload-refresh-fixture.jsx';
  // Bundle only the album detail component and its dependencies. Do not load app configuration.
  await build({
    root, configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'offline-upload-refresh',
      resolveId: id => id === entry ? '\0' + entry : null,
      load: id => id === '\0' + entry ? `
        import React from ${JSON.stringify(path.join(root, 'node_modules/react/index.js'))};
        import { createRoot } from ${JSON.stringify(path.join(root, 'node_modules/react-dom/client.js'))};
        import ProjectDetail from ${JSON.stringify(path.join(root, 'src/ProjectDetail.jsx'))};
        import { setPermissions } from ${JSON.stringify(path.join(root, 'src/permissions/permissionStore.js'))};
        import { bindTabWorkspace } from ${JSON.stringify(path.join(root, 'src/services/sessionToken.js'))};
        const userId = Number(new URLSearchParams(location.search).get('user')) || 7;
        localStorage.setItem('mamage_jwt_token', 'local-fixture-user-' + userId);
        bindTabWorkspace({ 'x-mamage-unit-id': '1' });
        window.__MAMAGE_DISABLE_DIRECT_UPLOAD__ = true;
        const currentUser = { id: userId, organization_id: 2, activeUnitId: 1, workspaceEnabled: true,
          role: 'admin', unitRole: 'manager', permissions: ['projects.view', 'photos.view', 'upload.photo'] };
        setPermissions(currentUser.permissions);
        createRoot(document.getElementById('fixture')).render(
          <ProjectDetail currentUser={currentUser} projectId={9001} onBack={() => {}} />);
      ` : null,
    }],
    build: { outDir, minify: false, cssCodeSplit: false, rolldownOptions: {
      input: entry, output: { entryFileNames: 'entry.js', assetFileNames: '[name][extname]' },
    } },
  });
  const css = fs.readdirSync(outDir).filter(name => name.endsWith('.css'));
  fs.writeFileSync(path.join(outDir, 'index.html'), '<!doctype html><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    css.map(name => '<link rel="stylesheet" href="/' + name + '">').join('') +
    '<div id="fixture"></div><script type="module" src="/entry.js"></script>');

  const web = await openOfflineWeb(chromium, outDir);
  try { await checkRefreshRecovery(web); } finally { await web.close(); }
}

async function checkRefreshRecovery({ base, browser, fullApp = false }) {
  const posts = [], records = new Map(), errors = [];
  const storageKey = 'mamage:photo-upload-recovery:v1';
  const photo = (name, buffer = png) => ({ ...media[0], name, buffer });
  const acknowledged = photo('confirmed-fixture.png');
  const pending = photo('pending-fixture.png', Buffer.concat([png, Buffer.alloc(128 * 1024)]));
  const unclassified = photo('unclassified-fixture.png');
  let unclassifiedPosts = 0;
  const album = () => ({ id: 9001, unitId: 1, title: 'Local album', adminId: 7,
    timelineEnabled: true, timelineSections: sections.slice(0, 2),
    images: Array.from(records.values(), row => row.photo) });
  const context = await browser.newContext({ viewport: { width: 390, height: 850 }, isMobile: true,
    hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
  try {
    if (fullApp) {
      await context.addInitScript(() => {
        localStorage.setItem('mamage_jwt_token', 'local-fixture-user-7');
        window.__MAMAGE_DISABLE_DIRECT_UPLOAD__ = true;
      });
    }
    if (process.argv.includes('--without-subtle')) {
      await context.addInitScript(() => Object.defineProperty(crypto, 'subtle', { value: undefined }));
    }
    let unblock;
    const blockedResponse = new Promise(resolve => { unblock = resolve; });
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== base) { errors.push(url.origin); return route.abort(); }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (fullApp && req.method() === 'GET') {
        // Vary the account per page without resetting the peer tab via a token storage event.
        if (url.pathname === '/api/users/me') {
          const id = Number(new URL(req.frame().url()).searchParams.get('user')) || 7;
          return route.fulfill({ json: { id, name: 'Fixture', organization_id: 2, activeUnitId: 1,
            workspaceEnabled: true, role: 'admin', unitRole: 'manager',
            permissions: ['projects.view', 'photos.view', 'upload.photo'] } });
        }
        if (url.pathname === '/api/workspaces') return route.fulfill({ json: {
          enabled: true, activeUnitId: 1, units: [{ id: 1, name: 'Fixture workspace', role: 'manager' }],
        } });
      }
      if (url.pathname === '/api/upload/photo' && req.method() === 'POST') {
        const form = await new Response(req.postDataBuffer(), { headers: { 'Content-Type': req.headers()['content-type'] } }).formData();
        const file = form.get('file');
        const key = form.get('clientRequestId'), section = form.get('timelineSectionId');
        const hash = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
        posts.push({ key, name: file.name, section, hash });
        assert.equal(req.headers()['authorization'], 'Bearer local-fixture-user-7');
        assert.equal(req.headers()['x-mamage-unit-id'], '1');
        assert.equal(form.get('projectId'), '9001');
        assert.match(key, /^[a-f\d-]{32,36}$/);
        const stored = records.get(key);
        const loseUnclassifiedReceipt = file.name === unclassified.name && ++unclassifiedPosts <= 2;
        if (stored) {
          if (stored.hash !== hash || stored.section !== section || stored.photo.title !== file.name) {
            return route.fulfill({ status: 409, json: { error: 'UPLOAD_REQUEST_CHANGED' } });
          }
          if (loseUnclassifiedReceipt) return route.fulfill({ status: 502, json: {} });
          return route.fulfill({ json: stored.photo });
        }
        const row = { id: records.size + 100, projectId: 9001, unitId: 1, photographerId: 7,
          type: 'normal', title: file.name, timelineSectionId: Number(section), aiStatus: 'skipped',
          url: '/api/image/fixture.png', thumbUrl: '/api/image/fixture.png' };
        records.set(key, { hash, section, photo: row });
        if (loseUnclassifiedReceipt) return route.fulfill({ status: 502, json: {} });
        if (file.name === pending.name) {
          // The server has committed, but the original document must never receive this response.
          await blockedResponse;
          return route.abort().catch(() => {});
        }
        return route.fulfill({ json: row });
      }
      if (url.pathname.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/png', body: png });
      if (url.pathname === '/api/projects/9001') return route.fulfill({ json: album() });
      if (url.pathname === '/api/photos') return route.fulfill({ json: { list: album().images, total: records.size } });
      if (req.method() !== 'GET') { errors.push(req.method() + ' ' + url.pathname); return route.abort(); }
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    const dock = page.getByRole('navigation', { name: '相册底部操作' });
    const modal = page.getByRole('dialog', { name: '上传照片与视频' });
    const open = async () => {
      await dock.getByRole('button', { name: '上传照片或视频', exact: true }).click();
      await modal.waitFor();
    };
    const choose = async (name, files) => {
      const chooser = page.waitForEvent('filechooser');
      await modal.getByRole('button', { name, exact: true }).click();
      await (await chooser).setFiles(files);
    };
    const verifyCancelledStaging = async () => {
      await open();
      await modal.getByRole('radio', { name: 'Closing', exact: true }).click();
      await page.locator('#project-file-input').evaluate(input => {
        const { promise, resolve } = Promise.withResolvers();
        const slice = File.prototype.slice;
        const reads = [];
        File.prototype.slice = function (...range) {
          const chunk = slice.apply(this, range);
          if (this.name !== 'cancel-staging.png') return chunk;
          const read = chunk.arrayBuffer.bind(chunk);
          chunk.arrayBuffer = () => {
            const delayed = promise.then(read);
            reads.push(delayed);
            return delayed;
          };
          return chunk;
        };
        window.stagingReads = () => reads.length;
        window.finishStagingReads = async () => {
          File.prototype.slice = slice;
          resolve();
          await Promise.all(reads);
          await new Promise(next => requestAnimationFrame(() => requestAnimationFrame(next)));
        };
        const transfer = new DataTransfer();
        for (const byte of [0, 1]) {
          transfer.items.add(new File([new Uint8Array(512 * 1024), Uint8Array.of(byte)], 'cancel-staging.png',
            { type: 'image/png', lastModified: 1 }));
        }
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForFunction(() => window.stagingReads?.() === 2);
      await modal.getByRole('button', { name: '取消', exact: true }).click();
      await modal.waitFor({ state: 'hidden' });
      await page.evaluate(() => window.finishStagingReads());
      assert.equal(await modal.isVisible(), false, 'Finishing a cancelled comparison must not reopen the upload dialog');
      assert.deepEqual(posts, []);
      await open();
      await choose('添加照片或视频', [acknowledged]);
      await modal.getByRole('group', { name: acknowledged.name, exact: true }).waitFor();
      assert.equal(await modal.locator('.detail-upload-preview-item').count(), 1);
      await modal.getByRole('button', { name: '取消', exact: true }).click();
      await modal.waitFor({ state: 'hidden' });
      assert.deepEqual(errors, []);
      if (!fullApp) console.log('PASS: cancelling a pending comparison keeps the dialog closed and discards that selection');
    };
    try {
      await page.goto(base + '/?projectId=9001');
      await verifyCancelledStaging();
      if (process.argv.includes('--cancel-staging-only')) return;
      await open();
      await modal.getByRole('radio', { name: 'Closing', exact: true }).click();
      await choose('添加照片或视频', [acknowledged, pending]);
      await modal.getByRole('button', { name: '确认上传', exact: true }).click();
      await page.waitForFunction(key => {
        const entries = JSON.parse(sessionStorage.getItem(key) || '[]');
        return entries.length === 1 && entries[0].section === '22' && entries[0].version === 2 && entries[0].fingerprint;
      }, storageKey);
      for (let i = 0; i < 150 && records.size < 2; i++) await page.waitForTimeout(20);
      assert.equal(records.size, 2);
      const saved = await page.evaluate(key => sessionStorage.getItem(key), storageKey);
      assert.deepEqual(Object.keys(JSON.parse(saved)[0]).sort(), ['admission', 'expires', 'fingerprint', 'id', 'scope', 'section', 'shared', 'version']);
      assert.doesNotMatch(saved, /fixture|\.png|Bearer/);
      const otherTab = await context.newPage();
      await otherTab.goto(base + '/?projectId=9001');
      assert.equal(await otherTab.evaluate(key => sessionStorage.getItem(key), storageKey), null);
      await otherTab.getByRole('navigation', { name: '相册底部操作' })
        .getByRole('button', { name: '上传照片或视频', exact: true }).click();
      const otherModal = otherTab.getByRole('dialog', { name: '上传照片与视频' });
      await otherModal.getByText(/上传需人工核对/).waitFor();
      await otherModal.getByText(/仍有照片可能正在上传/).waitFor();
      assert.equal(await otherModal.getByRole('button', { name: '重新选择原照片' }).count(), 0);
      assert.ok(await otherModal.getByRole('button', { name: '放弃恢复', exact: true }).isDisabled());
      assert.equal(posts.length, 2);
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('mamage:photo-upload-pending:')) localStorage.removeItem(key);
        }
      });
      await page.reload();
      unblock();
      await open();
      await modal.getByRole('button', { name: '重新选择原照片', exact: true }).waitFor();
      await modal.getByRole('radio', { name: 'Opening', exact: true }).click();
      const wrong = Buffer.from(pending.buffer);
      wrong[wrong.length - 1] ^= 1;
      await choose('重新选择原照片', [acknowledged, photo(pending.name, wrong)]);
      await page.getByText('未匹配、已选过或已确认的文件未加入恢复，请重新选择待核对的原照片').waitFor();
      assert.ok(await modal.getByRole('button', { name: '确认上传', exact: true }).isDisabled());
      assert.equal(posts.length, 2);

      await page.goto(base + '/?projectId=9001&user=8');
      await open();
      assert.equal(await modal.getByRole('button', { name: '重新选择原照片' }).count(), 0);
      await page.goto(base + '/?projectId=9001');
      await page.setViewportSize({ width: 1440, height: 850 });
      const transfer = await page.evaluateHandle(({ name, data }) => {
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))], name, { type: 'image/png' }));
        return dt;
      }, { name: pending.name, data: pending.buffer.toString('base64') });
      await dock.getByRole('button', { name: '上传照片或视频', exact: true }).dispatchEvent('drop', { dataTransfer: transfer });
      await transfer.dispose();
      await modal.getByRole('button', { name: '重新选择原照片' }).waitFor();
      assert.equal(await modal.locator('.detail-upload-preview-item').count(), 0);
      assert.equal(posts.length, 2);
      const sameSample = Buffer.from(pending.buffer);
      sameSample[32 * 1024] ^= 1;
      await choose('重新选择原照片', [photo(pending.name, sameSample)]);
      await modal.getByText('未匹配、已选过或已确认的文件未加入恢复，请重新选择待核对的原照片').waitFor();
      assert.equal(records.size, 2);
      assert.equal(posts.length, 2, 'A full-file mismatch never reaches the server');
      await choose('重新选择原照片', [pending, pending, acknowledged]);
      const grid = modal.locator('.detail-upload-preview-grid');
      await grid.getByRole('group', { name: pending.name }).waitFor();
      assert.equal(await grid.getByRole('group').count(), 1);
      const assignment = grid.getByRole('combobox', { name: '调整媒体环节' });
      assert.ok(await assignment.isDisabled());
      assert.equal(await assignment.inputValue(), '22');
      await page.evaluate(() => {
        IDBObjectStore.prototype.delete = () => { throw new DOMException('fixture deletion denied', 'QuotaExceededError'); };
      });
      await modal.getByRole('button', { name: '核对并重试', exact: true }).click();
      await modal.waitFor({ state: 'hidden' });
      assert.equal(posts.length, 3);
      assert.deepEqual(posts[2], posts[1]);
      assert.equal(records.size, 2);
      await otherModal.getByText(/上传需人工核对/).waitFor({ state: 'hidden' });
      await otherModal.getByRole('button', { name: '添加照片或视频', exact: true }).waitFor();
      await otherTab.close();
      assert.equal(await page.evaluate(key => sessionStorage.getItem(key), storageKey), null);
      await page.evaluate(({ storageKey, saved }) => {
        const [legacy] = JSON.parse(saved);
        legacy.id = 'c'.repeat(32);
        delete legacy.version;
        delete legacy.shared;
        delete legacy.admission;
        legacy.scope = '7:2:1:9001';
        sessionStorage.setItem(storageKey, JSON.stringify([legacy]));
      }, { storageKey, saved });
      await open();
      await modal.getByText(/上传需人工核对/).waitFor();
      assert.equal(await modal.getByRole('button', { name: '重新选择原照片' }).count(), 0);
      await modal.getByRole('button', { name: '放弃恢复', exact: true }).click();
      await page.waitForFunction(key => sessionStorage.getItem(key) === null, storageKey);
      assert.equal(posts.length, 3);
      await modal.getByRole('button', { name: '取消', exact: true }).click();
      await modal.waitFor({ state: 'hidden' });
      await page.evaluate(({ name, data }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))], name, { type: 'image/png' }));
        document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      }, { name: unclassified.name, data: unclassified.buffer.toString('base64') });
      await modal.getByRole('button', { name: '核对并重试', exact: true }).click();
      await modal.waitFor({ state: 'hidden' });
      const unclassifiedRequests = posts.filter(post => post.name === unclassified.name);
      assert.equal(unclassifiedRequests.length, 3);
      assert.equal(new Set(unclassifiedRequests.map(post => post.key)).size, 1);
      assert.ok(unclassifiedRequests.every(post => post.section === null));
      assert.equal(records.size, 3);
      assert.deepEqual(errors, []);
      if (!fullApp) console.log('PASS: real browser refresh recovery, cross-tab review and unclassified retry preserve the original request');
    } catch (error) {
      console.error({ errors, posts, text: (await page.locator('body').innerText()).slice(0, 1500) });
      throw error;
    } finally { unblock(); }
  } finally { await context.close(); }
}

async function digestBundleFixture() {
  const { build } = await import('vite');
  const webpack = require('webpack');
  const work = path.join(output, 'digest-bundles');
  fs.mkdirSync(work);
  const entry = path.join(work, 'fixture.mjs');
  fs.writeFileSync(entry, `
    import { photoUploadRecoveryScope } from ${JSON.stringify(path.join(root, 'src/services/photoUploadRecovery.js'))};
    import { isDuplicateStagedFile } from ${JSON.stringify(path.join(root, 'src/utils/stagedFileDedup.js'))};
    const scope = photoUploadRecoveryScope(7, 2, 1, 9001, 'fixture');
    globalThis.fixtureDigest = files => Promise.all(files.map(file => scope.fingerprint(file)));
    globalThis.fixtureDuplicate = (file, previous) => isDuplicateStagedFile(file, previous, () => true);
    globalThis.reservePhoto = id => scope.reserve(id, '');
    globalThis.finishPhoto = id => scope.finish(id);
    globalThis.pendingPhotos = async () => { await scope.refresh(); return scope.read(); };
  `);
  const viteDir = path.join(work, 'vite');
  await build({ root, configFile: false, envDir: false, publicDir: false, logLevel: 'error', build: {
    outDir: viteDir, rolldownOptions: { input: entry, output: { entryFileNames: 'entry.js' } },
  } });
  const writeIndex = (dir, scripts) => fs.writeFileSync(path.join(dir, 'index.html'),
    '<!doctype html><meta charset="UTF-8">' + scripts.map(name => '<script type="module" src="/' + name + '"></script>').join(''));
  writeIndex(viteDir, ['entry.js']);

  // Load the production config from a temporary fixture with no .env. Keep its
  // loaders, runtime and splitChunks. Scope the entry and output to this test.
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(work, 'node_modules'), 'dir');
  fs.symlinkSync(path.join(root, 'api-docs'), path.join(work, 'api-docs'), 'dir');
  const webpackConfig = path.join(work, 'webpack.config.cjs');
  fs.copyFileSync(path.join(root, 'webpack.config.js'), webpackConfig);
  const config = require(webpackConfig)({}, { mode: 'production' });
  const webpackDir = path.join(work, 'webpack');
  config.mode = 'production';
  config.context = root;
  config.entry = { main: entry };
  config.output.path = webpackDir;
  config.plugins = [];
  const compiled = await new Promise((resolve, reject) => {
    const compiler = webpack(config);
    compiler.run((error, stats) => compiler.close(closeError => {
      const failure = error || closeError;
      if (failure) return reject(failure);
      if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
      resolve(stats.toJson({ all: false, entrypoints: true }).entrypoints.main.assets.map(asset => asset.name));
    }));
  });
  writeIndex(webpackDir, compiled);

  const { base, browser, close } = await openOfflineWeb(chromium, viteDir);
  try {
    for (const [name, dir] of [['vite', viteDir], ['webpack', webpackDir]]) {
      const origin = 'http://mamage-upload.test';
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const workerStarts = [], secureRequests = [];
      const csp = "default-src 'self'; script-src 'self'; worker-src 'self'; object-src 'none'";
      try {
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.origin !== origin && url.origin !== base) return route.abort();
          if (url.origin === base) secureRequests.push(url.pathname);
          const file = path.resolve(dir, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
          if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return route.abort();
          const policy = url.searchParams.has('blockWorker') ? csp.replace("worker-src 'self'", "worker-src 'none'") : csp;
          return route.fulfill({ path: file, headers: { 'Content-Security-Policy': policy } });
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('worker', worker => workerStarts.push(worker.url()));
        await page.goto(base);
        await page.waitForFunction(() => typeof window.fixtureDigest === 'function');
        const native = await page.evaluate(async () => ({
          secure: isSecureContext,
          digest: (await fixtureDigest([new File(['abc'], '相册📷.jpg')]))[0],
        }));
        const known = createHash('sha256').update(JSON.stringify(['相册📷.jpg', 3]) + '\nabc').digest('hex');
        assert.deepEqual(native, { secure: true, digest: known });
        assert.deepEqual(workerStarts, [], name + ' must not start the fallback on a secure page');

        await page.goto(origin);
        await page.waitForFunction(() => typeof window.fixtureDigest === 'function');
        const fallback = await page.evaluate(async () => {
          const noSubtle = !globalThis.crypto?.subtle;
          const nativeRead = Blob.prototype.arrayBuffer;
          let mainReads = 0;
          Blob.prototype.arrayBuffer = function () { mainReads++; return nativeRead.call(this); };
          const payload = new Uint8Array(2 * 1024 * 1024).fill(131);
          const files = Array.from({ length: 54 }, (_, i) => new File([payload], 'photo-' + i + '.jpg'));
          let heartbeats = 0;
          const start = performance.now();
          const timer = setInterval(() => heartbeats++, 16);
          try {
            const hashes = await fixtureDigest([new File(['abc'], '相册📷.jpg'), ...files]);
            return { secure: isSecureContext, noSubtle, hashes, heartbeats, mainReads, ms: Math.round(performance.now() - start) };
          } finally { clearInterval(timer); Blob.prototype.arrayBuffer = nativeRead; }
        });
        assert.equal(fallback.secure, false);
        assert.equal(fallback.noSubtle, true);
        assert.equal(fallback.mainReads, 0);
        assert.ok(fallback.heartbeats >= 5);
        const bytes = Buffer.alloc(2 * 1024 * 1024, 131);
        const expected = Array.from({ length: 54 }, (_, i) => createHash('sha256')
          .update(JSON.stringify(['photo-' + i + '.jpg', bytes.length]) + '\n').update(bytes).digest('hex'));
        assert.deepEqual(fallback.hashes, [known, ...expected]);
        assert.equal(workerStarts.length, 1, name + ' reuses one worker for the entire selection');
        assert.ok(workerStarts[0].startsWith(origin + '/'));
        assert.ok(!secureRequests.includes(new URL(workerStarts[0]).pathname), name + ' keeps the worker off the initial route');

        const shared = await page.evaluate(async () => {
          const post = Worker.prototype.postMessage;
          const read = Blob.prototype.arrayBuffer;
          let jobs = 0, directReads = 0;
          Worker.prototype.postMessage = function (payload) { jobs++; return post.call(this, payload); };
          Blob.prototype.arrayBuffer = function () { directReads += this.size; return read.call(this); };
          const file = byte => new File([new Uint8Array(512 * 1024), Uint8Array.of(byte)], '相册📷.jpg');
          const files = [file(1), file(2), file(3)];
          try {
            const distinct = await fixtureDuplicate(files[2], files.slice(0, 2));
            const beforeRecovery = jobs;
            const [,, digest] = await fixtureDigest(files);
            const afterRecovery = jobs;
            const duplicate = await fixtureDuplicate(file(2), files);
            return { distinct, duplicate, digest, beforeRecovery, afterRecovery, jobs, directReads };
          } finally {
            Worker.prototype.postMessage = post;
            Blob.prototype.arrayBuffer = read;
          }
        });
        const sharedDigest = createHash('sha256').update(JSON.stringify(['相册📷.jpg', 512 * 1024 + 1]) + '\n')
          .update(Buffer.alloc(512 * 1024)).update(Buffer.from([3])).digest('hex');
        assert.deepEqual(shared, { distinct: false, duplicate: true, digest: sharedDigest, beforeRecovery: 3,
          afterRecovery: 3, jobs: 4, directReads: 2 * (512 * 1024 + 1) });
        assert.equal(workerStarts.length, 1, 'the picker shares the live recovery worker');
        const peer = await context.newPage();
        await peer.goto(origin);
        for (const tab of [page, peer]) {
          await tab.waitForFunction(() => typeof window.reservePhoto === 'function');
          await tab.evaluate(() => Object.defineProperty(window, 'localStorage', { get() { throw Error('blocked'); } }));
        }
        const candidates = ['b'.repeat(32), 'c'.repeat(32)];
        const admitted = await Promise.all([page, peer].map((tab, index) => tab.evaluate(
          id => reservePhoto(id).then(() => true, error => {
            if (!error.message.includes('待核对')) throw error;
            return false;
          }), candidates[index])));
        assert.equal(admitted.filter(Boolean).length, 1, 'real HTTP IndexedDB admits one tab without localStorage');
        const winner = admitted[0] ? page : peer;
        const loser = admitted[0] ? peer : page;
        assert.equal((await loser.evaluate(() => pendingPhotos()))[0].manualOnly, true);
        await winner.evaluate(id => finishPhoto(id), candidates[admitted.indexOf(true)]);
        assert.deepEqual(await loser.evaluate(() => pendingPhotos()), []);
        await peer.close();
        await page.goto(origin + '/?blockWorker');
        await page.waitForFunction(() => typeof window.fixtureDigest === 'function');
        assert.deepEqual(await page.evaluate(() => fixtureDigest([new File(['abc'], 'sample.jpg')])), ['']);
        assert.deepEqual(await page.evaluate(async () => {
          Blob.prototype.arrayBuffer = undefined;
          const file = byte => new File([new Uint8Array(256 * 1024), Uint8Array.of(byte)], 'same.jpg');
          const originals = [file(1), file(2)];
          return [await fixtureDuplicate(file(3), originals), await fixtureDuplicate(file(2), originals)];
        }), [false, true], 'old HTTP browsers with a blocked worker compare exact slices through FileReader');
        assert.deepEqual(errors, []);
        console.log(`PASS ${name}: HTTP SHA-256 in one worker, 54 x 2 MiB, ${fallback.heartbeats} UI ticks in ${fallback.ms} ms`);
      } finally { await context.close(); }
    }
  } finally { await close(); }
}

const run = process.argv.includes('--digest-only') ? digestBundleFixture
  : process.argv.includes('--refresh-only') || process.argv.includes('--cancel-staging-only') ? refreshRecovery : main;
run().catch(error => { console.error(error); process.exitCode = 1; });
