const serveMedia = require('./fixtures/media-response.cjs');
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright'), sharp = runtime('sharp');
const { fixtureDist, fixtureArtifacts, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const dist = fixtureDist('MAMAGE_VIEWER_QA_DIST');
const artifactDir = fixtureArtifacts('media-viewer');
const detailsOnly = process.env.MAMAGE_VIEWER_QA_DETAILS === '1';
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

(async () => {
  const images = {};
  for (const [name, width, height] of [['landscape', 1600, 900], ['portrait', 800, 1200]]) {
    images[name] = await sharp({ create: { width, height, channels: 3, background: '#6b968e' } })
      .composite([{ input: { create: { width, height: 32, channels: 3, background: '#e3b372' } }, top: 0, left: 0 },
        { input: { create: { width, height: 32, channels: 3, background: '#bf7683' } }, top: height - 32, left: 0 }]).jpeg().toBuffer();
  }
  const video = fs.readFileSync(path.join(__dirname, 'fixtures/interview-example.webm'));
  const { base, browser, close } = await openOfflineWeb(chromium, dist);
  const results = [];
  try {
    const scenarios = detailsOnly ? [
      { width: 1440, height: 960, zoom: 1, kind: 'landscape' },
      { width: 1440, height: 640, zoom: 1.5, kind: 'portrait' },
      { width: 320, height: 640, zoom: 1, kind: 'portrait' },
    ].flatMap(scenario => [
      { ...scenario, editable: true, theme: 'dark' },
      { ...scenario, editable: false, theme: 'light' },
    ]) : process.env.MAMAGE_VIEWER_QA_RED ? [{ width: 1440, height: 1000, zoom: 1, kind: 'video' }]
      : [
        { width: 1440, height: 960, zoom: 1, kind: 'video' },
        { width: 1440, height: 960, zoom: 1, kind: 'landscape' },
        { width: 1440, height: 960, zoom: 1.5, kind: 'portrait' },
        { width: 390, height: 844, zoom: 1, kind: 'video' },
        { width: 320, height: 640, zoom: 1, kind: 'landscape' },
      ];
    for (const scenario of scenarios) {
      const { width, height, zoom, kind } = scenario, context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
      try {
        await context.addInitScript(zoom => { localStorage.setItem('mamage_jwt_token', 'isolated-viewer-fixture'); localStorage.setItem('mamage-ui-zoom', String(zoom)); }, zoom);
        if (scenario.theme) await context.addInitScript(theme => localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: theme === 'dark', blur: 20 })), scenario.theme);
        const ocrOf = photo => photo.type === 'video' ? null : '横幅文字：第六届校园接力赛\nAI+ 创意社，检录区 ' + photo.id;
        const description = '活动现场，两名工作人员正在整理物资，桌面摆有证件和资料。';
        const photos = ['landscape', 'video', 'portrait'].map((kind, index) => ({ id: index + 11, projectId: 9001, title: kind === 'video' ? '活动现场 · 采访视频' : '校园活动纪实照片',
          originalFilename: '相机原片文件名_'.repeat(8) + kind + (kind === 'video' ? '.MOV' : '.JPG'),
          type: kind === 'video' ? 'video' : 'normal', url: `/api/image/${kind === 'video' ? 'video.webm' : kind + '.jpg'}`, thumbUrl: `/api/image/${kind === 'portrait' ? 'portrait' : 'landscape'}.jpg`, unitId: 1,
          videoPlaybackUrl: '/api/image/video.webm', photographerName: kind === 'portrait' ? null : '摄影老师',
          timeline_section_name: kind === 'video' ? '开幕致辞' : null, photographerId: scenario.editable === false ? 8 : 7,
          editRevision: 'viewer-fixture-r1', description, descriptionSource: 'ai', tagsSource: 'ai', tags: ['校园活动', '纪实', '多人', '物资整理', 'AI recommended'], aiStatus: 'done', detailedDescription: description.repeat(8),
          personObservationsEnabled: true,
          aiScore: 80, aiQuality: { reason: '主体清楚，画面完整。', flags: [] },
          videoAnalysis: kind === 'video' ? { global: { description: description.repeat(3), totalSemantic: description.repeat(10), tags: ['室内', '整理物资'] },
            coverage: { duration: 4 }, segments: [{ start: 0, end: 2, description }, { start: 2, end: 4, description }], transcript: { status: 'done', segments: Array.from({ length: 61 }, (_, n) => ({
              start: n / 20, end: (n + 1) / 20, text: n === 57 ? '测量装置需要提前校准' : `校园访谈第 ${n + 1} 段`,
            })) } } : null,
        }));
        const largeAlbum = !detailsOnly && width === 1440 && zoom === 1 && kind === 'video';
        if (largeAlbum) {
          for (let i = 0; i < 120; i++) photos.push({ ...photos[i % 3], id: 100 + i, title: `活动资料 ${i + 1}` });
        }
        photos.forEach(photo => { photo.ocrText = ocrOf(photo); });
        const album = { id: 9001, name: '媒体查看器验收', images: photos, count: photos.length, adminId: 7, unitId: 1 };
        const actor = { id: 7, name: '查看器测试', role: 'admin', activeUnitId: 1, canFaceSearch: true, metadataEditScope: 'own',
          permissions: ['projects.view', 'photos.view', 'photos.edit', 'photos.zip', 'upload.photo', 'tags.edit'] };
        const errors = [], edits = [];
        let rejectEdit = false, pendingAnalysis, pixelFailureStatus = 0;
        await context.route('**/api/**', async route => {
          const req = route.request(), p = new URL(req.url()).pathname;
          if (req.method() === 'PATCH' && /^\/api\/photos\/\d+$/.test(p)) {
            if (rejectEdit) return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'forbidden' }) });
            const photo = photos.find(photo => String(photo.id) === p.split('/').pop());
            const payload = req.postDataJSON();
            const expected = payload.expectedMetadata;
            if (expected) {
              const fields = Object.keys(expected).filter(key => photo[key+'Source'] !== 'ai' &&
                JSON.stringify(photo[key]) !== JSON.stringify(expected[key]) && JSON.stringify(photo[key]) !== JSON.stringify(payload[key]));
              if (fields.length) return route.fulfill({status:409,json:{error:'PHOTO_METADATA_CHANGED',fields,current:{
                description:photo.description,descriptionSource:photo.descriptionSource,tags:photo.tags,tagsSource:photo.tagsSource}}});
            }
            edits.push({ id: photo.id, ...payload });
            if (typeof payload.recommend === 'boolean') {
              photo.tags = photo.tags.filter(tag => tag !== '推荐');
              if (payload.recommend) photo.tags.push('推荐');
              photo.tagsSource = 'editor';
            } else { const { expectedMetadata, ...changes } = payload; Object.assign(photo, changes); }
            if (Object.hasOwn(payload, 'description')) photo.descriptionSource = 'editor';
            if (Object.hasOwn(payload, 'tags')) photo.tagsSource = 'editor';
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify(photo) });
          }
          if (/^\/api\/photos\/\d+\/pixel-source$/.test(p)) {
            if (pixelFailureStatus) return route.fulfill({ status: pixelFailureStatus, body: '' });
            const imageKind = Number(p.split('/')[3]) === 13 ? 'portrait' : 'landscape';
            return route.fulfill({ contentType: 'image/jpeg', headers: { 'X-MaMage-Tone-Engine': 'mamage-tone-v3-srgb' }, body: images[imageKind] });
          }
          if (p === '/api/image/video.webm') return serveMedia(route, video, 'video/webm');
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: images[p.includes('portrait') ? 'portrait' : 'landscape'] });
          if (p === '/api/photos/search') {
            const item = photos.find(photo => photo.id === (kind === 'portrait' ? 13 : kind === 'video' ? 12 : 11));
            const list = [{ ...item, url: kind === 'video' ? '/api/image/camera-original.mov' : '/api/image/full-' + kind + '.jpg',
              thumbUrl: kind === 'video' && width < 500 ? null : item.thumbUrl,
              matchEvidence: kind === 'video'
                ? { source: 'transcript', text: '校园活动', excerpt: '明天是校园活动开放日', startSeconds: 2.85, endSeconds: 3.1 }
                : { source: 'ocr', text: 'ai+', excerpt: item.ocrText.split('\n')[1] },
              playbackUrl: kind === 'video' ? '/api/image/video.webm?search-player' : null }];
            const search = { aiUsed: false, chips: [] };
            return route.fulfill({ contentType: 'application/x-ndjson', body: [
              { type: 'results', data: { list, search, total: 1 } }, { type: 'complete', data: { total: 1, hasMore: false, search } },
            ].map(frame => JSON.stringify(frame) + '\n').join('') });
          }
          let data = {};
          if (p === '/api/users/me') data = actor;
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '测试小组', role: 'manager' }] };
          else if (p === '/api/projects/9001') data = { ...album, images: photos.map(({ ocrText, ...photo }) => photo) };
          else if (p === '/api/photos') data = { list: photos, total: 3, hasMore: false };
          else if (p === '/api/photos/11' && pendingAnalysis) {
            await pendingAnalysis;
            data = photos[0];
          }
          else if (/^\/api\/photos\/\d+$/.test(p)) data = photos.find(photo => String(photo.id) === p.split('/').pop());
          else if (p.endsWith('/faces/observations')) data = { enabled: true, status: 'done', people: Array.from({ length: 6 }, (_, index) => ({
            faceId: index + 1, faceNo: index + 1, personName: `测试人物 ${index + 1}`, identityStatus: 'confirmed', status: 'ready',
            identityLabel: ['人工点选归属', '系统自动关联', '沿用原照人工归属', '人工分组归属'][index],
            position: '前排右侧', clothing: { upper: '深色外套，蓝色衬衫', lower: '黑色长裤' }, actions: ['端坐', '双手交握'], heldObjects: [],
            description: '位于前排右侧，身穿深色外套和蓝色衬衫，端坐并双手交握。'.repeat(3),
          })) };
          else if (p === '/api/album-desktop') data = { albums: [album], groups: [], preferences: { pins: [], recentItems: [], colors: {}, dismissed: [] }, workspaceRevision: 1, userRevision: 1, scope: { userId: 7, organizationId: 2, unitId: 1 } };
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
        });
        const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
        await page.goto(base + `/?projectId=9001&photoId=${kind === 'video' ? 12 : kind === 'portrait' ? 13 : 11}`);
        await page.locator('.viewer-overlay.is-open').waitFor();
        await page.waitForTimeout(500);
        const media = page.locator('.viewer-slide.is-active :is(img,video).viewer-carousel-img');
        if (kind === 'video') await media.evaluate(video => new Promise(resolve => { if (video.readyState >= 1) return resolve(); video.addEventListener('loadedmetadata', resolve, { once: true }); }));
        else await media.evaluate(image => image.decode());
        const expectedCredit = kind === 'video' ? '摄影老师 · 开幕致辞' : kind === 'portrait'
          ? `摄影师 #${scenario.editable === false ? 8 : 7}` : '摄影老师';
        assert.equal(await page.locator('.viewer-topbar-meta').getAttribute('title'), expectedCredit);
        if (largeAlbum) {
          assert.equal(await page.locator('.viewer-carousel :is(img,video)').count(), 1, 'Opening a large album mounts only the selected media');
        }
        const toggle = page.getByRole('button', { name: '显示信息', exact: true });
        if (await toggle.count()) await toggle.click();
        assert.equal(await page.locator('.viewer-sidebar-head strong').innerText(), photos.find(photo => photo.id === (kind === 'video' ? 12 : kind === 'portrait' ? 13 : 11)).originalFilename);
        const fullName = page.getByRole('button', { name: '查看全名' });
        if (await fullName.isVisible()) await fullName.click();
        assert.ok(await page.locator('.viewer-sidebar-head strong').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'The full filename is readable when expanded');
        const collapseName = page.getByRole('button', { name: '收起全名' });
        if (await collapseName.isVisible()) await collapseName.click();
        assert.equal(await page.locator('.viewer-file-info').count(), 0, 'Do not duplicate the filename below the information heading');
        const measure = async (displayedMedia = media) => {
          // Read all rectangles in the same frame: separate awaits can compare
          // a photo from one animation frame with a panel from the next.
          const measured = await displayedMedia.evaluate(media => {
            const rect = element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
            const controls = [...document.querySelectorAll('.viewer-panel-slot, .viewer-topbar, .viewer-dock-actions, .viewer-nav, .ui-zoom-control')]
              .filter(el => !el.closest('[inert]') && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length);
            return { mediaRect: rect(media), boxes: controls.map(el => ({ selector: el.className, box: rect(el) })) };
          });
          const { mediaRect } = measured;
          for (const { selector, box } of measured.boxes) assert.ok(overlap(mediaRect, box) <= 1, `${selector} covers media: ${JSON.stringify({ mediaRect, box, scenario })}`);
          assert.ok(mediaRect.x >= -1 && mediaRect.y >= -1 && mediaRect.x + mediaRect.w <= width + 1 && mediaRect.y + mediaRect.h <= height + 1, 'Media must fit the viewport');
          const expectedRatio = kind === 'video' ? 600 / 220 : kind === 'portrait' ? 800 / 1200 : 1600 / 900;
          assert.ok(Math.abs(mediaRect.w / mediaRect.h - expectedRatio) < 0.01, 'No cropping, stretching, or incorrect thumbnail aspect ratio');
        };
        if (artifactDir) await page.screenshot({ path: path.join(artifactDir, `${kind}-${width}-${height}-${zoom}-before.png`), animations: 'disabled' });
        await measure();
        if (kind === 'video' && zoom === 1 && (width === 1440 || width === 390)) {
          const expand = page.locator('.viewer-video-semantic-toggle');
          await expand.click();
          const transcript = page.getByRole('region', { name: '声音转文字', exact: true });
          const lines = transcript.locator('.viewer-video-transcript-list button');
          assert.equal(await lines.count(), 8);
          await transcript.getByRole('button', { name: '再看 40 段', exact: true }).click();
          assert.equal(await lines.count(), 48);
          const search = transcript.getByRole('searchbox', { name: '查找转写内容' });
          await search.fill('校准');
          await transcript.getByText('找到 1 段', { exact: true }).waitFor();
          assert.equal(await lines.first().locator('time').innerText(), '00:02.850 – 00:02.900');
          await lines.first().click();
          await page.waitForFunction(() => document.querySelector('.viewer-slide.is-active video')?.currentTime >= 2.8);
          await media.evaluate(video => video.pause());
          if (artifactDir) await transcript.screenshot({ path: path.join(artifactDir, `transcript-match-${width}.png`) });
          await search.fill('没有这句话');
          await transcript.getByText('已转写内容中没有匹配片段', { exact: true }).waitFor();
          await search.fill('');
          assert.equal(await lines.count(), 8);
          await expand.click();
        }
        if (kind !== 'video') {
          const detail = page.locator('.viewer-photo-details').filter({ has: page.getByText('详细描述', { exact: true }) });
          const ocr = page.locator('details').filter({ has: page.getByText('图中文字 · AI 识别', { exact: true }) });
          await ocr.locator('summary').click();
          const expectedText = ocrOf(photos[kind === 'portrait' ? 2 : 0]);
          assert.equal(await ocr.locator('p').innerText(), expectedText);
          if (artifactDir && zoom === 1 && [390, 1440].includes(width)) {
            await page.screenshot({ path: path.join(artifactDir, `ocr-${kind}-${width}.png`), animations: 'disabled' });
          }
          await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
            value: { writeText: async text => { window.fixtureOcrClipboard = text; } } }));
          const copy = ocr.getByRole('button', { name: '复制图中文字' });
          await copy.click();
          assert.equal(await page.evaluate(() => window.fixtureOcrClipboard), expectedText);
          await page.evaluate(() => {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
            document.execCommand = () => false;
          });
          await copy.click();
          assert.equal(await page.evaluate(() => window.getSelection().toString()), expectedText, 'Clipboard denial leaves the complete OCR text selected');
          await page.evaluate(() => { delete document.execCommand; delete navigator.clipboard; window.getSelection().removeAllRanges(); });
          await ocr.locator('summary').click();
          const people = page.locator('.viewer-person-observations');
          const assertReachable = async (target, label) => {
            await target.evaluate(el => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
            const visibility = await target.evaluate(el => {
              const text = el.firstChild, range = document.createRange();
              range.setStart(text, text.textContent.length - 1); range.setEnd(text, text.textContent.length);
              const r = range.getBoundingClientRect(), clipping = [];
              for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
                const css = getComputedStyle(parent), p = parent.getBoundingClientRect();
                if (/(auto|scroll|hidden|clip)/.test(css.overflowY) && (r.bottom > p.bottom + 1 || r.top < p.top - 1)) {
                  clipping.push({ class: parent.className, overflow: css.overflowY, top: p.top, bottom: p.bottom });
                }
              }
              const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
              return { top: r.top, bottom: r.bottom, clipping, covered: !hit || !(el.contains(hit) || hit.contains(el)) };
            });
            assert.deepEqual(visibility.clipping, [], `${label} is clipped: ${JSON.stringify(visibility)}`);
            assert.equal(visibility.covered, false, `${label} is covered: ${JSON.stringify(visibility)}`);
          };
          const assertPanelFilled = async () => {
            const bounds = await page.locator('.viewer-details-panel').evaluate(panel => {
              const head = panel.querySelector('.viewer-sidebar-head').getBoundingClientRect();
              const body = panel.querySelector('.viewer-info-card').getBoundingClientRect();
              return { headBottom: head.bottom, bodyTop: body.top, bodyBottom: body.bottom, panelBottom: panel.getBoundingClientRect().bottom };
            });
            assert.ok(Math.abs(bounds.bodyTop - bounds.headBottom) < 2 && Math.abs(bounds.panelBottom - bounds.bodyBottom) < 3,
              `Expanded content leaves unused sidebar height: ${JSON.stringify(bounds)}`);
          };
          await detail.locator('summary').click();
          await assertPanelFilled();
          await assertReachable(detail.locator('p'), 'Expanded detailed description');
          await detail.locator('summary').click();
          await people.locator('summary').click();
          await people.locator('.viewer-person-observation').nth(5).waitFor();
          for (const label of ['人工点选归属', '系统自动关联', '沿用原照人工归属', '人工分组归属', '归属来源未记录']) {
            await people.getByText(label, { exact: true }).first().waitFor();
          }
          await assertPanelFilled();
          await assertReachable(people.locator('.viewer-person-observation-description').last(), 'Last person observation');
          await detail.locator('summary').click();
          await assertReachable(people.locator('.viewer-person-observation-description').last(), 'Last observation with both sections open');
          await assertReachable(page.locator('.viewer-ai-verdict-reason'), 'AI verdict below expanded sections');
          await assertPanelFilled();
          if (artifactDir) await page.screenshot({ path: path.join(artifactDir, `people-${width}-${height}-${zoom}-${scenario.theme || 'light'}.png`), animations: 'disabled' });
          await detail.locator('summary').click();
          await people.locator('summary').click();
          await assertReachable(page.locator(scenario.editable === false ? '.viewer-description' : '.viewer-edit-label').first(), 'Description after collapsing sections');
          if (detailsOnly) {
            const expectedEditors = scenario.editable === false ? 0 : 1;
            assert.equal(await page.locator('.viewer-edit-panel').count(), expectedEditors);
            assert.equal(await page.getByRole('button', { name: '人工推荐', exact: true }).count(), expectedEditors);
            assert.equal(await page.locator('.viewer-overlay').getAttribute('data-glass-theme'), scenario.theme);
            await measure();
            assert.deepEqual(errors, []);
            results.push({ ...scenario, expandedDetailsReachable: true });
            continue;
          }
        }
        const editor = page.getByRole('textbox', { name: /^描述(?: · (AI 生成|人工编辑))?$/ });
        assert.equal(await editor.count(), 1, 'Description is editable directly inside details');
        assert.match(await page.locator('label[for="viewer-description"]').innerText(), /AI 生成/);
        await editor.fill(description + '补充现场信息');
        const tagInput = page.getByRole('textbox', { name: /^标签(?: · (AI 生成|人工编辑))?$/ });
        await tagInput.fill('现场记录，采访；现场记录');
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
        assert.equal(edits.length, 1);
        assert.equal(edits[0].description, description + '补充现场信息');
        assert.ok(edits[0].tags.includes('现场记录'), 'Saving includes uncommitted tag input');
        assert.equal(edits[0].tags.filter(tag => tag === '现场记录').length, 1);
        assert.ok(edits[0].tags.includes('采访'));
        assert.match(await page.locator('label[for="viewer-description"]').innerText(), /人工编辑/);
        assert.ok(edits[0].tags.includes('AI recommended'), 'An editorial tag update preserves hidden quality metadata');
        assert.equal(await page.getByRole('button', { name: '移除标签 AI recommended', exact: true }).count(), 0);
        await editor.fill('不保存的修改');
        await page.getByRole('button', { name: '撤销', exact: true }).click();
        assert.equal(await editor.inputValue(), description + '补充现场信息');
        if (width === 1440 && zoom === 1 && kind === 'landscape') {
          rejectEdit = true;
          await editor.fill('权限被撤回后的草稿');
          await page.getByRole('button', { name: '保存', exact: true }).click();
          await page.getByRole('alert').filter({ hasText: '没有修改' }).waitFor();
          assert.equal(await editor.inputValue(), '权限被撤回后的草稿', 'Failed saves preserve the draft');
          rejectEdit = false;
          await page.getByRole('button', { name: '保存', exact: true }).click();
          await page.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
          assert.deepEqual(edits.at(-1), { id: 11, description: '权限被撤回后的草稿', expectedMetadata:{description:description+'补充现场信息'} });
          const recommend = page.getByRole('button', { name: '人工推荐', exact: true });
          await recommend.click();
          await page.getByRole('button', { name: '人工推荐', pressed: true }).waitFor();
          const notices = page.locator('.mamage-toast-root');
          const routine = notices.locator('[role="status"] .mamage-toast');
          await routine.filter({hasText:'已标为人工推荐'}).waitFor();
          assert.equal(await routine.count(), 1, 'Only the most recent progress or success message covers the photo');
          if (artifactDir) await page.screenshot({ path: path.join(artifactDir, 'manual-pick.png'), animations: 'disabled' });
          assert.deepEqual(edits.at(-1), { id: 11, recommend: true });
          assert.ok(photos[0].tags.includes('AI recommended') && photos[0].tags.includes('推荐'));
          await editor.fill('仍在修订的图注');
          await tagInput.fill('待保存的新标签');
          await tagInput.press('Enter');
          rejectEdit = true;
          const failure = notices.locator('[role="alert"] .mamage-toast');
          for (let attempt = 0; attempt < 2; attempt++) {
            const response = page.waitForResponse(r => r.request().method() === 'PATCH' && r.status() === 403);
            await recommend.click();
            await response;
            await failure.filter({hasText:'没有修改这张照片或视频的权限'}).waitFor();
          }
          assert.equal(await failure.count(), 1, 'Repeated failures display the actionable message once');
          rejectEdit = false;
          await recommend.click();
          await page.getByRole('button', { name: '人工推荐', pressed: false }).waitFor();
          await routine.filter({hasText:'已取消人工推荐'}).waitFor();
          assert.ok(await failure.isVisible(), 'A later status does not hide a recent error');
          assert.deepEqual(edits.at(-1), { id: 11, recommend: false });
          assert.equal(await editor.inputValue(), '仍在修订的图注');
          await page.getByRole('button', { name: '保存', exact: true }).click();
          await page.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
          assert.ok(photos[0].tags.includes('待保存的新标签') && photos[0].tags.includes('AI recommended'));
          assert.ok(!photos[0].tags.includes('推荐'));

        }
        if (kind === 'landscape' && zoom === 1 && [320,1440].includes(width)) {
          const peer = await context.newPage();
          try {
            await peer.goto(base + '/?projectId=9001&photoId=11');
            await peer.locator('.viewer-overlay.is-open').waitFor();
            const peerInfo = peer.getByRole('button',{name:'显示信息',exact:true});
            if (await peerInfo.count()) await peerInfo.click();
            const peerCaption = peer.locator('#viewer-description');
            const savePeer = async text => {
              await peerCaption.fill(text);
              const save = peer.getByRole('button',{name:'保存',exact:true});
              await save.click(); await save.waitFor({state:'detached'});
            };
            const save = page.getByRole('button',{name:'保存',exact:true});
            const conflict = page.getByRole('alert').filter({hasText:'这张照片的资料已有更新'});
            await editor.fill('我记录的合影时刻');
            await tagInput.fill('晚场活动');
            await savePeer('同事核对了开幕时间');
            await save.click();
            await conflict.getByText(/同事核对了开幕时间/).waitFor();
            assert.equal(await editor.inputValue(),'我记录的合影时刻');
            const keepMine = page.getByRole('button',{name:'保存我的修改'});
            await keepMine.evaluate(el => el.scrollIntoView({block:'end',behavior:'instant'}));
            assert.ok(await keepMine.evaluate(el => {
              const rect = el.getBoundingClientRect();
              return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
            }), 'Conflict choice must be reachable in the scrollable panel');
            if (artifactDir) {
              await page.getByText('已保存信息',{exact:true}).waitFor({state:'hidden'});
              const capture = width === 320 ? page : page.locator('.viewer-edit-panel');
              await capture.screenshot({path:path.join(artifactDir,'caption-conflict-'+width+'.png'),animations:'disabled'});
            }
            await page.getByRole('button',{name:'采用已保存内容'}).click();
            assert.equal(await editor.inputValue(),'同事核对了开幕时间');
            assert.equal(await tagInput.inputValue(),'晚场活动');
            await save.click(); await save.waitFor({state:'detached'});
            assert.ok(photos[0].tags.includes('晚场活动'));
            await editor.fill('合影摄于闭幕之后');
            await savePeer('校对组补充了闭幕时间');
            await save.click(); await conflict.getByText(/校对组补充了闭幕时间/).waitFor();
            await savePeer('校对组再次更新');
            const keep = page.getByRole('button',{name:'保存我的修改'});
            await keep.click(); await conflict.getByText(/校对组再次更新/).waitFor();
            await keep.click(); await conflict.waitFor({state:'detached'});
            assert.equal(photos[0].description,'合影摄于闭幕之后');
            assert.equal(edits.at(-1).expectedMetadata.description,'校对组再次更新');
          } finally { await peer.close(); }
        }
        if (kind === 'video') {
          const recommend = page.getByRole('button', { name: '人工推荐', exact: true });
          await recommend.click();
          await page.getByRole('button', { name: '人工推荐', pressed: true }).waitFor();
          await page.locator('.viewer-topbar-chip').filter({hasText:/^推荐$/}).waitFor();
          assert.deepEqual(edits.at(-1), { id:12, recommend:true });
          assert.equal(await page.locator('.detail-photo-item[data-photo-id="12"] .detail-photo-chip--floating').textContent(), '推荐');
          await page.getByRole('button', { name: '展开', exact: true }).click(); await measure();
          await page.getByRole('button', { name: /0:02.*0:04/ }).click();
          await page.waitForFunction(() => document.querySelector('.viewer-slide.is-active video')?.currentTime >= 1.9);
          await media.evaluate(video => video.pause());
        }
        if (artifactDir) await page.screenshot({ path: path.join(artifactDir, `${kind}-${width}-${height}-${zoom}.png`), animations: 'disabled' });
        await page.getByRole('button', { name: '隐藏信息', exact: true }).click(); await measure();
        assert.equal(await page.getByRole('button', { name: '编辑信息', exact: true }).count(), 0);
        const infoButton = page.getByRole('button', { name: '显示信息', exact: true });
        assert.ok(await infoButton.evaluate(el => document.querySelector('.viewer-dock-actions').contains(el)), 'Info control belongs to the bottom toolbar');
        await infoButton.click();
        await page.locator('.viewer-edit-textarea').waitFor(); await measure();
        assert.ok(await editor.evaluate(el => document.querySelector('.viewer-details-panel').contains(el)), 'Editable fields remain inside details');
        assert.equal(await page.getByRole('dialog').count(), 1, 'Editing must not open another dialog');
        await page.getByRole('button', { name: '隐藏信息', exact: true }).click();
        await page.getByRole('button', { name: '显示信息', exact: true }).click(); await measure();
        if (kind !== 'video') {
          const checkRetry = width === 1440 && zoom === 1;
          const tonePanel = page.locator('.viewer-tone-panel');
          const toneAlert = tonePanel.getByRole('alert');
          const retryPreview = page.getByRole('button', { name: '重试预览' });
          pixelFailureStatus = checkRetry ? 503 : 0;
          await page.getByTitle('调色', { exact: true }).click(); await tonePanel.waitFor();
          if (checkRetry) {
            await toneAlert.waitFor();
            assert.equal(await toneAlert.innerText(), '无法读取照片像素');
            await page.getByText('正在加载调色预览…', { exact: true }).waitFor({ state: 'hidden' });
            assert.equal(await page.getByText('正在读取原画质图片').count(), 0);
            assert.ok(await retryPreview.isVisible());

            pixelFailureStatus = 403;
            await retryPreview.click();
            await toneAlert.getByText('无权读取照片像素', { exact: true }).waitFor();
            pixelFailureStatus = 0;
            await retryPreview.click();
          }
          const canvas = page.locator('.viewer-slide.is-active canvas.viewer-adjusted-canvas');
          await canvas.waitFor({ state: 'visible' }); await measure(canvas);
          await toneAlert.waitFor({ state: 'hidden' });
          await retryPreview.waitFor({ state: 'hidden' });
          const titleBefore = await page.locator('.viewer-topbar-title').innerText();
          await page.getByRole('slider', { name: /曝光/ }).focus(); await page.keyboard.press('ArrowRight');
          assert.equal(await page.locator('.viewer-topbar-title').innerText(), titleBefore, 'Slider keys must not change the selected photo');
          await page.locator('.viewer-tone-panel').getByRole('button', { name: '关闭调色' }).click(); await measure();
        } else {
          await media.focus(); await page.keyboard.press('ArrowRight');
          assert.match(await page.locator('.viewer-topbar-title').innerText(), /视频/, 'Native video keys must not advance the album');
          // The info panel moves the player vertically on phones and horizontally on desktop.
          // A drag at the old coordinates is a legitimate swipe on the album background.
          const scrub = await media.evaluate(async video => {
            const layout = video.closest('.viewer-wrap');
            await Promise.all(layout.getAnimations().map(animation => animation.finished));
            const rect = video.getBoundingClientRect();
            const y = rect.bottom - 20, from = rect.left + rect.width * 0.2, to = rect.left + rect.width * 0.8;
            if (![from, to].every(x => document.elementFromPoint(x, y) === video)) {
              throw Error('Video controls must be reachable after opening the info panel');
            }
            return { from, to, y };
          });
          await page.mouse.move(scrub.from, scrub.y); await page.mouse.down();
          await page.mouse.move(scrub.to, scrub.y); await page.mouse.up();
          assert.match(await page.locator('.viewer-topbar-title').innerText(), /视频/, 'Scrubbing must not trigger album swipes');
          if (largeAlbum) {
            const player = await media.elementHandle();
            await player.evaluate(video => { video.muted = true; return video.play(); });
            await page.getByRole('button', { name: '下一张', exact: true }).click();
            await page.waitForFunction(() => new URL(location.href).searchParams.get('photoId') === '13');
            await page.locator('.viewer-slide.is-active img').evaluate(image => image.decode());
            assert.equal(await player.evaluate(video => video.paused && !video.isConnected), true, 'Leaving the clip stops offscreen playback');
            assert.equal(await page.locator('.viewer-carousel video').count(), 0);
            await page.getByRole('button', { name: '上一张', exact: true }).click();
            await page.waitForFunction(() => new URL(location.href).searchParams.get('photoId') === '12');
            await player.dispose();
          }
        }
        await page.locator('.viewer-topbar-close').focus(); await page.keyboard.press('Shift+Tab');
        assert.ok(await page.evaluate(() => document.querySelector('.viewer-overlay').contains(document.activeElement)), 'Keyboard focus stays in the viewer');
        if (kind !== 'video') {
          const leave = async accept => {
            const confirmation = page.waitForEvent('dialog').then(async dialog => {
              const type = dialog.type(), message = dialog.message();
              if (accept) await dialog.accept();
              else await dialog.dismiss();
              assert.equal(type, 'confirm');
              assert.match(message, /尚未保存的照片修改/);
            });
            await Promise.all([page.keyboard.press('Escape'), confirmation]);
          };
          if (width === 1440 && zoom === 1 && kind === 'landscape') {
            const photoUrl = page.url();
            // Repeat Escape after the cancelled Back, before history.go restores the photo entry.
            await page.evaluate(() => window.addEventListener('popstate', () => {
              document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            }, { once: true }));
            await leave(false);
            await page.waitForFunction(url => location.href === url, photoUrl);
            assert.ok(await page.locator('.viewer-overlay').isVisible());
          }
          await leave(true);
        } else await page.keyboard.press('Escape');
        await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
        if (width === 1440 && zoom === 1 && kind === 'landscape') {
          let releaseAnalysis;
          pendingAnalysis = new Promise(resolve => { releaseAnalysis = resolve; });
          Object.assign(photos[0], { description: '', tags: [], aiStatus: 'pending', tagsSource: null, descriptionSource: null });
          await page.goto(base + '/?projectId=9001&photoId=11');
          await editor.fill('编辑正在核对的图注');
          Object.assign(photos[0], { description: '稍后返回的 AI 图注', tags: ['新分析标签'], aiStatus: 'done', tagsSource: 'ai', descriptionSource: 'ai' });
          releaseAnalysis();
          await page.getByRole('button', { name: '移除标签 新分析标签' }).waitFor();
          assert.equal(await editor.inputValue(), '编辑正在核对的图注', 'Analysis only refreshes fields the editor has not changed');
          await page.getByRole('button', { name: '保存', exact: true }).click();
          await page.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'detached' });
          assert.deepEqual(edits.at(-1), { id: 11, description: '编辑正在核对的图注', expectedMetadata:{description:''} });
          assert.match(await page.locator('label[for="viewer-tag-input"]').innerText(), /AI 生成/);
          pendingAnalysis = null;
          photos[0].photographerId = 8;
          const savedFilename = photos[0].originalFilename, savedTitle = photos[0].title;
          photos[0].originalFilename = null;
          await page.goto(base + '/?projectId=9001&photoId=11');
          await page.locator('.viewer-overlay.is-open').waitFor();
          assert.equal(await page.locator('.viewer-sidebar-head strong').innerText(), savedTitle, 'Historical records without a filename retain their title');
          assert.equal(await page.locator('.viewer-edit-panel').count(), 0, 'Other uploaders retain read-only details');
          assert.equal(await page.locator('.viewer-dock-btn--info').count(), 1, 'Read-only users can still toggle information');
          photos[0].title = '';
          await page.goto(base + '/?projectId=9001&photoId=11'); await page.locator('.viewer-overlay.is-open').waitFor();
          assert.equal(await page.locator('.viewer-sidebar-head strong').innerText(), '未命名', 'Never invent a filename for unrecorded history');
          await page.keyboard.press('Escape'); await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
          photos[0].photographerId = 7;
          photos[0].originalFilename = savedFilename; photos[0].title = savedTitle;
        }
        if (zoom === 1 && width >= 390) {
          const mediaReads = [];
          page.on('request', req => mediaReads.push(new URL(req.url()).pathname));
          await page.goto(base);
          await page.locator('.album-desktop').waitFor();
          const search = page.getByRole('textbox', { name: '用自然语言搜索项目、照片、人物或场景', exact: true });
          await search.fill(kind === 'video' ? '校园活动' : 'ai+'); await page.keyboard.press('Enter');
          if (kind === 'video') {
            const openVideo = page.getByTitle('点击预览视频', { exact: true });
            await openVideo.waitFor({ timeout: 3000 });
            assert.ok(!mediaReads.includes('/api/image/camera-original.mov'), 'A video result must not load the original file as a poster');
            await page.getByText('视频原话 · 00:02 · 明天是校园活动开放日', { exact: true }).first().waitFor();
            await openVideo.click();
            const player = page.getByRole('dialog', { name: '视频预览', exact: true }).locator('video[controls]');
            await page.waitForFunction(() => {
              const player = document.querySelector('[role="dialog"] video[controls]');
              return player && player.paused && Math.abs(player.currentTime - 2.85) < 0.02;
            });
            await player.evaluate(async video => { video.muted = true; await video.play(); window.searchPreviewPlayer = video; });
            assert.match(await player.evaluate(video => video.currentSrc), /video\.webm\?search-player$/);
            if (artifactDir) await page.screenshot({ path: path.join(artifactDir, `global-video-${width}.png`), animations: 'disabled' });
          } else {
            await page.getByTitle('点击预览大图', { exact: true }).click();
            const dialog = page.getByRole('dialog', { name: '照片预览', exact: true });
            await dialog.waitFor();
            assert.equal(await dialog.locator('.viewer-topbar').count(), 0, 'Single-photo preview has no top toolbar');
            assert.ok(await dialog.getByRole('toolbar', { name: '媒体操作' }).getByRole('button', { name: '关闭预览' }).isVisible());
            const info = page.getByRole('button', { name: '显示信息', exact: true }); if (await info.count()) await info.click();
            assert.equal(await page.locator('.viewer-sidebar-head strong').innerText(), photos.find(photo => photo.id === (kind === 'portrait' ? 13 : 11)).originalFilename);
            const searchPhoto = photos.find(photo => photo.id === (kind === 'portrait' ? 13 : 11));
            const sourceText = { ai: 'AI 生成', editor: '人工编辑' };
            const expectedSources = [[searchPhoto.description, '图注', searchPhoto.descriptionSource], [searchPhoto.tags.length, '标签', searchPhoto.tagsSource]]
              .filter(([present, , source]) => present && sourceText[source]).map(([, field, source]) => field + ' · ' + sourceText[source]);
            assert.deepEqual(await page.locator('.viewer-metadata-source').allInnerTexts(), expectedSources);
            const previewImage = page.locator('.viewer-slide.is-active img');
            await previewImage.evaluate(image => image.decode()); await measure();
            const ocr = page.locator('details').filter({ has: page.getByText('图中文字 · AI 识别', { exact: true }) });
            assert.equal(await ocr.getAttribute('open'), '', 'Matching OCR text opens in the search preview');
            assert.deepEqual(await ocr.locator('mark').allTextContents(), ['AI+']);
            assert.equal(await ocr.locator('p').innerText(), ocrOf(photos[kind === 'portrait' ? 2 : 0]));
            assert.ok(!mediaReads.includes('/api/image/full-' + kind + '.jpg'), 'Keep full resolution on demand');
            const originalButton = page.getByRole('button', { name: '原图', exact: true });
            const imageBox = await previewImage.boundingBox(), originalBox = await originalButton.boundingBox();
            assert.ok(originalBox.y >= imageBox.y + imageBox.height - 1, 'The on-demand original is below the photo');
            if (width === 1440 && kind === 'landscape') {
              await page.route('**/api/image/full-landscape.jpg', route => route.fulfill({
                status: 503, headers: { 'Cache-Control': 'no-store' }, body: '',
              }), { times: 1 });
              await originalButton.click();
              await page.getByRole('status').filter({ hasText: '已切回缩略图' }).waitFor();
              await previewImage.evaluate(image => image.decode());
              assert.doesNotMatch(await previewImage.getAttribute('src'), /full-/);
              assert.equal(mediaReads.filter(path => path === '/api/image/full-landscape.jpg').length, 1);
            }
            await originalButton.click();
            await previewImage.evaluate(image => image.decode());
            assert.match(await previewImage.getAttribute('src'), /full-/);
            await page.getByRole('button', { name: '缩略图', exact: true }).click();
            await previewImage.evaluate(image => image.decode());
            assert.doesNotMatch(await previewImage.getAttribute('src'), /full-/);
            if (artifactDir) await page.screenshot({ path: path.join(artifactDir, `global-${kind}-${width}.png`), animations: 'disabled' });
          }
          await page.keyboard.press('Escape'); await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
          if (kind === 'video') assert.equal(await page.evaluate(() => window.searchPreviewPlayer.paused && !window.searchPreviewPlayer.isConnected), true);
        }
        if (largeAlbum) {
          const pending = Array.from({ length: 12 }, (_, i) => ({
            ...photos[0], id: 9100 + i, description: '', tags: [], aiStatus: 'pending',
          }));
          photos.push(...pending);
          await page.addInitScript(records => {
            const original = window.fetch;
            window.pendingPhotoReads = [];
            window.fetch = (url, options) => {
              const id = Number(new URL(url, location.href).pathname.match(/^\/api\/photos\/(\d+)$/)?.[1]);
              const record = records.find(photo => photo.id === id);
              if (!record) return original(url, options);
              return new Promise(resolve => window.pendingPhotoReads.push({
                signal: options.signal, release: () => resolve(Response.json(record)),
              }));
            };
          }, pending);
          await page.goto(base + '/?projectId=9001');
          await page.waitForFunction(() => window.pendingPhotoReads.length > 0);
          await page.waitForTimeout(200);
          const active = await page.evaluate(() => window.pendingPhotoReads.length);
          await page.getByRole('button', { name: '返回上一页', exact: true }).first().click();
          await page.locator('.album-desktop').waitFor();
          const cancelled = await page.evaluate(() => {
            const reads = window.pendingPhotoReads;
            reads.forEach(read => read.release());
            return reads.every(read => read.signal?.aborted);
          });
          assert.ok(cancelled, `Leaving the album did not abort all ${active} active reads`);
          assert.ok(active <= 4, `12 unfinished photos triggered ${active} simultaneous reads`);
          await page.waitForTimeout(2100);
          assert.equal(await page.evaluate(() => window.pendingPhotoReads.length), active, 'Late results cannot restart polling after leaving');
        }
        assert.deepEqual(errors, []);
        results.push({ ...scenario, effectiveZoom: await page.evaluate(() => Number(getComputedStyle(document.documentElement).zoom)), noObstruction: true });
      } finally { await context.close(); }
    }
    if (artifactDir) fs.writeFileSync(path.join(artifactDir, 'results.json'), JSON.stringify(detailsOnly
      ? { passed: true, scenarios: results, expandedDetailsReachable: true, noStorageWrites: true }
      : { passed: true, scenarios: results, globalPhotoPreviewChecked: true, editAndToneChecked: true, inlineEdits: true, permissionFailureRetainsDraft: true, otherUploadsReadOnly: true, noStorageWrites: true }, null, 2));
    console.log(JSON.stringify(results));
  } finally { await close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
