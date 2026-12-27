const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict'), { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright'), sharp = runtime('sharp');
const { fixtureArtifacts, fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const dist = fixtureDist('MAMAGE_IMPORT_QA_DIST');
const artifacts = fixtureArtifacts('import-recovery');
const html = '<html><head><title>502 Bad Gateway</title></head><body>nginx/1.28.2</body></html>';

(async () => {
  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#769888' } }).jpeg().toBuffer();
  const { base, browser, close } = await openOfflineWeb(chromium, dist);
  const cases = [];
  try {
    for (const width of [1440, 390, 320]) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: 900 } });
      const state = { list: 'failure', active: false, jobFailure: false, updatesFailure: false, listReads: 0, jobReads: 0, terminalReads: 0, delivered: 0, writes: [] };
      const errors = [];
      try {
        await context.addInitScript(() => {
          localStorage.setItem('mamage_jwt_token', 'isolated-import-recovery-fixture');
          // pollWhileVisible registers its refresh callback for visibility changes.
          // Only speed up those callbacks: requests also have a 15s deadline.
          const refreshes = new WeakSet();
          const listen = document.addEventListener.bind(document);
          document.addEventListener = (type, listener, options) => {
            if (type === 'visibilitychange' && typeof listener === 'function') refreshes.add(listener);
            return listen(type, listener, options);
          };
          const timeout = window.setTimeout.bind(window);
          window.setTimeout = (fn, ms, ...args) => timeout(fn, refreshes.has(fn) ? 150 : ms, ...args);
        });
        await context.route('**/api/**', async route => {
          const req = route.request(), p = new URL(req.url()).pathname;
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: image });
          if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
            state.writes.push(p);
            if (p === '/api/external-imports/jobs/100/resume') {
              // A response slower than one accelerated poll must still reach the UI.
              await new Promise(resolve => setTimeout(resolve, 250));
              return route.fulfill({ status: 403, json: { error: '没有继续转存权限' } });
            }
            // Existing rendered analytics are unrelated to the test.
            if (/\/rendered$/.test(p)) return route.fulfill({ json: { ok: true } });
            return route.abort();
          }
          let data = {};
          const photo = { id: 1001, projectId: 76, type: 'normal', url: '/api/image/fixture.jpg', thumbUrl: '/api/image/fixture.jpg', title: '已上传照片', aiStatus: 'done' };
          if (p === '/api/users/me') data = { id: 7, role: 'admin', activeUnitId: 1, metadataEditScope: 'unit', permissions: ['projects.view', 'photos.view', 'upload.photo'] };
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '验收部门', role: 'manager' }] };
          else if (p === '/api/projects/76') data = { id: 76, name: '网关恢复验收', images: [photo], photos: [photo], count: 1, adminId: 7, unitId: 1 };
          else if (p === '/api/photos') data = { list: [photo], total: 1 };
          else if (p === '/api/external-imports/jobs') {
            state.listReads++;
            if (state.list === 'failure') return route.fulfill({ status: 502, contentType: 'text/html', body: html });
            data = { sources: [], jobs: state.raw ? [{ id: 101, status:'completed' }] : state.active ? [{ id: 100, status: 'completed_with_errors' }] : [] };
          } else if (p === '/api/external-imports/jobs/101') {
            state.terminalReads++;
            data = { id:101, projectId:76, status:'completed', scanStatus:'completed', sourceTitle:'运动会闭幕式',
              discoveredCount:5, counts:{ done:2, skipped:3 }, ...(state.legacy ? {} : {existingPhotoCount:1}),
              issues:[{ id:3, filename:'闭幕式合影.CR3', errorCode:'UNSUPPORTED_RAW' }] };
          } else if (p === '/api/external-imports/jobs/101/updates') {
            const after = Number(new URL(req.url()).searchParams.get('afterPhotoId')) || 1001;
            const count = Math.max(0, Math.min(100, 1303 - after));
            const photos = Array.from({ length:count }, (_, i) => ({ ...photo, id:after+i+1, title:'转存照片 ' + (after+i+1) }));
            data = {photos,sections:[],hasMore:after+count<1303};
            state.delivered = Math.max(state.delivered,after+count);
          } else if (p === '/api/external-imports/jobs/101/issues') {
            data = { issues:[{ id:3, filename:'闭幕式合影.CR3', errorCode:'UNSUPPORTED_RAW' },
              { id:4, filename:'颁奖典礼.NEF', errorCode:'UNSUPPORTED_RAW' }], hasMore:false };
          } else if (p === '/api/external-imports/jobs/100') {
            state.jobReads++;
            if (state.jobFailure) return route.fulfill({ status: 503, contentType: 'text/html', body: html });
            data = { id: 100, projectId: 76, status: 'completed_with_errors', discoveredCount: 10, counts: { done: 9, failed: 1 }, canControl: true };
          } else if (p === '/api/external-imports/jobs/100/updates') {
            if (state.updatesFailure) return route.fulfill({ status: 504, contentType: 'text/html', body: html });
            data = { photos: [], sections: [], hasMore: false };
          }
          return route.fulfill({ json: data });
        });
        const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
        await page.goto(base + '/?projectId=76');
        const photos = page.locator('.detail-photo-item'), alert = page.locator('.external-import-status-error');
        await photos.first().waitFor(); await alert.waitFor();
        if (artifacts) await page.screenshot({ path: path.join(artifacts, `unavailable-${width}.png`) });
        assert.doesNotMatch(await alert.innerText(), /<html|nginx|Bad Gateway/);
        assert.match(await alert.innerText(), /自动重试/);
        const before = state.listReads; state.list = 'success';
        await alert.waitFor({ state: 'detached', timeout: 6000 });
        assert.ok(state.listReads > before); assert.equal(await photos.count(), 1);
        state.active = true;
        const banner = page.locator('.external-import-banner'); await banner.waitFor();
        state.jobFailure = true; await alert.waitFor();
        assert.equal(await photos.count(), 1); assert.equal(await banner.count(), 1);
        state.jobFailure = false; await alert.waitFor({ state: 'detached', timeout: 6000 });
        state.updatesFailure = true; await alert.waitFor();
        // Successful list polls must not clear a still-failing job updates request.
        await page.waitForTimeout(350); assert.equal(await alert.count(), 1);
        state.updatesFailure = false; await alert.waitFor({ state: 'detached', timeout: 6000 });
        await page.getByRole('button', { name: '继续转存', exact: true }).click();
        await page.getByText('没有继续转存权限', { exact: true }).waitFor();
        const readCount = state.jobReads;
        await page.waitForFunction(() => document.querySelector('.external-import-banner') !== null);
        await page.waitForTimeout(350);
        assert.ok(state.jobReads > readCount);
        assert.equal(await alert.innerText(), '没有继续转存权限', 'Background success must not erase a failed user action');
        assert.equal(state.writes.filter(p => p.endsWith('/resume')).length, 1, 'Never retry a control action');
        assert.ok(state.writes.every(p => p.endsWith('/resume') || /\/rendered$/.test(p)));
        assert.equal(await photos.count(), 1); assert.deepEqual(errors, []);
        if (artifacts) await page.screenshot({ path: path.join(artifacts, `recovered-${width}.png`) });
        state.raw = true;
        const counts = banner.locator('.external-import-banner-counts');
        await banner.getByText('运动会闭幕式',{exact:true}).waitFor();
        assert.match(await counts.innerText(), /已有 1.*跳过 2/);
        await banner.getByRole('button',{name:'查看详情'}).click();
        await banner.getByText('颁奖典礼.NEF · RAW 暂不支持，已跳过',{exact:true}).waitFor();
        assert.equal(await banner.getByRole('button',{name:'继续转存'}).count(),0);
        if (artifacts) await banner.screenshot({path:path.join(artifacts,`skipped-${width}.png`)});
        const remaining = page.getByRole('button',{name:/加载更多照片.*303/});
        await remaining.waitFor();
        assert.match(await remaining.innerText(), /303/,'the album includes all imported pages');
        assert.equal(state.delivered,1303,'terminal progress drains every page including the fourth');
        const terminalReads = state.terminalReads;
        const listReads = state.listReads;
        await page.waitForTimeout(550);
        assert.ok(state.listReads > listReads);
        assert.equal(state.terminalReads,terminalReads,'settled jobs do not repeat detail or update reads');
        await page.evaluate(() => {
          Object.defineProperty(document,'hidden',{value:true,configurable:true});
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.waitForTimeout(200);
        const hiddenReads = state.listReads;
        await page.waitForTimeout(350);
        assert.equal(state.listReads,hiddenReads,'hidden album tabs pause import discovery');
        await page.evaluate(() => {
          delete document.hidden;
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.waitForTimeout(350);
        assert.ok(state.listReads > hiddenReads);
        await banner.getByRole('button',{name:'收起状态'}).click();
        const restore = page.getByRole('button',{name:'查看上次转存'});
        await restore.waitFor();
        await page.reload();
        await restore.waitFor();
        await restore.click();
        await banner.getByRole('button',{name:'查看详情'}).waitFor();
        state.legacy = true;
        await page.reload();
        await page.waitForFunction(() => /跳过 3/.test(document.querySelector('.external-import-banner-counts')?.textContent));
        assert.doesNotMatch(await counts.innerText(), /已有/);
        cases.push({ width, noHtml: true, listRecovery: true, jobRecovery: true, updatesRecovery: true, actionErrorRetained: true, photosRetained: true, terminalPagesDrained: true, restoredSummary: true });
      } finally { await context.close(); }
    }
    if (artifacts) fs.writeFileSync(path.join(artifacts, 'results.json'), JSON.stringify({ passed: true, cases }, null, 2));
    console.log(JSON.stringify({ passed: true, cases }));
  } finally { await close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
