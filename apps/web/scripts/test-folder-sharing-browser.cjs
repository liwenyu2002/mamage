const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright'), sharp = runtime('sharp');
const dist = process.env.MAMAGE_FOLDER_SHARE_QA_DIST || path.resolve(__dirname, '../dist');
const artifacts = process.env.MAMAGE_FOLDER_SHARE_QA_DIR;
(async () => {
  const statusModule = {exports:{}};
  const transformed = require('@babel/core').transformFileSync(path.join(__dirname,'../src/utils/sharingStatus.js'),{presets:[require.resolve('@babel/preset-env')]}).code;
  new Function('module','exports',transformed)(statusModule,statusModule.exports);
  const {sharingStatusText,cardSharingStatus,cardSharingLabel,receivedFolderSharing}=statusModule.exports;
  assert.equal(sharingStatusText(null),'');assert.equal(sharingStatusText({direction:'copy'}),'');
  assert.equal(sharingStatusText({direction:'sent',targetUnitNames:['部门','部门'],public:true}),'已共享至 部门 · 实时共享 · 公开分享已开启');
  assert.equal(sharingStatusText({direction:'sent',public:true}),'公开分享已开启');
  assert.equal(sharingStatusText({direction:'received',originLabel:'来源',mode:'collaborate'}),'来自 来源 · 共同编辑 · 实时共享');
  assert.equal(cardSharingStatus({sharing:null,isShared:true,originLabel:'旧来源'}),null,'Explicit refreshed null must not revive a stale status');
  assert.equal(cardSharingLabel({direction:'sent',targetUnitNames:['部门']}),'已共享');
  assert.equal(cardSharingLabel({direction:'sent',public:true}),'公开外链');
  assert.equal(cardSharingLabel({direction:'sent',targetUnitNames:['部门'],public:true}),'共享 · 外链');
  assert.equal(cardSharingLabel({direction:'received',originLabel:'来源',mode:'collaborate'}),'协作共享');
  const copySharing = receivedFolderSharing({ originLabel:'来源', mode:'copy', copyStatus:'ready' });
  assert.equal(sharingStatusText(copySharing), '来自 来源 · 副本已就绪');
  assert.equal(cardSharingLabel(copySharing), '副本已就绪');
  if (artifacts) fs.mkdirSync(artifacts, { recursive: true });
  const image = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#61988c' } }).jpeg().toBuffer();
  const server = http.createServer((req, res) => {
    const file = path.join(dist, new URL(req.url, 'http://fixture').pathname);
    const target = file.startsWith(dist + '/') && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    res.setHeader('Content-Type', target.endsWith('.js') ? 'application/javascript' : target.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = process.env.MAMAGE_FOLDER_SHARE_QA_DEV_URL || `http://127.0.0.1:${server.address().port}`, browser = await chromium.launch(), cases = [];
  try {
    for (const style of ['glass', 'classic']) for (const width of [1440, 390]) {
      if(process.env.MAMAGE_FOLDER_SHARE_QA_CASE && process.env.MAMAGE_FOLDER_SHARE_QA_CASE!==`${style}-${width}`)continue;
      const errors = [];
      console.log('Folder sharing',style,width);
      const context = await browser.newContext({ viewport: { width, height: 980 } });
      try {
        await context.addInitScript(style => { localStorage.setItem('mamage_jwt_token', 'isolated-folder-sharing-fixture'); localStorage.setItem('mamage-folder-style:v1:7', style); }, style);
        await context.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{}}}));
        const posts = [], unexpected = [];
        const photo = { id: 1001, projectId: 76, type: 'normal', url: '/api/image/fixture.jpg', thumbUrl: '/api/image/fixture.jpg', title: '原片', photographerId: 7, aiStatus: 'done' };
        const albums = [76,77,78].map((id, i) => ({ id, name: ['原相册','子层相册','未共享相册'][i], title: ['原相册','子层相册','未共享相册'][i],
          count: 1, unitId: 1, createdAt: '2026-10-01', updatedAt: '2026-10-22', image: '/api/image/fixture.jpg', canEdit: true }));
        const originalGroups = [{ id:'root', name:'测试共享文件夹', kind:'manual', parentId:null, projectIds:[76,78], createdBy:7, canEdit:true, color:'#516575', tint:'#e3ecef' },
          { id:'child', name:'子文件夹', kind:'manual', parentId:'root', projectIds:[77], createdBy:7, canEdit:true }];
        const received = { id:6, shareType:'folder', folderId:'root', albumName:'收到的文件夹', mode:'read', albumCount:2, photoCount:28,
          coverUrls:['/api/image/fixture.jpg'], originLabel:'学院 / 来源部门' };
        const direct = { ...albums[0], id: 79, name: '收到的相册', title: '收到的相册', isShared: true, canEdit: false,
          originLabel: received.originLabel, shareMode: 'read' };
        const sharedData = { share: received, groups: originalGroups, albums: albums.slice(0,2).map(a => ({ ...a, isShared:true,originLabel:'学院 / 来源部门',shareMode:'read',groups: originalGroups.filter(g => g.projectIds.includes(a.id)).map(g => g.id) })) };
        const originalPreferences = { pins: ['group:root','shared-folder:999','album:76'], recentItems: [], colors: {}, dismissed: [] };
        let groups = originalGroups, preferences = originalPreferences, workspaceRevision = 1, userRevision = 1, sharedActive = true;
        let created = false, sharingVisible = true, desktopReads = 0, statusReads = 0;
        let failShareListRefresh = false;
        const publicListScopes = [];
        const exerciseCopyFallback = style === 'glass' && width === 1440;
        const sentStatus = {direction:'sent',targetUnitNames:['接收部门','另一个名称比较长的部门'],public:true};
        await context.route('**/api/**', async route => {
          const req = route.request(), url = new URL(req.url()), p = url.pathname;
          if (/\/sharing-status$|\/folder-shares\/status\//.test(p)) statusReads++;
          if (p === '/api/share/mine') publicListScopes.push(url.searchParams.get('folderId'));
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType:'image/jpeg', body:image });
          if (p === '/api/album-desktop/state' && req.method() === 'PUT') {
            const body = req.postDataJSON();
            assert.deepEqual(body.scope, {userId:7,organizationId:2,unitId:1});
            if (body.groups) { assert.equal(body.workspaceRevision, workspaceRevision++); groups = body.groups; }
            if (body.preferences) { assert.equal(body.userRevision, userRevision++); preferences = body.preferences; }
            return route.fulfill({ json: { workspaceRevision, userRevision } });
          }
          if (p === '/api/faces/find-me/share') {
            const fields = await new Response(req.postDataBuffer(), {headers: {'Content-Type': req.headers()['content-type']}}).formData();
            assert.equal(fields.get('projectId'), '76');
            assert.equal(fields.get('shareCode'), 'folder-public');
            assert.equal(req.headers().authorization, undefined);
            return route.fulfill({json: {matches: [{photoId: photo.id, title: '本册结果', thumbUrl: photo.thumbUrl}]}});
          }
          if (req.method() === 'POST') {
            posts.push({ p, body:req.postDataJSON() });
            if (p === '/api/folder-shares') { created = true; failShareListRefresh = exerciseCopyFallback && req.postDataJSON().mode === 'public'; return route.fulfill({ json:{ id:10, code:'folder-public' } }); }
            if (p === '/api/folder-shares/10/revoke') { created = false; return route.fulfill({ json:{ success:true } }); }
            if (p === '/api/share') {
              const authenticated = req.headers().authorization === 'Bearer isolated-folder-sharing-fixture';
              return route.fulfill({ status: authenticated ? 200 : 401,
                json: authenticated ? { code:'transfer-public' } : { error:'UNAUTHORIZED' } });
            }
            unexpected.push(p); return route.abort();
          }
          if (!['GET','HEAD','OPTIONS'].includes(req.method())) { unexpected.push(p); return route.abort(); }
          if (p === '/api/share/mine' && failShareListRefresh) {
            failShareListRefresh = false;
            return route.fulfill({ status: 403, json: { error: 'SHARE_LIST_UNAVAILABLE' } });
          }
          let data = {};
          if (p === '/api/users/me') data = { id:7, role:'admin', name:'验收', activeUnitId:1, metadataEditScope:'unit', permissions:['projects.view','photos.view','projects.update','upload.photo','photos.edit','photos.zip'] };
          else if (p === '/api/workspaces') data = { enabled:true, activeUnitId:1, units:[{id:1,name:'测试部门',role:'manager'}], shareTargets:[{id:1,name:'测试部门'},{id:2,name:'接收部门'}] };
          else if (p === '/api/album-desktop') { desktopReads++; data = { albums: [...albums, ...(sharedActive && groups.some(g => g.projectIds.includes(direct.id)) ? [direct] : [])],
            groups, sharedAlbums:sharedActive ? [direct] : [], sharedFolders:sharedActive ? [received] : [], preferences,
            sharingStatuses:sharingVisible ? {albums:{76:sentStatus,77:{direction:'received',originLabel:'学院 / 来源部门',mode:'read'}},folders:{root:sentStatus,child:sentStatus}} : {albums:{},folders:{}},
            scope:{userId:7,organizationId:2,unitId:1}, workspaceRevision,userRevision,canOrganize:true,canDeleteFolders:true }; }
          else if (p === '/api/projects/list') data = { list:albums,total:albums.length,hasMore:false };
          else if (p === '/api/projects') data = albums;
          else if (p === '/api/projects/import-status') data = {statuses:{}};
          else if (/^\/api\/projects\/\d+\/sharing-status$/.test(p)) data = {sharing:p.includes('/78/') ? null : {direction:'received',originLabel:'学院 / 来源部门',mode:'collaborate'}};
          else if (/^\/api\/projects\/\d+\/previews$/.test(p)) data = {list:[photo]};
          else if (/^\/api\/projects\/\d+$/.test(p)) {
            const item = [...albums, direct].find(a => a.id === Number(p.split('/').at(-1)));
            data = { ...item, projectName: item?.name, photos: [{ ...photo, projectId: item?.id }] };
          }
          else if (p === '/api/folder-shares/6') data = sharedData;
          else if (p.startsWith('/api/folder-shares/status/')) data = {sharing:created ? {direction:'sent',targetUnitNames:['接收部门']} : null};
          else if (p === '/api/folder-shares/sent') data = created ? [{id:10,folderId:'root',shareType:'folder',mode:'read',albumName:groups[0].name,targetUnitName:'接收部门'}] : [];
          else if (p === '/api/folder-shares/received') data = [received];
          else if (p === '/api/internal-shares/sent' || p === '/api/internal-shares/received' || p === '/api/share/mine') data = [];
          else if (p.includes('/recipients')) data = [{id:67,name:'接收同学'}];
          else if (p === '/api/share/folder-public') {
            assert.equal(req.headers().authorization, undefined, 'public reads do not send the workspace token');
            data = url.searchParams.has('projectId')
              ? {code:'folder-public',shareCode:'folder-public',shareType:'project',projectId:76,title:'公开相册',photos:[photo],limit:100}
              : {code:'folder-public',shareCode:'folder-public',shareType:'folder',title:'公开文件夹',photos:[],folder:{...sharedData,public:true}};
          }
          return route.fulfill({ json:data });
        });
        const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
        await page.goto(base);
        const folderBadge = () => style==='glass'
          ? page.locator('.acp-collection[aria-label="测试共享文件夹"] .acp-collection-caption.is-visible .card-sharing-status')
          : page.getByRole('button',{name:'浏览文件夹 测试共享文件夹',exact:true}).locator('.card-sharing-status');
        await folderBadge().waitFor();assert.match(await folderBadge().getAttribute('title'),/已共享至 接收部门、另一个名称比较长的部门.*实时共享.*公开分享已开启/);
        const rootRegion = page.getByRole('region', { name: style === 'glass' ? '文件夹' : '小组空间内容', exact: true });
        const folderButton = (region, name) => region.getByRole('button', { name: `${style === 'glass' ? '打开' : '浏览'}文件夹 ${name}`, exact: true });
        await folderButton(rootRegion, '收到的文件夹').waitFor();
        assert.equal(await rootRegion.getByText('收到的文件夹', {exact:true}).count(), 1);
        assert.equal(await page.locator('.new-shares').getByText('收到的文件夹').count(), 0);
        if (exerciseCopyFallback) {
          const receivedAlbums = '**/api/internal-shares/received';
          const unrelatedRequests = [];
          const recordListRead = request => {
            if (/\/api\/(?:share\/mine|(?:internal|folder)-shares\/sent|workspaces\/(?:albums|\d+\/members|stats\/ai|face-search\/grants))$/.test(new URL(request.url()).pathname)) unrelatedRequests.push(request.url());
          };
          page.on('request', recordListRead);
          const receivedFolders = '**/api/folder-shares/received';
          await page.route(receivedFolders, route => route.fulfill({json: [received, {
            ...received, id:66, folderId:'external-original', copyFolderId:'root',
            albumName:'外采活动（副本）', mode:'copy', copyStatus:'ready',
          }]}));
          await page.route(receivedAlbums, route => route.fulfill({status: 500, json: {message: '读取失败'}}));
          await page.getByRole('button', {name: /账户菜单/}).click();
          await page.getByRole('button', {name: '工作空间管理', exact:true}).click();
          const workspace = page.getByRole('dialog').filter({has:page.getByRole('tablist',{name:'工作空间',exact:true})});
          await workspace.getByRole('tab',{name:'与我共享',selected:true}).waitFor();
          assert.ok((await workspace.innerText()).includes('测试部门'));
          await workspace.getByText('收到的文件夹', {exact:true}).waitFor();
          const failed = workspace.getByRole('alert').filter({hasText:'相册分享记录加载失败'});
          await failed.waitFor();
          assert.equal(await workspace.getByText('暂无收到的分享').count(), 0);
          if (artifacts) await workspace.screenshot({path:path.join(artifacts,'partial-share-inbox.png')});
          assert.equal(unrelatedRequests.length, 0, 'Opening the inbox must only load received shares');
          await page.unroute(receivedAlbums);
          await failed.getByRole('button', {name:'重试'}).click();
          await failed.waitFor({state:'detached'});
          await workspace.getByText('收到的文件夹', {exact:true}).waitFor();
          const copyRow = workspace.locator('.workspace-row').filter({hasText:'外采活动（副本）'});
          await page.evaluate(() => { window.testCopyNavigation = true; });
          await copyRow.getByRole('button', {name:'打开副本文件夹', exact:true}).click();
          await workspace.waitFor({state:'detached'});
          await page.waitForURL(url => url.searchParams.get('folder') === 'root');
          await page.getByRole('status', {name:'文件夹共享状态'}).getByText(/已共享至 接收部门/).waitFor();
          assert.equal(await page.evaluate(() => window.testCopyNavigation), true, 'Opening a copy preserves the current app session');
          await page.goBack();
          await folderBadge().waitFor();
          await page.unroute(receivedFolders);
          page.off('request', recordListRead);
        }
        if (style === 'glass') {
          if (width < 800) await page.getByRole('button', { name: '打开相册目录' }).click();
          const directory = page.getByRole('navigation', { name: '相册目录' });
          const shortcut = directory.getByRole('button', { name: '打开共享文件夹 收到的文件夹' });
          await shortcut.click();
          await page.getByRole('navigation', { name: '共享文件夹位置' }).getByRole('button', { name: '返回', exact: true }).click();
          await folderBadge().waitFor();
          if (width < 800) await page.getByRole('button', { name: '打开相册目录' }).click();
          await directory.getByRole('button', { name: /^共享\s*2$/ }).click();
          await page.waitForURL(url => url.searchParams.get('view') === 'shared', { timeout: 15000 });
          const receivedTab = page.getByRole('tab', { name: /^分享给我的/ });
          await receivedTab.waitFor();
          assert.equal(await page.getByRole('button', { name: '新建相册或文件夹', exact: true }).count(), 0);
          assert.equal(await receivedTab.getAttribute('aria-selected'), 'true');
          if (width >= 800) assert.equal(await directory.getByRole('button', { name: /^共享\s*2$/ }).getAttribute('aria-current'), 'page');
          await page.getByRole('tab', { name: /^我分享的/ }).click();
          await page.getByText('你还没有把文件分享给其他小组').waitFor();
          await receivedTab.click();
          const incoming = page.locator('.shared-received-block');
          await incoming.locator('.project-card').getByText(/来自 学院 \/ 来源部门/).waitFor();
          assert.equal(await incoming.locator('.acp-shared-album-placement').count(), 0);
          assert.equal(await incoming.evaluate(panel => panel.scrollWidth <= panel.clientWidth + 2), true);
          if (artifacts) await page.screenshot({path:path.join(artifacts,'received-' + width + '.png'),animations:'disabled'});
          await page.getByRole('button', { name: '打开文件夹 收到的文件夹', exact: true }).click();
          await page.getByRole('region', { name: '共享文件夹内容' }).waitFor();
          await page.getByRole('navigation', { name: '共享文件夹位置' }).getByRole('button', { name: '返回', exact: true }).click();
          await page.waitForURL(url => url.searchParams.get('view') === 'shared' && !url.searchParams.has('sharedFolder'));
          await receivedTab.waitFor();
          await page.reload();
          await receivedTab.waitFor();
          await page.goBack();
          await folderBadge().waitFor();
        } else {
          await page.goto(base+'/?view=shared');
          await page.getByRole('tab', { name: /^分享给我的/ }).waitFor();
          await page.goto(base);
          await folderBadge().waitFor();
        }
        await page.goto(base+'/?view=shared');
        const action = name => page.getByRole('button', { name: `更多操作 ${name}`, exact: true }).click();
        const saveDesktop = async click => {
          const changed = page.waitForResponse(response => response.url().endsWith('/api/album-desktop/state') && response.request().method() === 'PUT');
          await click();
          assert.equal((await changed).status(), 200);
        };
        await page.goto(base);
        // Wait for both async folder sources and fonts. The SDK dismisses an
        // open menu if the anchor scrolls during the initial layout.
        await folderBadge().waitFor();
        await folderButton(rootRegion, '收到的文件夹').waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        if (style === 'classic') await page.getByRole('button', { name: '管理我的置顶', exact: true }).click();
        else {
          await page.locator('#desktop-pins').getByRole('button', { name: /^更多置顶操作/ }).first().click();
          await page.getByRole('menuitem', { name: '管理置顶', exact: true }).press('Enter');
        }
        const pinDialog = page.getByRole('dialog', {name:'我的置顶'});
        const pinnedNames = pinDialog.locator('.acp-pins-order strong');
        await pinnedNames.nth(1).waitFor();
        assert.deepEqual(await pinnedNames.allTextContents(), ['测试共享文件夹','原相册']);
        const albumRow = pinDialog.locator('.acp-pins-order > div').filter({hasText:'原相册'});
        const moveEarlier = albumRow.getByTitle('向前移动');
        await saveDesktop(() => moveEarlier.press('Space'));
        await pinnedNames.first().filter({hasText:'原相册'}).waitFor();
        assert.equal(await moveEarlier.evaluate(node => node === document.activeElement), true, 'At the sort boundary keyboard focus stays on the moved row');
        assert.deepEqual(await pinnedNames.allTextContents(), ['原相册','测试共享文件夹']);
        assert.deepEqual(preferences.pins, ['album:76','shared-folder:999','group:root']);
        assert.equal(await albumRow.getByTitle('向前移动').isDisabled(), true);
        await pinDialog.getByRole('button', {name:'关闭',exact:true}).click();
        if (style === 'glass') {
          const pinGrid = page.locator('#desktop-pins .acp-pins-grid');
          const albumHandle = pinGrid.locator('[data-sort-id="album:76"] button[draggable=true]');
          const folderHandle = pinGrid.locator('[data-sort-id="group:root"] button[draggable=true]');
          await saveDesktop(() => albumHandle.press('Alt+ArrowRight'));
          assert.deepEqual(preferences.pins, originalPreferences.pins);
          const dragToFolder = async fraction => {
            await folderHandle.scrollIntoViewIfNeeded();
            const box = await folderHandle.boundingBox();
            await albumHandle.dragTo(folderHandle, {targetPosition: {x: Math.round(box.width * fraction), y: Math.round(box.height / 2)}});
          };
          await saveDesktop(() => dragToFolder(0.1));
          assert.deepEqual(preferences.pins, ['album:76','shared-folder:999','group:root']);
          await dragToFolder(0.5);
          assert.equal(await page.getByRole('dialog').count(), 0, 'An unchanged destination is a no-op');
          assert.deepEqual(preferences.pins, ['album:76','shared-folder:999','group:root']);
          assert.deepEqual(groups, originalGroups);
        }
        await page.goto(base+'/?view=shared');
        await action('收到的相册');
        await saveDesktop(() => page.getByRole('menuitemcheckbox', { name: '置顶相册', exact: true }).click());
        await action('收到的文件夹');
        await saveDesktop(() => page.getByRole('menuitemcheckbox', { name: '置顶 收到的文件夹', exact: true }).click());
        assert.ok(preferences.pins.includes('album:79') && preferences.pins.includes('shared-folder:6'));
        assert.deepEqual(groups, originalGroups, 'Pinning must not organize or move an original');
        await action('收到的相册');
        await page.getByRole('menuitem', { name: '添加到小组空间…', exact: true }).click();
        let picker = page.getByRole('dialog');
        const destination = picker.getByRole('checkbox', { name: '测试共享文件夹', exact: true });
        await destination.press('Space');
        assert.equal(await destination.isChecked(), true);
        await saveDesktop(() => picker.getByRole('button', { name: '保存', exact: true }).click());
        await picker.waitFor({ state: 'hidden' });
        assert.ok(groups.find(g => g.id === 'root').projectIds.includes(79));
        await action('收到的文件夹');
        await page.getByRole('menuitem', { name: '移动到… 收到的文件夹', exact: true }).click();
        picker = page.getByRole('dialog', { name: '移动到…', exact: true });
        assert.equal(await picker.getByRole('button', { name: '小组空间（顶层）', exact: true }).getAttribute('aria-pressed'), 'true');
        assert.equal(await picker.getByText('收到的文件夹', {exact: true}).count(), 1, 'A share cannot be used as a writable target');
        await picker.getByRole('button', {name: /^测试共享文件夹/}).click();
        if (artifacts) await page.screenshot({path:path.join(artifacts,'move-' + width + '.png'),animations:'disabled'});
        await saveDesktop(() => picker.getByRole('button', { name: '保存', exact: true }).click());
        await picker.waitFor({ state: 'hidden' });
        assert.deepEqual(preferences.sharedFolderLocations, { 6: 'root' });
        assert.equal(groups.length, originalGroups.length, 'A folder shortcut is not a cloned or moved folder');
        await page.goto(base);
        const pins = style === 'glass' ? page.locator('#desktop-pins') : page.getByRole('region', { name: '置顶共享文件夹', exact: true });
        await pins.getByText('收到的文件夹', { exact: true }).waitFor();
        await page.getByRole('button', { name: style === 'glass' ? '打开 收到的相册' : '打开置顶 收到的相册', exact: true }).waitFor();
        assert.equal(statusReads, 0, 'Opening shared lists and home pins must not request status individually');
        await page.goto(base+'/?folder=root');
        const folderRegion = page.getByRole('region', { name: style === 'glass' ? '子文件夹' : '测试共享文件夹内容', exact: true });
        const folderItem = (region, name) => region.locator(style === 'glass' ? '.acp-collection' : '.acp-column-row')
          .filter({ has: folderButton(page, name) });
        const placed = folderButton(folderRegion, '收到的文件夹');
        await placed.waitFor();
        assert.equal(await page.getByRole('region', { name: '共享文件夹快捷方式', exact: true }).count(), 0);
        if (style === 'glass' && width >= 800) {
          const tree = page.locator('.acp-sidebar');
          await tree.locator('.acp-folder-children').getByRole('button', {name: '打开共享文件夹 收到的文件夹'}).waitFor();
        }
        const placedItem = folderItem(folderRegion, '收到的文件夹');
        const siblingItem = folderItem(folderRegion, '子文件夹');
        await siblingItem.waitFor();
        assert.equal(await placedItem.evaluate((card, selector) => card.parentElement.matches(selector),
          style === 'glass' ? '.acp-all-collections' : '.acp-column-list'), true);
        const bounds = await Promise.all([placedItem.boundingBox(), siblingItem.boundingBox()]);
        assert.ok(Math.abs(bounds[0].width - bounds[1].width) < 1, 'Placed and local folders use the same size');
        const placedBadge = placed.locator('.card-sharing-status');
        assert.equal(await placedBadge.innerText(), '只读共享');
        assert.match(await placedBadge.getAttribute('title'), /来自 学院 \/ 来源部门.*实时共享/);
        if (style === 'glass') {
          const cover = placedItem.locator('.acp-fan-cover img').first();
          await cover.scrollIntoViewIfNeeded();
          await page.waitForFunction(element => element.naturalWidth > 0, await cover.elementHandle());
        } else {
          assert.equal(await placed.locator('.acp-column-folder-glyph').count(), 1);
          await siblingItem.getByRole('button', {name:'浏览文件夹 子文件夹', exact:true}).press('ArrowDown');
          assert.equal(await placed.evaluate(element => element === document.activeElement), true);
          assert.equal(new URL(page.url()).searchParams.get('folder'), 'root', 'Focusing a shared folder must not open it');
        }
        await placed.scrollIntoViewIfNeeded();
        if (artifacts) await page.screenshot({path:path.join(artifacts,`placed-folder-${style}-${width}.png`),animations:'disabled'});
        await placed.press('Enter');
        await page.getByRole('region', { name: '共享文件夹内容', exact: true }).waitFor();
        assert.equal(new URL(page.url()).searchParams.get('sharedFolder'), '6');
        await page.getByRole('navigation', { name: '共享文件夹位置' }).getByRole('button', { name: '返回', exact: true }).click();
        await placed.waitFor();
        assert.equal(new URL(page.url()).searchParams.get('folder'), 'root');
        sharedActive = false;
        await page.reload();
        await page.locator('.album-desktop:not(.acp-skeleton)').waitFor();
        assert.equal(await placed.count(), 0, 'Revoked folders cannot be reopened through their cached placement');
        sharedActive = true;
        await page.reload();
        const assertClassicColumnAligned = async region => {
          if (style !== 'classic') return;
          const aligned = await region.evaluate(column => {
            const rail = column.closest('.acp-column-rail');
            const destination = Math.min(rail.scrollWidth - rail.clientWidth,
              Math.max(0, column.offsetLeft + column.offsetWidth - rail.clientWidth));
            return Math.abs(rail.scrollLeft - destination) <= 1;
          });
          assert.ok(aligned, 'the folder must be aligned on initial load without waiting for a scroll animation');
        };
        const openPlacementMenu = async region => {
          const button = region.getByRole('button', { name: `${style === 'glass' ? '更多操作' : '文件操作'} 收到的文件夹`, exact: true });
          await button.waitFor();
          await assertClassicColumnAligned(region);
          await button.click();
          const menu = page.getByRole('menu', { name: /收到的文件夹/ });
          await menu.waitFor();
          return menu;
        };
        const placedMenu = await openPlacementMenu(folderRegion);
        assert.equal(await placedMenu.getByRole('menuitem', { name: /共享文件夹|编辑文件夹|新建子文件夹/ }).count(), 0,
          'A placement cannot change the source folder');
        await placedMenu.getByRole('menuitem', { name: /^移动到…/ }).click();
        await picker.getByRole('button', { name: '小组空间（顶层）', exact: true }).click();
        await saveDesktop(() => picker.getByRole('button', { name: '保存', exact: true }).click());
        assert.deepEqual(preferences.sharedFolderLocations, {});
        assert.deepEqual(preferences.sharedRootFolders, [6]);
        await placed.waitFor({ state: 'detached' });
        await page.goto(base);
        await folderItem(rootRegion, '收到的文件夹').waitFor();
        assert.ok(await folderItem(rootRegion, '测试共享文件夹').isVisible());
        const moveFromRoot = (await openPlacementMenu(rootRegion)).getByRole('menuitem', { name: /^移动到…/ });
        // Exercise the real pointer target: the fixed workbench dock used to intercept this click.
        await moveFromRoot.click({ trial: true });
        await moveFromRoot.click();
        await picker.getByRole('button', { name: /从目录移除/ }).click();
        await saveDesktop(() => picker.getByRole('button', { name: '保存', exact: true }).click());
        assert.deepEqual(preferences.sharedRootFolders, []);
        assert.deepEqual(preferences.sharedFolderLocations, { 6: null });
        assert.ok(preferences.pins.includes('shared-folder:6'), 'Removing the placement does not unpin the folder');
        await page.reload();
        await folderButton(rootRegion, '测试共享文件夹').waitFor();
        assert.equal(await folderItem(rootRegion, '收到的文件夹').count(), 0);
        await page.goto(base + '/?view=shared');
        await action('收到的文件夹');
        await page.getByRole('menuitem', {name: '添加到小组空间… 收到的文件夹', exact: true}).click();
        await picker.getByRole('button', { name: '小组空间（顶层）', exact: true }).click();
        await saveDesktop(() => picker.getByRole('button', { name: '保存', exact: true }).click());
        await picker.waitFor({state:'hidden'});
        await page.goto(base);
        await folderButton(rootRegion, '收到的文件夹').waitFor();
        assert.deepEqual(preferences.sharedFolderLocations, {});
        if (process.env.MAMAGE_FOLDER_SHARE_QA_FOCUS === 'placement') {
          assert.deepEqual(errors, []);
          assert.deepEqual(unexpected, []);
          cases.push({ style, width, nativeFolderPlacements: true, rootMoveClearsPlacement: true });
          continue;
        }
        statusReads = 0;
        groups = originalGroups; preferences = originalPreferences;
        await page.goto(base); await folderBadge().waitFor();
        if (style === 'glass' && width === 1440) {
          const directory = page.getByRole('navigation', { name: '相册目录' });
          const tree = directory.getByRole('list', { name: '多级文件夹' });
          await tree.locator('.acp-folder-link').filter({ hasText: '测试共享文件夹' }).waitFor();
          assert.equal(await directory.getByRole('heading', { name: '文件夹', exact: true }).count(), 0);
          assert.equal(await directory.getByRole('button', { name: '文件夹', exact: true }).count(), 0);
          assert.equal(await directory.getByRole('button', { name: '新建目录文件夹' }).count(), 1);
          const collapse = directory.getByRole('button', { name: '收起小组空间' });
          await collapse.click();
          assert.equal(await tree.isVisible(), false);
          const unfiled = directory.getByRole('button', { name: /未归类/ });
          assert.equal(await unfiled.isVisible(), true);
          await unfiled.click();
          await page.getByRole('heading', { name: /未归类/, level: 1 }).waitFor();
          await directory.getByRole('button', { name: '小组空间', exact: true }).click();
          await directory.getByRole('button', { name: '展开小组空间' }).click();
          assert.equal(await tree.isVisible(), true);
          await directory.getByRole('button', { name: '展开 测试共享文件夹' }).click();
          assert.equal(await tree.locator('.acp-folder-link').filter({ hasText: '子文件夹' }).isVisible(), true);
        }
        if (style === 'glass' && width === 390) {
          await page.getByRole('button', { name: '打开相册目录' }).click();
          const directory = page.getByRole('navigation', { name: '相册目录' });
          const tree = directory.getByRole('list', { name: '多级文件夹' });
          await tree.waitFor();
          await directory.getByRole('button', { name: '收起小组空间' }).click();
          assert.equal(await tree.isVisible(), false);
          assert.equal(await directory.getByRole('button', { name: /未归类/ }).isVisible(), true);
          await directory.getByRole('button', { name: '展开小组空间' }).click();
          assert.equal(await tree.isVisible(), true);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
          await page.keyboard.press('Escape');
        }
        assert.equal(statusReads,0,'Home cards must not request status individually');
        const pinBadge = style==='glass' ? page.locator('.acp-shortcut').filter({has:page.getByRole('button',{name:'打开文件夹 测试共享文件夹',exact:true})}).locator('.card-sharing-status')
          : page.getByRole('button',{name:'打开置顶 测试共享文件夹',exact:true}).locator('.card-sharing-status');
        await pinBadge.waitFor();
        for(const badge of [folderBadge(),pinBadge])assert.ok(await badge.evaluate(node=>{const b=node.getBoundingClientRect(),p=node.parentElement.getBoundingClientRect();return b.left>=p.left-1&&b.right<=p.right+1&&b.top>=p.top-1&&b.bottom<=p.bottom+1}),'Sharing status stays inside its text area');
        sharingVisible=false;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await folderBadge().waitFor({state:'detached'});assert.ok(desktopReads>=2,'Sharing statuses refresh as one batch');
        assert.equal(posts.length,0,'Refreshing display-only status must not persist desktop state');
        sharingVisible=true;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await folderBadge().waitFor();
        if(style==='glass') {
          const card=page.locator('.acp-collection[aria-label="测试共享文件夹"]');await card.waitFor();
          await card.locator('.acp-fan-stage').hover({position:{x:80,y:30}});
          await page.waitForFunction(()=>document.querySelector('.acp-collection[aria-label="测试共享文件夹"]')?.classList.contains('is-expanded'));
          if (width === 1440) {
            await card.locator('.acp-collection-tools').evaluate(async el => {
              for (const motion of el.getAnimations()) await motion.finished;
            });
            const stage = await card.locator('.acp-fan-stage').boundingBox();
            const more = await card.getByRole('button', { name: '更多操作 测试共享文件夹', exact: true }).boundingBox();
            await page.mouse.move(stage.x + stage.width * .875, stage.y + 25);
            await page.mouse.move(more.x + more.width / 2, more.y + more.height / 2, { steps: 20 });
            assert.ok(await card.evaluate(el => el.classList.contains('is-expanded')), 'Preview stays open on the way to More');
          }
          const label=card.locator('.acp-collection-label');await label.hover();
          await page.waitForFunction(()=>!document.querySelector('.acp-collection[aria-label="测试共享文件夹"]')?.classList.contains('is-expanded'));
          // Click in place, without moving to a distant blank area or chasing a moving caption.
          await page.mouse.down();await page.mouse.up();await page.waitForURL(url=>url.searchParams.get('folder')==='root');
          assert.equal(new URL(page.url()).searchParams.has('projectId'),false);
          await page.goto(base);
          for(let attempt=0;attempt<3;attempt++){
            const zoom=width===1440 ? [1,0.8,1.25][attempt] : 1;
            await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
            await page.getByRole('button',{name:'更多操作 测试共享文件夹',exact:true}).click();
            await page.getByRole('menuitem',{name:'共享文件夹',exact:true}).waitFor();
            const menu=page.getByRole('menu',{name:'文件夹操作 测试共享文件夹',exact:true});
            const metrics = await menu.evaluate(element => ({
              width: element.getBoundingClientRect().width,
              rows: [...element.querySelectorAll('[role^="menuitem"]')].map(item => {
                const icon = item.querySelector('svg').getBoundingClientRect();
                const label = document.createRange();
                label.selectNodeContents(item.querySelector('span:not([aria-hidden])'));
                return { height: item.getBoundingClientRect().height, iconWidth: icon.width,
                  iconHeight: icon.height, lines: label.getClientRects().length };
              }),
            }));
            if(artifacts && attempt===0){await page.screenshot({path:path.join(artifacts,`folder-menu-${style}-${width}.png`),animations:'disabled'});fs.writeFileSync(path.join(artifacts,`folder-menu-${style}-${width}.json`),JSON.stringify(metrics,null,2));}
            assert.ok(metrics.width<=200*zoom,JSON.stringify(metrics));
            assert.ok(metrics.rows.every(row=>row.height<=46*zoom&&row.iconWidth<=20*zoom&&row.iconHeight<=20*zoom&&row.lines===1),'Folder menu must have compact single-line items: '+JSON.stringify(metrics));
            await page.keyboard.press('Escape');
          }
          await page.evaluate(()=>document.documentElement.style.zoom='1');
          await page.getByRole('button',{name:'更多操作 测试共享文件夹',exact:true}).click();
        } else await page.getByRole('button',{name:'文件操作 测试共享文件夹',exact:true}).click();
        await page.getByRole('menuitem',{name:'共享文件夹',exact:true}).click();
        const dialog=page.getByRole('dialog');await dialog.waitFor();assert.ok((await dialog.innerText()).includes('分享文件夹'));
        assert.equal(new URL(page.url()).searchParams.has('folder'),false,'Sharing is available from the parent card');
        for(const name of ['只读','可复制','共同编辑']) assert.equal(await dialog.getByRole('button',{name,exact:true}).count(),1);
        await dialog.getByRole('combobox',{name:'接收部门',exact:true}).click();await page.getByRole('option',{name:'接收部门',exact:true}).click();
        const expiry = dialog.getByRole('combobox', {name:'有效期', exact:true});
        const expiryList = page.getByRole('listbox', {name:'有效期', exact:true});
        const options = expiryList.getByRole('option');
        await expiry.click();
        await expiryList.getByRole('option',{name:'永久',exact:true}).click();
        await dialog.getByRole('button', {name:'共同编辑', exact:true}).click();
        assert.equal((await expiry.innerText()).trim(),'30 天');
        await expiry.click();
        await options.last().waitFor();
        assert.deepEqual(await options.allTextContents(), ['7 天','30 天','90 天']);
        await options.last().click();
        assert.equal((await expiry.innerText()).trim(),'90 天');
        await dialog.locator('.mamage-modal-footer').getByRole('button',{name:'分享给部门',exact:true}).click();
        await page.waitForFunction(() => [...document.querySelectorAll('[role="tab"]')].some(tab => tab.textContent === '部门记录' && tab.getAttribute('aria-selected') === 'true'));
        assert.equal(posts[0].body.folderId,'root');assert.equal(posts[0].body.shareType,'folder');
        assert.equal(posts[0].body.mode,'collaborate');
        assert.equal(posts[0].body.expiresInDays,90);
        assert.equal(Object.hasOwn(posts[0].body,'permanent'),false);
        const revoke = dialog.getByRole('button',{name:'撤销',exact:true});
        const revokeDialog = page.getByRole('dialog',{name:'撤销部门分享',exact:true});
        const submittedRevokes = () => posts.filter(post=>post.p==='/api/folder-shares/10/revoke').length;
        await revoke.click();
        await revokeDialog.waitFor();
        await page.keyboard.press('Escape');
        await revokeDialog.waitFor({state:'detached'});
        assert.ok(await dialog.isVisible(), 'Escape closes only the confirmation dialog');
        assert.equal(submittedRevokes(),0,'Dismissing a confirmation must not revoke anything');
        await revoke.click();
        await revokeDialog.getByRole('button',{name:'撤销分享',exact:true}).click();
        await revokeDialog.waitFor({state:'detached'});
        await dialog.getByText('还没有发出的部门分享',{exact:true}).waitFor();
        assert.equal(submittedRevokes(),1);
        await dialog.getByRole('tab',{name:'公开分享',exact:true}).click();
        await expiry.click();
        const expiryOption = expiryList.getByRole('option', { name: '90 天', exact: true });
        await expiryOption.waitFor();
        assert.equal(await expiryList.getByRole('option',{name:'永久',exact:true}).count(),0);
        await expiryOption.press('Escape');
        await expiryList.waitFor({ state: 'hidden' });
        assert.ok(await dialog.isVisible(), 'Escape closes only the expiry list');
        const publicAction = dialog.locator('.mamage-modal-footer').getByRole('button',{name:'创建外链',exact:true});
        if (exerciseCopyFallback) await page.evaluate(() => {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
          document.execCommand = () => false;
        });
        const publicResponse = page.waitForResponse(response => {
          const request = response.request();
          return new URL(request.url()).pathname === '/api/folder-shares' && request.method() === 'POST'
            && request.postDataJSON().mode === 'public';
        });
        // The refresh warning can expire while the manual copy dialog is still open.
        const [createdPublic] = await Promise.all([
          publicResponse,
          exerciseCopyFallback && page.getByText('分享已保存，记录列表未能刷新', { exact: true }).waitFor(),
          publicAction.click(),
        ]);
        assert.ok(createdPublic.ok(), 'Creating a public folder link must succeed');
        if (exerciseCopyFallback) {
          const link = page.getByRole('textbox', { name: '分享链接', exact: true });
          await link.waitFor();
          assert.equal(await link.inputValue(), base + '/share/folder-public');
          await page.getByRole('button', { name: '完成', exact: true }).click();
          const failedPublic = dialog.getByRole('alert').filter({hasText:'公开链接记录加载失败'});
          await failedPublic.getByRole('button', {name:'重试'}).click();
          await failedPublic.waitFor({state:'detached'});
          assert.ok(publicListScopes.length >= 2 && publicListScopes.every(id => id === 'root'));
          assert.equal(posts.filter(post => post.p === '/api/folder-shares' && post.body.mode === 'public').length, 1);
        }
        await page.waitForFunction(()=>document.querySelector('.workspace-dialog .mamage-modal-footer .mamage-button-primary')?.disabled === false);
        assert.ok(posts.some(post=>post.p==='/api/folder-shares'&&post.body.mode==='public'&&post.body.folderId==='root'));
        if(artifacts)await page.screenshot({path:path.join(artifacts,`sharing-${style}-${width}.png`)});
        await page.goto(base+'/?folder=root');
        const albumBadge = style==='glass' ? page.locator('.desktop-album').filter({has:page.getByRole('button',{name:'进入相册 原相册',exact:true})}).locator('.project-card__sharing')
          : page.getByRole('button',{name:'预览相册 原相册',exact:true}).locator('.card-sharing-status');
        await albumBadge.waitFor();assert.match(await albumBadge.getAttribute('title'),/已共享至.*公开分享已开启/);assert.equal(await albumBadge.innerText(),'共享 · 外链');
        const unsharedCard = style==='glass' ? page.locator('.desktop-album').filter({has:page.getByRole('button',{name:'进入相册 未共享相册',exact:true})})
          : page.getByRole('button',{name:'预览相册 未共享相册',exact:true});
        await unsharedCard.waitFor();assert.equal(await unsharedCard.locator('.card-sharing-status').count(),0);
        const childBadge = style==='glass' ? page.locator('.acp-collection[aria-label="子文件夹"] .acp-collection-caption.is-visible .card-sharing-status')
          : page.getByRole('button',{name:'浏览文件夹 子文件夹',exact:true}).locator('.card-sharing-status');
        await childBadge.waitFor();
        if(artifacts)await page.screenshot({path:path.join(artifacts,`card-status-${style}-${width}.png`),animations:'disabled'});
        await assertClassicColumnAligned(folderRegion);
        await page.getByRole('button',{name:style==='glass'?'更多操作 原相册':'文件操作 原相册',exact:true}).click();
        await page.getByRole('menuitem',{name:'共享相册',exact:true}).click();
        assert.ok((await page.getByRole('dialog').innerText()).includes('分享相册'));
        assert.equal(new URL(page.url()).searchParams.has('projectId'),false,'Sharing an album does not first open it');
        await page.goto(base+'/?projectId=76');await page.getByRole('status',{name:'相册共享状态'}).waitFor();
        assert.match(await page.getByRole('status',{name:'相册共享状态'}).innerText(),/学院 \/ 来源部门.*共同编辑.*实时共享/);
        await page.goto(base+'/?projectId=78');await page.locator('.detail-photo-item').first().waitFor();
        assert.equal(await page.getByRole('status',{name:'相册共享状态'}).count(),0);
        await page.goto(base+'/?sharedFolder=6');await page.getByRole('region',{name:'共享文件夹内容'}).waitFor();
        assert.ok((await page.getByRole('region',{name:'共享文件夹内容'}).innerText()).includes('学院 / 来源部门'));
        if(style==='glass')await page.getByRole('button',{name:'打开文件夹 子文件夹',exact:true}).click();
        else await page.locator('.shared-folder-row').filter({hasText:'子文件夹'}).click();
        assert.ok((await page.getByRole('region',{name:'共享文件夹内容'}).innerText()).includes('子层相册'));
        if (style === 'glass' && width === 1440) {
          await page.evaluate(photos => localStorage.setItem('photo-transfer-selection:7:unknown:1', JSON.stringify(photos)), [photo]);
          await page.goto(base + '/?projectId=76');
          await page.getByTitle('中转站', { exact:true }).click();
          await page.getByTitle('分享中转站', { exact:true }).click();
          const createdLink = page.waitForResponse(response => new URL(response.url()).pathname === '/api/share'
            && response.request().method() === 'POST', { timeout:5000 });
          await page.getByRole('menu', { name: '分享有效期' }).getByRole('menuitem', { name:'1小时', exact:true }).click();
          assert.equal((await createdLink).status(), 200, 'transfer share creation sends the session token');
          assert.deepEqual(posts.find(post => post.p === '/api/share').body,
            { shareType:'collection', photoIds:[photo.id], expiresInSeconds:3600 });
          await page.getByText('分享链接已复制到剪贴板', { exact:true }).waitFor();
        }
        await page.evaluate(()=>localStorage.removeItem('mamage_jwt_token'));
        await page.goto(base+'/share/folder-public');await page.getByRole('region',{name:'共享文件夹内容'}).waitFor();
        await page.locator('.project-card__open').first().click();await page.getByRole('heading',{name:'公开相册',exact:true}).waitFor();
        assert.equal(await page.locator('.share-photo').count(),1);
        await page.getByRole('button', {name: '拍照找我'}).click();
        const search = page.getByRole('dialog', {name: '拍照找我'});
        await search.locator('input[type=file]:not([capture])').setInputFiles({name: 'fixture.jpg', mimeType: 'image/jpeg', buffer: image});
        await search.getByRole('button', {name: '开始找我'}).click();
        await search.getByRole('button', {name: '本册结果'}).click();
        const viewer = page.getByRole('dialog', {name: '照片查看器'});
        await viewer.getByText('1 / 1 · 找我结果').waitFor();
        await viewer.getByRole('button', {name: '关闭', exact: true}).click();
        await viewer.waitFor({state:'detached'});
        const layout = await page.evaluate(async () => {
          await document.fonts.ready;
          const width = document.documentElement.scrollWidth;
          const outside = [...document.querySelectorAll('body *')].filter(node =>
            node.getBoundingClientRect().right > innerWidth + 1).slice(0, 10)
            .map(node => [node.tagName, node.getAttribute('class')?.slice(0, 50), node.getBoundingClientRect().right]);
          const clippedButtons = [...document.querySelectorAll('.share-page button')].filter(node => {
            const rect = node.getBoundingClientRect();
            return rect.width && (rect.left < -1 || rect.right > innerWidth + 1);
          }).map(node => node.getAttribute('aria-label') || node.textContent);
          return { width, viewport: innerWidth, outside, clippedButtons };
        });
        assert.deepEqual(layout.clippedButtons, [], 'All visible share controls fit inside the viewport');
        assert.ok(layout.width <= layout.viewport + 1, 'No mobile overflow: ' + JSON.stringify(layout));
        assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
        cases.push({style,width,parentCardSharing:true,folderModes:4,sharedStatus:true,unsharedHidden:true,liveFolderBrowse:true,publicFolderBrowse:true,captionClosesFan:style==='glass',cardStatus:true,pinnedCardStatus:true,batchRefresh:true,noStatusPersistence:true,nativeFolderPlacements:true});
      }catch(error){
        const active = context.pages()[0];
        if(active) console.error(style,width,await active.locator('body').innerText({timeout:1500}).then(s=>s.slice(-500)).catch(()=>''),errors);
        if(artifacts && context.pages()[0]) await context.pages()[0].screenshot({path:path.join(artifacts,`failure-${style}-${width}.png`),fullPage:true}).catch(()=>{});
        throw error;
      }finally{await context.close();}
    }
    if(artifacts)fs.writeFileSync(path.join(artifacts,'results.json'),JSON.stringify({passed:true,cases},null,2));
    console.log(JSON.stringify({passed:true,cases}));
  }finally{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
