const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const serverRequire = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = serverRequire('playwright');
const sharp = serverRequire('sharp');
const { fixtureArtifacts, fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const dist = fixtureDist('MAMAGE_SEARCH_QA_DIST');
const artifactDir = fixtureArtifacts('scoped-search');

async function main() {
  const image = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#becfc4' } }).jpeg().toBuffer();
  const { base, browser, close } = await openOfflineWeb(chromium, dist);
  const results = [];
  try {
    for (const style of ['glass', 'classic']) for (const width of [1440, 390]) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: 900 } });
      await context.addInitScript(style => {
        localStorage.setItem('mamage_jwt_token', 'isolated-fixture');
        localStorage.setItem('mamage-folder-style:v1:7', style);
      }, style);
      const actor = { id: 7, role: 'admin', name: '检索验收', activeUnitId: 1,
        permissions: ['photos.view', 'projects.view', 'upload.photo'] };
      const photos = [11, 12, 13, 14].map((id, index) => ({ id, projectId: index === 1 ? 9002 : index === 2 ? 9003 : 9001,
        projectName: index === 1 ? '开幕相册' : index === 2 ? '其他相册' : '活动相册', title: `照片${id}`, type: 'normal',
        url: `${id === 14 ? base : ''}/api/image/${id}/DSC001.jpg`, tags: [], aiStatus: 'done', photographerId: 7 }));
      const albums = [9001, 9002, 9003].map(id => ({ id, name: photos.find(photo => photo.projectId === id).projectName,
        images: photos.filter(photo => photo.projectId === id), unitId: 1, adminId: 7, count: 2, createdAt: '2026-10-16T00:00:00Z' }));
      const groups = [{ id: 'events', name: '活动', kind: 'manual', parentId: null, projectIds: [9001] },
        { id: 'opening', name: '开幕', kind: 'manual', parentId: 'events', projectIds: [9002] },
        { id: 'outside', name: '其他', kind: 'manual', parentId: null, projectIds: [9003] },
        { id: 'smart', name: '年度活动', kind: 'smart', rule: { text:'活动' }, projectIds:[] },
        { id: 'empty', name: '空文件夹', kind: 'manual', parentId: null, projectIds: [] }];
      const desktop = { albums, groups, scope: { userId: 7, organizationId: 2, unitId: 1 }, preferences: { pins: [], recentItems: [], colors: {}, dismissed: [] },
        canOrganize: false, canDeleteFolders: false, workspaceRevision: 1, userRevision: 1 };
      const requests = [], errors = [];
      let writes = 0, releaseSlow, interruptNextPage = true, interruptAlbumPage = true, failAlbumRead = false, pendingAnalysis = true;
      let galleryReads = 0;
      await context.route('**/api/**', async route => {
        const req = route.request(), url = new URL(req.url()), p = url.pathname;
        if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: image });
        if (req.method() !== 'GET') writes++;
        let data = {};
        if (p === '/api/photos/search') {
          const params = Object.fromEntries(url.searchParams);
          requests.push({ ...params, unitHeader: req.headers()['x-mamage-unit-id'] });
          if (params.q === '慢查询') await new Promise(resolve => { releaseSlow = resolve; });
          const progressQuery = params.q === '待分析横幅' && Boolean(params.projectId);
          const wrongScope = params.q === '范围异常';
          const selected = wrongScope ? [photos[2]] : progressQuery && pendingAnalysis ? [] : params.projectId ? photos.filter(photo => photo.projectId === Number(params.projectId))
            : params.folderId === 'smart' ? [photos[0]] : params.folderId === 'empty' ? [] : params.folderId === 'opening' ? [photos[1]]
              : params.folderId === 'events' ? [photos[0], photos[1], photos[3]] : photos;
          const page = Number(params.page || 1), batchSize = params.projectId ? 1 : 2;
          if (params.folderId === 'events' && page === 2 && interruptNextPage) {
            interruptNextPage = false;
            return route.fulfill({contentType:'application/x-ndjson',body:'{"type":"error"}\n'});
          }
          const list = (page === 1 ? selected.slice(0, batchSize) : selected.slice(batchSize))
            .map((photo, index) => ({ ...photo, matchEvidence: index === 1
              ? { source: 'ocr', text: '发言', excerpt: '青年代表发言交流会' }
              : { source: 'visual', person: '甲老师', text: '发言' } }));
          const search = { aiUsed: true, chips: ['人物：甲老师', '内容：发言'], scope: { type: params.folderId ? 'folder' : params.projectId ? 'album' : 'workspace', id: params.folderId || params.projectId } };
          if (progressQuery) { search.chips = ['内容：横幅']; search.aiUsed = false; }
          if (progressQuery && pendingAnalysis) search.analysisProgress = {visiblePhotos:4, pendingPhotos:2};
          if (params.q === '等待核验') search.visual = {pending:1, uncertain:0, retryAfterMs:1000};
          if (wrongScope) search.scope = { type: 'workspace' };
          if (params.projectId && page === 2 && interruptAlbumPage) {
            interruptAlbumPage = false;
            const partial = { ...list[0], id: 19, description: '中断前的临时结果' };
            return route.fulfill({ contentType: 'application/x-ndjson', body: [
              { type: 'results', data: { list: [partial], search } }, { type: 'error' },
            ].map(event => JSON.stringify(event)).join('\n') + '\n' });
          }
          const metadata = { page, total: selected.length, hasMore: page === 1 && selected.length > batchSize, search };
          return route.fulfill({ contentType: 'application/x-ndjson', body: [
            { type: 'status', phase: 'understanding' }, { type: 'results', data: { list, search, total: null } },
            { type: 'complete', data: metadata },
          ].map(frame => JSON.stringify(frame) + '\n').join('') });
        }
        if (p === '/api/users/me') data = actor;
        else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '检索测试小组', role: 'editor' }] };
        else if (p === '/api/album-desktop') data = desktop;
        else if (p === '/api/projects/list') data = { list: albums, total: 3, hasMore: false };
        else if (p === '/api/projects') data = albums;
        else if (p === '/api/projects/import-status') data = { statuses: {} };
        else if (p === '/api/projects/9001') {
          galleryReads++;
          if (failAlbumRead) return route.fulfill({ status: 503, json: { message: '模拟相册读取失败' } });
          data = { ...albums[0], images:[null,photos[0].url,photos[3].url], photo_ids:[999,11,14], photos:[photos[3],photos[0]] };
        }
        else if (/^\/api\/projects\/\d+$/.test(p)) data = albums.find(album => album.id === Number(p.split('/').at(-1))) || {};
        else if (/^\/api\/photos\/\d+$/.test(p)) data = photos.find(photo => photo.id === Number(p.split('/').at(-1))) || {};
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
      });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      const waitRequest = async (index, predicate) => {
        for (let i = 0; i < 100; i++) {
          if (requests.slice(index).some(predicate)) return requests.slice(index).find(predicate);
          await page.waitForTimeout(25);
        }
        throw Error(`Missing scoped request: ${JSON.stringify(requests.slice(index))}`);
      };
      await page.goto(base, { waitUntil: 'domcontentloaded' });
      await page.locator('.album-desktop').waitFor();
      const openFolder = async name => {
        if (style === 'classic') await page.getByRole('button', { name: `浏览文件夹 ${name}`, exact: true }).first().click();
        else if (name === '活动') await page.getByRole('button', { name: '进入子目录 活动', exact: true }).click();
        else await page.getByRole('button', { name: `打开文件夹 ${name}`, exact: true }).first().click();
      };
      await openFolder('活动');
      const top = page.getByRole('textbox', { name: '当前文件夹内智能检索', exact: true });
      await top.fill('甲老师发言');
      await top.press('Enter');
      const first = await waitRequest(0, request => request.folderId === 'events');
      assert.equal(first.smart, '1'); assert.equal(first.stream, '1'); assert.equal(first.projectId, undefined); assert.equal(first.unitHeader, '1');
      await page.locator('.scoped-search-grid article').nth(1).waitFor();
      assert.ok(await page.locator('.scoped-search-grid article').first()
        .getByRole('button', { name: '打开照片 照片11', exact: true }).getAttribute('aria-describedby'));
      assert.equal(await page.locator('.scoped-search-grid article .search-match-evidence').first().innerText(),'画面核验 · 甲老师 · 发言');
      const ocrEvidence = page.locator('.scoped-search-grid article .search-match-evidence').nth(1);
      assert.equal(await ocrEvidence.innerText(), '图中文字 · 青年代表发言交流会');
      assert.equal(await ocrEvidence.locator('mark').allTextContents().then(values => values.join('')), '发言');
      await page.getByRole('button', { name: '加载更多', exact: true }).click();
      await page.locator('.scoped-search').getByRole('alert').waitFor();
      assert.equal(await page.locator('.scoped-search-grid article').count(),2);
      await page.getByRole('button',{name:'重试',exact:true}).click();
      await page.locator('.scoped-search-grid article').nth(2).waitFor();
      assert.deepEqual(requests.filter(r=>r.folderId==='events').map(r=>r.page), ['1','2','2']);
      assert.ok(requests.some(request => request.folderId === 'events' && request.page === '2'));
      assert.equal(await page.locator('.scoped-search-grid article').count(), 3);
      assert.ok(await page.locator('.scoped-search').innerText().then(text => text.includes('本文件夹及子文件夹')));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.locator('.scoped-search[aria-busy="false"]').waitFor();
      assert.equal(await page.getByText('检索完成 · 已显示 3 张', {exact:true}).count(), 0);
      assert.equal(await page.getByRole('textbox', { name: '当前文件夹内智能检索', exact: true }).count(), 1);
      if (artifactDir) await page.screenshot({ animations:'disabled', path: path.join(artifactDir, `folder-${style}-${width}.png`) });

      await page.getByRole('button', { name: '打开照片 照片11', exact: true }).click();
      await page.locator('.viewer-topbar-close').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('projectId'), '9001');
      await page.locator('.viewer-topbar-close').click();
      for (const id of [11,14]) {
        const thumb = page.locator(`.detail-photo-item[data-photo-id="${id}"] img.detail-photo-img`).first();
        await thumb.waitFor();
        assert.equal(new URL(await thumb.getAttribute('src'),base).pathname,`/api/image/${id}/DSC001.jpg`);
      }
      const beforeAlbum = requests.length;
      const albumInput = page.getByRole('textbox', { name: '当前相册内智能检索', exact: true });
      await albumInput.fill('甲老师发言'); await albumInput.press('Enter');
      const albumRequest = await waitRequest(beforeAlbum, request => request.projectId === '9001');
      assert.equal(albumRequest.smart, '1'); assert.equal(albumRequest.folderId, undefined);
      await page.getByText('当前相册内检索', { exact: true }).waitFor();
      const albumSummary = page.getByRole('region', { name: '当前相册内检索' });
      assert.equal(await albumSummary.getByRole('textbox').count(), 0);
      assert.equal(await page.locator('.mamage-search-clear:visible').count(), 1);
      assert.equal(await page.locator('.detail-photo-item .search-match-evidence').first().textContent(),'画面核验 · 甲老师 · 发言');
      assert.ok(await page.locator('.detail-photo-item .search-match-evidence').first().isVisible(), 'The reason for a match is visible on the photo');
      const albumPhoto = page.locator('.detail-photo-item').first().getByRole('button', {name:/打开照片/});
      const describedBy = await albumPhoto.getAttribute('aria-describedby');
      assert.ok(describedBy && await page.evaluate(ids => ids.split(/\s+/).some(id => document.getElementById(id)?.textContent.includes('发言')), describedBy));
      await page.getByRole('button', { name: '加载更多检索结果', exact: true }).click();
      await waitRequest(beforeAlbum, request => request.projectId === '9001' && request.page === '2');
      const albumFailure = albumSummary.getByRole('alert');
      await albumFailure.waitFor();
      assert.equal(await page.locator('.detail-photo-item').count(), 2);
      await albumFailure.getByRole('button', {name:'重试'}).click();
      await albumFailure.waitFor({state:'hidden'});
      await page.waitForFunction(() => document.querySelectorAll('.detail-photo-item').length === 2);
      assert.deepEqual(requests.slice(beforeAlbum).filter(request => request.projectId === '9001').map(request => request.page), ['1','2','2']);
      assert.equal(albumRequest.pageSize, '200');
      assert.equal(albumRequest.unitHeader, '1');
      assert.equal(new URL(page.url()).searchParams.get('projectId'), '9001');
      if (artifactDir) await page.screenshot({ animations:'disabled', path: path.join(artifactDir, `album-${style}-${width}.png`) });
      await albumPhoto.focus();
      await albumPhoto.press('Enter');
      await page.waitForURL(url => url.searchParams.get('photoId') === '11');
      await page.goBack();
      await page.waitForURL(url => !url.searchParams.has('photoId') && url.searchParams.has('q'));
      await albumInput.fill('待分析横幅'); await albumInput.press('Enter');
      await page.getByText('本相册可见的 4 张照片中，有 2 张正在等待或进行画面分析。', {exact:true}).waitFor();
      assert.equal(await page.locator('.detail-photo-item').count(), 0);
      if (artifactDir) await page.screenshot({animations:'disabled', path:path.join(artifactDir, `analysis-${style}-${width}.png`)});
      assert.equal(await albumInput.inputValue(), '待分析横幅');
      pendingAnalysis = false;
      await page.getByRole('button', {name:'重新检索',exact:true}).click();
      await page.locator('.detail-photo-item').first().waitFor();
      assert.equal(await page.getByText(/正在等待或进行画面分析/).count(), 0);
      const inProgress = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === '等待核验');
      await albumInput.fill('等待核验'); await albumInput.press('Enter');
      await inProgress;
      await page.getByText('正在搜索…', { exact: true }).waitFor();
      await page.evaluate(() => localStorage.setItem('mamage_jwt_token', 'next-fixture-session'));
      await page.getByRole('alert').filter({hasText:'登录账号已切换'}).waitFor({timeout:5000});
      assert.equal(await page.locator('.detail-photo-item').count(), 0);
      assert.equal(requests.filter(request => request.q === '等待核验').length, 1);
      const albumUrl = base + '/?folder=events&projectId=9001';
      const wrongScopeStart = requests.length;
      // A scope change revokes the open gallery. Reopen it with a fresh fixture session.
      await page.goto(albumUrl + '&q=' + encodeURIComponent('范围异常'));
      await waitRequest(wrongScopeStart, request => request.q === '范围异常' && request.projectId === '9001');
      await page.getByRole('alert').filter({ hasText: '检索范围已变化或无权访问' }).waitFor();
      assert.equal(await page.locator('.detail-photo-item').count(), 0,
        'A response explicitly scoped to the workspace cannot populate an album search');

      // Clearing search restores the complete gallery already loaded for this session.
      await page.goto(albumUrl);
      const galleryItems = page.locator('.detail-photo-item');
      const galleryIds = () => galleryItems.evaluateAll(items => items.map(item => item.getAttribute('data-photo-id')));
      await page.waitForFunction(() => document.querySelectorAll('.detail-photo-item').length === 2);
      assert.deepEqual(await galleryIds(), ['11', '14']);
      await albumInput.fill('甲老师发言');
      await albumInput.press('Enter');
      await page.locator('.detail-photo-item .search-match-evidence').first().waitFor();
      assert.deepEqual(await galleryIds(), ['11']);
      const readsBeforeClear = galleryReads;
      const searchesBeforeEnter = requests.length;
      await albumInput.fill('');
      assert.equal(await page.locator('.mamage-search-clear').isVisible(), true, 'An active album filter can still be cleared');
      await albumInput.press('Enter');
      assert.equal(new URL(page.url()).searchParams.get('q'), null, 'Submitting an erased album query clears the active search');
      await albumSummary.waitFor({ state: 'detached' });
      assert.deepEqual(await galleryIds(), ['11', '14']);
      assert.equal(await page.locator('.mamage-search-clear').count(), 0);
      assert.equal(requests.length, searchesBeforeEnter);

      await albumInput.fill('甲老师发言');
      await albumInput.press('Enter');
      await page.locator('.detail-photo-item .search-match-evidence').first().waitFor();
      assert.deepEqual(await galleryIds(), ['11']);
      const searchesBeforeClear = requests.length;
      await page.locator('.mamage-search-clear').click();
      await page.waitForFunction(() => document.querySelectorAll('.detail-photo-item').length === 2);
      assert.deepEqual(await galleryIds(), ['11', '14']);
      assert.equal(await albumSummary.count(), 0);
      assert.equal(galleryReads, readsBeforeClear, 'Clearing search restores the gallery snapshot without making another request');
      assert.equal(requests.length, searchesBeforeClear);

      // Retry a real gallery read failure, independently of the snapshot restore.
      failAlbumRead = true;
      await page.goto(albumUrl);
      const retryGallery = page.getByRole('button', { name: '重试加载相册', exact: true });
      await retryGallery.waitFor();
      assert.equal(await galleryItems.count(), 0);
      const failedReads = galleryReads;
      failAlbumRead = false;
      await retryGallery.click();
      await page.waitForFunction(() => document.querySelectorAll('.detail-photo-item').length === 2);
      assert.deepEqual(await galleryIds(), ['11', '14']);
      assert.equal(galleryReads, failedReads + 1);
      assert.equal(requests.length, searchesBeforeClear, 'Gallery retries never replay the search');

      await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.locator('.album-desktop').waitFor();
      await openFolder('活动');
      const local = page.getByRole('textbox', { name: '当前文件夹内智能检索', exact: true });
      const slowStart = requests.length;
      await local.fill('慢查询'); await local.press('Enter');
      await waitRequest(slowStart, request => request.q === '慢查询');
      // Navigate via a fresh root view while an old folder response is still pending.
      await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.locator('.album-desktop').waitFor();
      await openFolder('空文件夹');
      releaseSlow?.();
      const emptyStart = requests.length;
      const emptyInput = page.getByRole('textbox', { name: '当前文件夹内智能检索', exact: true });
      await emptyInput.fill('甲老师发言'); await emptyInput.press('Enter');
      await waitRequest(emptyStart, request => request.folderId === 'empty');
      await page.getByText('此范围内没有匹配的照片', { exact: true }).waitFor();
      assert.equal(await page.locator('.scoped-search-grid article').count(), 0);
      await emptyInput.fill('范围异常'); await emptyInput.press('Enter');
      await page.locator('.scoped-search').getByRole('alert').waitFor();
      assert.equal(await page.locator('.scoped-search-grid article').count(), 0, 'an older server ignoring folderId must not display global results');
      await page.goto(base + '/?folder=smart&q=论坛');
      await page.getByText('符合智能文件夹规则的相册', {exact:true}).waitFor();
      await page.locator('.scoped-search-grid article').first().waitFor();
      assert.equal(await page.locator('.scoped-search-grid article').count(), 1);
      assert.equal(await page.getByText('本文件夹及子文件夹', {exact:true}).count(), 0);
      const missingStart = requests.length;
      await page.goto(base + '/?folder=removed&q=旧文件夹');
      await page.getByRole('alert').filter({hasText:'文件夹已移除或无权访问'}).waitFor();
      assert.equal(requests.length, missingStart, 'An unavailable folder must never be searched as the whole workspace');
      await page.getByRole('button', {name:'返回小组空间'}).click();
      await page.locator('.mamage-nav-search-input').click();
      await page.getByRole('group', { name: '搜索范围' }).getByRole('button', { name: '当前小组', exact: true }).click();
      const workspaceInput = page.getByRole('textbox', { name: '当前小组内智能检索', exact: true });
      await workspaceInput.fill('开幕'); await workspaceInput.press('Enter');
      await page.getByRole('region', {name:'小组空间智能检索结果'}).waitFor();
      assert.ok(await page.locator('.scoped-search-resources').getByRole('button', {name:'开幕',exact:true}).isVisible(), 'Local workspace search includes folder names');
      assert.equal(new URL(page.url()).searchParams.get('folder'), 'all');
      await page.reload();
      await page.getByRole('region', {name:'小组空间智能检索结果'}).waitFor();
      const workspaceHeader = page.getByRole('textbox', {name:'当前小组内智能检索',exact:true});
      await workspaceHeader.fill('活动'); await workspaceHeader.press('Enter');
      await page.waitForURL(url => url.searchParams.get('q') === '活动');
      await page.locator('.mamage-search-clear').click();
      await page.waitForURL(url => !url.searchParams.has('q') && !url.searchParams.has('folder'));
      assert.deepEqual(errors, []); assert.equal(writes, 0);
      results.push({ style, width, folderScope: true, albumScope: true, paginationRetry: true, matchEvidence: true,
        openTargetPhoto: true, mixedAlbumUrls: true, emptyFolder: true, missingFolderNoSearch: true, workspaceScopeRestore: true, smartFolderScope: true, albumAnalysisProgress: true, noWrites: true, noErrors: true });
      await context.close();
    }
    console.log(JSON.stringify({ status: 'passed', cases: results }));
    if (artifactDir) fs.writeFileSync(path.join(artifactDir, 'browser-qa.json'), JSON.stringify(results, null, 2));
  } finally { await close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
