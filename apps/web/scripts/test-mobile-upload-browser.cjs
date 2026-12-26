const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const root = path.resolve(__dirname, '..');
const dist = path.resolve(process.env.MAMAGE_MOBILE_UPLOAD_DIST || path.join(root, 'dist'));
const output = process.env.MAMAGE_MOBILE_UPLOAD_QA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-mobile-upload-'));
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
      '.detail-upload-node-label, .detail-upload-main, .detail-upload-preview-grid, .upload-summary')];
    return targets.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className);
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
  fs.mkdirSync(output, { recursive: true });
  const index = fs.readFileSync(path.join(dist, 'index.html'));
  let server, browser;
  const results = [];
  try {
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://fixture').pathname;
      if (pathname.startsWith('/api/')) { res.writeHead(500); res.end('Unmocked fixture API'); return; }
      const requested = path.join(dist, pathname);
      const file = requested.startsWith(dist + '/') && fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(dist, 'index.html');
      res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
      if (file === path.join(dist, 'index.html')) { res.end(index); return; }
      fs.createReadStream(file).pipe(res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch();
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
        await modal.getByRole('textbox', { name: /相册名称/ }).fill('Created upload fixture');
        await modal.getByRole('button', { name: '时间轴', exact: true }).click();
        await modal.locator('.cam-timeline-toggle input[type=checkbox]').check();
        await modal.getByPlaceholder('环节 1', { exact: true }).fill('Opening');
        await modal.getByRole('button', { name: '添加环节', exact: true }).click();
        await modal.getByPlaceholder('环节 2', { exact: true }).fill('Closing');
        await modal.locator('.cam-preview-section').first().selectOption('1');
        await modal.locator('.cam-preview-section').last().selectOption('2');
        const firstSection = modal.getByPlaceholder('环节 1', {exact:true});
        await firstSection.fill('');
        if (width === 1440) {
          await modal.getByRole('button', {name:'创建', exact:true}).click();
          await page.getByText('请先为已分配媒体的环节填写名称', {exact:true}).waitFor();
          assert.equal(creates.length, 0);
          await firstSection.fill('Closing');
          await modal.getByRole('button', {name:'创建', exact:true}).click();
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
        await modal.getByRole('button', { name: '创建', exact: true }).click();
        if (lostCreate) {
          await page.getByText('尚未收到建册确认，可以重试本次创建', {exact:true}).waitFor();
          assert.equal(uploads.length, 0);
          assert.match(creates[0].clientRequestId, /^[a-zA-Z0-9_-]{16,64}$/);
          await modal.getByRole('button', { name:'创建', exact:true }).click();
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
            await dock.getByRole('button', { name: '上传照片或视频', exact: true }).click();
            await radios.last().click();
            await chooseFiles(picker, Array.from({ length: 24 }, (_, i) => ({ ...media[0], name: `queue-${i}.png` })));
            const grid = modal.locator('.detail-upload-preview-grid');
            assert.equal(await grid.getByRole('group').count(), 24);
            await assertUploadLayout(modal, mobile);
            assert.ok(await grid.evaluate(node => {
              const cards = [...node.children].map(card => card.getBoundingClientRect());
              return node.scrollHeight > node.clientHeight && cards.every((card, i) =>
                !i || card.top === cards[i - 1].top || card.top >= cards[i - 1].bottom - 1);
            }), 'A full preview grid scrolls without shrinking or overlapping rows');
            const finalSelect = grid.locator('.detail-upload-preview-section').last();
            await finalSelect.scrollIntoViewIfNeeded();
            assert.equal(await finalSelect.inputValue(), String(lastSection.id));
            assert.ok(await radios.last().evaluate(input => {
              const list = input.closest('[role=radiogroup]').getBoundingClientRect();
              const row = input.closest('label').getBoundingClientRect();
              return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
            }), 'The last selected section still fits after the staged count changes');
            await modal.getByRole('button', { name: '取消', exact: true }).click();
            await modal.waitFor({ state: 'detached' });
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
    console.log(JSON.stringify({ passed: true, results, output, dist, indexSha256: createHash('sha256').update(index).digest('hex'), fixtureOnly: true, buildRun: false }));
  } finally {
    await browser?.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
