const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const { fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const dist = fixtureDist('MAMAGE_DESKTOP_DOCK_DIST');
const artifacts = process.env.MAMAGE_DESKTOP_DOCK_QA_DIR;

async function main() {
  if (artifacts) fs.mkdirSync(artifacts, { recursive: true });
  const { base, browser, close } = await openOfflineWeb(chromium, dist);
  const results = [];
  try {
    for (const style of ['glass', 'classic']) for (const width of [1440, 390]) {
      if (process.env.MAMAGE_DESKTOP_DOCK_CASE && process.env.MAMAGE_DESKTOP_DOCK_CASE !== `${style}-${width}`) continue;
      const context = await browser.newContext({ viewport: { width, height: 960 }, reducedMotion: width === 390 ? 'no-preference' : 'reduce', serviceWorkers: 'block' });
      const errors = [], unexpected = [], writes = [], deletes = [], creates = [], uploads = [];
      let releaseUpload;
      const albums = Array.from({ length: 29 }, (_, index) => ({ id: index + 1, name: `Album ${index + 1}`, title: `Album ${index + 1}`,
        count: 0, createdAt: '2026-10-01', eventDate: '2026-10-01', canEdit: true, ...(index === 26 ? { isShared: true, shareMode: 'collaborate' } : {}) }));
      const groups = [
        { id: 'root', name: 'Root Folder', projectIds: Array.from({ length: 27 }, (_, index) => index + 1) },
        { id: 'child', name: 'Child Folder', parentId: 'root', projectIds: [29] },
        { id: 'other', name: 'Other Folder', projectIds: [] },
        { id: 'depth3', name: 'Depth 3', parentId: 'child', projectIds: [] },
        { id: 'depth4', name: 'Depth 4', parentId: 'depth3', projectIds: [] },
        { id: 'depth5', name: 'Depth 5', parentId: 'depth4', projectIds: [] },
      ].map(group => ({ parentId: null, kind: 'manual', createdBy: 7, canEdit: true, ...group }));
      const state = { albums, groups, sharedAlbums: albums.filter(album => album.isShared), sharedFolders: [], preferences: { pins: ['album:1'], colors: {}, recentItems: [] },
        workspaceRevision: 1, userRevision: 1, scope: { userId: 7, organizationId: 2, unitId: 1 }, canOrganize: true, canDeleteFolders: true };
      let failSaves = false, failDelete = null, wrongDeleteReceipt = null, failSavesAfterDelete = false, allowAlbum = true;
      try {
        await context.addInitScript(style => {
          localStorage.setItem('mamage_jwt_token', 'isolated-desktop-dock-fixture');
          localStorage.setItem('mamage-folder-style:v1:7', style);
        }, style);
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url()), p = url.pathname;
          if (!p.startsWith('/api/')) {
            if (url.origin === base) return route.continue();
            unexpected.push(req.url()); return route.abort();
          }
          if (p === '/api/album-desktop/state' && req.method() === 'PUT') {
            const body = req.postDataJSON(); writes.push(body);
            if (failSaves) return route.fulfill({ status: 503, json: { message: 'fixture save failure' } });
            if (body.groups) { state.groups = body.groups; state.workspaceRevision++; }
            if (body.preferences) { state.preferences = body.preferences; state.userRevision++; }
            return route.fulfill({ json: { workspaceRevision: state.workspaceRevision, userRevision: state.userRevision } });
          }
          if (p === '/api/projects' && req.method() === 'POST') {
            const body = req.postDataJSON(); creates.push(body);
            const album = { id: 100 + creates.length, name: body.projectName, title: body.projectName, createdAt: '2026-11-02', count: 0, canEdit: true };
            state.albums.push(album); return route.fulfill({ json: album });
          }
          if (p === '/api/upload/photo/direct/init' && req.method() === 'POST') {
            return route.fulfill({ status: 409, json: { error: 'DIRECT_UPLOAD_UNAVAILABLE' } });
          }
          if (p === '/api/upload/photo' && req.method() === 'POST') {
            uploads.push(req.postDataBuffer().toString());
            await new Promise(resolve => { releaseUpload = resolve; });
            const album = state.albums.find(album => album.id === 102);
            album.photoCount = 1; album.photos = [{ id: 301 }];
            return route.fulfill({ json: { id: 301, projectId: 102 } });
          }
          if (/^\/api\/projects\/\d+$/.test(p) && req.method() === 'DELETE') {
            const id = Number(p.split('/').at(-1)); deletes.push(id);
            assert.equal(req.headers()['x-mamage-unit-id'], '1');
            if (id === failDelete) return route.fulfill({ status: 403, json: { message: 'fixture deletion denied' } });
            if (id === wrongDeleteReceipt) return route.fulfill({ json: { success: true, deletedProjectId: id + 1 } });
            state.albums = state.albums.filter(album => album.id !== id);
            if (failSavesAfterDelete) failSaves = true;
            return route.fulfill({ json: { success: true, deletedProjectId: id } });
          }
          if (req.method() !== 'GET') { unexpected.push(`${req.method()} ${p}`); return route.abort(); }
          let data = {};
          if (p === '/api/users/me') data = { id: 7, name: 'Fixture', role: 'admin', activeUnitId: 1,
            permissions: ['projects.view', 'photos.view', 'projects.update', 'projects.delete', ...(allowAlbum ? ['projects.create', 'upload.photo'] : [])] };
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: 'Fixture Workspace', role: state.canDeleteFolders ? 'manager' : 'editor' }] };
          else if (p === '/api/album-desktop') data = state;
          else if (p === '/api/projects/list') data = { list: state.albums, total: state.albums.length, hasMore: false };
          else if (p === '/api/projects/import-status') data = { statuses: {} };
          else if (/^\/api\/projects\/\d+$/.test(p)) data = state.albums.find(album => album.id === Number(p.split('/').at(-1))) || {};
          else if (/\/previews$/.test(p)) data = { list: [] };
          else if (p === '/api/photos') data = { list: [], total: 0, hasMore: false };
          return route.fulfill({ json: data });
        });
        const page = await context.newPage(); page.setDefaultTimeout(12000);
        page.on('pageerror', error => errors.push(error.message));
        const dock = () => page.locator('.album-action-bar--workspace');
        const go = async folder => { await page.goto(base + (folder ? `/?folder=${folder}` : '')); await dock().waitFor(); };
        const openCreate = async () => {
          await dock().evaluate(node => Promise.all(node.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))));
          const primary = dock().getByRole('button', { name: '新建相册或文件夹' });
          // The glass toolbar scales on hover and press. Sample the button in the same
          // frame as each inset write, including the modal's initial ResizeObserver pass.
          const measurement = await primary.evaluateHandle(button => {
            const widths = new WeakMap();
            const observer = new MutationObserver(records => {
              for (const { target } of records) {
                if (target.matches('.album-form-modal') && target.style.getPropertyValue('--album-dock-inset')) {
                  widths.set(target, button.getBoundingClientRect().width);
                }
              }
            });
            observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['style'] });
            return { widths, observer };
          });
          await primary.click();
          const modal = page.getByRole('dialog', { name: '新建', exact: true }); await modal.waitFor();
          assert.equal(await dock().getAttribute('inert'), ''); assert.equal(await dock().isVisible(), false);
          const { originWidth, buttonWidth } = await modal.evaluate((node, { widths, observer }) => {
            observer.disconnect();
            const [, right, , left] = node.style.getPropertyValue('--album-dock-inset').trim().split(/\s+/).map(Number.parseFloat);
            const renderedWidth = node.getBoundingClientRect().width;
            return { originWidth: renderedWidth - (left + right) * renderedWidth / node.offsetWidth, buttonWidth: widths.get(node) };
          }, measurement);
          await measurement.dispose();
          assert.ok(Math.abs(originWidth - buttonWidth) < 1, `form animation uses the actual primary button ref: ${JSON.stringify({ originWidth, buttonWidth })}`);
          return modal;
        };
        const closeCreate = async modal => {
          await modal.getByRole('button', { name: '取消', exact: true }).click();
          if (width === 390) {
            await page.locator('.album-form-modal.is-leaving').waitFor();
            assert.equal(await page.locator('#root').evaluate(node => node.inert), true, 'page remains locked during the exit animation');
          }
          await modal.waitFor({ state: 'detached' }); await dock().waitFor();
          assert.equal(await page.locator('#root').evaluate(node => node.inert), false);
        };
        const choose = async (kind, name) => {
          const role = style === 'glass' ? 'checkbox' : 'button';
          const item = page.getByRole(role, { name: `选择${kind} ${name}`, exact: true });
          if (role === 'checkbox') await item.check(); else await item.click();
        };
        // Block only the lazy view. Catalog I/O must not wait for JS parsing or rendering.
        const release = Promise.withResolvers();
        let reads = 0;
        const watch = req => { if (new URL(req.url()).pathname === '/api/album-desktop') reads++; };
        page.on('request', watch);
        await page.route('**/bundle.album-desktop.*.js', async route => {
          await release.promise;
          await route.continue();
        }, { times: 1 });
        const catalog = page.waitForRequest(req => new URL(req.url()).pathname === '/api/album-desktop', { timeout: 5000 });
        try {
          const [, , req] = await Promise.all([page.goto(base, { waitUntil: 'domcontentloaded' }),
            page.waitForRequest('**/bundle.album-desktop.*.js'), catalog]);
          assert.equal(req.headers()['x-mamage-unit-id'], '1');
        } finally {
          release.resolve();
        }
        await dock().waitFor();
        page.off('request', watch);
        assert.equal(reads, 1, 'the view must reuse the first catalog request');
        assert.deepEqual(writes, []);
        assert.equal(await dock().getByRole('button').count(), 2);
        assert.equal(await page.locator('.acp-page-heading, .acp-column-toolbar').getByRole('button', { name: /新建/ }).count(), 0);
        let modal = await openCreate();
        assert.match(await modal.innerText(), /创建到.*小组空间/s);
        await closeCreate(modal);
        await dock().getByRole('button', { name: '选择', exact: true }).click();
        assert.equal(await dock().getByRole('button', { name: '删除所选内容' }).count(), 0);
        await choose('文件夹', 'Root Folder');
        await dock().getByRole('button', { name: '完成选择，已选 1 项' }).waitFor();
        await dock().getByRole('button', { name: '删除所选内容' }).click();
        assert.match(await page.getByRole('dialog').innerText(), /不会删除相册或照片/);
        assert.deepEqual(deletes, []);
        failSaves = true;
        await page.getByRole('dialog').getByRole('button', { name: '确认删除文件夹', exact: true }).click();
        await page.getByRole('dialog').getByRole('alert').waitFor();
        assert.ok(state.groups.some(group => group.id === 'root'));
        const rootSelection = page.getByRole(style === 'glass' ? 'checkbox' : 'button', { name: '选择文件夹 Root Folder', exact: true });
        assert.equal(await rootSelection.count(), 1, 'failed folder saves must retain the visible folder');
        if (style === 'glass') assert.ok(await rootSelection.isChecked());
        else assert.equal(await rootSelection.getAttribute('aria-pressed'), 'true');
        assert.deepEqual(deletes, [], 'folder deletion must never request album DELETE');
        await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
        await dock().getByRole('button', { name: '完成选择，已选 1 项' }).waitFor();
        failSaves = false;
        await dock().getByRole('button', { name: /完成选择/ }).click();

        modal = await openCreate();
        await modal.getByRole('button', { name: '文件夹', exact: true }).click();
        await modal.getByRole('textbox', { name: /文件夹名称/ }).fill('Retry Folder');
        failSaves = true;
        await modal.getByRole('button', { name: '创建文件夹', exact: true }).click();
        await page.getByText(/文件夹尚未保存，名称已保留/).last().waitFor();
        assert.ok(await modal.isVisible());
        const attemptedIds = writes.flatMap(write => (write.groups || []).filter(group => group.name === 'Retry Folder').map(group => group.id));
        assert.equal(new Set(attemptedIds).size, 1);
        failSaves = false;
        await modal.getByRole('button', { name: '创建文件夹', exact: true }).click();
        await modal.waitFor({ state: 'detached' }); await dock().waitFor();
        assert.equal(state.groups.filter(group => group.name === 'Retry Folder').length, 1);
        assert.equal(state.groups.find(group => group.name === 'Retry Folder').parentId, null);

        await go(); modal = await openCreate();
        await modal.getByRole('textbox', { name: /相册名称/ }).fill('Root Album');
        await modal.getByRole('button', { name: '创建', exact: true }).click();
        await modal.waitFor({ state: 'detached' }); await dock().waitFor();
        assert.equal(creates.at(-1).projectName, 'Root Album');
        assert.ok(state.groups.every(group => !group.projectIds.includes(101)), 'root albums are unfiled');

        await go('root'); modal = await openCreate();
        assert.match(await modal.innerText(), /Root Folder/);
        await modal.getByRole('textbox', { name: /相册名称/ }).fill('Nested Album');
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
        await modal.locator('input[type=file]').setInputFiles({ name: 'nested-upload.png', mimeType: 'image/png', buffer: png });
        await Promise.all([
          page.waitForResponse(response => response.url().includes('/api/album-desktop/state') && response.request().method() === 'PUT'),
          modal.getByRole('button', { name: '创建', exact: true }).click(),
        ]);
        for (let i = 0; i < 100 && !releaseUpload; i++) await page.waitForTimeout(50);
        assert.ok(releaseUpload, 'staged media must reach the upload endpoint after album creation');
        assert.ok(await modal.isVisible(), 'creation updates must not unmount the selected upload');
        assert.ok(await modal.getByRole('button', { name: /创建/, exact: false }).last().isDisabled());
        assert.match(uploads[0], /nested-upload\.png/);
        assert.match(uploads[0], /name="projectId"\r\n\r\n102/);
        releaseUpload(); releaseUpload = null;
        await modal.waitFor({ state: 'detached' }); await dock().waitFor();
        assert.ok(state.groups.find(group => group.id === 'root').projectIds.includes(102));
        assert.equal(uploads.length, 1); assert.equal(creates.filter(item => item.projectName === 'Nested Album').length, 1);
        await go('depth5'); modal = await openCreate();
        await modal.getByRole('button', { name: '文件夹', exact: true }).click();
        await modal.getByRole('textbox', { name: /文件夹名称/ }).fill('Forbidden Sixth Level');
        const beforeDepth = writes.length;
        await modal.getByRole('button', { name: '创建文件夹', exact: true }).click();
        await page.getByText('最多支持 5 级文件夹', { exact: true }).waitFor();
        assert.equal(writes.length, beforeDepth); await closeCreate(modal);

        await go('root');
        await dock().getByRole('button', { name: '选择', exact: true }).click();
        await page.getByRole('toolbar', { name: '所选内容操作' }).getByRole('button', { name: '全选', exact: true }).click();
        const expected = style === 'glass' ? 25 : 29;
        await dock().getByRole('button', { name: `完成选择，已选 ${expected} 项` }).waitFor();
        const sharedSelection = page.getByRole(style === 'glass' ? 'checkbox' : 'button', { name: '选择相册 Album 27', exact: true });
        if (style === 'glass') {
          await page.getByRole('button', { name: '加载更多', exact: true }).click();
          await sharedSelection.waitFor();
          await dock().getByRole('button', { name: '完成选择，已选 25 项' }).waitFor();
          await page.getByRole('toolbar').getByRole('button', { name: '全选', exact: true }).click();
        }
        await sharedSelection.and(page.locator(style === 'glass' ? ':checked, [aria-checked="true"]' : '[aria-pressed="true"]')).waitFor();
        assert.equal(await dock().getByRole('button', { name: '删除所选内容' }).count(), 0, 'shared albums cannot be deleted even by an administrator');
        await dock().getByRole('button', { name: /完成选择/ }).click();
        await dock().getByRole('button', { name: '选择', exact: true }).click();
        await choose('相册', 'Album 1');
        const selection = dock().getByRole('toolbar', { name: '所选内容操作' });
        assert.equal(await selection.getByRole('button').count(), 6, 'single editable album exposes every applicable action');
        assert.equal(await dock().getByRole('button', { name: '新建相册或文件夹' }).count(), 0);
        assert.equal(await dock().locator('[data-glass-host]').count(), 1, 'the selection controls share a single glass surface');
        for (const layoutWidth of [...new Set([width, 320])]) {
          await page.setViewportSize({ width: layoutWidth, height: 960 });
          const buttons = await selection.getByRole('button').evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()));
          assert.ok(buttons.every(({ top, left, right, width, height }) => Math.abs(top - buttons[0].top) < 1 &&
            left >= 0 && right <= layoutWidth + 1 && width >= 44 && height >= 44), 'every control is reachable on one row');
          if (artifacts) await page.screenshot({ path: path.join(artifacts, `selection-${style}-${layoutWidth}.png`), animations: 'disabled' });
        }
        await page.setViewportSize({ width, height: 960 });
        await choose('相册', 'Album 2'); await choose('文件夹', 'Child Folder');
        failDelete = 2;
        await dock().getByRole('button', { name: '删除所选内容' }).click();
        modal = page.getByRole('dialog', { name: '确认删除相册' });
        await modal.getByRole('button', { name: '确认删除所选内容' }).click();
        await modal.getByRole('alert').waitFor();
        assert.deepEqual(deletes, [1, 2]);
        assert.ok(!state.albums.some(album => album.id === 1));
        assert.ok(state.albums.some(album => album.id === 2));
        assert.ok(state.albums.some(album => album.id === 27));
        assert.ok(state.groups.some(group => group.id === 'child'));
        assert.equal(state.groups.find(group => group.id === 'depth3').parentId, 'child');
        assert.ok(state.albums.some(album => album.id === 29));
        assert.equal(await modal.getByText('Album 1', { exact: true }).count(), 0, 'successful deletions are not retried');
        for (const [kind, name] of [['相册', 'Album 2'], ['文件夹', 'Child Folder']]) {
          const retained = page.getByRole(style === 'glass' ? 'checkbox' : 'button', { name: `选择${kind} ${name}`, exact: true });
          if (style === 'glass') assert.ok(await retained.isChecked(), 'failed entries stay selected');
          else assert.equal(await retained.getAttribute('aria-pressed'), 'true', 'failed entries stay selected');
        }
        failDelete = null;
        failSavesAfterDelete = true;
        await modal.getByRole('button', { name: '确认删除所选内容' }).click();
        modal = page.getByRole('dialog', { name: '删除文件夹', exact: true });
        await modal.getByRole('alert').waitFor();
        assert.deepEqual(deletes, [1, 2, 2]);
        assert.ok(!state.albums.some(album => album.id === 2), 'successful album DELETE is irreversible even when desktop save fails');
        assert.ok(state.groups.some(group => group.id === 'child'));
        assert.equal(state.groups.find(group => group.id === 'depth3').parentId, 'child');
        const childSelection = page.getByRole(style === 'glass' ? 'checkbox' : 'button', { name: '选择文件夹 Child Folder', exact: true });
        assert.equal(await childSelection.count(), 1, 'failed mixed save must retain the visible folder');
        if (style === 'glass') assert.ok(await childSelection.isChecked());
        else assert.equal(await childSelection.getAttribute('aria-pressed'), 'true');
        assert.equal(await page.getByRole(style === 'glass' ? 'checkbox' : 'button', { name: '选择相册 Album 2', exact: true }).count(), 0);
        failSavesAfterDelete = false; failSaves = false;
        await modal.getByRole('button', { name: '确认删除所选内容' }).click();
        await modal.waitFor({ state: 'detached' }); await dock().waitFor();
        assert.deepEqual(deletes, [1, 2, 2]);
        assert.ok(!state.groups.some(group => group.id === 'child'));
        assert.equal(state.groups.find(group => group.id === 'depth3').parentId, 'root');
        assert.ok(state.albums.some(album => album.id === 29), 'folder deletion never deletes contained albums');

        await go();
        if (style === 'glass' && width < 821) await page.getByRole('button', { name: '打开相册目录' }).click();
        const directory = style === 'classic' ? page.locator('.acp-column-utility') : width < 821 ? page.getByRole('dialog') : page.locator('.acp-sidebar');
        await directory.getByRole('button', { name: /未归类/ }).click();
        await dock().waitFor(); modal = await openCreate();
        assert.match(await modal.innerText(), /创建到.*小组空间/s); await closeCreate(modal);
        await dock().getByRole('button', { name: '选择', exact: true }).click();
        await choose('相册', 'Root Album');
        await dock().getByRole('button', { name: '完成选择，已选 1 项' }).waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no horizontal overflow');
        if (style === 'classic') {
          const bottom = await page.locator('.acp-column-path').evaluate(node => node.getBoundingClientRect().bottom);
          const controls = await page.getByRole('toolbar', { name: '所选内容操作' }).boundingBox();
          assert.ok(bottom <= controls.y, 'column navigation must remain above the selection toolbar');
        }
        if (artifacts) await page.screenshot({ path: path.join(artifacts, `unfiled-${style}-${width}.png`) });

        const emptyAlbum = { id: 30, name: 'Empty QA Album', title: 'Empty QA Album', count: 0, canEdit: true };
        state.albums.push(emptyAlbum);
        state.groups.find(group => group.id === 'other').projectIds.push(emptyAlbum.id);
        const albumActions = page.getByRole('button', {
          name: `${style === 'glass' ? '更多操作' : '文件操作'} ${emptyAlbum.name}`, exact: true,
        });
        await go('other');
        await albumActions.waitFor();
        if (width === 390) {
          const { width: buttonWidth, height } = await albumActions.boundingBox();
          assert.ok(buttonWidth >= 44 && height >= 44);
          const x = style === 'glass' ? buttonWidth - 3 : buttonWidth / 2;
          await albumActions.click({ position: { x, y: height - 3 } });
        } else await albumActions.click();
        const albumMenu = page.getByRole('menu', { name: style === 'glass' ? `相册操作 ${emptyAlbum.name}` : `${emptyAlbum.name}操作`, exact: true });
        const deleteAlbum = albumMenu.getByRole('menuitem', { name: '删除相册', exact: true });
        await deleteAlbum.click({ timeout: 3500 });
        modal = page.getByRole('dialog', { name: '确认删除相册', exact: true });
        await modal.getByText(emptyAlbum.name, { exact: true }).waitFor();
        assert.ok(!deletes.includes(emptyAlbum.id), 'opening confirmation never sends DELETE');
        await modal.getByRole('button', { name: '取消', exact: true }).click();
        await modal.waitFor({ state: 'detached' });
        assert.ok(!deletes.includes(emptyAlbum.id));
        await albumActions.click();
        if (style === 'classic') {
          await albumMenu.waitFor();
          await page.locator('.acp-column-rail').dispatchEvent('scroll');
          assert.ok(await albumMenu.isVisible(), 'A delayed scroll event with a stationary trigger must not dismiss its menu');
        }
        await deleteAlbum.click();
        const confirmAlbumDelete = modal.getByRole('button', { name: '确认删除相册', exact: true });
        assert.match(await confirmAlbumDelete.getAttribute('class'), /mamage-button-danger/);
        wrongDeleteReceipt = emptyAlbum.id;
        await confirmAlbumDelete.click();
        await modal.getByRole('alert').getByText('未收到删除确认，请刷新后查看相册是否还在', { exact: true }).waitFor({ timeout: 3500 });
        assert.ok(await albumActions.isVisible(), 'a response for a different album must not remove the card');
        assert.ok(state.groups.find(group => group.id === 'other').projectIds.includes(emptyAlbum.id));
        wrongDeleteReceipt = null;
        await confirmAlbumDelete.click();
        await modal.waitFor({ state: 'detached' });
        await albumActions.waitFor({ state: 'detached' });
        assert.equal(deletes.filter(id => id === emptyAlbum.id).length, 2);
        assert.ok(!state.groups.find(group => group.id === 'other').projectIds.includes(emptyAlbum.id));

        const receivedAlbum = { ...emptyAlbum, isShared: true };
        state.albums.push(receivedAlbum);
        state.sharedAlbums.push(receivedAlbum);
        state.groups.find(group => group.id === 'other').projectIds.push(emptyAlbum.id);
        await go('other');
        await albumActions.press('Enter');
        await albumMenu.waitFor();
        assert.equal(await deleteAlbum.count(), 0, 'A received share cannot be deleted from the card menu');
        await page.keyboard.press('Escape');
        receivedAlbum.isShared = false;
        state.sharedAlbums = state.sharedAlbums.filter(album => album.id !== receivedAlbum.id);
        state.canDeleteFolders = false;
        await go('other');
        if (style === 'classic' && width === 390) {
          // Enter focuses the button and can scroll it into view, masking a late initial alignment.
          const inView = await albumActions.evaluate(button => {
            const rail = button.closest('.acp-column-rail').getBoundingClientRect();
            const rect = button.getBoundingClientRect();
            return rect.left >= rail.left && rect.right <= rail.right;
          });
          assert.ok(inView, 'a deep-linked folder must be visible before keyboard focus');
        }
        await albumActions.press('Enter');
        await albumMenu.waitFor();
        assert.equal(await deleteAlbum.count(), 0);
        await page.keyboard.press('Escape');
        state.groups.find(group => group.id === 'other').canEdit = false;
        state.groups.find(group => group.id === 'other').createdBy = 8;
        await go('other'); modal = await openCreate();
        assert.equal(await modal.getByRole('group', { name: '新建类型' }).count(), 0, 'cannot create albums inside an uneditable parent');
        await modal.getByRole('textbox', { name: /文件夹名称/ }).fill('Own Child Folder');
        await modal.getByRole('button', { name: '创建文件夹', exact: true }).click();
        await modal.waitFor({ state: 'detached' }); await dock().waitFor();
        assert.equal(state.groups.find(group => group.name === 'Own Child Folder').parentId, 'other', 'existing collaborator folder creation rules are preserved');
        allowAlbum = false;
        await go(); modal = await openCreate();
        assert.equal(await modal.getByRole('group', { name: '新建类型' }).count(), 0);
        await modal.getByRole('textbox', { name: /文件夹名称/ }).waitFor(); await closeCreate(modal);
        await dock().getByRole('button', { name: '选择', exact: true }).click();
        await choose('文件夹', 'Root Folder');
        assert.equal(await dock().getByRole('button', { name: '删除所选内容' }).count(), 0, 'a forged projects.delete permission does not grant workspace admin rights');
        state.canOrganize = false; await go();
        assert.ok(await dock().getByRole('button', { name: '新建相册或文件夹' }).isDisabled());
        assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
        results.push({ style, width, rootFolderUnfiledDock: true, creationRetry: true, stagedUploadRetained: true, depthLimit: true, selectionScope: true, partialDeleteSafety: true, failedFolderSaveRetainsSelection: true, failedMixedSaveRetainsFolder: true, directAlbumDelete: true, permissions: true });
      } catch (error) {
        if (artifacts && context.pages()[0]) await context.pages()[0].screenshot({ path: path.join(artifacts, `failure-${style}-${width}.png`), fullPage: true });
        console.error({ style, width, errors, unexpected, deletes }); throw error;
      } finally { releaseUpload?.(); await context.close(); }
    }
    console.log(JSON.stringify({ passed: true, fixtureOnly: true, results }));
  } finally { await close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
