const serveMedia = require('./fixtures/media-response.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = process.env.PLAYWRIGHT_MODULE ? require(process.env.PLAYWRIGHT_MODULE) : runtime('playwright');
const { PNG } = runtime('pngjs');
const sharp = runtime('sharp');
const { loadObservedStyleLibrary } = require('../../server/lib/wechat_observed_styles');
const { templateFromSource } = require('../../server/lib/wechat_observed_gallery_templates');
const dist = process.env.NAV_DIST ? path.resolve(process.env.NAV_DIST) : path.resolve(__dirname, '../dist');

async function activeWriterKey(page) {
  const article = await page.evaluate(() => JSON.parse(localStorage.getItem('mamage.wechat.workflow.v1:7:1:active-article')));
  assert.ok(article, 'A draft is open');
  return 'mamage.aiNewsWriter.draft.v2:7:1:article:' + article;
}

async function main() {
  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#859da9' } }).jpeg().toBuffer();
  const layoutLibrary = await loadObservedStyleLibrary({ query: async () => [[]] }, { enabled: true, orgId: 1, unitId: 1 });
  const graduateArtwork = layoutLibrary.brandImageSets.find(set => set.id === 'graduate-union').assets;
  const academyArtwork = layoutLibrary.brandImageSets.find(set => set.id === 'academy').assets;
  const brandArtwork = [...graduateArtwork, ...academyArtwork];
  const tracks = Array.from({ length: 9 }, (_, index) =>
    `<image href="https://mmbiz.qpic.cn/example/${index % 8}" x="${640 * index}" y="0" width="640" height="480"></image>`).join('');
  const carousel = templateFromSource(`<svg viewBox="0 0 640 480"><g><animateTransform attributeName="transform" type="translate"
    values="0 0;-5120 0" begin="0s" dur="24s" repeatCount="indefinite"></animateTransform>${tracks}</g></svg>`,
  { id: 32, current_revision_id: 1, title: '轮播测试' }, 'carousel');
  layoutLibrary.blocks.push(carousel);
  const photos = Array.from({ length: 80 }, (_, i) => ({ id: 101 + i, projectId: 1, title: `Photo ${i + 1}`,
    projectName: 'Campus Album', type: 'normal', url: '/api/image/test.jpg', thumbUrl: '/api/image/test.jpg',
    width: 640, height: 480, unitId: 1, photographerId: 7, aiStatus: 'done' }));
  const album = { id: 1, name: 'Campus Album', title: 'Campus Album', count: photos.length,
    unitId: 1, adminId: 7, canEdit: true, groups: ['events'], images: photos, coverThumbUrl: '/api/image/test.jpg' };
  const groups = [{ id: 'campus', name: 'Campus Folder', parentId: null, projectIds: [] },
    { id: 'events', name: 'Events Folder', parentId: 'campus', projectIds: [1] }]
    .map(g => ({ ...g, kind: 'manual', createdBy: 7, canEdit: true }));
  const server = http.createServer((req, res) => {
    const file = path.join(dist, new URL(req.url, 'http://fixture').pathname);
    const entry = /^\/share(?:\/|$)/.test(new URL(req.url, 'http://fixture').pathname) && fs.existsSync(path.join(dist, 'public-share.html')) ? 'public-share.html' : 'index.html';
    const target = file.startsWith(dist + '/') && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, entry);
    res.setHeader('Content-Type', target.endsWith('.js') ? 'application/javascript' : target.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const results = [];
  const screenshotDir = path.resolve(__dirname, '../../../.local/navigation-qa');
  fs.mkdirSync(screenshotDir, { recursive: true });
  const openWechatDraft = async page => {
    await page.goto(base + '/function/wechat-composer');
    await page.getByRole('button', { name: '新建推文', exact: true }).click();
    await page.getByRole('button', { name: 'AI 工作流', exact: true }).click();
    await page.getByRole('heading', { name: '公众号内容稿', exact: true }).waitFor();
  };
  async function openStationPreview(page) {
    await page.getByTitle('展开中转预览').click();
    const panel = page.locator('.transfer-preview-panel');
    // The preview loads on first use. count() does not wait for the list to mount.
    await panel.waitFor();
    return panel;
  }
  async function checkStationTabs(page, origin) {
    const other = await page.context().newPage();
    const tabs = [page, other];
    // Background tabs may receive their storage event after the next local action.
    await Promise.all(tabs.map(async tab => {
      await tab.addInitScript(() => window.addEventListener('storage', event => {
        if (window.deferStationEvents && event.key === 'photo-transfer-selection:7:unknown:1') event.stopImmediatePropagation();
      }, true));
      await tab.goto(origin);
      await tab.getByTitle('中转站', {exact:true}).waitFor();
      await tab.evaluate(() => { window.deferStationEvents = true; });
    }));
    if (origin !== base) {
      assert.deepEqual(await page.evaluate(() => [window.isSecureContext, Boolean(navigator.locks), Boolean(window.indexedDB)]), [false,false,true]);
    }
    const drop = (tab, ids) => tab.locator('.station-launcher').evaluate((element, batch) => {
      const transfer = new DataTransfer();
      transfer.setData('application/x-mamage-photo', JSON.stringify(batch.map(id=>({id,url:'/api/image/test.jpg'}))));
      element.dispatchEvent(new DragEvent('drop', {dataTransfer:transfer, bubbles:true, cancelable:true}));
    }, ids);
    const stored = tab => tab.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1') || '[]').map(item=>Number(item.id)));
    await drop(page, [1]);
    await page.getByText('已存入 1 项',{exact:true}).waitFor();
    await drop(other,[2]);
    await other.getByText('已存入 1 项',{exact:true}).waitFor();
    assert.deepEqual(await stored(page), [1,2], 'An unprocessed storage event must not erase a different tab’s addition');
    await Promise.all([drop(page, [3,4]), drop(other, [4,5])]);
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).length === 5);
    assert.deepEqual((await stored(page)).sort((a,b)=>a-b),[1,2,3,4,5]);
    await page.reload();
    await page.getByTitle('中转站', {exact:true}).click();
    const rows = (await openStationPreview(page)).locator('.transfer-media-item');
    assert.equal(await rows.count(),5);
    await page.evaluate(() => {window.deferStationEvents = true;});
    await drop(other,[6]);
    await other.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).some(item=>Number(item.id)===6));
    await rows.first().getByRole('button',{name:'移出中转站'}).click();
    await page.waitForFunction(() => !JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).some(item=>Number(item.id)===1));
    assert.deepEqual((await stored(page)).sort((a,b)=>a-b),[2,3,4,5,6]);
    await page.locator('.transfer-preview-panel').getByRole('button',{name:'返回',exact:true}).click();
    await page.getByTitle('清空中转站').click();
    await page.getByRole('dialog').getByText('清空中转站？').waitFor();
    await drop(other,[7]);
    await other.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).some(item=>Number(item.id)===7));
    await page.getByRole('dialog').getByRole('button',{name:'清空',exact:true}).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).length === 1);
    assert.deepEqual(await stored(page), [7], 'Confirmation only removes the items the user saw');
    await drop(other,Array.from({length:998},(_,i)=>100+i));
    await other.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).length === 999);
    await Promise.all([drop(page,[2001]),drop(other,[2002])]);
    await Promise.any(tabs.map(tab=>tab.getByText('空间已满，1 项未存入',{exact:true}).waitFor()));
    const full = await stored(page);
    assert.equal(new Set(full).size,1000);
    assert.equal(full.filter(id=>id===2001 || id===2002).length,1);
    await other.close();
  }

  const checks = {
    async albumMetadataEdit(page) {
      await page.goto(base + '/?projectId=1');
      await page.getByRole('button', {name: '打开功能', exact: true}).click();
      await page.getByRole('button', {name: '修改相册信息'}).click();
      const dialog = page.getByRole('dialog', {name: '编辑相册'});
      await dialog.waitFor();
      assert.equal(await dialog.locator('.mamage-dtp-value').innerText(), '2026-01-01', 'Existing calendar day survives a western time zone');
      await dialog.getByLabel('相册名称', {exact: false}).fill('重命名的跨年活动');
      const saved = page.waitForRequest(req => req.url().endsWith('/api/projects/1/update') && req.method() === 'POST');
      await dialog.getByRole('button', {name: '保存', exact: true}).click();
      assert.deepEqual((await saved).postDataJSON(), {projectName: '重命名的跨年活动'});
      await dialog.waitFor({state: 'detached'});
    },
    async smartFolderLayouts(page) {
      await page.goto(base);
      const name = '今年重点活动';
      const card = page.locator('article.acp-collection').filter({has:page.getByRole('button',{name:'打开文件夹 '+name,exact:true})});
      await card.waitFor();
      const covers = card.locator('.acp-fan-cover');
      assert.equal(await covers.count(), 2);
      await card.scrollIntoViewIfNeeded();
      const filledCover = card.getByRole('button', {name:'预览相册 开学活动', exact:true});
      await filledCover.locator('img:not(.acp-fan-cover-loading)').waitFor();
      const emptyCover = card.getByRole('button', {name:'预览相册 毕业活动', exact:true});
      await emptyCover.locator('.acp-fan-cover-placeholder').waitFor();
      assert.equal(await covers.locator('.acp-fan-cover-placeholder').count(), 1);
      assert.equal(await emptyCover.locator('img').count(), 0);
      assert.ok((await emptyCover.boundingBox()).width >= 44, 'Albums without images keep a usable cover target');
      await covers.first().focus();
      const stage = card.locator('.acp-fan-stage');
      await stage.scrollIntoViewIfNeeded();
      const box = await stage.boundingBox();
      await page.mouse.move(box.x + box.width * .2, box.y + 25);
      await page.mouse.move(box.x + box.width * .8, box.y + 25);
      await page.waitForFunction(() => document.activeElement?.closest('.acp-collection')?.querySelector('.acp-fan-cover:last-child')?.classList.contains('is-active'));
      await page.keyboard.press('ArrowRight');
      assert.ok(await covers.last().evaluate(node => node === document.activeElement), 'Arrow keys should move from the focused cover after a mouse preview');
      await page.keyboard.press('Home');
      assert.ok(await covers.first().evaluate(node => node === document.activeElement));
      await page.keyboard.press('Escape');
      assert.ok(await card.locator('.acp-collection-label').evaluate(node => node === document.activeElement));
      assert.equal(await page.locator('.acp-sidebar .acp-folder-link').filter({hasText:name}).locator('small').innerText(), '2');
      assert.match(await page.locator('.acp-pins-grid [data-collection-id="term"]').innerText(), /2 册/);
      const more = card.getByRole('button',{name:'更多操作 '+name});
      await more.focus();
      await more.press('ArrowDown');
      const menu = page.getByRole('menu',{name:'文件夹操作 '+name});
      await menu.waitFor();
      assert.equal(await menu.getByRole('menuitem',{name:'共享文件夹'}).count(),0);
      const actions = menu.getByRole('menuitem');
      await page.keyboard.press('End');
      assert.ok(await actions.last().evaluate(node=>node===document.activeElement));
      await page.keyboard.press('ArrowDown');
      assert.ok(await actions.first().evaluate(node=>node===document.activeElement));
      await page.keyboard.press('ArrowUp');
      assert.ok(await actions.last().evaluate(node=>node===document.activeElement));
      await page.keyboard.press('Escape');
      assert.ok(await more.evaluate(node=>node===document.activeElement));
      assert.equal(await page.locator('.acp-sidebar .acp-folder-link').filter({hasText:'Campus Folder'}).locator('small').innerText(), '1');
      const side = page.locator('.acp-sidebar');
      await page.emulateMedia({reducedMotion:'no-preference'});
      await side.getByRole('button',{name:'小组空间',exact:true}).click();
      await page.waitForFunction(() => document.querySelector('main[data-desktop-section="desktop"] > .acp-section-spotlight')?.getAnimations().length > 0);
      await page.emulateMedia({reducedMotion:'reduce'});
      await side.getByRole('button',{name:'我的置顶',exact:true}).click();
      await side.getByRole('button',{name:'小组空间',exact:true}).click();
      await page.locator('main[data-desktop-section="desktop"] > .acp-section-spotlight.is-located').waitFor({state:'attached'});
      assert.equal(await page.locator('[data-desktop-section="pins"] .is-located').count(), 0);
      await card.locator('.acp-collection-label').click();
      assert.deepEqual((await page.locator('.desktop-album[data-album-id]').evaluateAll(rows=>rows.map(row=>Number(row.dataset.albumId)))).sort(), [1,2]);
      const albumMore = page.locator('.desktop-album[data-album-id="1"]')
        .getByRole('button', { name: '更多操作 开学活动', exact: true });
      const albumMenu = page.getByRole('menu', {name:'相册操作 开学活动'});
      await albumMore.focus();
      await albumMore.press('ArrowUp');
      await albumMenu.waitFor();
      assert.ok(await albumMenu.locator('[role^="menuitem"]').last().evaluate(node=>node===document.activeElement));
      await page.keyboard.press('Escape');
      assert.ok(await albumMore.evaluate(node=>node===document.activeElement));
      await albumMore.press('ArrowDown');
      await albumMenu.waitFor();
      const firstAlbumAction = await albumMenu.locator('[role^="menuitem"]').first().elementHandle();
      await page.waitForFunction(action => action === document.activeElement, firstAlbumAction);
      await page.keyboard.press('Tab');
      await albumMenu.waitFor({state:'detached'});
      await page.evaluate(()=>{ document.body.style.minHeight='300vh'; });
      await albumMore.click();
      await albumMenu.waitFor();
      await page.evaluate(()=>window.scrollBy({top:60,behavior:'instant'}));
      await albumMenu.waitFor({state:'detached'});
      await page.evaluate(()=>{ document.body.style.removeProperty('min-height'); window.scrollTo({top:0,behavior:'instant'}); });
      await page.evaluate(() => localStorage.setItem('mamage-folder-style:v1:7','classic'));
      await page.reload();
      const column = page.getByRole('region',{name:name+'内容'});
      await column.locator('.acp-column-row-main').first().waitFor();
      assert.deepEqual((await column.locator('.acp-column-row-main').evaluateAll(rows=>rows.map(row=>Number(row.dataset.entryId)))).sort(), [1,2]);
    },
    async rootAlbumSelection(page) {
      const imports = [], shareRequests = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname === '/api/projects/import-status') imports.push(url.searchParams.get('ids'));
        if (url.pathname.endsWith('-shares/sent')) shareRequests.push(url.pathname);
      });
      await page.goto(base);
      const root = page.locator('#desktop-root-albums');
      const dock = page.getByRole('navigation',{name:'小组空间底部操作'});
      await root.locator('.desktop-album').first().waitFor();
      const cardDate = id => root.locator('.desktop-album').filter({has:page.getByRole('button',{name:'更多操作 顶层活动 ' + id,exact:true})}).locator('.project-card__date');
      assert.equal(await cardDate(3).getAttribute('title'), '开展于 2026-01-01');
      assert.equal(await cardDate(4).getAttribute('title'), '创建于 2026-01-08');
      await dock.getByRole('button',{name:'选择',exact:true}).click();
      await root.getByRole('checkbox',{name:'选择相册 顶层活动 12',exact:true}).check();
      await dock.getByRole('button',{name:'完成选择，已选 1 项'}).waitFor();
      await page.getByRole('toolbar',{name:'所选内容操作'}).getByRole('button',{name:'全选',exact:true}).click();
      const selection = dock.getByRole('toolbar', { name: '所选内容操作' });
      const done = selection.getByRole('button', { name: '完成选择，已选 25 项' });
      const clear = selection.getByRole('button', { name: '取消全选', exact: true });
      await done.waitFor(); // 24 distinct visible albums and one root folder.
      const activeButtons = await selection.getByRole('button').evaluateAll(buttons => buttons.map(button => ({
        name: button.getAttribute('aria-label'),
        animatingText: Boolean(button.querySelector('[data-glass-in], [data-glass-letter]')),
        visibleText: [...button.querySelectorAll('span')].some(text => text.textContent.trim() && text.getBoundingClientRect().width),
      })));
      assert.ok(activeButtons.every(button => button.visibleText && !button.animatingText), JSON.stringify(activeButtons));
      const firstCheck = root.getByRole('checkbox', { name: '选择相册 顶层活动 12', exact: true });
      await firstCheck.locator('canvas').waitFor();
      assert.ok(await firstCheck.isChecked());
      assert.equal(await root.locator('.desktop-album.is-selected .project-card').first().evaluate(card => getComputedStyle(card).outlineOffset), '-1px');
      await clear.press('Enter');
      await selection.getByRole('button', { name: '全选', exact: true }).waitFor();
      // The glass checkbox syncs its controlled value in a separate effect.
      await root.getByRole('checkbox', { name: '选择相册 顶层活动 12', exact: true, checked: false }).waitFor();
      assert.equal(await firstCheck.isChecked(), false);
      assert.deepEqual(shareRequests, [], 'The workspace home does not fetch outgoing share history');
      const visibleIds = () => root.locator('.desktop-album[data-album-id]').evaluateAll(cards =>
        cards.map(card => card.dataset.albumId));
      const firstPageIds = await visibleIds();
      assert.equal(firstPageIds.length, 24);
      assert.deepEqual(imports, [firstPageIds.join(',')], 'The status request contains exactly the displayed grid, excluding pin-only cards');
      await dock.getByRole('button',{name:/完成选择/}).click();
      const nextImports = page.waitForRequest(request => new URL(request.url()).pathname === '/api/projects/import-status');
      await root.getByRole('button',{name:'加载更多'}).click();
      await root.getByRole('button',{name:'更多操作 顶层活动 27'}).waitFor();
      await nextImports;
      await dock.getByRole('button',{name:'选择',exact:true}).click();
      await page.getByRole('toolbar',{name:'所选内容操作'}).getByRole('button',{name:'全选',exact:true}).click();
      await dock.getByRole('button',{name:'完成选择，已选 27 项'}).waitFor();
      const allGridIds = await visibleIds();
      assert.deepEqual(allGridIds.map(Number).sort((a, b) => a - b), Array.from({ length: 26 }, (_, i) => i + 2),
        'The shared album remains in the grid when its current recipient grant is present');
      assert.deepEqual(imports, [firstPageIds.join(','), allGridIds.join(',')]);
      await dock.getByRole('button',{name:/完成选择/}).click();
      await page.locator('.acp-sidebar').getByRole('button',{name:/未归类/}).click();
      await page.locator('.desktop-album[data-album-id="2"]').waitFor();
    },
    async sentFolderSummary(page) {
      const sentAlbums = '**/api/internal-shares/sent';
      await page.route(sentAlbums, route => route.fulfill({status:500,json:{message:'Fixture unavailable'}}));
      await page.goto(base + '/?view=shared');
      await page.getByRole('tab', {name:/我分享的/}).click();
      const card = page.locator('.shared-sent-block .acp-collection').first();
      await card.waitFor();
      assert.match(await card.innerText(), /37 册/);
      assert.match(await card.innerText(), /987 张照片/);
      assert.equal(await card.locator('.acp-fan-cover').count(), 2, 'Only real covers can be previewed');
      const failure = page.getByRole('alert').filter({hasText:'相册分享记录加载失败'});
      await failure.waitFor();
      assert.equal(await page.getByText('你还没有把文件分享给其他小组').count(), 0);
      await page.unroute(sentAlbums);
      await failure.getByRole('button', {name:'重试'}).click();
      await failure.waitFor({state:'detached'});
      await page.locator('.shared-sent-block .acp-share-meta').getByText(/副本已就绪/).waitFor();
      assert.match(await page.getByRole('tab',{name:/我分享的/}).innerText(), /2/);
      await card.locator('.acp-fan-cover').first().click();
      await page.waitForURL(url=>url.searchParams.get('folder')==='campus');
      await page.goto(base);
      const pin = page.locator('#desktop-pins button[data-collection-id="shared-folder:7"]');
      await pin.waitFor();
      assert.match(await pin.innerText(), /37 册/);
      assert.equal(await pin.locator('img[src]').count(), 2);
    },
    async desktopAlbumEdit(page) {
      await page.goto(base + '/?folder=events');
      await page.getByRole('button', {name: '预览相册 Campus Album', exact: true}).click({button: 'right'});
      await page.getByRole('menuitem', {name: '编辑相册'}).click();
      const dialog = page.getByRole('dialog', {name: '编辑相册'});
      assert.equal(await dialog.locator('.mamage-dtp-value').innerText(), '2026-01-01');
      await dialog.getByRole('textbox', {name: /^相册名称/}).fill('主办方重命名');
      const updated = page.waitForRequest(req => req.url().endsWith('/api/projects/1/update') && req.method() === 'POST');
      await dialog.getByRole('button', {name: '保存相册'}).click();
      assert.deepEqual((await updated).postDataJSON(), {projectName: '主办方重命名'});
      await page.getByRole('button', {name: '预览相册 主办方重命名', exact: true}).waitFor();
    },
    async pinCatalog(page) {
      await page.goto(base);
      const manage = async () => {
        await page.locator('#desktop-pins').getByRole('button', { name: /^更多置顶操作/ }).first().click();
        await page.getByRole('menuitem', { name: '管理置顶', exact: true }).click();
      };
      await manage();
      const dialog = page.getByRole('dialog', {name:'我的置顶'});
      const choices = dialog.getByRole('checkbox');
      await choices.first().waitFor();
      const initialCount = await choices.count();
      await choices.first().press('Space');
      const focused = await page.evaluate(() => document.activeElement.tagName);
      console.log('Pin library initial options and focus after checking:', initialCount, focused);
      assert.equal(focused, 'INPUT', 'Adding a pin should keep keyboard focus in available choices');
      assert.equal(await choices.first().evaluate(node => node === document.activeElement), true);
      assert.equal(initialCount, 40, 'Bound the initial candidate list');
      await dialog.getByRole('button', {name:/显示更多/}).click();
      assert.equal(await choices.count(), 80);
      const search = dialog.getByRole('searchbox', {name:'搜索可置顶项目'});
      await search.fill('校庆 访谈');
      assert.equal(await choices.count(), 2);
      await choices.first().press('Space');
      assert.equal(await choices.first().evaluate(node => node === document.activeElement), true);
      await choices.first().press('Space');
      assert.equal(await search.evaluate(node => node === document.activeElement), true);
      await dialog.getByText('没有匹配的可置顶项目').waitFor();
      await dialog.getByRole('button', {name:'取消置顶 校庆校友访谈'}).press('Enter');
      assert.equal(await choices.count(), 1);
      await search.fill('无此项目');
      await dialog.getByText('没有匹配的可置顶项目').waitFor();
      await search.fill('校庆');
      await page.setViewportSize({width:390,height:844});
      await dialog.screenshot({path:path.join(screenshotDir,'pin-catalog-390.png')});
      assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      await dialog.getByRole('button', {name:'关闭',exact:true}).click();
      await manage();
      assert.equal(await search.inputValue(), '');
      assert.equal(await choices.count(), 40);
    },
    async pinnedSort(page) {
      await page.goto(base);
      const grid = page.locator('.acp-pins-grid');
      const album = grid.locator('[data-sort-id="album:1"]');
      const folder = grid.locator('[data-sort-id="group:campus"]');
      const folderLink = folder.getByRole('button', { name: '打开文件夹 Campus Folder', exact: true });
      await folderLink.press('Alt+ArrowLeft');
      const order = () => grid.locator('[data-sort-id]').evaluateAll(cards => cards.map(card => card.dataset.sortId));
      assert.deepEqual(await order(), ['group:campus', 'album:1'], 'Keyboard movement skips unavailable pins');
      // The album moves during drag-over. Drop at the original slot like a pointer,
      // without re-targeting the animated card after it shifts to the left.
      await folderLink.hover();
      const target = await album.boundingBox();
      const x = target.x + target.width * 0.87, y = target.y + target.height / 2;
      await page.mouse.down();
      await page.mouse.move(x, y, {steps: 8});
      await page.mouse.move(x + 1, y);
      await grid.locator('[data-sort-id="album:1"][data-sort-position="after"]').waitFor();
      await page.mouse.up();
      await page.waitForFunction(() => document.querySelector('.acp-pins-grid [data-sort-id]')?.dataset.sortId === 'album:1');
      assert.deepEqual(await order(), ['album:1', 'group:campus']);
    },
    async folders(page) {
      await page.goto(base);
      await page.getByRole('button', { name: '打开文件夹 Campus Folder', exact: true }).click();
      await page.getByRole('button', { name: '打开文件夹 Events Folder', exact: true }).click();
      await page.goBack();
      await page.waitForFunction(() => new URL(location.href).searchParams.get('folder') === 'campus'
        && document.querySelector('.acp-page-heading h1')?.textContent.includes('Campus Folder'));
      await page.goBack();
      await page.getByRole('heading', { name: /小组空间/, level: 1 }).waitFor();
      await page.goForward();
      await page.getByRole('heading', { name: /Campus Folder/, level: 1 }).waitFor();
    },
    async viewer(page) {
      await page.goto(base + '/?folder=events');
      await page.locator('.desktop-album .project-card').first().click();
      await page.locator('[data-photo-id="101"] img').first().click();
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.goBack();
      await page.waitForFunction(() => !document.querySelector('.viewer-overlay') && document.querySelector('.detail-gallery'));
      assert.equal(new URL(page.url()).searchParams.get('projectId'), '1');
      await page.goForward();
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.locator('.viewer-topbar-close').click();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      await page.goBack();
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
    },
    async search(page) {
      await page.goto(base);
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('拿话筒'); await input.press('Enter');
      await page.locator('.app-photo-search-card').first().waitFor();
      assert.equal(new URL(page.url()).searchParams.has('folder'), false, 'Home searches default to global scope');
      await page.locator('.app-photo-search-card').first().getByText('Campus Album', { exact: true }).click();
      await page.locator('[data-photo-id="101"].is-photo-focused').waitFor();
      await page.goBack();
      await page.getByText('“拿话筒”的搜索结果', { exact: true }).waitFor();
      await page.locator('.app-photo-search-card').first().waitFor();
      assert.equal(await input.inputValue(), '拿话筒');
      await page.locator('.mamage-search-clear').click();
      assert.ok(!new URL(page.url()).searchParams.has('q'));
      await page.locator('.app-photo-search-card').first().waitFor({ state: 'hidden' });
      await page.reload();
      assert.equal(await input.inputValue(), '');
      await input.fill('拿话筒'); await input.press('Enter');
      await page.locator('.app-photo-search-card').first().waitFor();
      assert.equal(new URL(page.url()).searchParams.has('folder'), false, 'Home searches default to global scope');
    },
    async searchPresentation(page) {
      const photosSearch = '**/api/photos/search?**';
      await page.route('**/api/projects/list?**', route => route.fulfill({ json: { list: [], total: 0, hasMore: false } }));
      await page.addInitScript(() => localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: innerWidth <= 390, blur: 20 })));
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        let finishSearch;
        const gate = new Promise(resolve => { finishSearch = resolve; });
        await page.route(photosSearch, async route => {
          const related = new URL(route.request().url()).searchParams.has('related');
          if (!related) await gate;
          return route.fulfill({ json: {
            list: related ? photos.slice(0, 2) : [], total: related ? 2 : 0,
            search: { aiUsed: true, chips: ['人物：验收同学', '内容：社团活动'],
              matchType: related ? 'related' : 'strict', relatedAvailable: !related },
          } });
        });
        await page.goto(base + '/?q=' + encodeURIComponent('社团活动 验收同学'), { waitUntil: 'domcontentloaded' });
        const search = page.locator('.app-search-page');
        await search.getByRole('heading', { name: '“社团活动 验收同学”的搜索结果', exact: true }).waitFor();
        try {
          assert.equal(await search.getByRole('status', { name: '检索状态' }).innerText(), '正在搜索…');
          assert.equal(await search.locator('.app-search-insight').count(), 0);
          await search.locator('.search-skeleton').waitFor();
          await page.screenshot({ path: path.join(screenshotDir, `search-loading-${width}.png`), animations: 'disabled' });
        } finally { finishSearch(); }
        const empty = search.locator('.photo-search-empty');
        await empty.getByText('没有完全匹配的照片', { exact: true }).waitFor();
        assert.equal(await search.getByText(/检索完成|已显示 0 张|照片结果/).count(), 0);
        assert.equal(await search.locator('.search-skeleton').count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        await page.screenshot({ path: path.join(screenshotDir, `search-empty-${width}.png`), animations: 'disabled' });
        await empty.getByRole('button', { name: '查看人物相关照片', exact: true }).click();
        await search.getByRole('heading', { name: '找到 2 张照片', exact: true }).waitFor();
        assert.equal(await search.locator('.app-photo-search-card').count(), 2);
        await search.getByRole('button', { name: '返回严格匹配', exact: true }).waitFor();
        await page.screenshot({ path: path.join(screenshotDir, `search-results-${width}.png`), animations: 'disabled' });
        await search.getByRole('button', { name: '返回严格匹配', exact: true }).click();
        await empty.waitFor();
        await page.unroute(photosSearch);
      }
    },
    async unconfirmedSearchPhotos(page) {
      await page.route('**/api/projects/list?**', route => route.fulfill({ json: { list: [], total: 0 } }));
      await page.route('**/api/photos/search?**', route => {
        const params = new URL(route.request().url()).searchParams;
        const unconfirmed = params.has('unconfirmed');
        const second = params.get('page') === '2';
        return route.fulfill({ json: {
          list: unconfirmed ? photos.slice(second ? 2 : 1, second ? 3 : 2) : photos.slice(0, 1),
          total: unconfirmed ? 2 : 1, hasMore: unconfirmed && !second,
          search: { matchType: unconfirmed ? 'unconfirmed' : 'strict',
            visual: { unconfirmedCount: 2, coverageComplete: false, pending: 0 } },
        } });
      });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(base + '/?q=' + encodeURIComponent('红衣服'), { waitUntil: 'domcontentloaded' });
        const result = page.locator('.app-search-page');
        await result.getByRole('heading', { name: '找到 1 张照片' }).waitFor();
        await result.getByRole('button', { name: '查看 2 张未确认照片' }).click();
        const list = result.getByRole('region', { name: '未确认照片列表' });
        await list.getByRole('button', { name: '点击预览大图 · Photo 2', exact: true }).waitFor();
        assert.equal(await result.getByRole('button', { name: '点击预览大图 · Photo 1', exact: true }).count(), 0);
        await list.getByRole('button', { name: '加载更多' }).click();
        await list.getByRole('button', { name: '点击预览大图 · Photo 3', exact: true }).waitFor();
        assert.equal(await list.locator('.app-photo-search-card').count(), 2);
        assert.equal(await list.locator('.search-preview-button[draggable="true"]').count(), 2);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        await result.getByRole('button', { name: '返回已确认结果' }).click();
        await result.getByRole('heading', { name: '找到 1 张照片' }).waitFor();
        assert.equal(await list.count(), 0);
      }
    },
    async searchAlbumLinks(page) {
      const found = [
        { ...photos[0], title: '接力交棒', projectName: '秋季运动会', matchEvidence: { source: 'ocr', text: '接力', excerpt: '院系接力赛决赛' }, faceNames: ['张同学'] },
        { ...photos[1], title: '待归档赛场照', projectName: null, projectId: null },
      ];
      await page.route('**/api/photos/search?**', route => route.fulfill({ json: { list: found, total: found.length } }));
      await page.goto(base + '/?q=接力');
      const cards = page.locator('.app-photo-search-card');
      const meta = cards.first().locator('.app-photo-search-card__meta');
      await meta.hover();
      if (process.env.SEARCH_LINK_SNAPSHOT) await meta.screenshot({ path: path.join(screenshotDir, process.env.SEARCH_LINK_SNAPSHOT) });
      const link = cards.first().getByRole('link');
      assert.equal(await link.count(), 1, 'Album navigation is a real link with a shareable photo location');
      assert.equal(await link.getAttribute('href'), '/?projectId=1&focusPhotoId=101');
      assert.equal(await link.evaluate(a => document.getElementById(a.getAttribute('aria-describedby'))?.textContent), '图中文字 · 院系接力赛决赛');
      assert.equal(await cards.last().getByRole('link').count(), 0);
      await cards.last().getByText('来源相册未记录').waitFor();
      const popup = page.context().waitForEvent('page');
      await link.click({ button: 'middle' });
      const other = await popup;
      try {
        await other.locator('[data-photo-id="101"].is-photo-focused').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('q'), '接力');
      } finally { await other.close(); }
      await link.focus();
      await link.press('Enter');
      await page.locator('[data-photo-id="101"].is-photo-focused').waitFor();
      await page.goBack();
      await cards.first().waitFor();
    },
    async searchEvidenceCards(page) {
      const query = '林岚';
      const illustration = { key: 'b'.repeat(64), caption: '林岚在会上发言' };
      await page.route('**/api/activity-assets/albums/1/articles/81/images/' + illustration.key, route => route.fulfill({
        contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"/>',
      }));
      const article = { id: 81, title: '开放日纪实', channel: '公众号', url: 'https://example.org/news/81',
        publishedAt: '2026-05-02', excerpt: '林岚在会上发言', matchKinds: ['text'] };
      await page.route('**/api/projects/search?**', route => route.fulfill({ json: {
        albums: [{ id: 1, name: '开放日', matchLabel: '相册描述', snippet: '林岚在会上发言', photoCount: 120 }],
      } }));
      await page.route('**/api/activity-assets/search?**', route => route.fulfill({ json: { events: [{
        id: 80, albums: [{ projectId: 1, title: '开放日' }], reports: [
          { ...article, id: 82, channel: '其他', url: 'https://example.org/repost/82' }, { ...article, illustration },
          { ...article, id: 83, title: '校园动态', url: 'https://example.org/news/83', excerpt: '摄影 | 林岚', matchKinds: ['credit'] },
        ],
      }] } }));
      await page.route('**/api/photos/search?**', route => route.fulfill({ json: {
        list: [], total: 0, search: { chips: ['内容：' + query], plan: { photoTextTerm: query } },
      } }));
      await page.goto(base + '/?q=' + encodeURIComponent(query));
      const search = page.locator('.app-search-page');
      const album = search.locator('.related-albums__item');
      const cards = search.locator('.related-reports__item');
      const feedback = search.locator('.search-feedback');
      await search.getByText('没有匹配的照片或视频', { exact: true }).waitFor();
      assert.equal(await search.locator('.app-photo-search-card,.app-search-insight').count(), 0);
      await album.waitFor();
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 840 });
        await cards.nth(1).waitFor({ state: width > 660 ? 'visible' : 'detached' });
        await cards.first().waitFor();
        assert.equal(await cards.first().locator('.related-reports__meta').innerText(), '公众号 · 2026-05-02');
        assert.equal(await cards.first().locator('mark').innerText(), query);
        const thumb = cards.first().getByRole('button', { name: '放大报道配图，林岚在会上发言' });
        await thumb.click();
        const preview = page.locator('.related-reports__figure');
        await preview.locator('img').evaluate(image => image.decode());
        assert.equal(await preview.locator('figcaption').innerText(), illustration.caption);
        await page.keyboard.press('Escape');
        await preview.waitFor({ state: 'detached' });
        assert.ok((await feedback.boundingBox()).height < 140);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        if (width > 660) {
          const boxes = await Promise.all([album, cards.first(), cards.nth(1)].map(item => item.boundingBox()));
          assert.ok(boxes.every(box => Math.abs(box.y - boxes[0].y) <= 1 && box.height < 165));
          assert.ok(boxes[0].x < boxes[1].x && boxes[1].x < boxes[2].x);
          assert.equal(await cards.nth(1).locator('mark').innerText(), query);
        } else {
          assert.equal(await cards.count(), 1);
        }
        const group = search.getByRole('region', { name: '相关报道' });
        await group.getByRole('button', { name: '展开更多' }).click();
        await cards.nth(2).waitFor();
        await group.getByRole('button', { name: '收起' }).click();
        await cards.nth(2).waitFor({ state: 'detached' });
      }
    },
    async searchAlbumThumbnail(page) {
      const previews = photos.slice(0, 3).map(photo => {
        const path = '/api/image/preview-' + photo.id + '.jpg';
        return { ...photo, url: path, thumbUrl: path };
      });
      const result = { ...album, images: previews, coverThumbUrl: previews[0].thumbUrl };
      await page.route('**/api/projects/search?**', route => route.fulfill({ json: { albums: [{...result, name: result.title, photoCount: 3}], hasMore: false } }));
      await page.route('**/api/projects/1/previews*', route => route.fulfill({ json: { list: previews } }));
      await page.goto(base + '/?q=Campus');
      await page.getByRole('button', { name: '预览相册', exact: true }).click();
      const card = page.locator('.app-search-project-results');
      await card.getByRole('button', { name: '打开 Campus Album 第 2 张照片', exact: true }).click();
      await page.waitForURL('**projectId=1*');
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '102', 'An album thumbnail in search opens its own photo');
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      await page.goBack();
      await card.waitFor();
      assert.equal(new URL(page.url()).searchParams.get('q'), 'Campus');
      await card.locator('.project-card__cover-image').click();
      await page.waitForURL('**projectId=1*');
      await page.locator('.detail-gallery').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), null, 'The album cover still opens the gallery');
    },
    async searchAlbumPageRetry(page) {
      const pages = [];
      let photoSearches = 0;
      page.on('request', req => { if (new URL(req.url()).pathname === '/api/photos/search') photoSearches++; });
      await page.route('**/api/projects/search?**', route => {
        const query = new URL(route.request().url()).searchParams;
        const n = Number(query.get('offset') || 0) + 1;
        pages.push(n);
        if (n === 2 && pages.filter(page => page === 2).length === 1) {
          return route.fulfill({ status: 503, json: { error: '相册列表暂时不可用' } });
        }
        return route.fulfill({ json: { albums: [{ id: n, name: '相册结果 ' + n }], hasMore: n === 1 } });
      });
      await page.goto(base + '/?q=Campus');
      const albums = page.getByRole('region', { name: '相关相册' });
      await albums.getByRole('button', { name: '展开更多相关相册' }).click();
      await albums.getByRole('button', { name: '加载更多相册' }).click();
      await albums.getByRole('alert').waitFor();
      assert.ok(await page.locator('.app-photo-search-card').first().isVisible());
      await albums.getByRole('button', { name: '重试加载更多相册' }).click();
      await albums.getByText('相册结果 2', { exact: true }).waitFor();
      assert.deepEqual(pages, [1, 2, 2]);
      assert.equal(photoSearches, 1);
    },
    async sparseAlbumPreviews(page) {
      const representative = { id: 102, thumbUrl: '/api/image/single-photo.jpg' };
      const albums = [
        { id: 1, title: '单张照片', count: 1 },
        { id: 2, title: '活动连拍', count: 8, images: [representative, { id: 103, thumbUrl: '/api/image/near-duplicate.jpg' }] },
        { id: 3, title: '旧版活动', count: 2 },
        { id: 4, title: '空相册', count: 0 },
      ];
      const requests = [];
      await page.route('**/api/projects/search?**', route => route.fulfill({ json: { albums: albums.map(a => ({...a, name:a.title, photoCount:a.count})), hasMore: false } }));
      await page.route('**/api/projects/*/previews*', route => {
        const id = new URL(route.request().url()).pathname.split('/')[3];
        requests.push('预览' + id);
        assert.equal(route.request().headers()['x-mamage-unit-id'], '1');
        return id === '3' ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: { list: [representative] } });
      });
      await page.route('**/api/photos?**', route => {
        const query = new URL(route.request().url()).searchParams;
        requests.push('随机' + query.get('projectId'));
        assert.equal(query.get('mediaType'), 'image');
        assert.equal(route.request().headers()['x-mamage-unit-id'], '1');
        return route.fulfill({ json: [{ id: 301, url: '/api/image/old-video.MOV' }, { id: 302, url: '/api/image/old-backend.jpg' }] });
      });
      await page.goto(base + '/?q=Campus');
      await page.getByRole('button', { name: '预览相册', exact: true }).click();
      const grid = page.locator('.app-search-project-results');
      await grid.scrollIntoViewIfNeeded();
      const card = title => grid.getByRole('article', { name: title, exact: true });
      await card('单张照片').locator('.project-card__cover-image img[src*="single-photo.jpg"]').waitFor();
      await card('旧版活动').locator('.project-card__cover-image img[src*="old-backend.jpg"]').waitFor();
      await card('活动连拍').locator('.project-card__thumb').waitFor({ state: 'detached' });
      assert.deepEqual(requests.sort(), ['预览1', '预览2', '预览3', '随机3'].sort());
      assert.equal(await grid.locator('img[src*="old-video.MOV"]').count(), 0);
    },
    async albumCardControls(page) {
      const images = photos.slice(0, 4).map(p => ({ id: p.id, thumbUrl: '/api/image/frame-' + p.id + '.jpg' }));
      const albums = ['running', 'paused', 'completed_with_errors', 'cancelled', 'completed'].map((status, i) => ({
        id: i + 1, title: '开学典礼 ' + (i + 1), count: 4, images,
        coverThumbUrl: i === 0 ? '/api/image/broken-cover.jpg' : images[0].thumbUrl,
        meta: { shareLineage: [{ organizationName: '学院', unitName: '摄影组' }] },
        status,
      }));
      const statuses = Object.fromEntries(albums.map(a => [a.id, { status: a.status, scanStatus: 'completed', doneCount: 50, selectedCount: 100 }]));
      await page.route('**/api/photos/search?**', route => route.fulfill({ json: { list: [], total: 0 } }));
      await page.route('**/api/projects/search?**', route => route.fulfill({ json: { albums: albums.map(a => ({...a, name:a.title, photoCount:a.count})), hasMore: false } }));
      await page.route('**/api/projects/*/previews*', route => route.fulfill({ json: { list: images } }));
      await page.route('**/api/projects/import-status?**', route => route.fulfill({ json: { statuses } }));
      await page.route('**/api/image/broken-cover.jpg', route => route.fulfill({ status: 404 }));
      await page.goto(base + '/?q=开学');
      await page.getByRole('button', { name: '预览相册', exact: true }).click();
      const cards = page.locator('.app-search-project-results .project-card');
      const card = cards.first(), cover = card.locator('.project-card__cover-image'), thumbs = card.locator('.project-card__thumb');
      await cover.locator('img.is-ready.is-active[src*="frame-101"]').waitFor();
      assert.equal(await cover.locator('[src*="broken-cover"]').count(), 0);
      for (const a of albums.slice(0, -1)) await cards.nth(a.id-1).locator('.project-card__import.is-' + a.status).waitFor();
      assert.equal(await cards.last().locator('.project-card__import').count(), 0);
      assert.match(await card.locator('.project-card__import').innerText(), /50\/100/);
      assert.equal(await card.locator('.project-card__origin').innerText(), '来自 学院 / 摄影组');
      for (const width of [1440, 1280, 1024, 820, 600, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        const layout = await card.evaluate(el => ({
          bounds: el.getBoundingClientRect().right <= innerWidth + 1,
          below: el.querySelector('.project-card__thumb-grid').getBoundingClientRect().top >= el.querySelector('.project-card__cover-image').getBoundingClientRect().bottom,
          nested: !!el.querySelector('button button'),
          targets: [...el.querySelectorAll('.project-card__thumb:not([hidden])')].map(button => button.getBoundingClientRect().height),
        }));
        assert.ok(layout.bounds && layout.below && !layout.nested && layout.targets.every(size => size >= 44), JSON.stringify({width,layout}));
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      const height = (await card.boundingBox()).height;
      await thumbs.nth(1).hover();
      assert.equal(await cover.getAttribute('data-active-preview'), '2');
      await page.mouse.move(0, 0);
      await card.getByRole('button', { name: '打开相册 开学典礼 1', exact: true }).focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      assert.ok(await thumbs.nth(1).evaluate(el => document.activeElement === el));
      await page.keyboard.press('Escape');
      assert.equal(await cover.getAttribute('data-active-preview'), '0');
      assert.equal((await card.boundingBox()).height, height);
      await page.setViewportSize({ width: 390, height: 844 });
      await thumbs.nth(1).tap();
      await page.locator('.viewer-overlay.is-open').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
    },
    async albumBack(page) {
      await page.goto(base + '/?folder=events');
      await page.locator('.desktop-album .project-card').first().click();
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
      await page.goForward();
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
    },
    async directPhoto(page) {
      await page.goto(base + '/?folder=events&projectId=1&photoId=101');
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.getByRole('button', { name: '下一张', exact: true }).last().click();
      await page.waitForURL('**photoId=102');
      await page.reload();
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      assert.equal(new URL(page.url()).searchParams.get('projectId'), '1');
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
    },
    async searchPreview(page) {
      await page.goto(base + '/?q=speaker');
      await page.locator('.app-photo-search-card').first().getByTitle('点击预览大图').click();
      await page.waitForFunction(() => new URL(location.href).searchParams.has('previewId'));
      await page.goBack();
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('previewId'));
      await page.getByText('“speaker”的搜索结果', { exact: true }).waitFor();
    },
    async folderSearch(page) {
      await page.goto(base + '/?folder=events');
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('speaker'); await input.press('Enter');
      const videoResult = page.getByRole('button', { name: '打开视频 Photo 2', exact: true });
      await videoResult.waitFor();
      assert.equal(await videoResult.locator('img').count(), 0, 'A video without a poster should not fetch a movie as an image');
      await videoResult.getByText('视频', { exact: false }).first().waitFor();
      const location = page.getByRole('link', { name: '在Campus Album中定位Photo 2', exact:true });
      assert.equal(await location.getAttribute('href', {timeout:1500}), '/?projectId=1&focusPhotoId=102');
      await location.focus();
      await location.press('Enter');
      await page.locator('.detail-photo-item[data-photo-id="102"].is-photo-focused').waitFor();
      assert.equal(await page.locator('.viewer-overlay').count(), 0);
      await page.goBack();
      await videoResult.waitFor();
      assert.equal(await input.inputValue(), 'speaker');
      await videoResult.click();
      await page.locator('.viewer-overlay.is-open').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '102');
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.locator('.scoped-search-grid article').first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get('folder'), 'events');
      assert.equal(await input.inputValue(), 'speaker');
      await page.goBack();
      await page.locator('.scoped-search').waitFor({ state: 'detached' });
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
    },
    async albumSearch(page) {
      await page.goto(base + '/?projectId=1');
      await page.locator('.detail-gallery').waitFor();
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('speaker'); await input.press('Enter');
      const summary = page.getByRole('region', { name: '当前相册内检索' });
      await summary.waitFor();
      assert.equal(await summary.getByRole('textbox').count(), 0, 'Album search uses the navigation field only');
      await summary.locator('.album-search-count').waitFor();
      assert.ok((await summary.boundingBox()).height <= 48, 'Completed search leaves room for photos');
      await page.locator('[data-photo-id="101"] img').first().click();
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      assert.equal(await input.inputValue(), 'speaker');
      await page.goBack();
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('q'));
      assert.equal(await input.inputValue(), '');
      await page.locator('.detail-gallery').waitFor();
    },
    async albumPersonLabels(page) {
      const name = '甲老师';
      await page.route('**/api/activity-assets/search?**', route => route.fulfill({ json: { events: [
        { id: 1, albums: [{ projectId: 1, title: 'Campus Album' }], reports: [
          { id: 1, title: '本册图集', matchedPhotoId: 101, matchKinds: ['photoCandidate'] },
          { id: 2, title: '文字报道', matchKinds: ['text'] },
          { id: 3, title: '另一页的照片', matchedPhotoId: 102, matchKinds: ['photo'] },
        ] },
      ] } }));
      await page.route('**/api/photos/search?**', route => route.fulfill({ json: {
        list: [{ ...photos[0], timelineSectionName: '开幕式暨志愿者表彰大会', matchEvidence: { source: 'person', text: name } }],
        total: 1, hasMore: false, search: { scope: { type: 'project', id: '1' }, chips: ['人物：' + name] },
      } }));
      await page.goto(base + '/?projectId=1&q=' + encodeURIComponent(name));
      const badge = page.locator('.detail-photo-chip-row .search-match-evidence');
      await badge.waitFor();
      assert.equal(await badge.textContent(), '人物档案 · ' + name);
      const rail = page.locator('.album-articles');
      const preview = rail.getByRole('button', { name: /照片含人物.*系统匹配.*本册图集/ });
      await preview.waitFor();
      assert.equal(await rail.locator('button[data-kind]').count(), 1, 'Only preview an exact loaded image');
      assert.equal(await preview.textContent(), '照片含人物');
      assert.equal(await preview.locator('svg').count(), 1);
      const tagStyle = node => {
        const style = getComputedStyle(node);
        return [style.backgroundColor, style.color, style.fontWeight, style.fontSize, style.borderRadius, node.offsetHeight];
      };
      assert.deepEqual(await preview.evaluate(tagStyle), await rail.locator('[data-kind="text"]').evaluate(tagStyle));
      assert.equal(await rail.locator('span[data-kind="photo"]').count(), 1);
      await preview.click();
      await page.waitForURL(url => url.searchParams.get('photoId') === '101');
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      for (const width of [1297, 520, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.locator('.album-articles[data-inline="' + (width <= 768) + '"]').waitFor();
        assert.ok(await badge.evaluate(node => node.clientWidth > 0 && node.scrollWidth <= node.clientWidth),
          'Person name fits next to a long timeline label at ' + width);
        assert.ok((await page.locator('.album-search-summary').boundingBox()).height <= 48);
      }
    },
    async albumReportSearch(page) {
      const requests = [];
      const album = { projectId: 1, title: 'Campus Album' };
      const report = { id: 81, title: '社团专访', url: 'https://example.org/news/81', excerpt: '青舟社成员参观了实验室。' };
      await page.route('**/api/photos/search?**', route => route.fulfill({ json: { list: [], total: 0 } }));
      await page.route('**/api/activity-assets/search?**', route => {
        const params = new URL(route.request().url()).searchParams;
        requests.push([params.get('q'), params.get('projectId'), params.get('preview')]);
        return route.fulfill({ json: { events: params.get('q') !== '青舟社' ? [] : [
          { id: 80, name: '开放日', albums: [album], reports: [report] },
          { id: 90, name: '开放日', albums: [{ ...album, projectId: 2 }],
            reports: [{ ...report, id: 91, title: '别册同名报道' }] },
        ] } });
      });
      await page.route('**/api/activity-assets/albums/1/articles/81', route => route.fulfill({ json: {
        blocks: [{ type: 'paragraph', text: '成员们交流了项目进展。' }],
      } }));
      let lookups = 0;
      await page.route('**/api/activity-assets/albums/1/article-photos**', route => {
        lookups++;
        return route.fulfill({ json: { matches: {} } });
      });
      await page.goto(base + '/?projectId=1');
      await page.locator('.detail-gallery').waitFor();
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('青舟社');
      await page.getByRole('button', { name: '按报道找相册' }).waitFor();
      await input.press('Enter');
      const result = page.getByRole('button', { name: report.title, exact: true });
      await result.waitFor();
      assert.deepEqual(requests, [['青舟社', '1', '1']]);
      assert.equal(await page.getByText('别册同名报道').count(), 0);
      assert.equal(await page.locator('.report-snippet mark').innerText(), '青舟社');
      const fromEmpty = page.getByRole('button', { name: '查看 1 篇相关文章', exact: true });
      await fromEmpty.waitFor();
      assert.equal(await page.getByText('没有匹配的照片', { exact: true }).count(), 0);
      await fromEmpty.click();
      await page.getByText('成员们交流了项目进展。').waitFor();
      await page.getByRole('button', { name: '用于写稿' }).waitFor();
      await page.goBack();
      await page.getByText('成员们交流了项目进展。').waitFor({ state: 'detached' });
      await result.waitFor();
      assert.equal(await input.inputValue(), '青舟社');
      assert.equal(lookups, 0, 'Reading an album search result must not start a batch match on filtered photos');
      await input.focus();
      await input.dispatchEvent('compositionstart');
      await input.fill('jie');
      await input.press('Enter');
      await input.fill('结束');
      await input.dispatchEvent('compositionend');
      await input.press('Enter');
      await result.waitFor({ state: 'detached' });
      await page.waitForFunction(() => new URL(location.href).searchParams.get('q') === '结束');
      await page.waitForLoadState('networkidle');
      assert.deepEqual(requests.slice(1), [['结束', '1', '1']]);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(base + '/?projectId=1&q=' + encodeURIComponent('青舟社'));
      const articles = page.getByRole('button', { name: '相关文章', exact: true });
      assert.equal(await fromEmpty.count(), 0);
      await articles.waitFor();
      assert.equal(await articles.getAttribute('aria-expanded'), 'false');
      assert.equal(requests.length, 2, 'The mobile rail waits for an explicit open');
      await articles.click();
      await result.waitFor();
      assert.deepEqual(requests.slice(2), [['青舟社', '1', '1']]);
      await page.locator('.detail-gallery .photo-search-empty').waitFor({ state: 'detached' });
      assert.equal(await fromEmpty.count(), 0, 'inline articles already contain the actionable report');
      assert.equal(await page.locator('.album-articles__count').innerText(), '1 篇');
      const bounds = await page.evaluate(() => {
        const panel = document.querySelector('.album-articles');
        const gallery = document.querySelector('.detail-gallery');
        return panel.getBoundingClientRect().bottom <= gallery.getBoundingClientRect().top;
      });
      assert.ok(bounds, 'move report hits inline above the gallery on a phone');
    },
    async searchWorkspaceBootstrap(page) {
      for (const mode of ['known', 'legacy', 'workspace-unavailable']) {
        let releaseLookup, sawLookup;
        const lookup = new Promise(resolve => { sawLookup = resolve; });
        const gate = new Promise(resolve => { releaseLookup = resolve; });
        const paths = [];
        const capture = request => {
          const url = new URL(request.url());
          if (url.pathname === '/api/photos/search' || url.pathname === '/api/projects/search') {
            paths.push(url.pathname);
            assert.equal(request.headers()['x-mamage-unit-id'], mode === 'workspace-unavailable' ? 'legacy' : '1');
          }
        };
        page.on('request', capture);
        await page.route('**/api/users/me', route => route.fulfill({json:{
          id:7, role:'admin', name:'测试账号', permissions:['projects.view','photos.view'],
          ...(mode === 'known' ? {activeUnitId:1} : {}),
        }}));
        await page.route('**/api/workspaces',async route => {
          sawLookup(); await gate;
          return mode === 'workspace-unavailable' ? route.fulfill({status:503,json:{error:'unavailable'}})
            : route.fulfill({json:{enabled:true,activeUnitId:1,units:[{id:1,name:'测试小组'}]}});
        });
        try {
          await page.goto(base + '/?q=speaker', {waitUntil:'domcontentloaded'});
          await lookup;
          if (mode === 'known') await page.locator('.app-photo-search-card').first().waitFor();
          else assert.deepEqual(paths, [], 'Older sessions resolve the workspace before searching');
          releaseLookup();
          await page.locator('.app-photo-search-card').first().waitFor();
          await page.waitForLoadState('networkidle');
          assert.equal(paths.filter(p=>p==='/api/photos/search').length,1,mode+' photo searches');
          assert.equal(paths.filter(p=>p==='/api/projects/search').length,1,mode+' album searches');
        } finally {
          releaseLookup(); page.off('request',capture);
          await page.unroute('**/api/users/me');
          await page.unroute('**/api/workspaces');
        }
      }
    },
    async videoWorkspaceBootstrap(page) {
      // /users/me supplies unit 1. Neither that hint nor a 403 authorizes opening its draft.
      const lookup = base + '/api/workspaces';
      const scoped = Promise.withResolvers(), fallback = Promise.withResolvers();
      let attempts = 0;
      await page.route(lookup, async route => {
        if (++attempts === 1) {
          await scoped.promise;
          return route.fulfill({ status: 403, json: { message: '原工作组权限已撤销' } });
        }
        await fallback.promise;
        return route.fulfill({ json: { enabled: true, activeUnitId: 2, units: [{ id: 2, name: '当前工作组' }] } });
      });
      const projects = base + '/api/video-projects';
      const reads = [];
      page.on('request', request => {
        if (request.url() === projects) reads.push([request.method(), request.headers()['x-mamage-unit-id']]);
      });
      const editor = page.locator('.video-editor');
      const assertPending = async () => {
        await page.locator('.media-studio-workspace').getByText('正在打开工作空间', { exact: true }).waitFor();
        assert.equal(await editor.count(), 0);
        assert.deepEqual(reads, []);
      };
      try {
        const [initial] = await Promise.all([
          page.waitForRequest(lookup),
          page.goto(base + '/function/video', { waitUntil: 'domcontentloaded' }),
        ]);
        assert.equal(initial.headers()['x-mamage-unit-id'], '1');
        await assertPending();
        const retry = page.waitForRequest(lookup);
        scoped.resolve();
        assert.equal((await retry).headers()['x-mamage-unit-id'], undefined);
        await assertPending();
        const loaded = page.waitForResponse(projects);
        fallback.resolve();
        await Promise.all([loaded, editor.getByRole('textbox', { name: '工程名称' }).waitFor()]);
        assert.equal(attempts, 2);
        assert.deepEqual(reads, [['GET', '2']]);
      } finally {
        scoped.resolve();
        fallback.resolve();
      }

      // The revoked unit and the account lookup can both fail. Keep both drafts
      // on the same account so a premature mount cannot pass as an empty editor.
      await page.addInitScript(() => {
        for (const [unit, name] of [[1, '原组采访'], [2, '当前组剪辑']]) {
          localStorage.setItem('mamage_video_editor_project_v2:7:' + unit,
            JSON.stringify({ name, clips: [], captions: [], sources: [] }));
        }
      });
      const failed = Promise.withResolvers(), recovered = Promise.withResolvers();
      const lookups = [];
      reads.length = 0;
      const captureOldProject = request => {
        if (request.url().startsWith(projects + '/') && request.headers()['x-mamage-unit-id'] === '1') {
          reads.push([request.method(), '1', new URL(request.url()).pathname]);
        }
      };
      page.on('request', captureOldProject);
      await page.route(lookup, async route => {
        const request = route.request(), unit = request.headers()['x-mamage-unit-id'];
        lookups.push([request.method(), unit]);
        if (unit === '1') return route.fulfill({ status: 403, json: { message: '原工作组权限已撤销' } });
        if (lookups.length === 2) {
          await failed.promise;
          return route.fulfill({ status: 503, json: { message: '工作空间暂不可用' } });
        }
        await recovered.promise;
        return route.fulfill({ json: { enabled: true, activeUnitId: 2, units: [{ id: 2, name: '当前工作组' }] } });
      });
      const accountLookup = request => request.url() === lookup && request.headers()['x-mamage-unit-id'] === undefined;
      try {
        await Promise.all([page.waitForRequest(accountLookup), page.reload({ waitUntil: 'domcontentloaded' })]);
        await assertPending();
        failed.resolve();
        const reload = page.getByRole('button', { name: '重新加载工作空间', exact: true });
        await reload.waitFor();
        assert.deepEqual(lookups, [['GET', '1'], ['GET', undefined]]);
        assert.equal(await editor.count(), 0);
        assert.deepEqual(reads, []);
        await Promise.all([page.waitForRequest(accountLookup), reload.click()]);
        await assertPending();
        const loaded = page.waitForResponse(projects);
        recovered.resolve();
        await loaded;
        await page.waitForFunction(() => document.querySelector('.video-editor input[aria-label="工程名称"]')?.value === '当前组剪辑');
        assert.deepEqual(reads, [['GET', '2']]);
      } finally {
        failed.resolve();
        recovered.resolve();
        page.off('request', captureOldProject);
      }
    },
    async workspaceRefreshAfterRecovery(page) {
      // A same-college organization change refreshes the snapshot without reloading /users/me.
      const lookup = base + '/api/workspaces', scopes = [];
      const units = [{ id: 2, name: '当前工作组' }];
      await page.route(base + '/api/users/me', route => route.fulfill({ json: {
        id: 7, name: '测试管理员', role: 'superadmin', organization_id: 8, activeUnitId: 1,
        collegeAdmin: true, canManageUserAccess: true, permissions: ['photos.view', 'users.manage_roles'],
      } }));
      await page.route(lookup, route => {
        scopes.push(route.request().headers()['x-mamage-unit-id']);
        if (scopes.length === 1) return route.fulfill({ status: 403, json: { message: '原工作组已归档' } });
        if (scopes.length === 2) return route.fulfill({ json: { enabled: true, collegeAdmin: true, activeUnitId: 2, units } });
        return route.fulfill({ status: 503, json: { message: '工作空间暂不可用' } });
      });
      const access = url => url.pathname === '/api/users/access';
      await page.route(access, route => route.fulfill({ json: {
        organizationId: 8, organizations: [{ id: 8, name: '测试学院' }], canManageUnits: true,
        units, users: [], total: 0, page: 1, pageSize: 50,
      } }));
      await page.route(base + '/api/users/access/units', route => {
        const unit = { id: 3, ...route.request().postDataJSON() };
        units.push(unit);
        return route.fulfill({ status: 201, json: unit });
      });

      await page.goto(base + '/account');
      const current = page.locator('.mamage-user-chip').getByText('当前工作组', { exact: true });
      await current.waitFor();
      assert.deepEqual(scopes, ['1', undefined]);
      const panel = page.getByRole('region', { name: '用户与权限', exact: true });
      await panel.getByRole('button', { name: '组织管理', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '组织管理', exact: true });
      await dialog.getByRole('button', { name: '新增组织' }).click();
      await dialog.getByRole('textbox', { name: '组织名称' }).fill('校园影像社');
      const [refresh] = await Promise.all([
        page.waitForResponse(lookup), dialog.getByRole('button', { name: '创建组织' }).click(),
      ]);
      assert.equal(refresh.status(), 503);
      await refresh.finished();
      assert.deepEqual(scopes, ['1', undefined, '2']);
      await dialog.getByRole('button', { name: '关闭组织管理' }).click();
      const [next] = await Promise.all([
        page.waitForRequest(request => access(new URL(request.url()))),
        panel.getByRole('button', { name: '刷新', exact: true }).click(),
      ]);
      assert.equal(next.headers()['x-mamage-unit-id'], '2');
      assert.equal(await current.isVisible(), true);
    },
    async searchPageRecovery(page) {
      await page.goto(base + '/?q=speaker');
      const cards = page.locator('.app-photo-search-card');
      const more = page.getByRole('button', {name:'加载更多',exact:true}).first();
      const failure = page.locator('.photo-search-error');
      await cards.first().waitFor();
      await more.click();
      await failure.waitFor();
      assert.equal(await cards.count(), 2, 'A late search error preserves the useful partial page');
      await failure.getByRole('button',{name:'重试'}).click();
      await failure.waitFor({state:'detached'});
      await page.getByRole('button',{name:/点击预览大图 · Photo 3/}).waitFor();
      assert.equal(await cards.count(), 2, 'A page retry replaces the previous partial snapshot');
      assert.equal(await page.getByRole('button',{name:/点击预览大图 · Photo 2/}).count(),0);
      await more.click();
      await failure.getByText(/无权访问/).waitFor();
      assert.equal(await cards.count(),0);
      assert.equal(await page.getByText('找到 4 张照片',{exact:true}).count(),0);
      await failure.getByRole('button',{name:'重试'}).click();
      await page.getByRole('button',{name:/点击预览大图 · Photo 4/}).waitFor();
      assert.equal(await cards.count(), 1, 'A changed scope restarts on page one');
    },
    async strictSearchQuery(page) {
      const queries = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname === '/api/photos/search') queries.push(url.searchParams.get('q'));
      });
      await page.goto(base + '/?q=speaker');
      await page.getByRole('button',{name:'查看人物相关照片'}).click();
      const first = page.locator('.app-photo-search-card').first();
      await first.waitFor();
      await page.locator('.mamage-nav-search-input').fill('unsent keywords');
      await page.getByRole('button',{name:'返回严格匹配'}).click();
      await page.getByRole('button',{name:'查看人物相关照片'}).waitFor();
      assert.equal(await first.count(),0);
      assert.deepEqual(queries, ['speaker','speaker','speaker'], 'One initial search and one per explicit mode change');
      assert.equal(new URL(page.url()).searchParams.get('q'),'speaker');
    },
    async globalSearchFailure(page) {
      await page.goto(base);
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('speaker'); await input.press('Enter');
      const failure = page.getByRole('alert').filter({hasText:'检索暂时中断'});
      await failure.waitFor();
      assert.doesNotMatch(await page.locator('body').innerText(), /fixture-proxy/);
      await input.fill('unsubmitted draft');
      await failure.getByRole('button',{name:'重试'}).click();
      await page.locator('.app-photo-search-card').first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get('q'), 'speaker');
    },
    async galleryImageRatios(page) {
      const portraitBytes = await sharp({ create:{width:200,height:400,channels:3,background:'#364961'} }).jpeg().toBuffer();
      const items = photos.slice(0, 12).map((photo, i) => ({...photo,
        width:1200, height:600, url:`/api/image/ratio-${i}.jpg`, thumbUrl:`/api/image/ratio-${i}.jpg`}));
      let timeline = false;
      await page.route('**/api/projects/1?**', route => route.fulfill({json:{...album, images:items, count:items.length,
        timelineEnabled:timeline, timelineSections:timeline ? [{id:1,name:'开幕'}] : []}}));
      await page.route('**/api/image/ratio-*.jpg', route => route.fulfill({
        contentType:'image/jpeg', body:route.request().url().endsWith('ratio-0.jpg') ? portraitBytes : image,
      }));
      for (timeline of [false, true]) {
        await page.goto(base + '/?projectId=1');
        const gallery = page.locator('.detail-gallery');
        if (timeline) {
          await gallery.locator('.detail-timeline-layout').waitFor();
          await page.getByRole('button', {name:'打开功能',exact:true}).click();
          await page.getByRole('button', {name:'切换照片布局'}).click();
        }
        const card = gallery.locator('.detail-masonry-column [data-photo-id="101"]');
        const photo = card.locator('img.detail-photo-img');
        await photo.waitFor();
        await photo.evaluate(img => img.decode());
        await page.waitForFunction(() => {
          const photo = document.querySelector('.detail-masonry-column [data-photo-id="101"] img.is-ready');
          if (!photo) return false;
          const bounds = photo.getBoundingClientRect();
          return Math.abs(bounds.width / bounds.height - .5) < .025;
        }, null, {timeout:1800});
        assert.equal(await gallery.locator('.detail-masonry-column .detail-photo-item').count(), items.length);
      }
    },
    async albumPhotoTagFocus(page) {
      const items = [
        {...photos[0], tags:['采访','校园','开幕','志愿者','横幅','会场']},
        {...photos[1], tags:[], aiStatus:'running'},
        {...photos[2], tags:[], aiStatus:'failed'},
      ];
      await page.route('**/api/projects/1?**', route => route.fulfill({json:{...album, images:items, count:3}}));
      await page.goto(base + '/?projectId=1');
      const cards = page.locator('.detail-photo-item');
      const first = cards.first(), open = first.getByRole('button',{name:/打开照片/});
      await open.waitFor();
      await page.mouse.move(0,0);
      assert.equal(await first.locator('.detail-tag-overlay').count(), 0);
      await cards.nth(1).locator('.detail-tag-strip').getByText('分析中',{exact:true}).waitFor();
      await cards.nth(2).locator('.detail-tag-strip').getByText('分析失败',{exact:true}).waitFor();
      await open.focus();
      await first.locator('.detail-tag-chip').first().waitFor({timeout:1500});
      assert.deepEqual(await first.locator('.detail-tag-chip').allTextContents(), items[0].tags.slice(0,5));
      const description = await open.evaluate(button => button.getAttribute('aria-describedby').split(/\s+/)
        .map(id => document.getElementById(id)?.textContent).join(' '));
      assert.match(description, /采访.*校园.*横幅/);
      await open.hover();
      await page.mouse.move(0,0);
      await first.getByText('采访',{exact:true}).waitFor();
      await open.press('Tab');
      await first.locator('.detail-tag-overlay').waitFor({state:'detached'});
      await open.hover();
      await first.getByText('采访',{exact:true}).waitFor();
      await page.mouse.move(0,0);
      await first.locator('.detail-tag-overlay').waitFor({state:'detached'});
    },
    async albumEntryRequests(page) {
      let lists = 0, catalogs = 0, details = 0, random = 0;
      let detail = { id:1, projectName:'直达相册', photos:photos.slice(0, 2) };
      let continuation;
      const nextPage = Promise.withResolvers();
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/album-desktop') catalogs++;
      });
      await page.route('**/api/projects/list?**', route => {
        lists++;
        return route.fulfill({json:{list:[album], total:1}});
      });
      await page.route('**/api/projects/1?**', async route => {
        details++;
        if (new URL(route.request().url()).searchParams.get('photoCursor')) {
          await nextPage.promise;
          return route.fulfill({ json: continuation });
        }
        return route.fulfill({ json: detail });
      });
      await page.route('**/api/photos?**', route => {
        if (new URL(route.request().url()).searchParams.get('random') !== '1') return route.fallback();
        random++;
        return route.fulfill({json:{list:[photos[1]]}});
      });
      await page.goto(base + '/?projectId=1&focusPhotoId=101');
      await page.locator('[data-photo-id="101"].is-photo-focused').waitFor();
      assert.deepEqual({lists, details, random}, {lists:0, details:1, random:0}, `Opening a photo requested ${lists} lists, ${details} details and ${random} previews`);
      detail = {id:1, projectName:'空相册', photos:[]};
      await page.reload();
      await page.getByText('该项目暂无图片',{exact:true}).waitFor();
      assert.equal(random, 0, 'An explicit empty gallery is authoritative');
      detail = { id: 1, projectName: '分页相册', photos: [photos[1]], photoPage: { nextCursor: 'album-entry-next', total: 2 } };
      continuation = { ...detail, photos: [photos[0]], photoPage: { nextCursor: null, total: 2, orderedIds: [102, 101] } };
      await page.goto(base + '/?projectId=1');
      const first = page.locator('.detail-photo-item[data-photo-id="102"]');
      const tail = page.locator('.detail-photo-item[data-photo-id="101"]');
      try {
        await first.waitFor();
        assert.equal(await tail.count(), 0, 'Authorized first-page photos are usable while continuation is pending');
        assert.equal(random, 0, 'No random preview request is needed for a paginated album');
      } finally { nextPage.resolve(); }
      await tail.waitFor();
      assert.equal(await first.count(), 1, 'The completed gallery retains the original preview without duplicates');
      detail = { id: 1, projectName: '旧版素材归档', previewImages: [photos[1]] };
      await page.reload();
      await page.getByText('旧版素材归档', { exact: true }).first().waitFor();
      await first.waitFor();
      assert.equal(await tail.count(), 0);
      assert.equal(random, 0, 'A legacy detail without photos can use its embedded preview without another read');
      detail = {id:1, projectName:'演示相册', photos:[]};
      await page.goto(base + '/demo?projectId=1');
      await page.getByText('该项目暂无图片',{exact:true}).waitFor();
      assert.equal(random, 0, 'The demo does not use the signed-in random photo endpoint');
      await page.goto(base);
      await page.locator('.acp-sidebar .acp-folder-link').filter({ hasText: 'Campus Folder' }).waitFor();
      assert.equal(catalogs, 1, 'The workspace loads its album catalog once');
      assert.equal(lists, 0, 'The workspace catalog does not duplicate the general preview list');
      const demoRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects/list');
      await page.goto(base + '/demo');
      const demoResult = await demoRead;
      assert.equal(demoResult.ok(), true);
      assert.equal(new URL(demoResult.url()).searchParams.get('demo'), '1');
      assert.equal(lists, 1, 'The demo still loads its preview list');
    },
    async albumPartialMetadata(page) {
      const evaluated = { ...photos[0], aiScore:82, aiQuality:{tier:'rejected', reason:'主体被遮挡'}, tags:['推荐'], description:'手写图注', descriptionSource:'editor' };
      const tierOnly = { ...photos[1], aiQuality:{tier:'medium'} };
      await page.route('**/api/projects/1?**', route => route.fulfill({json:{...album, images:[evaluated, tierOnly]}}));
      await page.route('**/api/photos/search?**', route => route.fulfill({json:{
        list:[{ ...photos[0], aiScore:82 }], total:1, hasMore:false, search:{scope:{type:'album', id:'1'}},
      }}));
      await page.goto(base + '/?projectId=1');
      const tools = page.getByRole('button', {name:'打开功能', exact:true});
      const first = page.locator('.detail-photo-item[data-photo-id="101"]');
      await first.waitFor();
      await tools.click();
      await page.getByRole('checkbox', {name:'显示 AI 选片标记', exact:true}).click();
      await first.getByText('AI不推荐 82', {exact:true}).waitFor();
      await tools.click();
      await page.getByRole('button', {name:'搜索照片', exact:true}).click();
      const input = page.locator('.mamage-nav-search-input');
      await page.waitForSelector('.mamage-nav-search-input:focus');
      await input.fill('现场');
      await input.press('Enter');
      await page.locator('.album-search-count').filter({hasText: /^1 张$/}).waitFor();
      const badge = first.getByText('AI不推荐 82', {exact:true});
      await badge.waitFor();
      assert.match(await badge.getAttribute('title'), /主体被遮挡/);
      await first.locator('.detail-photo-chip--floating').filter({hasText:/^推荐$/}).waitFor();
      await first.getByRole('button').first().click();
      const viewer = page.getByRole('dialog', {name:'媒体查看器'});
      const description = viewer.getByRole('textbox', {name:'描述 · 人工编辑'});
      if (!await description.count()) await viewer.getByRole('button', {name:'显示信息'}).click();
      assert.equal(await description.inputValue(), '手写图注');
      await viewer.getByRole('button', {name:'关闭', exact:true}).click();
      await page.locator('.mamage-search-clear').click();
      await page.locator('.detail-photo-item[data-photo-id="102"]').getByText('AI中等', {exact:true}).waitFor();
    },
    async albumSearchAfterMetadataEdit(page) {
      let photo = { ...photos[0], tags: ['校园', '推荐', 'AI recommended'] };
      let searches = 0;
      await page.route('**/api/photos/search?**', route => {
        const list = photo.tags.includes('推荐') ? [photo] : [];
        searches++;
        return route.fulfill({json:{list, total:list.length, hasMore:false, search:{scope:{type:'album', id:'1'}}}});
      });
      await page.route('**/api/photos/101', route => {
        if (route.request().method() === 'PATCH') {
          const { recommend } = route.request().postDataJSON();
          const tags = photo.tags.filter(tag => tag !== '推荐');
          if (recommend) tags.push('推荐');
          photo = {...photo, tags, tagsSource:'editor'};
        }
        return route.fulfill({json:photo});
      });
      await page.goto(base + '/?projectId=1&q=人工推荐');
      const tile = page.locator('.detail-photo-item[data-photo-id="101"]');
      await tile.getByRole('button').first().click();
      const viewer = page.getByRole('dialog', {name:'媒体查看器'});
      await viewer.getByRole('button', {name:'关闭', exact:true}).click();
      await viewer.waitFor({state:'detached'});
      assert.equal(searches, 1, 'Just viewing a photo does not rerun the search');
      await tile.getByRole('button').first().click();
      for (const pressed of [true, false, true]) {
        await viewer.getByRole('button', {name:'人工推荐', pressed}).click();
        await viewer.getByRole('button', {name:'人工推荐', pressed:!pressed}).waitFor();
      }
      assert.equal(searches, 1, 'The current photo stays open while reviewing');
      await viewer.getByRole('button', {name:'关闭', exact:true}).click();
      await viewer.waitFor({state:'detached'});
      await tile.waitFor({state:'detached'});
      await page.getByText('没有匹配的照片', {exact:true}).waitFor();
      assert.ok(await page.getByRole('region', {name:'当前相册内检索'}).evaluate(node => node === document.activeElement));
      assert.equal(searches, 2, 'Closing the edited preview revalidates the active query once');
    },
    async albumSearchLoadRace(page) {
      const firstPage = Promise.withResolvers();
      const nextPage = Promise.withResolvers();
      await page.route('**/api/projects/1?**', async route => {
        const cursor = new URL(route.request().url()).searchParams.get('photoCursor');
        if (cursor) {
          await nextPage.promise;
          return route.fulfill({ json: { ...album, photos: [photos[1]], photoPage: { total: 2, nextCursor: null } } });
        }
        await firstPage.promise;
        return route.fulfill({ json: { ...album, photos: [photos[0]], photoPage: { total: 2, nextCursor: 'search-race-next' } } });
      });
      await page.route('**/api/photos/search?**', route => route.fulfill({json:{
        list:[photos[2]], total:1, hasMore:false, search:{scope:{type:'album',id:'1'}},
      }}));
      const search = page.waitForResponse(response => new URL(response.url()).pathname === '/api/photos/search');
      await page.goto(base + '/?projectId=1&q=speaker');
      const partial = page.getByText('正在加载整册，可先浏览已显示的照片', { exact: true });
      try {
        await search;
        assert.equal(await page.locator('.detail-gallery .detail-photo-item').count(), 0,
          'Search results stay hidden until the album access response arrives');
        firstPage.resolve();
        await partial.waitFor();
        await page.locator('.album-search-count').filter({hasText: /^1 张$/}).waitFor();
        await page.locator('.detail-gallery .detail-photo-item[data-photo-id="103"]').waitFor();
      } finally { firstPage.resolve(); nextPage.resolve(); }
      await partial.waitFor({ state: 'detached' });
      assert.deepEqual(await page.locator('.detail-gallery .detail-photo-item').evaluateAll(items => items.map(item => item.dataset.photoId)), ['103'],
        'A late album response must preserve the active search results');
      await page.route('**/api/photos/album-transfer-targets?**', route => route.fulfill({json:{albums:[]}}));
      await page.getByRole('button', {name:'选择', exact:true}).click();
      await page.getByRole('button', {name:'全选', exact:true}).click();
      const [targetRead] = await Promise.all([
        page.waitForRequest(request => new URL(request.url()).pathname === '/api/photos/album-transfer-targets'),
        page.getByRole('button', {name:'转到相册',exact:true}).click(),
      ]);
      assert.equal(new URL(targetRead.url()).searchParams.get('photoIds'), '103', 'Only the matched photo may enter the transfer');
      await page.getByRole('dialog').getByRole('button', {name:'取消',exact:true}).click();

      await page.locator('.mamage-search-clear').click();
      await page.locator('.detail-photo-item[data-photo-id="101"]').waitFor();
    },
    async albumSelectionLayout(page) {
      const output = path.resolve(__dirname, '../../../.local/pro-ux');
      fs.mkdirSync(output, { recursive: true });
      const media = photos.slice(0, 24);
      await page.route('**/api/projects/1?**', route => route.fulfill({
        json: { ...album, name: '秋季校园运动会', title: '秋季校园运动会', images: media },
      }));
      await page.route('**/api/users/me', route => route.fulfill({json: {
        id: 7, role: 'admin', name: '编辑', activeUnitId: 1, photoDeleteScope:'own',
        permissions: ['projects.view','photos.view','photos.edit','photos.delete','photos.zip','upload.photo'],
      }}));
      for (const width of [390, 320, 1440]) {
        await page.setViewportSize({width, height: width > 1000 ? 900 : width === 320 ? 640 : 844});
        await page.goto(base + '/?projectId=1');
        const grid = page.locator('.detail-photo-item');
        await grid.first().waitFor();
        const select = page.getByRole('button',{name:'选择',exact:true});
        await select.press('Enter');
        const selection = page.getByRole('navigation',{name:'相册底部操作',exact:true});
        const done = selection.getByRole('button',{name:'完成选择',exact:true});
        const transfer = selection.getByRole('button',{name:'转到相册',exact:true});
        assert.ok(await done.evaluate(el => el === document.activeElement));
        assert.ok(await transfer.isDisabled());
        assert.equal(await grid.first().locator('button,input,[tabindex="0"]').count(), 1, 'each media tile has one Tab stop in selection mode');
        await grid.nth(1).getByRole('button',{pressed:false}).click();
        await grid.nth(2).getByRole('button',{pressed:false}).click();
        await grid.nth(5).scrollIntoViewIfNeeded();
        assert.equal(await selection.getByRole('status').innerText(), '已选 2 项');
        assert.ok(await transfer.isEnabled());
        const checked = grid.locator('button[aria-pressed="true"]').first();
        assert.ok(await checked.locator('.mamage-photo-checkmark.is-on').isVisible());
        assert.notEqual(await checked.evaluate(el => getComputedStyle(el,'::before').boxShadow),'none');
        await page.screenshot({path:path.join(output,'selection-after-'+width+'.png'),animations:'disabled'});
        const box = await selection.boundingBox();
        assert.ok(box.height <= (width > 650 ? 64 : 104));
        assert.ok(await selection.locator('button:visible, summary:visible').evaluateAll(controls => controls.every(el => {
          const r = el.getBoundingClientRect();
          return r.width >= 44 && r.height >= 44 && r.x >= 0 && r.right <= innerWidth
            && el.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
        })));
        const tiles = grid.locator('button[aria-pressed]');
        await tiles.first().focus();
        const tileCount = await tiles.count();
        for (let index = 0; index < tileCount; index++) {
          if (index) await page.keyboard.press('Tab');
          const target = tiles.nth(index);
          assert.ok(await target.evaluate(el => el === document.activeElement), 'Tab advances to the next media tile');
          const focus = await target.evaluate(el => {
            const rect = el.getBoundingClientRect();
            const hit = (x,y) => document.elementFromPoint(rect.x + rect.width*x, rect.y + rect.height*y);
            return { visible:[.25,.5,.75].some(y => [.25,.5,.75].some(x => el.contains(hit(x,y)))),
              top:Math.round(rect.y), bottom:Math.round(rect.bottom), cover:hit(.5,.5)?.className,
              scrollRoot:document.scrollingElement.tagName, scrollTop:Math.round(window.scrollY) };
          });
          assert.ok(focus.visible, 'Focused media obscured, width '+width+' index '+index+' '+JSON.stringify(focus));
        }
        const store = selection.getByRole('button',{name:'存入中转站',exact:true});
        const ids = await grid.filter({has:page.getByRole('button',{pressed:true})}).evaluateAll(nodes => nodes.map(el => el.dataset.photoId));
        const previous = await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1') || '[]').map(item => String(item.id)));
        await store.click();
        await page.waitForFunction(expected => {
          const stored = JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1') || '[]').map(item => String(item.id));
          return stored.length === expected.length && expected.every(id => stored.includes(id));
        }, [...new Set([...previous,...ids])]);
        await store.click();
        await page.getByText('2 项已在中转站',{exact:true}).first().waitFor();
        assert.equal(await selection.getByRole('status').innerText(), '已选 2 项');
        await selection.getByRole('button',{name:'仅选我上传的',exact:true}).waitFor();
        await selection.getByRole('button',{name:'全选',exact:true}).click();
        assert.equal(await selection.getByRole('status').innerText(), '已选 24 项');
        await selection.getByRole('button',{name:'取消全选',exact:true}).click();
        assert.ok(await transfer.isDisabled());
        await done.press('Enter');
        assert.ok(await select.evaluate(el => el === document.activeElement));
        if (width === 320) {
          await page.evaluate(() => localStorage.setItem('mamage-viewer-appearance', JSON.stringify({dark:true})));
          await page.reload();
          await select.click();
          await grid.first().getByRole('button',{pressed:false}).click();
          await page.screenshot({path:path.join(output,'selection-dark-320.png'),animations:'disabled'});
          const colors = await transfer.evaluate(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
          assert.equal(await page.locator('html').getAttribute('data-glass-theme'),'dark');
          assert.notEqual(colors[0], colors[1]);
          await page.evaluate(() => localStorage.removeItem('mamage-viewer-appearance'));
        }
      }
      await page.setViewportSize({width:320, height:640});
      await page.route('**/api/projects/1?**', route => route.fulfill({json: {
        ...album, images:media.map(item => ({...item,timelineSectionId:21})),
        timelineEnabled:true, timelineSections:[{id:21,name:'检录',sortOrder:0}],
      }}));
      await page.goto(base + '/?projectId=1');
      await page.locator('.detail-photo-item').first().waitFor();
      await page.getByRole('button',{name:'选择',exact:true}).click();
      const selection = page.getByRole('navigation',{name:'相册底部操作'});
      await selection.getByRole('button',{name:'仅选我上传的'}).press('Enter');
      await selection.getByRole('button',{name:'移入环节',exact:true}).click();
      const move = page.getByRole('dialog',{name:/移入环节/});
      await move.waitFor();
      await page.keyboard.press('Escape');
      await move.waitFor({state:'hidden'});
      await page.screenshot({path:path.join(output,'selection-timeline-320.png'),animations:'disabled'});
      const outside = await selection.locator('button').evaluateAll(buttons => buttons.flatMap(el => {
        const r = el.getBoundingClientRect();
        return r.width >= 44 && r.height >= 44 && r.x >= 0 && r.right <= innerWidth ? []
          : [{ label: el.getAttribute('aria-label') || el.textContent, x: r.x, right: r.right, w: r.width, h: r.height }];
      }));
      assert.deepEqual(outside, [], 'The 320px selection bar keeps every action in reach');
      await page.setViewportSize({width:1100,height:800});
      await page.evaluate(() => localStorage.setItem('mamage-ui-zoom','2'));
      await page.reload();
      await page.locator('.detail-photo-item').first().waitFor();
      await page.getByRole('button',{name:'选择',exact:true}).click();
      assert.equal(await page.locator('html').evaluate(root => Number(getComputedStyle(root).zoom)), 2);
      const clipped = await selection.locator('button:visible').evaluateAll(buttons => buttons.filter(el => {
        const r=el.getBoundingClientRect();
        return r.left < 0 || r.right > innerWidth || r.bottom > innerHeight
          || !el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      }).map(el=>el.textContent));
      assert.deepEqual(clipped, [], 'All actions remain reachable at the maximum desktop UI zoom');
    },
    async albumTransferBatches(page) {
      let items = Array.from({length:201}, (_, i) => ({...photos[0], id:501+i}));
      const video = {...photos[0], id:900, type:'video', mediaType:'video', url:'/api/image/test.mp4'};
      await page.route('**/api/projects/1?**', route => route.fulfill({json:{...album, images:[...items,video]}}));
      const reads = [], writes = [];
      await page.route('**/api/photos/album-transfer-targets?**', route => {
        reads.push(new URL(route.request().url()).searchParams.get('photoIds').split(',').map(Number));
        return route.fulfill({json:{albums:[{id:9, name:'活动归档', shared:true}]}});
      });
      await page.route('**/api/photos/album-transfer', route => {
        const payload = route.request().postDataJSON();
        writes.push(payload);
        const ids = new Set(payload.photoIds);
        if (payload.mode === 'move') items = items.filter(item => !ids.has(item.id));
        return route.fulfill({json:{mode:payload.mode, photoIds:payload.photoIds.map(id => payload.mode === 'copy' ? id+10000 : id), targetProjectId:9}});
      });
      await page.goto(base + '/?projectId=1');
      await page.locator('.detail-photo-item[data-photo-id="501"]').waitFor();
      await page.getByRole('button',{name:'选择',exact:true}).click();
      await page.getByRole('button',{name:'全选',exact:true}).click();
      const open = page.getByRole('button',{name:'转到相册',exact:true});
      const dialog = page.getByRole('dialog');
      const destination = dialog.getByRole('radio',{name:/活动归档/});
      const batch = dialog.getByRole('combobox',{name:'选择转移批次'});
      await open.click();
      await destination.waitFor();
      assert.equal(reads[0].length,100,'Opening the destination picker obeys the API batch limit');
      await batch.selectOption('200');
      await destination.check();
      await dialog.getByText('不含 1 个视频或未入库项目',{exact:true}).waitFor();
      await dialog.screenshot({path:path.join(screenshotDir,'album-transfer-batches.png'),animations:'disabled'});
      await dialog.getByRole('button',{name:'复制 1 张照片',exact:true}).click();
      await dialog.waitFor({state:'detached'});
      assert.equal(writes[0].photoIds.length,1);
      assert.deepEqual(writes[0].photoIds,reads[1]);
      await open.click();
      await destination.check();
      await dialog.getByRole('button',{name:'移动',exact:true}).click();
      await dialog.getByRole('button',{name:'移动 100 张照片',exact:true}).click();
      await dialog.waitFor({state:'detached'});
      await page.locator('.detail-photo-item[data-photo-id="'+writes[1].photoIds[0]+'"]').waitFor({state:'detached'});
      await open.click();
      await destination.check();
      assert.equal(await batch.count(),0,'The remaining 100 fit in one operation');
      await dialog.getByRole('button',{name:'复制 100 张照片',exact:true}).click();
      await dialog.waitFor({state:'detached'});
      await page.getByRole('button',{name:'选择',exact:true}).waitFor();
      assert.deepEqual(writes.map(entry=>entry.mode),['copy','move','copy']);
      assert.deepEqual(writes.flatMap(entry=>entry.photoIds).sort((a,b)=>a-b),Array.from({length:201},(_,i)=>501+i),
        'Every selected source was submitted exactly once and the video was skipped');
      assert.ok(reads.every(ids=>ids.length<=100 && !ids.includes(video.id)));

      items = Array.from({length:301}, (_, i) => ({...photos[0], id:1001+i}));
      const searchReads = [];
      await page.route('**/api/photos/search?**', route => {
        const params = new URL(route.request().url()).searchParams;
        const pageNo = Number(params.get('page')), size = Number(params.get('pageSize'));
        searchReads.push(pageNo);
        return route.fulfill({json:{list:items.slice((pageNo-1)*size,pageNo*size), total:items.length,
          hasMore:pageNo*size < items.length, search:{scope:{type:'album',id:'1'}}}});
      });
      await page.goto(base + '/?projectId=1&q=活动现场');
      const more = page.getByRole('button',{name:'加载更多检索结果',exact:true});
      await page.locator('.detail-photo-item[data-photo-id="1001"]').waitFor();
      const galleryMore = page.getByRole('button',{name:/^加载更多照片/});
      for (let i = 0; i < 10 && !await more.count(); i++) {
        if (await galleryMore.count()) await galleryMore.evaluate(button => button.click());
      }
      await more.click();
      const searchCount = page.locator('.album-search-count');
      await searchCount.filter({hasText: /^301 张$/}).waitFor();
      await page.getByRole('button',{name:'选择',exact:true}).click();
      await page.getByRole('button',{name:'全选',exact:true}).click();
      await open.click();
      await destination.check();
      await dialog.getByRole('button',{name:'移动',exact:true}).click();
      await dialog.getByRole('button',{name:'移动 100 张照片',exact:true}).click();
      await dialog.waitFor({state:'detached'});
      await searchCount.filter({hasText: /^201 张$/}).waitFor({timeout:5000});
      assert.deepEqual(searchReads,[1,2,1,2], 'The existing two result pages were revalidated');
      await open.click();
      await batch.selectOption('200');
      await destination.check();
      assert.deepEqual(reads.at(-1), [1301], 'The last photo on the second search page stays selected');
      await dialog.getByRole('button',{name:'取消',exact:true}).click();

    },
    async albumSearchFailure(page) {
      await page.goto(base + '/?projectId=1');
      await page.locator('.detail-gallery').waitFor();
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('speaker'); await input.press('Enter');
      const failure = page.getByRole('alert').filter({hasText:'检索暂时中断'});
      await failure.waitFor();
      assert.equal(await page.getByText('没有匹配的照片',{exact:true}).count(), 0, 'An interrupted search must not be called empty');
      assert.doesNotMatch(await page.locator('body').innerText(), /fixture-proxy/);
      await failure.getByRole('button',{name:'重试'}).click();
      await page.locator('[data-photo-id="101"]').first().waitFor();
      await failure.waitFor({state:'detached'});
      await page.goBack();
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('q'));
      await page.locator('.detail-gallery').waitFor();
    },
    async scrollRestore(page) {
      await page.goto(base + '/?projectId=1');
      await page.locator('[data-photo-id="125"]').scrollIntoViewIfNeeded();
      const y = await page.evaluate(() => scrollY);
      assert.ok(y > 100);
      await page.locator('[data-photo-id="125"] img').first().evaluate(image => image.click());
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      await page.waitForFunction(y => Math.abs(scrollY - y) < 3, y).catch(async error => {
        throw new Error(`Viewer scroll restore: expected ${y}, actual ${await page.evaluate(() => JSON.stringify({ y: scrollY, state: history.state }))}; ${error.message}`);
      });
      await page.getByRole('radio', { name: '关于', exact: true }).evaluate(item => item.click());
      await page.waitForURL('**/about');
      await page.goBack();
      await page.waitForFunction(y => Math.abs(scrollY - y) < 3, y).catch(async error => {
        throw new Error(`Album scroll restore: expected ${y}, actual ${await page.evaluate(() => JSON.stringify({ y: scrollY, state: history.state }))}; ${error.message}`);
      });
    },
    async unsaved(page) {
      await page.goto(base + '/?projectId=1&photoId=101');
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.locator('.viewer-details-panel textarea').fill('Unsaved edit');
      page.once('dialog', dialog => dialog.dismiss());
      await page.goBack();
      await page.waitForFunction(() => new URL(location.href).searchParams.has('photoId'));
      await page.locator('.viewer-overlay.is-open').waitFor();
      assert.equal(await page.locator('.viewer-details-panel textarea').inputValue(), 'Unsaved edit');
      page.once('dialog', dialog => dialog.accept());
      await page.locator('.viewer-topbar-close').click();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
    },
    async filterRestore(page) {
      await page.goto(base + '/?projectId=1');
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '打开功能', exact: true }).click();
      await page.getByRole('checkbox', { name: '只看我上传的', exact: true }).click();
      await page.getByRole('radio', { name: '关于', exact: true }).click();
      await page.waitForURL('**/about');
      await page.goBack();
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '打开功能', exact: true }).click();
      assert.equal(await page.getByRole('checkbox', { name: '只看我上传的', exact: true }).isChecked(), true);
      await page.getByRole('radio', { name: /^只看照片/ }).click();
      await page.reload();
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '打开功能', exact: true }).click();
      assert.equal(await page.getByRole('checkbox', { name: '只看我上传的', exact: true }).isChecked(), true);
      await page.getByRole('radio', { name: /^只看照片/, checked: true }).waitFor();
    },
    async paginationRestore(page) {
      await page.goto(base + '/?folder=events');
      await page.getByRole('combobox', { name: '按活动日期排序', exact: true }).click();
      await page.getByRole('option', { name: '活动日期 · 旧到新' }).click();
      await page.getByRole('button', { name: '加载更多', exact: true }).click();
      assert.equal(await page.locator('.acp-albums .desktop-album').count(), 26);
      await page.locator('.acp-folder-breadcrumb').getByRole('button', { name: 'Campus Folder', exact: true }).click();
      await page.getByRole('heading', { name: /Campus Folder/, level: 1 }).waitFor();
      await page.goBack();
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.acp-albums .desktop-album').length === 26);
      assert.match(await page.getByRole('combobox', { name: '按活动日期排序', exact: true }).textContent(), /旧到新/);
    },
    async galleryPaginationRestore(page) {
      await page.goto(base + '/?projectId=1');
      await page.getByRole('button', { name: /加载更多照片/ }).evaluate(button => button.click());
      await page.waitForFunction(() => document.querySelectorAll('.detail-gallery [data-photo-id]').length === 160);
      const input = page.locator('.mamage-nav-search-input');
      await input.fill('speaker'); await input.press('Enter');
      await page.waitForFunction(() => new URL(location.href).searchParams.get('q') === 'speaker'
        && document.querySelectorAll('.detail-gallery [data-photo-id]').length === 96);
      const photoIds = () => page.locator('.detail-gallery [data-photo-id]')
        .evaluateAll(cards => cards.map(card => Number(card.dataset.photoId)).sort((a, b) => a - b));
      assert.deepEqual(await photoIds(), Array.from({length:96}, (_, index) => 133 + index));
      await page.goBack();
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('q')
        && document.querySelectorAll('.detail-gallery [data-photo-id]').length === 160);
      assert.equal(await page.evaluate(() => history.state.mamageNavigation.views.galleryLimit), 160);
      assert.deepEqual(await photoIds(), Array.from({length:160}, (_, index) => 101 + index));
    },
    async sharedFolder(page) {
      await page.goto(base + '/?sharedFolder=5');
      await page.getByRole('button', { name: '打开文件夹 Events Folder', exact: true }).click();
      await page.locator('.shared-folder-view .project-card').first().click();
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.locator('.shared-folder-view h1').filter({ hasText: 'Events Folder' }).waitFor();
      await page.goBack();
      await page.locator('.shared-folder-view h1').filter({ hasText: 'Campus Folder' }).waitFor();
    },
    async classic(page) {
      await page.addInitScript(() => localStorage.setItem('mamage-folder-style:v1:7', 'classic'));
      await page.goto(base);
      await page.getByRole('button', { name: '浏览文件夹 Campus Folder', exact: true }).click();
      await page.getByRole('button', { name: '浏览文件夹 Events Folder', exact: true }).click();
      await page.getByRole('button', { name: '预览相册 Campus Album', exact: true }).click();
      await page.getByRole('button', { name: '打开相册 Campus Album', exact: true }).click();
      await page.locator('.detail-gallery').waitFor();
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.locator('.acp-column-inspector').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('folder'), 'events');
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.locator('.acp-column-inspector').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.waitForFunction(() => new URL(location.href).searchParams.get('folder') === 'campus');
    },
    async publicAlbum(page) {
      await page.goto(base + '/share/album-test');
      await page.locator('.share-photo').first().click();
      await page.locator('.sv-viewer').waitFor();
      await page.keyboard.press('ArrowRight');
      await page.waitForURL('**previewId=102');
      await page.keyboard.press('ArrowRight');
      await page.waitForURL('**previewId=103');
      await page.keyboard.press('ArrowLeft');
      await page.waitForURL('**previewId=102');
      await page.goBack();
      await page.locator('.sv-viewer').waitFor({ state: 'detached' });
      await page.locator('.share-photo').first().waitFor();
      await page.goForward();
      await page.locator('.sv-viewer').waitFor();
      await page.reload();
      await page.locator('.sv-viewer').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.sv-viewer').waitFor({ state: 'detached' });
      assert.equal(new URL(page.url()).pathname, '/share/album-test');
    },
    async publicAlbumTimeline(page) {
      await page.route('**/api/share/legacy-timeline?**', route => route.fulfill({ json: {
        title: '开学典礼', timeline_sections: JSON.stringify([{ sectionId: 71, title: '嘉宾入场', sort_order: 2 }, '活动开场']),
        photos: [{ id: 11, section_id: 71, url: '/api/image/test.jpg' }, { id: 12, sectionName: '活动开场', url: '/api/image/test.jpg' }],
      } }));
      await page.goto(base + '/share/legacy-timeline');
      await page.getByRole('heading', { name: '开学典礼' }).waitFor();
      const sections = page.locator('.share-sections section');
      await sections.filter({ hasText: '嘉宾入场' }).waitFor({ timeout: 2500 });
      assert.deepEqual(await sections.locator('h2').allTextContents(), ['活动开场', '嘉宾入场']);
      assert.equal(await sections.first().locator('.share-photo').count(), 1);
      assert.equal(await sections.last().locator('.share-photo').count(), 1);
    },
    async publicFolderRefresh(page) {
      const folder = { public: true, share: { folderId: 'campus', originLabel: '校园编辑部', mode: 'read' },
        groups: [{ id: 'campus', name: '活动资料', parentId: null, projectIds: [11] }],
        albums: [{ id: 11, name: '运动会', count: 1, groups: ['campus'] }] };
      const albumResponse = Promise.withResolvers();
      let rootReads = 0, allowRoot = true, revoked = false;
      const isRoot = request => {
        const url = new URL(request.url());
        return url.pathname === '/api/share/refresh' && !url.searchParams.has('projectId');
      };
      const notifyVisible = async () => {
        await page.bringToFront();
        await page.waitForFunction(() => !document.hidden);
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      };
      await page.route('**/api/share/refresh?**', async route => {
        if (!isRoot(route.request())) {
          await albumResponse.promise;
          return route.fulfill({ json: { projectId: 11, title: '运动会相册', photos: [] } });
        }
        rootReads++;
        if (revoked) return route.fulfill({ status: 410, json: { error: 'REVOKED' } });
        if (!allowRoot) return route.fulfill({ status: 503, json: { error: 'INTERNAL_ERROR' } });
        return route.fulfill({ json: { folder } });
      });
      await page.goto(base + '/share/refresh');
      const root = page.getByRole('heading', { name: '活动资料' });
      await root.waitFor();
      assert.ok(await page.locator('.album-sharing-status > svg').evaluate(icon => icon.getBoundingClientRect().width <= 20));
      const readsBeforeAlbum = rootReads;
      const childStarted = page.waitForRequest(req => req.url().includes('projectId=11'));
      try {
        await page.getByRole('button', { name: '进入相册 运动会', exact: true }).click();
        await childStarted;
        await page.getByRole('status').filter({ hasText: '正在加载' }).first().waitFor();
        await notifyVisible();
      } finally {
        albumResponse.resolve();
      }
      await page.getByRole('heading', { name: '运动会相册' }).waitFor({ timeout: 3500 });
      assert.equal(rootReads, readsBeforeAlbum, 'Visibility changes inside an album do not refresh the folder');
      await page.getByRole('button', { name: '返回文件夹' }).click();
      await root.waitFor();
      const refresh = async status => {
        const done = page.waitForResponse(res => isRoot(res.request()) && res.status() === status);
        await notifyVisible();
        await done;
      };
      allowRoot = false;
      await refresh(503);
      await page.getByText('暂时无法刷新，正在显示上次加载的文件夹。').waitFor();
      assert.ok(await root.isVisible());
      assert.ok(await page.getByRole('button', { name: '进入相册 运动会', exact: true }).isVisible());
      allowRoot = true;
      folder.albums[0].name = '运动会（刷新后）';
      const retried = page.waitForResponse(res => isRoot(res.request()) && res.status() === 200);
      await page.getByRole('button', { name: '重新加载' }).click();
      await retried;
      await page.getByRole('button', { name: '进入相册 运动会（刷新后）', exact: true }).waitFor();
      await page.getByText('暂时无法刷新，正在显示上次加载的文件夹。').waitFor({ state: 'detached' });
      revoked = true;
      await refresh(410);
      await page.getByRole('alert').getByText('分享者已撤销链接。', { exact: true }).waitFor();
      assert.equal(await page.locator('.shared-folder-view .project-card').count(), 0);
      assert.equal(await root.count(), 0);
      assert.equal(await page.getByRole('button', { name: '重新加载', exact: true }).count(), 0);
    },
    async publicFolder(page) {
      await page.goto(base + '/share/folder-test');
      await page.getByRole('button', { name: '打开文件夹 Events Folder', exact: true }).click();
      await page.locator('.shared-folder-view .project-card').first().click();
      await page.locator('.share-photo').first().click();
      await page.locator('.sv-viewer').waitFor();
      await page.goBack();
      await page.locator('.sv-viewer').waitFor({ state: 'detached' });
      assert.equal(new URL(page.url()).searchParams.get('projectId'), '1');
      await page.goBack();
      await page.locator('.shared-folder-view h1').filter({ hasText: 'Events Folder' }).waitFor();
      await page.goBack();
      await page.locator('.shared-folder-view h1').filter({ hasText: 'Campus Folder' }).waitFor();
    },
    async mobile(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(base + '/?folder=events');
      await page.locator('.desktop-album .project-card').first().click();
      await page.locator('[data-photo-id="101"] img').first().click();
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.locator('.viewer-overlay').evaluate(async element => {
        await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
      });
      await page.screenshot({ path: path.join(screenshotDir, 'mobile-viewer.png') });
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '返回上一页', exact: true }).click();
      await page.getByRole('heading', { name: /Events Folder/, level: 1 }).waitFor();
      await page.screenshot({ path: path.join(screenshotDir, 'mobile-returned-folder.png') });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    },
    async videoProjectVersions(page) {
      const ctx = page.context();
      const draftKey = 'mamage_video_editor_project_v2:7:1';
      await ctx.addInitScript(key => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
          name: '采访剪辑', serverProjectId: '18', cloudVersion: 1, cloudSynced: true,
          clips: [], audioClips: [], sources: [], captions: [],
        }));
      }, draftKey);
      let version = 1, original = '采访剪辑', copy = null, deleted = false;
      await ctx.route('**/api/video-projects', route => {
        if (route.request().method() !== 'POST') return route.fulfill({ json: { projects: [] } });
        copy = route.request().postDataJSON().name;
        return route.fulfill({ status: 201, json: { project: { id: '19', version: 1 } } });
      });
      await ctx.route('**/api/video-projects/18', route => {
        assert.equal(route.request().headers()['x-mamage-unit-id'], '1');
        if (deleted) return route.fulfill({ status: 404, json: { error: 'VIDEO_PROJECT_NOT_FOUND' } });
        const body = route.request().postDataJSON();
        if (body.expectedVersion !== version) return route.fulfill({ status: 409, json: { error: 'VIDEO_PROJECT_CHANGED' } });
        original = body.name;
        return route.fulfill({ json: { project: { id: '18', version: ++version } } });
      });
      await page.goto(base + '/function/video');
      const peer = await ctx.newPage();
      try {
        await peer.goto(base + '/function/video');
        const name = tab => tab.getByRole('textbox', { name: '工程名称' });
        const peerName = await name(peer).elementHandle();
        await peer.waitForFunction(input => input.value === '采访剪辑', peerName);
        const edit = async (tab, title) => {
          await name(tab).fill(title);
          await tab.getByRole('button', { name: '立即保存' }).click();
        };
        await edit(page, '校对完成');
        await page.getByText('剪辑工程已保存到服务端', { exact: true }).waitFor();
        await edit(peer, '镜头重排');
        const notice = peer.getByRole('alert').filter({ hasText: '另一位编辑已保存了新版本' });
        await notice.waitFor();
        assert.equal(original, '校对完成');
        await peer.reload(); await notice.waitFor();
        assert.equal(await name(peer).inputValue(), '镜头重排');
        await peer.getByRole('button', { name: '另存为新工程' }).click();
        await peer.getByText('剪辑工程已保存到服务端', { exact: true }).waitFor();
        assert.equal(copy, '镜头重排');
        assert.equal(original, '校对完成');
        deleted = true;
        await edit(page, '本地继续编辑');
        await page.getByRole('alert').filter({ hasText: '云端工程已删除或不可用' }).waitFor();
        assert.equal(await page.getByRole('button', { name: '查看云端版本' }).count(), 0);
      } finally { await peer.close(); }
    },
    async videoDraftIsolation(page) {
      const legacy = { name: '没有账号信息的旧工程', clips: [], sources: [], captions: [] };
      const oldKey = 'mamage_video_editor_project_v1';
      const key = (account, unit) => `mamage_video_editor_project_v2:${account}:${unit}`;
      const first = key(7, 1), second = key(7, 2), other = key(8, 1);
      await page.addInitScript(({ oldKey, legacy, first, second, other }) => {
        if (localStorage.getItem(oldKey)) return;
        localStorage.setItem(oldKey, JSON.stringify(legacy));
        for (const [key, name] of [[first, '采访初剪'], [second, '院庆剪辑'], [other, '同事的工程']])
          localStorage.setItem(key, JSON.stringify({ name, clips: [], captions: [], sources: [] }));
      }, { oldKey, legacy, first, second, other });
      let unit = 1, account = 7;
      const writes = [];
      await page.route('**/api/users/me', route => route.fulfill({ json: { id: account, name: '测试编辑', role: 'superadmin', activeUnitId: unit, permissions: ['ai.generate','photos.view'] } }));
      await page.route('**/api/workspaces', route => route.fulfill({ json: { enabled: true, activeUnitId: unit, units: [{id:unit,name:'活动组'}] } }));
      await page.route('**/api/video-projects', route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { projects: [] } });
        writes.push(route.request().postDataJSON());
        return route.fulfill({ status: 201, json: { project: { id: '14' } } });
      });
      await page.goto(base + '/function/video');
      const name = page.getByRole('textbox', { name: '工程名称' });
      const expectName = expected => page.waitForFunction(expected => document.querySelector('input[aria-label="工程名称"]')?.value === expected, expected);
      await expectName('采访初剪');
      await name.fill('采访复剪');
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.name === '采访复剪', first);
      unit = 2; await page.reload(); await expectName('院庆剪辑');
      account = 8; unit = 1; await page.reload(); await expectName('同事的工程');
      account = 9; await page.reload(); await expectName('未命名视频工程');
      await page.getByRole('button', { name: '导入本机旧工程' }).click();
      await page.getByRole('dialog').getByRole('button', { name: '确认导入' }).click();
      await expectName(legacy.name);
      assert.equal(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).name, oldKey), legacy.name);
      assert.equal(writes.length, 0, 'opening a local draft does not create a cloud project');
    },
    async videoTranscriptEdit(page) {
      const key = 'mamage_video_editor_project_v2:7:1';
      const transcript = { status: 'done', coverage: { end: 9.475, complete: true }, segments: [
        { start: 0, end: 2.332, text: '这里是今天的校园广播。' },
        { start: 2.332, end: 5.937, text: '那天，我们录下了第一段校史口述。' },
        { start: 5.937, end: 9.475, text: '后来，档案馆也收藏了这段录音。' },
      ] };
      const draft = { name: '口述史选段', clips: [{ id: 'intro', kind: 'blank', inPoint: 0, outPoint: 0.5 }],
        sources: [{ id: 'speaker', name: '校史口述 · 校园广播站', duration: 9.5, assetId: '31', url: '/qa-interview.webm',
          analysis: { audio: { transcript } } }] };
      await page.addInitScript(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), { key, draft });
      const media = fs.readFileSync(path.join(__dirname, 'fixtures/interview-example.webm'));
      await page.route('**/qa-interview.webm', route => serveMedia(route, media, 'video/webm'));
      await page.route('**/api/video-projects', route => route.fulfill({ json: route.request().method() === 'GET'
        ? { projects: [] } : { project: { id: '91', version: 1 } } }));
      await page.route('**/api/video-projects/91', route => route.fulfill({ json: { project: { id: '91', version: 2 } } }));
      await page.goto(base + '/function/video');
      const show = page.getByRole('button', { name: /校园广播站.*按原话选段/ });
      for (const width of [1280,390]) {
        await page.setViewportSize({ width, height: 844 });
        await show.click();
        const dialog = page.getByRole('dialog', { name: draft.sources[0].name });
        const insert = dialog.getByRole('button', { name: '加入时间线和原话字幕' });
        assert.equal(await insert.isDisabled(), true);
        await dialog.getByRole('searchbox').fill('校史口述');
        const cue = dialog.getByRole('button', { name: /录下了第一段/ });
        await cue.focus(); await page.keyboard.press('Enter');
        assert.equal(await cue.getAttribute('aria-pressed'), 'true');
        // The 3.6-second excerpt must actually play after loading and seeking.
        await page.waitForFunction(() => {
          const video = document.querySelector('.ve-transcript-cut video');
          return video?.paused && video.currentTime >= 5.90 && video.currentTime < 6.15;
        }, undefined, { timeout: 15000 }).catch(async () => {
          const state = await dialog.locator('video').evaluate(v => [v.currentTime, v.paused, v.duration, v.readyState, v.error?.code]);
          throw Error('试听结束状态 ' + JSON.stringify(state));
        });
        const box = await dialog.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width + 1);
        await dialog.screenshot({ path: path.join(screenshotDir, 'interview-quote-' + width + '.png') });
        await insert.click();
        await page.waitForFunction(key => {
          const saved = JSON.parse(localStorage.getItem(key));
          return saved.clips.length === 2 && saved.clips[1].sourceId === 'speaker'
            && saved.clips[1].inPoint === 2.332 && saved.clips[1].outPoint === 5.937
            && saved.clips[1].transcriptCue?.text === '那天，我们录下了第一段校史口述。';
        }, key);
        await page.getByTitle('撤销', { exact: true }).click();
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).clips.length === 1, key);
      }
      // Some intranet media origins return the whole stream and cannot seek in this browser.
      await page.route('**/qa-interview.webm', route => route.fulfill({ contentType: 'video/webm', body: media }));
      await page.reload();
      await show.click();
      const dialog = page.getByRole('dialog', { name: draft.sources[0].name });
      await dialog.getByRole('button', { name: /录下了第一段/ }).click();
      await dialog.getByText('原片暂时无法跳播到这句，已保留选段。').waitFor();
      assert.ok(await dialog.locator('video').evaluate(video => video.paused && video.currentTime < 2.332));
      assert.equal(await dialog.getByRole('button', {name: '加入时间线和原话字幕'}).isEnabled(), true);
    },
    async videoRoughCutDuringEdit(page) {
      const key = 'mamage_video_editor_project_v2:7:1';
      await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({ name: '采访剪辑测试', clips: [],
        sources: [{ id: 'shot', name: '校史采访', assetId: 8, duration: 100, url: '/qa-source.webm',
          analysis: { transcript: { status: 'partial', coverage: { end: 99, complete: false }, text: '完整转写索引',
            segments: Array.from({ length: 99 }, (_, i) => ({ start: i, end: i + 1, text: i === 93 ? '回到校园' : '采访 ' + i })) } } }] })), key);
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route('**/api/ai/video/rough-cut', async route => {
        await gate;
        await route.fulfill({ json: { provider: 'model', model: 'test', plan: { title: '校史初稿', clips: [
          { sourceId: 'shot', start: 1, end: 2 }], captions: [{ at: 0, text: '校史' }] } } });
      });
      await page.goto(base + '/function/video');
      await page.getByLabel('剪辑目标').fill('保留原话“回到校园”');
      const arrived = page.waitForRequest(req => new URL(req.url()).pathname === '/api/ai/video/rough-cut');
      await page.getByRole('button', { name: 'AI 自动粗剪' }).click();
      const source = (await arrived).postDataJSON().sources[0];
      assert.equal(source.url, undefined);
      assert.equal(source.analysis.transcript.text, undefined);
      assert.equal(source.analysis.transcript.segments.length, 8);
      assert.ok(source.analysis.transcript.segments.some(cue => cue.start === 93 && cue.text === '回到校园'));
      await page.getByRole('button', { name: '＋ 留白' }).click();
      release();
      const proposed = page.getByRole('button', { name: '应用这份粗剪' });
      await proposed.waitFor();
      await page.getByText('参与编排的素材 1/1 段，采用了 1 段。').waitFor();
      assert.equal(await page.locator('.ve-clip.is-blank').count(), 1);
      await proposed.click();
      assert.equal(await page.locator('.ve-clip.is-blank').count(), 0);
      await page.getByTitle('撤销', { exact: true }).click();
      await page.locator('.ve-clip.is-blank').waitFor();
      assert.equal(await page.locator('.ve-caption-track button').count(), 0);
    },
    async videoTimelineControls(page) {
      const key = 'mamage_video_editor_project_v2:7:1';
      await page.route('**/api/video-projects', route => route.fulfill({ json: route.request().method() === 'GET'
        ? { projects: [] } : { project: { id: '91', version: 1 } } }));
      await page.route('**/api/video-projects/91', route => route.fulfill({ json: { project: { id: '91', version: 2 } } }));
      const draft = { name: '活动字幕', tracks: [
        { type: 'video', id: 'V1', clips: [{ id: 'first', kind: 'blank', inPoint: 0, outPoint: 1 },
          { id: 'second', kind: 'blank', inPoint: 0, outPoint: 1, transition: 'fade' }] },
        { type: 'caption', id: 'T1', clips: [{ start: 0, end: 0.24, text: '开场' }] },
        { type: 'audio', id: 'A1', clips: [{ id: 'track-a', sourceId: '采访源', inPoint: 0, outPoint: 1, timelineStart: 0.1, volume: 0 }] },
      ], sources: [{ id: '采访源', name: '原声', duration: 1, assetId: '21', url: '/qa-clip.webm' }] };
      await page.addInitScript(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), { key, draft });
      await page.route('**/qa-clip.webm', route => route.fulfill({ contentType: 'video/webm', path: path.join(__dirname, 'fixtures/video-1s.webm') }));
      await page.goto(base + '/function/video');
      const caption = page.locator('.ve-caption-track button');
      await caption.getByText('开场').waitFor();
      await caption.click();
      const dialog = page.getByRole('dialog', { name: '编辑字幕' });
      await dialog.getByLabel('字幕内容').fill('学院开场');
      await dialog.getByLabel('结束时间（秒）').fill('0.3');
      await dialog.getByRole('button', { name: '应用', exact: true }).click();
      await page.locator('.ve-preview-caption').getByText('学院开场').waitFor();
      const audio = page.locator('.ve-audio-track button');
      assert.match(await audio.innerText(), /0%$/);
      await audio.click();
      const audioEditor = page.getByRole('dialog', { name: '编辑背景音频' });
      await audioEditor.getByLabel('音量（%）').fill('50');
      await audioEditor.getByRole('button', { name: '应用', exact: true }).click();
      await audio.getByText(/50%/).waitFor();
      await page.getByRole('button', { name: '回到开头' }).click();
      await page.getByRole('button', { name: '播放', exact: true }).click();
      await page.locator('audio[data-preview-audio]').waitFor({ state: 'attached' });
      await page.waitForFunction(() => !document.querySelector('.ve-preview-caption'));
      await page.locator('[data-clip-id="second"].is-active').waitFor();
      await page.getByRole('button', { name: '播放', exact: true }).waitFor();
      await caption.click();
      await dialog.getByRole('button', { name: '删除字幕', exact: true }).click();
      assert.equal(await caption.count(), 0);
      await page.getByTitle('撤销', { exact: true }).click();
      await caption.getByText('学院开场').waitFor();
    },
    async videoCreateReceipt(page) {
      const posts = [], updates = [];
      await page.route('**/api/video-projects', route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { projects: [] } });
        const body = route.request().postDataJSON();
        posts.push([body.name, body.clientRequestId]);
        return posts.length === 1 ? route.abort('connectionreset') : route.fulfill({ status: 409,
          json: { error: 'CREATE_REQUEST_CHANGED', receipt: { id: '51', name: posts[0][0], version: 1 } } });
      });
      await page.route('**/api/video-projects/51', route => {
        const body = route.request().postDataJSON();
        updates.push([body.name, body.expectedVersion, body.project.serverProjectId]);
        return route.fulfill({ json: { project: { id: '51', name: body.name, version: 2 } } });
      });
      await page.goto(base + '/function/video');
      const name = page.getByRole('textbox', { name: '工程名称' });
      const save = page.getByRole('button', { name: '立即保存' });
      await name.fill('春季运动会');
      await save.click();
      await page.locator('.ve-save-status').filter({hasText:'服务端保存失败，进度已保存在本机'}).waitFor();
      await page.reload();
      await page.waitForFunction(() => document.querySelector('input[aria-label="工程名称"]')?.value === '春季运动会');
      await name.fill('春季运动会 · 复剪');
      await save.click();
      await page.getByText('剪辑工程已保存到服务端', { exact: true }).waitFor();
      assert.match(posts[0][1], /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(posts[0][1], posts[1][1]);
      assert.deepEqual(updates, [['春季运动会 · 复剪', 1, '51']]);
    },
    async videoSaveDuringEdit(page) {
      let release, accept;
      const pending = new Promise(resolve => { release = resolve; });
      const received = new Promise(resolve => { accept = resolve; });
      const writes = [];
      await page.route('**/api/video-projects', async route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { projects: [] } });
        const name = route.request().postDataJSON().name;
        writes.push(name);
        if (writes.length === 1) { accept(); await pending; }
        return route.fulfill({ status: 201, json: { project: { id: String(writes.length), name } } });
      });
      await page.goto(base + '/function/video');
      const name = page.getByRole('textbox', { name: '工程名称' });
      await name.fill('第一份采访');
      await page.getByRole('button', { name: '立即保存' }).click();
      await received;
      await page.getByRole('button', { name: '新建工程' }).click();
      assert.equal(await name.inputValue(), '第一份采访', 'Do not discard the draft until the save is acknowledged');
      const ack = page.waitForResponse(response => response.url().endsWith('/api/video-projects') && response.request().method() === 'POST');
      release(); await ack;
      await page.waitForFunction(() => document.querySelector('input[aria-label="工程名称"]')?.value === '未命名视频工程');
      await name.fill('第二份采访');
      await page.getByRole('button', { name: '立即保存' }).click();
      await page.getByText('剪辑工程已保存到服务端', { exact: true }).waitFor();
      assert.deepEqual(writes, ['第一份采访','第二份采访']);
      await page.reload();
      await page.waitForFunction(() => document.querySelector('input[aria-label="工程名称"]')?.value === '第二份采访');
    },
    async videoUploadReceipt(page) {
      const key = 'mamage_video_editor_project_v2:7:1';
      const old = { id: 'legacy-shot', name: '采访.webm', offline: true, duration: 1, origin: 'local' };
      await page.addInitScript(({ key, old }) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ name: '采访初剪',
          sources: [old], clips: [{ id: 'clip-1', sourceId: old.id, inPoint: 0, outPoint: 1, speed: 1 }] }));
      }, { key, old });
      const calls = [];
      await page.route('**/api/video-projects/assets**', route => {
        const request = route.request();
        calls.push(new URL(request.url()).pathname.split('/').at(-1));
        if (calls.at(-1) === 'init') return route.fulfill({ json: { sessionId: 'receipt-1', upload: { uploadUrl: base + '/qa-signed', formFields: {} } } });
        if (calls.at(-1) === 'complete') {
          assert.equal(request.postDataJSON().sessionId, 'receipt-1');
          if (calls.filter(call => call === 'complete').length <= 2) return route.abort('connectionreset');
          assert.equal(request.headers()['x-mamage-unit-id'], '1');
          return route.fulfill({ json: { asset: { assetId: '17', id: '17', url: '/api/media/private-17', hasAudio: false } } });
        }
        return route.fulfill({ status: 500, json: {} });
      });
      await page.route('**/qa-signed', route => { calls.push('bytes'); return route.fulfill({ status: 204 }); });
      await page.goto(base + '/function/video');
      await page.locator('[data-source-id="legacy-shot"]').waitFor();
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByRole('button', { name: '＋ 本地', exact: true }).click(),
      ]);
      await chooser.setFiles({ name: old.name, mimeType: 'video/webm',
        buffer: fs.readFileSync(path.join(__dirname, 'fixtures/video-1s.webm')) });
      const reconnect = page.getByRole('dialog', { name: '选择如何导入视频' });
      await reconnect.getByLabel('缺失素材').selectOption(old.id);
      await reconnect.getByRole('button', { name: '重连缺失素材', exact: true }).click();
      const retry = page.getByRole('button', { name: '核对上传 采访.webm' });
      await retry.waitFor();
      await page.reload();
      await retry.click();
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.sources?.[0]?.assetId === '17', key);
      const draft = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
      assert.equal(draft.sources.length, 1);
      assert.equal(draft.sources[0].id, old.id);
      assert.equal(draft.clips[0].sourceId, old.id);
      assert.equal(draft.sources[0].url, '/api/media/private-17');
      assert.deepEqual(calls, ['init','bytes','complete','complete','complete']);
    },
    async videoAnalysisCoverage(page) {
      const key = 'mamage_video_editor_project_v2:7:1';
      const analysis = (status, recognized) => ({ version: 5, semanticStatus: status, coverage: { segmentCount: 4, visualSegments: recognized }, summary: '活动视频' });
      const media = fs.readFileSync(path.join(__dirname, 'fixtures/interview-example.webm'));
      await page.route('**/qa-analysis-source.webm', route => serveMedia(route, media, 'video/webm'));
      const sources = ['technical', 'partial', 'done'].map((status, index) => ({ id: 'local-' + index, assetId: index + 1,
        duration: 8, url: '/qa-analysis-source.webm', name: '采访素材 ' + (index + 1), analysis: analysis(status, index * 2) }));
      await page.addInitScript(({ key, sources }) => localStorage.setItem(key, JSON.stringify({ name: '分析覆盖', sources, clips: [] })), { key, sources });
      const requested = [];
      await page.route('**/api/video-projects/assets/*/analyze', route => {
        const id = Number(new URL(route.request().url()).pathname.split('/').at(-2));
        requested.push(id);
        return route.fulfill({ json: { analysis: id === 1 ? analysis('technical', 0) : analysis('done', 4) } });
      });
      await page.goto(base + '/function/video');
      await page.locator('[data-source-id="local-1"]').getByText(/画面识别 2\/4 段/).waitFor();
      await page.getByRole('button', { name: '分析 2 个素材' }).click();
      await page.getByText('画面识别完成 1 个，仅技术分段 1 个', { exact: true }).waitFor();
      assert.deepEqual(requested, [1, 2]);
      await page.getByRole('button', { name: '分析 1 个素材' }).waitFor();
      await page.locator('[data-source-id="local-0"]').getByText(/仅完成技术分段/).waitFor();
    },
    async videoAlbumPages(page) {
      const requests = [];
      let failPage = true;
      const readAlbums = [];
      await page.route('**/api/projects/list?**', route => {
        const params = new URL(route.request().url()).searchParams;
        const keyword = params.get('keyword') || '', page = Number(params.get('page')), size = Number(params.get('pageSize'));
        assert.equal(route.request().headers()['x-mamage-unit-id'], '1');
        requests.push({ keyword, page, size });
        if (page === 2 && failPage) { failPage = false; return route.fulfill({ status: 503, json: { error: 'temporarily unavailable' } }); }
        const id = keyword ? 790 : page;
        return route.fulfill({ json: { list: [{ id, projectName: keyword ? '校史采访' : '活动相册 ' + id }], hasMore: !keyword && page < 2, page } });
      });
      await page.route('**/api/photos?**', route => {
        const params = new URL(route.request().url()).searchParams;
        const albumId = params.get('projectId'), cursor = params.get('cursor');
        readAlbums.push([albumId, cursor, params.get('mediaType'), route.request().headers()['x-mamage-unit-id']]);
        const id = albumId === '790' ? 21 : cursor ? 9 : 15;
        const row = { id, type: 'normal', mediaType: 'video', originalFilename: '校史原片-' + id + '.MOV',
          url: '/api/media/' + id, thumbUrl: '/api/image/test.jpg', videoAnalysis: { version: 5, semanticStatus: 'technical', coverage: { complete: true, duration: 12 } } };
        return route.fulfill({ json: { list: [row], hasMore: id === 15, nextCursor: id === 15 ? '15' : null } });
      });
      await page.goto(base + '/function/video');
      const open = page.getByRole('button', { name: '＋ 相册', exact: true });
      await open.waitFor();
      await open.click();
      const picker = page.locator('.ve-project-picker');
      const first = picker.getByRole('checkbox', { name: /活动相册 1/ });
      await first.check();
      assert.ok(requests.every(req => req.size <= 50), 'each request fits the album API page limit');
      await picker.getByRole('button', { name: '加载更多相册' }).click();
      await picker.getByRole('button', { name: '重试' }).click();
      await picker.getByRole('checkbox', { name: /活动相册 2/ }).waitFor();
      assert.equal(await first.isChecked(), true);
      await picker.getByPlaceholder('搜索相册名称或标签').fill('校史');
      await picker.getByRole('checkbox', { name: /校史采访/ }).check();
      await picker.getByText('已选 2 个相册').waitFor();
      const removeFirst = picker.getByRole('button', { name: '移除 活动相册 1' });
      await removeFirst.click();
      await picker.getByText('已选 1 个相册').waitFor();
      await picker.getByPlaceholder('搜索相册名称或标签').fill('');
      await first.check();
      await picker.getByPlaceholder('搜索相册名称或标签').fill('校史');
      await picker.getByRole('checkbox', { name: /校史采访/ }).waitFor();
      await picker.screenshot({ path: path.join(screenshotDir, 'video-album-search.png') });
      await picker.getByRole('button', { name: '仅载入' }).click();
      for (const id of [9, 15, 21]) {
        const card = page.getByRole('button', { name: new RegExp('校史原片-' + id + '[.]MOV') });
        await card.waitFor();
        assert.equal(await card.getAttribute('draggable'), 'true', 'full analysis supplies the original duration');
        assert.equal(await card.locator('video').count(), 0, 'album thumbnail avoids opening each original video');
      }
      assert.deepEqual(readAlbums.sort(), [['1','','video','1'], ['1','15','video','1'], ['790','','video','1']]);
      assert.equal(requests.filter(req => req.page === 2).length, 2);
    },
    async mediaStudio(page) {
      const routes = [
        ['推文', 'wechat-composer', '图文排版', '.wechat-workspace .wxc-manager', '新建推文'],
        ['小红书', 'xiaohongshu', '封面与图序', '.news-writer[data-platform="xiaohongshu"]', '笔记正文'],
        ['新闻稿', 'news', '导语与图说', '.news-writer[data-platform="press_release"]', '新闻导语'],
        ['工作简报', 'brief', '工作进展表', '.news-writer[data-platform="report_brief"]', '事项 1'],
        ['视频剪辑', 'video', '剪辑与发布文案', '.video-editor', '工程名称'],
        ['微博', 'weibo', '快讯与话题', '.news-writer[data-platform="weibo"]', '微博正文'],
      ];
      const videoShortcuts = [['视频号', '报道与署名'], ['抖音', '开场与互动'], ['小红书视频', '封面与看点']];
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(base + '/function/weibo');
        const nav = page.locator('.media-studio-nav');
        const trigger = nav.getByRole('button', { name: /切换编辑类型/ });
        const station = nav.getByRole('button', { name: width > 900 ? '中转站' : '中转站菜单', exact: true });
        const menu = page.getByRole('menu', { name: '切换编辑类型', exact: true });
        const workspace = page.locator('.media-studio-workspace');
        const assertSelected = async name => {
          const current = menu.getByRole('menuitemradio', { name, exact: true, checked: true });
          await current.waitFor();
          assert.equal(await menu.getByRole('menuitemradio', { checked: true }).count(), 1);
          assert.equal(await current.getAttribute('aria-current'), 'page');
          const [, , hint] = routes.find(([label]) => label === name);
          assert.ok(await current.getByText(hint, { exact: true }).isVisible(), name + ' 选中项提示');
        };
        await workspace.getByRole('textbox', { name: '微博正文', exact: true }).waitFor();
        await station.waitFor();
        const y = (await workspace.boundingBox()).y;
        assert.ok((await nav.boundingBox()).height <= 40);
        assert.equal(await menu.isVisible(), false);
        await trigger.press('Enter');
        await menu.waitFor();
        assert.equal(await menu.getByRole('menuitemradio').count(), routes.length);
        await assertSelected('微博');
        // The visible task hint is deliberately excluded from the accessible name.
        for (const [name, hint] of videoShortcuts) {
          const shortcut = menu.getByRole('menuitem', { name, exact: true });
          assert.ok(await shortcut.getByText(hint, { exact: true }).isVisible(), name + ' 快捷入口提示');
        }
        assert.equal((await workspace.boundingBox()).y, y);
        const bounds = await menu.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
        await page.keyboard.press('Escape');
        assert.equal(await menu.isVisible(), false);
        assert.ok(await trigger.evaluate(button => button === document.activeElement));
        let active = '微博';
        for (const [label, slug, hint, editor, entry] of routes) {
          await trigger.click();
          await menu.waitFor();
          await assertSelected(active);
          const option = menu.getByRole('menuitemradio', { name: label, exact: true, checked: false });
          assert.equal(await option.getAttribute('href'), '/function/' + slug);
          assert.ok(await option.getByText(hint, { exact: true }).isVisible(), label + ' 入口提示');
          await option.click();
          await page.waitForURL('**/function/' + slug);
          await nav.getByRole('button', { name: '切换编辑类型，当前' + label, exact: true }).waitFor();
          const surface = workspace.locator(editor);
          await surface.waitFor();
          const library = slug === 'wechat-composer';
          const control = surface.getByRole(library ? 'button' : 'textbox', { name: entry, exact: true });
          await control.waitFor();
          assert.ok(library ? await control.isEnabled() : await control.isEditable(), label + ' 可直接开始操作');
          active = label;
          assert.equal(await menu.isVisible(), false);
          await station.waitFor();
          assert.ok(await station.evaluate(button => {
            const box = button.getBoundingClientRect();
            const platform = document.querySelector('.media-studio-trigger');
            return Boolean(button.closest('.media-studio-station-slot')) &&
              box.left >= platform.getBoundingClientRect().right && box.right <= innerWidth &&
              box.top >= 0 && box.bottom <= document.querySelector('.media-studio-workspace').getBoundingClientRect().top &&
              button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          }), `${label} at ${width}px keeps the station reachable above the editor`);
        }
        await station.press('Enter');
        const actions = page.getByRole(width > 900 ? 'menu' : 'region', { name: '中转站操作', exact: true });
        const preview = actions.getByRole(width > 900 ? 'menuitem' : 'button', { name: '预览', exact: true });
        await preview.press('Enter');
        const panel = page.locator('.station-panel.is-preview');
        await panel.waitFor();
        const box = await panel.boundingBox();
        const anchor = await station.boundingBox();
        assert.ok(box.y >= anchor.y + anchor.height && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 900);
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        await preview.waitFor();
        await page.keyboard.press('Escape');
        await actions.waitFor({ state: 'hidden' });
        await page.locator('.station-trigger:focus').waitFor();
      }
    },
    async stationBatch(page) {
      await page.goto(base);
      await page.getByTitle('中转站', { exact: true }).click();
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        document.addEventListener('copy', event => { window.stationCopyEvent = {
          html: event.clipboardData.getData('text/html'), plain: event.clipboardData.getData('text/plain'),
        }; });
      });
      const richCopy = page.getByTitle('复制为富文本 (HTML)');
      await richCopy.click();
      await page.waitForFunction(() => !!window.stationCopyEvent);
      const copied = await page.evaluate(() => {
        const dom = new DOMParser().parseFromString(window.stationCopyEvent.html, 'text/html');
        return { images: dom.images.length, links: window.stationCopyEvent.plain.split('\n'), videos: dom.links.length };
      });
      assert.equal(copied.images, 101);
      assert.equal(copied.videos, 1, 'Videos paste as links, never as broken pictures');
      assert.ok(copied.links.every(url => url.startsWith(base)), 'Copied links must work outside the gallery');
      const originalCopy = await page.evaluateHandle(() => document.execCommand);
      await page.evaluate(() => { document.execCommand = () => false; });
      await page.getByTitle('分享中转站').click();
      await page.getByRole('menu', { name: '分享有效期', exact: true }).getByRole('menuitem', { name: '1年', exact: true }).click();
      const link = page.getByRole('textbox', { name: '分享链接', exact: true });
      await link.waitFor();
      assert.equal(await link.inputValue(), base + '/share/station-fixture');
      await link.focus();
      assert.equal(await link.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), await link.inputValue());
      await page.getByRole('button', { name: '完成', exact: true }).click();
      await page.evaluate(original => { document.execCommand = original; }, originalCopy);
      await originalCopy.dispose();
      await page.getByTitle('中转站', { exact: true }).click();
      const panel = await openStationPreview(page);
      assert.equal(await panel.getByRole('checkbox', { checked: true }).count(), 100);
      await panel.getByLabel('选择复制批次').selectOption('100');
      assert.equal(await panel.getByRole('checkbox', { checked: true }).count(), 1);
      await panel.getByLabel('选择第 1 项用于复制').check();
      let checks = 0;
      await page.route('**/api/photos/album-transfer-targets?**', route => {
        const params = new URL(route.request().url()).searchParams;
        assert.equal(params.get('photoIds'),'101,201');
        assert.equal(params.get('sourceAvailability'),'1');
        checks++;
        return route.fulfill({json:{albums:checks === 1 ? [] : [{id:9,name:'活动归档',shared:true}],
          availablePhotoIds:checks === 1 ? [] : [201]}});
      });
      let submitted;
      await page.route('**/api/photos/album-transfer', route => {
        submitted = route.request().postDataJSON();
        return route.fulfill({json:{mode:'copy',photoIds:[901],targetProjectId:9}});
      });
      await panel.getByRole('button', { name: '复制到相册', exact: true }).click();
      const copy = page.getByRole('dialog', {name:'复制到相册'});
      await copy.getByText('本批暂无可转移的照片').waitFor();
      assert.equal(await copy.getByRole('button', {name:'复制 0 张照片'}).isEnabled(), false);
      await copy.getByRole('button', {name:'重新检查'}).click();
      await copy.getByText('1 张已移除或无复制权限，本次跳过').click();
      await copy.getByText('签到合影.jpg · #101', {exact:true}).waitFor();
      await copy.getByRole('radio', {name:/活动归档/}).check();
      await copy.screenshot({path:path.join(screenshotDir,'station-unavailable-sources.png'),animations:'disabled'});
      await copy.getByRole('button', {name:'复制 1 张照片'}).click();
      await copy.waitFor({state:'detached'});
      assert.deepEqual(submitted.photoIds,[201]);
      assert.equal(submitted.mode,'copy');
      const sibling = await page.context().newPage();
      await sibling.goto(base + '/?projectId=1&photoId=101');
      await sibling.locator('.viewer-overlay.is-open').waitFor();
      await sibling.evaluate(() => { window.originalAlbumTab = true; });
      await page.getByRole('button', { name: /账户菜单/ }).click();
      await page.getByRole('button', { name: '退出账号', exact: true }).click();
      await page.waitForURL('**/login?signed_out=1');
      await sibling.locator('.viewer-overlay').waitFor({ state: 'detached', timeout: 3000 });
      await sibling.locator('.auth-page-root').waitFor();
      assert.equal(await sibling.evaluate(() => window.originalAlbumTab), true, 'A credential change resets the session in place');
      assert.equal(await sibling.locator('.detail-page').count(), 0);
      assert.equal(await sibling.evaluate(() => window.__MAMAGE_LAST_PROJECT), undefined);
      await sibling.close();
      assert.deepEqual(await page.evaluate(() => ['photo-transfer-selection:7:unknown:1','photo-transfer-selection'].map(key => localStorage.getItem(key))), [null, null]);
    },
    async stationPhotoDrop(page) {
      await openWechatDraft(page);
      const checked = [];
      await page.route('**/api/photos/station-items', route => {
        const ids = route.request().postDataJSON().photoIds;
        assert.equal(route.request().method(), 'POST');
        checked.push([ids, route.request().headers()['x-mamage-unit-id']]);
        // Photo 104 has been withdrawn since the selection was saved on this browser.
        return route.fulfill({ json: { items: photos.filter(photo => ids.includes(photo.id) && photo.id !== 104)
          .map(photo => ({ ...photo, projectTitle: album.title, tags: ['exchange'] })) } });
      });
      const trigger = page.locator('[data-transfer-station-root] [title="中转站"]');
      const sourcePane = page.locator('.news-source-pane');
      const count = sourcePane.locator('.news-attachment-count');
      const articleType = page.getByRole('combobox', { name: '文章类型', exact: true });
      await trigger.waitFor();
      assert.equal(await trigger.getAttribute('draggable'), 'true');
      await trigger.click();
      const preview = await openStationPreview(page);
      await preview.locator('.transfer-media-item').first().dragTo(articleType);
      await count.getByText('1 张', { exact: true }).waitFor();
      await trigger.dragTo(articleType);
      await count.getByText('30 张', { exact: true }).waitFor();
      await trigger.dragTo(articleType);
      assert.equal(await count.innerText(), '30 张');
      assert.equal(await sourcePane.getAttribute('data-photo-drag-over'), null);
      const key = await activeWriterKey(page);
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').selectedPhotos?.length === 30, key);
      const persisted = await page.evaluate(key => ({
        attached: JSON.parse(localStorage.getItem(key)).selectedPhotos,
        station: JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).length,
      }), key);
      assert.deepEqual(persisted.attached.map(photo => photo.id), Array.from({ length: 31 }, (_, i) => i + 101).filter(id => id !== 104));
      assert.deepEqual(checked, [[[101], '1'], [Array.from({ length: 30 }, (_, i) => i + 102), '1']]);
      assert.equal(persisted.attached[0].projectTitle, 'Campus Album');
      assert.deepEqual(persisted.attached[0].tags, ['exchange']);
      assert.equal(persisted.station, 33);
      await page.reload();
      await count.getByText('30 张', { exact: true }).waitFor();
    },
    async stationMenuMobile(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(base);
      const trigger = page.getByRole('button', { name: '中转站菜单' });
      // Sample the first real transition in one callback. Finishing it in a
      // separate command can leave the listener armed for the next opening.
      await page.evaluate(() => {
        function capture(event) {
          if (event.propertyName !== 'transform' || !event.target.matches('.station-fan[data-open="true"] .station-fan-slot:last-child')) return;
          const slot = event.target;
          const transition = slot.getAnimations().find(animation => animation.transitionProperty === 'transform');
          if (!transition) return;
          document.removeEventListener('transitionrun', capture);
          const box = () => slot.getBoundingClientRect().toJSON();
          const timing = transition.effect.getTiming();
          try {
            transition.currentTime = 0;
            const start = box();
            transition.currentTime = timing.delay + timing.duration / 2;
            const middle = box();
            transition.finish();
            window.stationFanMotion = { start, middle, end: box() };
          } finally {
            if (transition.playState !== 'finished') transition.finish();
          }
        }
        document.addEventListener('transitionrun', capture);
      });
      await trigger.click();
      const fan = page.locator('.station-fan');
      await page.waitForFunction(() => Boolean(window.stationFanMotion));
      const motion = await page.evaluate(() => window.stationFanMotion);
      const launcher = await trigger.boundingBox();
      assert.ok(motion, 'The fan animates its position when opened');
      assert.ok(Math.abs(motion.start.y + motion.start.height / 2 - launcher.y - launcher.height / 2) < 2,
        'Actions emerge from the centre of the launcher');
      const centerY = box => box.y + box.height / 2;
      const progress = (centerY(motion.middle) - centerY(motion.start)) / (centerY(motion.end) - centerY(motion.start));
      assert.ok(progress > 0 && progress < 1, 'The final action moves through intermediate positions');
      await page.getByRole('button', { name: '分享', exact: true }).click();
      const options = page.locator('.transfer-expiry-option');
      await options.last().waitFor();
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('.transfer-expiry-option')).at(-1)?.getAnimations()
          .every(animation => !animation.pending && ['finished', 'idle'].includes(animation.playState)));
      const boxes = await options.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
      assert.equal(boxes.length, 8);
      await page.getByRole('button', { name: '1年', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: '永久', exact: true }).count(), 0);
      if (process.env.NAV_STATION_SCREENSHOT) await page.screenshot({ path: process.env.NAV_STATION_SCREENSHOT, animations: 'disabled' });
      for (const [i, box] of boxes.entries()) {
        assert.ok(box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= 390 && box.top >= 0 && box.bottom <= 844);
        for (const other of boxes.slice(i + 1)) {
          const overlap = Math.max(0, Math.min(box.right, other.right) - Math.max(box.left, other.left))
            * Math.max(0, Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top));
          assert.equal(Math.round(overlap), 0, 'Share durations must have separate touch targets');
        }
      }
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '分享', exact: true }).waitFor();
      await page.waitForFunction(() => {
        const slots = Array.from(document.querySelectorAll('.station-fan[data-open="true"] .station-fan-slot'));
        return slots.length > 0 && slots.every(slot => slot.getAnimations()
          .every(animation => !animation.pending && ['finished', 'idle'].includes(animation.playState)));
      });
      // Observe the closing state in the browser. It only lasts 160 ms.
      await fan.evaluate(node => {
        const observer = new MutationObserver(() => {
          if (node.isConnected && node.inert && node.dataset.open === 'false') {
            window.fanClosedInert = true;
            observer.disconnect();
          }
        });
        observer.observe(node, { attributes: true });
      });
      await page.keyboard.press('Escape');
      await fan.waitFor({ state: 'detached' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      assert.equal(await trigger.evaluate(button => button === document.activeElement), true);
      assert.equal(await page.getByRole('button', { name: '1天', exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => window.fanClosedInert), true);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await trigger.click();
      assert.equal(await fan.evaluate(node => node.querySelector('.station-fan-slot').getAnimations().length), 0);
      await trigger.click();
      await fan.waitFor({ state: 'detached' });
    },
    async stationMenuLegacy(page) {
      await page.setViewportSize({ width: 740, height: 360 });
      await page.goto(base);
      await page.getByRole('button', { name: '中转站菜单' }).click();
      await page.getByRole('button', { name: '分享', exact: true }).click();
      const permanent = page.getByRole('button', { name: '永久', exact: true });
      await permanent.waitFor();
      assert.equal(await page.getByRole('button', { name: '1年', exact: true }).count(), 0);
      const result = page.waitForResponse(res => res.url() === base + '/api/share' && res.request().method() === 'POST');
      await permanent.click();
      assert.equal((await result).status(), 200);
    },
    async stationUnregisteredMedia(page) {
      await page.goto(base);
      const launcher = page.getByTitle('中转站', { exact: true });
      await launcher.click();
      await page.getByTitle('分享中转站').click();
      await page.getByRole('menuitem', { name: '1天', exact: true }).click();
      await page.getByText('中转站有 1 项缺少图库编号，请移出这些素材或从相册重新存入', { exact: true }).first().waitFor();
      await page.getByRole('menu', { name: '分享有效期', exact: true }).waitFor({ state: 'hidden' });
      await launcher.click();
      await openStationPreview(page);
      const row = page.locator('.transfer-media-item').filter({ hasText: '缺少图库编号' });
      assert.equal(await row.count(), 1);
      await row.getByRole('button', { name: '移出中转站' }).click();
      await page.locator('.transfer-preview-panel').getByRole('button', { name: '返回', exact: true }).click();
      await page.getByTitle('分享中转站').click();
      const response = page.waitForResponse(res => res.url() === base + '/api/share' && res.request().method() === 'POST');
      await page.getByRole('menuitem', { name: '1天', exact: true }).click();
      assert.equal((await response).status(), 200);
    },
    stationTabEdits: page => checkStationTabs(page, base),
    stationLanTabs: page => checkStationTabs(page, 'http://mamage-intranet.test'),
    async stationUnavailableStorage(page) {
      await page.goto(base);
      const launcher = page.getByTitle('中转站', { exact: true });
      await launcher.click();
      const rows = (await openStationPreview(page)).locator('.transfer-media-item');
      assert.equal(await rows.count(), 2);
      await page.evaluate(() => {
        for (const method of ['setItem', 'removeItem']) {
          const original = Storage.prototype[method];
          Storage.prototype[method] = function (key, ...args) {
            if (key === 'photo-transfer-selection:7:unknown:1') throw new DOMException('Fixture storage denial', 'SecurityError');
            return original.call(this, key, ...args);
          };
        }
      });
      await rows.first().getByRole('button', { name: '移出中转站' }).click();
      await page.getByText('已在本页移出，浏览器未能保存，刷新后素材可能再次出现', { exact: true }).waitFor();
      assert.equal(await rows.count(), 1);
      await page.locator('.transfer-preview-panel').getByRole('button', { name: '返回', exact: true }).click();
      await page.getByTitle('清空中转站').click();
      await page.getByRole('button', { name: '清空', exact: true }).last().click();
      await page.getByText('已在本页清空，浏览器未能保存，刷新后素材可能再次出现', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).length), 2);
    },
    async stationPhotoMobile(page) {
      await page.setViewportSize({ width: 390, height: 860 });
      await openWechatDraft(page);
      const trigger = page.getByRole('button', { name: '中转站菜单' });
      await trigger.waitFor();
      assert.notEqual(await trigger.getAttribute('draggable'), 'true');
      const addPhotos = page.getByRole('button', { name: '添加活动照片' });
      assert.equal(await addPhotos.evaluate(node => getComputedStyle(node).borderTopStyle), 'solid');
      await addPhotos.click();
      const picker = page.getByRole('dialog').filter({ hasText: '选择活动照片' });
      await picker.getByRole('button', { name: '中转站', exact: true }).click();
      await picker.getByRole('button', { name: '选择照片 101', exact: true }).click();
      await picker.getByRole('button', { name: '使用所选照片', exact: true }).click();
      await page.locator('.news-attachment-count').getByText('1 张', { exact: true }).waitFor();
    },
    async articlePhotoDescriptions(page) {
      const title = '入学报道', caption = '新生报到现场', alt = '志愿者指向展板上的二维码';
      const url = '/api/image/test.jpg';
      const text = '# ' + title + '\n\n![' + caption + '](' + url + ')\n\n正文继续。';
      await page.addInitScript(({title, text, caption, alt, url}) => {
        const photo = {id:101, url, thumbUrl:url};
        localStorage.setItem('mamage.aiNewsWriter.draft.v2:7:1', JSON.stringify({selectedChannels:['press_release'],
          activeChannelKey:'press_release', selectedPhotos:[photo], channelContent:{press_release:{
            title, markdownText:text, photos:[{...photo, alt, caption}],
          }}}));
      }, {title, text, caption, alt, url});
      await page.goto(base + '/function/news');
      const image = page.locator('.news-edit-photo img');
      await image.waitFor();
      assert.equal(await image.getAttribute('alt'), alt);
      await page.getByRole('tab', {name:'预览',exact:true}).click();
      const preview = page.locator('.news-article-preview');
      const figure = preview.locator('figure').filter({has:page.locator('figcaption', {hasText:caption})});
      await figure.waitFor();
      assert.equal(await figure.locator('img').getAttribute('alt'), alt);
      const download = page.waitForEvent('download');
      await page.getByRole('button', {name:'导出 Word 文档'}).click();
      const file = await download;
      const xml = require('node:child_process').execFileSync('unzip', ['-p', await file.path(), 'word/document.xml'], {encoding:'utf8'});
      assert.ok(xml.includes('descr="' + alt + '"'));
      assert.ok(xml.includes('>' + caption + '<') && xml.includes('正文继续。'));
      await page.getByRole('tab', {name:'编辑',exact:true}).click();
      await page.getByRole('button', {name:'清空图题'}).click();
      await page.getByRole('tab', {name:'预览',exact:true}).click();
      assert.equal(await preview.locator('figure figcaption').count(), 0);
      await preview.locator('figure img').waitFor();
      assert.equal(await preview.locator('figure img').getAttribute('alt'), alt);
    },
    async compositionPictureSuggestions(page) {
      const cropped = 'data:image/jpeg;base64,' + image.toString('base64');
      const file = { id: 82, name: '采访配图', draftKind: 'layout', title: '采访', revision: 1,
        doc: [cropped, '', '', ''].map((src, i) => ({ uid: 'slot-' + i, src, kind: 'styled', type: 'imageCard',
          blockId: 'builtin-imageCard-minimal-underline', caption: ['编辑裁切图','占位图：现场','占位图：现场','占位图：采访'][i] })) };
      const longCaption = '活动照片 2。编辑核实了展板型号、展品来源和这一张照片的拍摄时段。说明末尾另附供图单位与摄影署名。📷';
      const sampleIds = {1:1681, 41:1681, 2:1687, 3:1688, 5:1691, 45:1691, 6:1683};
      await page.route(/\/(?:qa-\d+\.jpg|api\/image\/uploads\/campus\.jpg)(?:\?|$)/, route => {
        const id = Number(/qa-(\d+)/.exec(route.request().url())?.[1] || 5);
        const directory = process.env.MAMAGE_NEWS_QA_IMAGES;
        const file = directory && path.join(directory, sampleIds[id] + '.jpg');
        return route.fulfill(file && fs.existsSync(file) ? {contentType:'image/jpeg',path:file} : {contentType:'image/jpeg',body:image});
      });
      file.doc[0].originalImageSrc = '/api/image/uploads/campus.jpg?ma=old';
      file.doc.push({ uid: 'html-photo', kind: 'raw', html: '<figure><img src="/qa-6.jpg"></figure>' });
      let saved, fail = true;
      const requests = [];
      const confirmedPhotos = [];
      await page.route('**/api/wechat-compositions', route => route.fulfill({ json: { items: [file] } }));
      await page.route('**/api/wechat-compositions/82', route => {
        if (route.request().method() === 'PUT') saved = route.request().postDataJSON();
        return route.fulfill({ json: { ...file, ...saved, revision: saved ? 2 : 1 } });
      });
      await page.route('**/api/photos/search?**', route => {
        const req = route.request(), q = new URL(req.url()).searchParams.get('q');
        assert.equal(new URL(req.url()).searchParams.get('mediaType'), 'image');
        requests.push([q, req.headers()['x-mamage-unit-id']]);
        if (q === '采访 推荐' && fail) { fail = false; return route.fulfill({ status: 503, json: { error: '稍后再试' } }); }
        const ids = q === '采访 推荐' ? [45,2,3] : [5,45,6,1,41,2];
        return route.fulfill({ json: { list: [{ id: 89, url: '/clip.mov', thumbUrl:'/clip.jpg' },
          ...ids.map(id => ({ id, selectionKey: 'source-' + ({41:1,45:5}[id] || id),
            url: id === 5 ? '/api/image/uploads/campus.jpg?ma=refreshed' : '/qa-' + id + '.jpg', title: '活动照片 ' + id, projectId:1, ...(id === 2 ? {description:longCaption, descriptionSource:'editor'} : {}) }))] } });
      });
      await page.route('**/api/photos/station-items', route => {
        const request = route.request();
        const { photoIds } = request.postDataJSON();
        assert.equal(request.method(), 'POST');
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        assert.deepEqual(photoIds, [1, 2]);
        confirmedPhotos.push(photoIds);
        return route.fulfill({ json: { items: [
          { id: 1, url: '/qa-1.jpg', projectId: 1 },
          { id: 2, url: '/qa-2.jpg', projectId: 1, description: longCaption, descriptionSource: 'editor' },
        ] } });
      });
      await page.goto(base + '/function/wechat-composer');
      await page.getByTitle('打开「采访配图」').click();
      await page.getByRole('tab', { name: '模板', exact: true }).click();
      const suggest = page.getByRole('button', { name: '为 3 张占位图配图' });
      await suggest.click();
      const dialog = page.getByRole('dialog', { name: 'AI 配图' });
      const slots = dialog.locator('.aif-slot');
      await dialog.getByRole('button', { name: '重试 1 个图位' }).waitFor();
      assert.equal(await slots.count(), 3);
      const firstSlot = slots.first();
      assert.equal(await firstSlot.locator('.wxc-photopick-thumb').count(), 4, 'One visible candidate per source');
      await firstSlot.getByRole('button', {name:'查看 2 张同源副本'}).click();
      for (const id of [5,45,6]) {
        const used = slots.first().getByRole('button', {name: '活动照片 ' + id + ' 稿中已用', exact:true});
        assert.equal(await used.getAttribute('aria-pressed'), 'false');
      }
      const repeated = slots.first().getByRole('button', {name:'活动照片 45 稿中已用',exact:true});
      await repeated.click();
      assert.equal(await repeated.getAttribute('aria-pressed'), 'true');
      await firstSlot.getByRole('button', {name:'收起同源副本'}).click();
      assert.equal(await repeated.getAttribute('aria-pressed'), 'true', 'A manually chosen copy remains visible when collapsed');
      await firstSlot.getByRole('button', {name:'活动照片 1',exact:true}).click();
      assert.equal(await slots.nth(0).getByRole('button', { name: '活动照片 1' }).getAttribute('aria-pressed'), 'true');
      assert.equal(await slots.nth(1).getByRole('button', { name: /^活动照片 2/ }).getAttribute('aria-pressed'), 'true');
      assert.equal(await slots.nth(1).getByRole('button', { name: '活动照片 41', exact:true }).count(), 0);
      const secondSlot = slots.nth(1);
      await secondSlot.getByText('核对图注', {exact:false}).first().click();
      await secondSlot.getByText(longCaption, {exact:true}).last().waitFor();
      assert.match(await secondSlot.locator('summary').innerText(), /人工编辑/);
      await secondSlot.locator('.aif-source').screenshot({path:path.join(screenshotDir,'wechat-caption-source.png'),animations:'disabled'});
      const locate = secondSlot.getByRole('link',{name:'在相册中定位照片'});
      assert.equal(await locate.getAttribute('href'), '/?projectId=1&focusPhotoId=2');
      const sample = {...photos[0], id:2, description:longCaption};
      await page.context().route('**/api/projects/1?**', route => route.fulfill({json:{...album,images:[sample]}}));
      const [source] = await Promise.all([page.context().waitForEvent('page'), locate.click()]);
      try {
        await source.locator('.detail-photo-item[data-photo-id="2"].is-photo-focused').waitFor();
      } finally { await source.close(); }
      assert.equal(await secondSlot.getByRole('button', {name:/^活动照片 2/}).getAttribute('aria-pressed'),'true');
      await secondSlot.getByRole('button', { name: '跳过此图' }).click();
      await dialog.getByRole('button', { name: '重试 1 个图位' }).click();
      await slots.nth(2).getByRole('button', { name: /^活动照片 2/ }).waitFor();
      assert.equal(await slots.nth(1).getByRole('button', { name: '已跳过' }).getAttribute('aria-pressed'), 'true');
      assert.ok(requests.every(([, unit]) => unit === '1'));
      assert.deepEqual(requests.map(([q]) => q).sort(), ['现场 推荐','采访 推荐','采访 推荐'].sort());
      if (process.env.MAMAGE_NEWS_QA_IMAGES) {
        await slots.first().locator('.aif-cands').evaluate(el => { el.scrollLeft = 0; });
        await page.waitForFunction(() => [...document.querySelectorAll('.aif-cands img')].every(img => img.complete && img.naturalWidth));
        await dialog.screenshot({path:path.join(screenshotDir,'wechat-used-photos.png'),animations:'disabled'});
      }
      assert.deepEqual(confirmedPhotos, []);
      await dialog.getByRole('button', { name: '替换 2 张占位图' }).click();
      await page.getByRole('button', { name: '为 1 张占位图配图' }).waitFor();
      assert.deepEqual(confirmedPhotos, [[1, 2]]);
      await page.locator('.wxc-editor-bar').getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('已保存', { exact: true }).first().waitFor();
      assert.deepEqual(saved.doc.filter(block => block.type === 'imageCard').map(({src}) => src), [cropped,'/qa-1.jpg','','/qa-2.jpg']);
      assert.deepEqual(saved.doc.filter(block => block.type === 'imageCard').map(({caption}) => caption), ['编辑裁切图','','占位图：现场',longCaption]);
      assert.deepEqual(saved.doc.filter(block => block.photoId).map(block => block.photoId), [1,2]);
      assert.equal(JSON.stringify(saved.doc).includes('selectionKey'), false);
      // Edit the screen-reader description independently of the printed caption.
      const kept = page.locator('[data-cve-uid="slot-0"].cve-block');
      await kept.locator('[data-cve-slot="caption"]').click();
      await kept.getByRole('button', {name:'75%', exact:true}).click();
      assert.equal(await kept.locator('img').evaluate(img => img.style.width), '75%', 'Changing photo width commits the active caption');
      await kept.locator('[data-cve-slot="caption"]').click();
      await page.getByRole('button', {name:'替代文本',exact:true}).click();
      const description = page.getByRole('dialog', {name:'图片替代文本'});
      await description.getByRole('textbox').fill('海报上的“校庆”二字');
      await description.getByRole('button', {name:'保存',exact:true}).click();
      assert.equal(await kept.locator('img').getAttribute('alt'), '海报上的“校庆”二字');
      assert.equal(await kept.locator('[data-cve-slot="caption"]').innerText(), '编辑裁切图');
      await page.evaluate(() => {
        navigator.clipboard.write = async items => { window.fixtureArticle = await (await items[0].getType('text/html')).text(); };
      });
      await page.getByRole('button', {name:'复制到公众号',exact:true}).click();
      // This fixture deliberately keeps one empty image slot to exercise manual skipping.
      const confirm = page.getByRole('button', {name:'仍然复制',exact:true});
      await page.waitForFunction(() => window.fixtureArticle || [...document.querySelectorAll('button')].some(button => button.textContent === '仍然复制'));
      if (await confirm.isVisible()) await confirm.click();
      await page.waitForFunction(() => window.fixtureArticle);
      const published = await page.evaluate(() => new DOMParser().parseFromString(window.fixtureArticle, 'text/html').body.textContent);
      assert.ok(published.includes(longCaption), 'The actual clipboard HTML includes the full caption and its credit');
      assert.ok(!published.includes('活动照片 1'), 'A selection label cannot silently become published copy');

    },
    async pickerSearchPages(page) {
      const file = { id: 82, name: '采访选图', draftKind: 'layout', revision: 1,
        doc: [{ uid: 'cover', kind: 'styled', type: 'imageCard', blockId: 'builtin-imageCard-minimal-underline',
          src: '/api/image/test.jpg', caption: '原始图题' }] };
      await page.route('**/api/wechat-compositions', route => route.fulfill({ json: { items: [file] } }));
      await page.route('**/api/wechat-compositions/82', route => route.fulfill({ json: file }));
      const queries = [];
      const confirmedPhotos = [];
      let secondPageCalls = 0;
      const photo = id => ({ id, title: '现场 ' + id, url: '/api/image/test.jpg?photo=' + id });
      await page.route('**/api/photos/search?**', route => {
        const request = route.request(), params = new URL(request.url()).searchParams;
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        assert.equal(params.get('mediaType'), 'image');
        const page = Number(params.get('page'));
        queries.push([params.get('q'), page]);
        if (page === 2 && ++secondPageCalls === 1) {
          const partial = { type: 'results', data: { list: [photo(99)] } };
          return route.fulfill({ contentType: 'application/x-ndjson', body: JSON.stringify(partial) + '\n{"type":"error"}\n' });
        }
        return route.fulfill({ json: { list: (page === 1 ? [1, 2] : [2, 3]).map(photo), total: 3, hasMore: page === 1 } });
      });
      await page.route('**/api/photos/station-items', route => {
        const request = route.request();
        const { photoIds } = request.postDataJSON();
        assert.equal(request.method(), 'POST');
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        assert.deepEqual(photoIds, [3]);
        confirmedPhotos.push(photoIds);
        return route.fulfill({ json: { items: [{ ...photo(3), url: photo(3).url + '&verified=1' }] } });
      });
      await page.goto(base + '/function/wechat-composer');
      await page.getByTitle('打开「采访选图」').click();
      await page.locator('.cve-canvas [data-cve-uid="cover"] img').click();
      const dialog = page.getByRole('dialog', { name: '选择照片（替换当前图片）' });
      await dialog.getByRole('tab', { name: 'AI 搜图' }).click();
      const input = dialog.getByRole('textbox');
      await input.fill('采访');
      assert.deepEqual(queries, []);
      await input.press('Enter');
      await dialog.getByRole('button', { name: '现场 1', exact: true }).waitFor();
      await input.fill('活动');
      await dialog.locator('.wxc-photopick-thumb').first().waitFor({ state: 'detached' });
      assert.deepEqual(queries, [['采访', 1]]);
      await dialog.getByRole('button', { name: 'AI 搜图', exact: true }).click();
      await dialog.getByRole('button', { name: '加载更多照片' }).click();
      await dialog.getByRole('alert').waitFor();
      assert.equal(await dialog.locator('.wxc-photopick-thumb').count(), 3);
      await dialog.getByRole('button', { name: '重试' }).click();
      await dialog.getByRole('button', { name: '现场 3' }).waitFor();
      assert.deepEqual(await dialog.locator('.wxc-photopick-label').allTextContents(), ['现场 1','现场 2','现场 3']);
      assert.deepEqual(queries, [['采访', 1], ['活动', 1], ['活动', 2], ['活动', 2]]);
      await dialog.screenshot({ path: path.join(screenshotDir, 'wechat-picker-search-page-two.png'), animations: 'disabled' });
      assert.deepEqual(confirmedPhotos, []);
      await dialog.getByRole('button', { name: '现场 3' }).click();
      await dialog.waitFor({ state: 'hidden' });
      const updated = page.locator('.cve-canvas [data-cve-uid="cover"]');
      assert.equal(new URL(await updated.locator('img').getAttribute('src'), base).search, '?photo=3&verified=1');
      assert.equal(await updated.locator('[data-cve-slot="caption"]').innerText(), '原始图题');
      assert.deepEqual(confirmedPhotos, [[3]]);
    },
    async favoriteKeyboardActions(page) {
      const file = {id:83, name:'收藏选材', revision:1, draftKind:'layout', doc:[{uid:'start',kind:'para',html:'编辑原稿'}]};
      const rows = [1, 2].map(id => ({id, kind:'photo', refKey:String(id), payload:{id, url:'/api/image/' + id + '.jpg', description:'收藏照片' + id}}));
      const authorizedUrl = '/api/image/authorized/2.jpg?ma=fixture';
      await page.route('**/api/wechat-compositions', r => r.fulfill({json:{items:[file]}}));
      await page.route('**/api/wechat-compositions/83', r => r.fulfill({json:file}));
      const reads = [], confirmations = [];
      let deleted = false;
      await page.route('**/api/favorites?**', route => {
        const kind = new URL(route.request().url()).searchParams.get('kind');
        reads.push(kind);
        return route.fulfill({ json: { favorites: kind === 'snippet' ? [] : rows } });
      });
      await page.route('**/api/favorites/1', r => {
        if (!deleted) { deleted = true; return r.fulfill({status:503, json:{message:'稍后再试'}}); }
        return r.fulfill({status:404,json:{code:4041,message:'favorite not found'}});
      });
      await page.route('**/api/photos/station-items', route => {
        const request = route.request();
        const { photoIds } = request.postDataJSON();
        confirmations.push({ method: request.method(), unit: request.headers()['x-mamage-unit-id'], photoIds });
        return route.fulfill({ json: { items: photoIds.includes(2)
          ? [{ ...rows[1].payload, projectId: 1, url: authorizedUrl }] : [] } });
      });
      await page.goto(base + '/function/wechat-composer');
      await page.getByTitle('打开「收藏选材」').click();
      await page.getByRole('tab', {name:'收藏',exact:true}).click();
      const cards = page.locator('.wxc-fav-photo-card'), blocks = page.locator('.cve-block');
      await cards.first().waitFor();
      const before = await blocks.count();
      assert.deepEqual(reads, ['styleBlock,photo', 'snippet']);
      await cards.first().getByTitle('取消收藏', {exact:true}).press('Enter');
      await page.getByText('取消收藏失败，请重试', {exact:true}).waitFor();
      assert.equal(await cards.count(), 2);
      assert.equal(reads.length, 2);
      await cards.first().getByTitle('取消收藏', {exact:true}).press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('.wxc-fav-photo-card').length === 1);
      assert.equal(await blocks.count(), before, 'removing a favorite must leave the manuscript untouched');
      await cards.first().getByRole('button', {name:'插入收藏照片2',exact:true}).press('Space');
      await page.waitForFunction(count => document.querySelectorAll('.cve-block').length === count + 1, before);
      assert.deepEqual(confirmations, [{ method: 'POST', unit: '1', photoIds: [2] }]);
      assert.match(await blocks.last().locator('img').getAttribute('src'), /\/authorized\/2[.]jpg\?ma=fixture/);
    },
    async pagedLayoutFavorites(page) {
      const file = { id: 86, revision: 1, name: '排版取材', draftKind: 'layout', doc: [] };
      const snippet = id => ({ id, kind: 'snippet', refKey: 'snippet-' + id, payload: {
        name: '样稿片段' + id, blocks: [{ kind: 'para', html: '样稿' + id }] } });
      const reads = [];
      let finishFirst, finishSecond;
      await page.route('**/api/wechat-compositions', route => route.fulfill({json:{items:[file]}}));
      await page.route('**/api/wechat-compositions/86', route => route.fulfill({json:file}));
      await page.route('**/api/favorites?**', async route => {
        const params = new URL(route.request().url()).searchParams, kind = params.get('kind');
        reads.push(kind);
        if (kind !== 'snippet') return route.fulfill({json:{favorites:[]}});
        assert.equal(params.get('limit'), '8');
        const cursor = params.get('cursor');
        if (!cursor) {
          await new Promise(resolve => { finishFirst = resolve; });
          return route.fulfill({json:{favorites:[10,9,8,7,6,5,4,3].map(snippet), nextCursor:3, hasMore:true}});
        }
        assert.equal(cursor, '3');
        await new Promise(resolve => { finishSecond = resolve; });
        return route.fulfill({json:{favorites:[2,1].map(snippet), nextCursor:null, hasMore:false}});
      });
      await page.route('**/api/favorites/10', route => route.fulfill({json:{deleted:true,id:10}}));
      await page.goto(base + '/function/wechat-composer');
      await page.getByTitle('打开「排版取材」').click();
      assert.deepEqual(reads, ['styleBlock,photo'], 'opening a draft does not load saved rich-text snippets');
      const first = page.waitForRequest(req => new URL(req.url()).searchParams.get('kind') === 'snippet');
      await page.getByRole('tab', {name:'收藏',exact:true}).click();
      await first;
      await page.getByText('正在读取排版收藏…', {exact:true}).waitFor();
      assert.equal(await page.getByText('在样式库或画布中点 ★ 收藏').count(), 0);
      finishFirst();
      const more = page.getByRole('button', {name:'加载更多排版收藏'});
      const second = page.waitForRequest(req => new URL(req.url()).searchParams.get('cursor') === '3');
      await more.click();
      await second;
      const remove = page.getByRole('button', {name:'取消收藏：样稿片段10',exact:true});
      await remove.click();
      await remove.waitFor({state:'detached'});
      finishSecond();
      await page.getByRole('button', { name:'插入样稿片段1',exact:true }).waitFor();
      assert.equal(await page.locator('.wxc-fav-snippet').count(), 9);
      assert.equal(await remove.count(), 0);
      assert.equal(await more.count(), 0);
    },
    async compositionTabWorkspace(page) {
      const ctx = page.context(), calls = [];
      let active = '1';
      const files = new Map([[71, { id: 71, unit: '1', name: '甲组采访', doc: [], draftKind: 'layout' }],
        [72, { id: 72, unit: '2', name: '乙组摄影', doc: [], draftKind: 'layout' }]]);
      await ctx.route('**/api/users/me', r => r.fulfill({ json: { id: 7, name: '双组编辑', role: 'admin', activeUnitId: Number(active),
        permissions: ['ai.generate', 'photos.view'] } }));
      await ctx.route('**/api/workspaces', r => r.fulfill({ json: { enabled: true, activeUnitId: Number(active),
        units: [1, 2].map(id => ({ id, name: '编辑组 ' + id, role: 'manager' })) } }));
      for (const endpoint of ['favorites', 'ai/news/recoverable-drafts', 'wechat-compositions**']) {
        await ctx.route('**/api/' + endpoint + (endpoint === 'favorites' ? '**' : ''), async route => {
          const req = route.request(), path = new URL(req.url()).pathname, method = req.method();
          const header = req.headers()['x-mamage-unit-id'], unit = header || active;
          calls.push({ unit: header, method, endpoint });
          const ok = json => route.fulfill({ json });
          if (path === '/api/favorites') return ok({ favorites: [] });
          if (!path.startsWith('/api/wechat-compositions')) return ok({ items: [] });
          if (path.endsWith('/wechat-compositions')) {
            if (method === 'GET') return ok({ items: [...files.values()].filter(file => file.unit === unit) });
            const copy = { ...req.postDataJSON(), id: 73, unit };
            files.set(73, copy); return ok(copy);
          }
          const id = Number(path.split('/').pop()), file = files.get(id);
          if (file?.unit !== unit) return route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } });
          if (method === 'PUT') Object.assign(file, req.postDataJSON());
          if (method === 'DELETE') files.delete(id);
          return ok(file);
        });
      }
      const manager = page.locator('.wxc-manager');
      const card = name => manager.locator('.wxc-manager-card').filter({ has: page.getByTitle('打开「' + name + '」', { exact: true }) });
      await page.goto(base + '/function/wechat-composer');
      await card('甲组采访').waitFor();
      active = '2';
      const peer = await ctx.newPage();
      try {
        await peer.goto(base + '/function/wechat-composer');
        await peer.getByTitle('打开「乙组摄影」').waitFor();
        assert.equal(await peer.getByTitle('打开「甲组采访」').count(), 0);
        await card('甲组采访').getByRole('button', { name: '复制', exact: true }).click();
        await card('甲组采访 副本').waitFor();
        await card('甲组采访 副本').getByRole('button', { name: '重命名', exact: true }).click();
        const rename = page.getByRole('dialog', { name: '重命名推文' });
        await rename.getByLabel('推文名称').fill('甲组剪报');
        await rename.getByRole('button', { name: '重命名', exact: true }).click();
        await card('甲组剪报').waitFor();
        await card('甲组剪报').getByRole('button', { name: '删除', exact: true }).click();
        await page.getByRole('dialog', { name: '删除推文文件' }).getByRole('button', { name: '删除', exact: true }).click();
        await card('甲组剪报').waitFor({ state: 'detached' });
        // Album sidebar and in-album search stay on the older tab's workspace.
        const mediaCalls = [];
        let failPage = true;
        const albumPhoto = (id, title) => ({ id, title, url: '/qa-' + id + '.jpg', projectId: 11 });
        for (const pattern of ['**/api/projects/list?**', '**/api/projects/11?**', '**/api/photos?**', '**/api/photos/search?**']) {
          await page.route(pattern, route => {
            const req = route.request(), url = new URL(req.url());
            const unit = req.headers()['x-mamage-unit-id'];
            mediaCalls.push([url.pathname, unit]);
            const ok = json => route.fulfill({json});
            if (url.pathname.endsWith('/list')) return ok({list:[{id:11,projectName:'甲组活动'}]});
            assert.equal(url.searchParams.get('projectId'), '11');
            if (url.pathname.endsWith('/search')) return ok({list:[albumPhoto(100, '检索命中')]});
            assert.equal(url.searchParams.get('mediaType'), 'image');
            assert.equal(url.searchParams.get('limit'), '60');
            if (url.searchParams.get('cursor') === '') return ok({list:[albumPhoto(111,'甲组现场')], hasMore:true, nextCursor:'111'});
            assert.equal(url.searchParams.get('cursor'), '111');
            if (failPage) { failPage = false; return route.fulfill({status:503,json:{error:'素材读取暂不可用'}}); }
            return ok({list:[albumPhoto(100,'甲组后台')],hasMore:false});
          });
        }
        await page.getByTitle('打开「甲组采访」').click();
        await page.getByRole('tab', {name:'相册',exact:true}).click();
        const sidebar = page.locator('.wxc-side-lib');
        await sidebar.getByRole('button', {name:'甲组活动'}).click();
        await sidebar.getByRole('button', {name:'甲组现场'}).waitFor();
        await sidebar.getByRole('button', {name:'加载更多'}).click();
        await sidebar.getByRole('alert').waitFor();
        await sidebar.getByRole('button', {name:'甲组现场'}).waitFor();
        await sidebar.getByRole('button', {name:'重试'}).click();
        await sidebar.getByRole('button', {name:'甲组后台'}).waitFor();
        const search = page.waitForResponse(response => response.url().includes('/api/photos/search?'));
        await sidebar.getByPlaceholder('相册内搜索…').fill('现场');
        await search;
        await sidebar.getByRole('button', {name:'检索命中'}).waitFor();
        assert.equal(await sidebar.getByRole('button', {name:'甲组现场'}).count(), 0);
        assert.deepEqual(mediaCalls, ['/api/projects/list','/api/photos','/api/photos','/api/photos','/api/photos/search'].map(path => [path,'1']));
        assert.deepEqual([...files.keys()], [71,72]);
        assert.ok(calls.length && calls.every(call => call.unit === '1' || call.unit === '2'));
        for (const method of ['POST','PUT','DELETE']) assert.ok(calls.some(call => call.method === method && call.unit === '1'));
        for (const endpoint of ['favorites','ai/news/recoverable-drafts']) assert.ok(calls.some(call => call.endpoint === endpoint && call.unit === '1'));
      } finally { await peer.close(); }
    },
    async templateFillDuringEdits(page) {
      const file = {id:82,name:'双语活动稿',draftKind:'layout',revision:1, title:'{{活动名称}}',digest:'{{活动摘要}}',
        doc:[{uid:'body',kind:'para',html:'<p>报道 {{ 活动名称 }}</p>'},
          {uid:'quote',kind:'para',html:'<p>{{发言原文}}</p>'}]};
      await page.route('**/api/wechat-compositions', route => route.fulfill({json:{items:[file]}}));
      await page.route('**/api/wechat-compositions/82', route => route.fulfill({json:file}));
      let respond;
      await page.route('**/api/wechat-compositions/ai-fill', async route => {
        const values = Object.fromEntries(route.request().postDataJSON().slots.map(slot => [slot.key,'模型生成的正文']));
        const reply = await new Promise(resolve => { respond = resolve; });
        await route.fulfill({json:{title:'模型标题', digest:'模型摘要', values, ...reply}}).catch(() => {});
      });
      await page.goto(base + '/function/wechat-composer');
      await page.getByTitle('打开「双语活动稿」').click();
      await page.getByRole('tab',{name:'模板',exact:true}).click();
      await page.getByRole('button',{name:/AI 填充占位文/}).click();
      const fill = page.getByRole('button',{name:'生成并填入模板'});
      await fill.click();
      await page.getByRole('button',{name:'AI 正在撰写…'}).waitFor();
      await page.locator('#wxc-title-input').fill('编辑最终核对的标题');
      await page.locator('#wxc-digest-input').fill('编辑补充的供图背景');
      respond({values:{活动名称:'校园开放日'}, needsReview:['发言原文']});
      await fill.waitFor();
      assert.equal(await page.locator('#wxc-title-input').inputValue(),'编辑最终核对的标题');
      assert.equal(await page.locator('#wxc-digest-input').inputValue(),'编辑补充的供图背景');
      await page.locator('.cve-block[data-cve-uid="body"]').getByText('报道 校园开放日',{exact:true}).waitFor();
      const review = page.getByRole('status').filter({hasText:'请在简报中补充「发言原文」'});
      await review.waitFor();
      await page.locator('.cve-block[data-cve-uid="quote"]').getByText('{{发言原文}}',{exact:true}).waitFor();
      const original = '这次活动给了我一个提问的机会。';
      await page.locator('.tpl-ai-brief').fill('采访记录：' + original);
      const next = page.waitForRequest(req => req.url().endsWith('/ai-fill'));
      await fill.click();
      assert.equal((await next).postDataJSON().brief,'采访记录：' + original);
      await page.getByRole('button',{name:'AI 正在撰写…'}).waitFor();
      respond({values:{发言原文:original}, needsReview:[]});
      await page.locator('.cve-block[data-cve-uid="quote"]').getByText(original,{exact:true}).waitFor();
      await review.waitFor({state:'detached'});
      assert.ok(await fill.isDisabled(),'A completed article has no remaining template fields');
    },
    async templateFillSwitchDraft(page) {
      const file = {id:82,name:'原稿',draftKind:'layout',revision:1,title:'原稿标题',digest:'',
        doc:[{uid:'old',kind:'para',html:'<p>{{活动名称}}</p>'}]};
      await page.route('**/api/wechat-compositions', route => route.fulfill({json:{items:[file]}}));
      await page.route('**/api/wechat-compositions/82', route => route.fulfill({json:file}));
      let releaseFirst, firstStarted, firstFinished, calls = 0;
      const started = new Promise(resolve => { firstStarted = resolve; });
      const finished = new Promise(resolve => { firstFinished = resolve; });
      await page.route('**/api/wechat-compositions/ai-fill', async route => {
        const first = ++calls === 1;
        if (first) await new Promise(resolve => { releaseFirst = resolve; firstStarted(); });
        const values = Object.fromEntries(route.request().postDataJSON().slots.map(slot => [slot.key,first ? '先前稿件的内容' : '校园文化展回顾']));
        try {
          await route.fulfill({json:{values,title:first ? '旧请求标题' : '校园文化展', digest:'简报摘要'}});
        } catch (error) { if (!first) throw error; }
        finally { if (first) firstFinished(); }
      });
      await page.goto(base + '/function/wechat-composer');
      await page.getByTitle('打开「原稿」').click();
      await page.getByRole('tab',{name:'模板',exact:true}).click();
      await page.getByRole('button',{name:/AI 填充占位文/}).click();
      await page.locator('.tpl-ai-brief').fill('这是一号稿件的专用采访材料');
      await page.getByRole('button',{name:'生成并填入模板'}).click();
      await started;
      try {
        await page.locator('.wxc-editor-bar').getByRole('button',{name:/文件管理/}).click();
        await page.getByRole('button',{name:'新建推文',exact:true}).click();
        await page.getByRole('button',{name:'自定义编辑台',exact:true}).click();
        await page.locator('#wxc-title-input').waitFor();
      } finally { releaseFirst(); }
      await finished;
      if (!await page.locator('.tpl-ai-brief').isVisible()) {
        await page.getByRole('tab',{name:'模板',exact:true}).click();
        if (!await page.locator('.tpl-ai-brief').isVisible()) await page.getByRole('button',{name:/AI 填充占位文/}).click();
      }
      const draft = page.getByRole('button',{name:'根据简报起草'});
      assert.equal(await page.locator('.tpl-ai-brief').inputValue(),'','The brief stays with its original draft');
      assert.ok(await draft.isDisabled());
      assert.equal(await page.locator('#wxc-title-input').inputValue(),'','A late reply belongs to the earlier file');
      await page.locator('.tpl-ai-brief').fill('校内举办了校园文化展，以现场展板与编辑记录为准。');
      await draft.click();
      await page.locator('.cve-block').getByText('校园文化展回顾',{exact:true}).first().waitFor();
      assert.equal(await page.locator('#wxc-title-input').inputValue(),'校园文化展');
      assert.equal(await page.locator('#wxc-digest-input').inputValue(),'简报摘要');
      assert.equal(calls,2);
    },
    async compositionSaveRace(page) {
      let file = { id: 88, name: '迎新推文', title: '原始标题', digest: '', doc: [], draftKind: 'layout' };
      let release;
      const writes = [];
      await page.route('**/api/wechat-compositions', route => route.fulfill({ json: { items: [file] } }));
      await page.route('**/api/wechat-compositions/88', async route => {
        if (route.request().method() !== 'PUT') return route.fulfill({ json: file });
        const patch = route.request().postDataJSON();
        writes.push(patch);
        await new Promise(resolve => { release = resolve; });
        file = { ...file, ...patch };
        await route.fulfill({ json: { id: 88, name: file.name } });
      });
      const manager = page.locator('.wxc-manager');
      const editor = page.locator('.wxc-editor-bar');
      const title = page.locator('#wxc-title-input');
      const save = editor.getByRole('button', { name: '保存', exact: true });
      const beginSave = async button => {
        release = null;
        const started = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/wechat-compositions/88'));
        await button.click();
        await started;
      };
      const reply = async () => {
        const replied = page.waitForResponse(res => res.request().method() === 'PUT' && res.url().endsWith('/wechat-compositions/88'));
        assert.equal(typeof release, 'function');
        release();
        await replied;
        await page.waitForFunction(() => !document.querySelector('.wxc-editor-bar [aria-busy=true]'));
      };
      await page.goto(base + '/function/wechat-composer');
      await manager.getByRole('button', { name: /迎新推文/ }).click();
      await title.fill('交给服务器的第一版');
      await beginSave(save);
      await title.fill('请求途中补写的标题');
      await reply();
      assert.equal(writes[0].title, '交给服务器的第一版');
      assert.equal(await title.inputValue(), '请求途中补写的标题');
      assert.equal(await editor.locator('.wxc-dirty-dot').count(), 1, 'Later typing must still need saving');

      const go = editor.getByRole('button', { name: /文件管理/ });
      await go.click();
      const leave = page.getByRole('dialog', { name: '有未保存的更改' });
      await beginSave(leave.getByRole('button', { name: '保存并离开' }));
      await title.fill('离开前最后一次补写');
      await reply();
      assert.equal(await title.inputValue(), '离开前最后一次补写');

      await page.reload();
      if (await manager.count() || !await title.count()) {
        await Promise.race([manager.waitFor(), title.waitFor()]);
        if (await manager.isVisible()) await manager.getByRole('button', { name: '继续手动草稿' }).click();
      }
      await title.waitFor();
      assert.equal(await title.inputValue(), '离开前最后一次补写');
      await beginSave(save);
      await reply();
      await go.click();
      await manager.waitFor();
      assert.equal(file.title, '离开前最后一次补写');
      assert.deepEqual(writes.map(patch => patch.title), ['交给服务器的第一版', '请求途中补写的标题', '离开前最后一次补写']);
    },
    async publicShareExpiry(page) {
      await page.clock.install({ time: new Date('2026-12-03T03:00:00Z') });
      let payload = { title: '限时相册', remainingSeconds: 5, photos: [{ id: 71, url: '/api/image/test.jpg' }] };
      await page.route('**/api/share/expiry?**', route => route.fulfill({ json: payload }));
      const open = () => page.goto(base + '/share/expiry');
      await open();
      await page.getByRole('heading', { name: '限时相册' }).waitFor();
      assert.equal(await page.getByText('长期有效', { exact: true }).count(), 0);
      await page.locator('.share-photo').click();
      await page.getByRole('dialog', { name: '照片查看器' }).waitFor();
      await page.clock.fastForward(5500);
      await page.getByRole('heading', { name: '分享链接已失效' }).waitFor({ timeout: 2500 });
      assert.equal(await page.getByRole('dialog', { name: '照片查看器' }).count(), 0);

      payload = { title: '校方时间', expiresAt: '2025-12-03T03:00:00Z', remainingSeconds: 3605, photos: [] };
      await open();
      await page.getByRole('heading', { name: '校方时间' }).waitFor();
      await page.getByText('剩余 2 小时', { exact: true }).waitFor();
      payload = { folder: { public: true, share: { folderId: 'root', mode: 'read' }, albums: [],
        groups: [{ id: 'root', name: '短时目录', projectIds: [] }] }, remainingSeconds: 3 };
      await open();
      await page.getByRole('heading', { name: '短时目录' }).waitFor();
      await page.clock.fastForward(3500);
      await page.getByRole('heading', { name: '分享链接已失效' }).waitFor({ timeout: 2500 });
      payload = { title: '长期分享', expiresAt: null, remainingSeconds: null, photos: [] };
      await open();
      await page.getByText('长期有效', { exact: true }).waitFor();
      await page.clock.fastForward(7 * 86400 * 1000);
      await page.getByRole('heading', { name: '长期分享' }).waitFor();
    },
    async shareOpeningErrors(page) {
      await page.clock.install();
      let waitForNetwork = true;
      await page.route('**/api/share/network-stall?**', route => {
        if (waitForNetwork) return;
        return route.fulfill({ json: { title: '校内相册', photos: [] } });
      });
      const started = page.waitForRequest(req => req.url().includes('/api/share/network-stall?'));
      await page.goto(base + '/share/network-stall');
      await started;
      await page.clock.fastForward(21000);
      await page.getByText('读取分享超时，请检查网络后重试。').waitFor({ timeout: 2500 });
      waitForNetwork = false;
      await page.getByRole('button', { name: '重新加载' }).click();
      await page.getByRole('heading', { name: '校内相册' }).waitFor();
      let attempts = 0;
      await page.route('**/api/share/intermittent?**', route => {
        if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'INTERNAL_ERROR' } });
        return route.fulfill({ json: { title: '毕业活动', photos: [] } });
      });
      await page.goto(base + '/share/intermittent');
      await page.getByRole('heading', { name: '暂时无法打开分享' }).waitFor({ timeout: 4500 });
      await page.evaluate(() => { window.shareRetryDocument = true; });
      await page.getByRole('button', { name: '重新加载' }).click();
      await page.getByRole('heading', { name: '毕业活动' }).waitFor();
      assert.equal(await page.evaluate(() => window.shareRetryDocument), true);
      const from = async (status, json, title) => {
        await page.route('**/api/share/example?**', route => route.fulfill({ status, json }));
        await page.goto(base + '/share/example');
        await page.getByRole('heading', { name: title }).waitFor({ timeout: 4500 });
        await page.unroute('**/api/share/example?**');
      };
      await from(404, {}, '分享链接不存在');
      await from(410, { error: 'REVOKED', message: '链接已撤销' }, '分享链接已失效');
      await from(200, {}, '暂时无法打开分享');
      await page.goto(base + '/share/');
      await page.getByRole('heading', { name: '分享链接不存在' }).waitFor({ timeout: 4500 });
    },
    async compositionCreateReceipt(page) {
      const posts = [], updates = [];
      const receipt = { id: 701, name: '新生报道', revision: 1 };
      await page.route('**/api/wechat-compositions', route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { items: [] } });
        const body = route.request().postDataJSON();
        posts.push({ key: body.clientRequestId, title: body.title });
        if (posts.length === 1) return route.abort('connectionreset');
        return route.fulfill({ status: 409, json: { error: 'CREATE_REQUEST_CHANGED', receipt } });
      });
      await page.route('**/api/wechat-compositions/701', route => {
        const body = route.request().postDataJSON();
        updates.push([body.title, body.expectedRevision]);
        return route.fulfill({ json: { ...receipt, revision: 2 } });
      });
      await page.goto(base + '/function/wechat-composer');
      await page.getByRole('button', { name: '新建推文', exact: true }).click();
      await page.getByRole('button', { name: '自定义编辑台', exact: true }).click();
      const title = page.locator('#wxc-title-input');
      const save = page.getByRole('button', { name: '保存到文件', exact: true });
      await title.fill(receipt.name);
      await save.click();
      await page.getByRole('dialog', { name: '保存推文文件' }).getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('尚未收到保存回执，可继续编辑并重试', { exact: true }).waitFor();
      await page.reload();
      await page.getByRole('button', { name: '继续手动草稿' }).click();
      await title.fill('新生报道 · 已校对');
      await save.click();
      await page.getByText('已保存', { exact: true }).first().waitFor();
      assert.deepEqual(posts.map(p => p.title), ['新生报道','新生报道 · 已校对']);
      assert.match(posts[0].key, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(posts[0].key, posts[1].key, 'the recovery draft retains the original creation key');
      assert.deepEqual(updates, [['新生报道 · 已校对', 1]]);
      assert.equal(await page.locator('.wxc-dirty-dot').count(), 0);
    },
    async compositionBackupTypes(page) {
      const items = [
        { name: '编辑部 · 排版稿 · 2026/12/3', title: '新建的普通文件', draftKind: 'layout', isBackup: false },
        { name: '长'.repeat(120), title: '长标题内容备份', draftKind: 'content' },
        { name: '归档文件', title: '排版备份', draftKind: 'layout', isBackup: true },
        { name: '文艺汇演 · 排版稿 · 2026/9/12 14:08:22', title: '旧版自动备份', draftKind: 'layout' },
        { name: '招新 · 排版稿 · 会审意见', title: '旧版普通文件', draftKind: 'layout' },
      ].map((item, i) => ({ id: 210 + i, updatedAt: '2026-12-03T03:05:00Z', blockCount: 3, ...item }));
      await page.route('**/api/wechat-compositions', route => route.fulfill({ json: { items } }));
      await page.goto(base + '/function/wechat-composer');
      const cards = page.locator('.wxc-manager-card-name');
      await cards.filter({ hasText: items[0].name }).waitFor();
      assert.deepEqual((await cards.allTextContents()).sort(), [items[0].name, items[4].name].sort());
      await page.getByRole('button', { name: '新建推文', exact: true }).click();
      await page.getByRole('button', { name: 'AI 工作流', exact: true }).click();
      await page.getByRole('button', { name: '查看备份', exact: true }).click();
      const modal = page.getByRole('dialog', { name: '稿件备份' });
      const rows = modal.locator('.wechat-backup-row strong');
      await rows.filter({ hasText: '长标题内容备份' }).waitFor();
      assert.deepEqual(await rows.allTextContents(), ['长标题内容备份']);
      await modal.getByRole('button', { name: '排版稿', exact: true }).click();
      await rows.filter({ hasText: '排版备份' }).waitFor();
      assert.deepEqual((await rows.allTextContents()).sort(), ['排版备份', '旧版自动备份'].sort());
    },
    async compositionLocalCopies(page) {
      const ctx = page.context();
      const peer = await ctx.newPage();
      const file = { id: 101, name: '迎新手册', title: '手册初版', doc: [], revision: 1 };
      await ctx.route('**/api/wechat-compositions', route => route.fulfill({ json: { items: [file] } }));
      await ctx.route('**/api/wechat-compositions/101', route => {
        assert.equal(route.request().method(), 'GET');
        return route.fulfill({ json: file });
      });
      const open = async tab => {
        await tab.goto(base + '/function/wechat-composer');
        await tab.locator('.wxc-manager-card-open').filter({ hasText: file.name }).click();
        return tab.locator('#wxc-title-input');
      };
      const a = await open(page), b = await open(peer);
      await a.fill('一号标签页的手稿');
      await b.fill('二号标签页的手稿');
      await peer.close();
      await page.goto(base + '/about');
      const fresh = await ctx.newPage();
      try {
        await fresh.goto(base + '/function/wechat-composer');
        const card = title => fresh.locator('.wxc-manager-card').filter({ has: fresh.getByText(title, { exact: true }) });
        await card('一号标签页的手稿').waitFor();
        await card('二号标签页的手稿').waitFor();
        await card('一号标签页的手稿').getByRole('button', { name: '删除草稿' }).click();
        await fresh.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
        await card('一号标签页的手稿').waitFor({ state: 'detached' });
        await card('二号标签页的手稿').locator('.wxc-manager-card-open').click();
        assert.equal(await fresh.locator('#wxc-title-input').inputValue(), '二号标签页的手稿');
        assert.equal(file.title, '手册初版');
      } finally { await fresh.close(); }
    },
    async compositionParallelEditors(page) {
      const context = page.context();
      const peer = await context.newPage();
      const original = { id: 99, name: '社团招新', title: '招新稿', revision: 4,
        doc: [], draftKind: 'layout', meta: { author: '校园编辑部', wxName: '学生活动' } };
      const files = [original];
      const updates = [];
      await context.route('**/api/wechat-compositions', async route => {
        if (route.request().method() !== 'POST') return route.fulfill({ json: { items: files } });
        const body = route.request().postDataJSON();
        const copy = { ...body, id: 100, revision: 1 };
        files.push(copy);
        return route.fulfill({ status: 201, json: copy });
      });
      await context.route('**/api/wechat-compositions/99', async route => {
        if (route.request().method() !== 'PUT') return route.fulfill({ json: original });
        const body = route.request().postDataJSON();
        updates.push(body);
        if (body.expectedRevision !== original.revision) return route.fulfill({ status: 409, json: { error: 'ARCHIVE_CHANGED' } });
        Object.assign(original, body, { revision: original.revision + 1 });
        return route.fulfill({ json: original });
      });
      try {
        for (const tab of [page, peer]) {
          await tab.goto(base + '/function/wechat-composer');
          await tab.locator('.wxc-manager').getByRole('button', { name: /社团招新/ }).click();
          await tab.locator('#wxc-title-input').waitFor();
        }
        const save = tab => tab.locator('.wxc-editor-bar').getByRole('button', { name: '保存', exact: true });
        await page.locator('#wxc-title-input').fill('甲编辑的招新稿');
        await save(page).click();
        await page.waitForFunction(() => !document.querySelector('.wxc-dirty-dot'));
        await peer.locator('#wxc-title-input').fill('乙编辑的招新稿');
        await save(peer).click();
        const copy = peer.getByRole('dialog', { name: '另存推文副本' });
        await copy.getByText('原稿已有新版本，可将本页修改另存为副本。').waitFor();
        await peer.setViewportSize({ width: 390, height: 844 });
        await peer.screenshot({ path: path.join(screenshotDir, 'composition-conflict-390.png'), animations: 'disabled' });
        await copy.getByRole('textbox', { name: '推文名称' }).fill('第二版');
        await copy.getByRole('button', { name: '保存', exact: true }).click();
        await copy.waitFor({ state: 'detached' });
        assert.deepEqual(updates.map(patch => patch.expectedRevision), [4, 4]);
        assert.deepEqual(files.map(file => file.title), ['甲编辑的招新稿', '乙编辑的招新稿']);
        assert.equal(files[1].meta.author, '校园编辑部');
        assert.equal(files[1].name, '第二版');
        assert.equal(original.name, '社团招新');
        await peer.route('**/api/wechat-compositions/100', route => route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } }));
        await peer.locator('#wxc-title-input').fill('副本最后的补充');
        await save(peer).click();
        await copy.getByText('当前工作区已找不到原文件，可将本页修改另存为一篇推文。').waitFor();
        await copy.getByRole('button', { name: '取消' }).click();
        assert.equal(await peer.locator('#wxc-title-input').inputValue(), '副本最后的补充');
      } finally { await peer.close(); }
    },
    async draftRecovery(page) {
      const photoChecks = [];
      await page.route(base + '/api/photos/station-items', route => {
        const request = route.request();
        if (request.method() !== 'POST') return route.fallback();
        photoChecks.push([request.headers()['x-mamage-unit-id'], request.postDataJSON()]);
        return route.fulfill({ json: { items: [{
          id: 101, projectId: 1, mediaType: 'image', url: '/api/image/test.jpg', thumbUrl: '/api/image/test.jpg',
        }] } });
      });
      await page.goto(base + '/function/wechat-composer');
      const grid = page.locator('.wxc-manager-grid');
      const card = name => grid.locator('.wxc-manager-card').filter({ has: page.getByText(name, { exact: true }) });
      const open = name => card(name).locator('.wxc-manager-card-open').click();
      const confirmDelete = async name => {
        await card(name).getByRole('button', { name: '删除草稿', exact: true }).click();
        return page.getByRole('dialog', { name: '删除草稿' });
      };
      const remove = async name => {
        const dialog = await confirmDelete(name);
        await dialog.getByRole('button', { name: '删除', exact: true }).click();
        await card(name).waitFor({ state: 'detached' });
      };
      const recoveredName = '从线上找回的稿件';
      const pendingName = '后台生成中的稿件';
      const savedName = '已保存的推文';
      const localName = '仅存在本机的草稿';
      const archiveName = '不再需要的草稿';
      await card(archiveName).waitFor();
      await card(savedName).waitFor();
      assert.equal(await page.getByRole('heading', { name: '未保存稿件', exact: true }).count(), 0);
      assert.deepEqual(await grid.locator('.wxc-manager-card-name').allTextContents(),
        [localName, pendingName, savedName, recoveredName, archiveName]);
      await card(pendingName).getByText('生成中', { exact: true }).waitFor();
      const cancelDialog = await confirmDelete(localName);
      await cancelDialog.getByRole('button', { name: '取消', exact: true }).click();
      await cancelDialog.waitFor({ state: 'detached' });
      await card(localName).waitFor();
      await remove(localName);
      await remove(archiveName);
      await page.reload();
      await card(recoveredName).waitFor();
      assert.equal(await card(localName).count(), 0);
      assert.equal(await card(archiveName).count(), 0);
      await open(recoveredName);
      await page.getByRole('button', { name: '立即重连', exact: true }).click();
      const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
      await title.waitFor();
      assert.equal((await title.innerText()).trim(), '从线上找回的稿件');
      assert.equal(await page.locator('.news-edit-photo img').count(), 1);
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').batchStatus === 'succeeded', await activeWriterKey(page));
      await page.reload();
      await title.waitFor();
      assert.equal((await title.innerText()).trim(), '从线上找回的稿件');
      await page.getByRole('button', { name: '回到草稿库', exact: true }).click();
      await card(pendingName).waitFor();
      assert.equal(await card(recoveredName).count(), 1);
      await open(pendingName);
      await page.getByText('正在生成初稿', { exact: true }).waitFor();
      await page.getByRole('button', { name: '回到草稿库', exact: true }).click();
      await open(recoveredName);
      await title.waitFor();
      assert.equal((await title.innerText()).trim(), '从线上找回的稿件');
      await page.locator('.news-edit-photo img').waitFor();
      assert.equal(await page.locator('.news-edit-photo img').count(), 1);
      assert.deepEqual(photoChecks, [['1', { photoIds: [101], projection: 'editor' }]]);
      await page.getByRole('button', { name: '回到草稿库', exact: true }).click();
      await page.setViewportSize({ width: 390, height: 860 });
      assert.equal(await grid.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await remove(pendingName);
      await remove(recoveredName);
      await page.reload();
      await card(savedName).waitFor();
      assert.equal(await grid.locator('.wxc-manager-card.is-draft').count(), 0);
      assert.equal(await page.evaluate(() => ['mamage.aiNewsWriter.draft.v2:7:1', 'mamage.aiNewsWriter.draft.v2:7:1:before-recovery']
        .some(key => Boolean(JSON.parse(localStorage.getItem(key) || '{}').batchId))), false);
    },
    async draftPhotoDrag(page) {
      await page.setViewportSize({ width: 1440, height: 1440 });
      await page.goto(base + '/function/wechat-composer');
      const editor = page.locator('.news-edit-document');
      const a = editor.getByRole('img', { name: '照片甲', exact: true });
      const b = editor.getByRole('img', { name: '照片乙', exact: true });
      const visibleIndicator = page.locator('.news-photo-drop-indicator:not([hidden])');
      const groupIds = () => editor.locator('.news-edit-photo').evaluateAll(photos => photos.map(photo => photo.dataset.galleryId));
      const blocks = () => editor.locator('[data-news-index]').allTextContents();
      const start = async (source, at, mode) => {
        const box = await source.boundingBox();
        const from = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
        const sourceTag = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, from);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(at.x, at.y, { steps: 6 });
        await page.locator(`.news-photo-drop-indicator[data-mode="${mode}"]:not([hidden])`).waitFor().catch(async () => {
          throw Error(`Expected ${mode} from ${sourceTag} ${JSON.stringify(from)} to ${JSON.stringify(at)}; indicator=${await visibleIndicator.count() ? await visibleIndicator.getAttribute('data-mode') : 'none'}, blocks=${JSON.stringify(await blocks())}`);
        });
      };
      const finish = async () => {
        await page.mouse.up();
        await visibleIndicator.waitFor({ state: 'hidden' });
      };
      await a.waitFor();
      await b.waitFor();
      await b.scrollIntoViewIfNeeded();
      const box = await a.boundingBox();
      const original = await blocks();
      const sameRow = { x: box.x + 0.75 * box.width, y: box.y + 0.5 * box.height };
      await start(b, sameRow, 'group');
      assert.deepEqual(await blocks(), original, 'hovering the target does not mutate the draft');
      await page.keyboard.press('Escape');
      await finish();
      assert.deepEqual(await blocks(), original);
      await start(b, sameRow, 'group');
      await finish();
      const [first, second] = await groupIds();
      assert.ok(first);
      assert.equal(first, second);
      assert.deepEqual(await blocks(), ['照片拖拽测试', '开场', '照片甲', '照片乙', '第一段', '第二段']);
      await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
      assert.deepEqual(await blocks(), original);
      await page.getByRole('button', { name: '重做编辑', exact: true }).click();
      const grouped = await a.boundingBox();
      await start(b, { x: grouped.x + grouped.width * 0.5, y: grouped.y + grouped.height - 4 }, 'move');
      await finish();
      assert.notEqual(...await groupIds(), 'photo edge drops never combine photos');
      await page.reload();
      await b.waitFor();
      assert.notEqual(...await groupIds(), 'edge moves survive reload without regrouping');
      await editor.getByText('第二段', { exact: true }).evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const upper = await editor.getByText('第一段', { exact: true }).boundingBox();
      const lower = await editor.getByText('第二段', { exact: true }).boundingBox();
      await start(b, { x: upper.x + upper.width * 0.5, y: (upper.y + upper.height + lower.y) / 2 }, 'move');
      await finish();
      assert.deepEqual(await blocks(), ['照片拖拽测试', '开场', '照片甲', '第一段', '照片乙', '第二段']);
      await page.reload();
      await b.waitFor();
      assert.deepEqual(await blocks(), ['照片拖拽测试', '开场', '照片甲', '第一段', '照片乙', '第二段']);
    },
    async independentBrandLayout(page) {
      await page.goto(base + '/function/wechat-composer');
      await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
      const sets = page.getByRole('group', { name: '首末图套装' });
      const none = sets.getByRole('button', { name: '不加首末图', exact: true });
      const academy = sets.getByRole('button', { name: '北京中关村学院', exact: true });
      const graduate = sets.getByRole('button', { name: '北京中关村学院研究生会', exact: true });
      await none.waitFor();
      assert.equal(await none.getAttribute('aria-pressed'), 'true');
      assert.equal(await graduate.isVisible(), true);
      const red = page.getByRole('button', { name: /红金纪实 · 伟大的远征/ });
      const blue = page.getByRole('button', { name: /AI青年说 · 人物专访/ });
      await academy.click();
      const header = page.getByRole('checkbox', { name: '学院动态首图', exact: true });
      const footer = page.getByRole('checkbox', { name: '学院官微末图', exact: true });
      await footer.uncheck();
      await red.click();
      await blue.click();
      await page.getByRole('group', { name: '排版方式', exact: true }).getByRole('button', { name: 'AI 排版', exact: true }).click();
      assert.equal(await academy.getAttribute('aria-pressed'), 'true');
      assert.equal(await footer.isChecked(), false);
      await page.getByRole('button', { name: '已有模板', exact: true }).click();
      await red.click();
      assert.equal(await header.isChecked(), true);
      assert.equal(await footer.isChecked(), false);
      await footer.check();
      await page.setViewportSize({ width: 390, height: 860 });
      assert.equal(await sets.evaluate(node => {
        const { left, right } = node.getBoundingClientRect();
        return left >= 0 && right <= innerWidth && node.scrollWidth <= node.clientWidth + 2;
      }), true, 'both brand names fit on narrow screens');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('.wechat-layout-selection').screenshot({ caret: 'initial', path: path.join(screenshotDir, 'wechat-independent-brand-style.png') });
      const apply = page.getByRole('button', { name: '整篇试排', exact: true });
      await apply.click();
      await page.getByRole('button', { name: '使用此排版', exact: true }).click();
      const canvas = page.locator('.cve-canvas');
      await canvas.getByText('首节标题', { exact: true }).waitFor();
      const blocks = canvas.locator('.cve-block');
      assert.equal(await blocks.first().locator('img').getAttribute('src'), academyArtwork[0].src);
      assert.equal(await blocks.last().locator('img').getAttribute('src'), academyArtwork[1].src);
      const heading = canvas.getByText('首节标题', { exact: true });
      assert.equal(await heading.evaluate(node => getComputedStyle(node.closest('section')).backgroundColor), 'rgb(192, 28, 12)');
      const brands = canvas.locator('[data-cve-uid^="brand-"]');
      assert.equal(await brands.count(), 2);
      await page.locator('.wechat-workflow-bar nav button').filter({ hasText: '选择样式' }).click();
      assert.equal(await academy.getAttribute('aria-pressed'), 'true');
      await none.click();
      await apply.click();
      await page.getByRole('button', { name: '使用此排版', exact: true }).click();
      await canvas.getByText('首节标题', { exact: true }).waitFor();
      assert.equal(await brands.count(), 0, 'the red-and-gold style does not insert any artwork on its own');
      assert.equal(await canvas.locator('img[src="/api/image/test.jpg"]').count(), 1, 'body photos are not removed with the artwork');

      let plan, submitted, complete = false;
      await page.route('**/api/wechat-compositions/layout**', route => {
        if (route.request().method() === 'POST') {
          submitted = route.request().postDataJSON();
          const styles = { body: 'builtin-body-plain', h2: 'builtin-h2-minimal', imageCard: 'builtin-imageCard-minimal-underline' };
          plan = { accent: '#1a1a1a', blocks: submitted.source.doc.map(({ uid, type }) => ({ uid, styleId: styles[type] })) };
          return route.fulfill({ json: { status: 'queued' } });
        }
        return route.fulfill({ json: complete ? { status: 'succeeded', result: { plan } } : { status: 'running' } });
      });
      await page.locator('.wechat-workflow-bar nav button').filter({ hasText: '选择样式' }).click();
      await graduate.click();
      const graduateHeader = page.getByRole('checkbox', { name: 'AI 青年说首图', exact: true });
      await graduateHeader.uncheck();
      await page.getByRole('group', { name: '排版方式', exact: true }).getByRole('button', { name: 'AI 排版', exact: true }).click();
      await page.getByRole('textbox', { name: '排版风格描述' }).fill('简洁的校园新闻排版');
      const submittedLayout = page.waitForResponse(response => response.url().endsWith('/api/wechat-compositions/layout') && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'AI 自动排版', exact: true }).click();
      await submittedLayout;
      await page.getByRole('button', { name: '取消这次 AI 排版', exact: true }).waitFor();
      assert.deepEqual(Object.keys(submitted).sort(), ['brief', 'clientRequestId', 'source'], 'brand assets stay local to the layout');
      await page.reload();
      await graduateHeader.waitFor();
      assert.equal(await graduate.getAttribute('aria-pressed'), 'true');
      assert.equal(await graduateHeader.isChecked(), false);
      complete = true;
      await page.getByRole('button', { name: '试排 AI 结果' }).click();
      await page.getByRole('button', { name: '使用此排版', exact: true }).click();
      await canvas.getByText('首节标题', { exact: true }).waitFor();
      assert.equal(await brands.count(), 1, 'the AI job restores the selected artwork after a reload');
      assert.equal(await blocks.last().locator('img').getAttribute('src'), graduateArtwork[1].src);
    },
    async templateCarousel(page) {
      await page.addInitScript(() => {
        const imageStatus = new WeakMap();
        window.fixtureSvgImageStatus = image => imageStatus.get(image);
        for (const type of ['load', 'error']) document.addEventListener(type, event => {
          if (event.target instanceof SVGImageElement) imageStatus.set(event.target, type);
        }, true);
      });
      // Keep only frame 9 in the expected color so another rendered frame cannot pass the pixel check.
      const alternateFrame = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#a34d39' } }).jpeg().toBuffer();
      const frameNumber = url => url.origin === base && url.pathname === '/api/image/test.jpg' ? url.searchParams.get('frame') : null;
      await page.route(url => frameNumber(url) !== null && frameNumber(url) !== '9',
        route => route.fulfill({ contentType: 'image/jpeg', body: alternateFrame }));
      await page.goto(base + '/function/wechat-composer');
      const editor = page.locator('.news-edit-document');
      await editor.getByRole('group', { name: '8 图组', exact: true }).waitFor();
      await editor.getByRole('group', { name: '3 图组', exact: true }).waitFor();
      assert.equal(await editor.getByRole('button', { name: /单列|双列|三列/ }).count(), 0);
      const review = editor.locator('.news-edit-paragraph').filter({ hasText: '初审：甲' });
      assert.match(await review.innerText(), /初审：甲 *\n终审：乙/);
      const clearCaptions = page.getByRole('button', { name: '清空图题', exact: true });
      const getPhotos = () => editor.locator('.news-edit-photo').evaluateAll(photos => photos.map(photo => ({
        src: photo.querySelector('img').getAttribute('src'), group: photo.dataset.galleryId,
        caption: photo.querySelector('figcaption').textContent,
      })));
      const originalPhotos = await getPhotos();
      await page.getByText('源码与导出', { exact: true }).click();
      const source = page.getByRole('textbox', { name: '稿件正文', exact: true });
      const originalMarkdown = await source.inputValue();
      assert.equal(await clearCaptions.isEnabled(), true);
      await page.setViewportSize({ width: 390, height: 860 });
      await clearCaptions.scrollIntoViewIfNeeded();
      assert.equal(await clearCaptions.evaluate(button => {
        const { left, right } = button.getBoundingClientRect();
        return left >= 0 && right <= innerWidth;
      }), true);
      await page.locator('.news-result-heading').screenshot({ caret: 'initial',
        path: path.join(screenshotDir, 'wechat-clear-captions-mobile.png') });
      assert.equal(await source.inputValue() === originalMarkdown, true, 'Changing viewport must not change the draft');
      await clearCaptions.click();
      assert.deepEqual(await getPhotos(), originalPhotos.map(photo => ({ ...photo, caption: '' })));
      const clearedMarkdown = await source.inputValue();
      assert.equal(clearedMarkdown === originalMarkdown.replace(/!\[样图 \d+\]/g, '![]'), true,
        `Clearing captions must leave the rest of the source unchanged: ${JSON.stringify(clearedMarkdown.slice(-90))}`);
      assert.equal(await clearCaptions.isDisabled(), true);
      await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
      assert.deepEqual(await getPhotos(), originalPhotos);
      const undoneMarkdown = await source.inputValue();
      assert.equal(undoneMarkdown === originalMarkdown, true, `Undo must restore the exact source: ${JSON.stringify(undoneMarkdown.slice(-90))}`);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
      await page.getByRole('button', { name: /AI青年说 · 人物专访/ }).click();
      await page.getByRole('group', { name: '首末图套装' }).getByRole('button', { name: '北京中关村学院研究生会', exact: true }).click();
      const cover = page.getByRole('checkbox', { name: 'AI 青年说首图', exact: true });
      const footer = page.getByRole('checkbox', { name: '融媒体末图', exact: true });
      assert.equal(await cover.isChecked(), true);
      assert.equal(await footer.isChecked(), true);
      await footer.uncheck();
      assert.equal(await cover.isChecked(), true);
      await footer.check();
      for (const asset of graduateArtwork) {
        const thumbnail = page.getByRole('group', { name: '首末图', exact: true }).locator(`img[src="${asset.src}"]`);
        assert.equal(await thumbnail.evaluate(img => img.decode().then(() => img.naturalWidth)), 640);
      }
      await page.getByRole('button', { name: '整篇试排', exact: true }).click();
      await page.getByRole('button', { name: '使用此排版', exact: true }).click();
      const canvas = page.locator('.cve-canvas');
      await canvas.getByText('PART 01', { exact: true }).waitFor();
      await canvas.getByText('PART 02', { exact: true }).waitFor();
      await canvas.getByText('栏目介绍', { exact: true }).waitFor();
      const compact = canvas.locator('[data-cve-slot="content"]').filter({ hasText: '初审：甲' });
      assert.equal(await compact.evaluate(node => getComputedStyle(node).fontSize), '12px');
      assert.match(await compact.innerHTML(), /初审：甲<br>终审：乙/);
      const blocks = canvas.locator('.cve-block');
      assert.equal(await blocks.first().locator('img').getAttribute('src'), graduateArtwork[0].src);
      assert.equal(await blocks.last().locator('img').getAttribute('src'), graduateArtwork[1].src);

      await canvas.locator('.cve-gallery-tools').filter({ hasText: '3 图组' })
        .getByRole('button', { name: '组图样式', exact: true }).click();
      await page.locator(`[data-style-id="db-${carousel.id}"]`).click();
      const preview = page.getByRole('dialog', { name: '应用此样式？' });
      const slots = locator => locator.locator('[data-gallery-slot]').evaluateAll(nodes => [...new Set(nodes.map(node => node.dataset.gallerySlot))]);
      assert.deepEqual(await slots(preview), ['0', '1', '2']);
      const rendered = canvas.locator('.cve-observed-original');
      const carouselSvg = rendered.locator('svg');
      // Model a photo response that arrives after the SVG is already on screen.
      const activeFrameResponse = Promise.withResolvers();
      await page.route(url => frameNumber(url) === '9', async route => {
        await activeFrameResponse.promise;
        await route.fallback();
      });
      try {
        await preview.getByRole('button', { name: '应用样式', exact: true }).click();
        await carouselSvg.waitFor();
        assert.deepEqual(await slots(rendered), ['0', '1', '2']);
        const motion = await carouselSvg.evaluate(svg => {
          svg.pauseAnimations();
          const track = svg.querySelector('g');
          svg.setCurrentTime(0);
          const start = track.transform.animVal.getItem(0).matrix.e;
          svg.setCurrentTime(3.1);
          return { start, moved: track.transform.animVal.getItem(0).matrix.e };
        });
        assert.deepEqual(motion, { start: 0, moved: -640 });
        await page.setViewportSize({ width: 390, height: 860 });
        // Responsive drawer state can commit after the viewport change returns.
        const styleToggle = page.locator('.wxc-lib-toggle-mobile');
        await styleToggle.waitFor();
        if (await styleToggle.getAttribute('aria-expanded') === 'true') {
          await page.getByRole('dialog', { name: '样式面板', exact: true })
            .getByRole('button', { name: '关闭样式面板', exact: true }).click();
        }
        await page.locator('.wxc-side-backdrop').waitFor({ state: 'detached' });
        await rendered.scrollIntoViewIfNeeded();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      } finally {
        activeFrameResponse.resolve();
      }

      const activeFrame = await carouselSvg.locator('image[data-gallery-slot="1"]').elementHandle();
      const state = await page.waitForFunction(frame => window.fixtureSvgImageStatus(frame), activeFrame, { timeout: 5000 });
      assert.equal(await state.jsonValue(), 'load', 'the active SVG image request must succeed');
      const translation = await carouselSvg.evaluate(async svg => {
        svg.pauseAnimations();
        svg.setCurrentTime(3.1);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return svg.querySelector('g').transform.animVal.getItem(0).matrix.e;
      });
      assert.equal(translation, -640, 'the mobile SVG is paused on the expected frame');
      const pixels = PNG.sync.read(await carouselSvg.screenshot());
      const center = (Math.floor(pixels.height / 2) * pixels.width + Math.floor(pixels.width / 2)) * 4;
      const rgb = [...pixels.data.subarray(center, center + 3)];
      assert.deepEqual(rgb.map((value, index) =>
        Math.abs(value - [133, 157, 169][index]) < 4), [true, true, true], `the active SVG frame visibly loads a photo, RGB=${rgb}`);
      await page.screenshot({ path: path.join(screenshotDir, 'wechat-template-carousel-mobile.png') });

      await page.evaluate(() => {
        navigator.clipboard.write = async items => { window.fixtureCopy = await (await items[0].getType('text/html')).text(); };
      });
      await page.getByRole('button', { name: '复制到公众号', exact: true }).click();
      await page.waitForFunction(() => window.fixtureCopy);
      const copy = await page.evaluate(() => {
        const body = new DOMParser().parseFromString(window.fixtureCopy, 'text/html');
        return { images: [...body.querySelectorAll('img')].map(img => img.getAttribute('src')),
          svg: body.querySelectorAll('svg').length, credits: [...body.querySelectorAll('section')].some(el => el.innerHTML === '初审：甲<br>终审：乙') };
      });
      const original = asset => new URL(asset.src, base).searchParams.get('url');
      assert.equal(copy.images[0], original(brandArtwork[0]));
      assert.equal(copy.images.at(-1), original(brandArtwork[1]));
      assert.deepEqual(copy.images.slice(1, -1).map(src => new URL(src, base).searchParams.get('frame')),
        Array.from({ length: 11 }, (_, i) => String(i)));
      assert.equal(copy.svg, 0);
      assert.equal(copy.credits, true);
    },
    async importedPictureEditing(page) {
      const stationReads = [];
      await page.route('**/api/photos/station-items', route => {
        const request = route.request();
        const ids = request.postDataJSON().photoIds;
        assert.deepEqual(ids, [801]);
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        stationReads.push(ids);
        return route.fulfill({ json: { items: [{ id: 801, url: '/api/image/test.jpg?podium', description: '颁奖台' }] } });
      });
      await page.addInitScript(() => {
        const styled = { title:'接力赛图集',themeKey:'minimal',meta:{},doc:[{uid:'mixed-pictures',kind:'raw',
          html:'<section><span style="background-image:url(/api/image/test.jpg?bg)">接力赛</span><svg width="40" height="40"><image href="/api/image/test.jpg?svg" width="40" height="40"></image></svg><img src="/api/image/test.jpg?baton" alt="交接棒" style="width:55%"><img src="/api/image/test.jpg?finish" alt="终点线" style="width:45%"><p>比赛当天下午。</p></section>'}] };
        localStorage.setItem('mamage.wechat.workflow.v1:7:1',JSON.stringify({mode:'ai',stage:'styled',styled}));
        localStorage.setItem('photo-transfer-selection:7:unknown:1',JSON.stringify([
          { id:801, url:'/api/image/test.jpg?stale-podium', description:'旧缓存图注' },
        ]));
      });
      await page.goto(base + '/function/wechat-composer');
      const raw = page.locator('[data-cve-uid="mixed-pictures"] .cve-raw-host');
      const baton = raw.locator('img').first();
      const svgPhoto = raw.locator('svg image');
      await svgPhoto.click();
      await page.getByRole('button',{name:'替代文本',exact:true}).click();
      const description = page.getByRole('dialog',{name:'图片替代文本'});
      await description.getByRole('textbox').fill('跑道示意图');
      await description.getByRole('button',{name:'保存',exact:true}).click();
      assert.equal(await svgPhoto.getAttribute('aria-label'),'跑道示意图');
      await baton.click();
      await page.getByRole('button',{name:'75%',exact:true}).click();
      assert.equal(await baton.evaluate(el => el.style.width),'75%', 'width applies to the selected photo after a background and SVG');
      assert.equal(await raw.locator('img').last().evaluate(el => el.style.width),'45%');
      await baton.click();
      await page.getByRole('button',{name:'替代文本',exact:true}).click();
      const dialog = page.getByRole('dialog',{name:'图片替代文本'});
      const field = dialog.getByRole('textbox');
      assert.equal(await field.inputValue(),'交接棒');
      await field.fill('红衣选手将接力棒递给队友');
      await dialog.getByRole('button',{name:'保存',exact:true}).click();
      assert.equal(await baton.getAttribute('alt'),'红衣选手将接力棒递给队友');
      await page.evaluate(() => {
        navigator.clipboard.write = async items => { window.fixtureArticle = await (await items[0].getType('text/html')).text(); };
      });
      await page.getByRole('button',{name:'复制到公众号',exact:true}).click();
      await page.waitForFunction(() => window.fixtureArticle);
      const published = await page.evaluate(() => {
        const doc=new DOMParser().parseFromString(window.fixtureArticle,'text/html');
        return { labels:[...doc.querySelectorAll('img')].map(img=>img.getAttribute('alt')),text:doc.body.textContent };
      });
      assert.ok(published.labels.includes('红衣选手将接力棒递给队友'));
      assert.ok(published.labels.includes('终点线'));
      assert.ok(published.text.includes('比赛当天下午。'));
      await raw.locator('img').last().click();
      await page.getByRole('button',{name:'换图',exact:true}).click();
      const picker = page.getByRole('dialog',{name:'选择照片（替换当前图片）'});
      await picker.getByRole('tab',{name:'中转站'}).click();
      const podium = picker.getByRole('button',{name:'颁奖台',exact:true});
      await podium.waitFor();
      assert.equal(await picker.getByRole('button', { name: '旧缓存图注', exact: true }).count(), 0);
      const readsBeforePick = stationReads.length;
      await podium.click();
      await picker.waitFor({ state: 'hidden' });
      assert.equal(stationReads.length, readsBeforePick + 1, 'Choosing station media rechecks its workspace access');
      assert.equal(new URL(await raw.locator('img').last().getAttribute('src'), base).search, '?podium');
      assert.equal(await raw.locator('img').last().getAttribute('alt'),'');
      assert.equal(await baton.getAttribute('alt'),'红衣选手将接力棒递给队友');
    },
    async composerToolRail(page) {
      await page.goto(base + '/function/wechat-composer');
      const rail = page.getByRole('complementary', { name: '排版工具栏', exact: true });
      const dock = rail.locator('.ctr-dock');
      const editing = rail.getByRole('group', { name: '编辑工具', exact: true });
      const publishing = rail.getByRole('group', { name: '发布操作', exact: true });
      await publishing.getByRole('button', { name: '复制到公众号', exact: true }).waitFor();
      assert.equal(await editing.getByRole('button').count(), 4);
      const deliveryCheck = publishing.getByRole('button', { name: '交稿前检查', exact: true });
      assert.equal(await deliveryCheck.getAttribute('aria-haspopup'), 'dialog');
      assert.equal(await publishing.getByRole('button', { name: /^(复制到公众号|推文预览|手机预览|更多)$/ }).count(), 4);
      assert.equal(await publishing.getByRole('button').count(), 5);
      assert.equal(await page.locator('.wxc-export-card').count(), 0);

      const sidebar = page.locator('.wxc-side-lib');
      const paper = page.locator('.cve-canvas');
      await paper.waitFor();
      assert.equal(await sidebar.isVisible(), true, 'the desktop styles panel is always present');
      assert.equal(await page.getByRole('button', { name: /^(收起)?样式面板$/ }).count(), 0, 'desktop has no style-panel switch');
      const scrollTo = y => page.evaluate(value => window.scrollTo({ top: value, behavior: 'instant' }), y);
      await scrollTo(0);
      const initialSidebar = await sidebar.boundingBox();
      const initialDock = await dock.boundingBox();
      const masthead = await page.locator('.wxc-page-header').boundingBox();
      const canvas = await paper.boundingBox();
      const centered = bounds => Math.abs(bounds.x + bounds.width / 2 - page.viewportSize().width / 2) <= 2;
      const stickyTop = await sidebar.evaluate(node => parseFloat(getComputedStyle(node).top));
      const toolsTop = await rail.evaluate(node => parseFloat(getComputedStyle(node).top));
      assert.ok(centered(canvas), 'the paper is centered in the editor');
      assert.ok(initialSidebar.y >= masthead.y + masthead.height);
      assert.equal(initialSidebar.y, canvas.y, 'the styles start beside the paper, below the toolbar');
      assert.ok(initialDock.y >= canvas.y + 12 && initialDock.y <= canvas.y + 24, 'the right rail starts a little below the paper edge');
      assert.ok(initialSidebar.x + initialSidebar.width < canvas.x && initialDock.x > canvas.x + canvas.width);
      assert.ok(initialSidebar.y > stickyTop + 12);
      await scrollTo(Math.floor((initialSidebar.y - stickyTop) / 2));
      const approaching = await sidebar.boundingBox();
      const approachingDock = await dock.boundingBox();
      assert.ok(approaching.y < initialSidebar.y && approaching.y > stickyTop, 'the sidebar initially scrolls with the canvas');
      assert.ok(approachingDock.y < initialDock.y && approachingDock.y > toolsTop, 'the right rail initially scrolls too');
      const hitCanvas = Math.ceil(canvas.y - stickyTop);
      for (const extra of [30, 90]) {
        await scrollTo(hitCanvas + extra);
        assert.ok(Math.abs((await sidebar.boundingBox()).y - stickyTop) <= 2, 'the left panel sticks when the paper reaches the work area');
        assert.ok(Math.abs((await dock.boundingBox()).y - toolsTop) <= 2, 'the right panel sticks at the same point');
      }
      await scrollTo(0);
      assert.deepEqual(await sidebar.boundingBox(), initialSidebar, 'scrolling back removes the sticky offset');
      assert.deepEqual(await dock.boundingBox(), initialDock);
      await page.screenshot({ caret: 'initial', path: path.join(screenshotDir, 'wechat-sidebar-at-canvas.png') });

      await scrollTo(hitCanvas + 90);
      const desktop = await dock.boundingBox();
      const workarea = await page.locator('.wxc-workarea').boundingBox();
      const station = page.locator('[data-transfer-station-root="1"]').first();
      assert.ok(desktop.x >= workarea.x + workarea.width, 'the rail does not cover the canvas');
      if (await station.isVisible()) assert.ok(desktop.x + desktop.width <= (await station.boundingBox()).x, 'the rail leaves the transfer station reachable');

      await page.screenshot({ caret: 'initial', path: path.join(screenshotDir, 'wechat-publish-rail-desktop.png') });
      const layout = editing.getByRole('button', { name: '布局模式', exact: true });
      await layout.click();
      assert.equal(await layout.getAttribute('aria-pressed'), 'true');
      await layout.click();
      const stats = editing.getByRole('button', { name: '全文统计', exact: true });
      await stats.click();
      await rail.getByText('预计阅读', { exact: true }).waitFor();

      const more = publishing.getByRole('button', { name: '更多', exact: true });
      const menu = rail.getByRole('menu', { name: '更多发布操作', exact: true });
      await more.press('Enter');
      assert.equal(await stats.getAttribute('aria-expanded'), 'false');
      await menu.waitFor();
      const desktopMenu = await menu.boundingBox();
      assert.ok(desktopMenu.x + desktopMenu.width <= desktop.x, 'the menu opens toward the canvas');
      await page.keyboard.press('Escape');
      assert.equal(await menu.isVisible(), false);
      assert.equal(await more.evaluate(button => button === document.activeElement), true);
      await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.fixtureMarkdown = text; }; });
      await more.press('Enter');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      const review = page.getByRole('dialog').filter({ hasText: '核对 Markdown 转出内容' });
      await review.getByText(/背景图/).waitFor();
      assert.equal(await page.evaluate(() => window.fixtureMarkdown), undefined, 'wait for consent before dropping a background image');
      await review.getByRole('button', { name: '复制可转出的内容' }).click();
      await page.waitForFunction(() => window.fixtureMarkdown?.includes('秋日的香山'));
      const copied = await page.evaluate(() => window.fixtureMarkdown);
      assert.match(copied, /画册/);
      assert.doesNotMatch(copied, /\?background/);
      await more.click();
      await page.evaluate(() => {
        const fetch = window.fetch;
        window.fetch = (url, options) => {
          if (!String(url).endsWith('/api/image/test.jpg?imported')) return fetch(url, options);
          window.fetch = fetch;
          return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => {
              window.railPackCancelled = true;
              reject(options.signal.reason);
            }, { once: true });
          });
        };
      });
      await menu.getByRole('menuitem', { name: '下载图片包', exact: true }).click();
      const pending = publishing.getByRole('button', { name: '更多，正在打包图片', exact: true });
      await pending.getByText('2/3', { exact: true }).waitFor();
      await pending.press('Enter');
      await menu.getByRole('menuitem', { name: '取消打包 2/3', exact: true }).press('Enter');
      await page.waitForFunction(() => window.railPackCancelled);
      await more.click();
      const files = [], sources = [];
      page.on('download', file => files.push(file));
      page.on('request', request => {
        if (request.resourceType() === 'fetch' && request.url().includes('/api/image/test.jpg')) sources.push(new URL(request.url()).search);
      });
      const archive = page.waitForEvent('download');
      await menu.getByRole('menuitem', { name: '下载图片包', exact: true }).click();
      await page.getByText('已打包 3 张图片，按正文顺序编号', { exact: true }).waitFor();
      const zip = await require('jszip').loadAsync(fs.readFileSync(await (await archive).path()), { checkCRC32: true });
      assert.deepEqual(sources.slice().sort(), ['?background', '?header', '?imported']);
      assert.deepEqual(Object.keys(zip.files), ['图01.jpg', '图02.jpg', '图03.jpg']);
      assert.equal(files.length, 1);

      await publishing.getByRole('button', { name: '手机预览', exact: true }).click();
      const qrDialog = page.getByRole('dialog', { name: '手机预览', exact: true });
      await qrDialog.locator('.wxc-qr-code svg').waitFor();
      assert.equal(await qrDialog.locator('.wxc-qr-url').textContent(), base + '/wechat-preview/rail-fixture');
      await qrDialog.getByRole('button', { name: '关闭', exact: true }).click();

      await page.setViewportSize({ width: 1024, height: 560 });
      await scrollTo(0);
      assert.ok(centered(await paper.boundingBox()), 'paper remains centered on narrow desktop');
      const compactTop = await sidebar.evaluate(node => parseFloat(getComputedStyle(node).top));
      await scrollTo((await paper.boundingBox()).y - compactTop + 90);
      const compactDesktop = await dock.boundingBox();
      assert.ok(compactDesktop.y >= 136 && compactDesktop.y + compactDesktop.height < 560);
      await page.setViewportSize({ width: 390, height: 844 });
      await dock.locator('.wxc-canvas-toolbar').waitFor();
      await scrollTo(0);
      assert.equal(await sidebar.isVisible(), false, 'the narrow layout retains its drawer');
      const mobile = await dock.boundingBox();
      assert.ok(mobile.x >= 0 && mobile.x + mobile.width <= 390 && mobile.y + mobile.height <= 844);
      const stationTrigger = page.locator('.media-studio-station-slot')
        .getByRole('button', { name: '中转站菜单', exact: true });
      await stationTrigger.waitFor();
      const fitsWidth = box => box.x >= 0 && box.x + box.width <= 390;
      const separate = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x
        || a.y + a.height <= b.y || b.y + b.height <= a.y;
      const mobileStation = await stationTrigger.boundingBox();
      assert.ok(fitsWidth(mobileStation) && mobileStation.y >= 0 && mobileStation.y + mobileStation.height <= 844);
      assert.ok(separate(mobile, mobileStation), 'the compact toolbar leaves the station launcher reachable');

      await more.click();
      const inlineMenu = rail.getByRole('menu', { name: '更多排版工具', exact: true });
      await inlineMenu.waitFor();
      const mobileMenu = await inlineMenu.boundingBox();
      const moreBox = await more.boundingBox();
      assert.ok(fitsWidth(mobileMenu) && mobileMenu.y >= moreBox.y + moreBox.height,
        'the compact menu opens inline below its trigger');
      assert.ok(mobileMenu.y + mobileMenu.height <= (await paper.boundingBox()).y, 'the inline menu leaves the canvas uncovered');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'opening the menu does not widen the page');
      assert.ok(separate(mobileMenu, await stationTrigger.boundingBox()), 'the menu clears the station launcher');
      await stationTrigger.click();
      const stationActions = page.locator('.media-studio-station-slot .station-fan[data-open="true"] .station-fan-button');
      await stationActions.first().waitFor();
      const openMenuBox = await inlineMenu.boundingBox();
      const actionBoxes = await stationActions.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()));
      for (const box of actionBoxes) {
        assert.ok(fitsWidth(box) && box.y >= 0 && box.y + box.height <= 844 && separate(box, openMenuBox),
          'station actions are in view and clear of the inline menu');
      }
      await stationTrigger.click();
      await page.screenshot({ caret: 'initial', path: path.join(screenshotDir, 'wechat-publish-rail-mobile.png') });

      await page.setViewportSize({ width: 390, height: 520 });
      const lastAction = inlineMenu.getByRole('menuitem', { name: '复制 SVG 源码', exact: true });
      await lastAction.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const lastBox = await lastAction.boundingBox();
      assert.ok(fitsWidth(lastBox) && lastBox.y >= 0 && lastBox.y + lastBox.height <= 520);
      await lastAction.click({ trial: true });
      await lastAction.focus();
      await page.keyboard.press('Escape');
      await inlineMenu.waitFor({ state: 'hidden' });
      assert.equal(await more.evaluate(button => button === document.activeElement), true);
    },
    async layoutDialogShortcuts(page) {
      await page.route('**/api/wechat-style/import-article', route => route.fulfill({json:{
        title:'校园采访手记', author:'校报编辑部', blocks:[
          '<h2>把开场白留给学生</h2>',
          '<p>操场边的长椅成了临时采访席。摄影组收好三脚架，记录组把刚才没听清的问题又问了一遍。</p>',
          '<p>“最想让大家记住哪个瞬间？”录音笔放到两人中间，刚才一直忙着拍照的同学先开了口。</p>',
          '<p>采访现场</p><img alt="现场合影" loading="eager" width="56" height="32" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E"><form><input value="不要显示"></form>',
        ], imageCount:1,
      }}));
      await page.goto(base + '/function/wechat-composer');
      const blocks = page.locator('.cve-block');
      await blocks.first().waitFor();
      const before = await blocks.count();
      assert.ok(before >= 2);
      const input = page.getByPlaceholder('粘贴公众号推文链接…');
      await input.fill('https://mp.weixin.qq.com/s/example');
      await input.press('Enter');
      const preview = page.locator('.wxc-ipv-panel');
      await preview.waitFor();
      const close = preview.getByRole('button', {name:'关闭', exact:true});
      await close.focus();
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');
      assert.equal(await blocks.count(), before, 'selection and deletion in an import dialog must leave the underlying draft intact');
      await page.keyboard.press('Control+s');
      assert.equal(await page.locator('.mamage-modal-mask').count(), 0, 'background save stays closed');
      assert.equal(await preview.getAttribute('aria-label'), '推文导入预览');
      const image = preview.getByRole('img', { name: '现场合影' });
      const photoNode = await image.elementHandle();
      assert.equal(await image.getAttribute('loading'), 'lazy');
      assert.equal(await preview.locator('.wxc-ipv-block-body form, .wxc-ipv-block-body input').count(), 0);
      const first = preview.getByRole('checkbox', {name:'把开场白留给学生', exact:true});
      await first.press('Space');
      assert.equal(await first.isChecked(), false);
      await first.press('Space');
      assert.equal(await first.isChecked(), true);
      await first.press('Enter');
      const edited = preview.locator('[contenteditable="true"]');
      await edited.fill('第一段已校对。');
      await edited.press('Escape');
      await preview.getByText('第一段已校对。', {exact:true}).waitFor();
      assert.equal(await preview.isVisible(), true);
      const revised = preview.getByRole('checkbox', {name:'第一段已校对。', exact:true});
      assert.equal(await revised.evaluate(el => el === document.activeElement), true);
      assert.equal(await image.evaluate((img, original) => img === original, photoNode), true,
        'editing a heading must leave other blocks and decoded photos in place');
      await photoNode.dispose();
      assert.equal(await revised.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown',
        {key:'Escape', isComposing:true, bubbles:true, cancelable:true}))), false);
      await page.setViewportSize({width:390, height:844});
      await preview.locator('.wxc-ipv-block-body').nth(1).dblclick();
      await edited.waitFor();
      assert.ok(await edited.evaluate(el => el === document.activeElement && el.textContent.includes('操场边的长椅')));
      await edited.press('Escape');
      await edited.waitFor({state:'hidden'});
      await preview.screenshot({path:path.join(screenshotDir, 'wechat-import-review-390.png')});
      for (const button of await preview.getByRole('button').all()) {
        const box = await button.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844);
      }
      await page.setViewportSize({width:1440, height:900});
      assert.ok(await preview.isVisible());
      await close.press('Escape');
      await preview.waitFor({state:'hidden'});
      assert.equal(await input.evaluate(el => document.activeElement === el), true);
    },
    async articlePreviewDisclosure(page) {
      const stationReads = [];
      const coverReads = [];
      const albumCover = { id: 2, projectId: 765, url: '/api/image/exhibition-original.jpg',
        thumbUrl: '/api/image/exhibition-thumb.jpg', description: '校园设计展合影' };
      const stationPath = '/api/image/station-cover.jpg';
      const coverFixtures = new Map([[albumCover.id, { path: albumCover.url, width: 280, height: 190 }],
        [801, { path: stationPath, width: 330, height: 220 }]]);
      await page.route('**/api/photos/delivery-sources', route => {
        const request = route.request();
        assert.equal(request.method(), 'POST');
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        const { photoIds } = request.postDataJSON();
        assert.equal(photoIds.length, 1);
        const [id] = photoIds;
        assert.ok(coverFixtures.has(id));
        coverReads.push(id);
        return route.fulfill({ json: { items: [{ id, url: coverFixtures.get(id).path + '?ma=fresh&original=1' }] } });
      });
      for (const { path: coverPath, width, height } of coverFixtures.values()) {
        const body = await sharp({ create: { width, height, channels: 3, background: '#7e9664' } }).jpeg().toBuffer();
        await page.route(url => url.origin === base && url.pathname === coverPath, route => {
          if (new URL(route.request().url()).search !== '?ma=fresh') return route.fulfill({ status: 403 });
          return route.fulfill({ contentType: 'image/jpeg', body });
        });
      }
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(base + '/function/wechat-composer');
      const open = page.getByRole('button', { name: /推文预览/ });
      await open.click();
      const dialog = page.getByRole('dialog', { name: '推文预览', exact: true });
      const screen = dialog.getByRole('region', { name: '手机文章预览', exact: true });
      const details = dialog.locator('.wx-preview-details');
      const toggle = dialog.getByRole('button', { name: '推文信息', exact: true });
      // Only the dialog and sidebar animate the disclosure. Preview content can loop indefinitely.
      const settle = () => page.waitForFunction(() => {
        const panel = document.querySelector('.wx-preview-dialog');
        const sidebar = panel?.querySelector('.wx-preview-details');
        return sidebar && [panel, sidebar].every(node => node.getAnimations()
          .every(animation => !animation.pending && ['finished', 'idle'].includes(animation.playState)));
      });
      const centeredPhone = async () => {
        const phone = await screen.boundingBox();
        assert.ok(Math.abs(phone.x + phone.width / 2 - page.viewportSize().width / 2) <= 2, 'collapsed phone preview is centered');
        return phone;
      };
      await screen.getByRole('heading', { name: /香山研学/ }).waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await details.isVisible(), false);
      assert.equal(await dialog.getByRole('textbox').count(), 0, 'hidden fields are not in the tab order');
      const closed = await centeredPhone();
      const snapshot = async state => {
        const clip = await dialog.boundingBox();
        assert.ok(clip && clip.width && clip.height);
        await page.screenshot({ clip, animations: 'disabled', caret: 'initial', timeout: 30000,
          path: path.join(screenshotDir, 'wechat-phone-preview-' + state + '.png') });
      };
      await snapshot('closed');
      await dialog.getByRole('button', { name: '夜间', exact: true }).click();
      assert.equal(await screen.getAttribute('data-mode'), 'night');
      await screen.evaluate(node => { node.scrollTop = 160; });
      assert.equal(await screen.evaluate(node => node.scrollTop), 160);

      await toggle.press('Enter');
      await details.waitFor();
      await settle();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded = await screen.boundingBox();
      assert.ok(expanded.x < closed.x - 100, 'opening the right panel moves the phone left');
      assert.equal(expanded.width, closed.width);
      assert.equal(expanded.height, closed.height);
      assert.equal(await screen.evaluate(node => node.scrollTop), 160);
      const sidebar = await details.boundingBox();
      assert.ok(sidebar.x > expanded.x + expanded.width);
      assert.equal(await screen.getAttribute('data-mode'), 'night');
      await dialog.getByRole('button', { name: '日间', exact: true }).click();
      await details.getByRole('textbox', { name: '公众号名称', exact: true }).fill('校园融媒体');
      await details.getByRole('textbox', { name: '作者', exact: true }).fill('编辑部');
      await details.getByRole('textbox', { name: '发布时间', exact: true }).fill('2026-11-25 10:00');
      assert.equal(await screen.locator('.wx-preview-account').textContent(), '校园融媒体');
      assert.match(await screen.locator('.wx-preview-byline').textContent(), /编辑部·2026-11-25 10:00/);

      const bigCard = details.getByRole('group', { name: '单图文分享卡片', exact: true });
      const smallCard = details.getByRole('group', { name: '次条列表卡片', exact: true });
      const cover = details.getByRole('button', { name: '更换大图封面', exact: true });
      const loadedCover = () => bigCard.locator('img').evaluate(async img => {
        await img.decode();
        return { width: img.naturalWidth, height: img.naturalHeight };
      });
      const waitForCover = (id, { path: coverPath, cropped = false }) => page.waitForFunction(({ id, coverPath, cropped }) => {
        const article = JSON.parse(localStorage.getItem('mamage.wechat.workflow.v1:7:1:active-article'));
        const key = 'wechat-composer-draft.v2:7:1:ai' + (article ? ':article:' + article : '');
        const meta = JSON.parse(localStorage.getItem(key))?.meta;
        if (meta?.coverBigPhotoId !== String(id) || !meta.coverBig || meta.coverSmall || meta.coverSmallPhotoId) return false;
        return cropped ? meta.coverBig.startsWith('data:image/') : new URL(meta.coverBig, location.origin).pathname === coverPath;
      }, { id, coverPath, cropped });
      assert.deepEqual(await loadedCover(), { width: 640, height: 480 });
      assert.equal(await smallCard.locator('img').getAttribute('src'), await bigCard.locator('img').getAttribute('src'));
      const picker = page.getByRole('dialog', { name: '选择照片（替换当前图片）', exact: true });
      await page.route('**/api/projects/list?**', route => {
        const params = new URL(route.request().url()).searchParams;
        return route.fulfill({ json: { page: Number(params.get('page')), hasMore: false,
          list: params.get('keyword') === '展览' ? [{ id: 765, projectName: '校园设计展览' }] : [] } });
      });
      await page.route('**/api/photos/station-items', route => {
        const request = route.request();
        const ids = request.postDataJSON().photoIds;
        assert.equal(request.method(), 'POST');
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        stationReads.push(ids);
        if (ids[0] === albumCover.id) {
          assert.deepEqual(ids, [albumCover.id]);
          return route.fulfill({ json: { items: [{ ...albumCover, url: albumCover.url + '?ma=old' }] } });
        }
        assert.deepEqual(ids, [801]);
        return route.fulfill({ json: { items: [{ id: 801, url: stationPath + '?ma=old',
          description: '中转站封面' }] } });
      });
      await page.route('**/api/photos?**', route => {
        return route.fulfill({ json: { hasMore:false, list: [
          { id: 1, mediaType: 'video', url: '/video.mp4', thumbUrl: '/api/image/clip.jpg', description: '活动视频' },
          albumCover,
        ] } });
      });
      await cover.click();
      await picker.waitFor();
      await picker.getByRole('tab', { name: '相册', exact: true }).click();
      await picker.getByPlaceholder('搜索相册名…').fill('展览');
      await picker.getByRole('button', { name: /校园设计展览/ }).press('Enter');
      const photo = picker.getByRole('button', { name: '校园设计展合影' });
      await photo.waitFor();
      assert.equal(await picker.getByRole('button', { name: '活动视频' }).count(), 0);
      await picker.screenshot({ path: path.join(screenshotDir, 'wechat-cover-album-picker.png') });
      assert.ok(stationReads.every(ids => ids[0] === 801), 'Browsing the album does not confirm its photos');
      await photo.press('Enter');
      await picker.waitFor({ state: 'hidden' });
      assert.deepEqual(stationReads.filter(ids => ids[0] === albumCover.id), [[albumCover.id]]);
      await waitForCover(albumCover.id, { path: albumCover.url });
      assert.deepEqual(await loadedCover(), { width: 280, height: 190 });
      assert.deepEqual(coverReads, [2]);
      await cover.click();
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Escape only dismisses the frontmost photo picker');
      await cover.click();
      await picker.getByRole('tab', { name: '中转站', exact: true }).click();
      const stationCover = picker.getByRole('button', { name: '中转站封面', exact: true });
      await stationCover.waitFor();
      const readsBeforePick = stationReads.length;
      await stationCover.click();
      await picker.waitFor({ state: 'hidden' });
      assert.deepEqual(stationReads.slice(readsBeforePick), [[801]], 'Choosing the cover rechecks its workspace access');
      await waitForCover(801, { path: stationPath });
      assert.deepEqual(await loadedCover(), { width: 330, height: 220 });
      assert.deepEqual(coverReads, [2, 801]);
      assert.equal(await smallCard.locator('img').getAttribute('src'), await bigCard.locator('img').getAttribute('src'));

      await details.getByRole('button', { name: '裁剪大图封面', exact: true }).click();
      const crop = page.locator('.wie-panel');
      await crop.getByRole('button', { name: '应用', exact: true }).waitFor();
      assert.ok(await crop.evaluate(el => el.matches(':modal') && el.contains(document.activeElement)));
      await page.keyboard.press('Escape');
      await crop.waitFor({ state: 'hidden' });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Escape only dismisses the cover cropper');
      assert.equal(await details.getByRole('button', {name:'裁剪大图封面', exact:true}).evaluate(el => el === document.activeElement), true);
      await details.getByRole('button', { name: '裁剪大图封面', exact: true }).click();
      await crop.getByRole('button', { name: '应用', exact: true }).click();
      await crop.waitFor({ state: 'hidden' });
      await waitForCover(801, { cropped: true });
      const cropped = await loadedCover();
      assert.ok(Math.abs(cropped.width / cropped.height - 2.35) < 0.02, 'the preview decodes the cropped wide cover');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await page.getByText('已应用封面编辑', { exact: true }).waitFor({ state: 'hidden' });
      await screen.evaluate(node => { node.scrollTop = 0; });
      await details.evaluate(node => { node.scrollTop = 0; });
      await snapshot('open');

      await page.setViewportSize({ width: 1024, height: 720 });
      await settle();
      assert.equal(await dialog.evaluate(panel => {
        const rect = panel.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      }), true);
      await snapshot('laptop');
      await screen.evaluate(node => { node.scrollTop = 160; });
      await toggle.click();
      await settle();
      assert.equal(await details.isVisible(), false);
      await centeredPhone();
      assert.equal(await screen.evaluate(node => node.scrollTop), 160);

      await toggle.click();
      await settle();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await open.click();
      await screen.getByText('校园融媒体', { exact: true }).waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'every new opening starts with the phone only');
      await centeredPhone();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
    },
    async largeFolderRender(page) {
      await page.goto(base + '/?folder=events');
      const input = page.getByRole('textbox', { name: '当前文件夹内智能检索', exact: true });
      await input.waitFor();
      const directory = page.locator('.acp-sidebar').getByRole('navigation', {name:'相册目录'});
      await directory.getByRole('button', {name:/Events Folder/}).waitFor();
      const rows = directory.locator('.acp-folder-node');
      console.log('Mounted rows in a collapsed 402-folder hierarchy:', await rows.count());
      assert.equal(await rows.count(), 22, 'Only expanded branches should build their rows');
      const branch = directory.getByRole('button', {name:'展开 目录 0',exact:true});
      await branch.click();
      assert.equal(await rows.count(), 41);
      await directory.getByRole('button', {name:'收起小组空间',exact:true}).click();
      assert.equal(await rows.count(), 0);
      await directory.getByRole('button', {name:'展开小组空间',exact:true}).click();
      assert.equal(await rows.count(), 41, 'Reopening the space restores expanded branches');
      await directory.getByRole('button', {name:'收起 目录 0',exact:true}).click();
      assert.equal(await rows.count(), 22);
      await page.evaluate(() => { window.fixtureFolderScans = 0; });
      await input.fill('晚会');
      await page.waitForFunction(() => document.querySelector('input[aria-label="当前文件夹内智能检索"]')?.value === '晚会');
      const scans = await page.evaluate(() => window.fixtureFolderScans);
      console.log('full folder array lookups per draft change:', scans);
      assert.ok(scans < 30, 'Typing in one folder scanned the entire directory ' + scans + ' times');
    },
    async sceneryPhotos(page) {
      let permitted = true;
      const cursors = [];
      await page.setViewportSize({ width: 390, height: 844 });
      await page.route('**/api/image/scenery-expired-*', route => route.fulfill({ status: 404 }));
      await page.route('**/api/photos/scenery*', route => {
        const before = new URL(route.request().url()).searchParams.get('before');
        assert.equal(route.request().headers()['x-mamage-unit-id'], '1');
        cursors.push(before);
        if (!permitted) return route.fulfill({ status: 403, json: { error: 'denied' } });
        if (before) return route.fulfill({ json: { list: [
          { id: 90, title: '林间小径', url: '/api/image/test.jpg' },
        ], nextCursor: null } });
        return route.fulfill({ json: { list: [
          { id: 102, title: '校园树影', url: '/api/image/test.jpg', thumbUrl: '/api/image/scenery-expired-thumb' },
          { id: 101, title: '已失效照片', url: '/api/image/scenery-expired-original' },
        ], nextCursor: 101 } });
      });
      await page.goto(base + '/scenery');
      await page.getByRole('heading', { name: '风景', exact: true }).waitFor();
      const info = page.getByRole('button', { name: '风景说明' });
      const hint = page.getByText('未检测到人脸的照片', { exact: true });
      assert.equal(await hint.isVisible(), false);
      await info.hover();
      await hint.waitFor();
      const bounds = await hint.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
      await page.mouse.move(1, 1);
      await hint.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '宫格', exact: true }).focus();
      await page.keyboard.press('Shift+Tab');
      await hint.waitFor();
      await page.keyboard.press('Escape');
      await hint.waitFor({ state: 'hidden' });
      const card = page.getByRole('button', { name: '预览校园树影', exact: true });
      await card.locator('img[src="/api/image/test.jpg"]').evaluate(image => image.decode());
      await page.getByText('1 张照片暂时无法显示').waitFor();
      assert.equal(await page.getByRole('button', { name: '预览已失效照片', exact: true }).count(), 0);
      await page.getByRole('button', { name: '宫格', exact: true }).click();
      assert.equal(await page.locator('.scenery-gallery').getAttribute('data-layout'), 'grid');
      await card.click();
      await page.locator('.viewer-overlay.is-open').waitFor();
      await page.goBack();
      await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '加载更多', exact: true }).click();
      await page.getByRole('button', { name: '预览林间小径', exact: true }).waitFor();
      assert.deepEqual(cursors, [null, '101']);
      permitted = false;
      await page.reload();
      await page.getByRole('alert').getByText('当前账号无权查看这些照片。').waitFor();
      assert.equal(await page.locator('.scenery-photo').count(), 0);
    },
    async about(page) {
      await page.goto(base);
      await page.getByRole('radio', { name: '关于', exact: true }).click();
      await page.waitForURL('**/about');
      await page.goBack();
      await page.locator('.album-desktop').waitFor();
      await page.goForward();
      await page.getByRole('radio', { name: '关于', exact: true, checked: true }).waitFor();
      await page.reload();
      await page.getByRole('radio', { name: '关于', exact: true, checked: true }).waitFor();
    },
  };
  try {
    for (const [name, check] of Object.entries(checks)) {
      if (process.env.NAV_CASE && process.env.NAV_CASE !== name) continue;
      const editingMetadata = name === 'albumMetadataEdit' || name === 'desktopAlbumEdit';
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce',
        timezoneId: editingMetadata || name === 'rootAlbumSelection' ? 'America/Los_Angeles' : undefined,
        serviceWorkers: 'block', hasTouch: ['stationPhotoMobile', 'albumCardControls'].includes(name) });
      const errors = [], writes = [];
      const discardedDrafts = new Set();
      let recoveryPolls = 0;
      let previewRequests = 0, stationShares = 0;
      const testPhotos = name === 'galleryPaginationRestore'
        ? [...photos, ...photos.map(photo => ({ ...photo, id: photo.id + 80 }))] : name === 'folderSearch' ? photos.map(photo => photo.id === 102
          ? { ...photo, type: 'video', url: '/api/image/folder-video.mov', thumbUrl: null } : photo) : photos;
      const testAlbum = { ...album, images: testPhotos, count: testPhotos.length };
      if (name === 'desktopAlbumEdit') await context.addInitScript(() => localStorage.setItem('mamage-folder-style:v1:7', 'classic'));
      if (editingMetadata) Object.assign(testAlbum, {
        projectName: album.name, eventDate: '2026-01-01', createdAt: '2026-01-09T02:30:00Z', tags: ['跨年'], description: '保留活动说明',
      });
      const testAlbums = name === 'paginationRestore'
        ? Array.from({ length: 26 }, (_, i) => ({ ...album, id: i + 1, name: `Album ${i + 1}`, eventDate: `2026-10-${String(i + 1).padStart(2, '0')}` }))
        : [testAlbum];
      const testGroups = groups.map(group => group.id === 'events' ? { ...group, projectIds: testAlbums.map(item => item.id) } : group);
      let searchAttempts = 0, nextPageAttempts = 0, scopeRevoked = false;
      const sharedSummary = {id:7, folderId:'campus', albumName:'活动系列', albumCount:37, photoCount:987,
        coverUrls:['/api/image/first.jpg','/api/image/second.jpg'], mode:'read', originLabel:'来源部门'};
      if (name === 'pinCatalog') {
        for (let id = 2; id <= 126; id++) {
          const title = id === 125 ? '校庆校友访谈' : id === 126 ? '校庆人物访谈' : '校园活动 ' + id;
          testAlbums.push({...testAlbum, id, name:title, title, images:[]});
        }
      }
      if (name === 'largeFolderRender') {
        testGroups.push(...Array.from({ length: 400 }, (_, index) => ({
          id: 'bench-f-' + index, name: '目录 ' + index,
          parentId: index % 20 === 0 ? null : 'bench-f-' + (index - index % 20), projectIds: [], kind: 'manual',
        })));
        await context.addInitScript(() => {
          window.fixtureFolderScans = 0;
          const find = Array.prototype.find;
          Array.prototype.find = function (...args) {
            if (this.length >= 400 && this[0]?.kind === 'manual') window.fixtureFolderScans++;
            return find.apply(this, args);
          };
        });
      }
      if (name === 'rootAlbumSelection') {
        for (let id = 2; id <= 27; id++) testAlbums.push({...testAlbum,id,name:'顶层活动 '+id,groups:[],isShared:id===2});
      }
      if (name === 'rootAlbumSelection') {
        Object.assign(testAlbums.find(item => item.id === 3), { eventDate: '2026-01-01', createdAt: '2026-01-09T02:30:00Z' });
        Object.assign(testAlbums.find(item => item.id === 4), { createdAt: '2026-01-09T02:30:00Z' });
      }
      if (name === 'smartFolderLayouts') {
        Object.assign(testAlbum, {year:'2026',name:'开学活动'});
        testAlbums.push({ ...testAlbum, id: 2, name: '毕业活动', count: 0, images: [], coverThumbUrl: null },
          { ...testAlbum, id: 3, name: '往届活动', year: '2025' });
        testGroups.find(group => group.id === 'events').projectIds = ['1', 1, '01'];
        testGroups.push({id:'term', name:'今年重点活动', kind:'smart', rule:{year:'2026',text:'活动'}, projectIds:[]});
      }
      await context.addInitScript(() => { try { localStorage.setItem('mamage_jwt_token', 'isolated-navigation-fixture'); } catch {} });
      if (name === 'stationBatch' || name === 'stationMenuLegacy') {
        await context.addInitScript(legacy => {
          if (sessionStorage.getItem('station-initialized')) return;
          sessionStorage.setItem('station-initialized','1');
          const items = Array.from({ length: 101 }, (_, i) => ({ id: 101 + i, title: i === 0 ? '签到合影.jpg' : '活动照片 ' + (i + 1), url: '/api/image/test.jpg' }));
          items.push({id: 800, mediaType: 'video', url: '/api/image/video.mp4?clip=1&v=2'});
          localStorage.setItem(legacy ? 'photo-transfer-selection:7:unknown:legacy' : 'photo-transfer-selection:7:unknown:1', JSON.stringify(items));
          localStorage.setItem('photo-transfer-selection', JSON.stringify([{ id: 9000 }]));
        }, name === 'stationMenuLegacy');
      }
      if (name === 'stationPhotoDrop' || name === 'stationPhotoMobile') {
        const station = photos.slice(0, 32).map(photo => ({ ...photo, projectTitle: '旧相册名', tags: ['stale'] }));
        station.splice(1, 0, { id: 800, mediaType: 'video', url: '/api/image/video.mp4' });
        await context.addInitScript(items => localStorage.setItem('photo-transfer-selection:7:unknown:1', JSON.stringify(items)), station);
      }
      if (['stationUnregisteredMedia', 'stationUnavailableStorage'].includes(name)) await context.addInitScript(() => {
        localStorage.setItem('photo-transfer-selection:7:unknown:1', JSON.stringify([
          { photo_id: '101', url: '/api/image/test.jpg' }, { url: '/api/image/link-only.jpg' },
        ]));
      });
      if (name === 'draftRecovery') await context.addInitScript(() => {
        const key = 'mamage.wechat.workflow.v1:7:1';
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ mode: 'ai', stage: 'content' }));
        if (!sessionStorage.getItem('draft-recovery-fixture-seeded')) {
          sessionStorage.setItem('draft-recovery-fixture-seeded', '1');
          localStorage.setItem('mamage.aiNewsWriter.draft.v2:7:1:before-recovery', JSON.stringify({
            savedAt: Date.parse('2026-11-24T11:03:00Z'), selectedChannels: ['wechat_article'],
            formValues: { sourceMaterial: '仅存在本机的草稿' },
          }));
        }
      });
      if (name === 'draftPhotoDrag') await context.addInitScript(() => {
        if (sessionStorage.getItem('photo-drag-fixture-seeded')) return;
        sessionStorage.setItem('photo-drag-fixture-seeded', '1');
        localStorage.setItem('mamage.wechat.workflow.v1:7:1', JSON.stringify({ mode: 'ai', stage: 'content' }));
        localStorage.setItem('mamage.aiNewsWriter.draft.v2:7:1', JSON.stringify({ activeChannelKey: 'wechat_article',
          selectedChannels: ['wechat_article'], channelContent: { wechat_article: {
            title: '照片拖拽测试', markdownText: '# 照片拖拽测试\n\n开场\n\n![照片甲](/api/image/test.jpg?first)\n\n第一段\n\n第二段\n\n![照片乙](/api/image/test.jpg?second)',
          } } }));
      });
      if (name === 'independentBrandLayout') await context.addInitScript(() => {
        if (sessionStorage.getItem('brand-layout-fixture-seeded')) return;
        sessionStorage.setItem('brand-layout-fixture-seeded', '1');
        const markdownText = '# 红金排版样稿\n\n导语内容。\n\n## 首节标题\n\n活动正文。\n\n![现场照](/api/image/test.jpg)\n\n初审：甲\n\n终审：乙';
        localStorage.setItem('mamage.wechat.workflow.v1:7:1', JSON.stringify({ mode: 'ai', stage: 'content' }));
        localStorage.setItem('mamage.aiNewsWriter.draft.v2:7:1', JSON.stringify({ activeChannelKey: 'wechat_article',
          selectedChannels: ['wechat_article'], channelContent: { wechat_article: { title: '红金排版样稿', markdownText } } }));
      });
      if (name === 'templateCarousel') await context.addInitScript(() => {
        const photos = Array.from({ length: 11 }, (_, index) => `![样图 ${index + 1}](/api/image/test.jpg?frame=${index})`);
        const markdownText = ['# 访谈样稿', '本期访谈提要。', '## 研究经历', ...photos.slice(0, 8),
          '## 校园交流', ...photos.slice(8), '初审：甲', '终审：乙'].join('\n\n');
        localStorage.setItem('mamage.wechat.workflow.v1:7:1', JSON.stringify({ mode: 'ai', stage: 'content' }));
        localStorage.setItem('mamage.aiNewsWriter.draft.v2:7:1', JSON.stringify({ activeChannelKey: 'wechat_article',
          selectedChannels: ['wechat_article'], channelContent: { wechat_article: { title: '访谈样稿', markdownText } } }));
      });
      if (['articlePreviewDisclosure', 'composerToolRail', 'layoutDialogShortcuts'].includes(name)) await context.addInitScript(testCase => {
        const styled = { title: '香山研学：在红叶与古建间上一堂行走的课', themeKey: 'minimal',
          meta: { wxName: '学院公众号', author: '通讯员', publishTime: '', coverBig: '/api/image/test.jpg?wide' },
          doc: [{ uid: 'header-image', kind: 'styled', type: 'imageCard', src: '/api/image/test.jpg?header', caption: '' },
            ...Array.from({ length: 12 }, (_, index) => ({ uid: `p${index}`, kind: 'para',
              html: '秋日的香山，红叶漫山，古建静立。一群年轻人走进这座承载历史与自然双重记忆的公园，在行走中展开研学。' }))],
        };
        if (testCase === 'composerToolRail') styled.doc.push({
          uid: 'imported-photos', kind: 'raw',
          html: '<section><img src="/api/image/test.jpg?imported"><span style="background-image:url(/api/image/test.jpg?background)">画册</span></section>',
        });
        localStorage.setItem('mamage.wechat.workflow.v1:7:1', JSON.stringify({ mode: 'ai', stage: 'styled', styled }));
        localStorage.setItem('photo-transfer-selection:7:unknown:1', JSON.stringify([
          { id: 801, url: '/api/image/test.jpg?replacement', description: '中转站封面' },
        ]));
      }, name);
      await context.route('**/*', route => {
        const req = route.request(), url = new URL(req.url()), p = url.pathname;
        if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: image });
        if (brandArtwork.some(asset => asset.src === p + url.search)) {
          return route.fulfill({ contentType: 'image/jpeg', body: image });
        }
        if (p.startsWith('/api/')) {
          if (editingMetadata && p === '/api/projects/1/update' && req.method() === 'POST') {
            Object.assign(testAlbum, req.postDataJSON());
            return route.fulfill({json: testAlbum});
          }
          if (name === 'pinCatalog' && p === '/api/album-desktop/state' && req.method() === 'PUT') {
            const {userRevision} = req.postDataJSON();
            return route.fulfill({json:{userRevision:userRevision + 1,workspaceRevision:1}});
          }
          if (name === 'pinnedSort' && p === '/api/album-desktop/state' && req.method() === 'PUT') {
            const { preferences, userRevision } = req.postDataJSON();
            assert.equal(preferences.pins[1], 'album:9999', 'Reordering visible pins preserves the unavailable entry');
            return route.fulfill({ json: { userRevision: userRevision + 1, workspaceRevision: 1 } });
          }
          if (name === 'stationUnregisteredMedia' && p === '/api/share' && req.method() === 'POST') {
            stationShares++;
            const valid = JSON.stringify(req.postDataJSON().photoIds) === '[101]';
            return route.fulfill({ status: valid ? 200 : 400, json: { code: 'registered-only' } });
          }
          if (['stationBatch', 'stationMenuLegacy'].includes(name) && p === '/api/share' && req.method() === 'POST') {
            const payload = req.postDataJSON();
            const expected = name === 'stationMenuLegacy' ? null : 365 * 86400;
            if (payload.shareType !== 'collection' || payload.photoIds.length !== 102 || payload.expiresInSeconds !== expected) return route.fulfill({ status: 400 });
            stationShares++;
            return route.fulfill({ json: { code: 'station-fixture' } });
          }
          if (name === 'composerToolRail' && p === '/api/wechat-preview' && req.method() === 'POST') {
            previewRequests++;
            const data = req.postDataJSON();
            if (!data.title?.startsWith('香山研学') || !data.html?.includes('秋日的香山')) return route.fulfill({ status: 400 });
            return route.fulfill({ json: { path: '/wechat-preview/rail-fixture' } });
          }
          if (name === 'draftRecovery' && req.method() === 'DELETE' && /^\/api\/ai\/news\/recoverable-drafts\/50[1-3]$/.test(p)) {
            discardedDrafts.add(Number(p.split('/').at(-1)));
            return route.fulfill({ status: 204 });
          }
          if (name === 'stationPhotoMobile' && p === '/api/photos/station-items' && req.method() === 'POST') {
            const ids = req.postDataJSON().photoIds;
            assert.equal(req.headers()['x-mamage-unit-id'], '1');
            return route.fulfill({ json: { items: testPhotos.filter(photo => ids.includes(photo.id)) } });
          }
          if (req.method() !== 'GET') { writes.push(p); return route.abort(); }
          if (p === '/api/photos/search' && name === 'galleryPaginationRestore') {
            assert.equal(url.searchParams.get('q'), 'speaker');
            const matches = testPhotos.slice(32, 128);
            return route.fulfill({json:{list:matches,total:matches.length,hasMore:false,
              search:{scope:{type:'project',id:'1'}}}});
          }
          if (p === '/api/photos/search' && name === 'strictSearchQuery') {
            const related = url.searchParams.get('related') === '1';
            return route.fulfill({json:{list:related ? testPhotos.slice(0,1) : [], total: related ? 1 : 0,
              hasMore:false, search:{matchType:related ? 'related' : 'strict', relatedAvailable:!related}}});
          }
          if (p === '/api/photos/search' && name === 'searchPageRecovery') {
            const pageNo = Number(url.searchParams.get('page'));
            if (pageNo === 3) { scopeRevoked = true; return route.fulfill({status:403,json:{error:'scope changed'}}); }
            if (pageNo === 2 && !nextPageAttempts++) {
              const frames = [{type:'results',data:{list:[testPhotos[1]],total:4,hasMore:true}},{type:'error'}];
              return route.fulfill({contentType:'application/x-ndjson',body:frames.map(frame => JSON.stringify(frame)).join('\n')+'\n'});
            }
            const item = testPhotos[pageNo === 2 ? 2 : scopeRevoked ? 3 : 0];
            return route.fulfill({json:{list:[item],total:scopeRevoked ? 1 : 4,hasMore:!scopeRevoked,search:{}}});
          }
          if (p === '/api/photos/search' && ['albumSearchFailure','globalSearchFailure'].includes(name)) {
            assert.equal(url.searchParams.get('q'), 'speaker');
            if (!searchAttempts++) return route.fulfill({status:503, contentType:'text/html', body:'<h1>fixture-proxy unavailable</h1>'});
          }
          let data = {};
          if (p === '/api/users/me') data = { id: 7, name: 'Test User', role: 'admin', activeUnitId: 1, metadataEditScope: 'own', ...(name === 'albumTransferBatches' ? {photoDeleteScope:'unit'} : {}),
            permissions: ['projects.view', 'projects.create', 'photos.view', 'photos.edit', 'ai.generate', ...(editingMetadata ? ['projects.update'] : []), ...(name === 'albumSearchAfterMetadataEdit' ? ['tags.edit'] : []), ...(name === 'albumTransferBatches' ? ['photos.delete'] : []), ...(['stationBatch', 'albumSearchLoadRace', 'albumTransferBatches'].includes(name) ? ['upload.photo'] : [])] };
          else if (p === '/api/workspaces') data = name === 'stationMenuLegacy' ? { enabled: false }
            : { enabled: true, activeUnitId: 1, units: [{ id: 1, name: 'Test Workspace', role: 'manager' }] };
          else if (['independentBrandLayout', 'templateCarousel'].includes(name)
            && ['/api/wechat-style/monitor-templates', '/api/wechat-style/blocks'].includes(p)) data = layoutLibrary;
          else if (p === '/api/favorites') data = { favorites: [] };
          else if (name === 'draftRecovery' && p === '/api/wechat-compositions') data = { items: [
            { id: 401, name: '已保存的推文', draftKind: 'layout', updatedAt: '2026-11-24T11:01:00Z' },
          ] };
          else if (name === 'draftRecovery' && p === '/api/ai/news/recoverable-drafts') data = { items: [
            { batchId: 501, jobId: 601, title: '从线上找回的稿件', status: 'succeeded', createdAt: '2026-11-24T11:00:00Z' },
            { batchId: 502, jobId: 602, title: '后台生成中的稿件', status: 'running', createdAt: '2026-11-24T11:02:00Z' },
            { batchId: 503, jobId: 603, title: '不再需要的草稿', status: 'succeeded', createdAt: '2026-11-24T10:58:00Z' },
          ].filter(item => !discardedDrafts.has(item.batchId)) };
          else if (name === 'draftRecovery' && ['/api/ai/news/batches/501', '/api/ai/news/batches/502'].includes(p)) {
            const batchId = Number(p.split('/').at(-1));
            const recovering = url.searchParams.get('recover') === '1';
            if (recovering) assert.equal(url.searchParams.get('summary'), '1');
            const ready = batchId === 501;
            if (ready && !recovering && recoveryPolls++ === 0) return route.fulfill({ status: 500, json: { message: 'Temporary status failure' } });
            const status = ready ? 'succeeded' : 'running';
            data = { batchId, status, createdAt: '2026-11-24T11:00:00Z', jobs: [{ jobId: batchId + 100, channelKey: 'wechat_article', status,
              result: ready && !recovering ? { title: '从线上找回的稿件', photos: [{ id: 101, url: null }], markdown: '# 从线上找回的稿件\n\n正文。\n\n![活动](PHOTO:101)' } : null }],
              ...(recovering ? { recovery: { form: { sourceMaterial: '原始活动材料' }, selectedPhotoIds: ready ? [101] : [] } } : {}) };
          }
          else if (name === 'sentFolderSummary' && p === '/api/internal-shares/sent') {
            data = [{id:12,projectId:1,albumName:'源相册',mode:'copy',copyStatus:'ready',targetUnitName:'接收小组'}];
          }
          else if (p === '/api/folder-shares/sent') data = name === 'sentFolderSummary' ? [sharedSummary] : [];
          else if (p === '/api/internal-shares/sent') data = [];
          else if (p === '/api/album-desktop') data = { albums: testAlbums, groups: testGroups,
            sharedAlbums: name === 'rootAlbumSelection' ? testAlbums.filter(item => item.isShared) : [],
            sharedFolders: name === 'sentFolderSummary' ? [sharedSummary] : [],
            preferences: { pins: name === 'pinCatalog' ? ['album:1'] : name === 'pinnedSort' ? ['album:1', 'album:9999', 'group:campus'] : name === 'smartFolderLayouts' ? ['group:term'] : name === 'sentFolderSummary' ? ['shared-folder:7'] : name === 'rootAlbumSelection' ? ['album:2'] : [], sharedRootAlbums:name === 'rootAlbumSelection' ? [2] : [], recentItems: [], colors: {} }, scope: { userId: 7, unitId: 1 },
            workspaceRevision: 1, userRevision: 1, canOrganize: true, canDeleteFolders: true };
          else if (p === '/api/projects/search') data = { albums: [], hasMore: false };
          else if (p === '/api/projects/list') data = { list: [album], total: 1, hasMore: false };
          else if (p === '/api/projects/1') data = testAlbum;
          else if (p === '/api/folder-shares/5') data = { share: { id: 5, folderId: 'campus', originLabel: 'Another Workspace', mode: 'readonly' }, groups, albums: [album] };
          else if (p.startsWith('/api/share/')) data = p.endsWith('/folder-test') && !url.searchParams.has('projectId')
            ? { title: 'Campus Folder', folder: { public: true, share: { folderId: 'campus', originLabel: 'Test Workspace', mode: 'readonly' }, groups, albums: [album] } }
            : { projectId: 1, title: 'Campus Album', photos, total: photos.length, hasMore: false };
          else if (p === '/api/photos/search' || p === '/api/photos') data = { list: testPhotos, total: testPhotos.length, hasMore: false,
            search: { scope: { type: url.searchParams.has('folderId') ? 'folder' : 'project', id: url.searchParams.get('folderId') || '1' } } };
          else if (p === '/api/photos/101') data = photos[0];
          return route.fulfill({ json: data });
        }
        if (name === 'stationLanTabs' && url.origin === 'http://mamage-intranet.test') {
          return route.fetch({url:base + p + url.search}).then(response=>route.fulfill({response}));
        }
        return url.origin === base ? route.continue() : route.abort();
      });
      const page = await context.newPage(); page.setDefaultTimeout(process.env.CI ? 15000 : 5000);
      page.on('pageerror', e => errors.push(e.message));
      // Some interaction tests await an intercepted request. Playwright's locator
      // timeout does not cover these promises if a regression prevents the request.
      const started = Date.now();
      let watchdog;
      try {
        await Promise.race([check(page), new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(Error(`Navigation case timed out: ${name}`)), process.env.CI ? 120000 : 60000);
        })]);
        assert.deepEqual(errors, []);
        assert.deepEqual(writes, []);
        if (['stationBatch', 'stationMenuLegacy', 'stationUnregisteredMedia'].includes(name)) assert.equal(stationShares, 1);
        if (name === 'composerToolRail') assert.equal(previewRequests, 1);
        if (name === 'draftRecovery') assert.deepEqual([...discardedDrafts], [503, 502, 501]);
        results.push({ name, passed: true });
      }
      catch (error) {
        const at = error.stack?.split('\n').find(line => line.includes(__filename + ':'))?.trim();
        results.push({ name, passed: false, error: error.message.slice(0, 800), at, url: page.url(), errors });
      }
      finally {
        clearTimeout(watchdog);
        const result = results.at(-1);
        console.log(`${result.passed ? 'PASS' : 'FAIL'} ${name} (${Date.now() - started}ms)`);
        await context.close();
      }
    }
    console.log(JSON.stringify(results, null, 2));
    assert.ok(results.length && results.every(r => r.passed), 'All navigation paths must restore the expected page');
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
