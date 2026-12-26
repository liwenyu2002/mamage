const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const { fixtureArtifacts, fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const [build, artifactOverride, phase = 'after'] = process.argv.slice(2);
const dist = build ? path.resolve(build) : fixtureDist('MAMAGE_ALBUM_LIBRARY_DIST');
const artifacts = artifactOverride || fixtureArtifacts('album-library', { required: true });
const artifactPrefix = 'album-library-round2';
const longName = '2026年校园文化艺术节暨校史主题展览志愿者团队与师生交流活动现场纪实照片归档（开幕式）';
const folderNames = ['校园活动资料', '校园文化节筹备与现场报道', '校史展览及校园记忆专题', '大型活动现场摄影与采访', '校史展览开幕式特写'];
const albumNames = [longName, longName.replace('开幕式', '闭幕式'), '展厅布置和布展团队', '校园开放日现场', '志愿者培训纪实', '校园风光'];
const albums = albumNames.map((name, index) => ({
  id: index + 1, name, title: name, projectName: name, count: 22 + index * 9,
  image: `/fixture-cover/${index}.svg`, createdAt: '2026-11-18', eventDate: '2026-11-16', canEdit: index !== 1,
}));
const groups = [...folderNames, '校园体育赛事', '校园人物专访', '媒体资料'].map((name, index) => ({
  id: `folder-${index + 1}`, name, kind: 'manual', createdBy: 7, canEdit: true,
  parentId: index > 0 && index < 5 ? `folder-${index}` : null,
  projectIds: [[], [], [], [4], [1, 2, 3], [5], [6], []][index],
}));
const sharedAlbum = { id: 76, name: '兄弟学院迎新纪实', projectName: '兄弟学院迎新纪实', count: 18,
  image: '/fixture-cover/2.svg', originLabel: '新闻学院', isShared: true, shareMode: 'read', canEdit: false };
const retryFolderName = '校园媒体待归档';
const cancelledFolderName = '应保留为草稿的文件夹';

async function checkWriting({ page, home, activate, snapshot, style, state }) {
  const create = page.getByRole('button', { name: '新建相册或文件夹', exact: true });
  const dialog = page.getByRole('dialog', { name: '新建', exact: true });
  const nameInput = dialog.getByRole('textbox', { name: /文件夹名称/ });
  const submit = dialog.getByRole('button', { name: '创建文件夹', exact: true });
  const records = name => state.writes.filter(write => write.name === name);
  const failCreate = async name => {
    await activate(create);
    await dialog.waitFor();
    if (await dialog.getByRole('button', { name: '文件夹', exact: true }).count()) {
      await activate(dialog.getByRole('button', { name: '文件夹', exact: true }));
    }
    await nameInput.fill(name);
    state.failFolder = name;
    await activate(submit);
    const feedback = page.getByText(phase === 'before' ? '文件夹创建失败，请重试' : /文件夹尚未保存.*再次点击/, { exact: phase === 'before' });
    await submit.and(dialog.locator('button:not([disabled])')).waitFor();
    await feedback.last().waitFor();
    assert.equal(await nameInput.inputValue(), name);
    assert.ok(await submit.isEnabled());
    assert.ok(records(name).length >= 3 && records(name).every(record => record.status === 503));
    assert.equal(state.groups.filter(group => group.name === name).length, 0);
    return feedback.last().innerText();
  };
  await home();
  await page.getByRole('button', { name: /打开文件夹 校园活动资料|浏览文件夹 校园活动资料/ }).first().waitFor();
  const failureText = await failCreate(retryFolderName);
  await snapshot('create-failure');
  state.failFolder = null;
  await activate(submit);
  await dialog.waitFor({ state: 'hidden' });
  const created = state.groups.filter(group => group.name === retryFolderName);
  assert.equal(created.length, 1);
  assert.ok(records(retryFolderName).length >= 4);
  assert.deepEqual([...new Set(records(retryFolderName).map(record => record.id))], [created[0].id]);
  await page.waitForURL(url => url.searchParams.get('folder') === created[0].id);

  await failCreate(cancelledFolderName);
  state.failFolder = null;
  await activate(dialog.getByRole('button', { name: '取消', exact: true }));
  await dialog.waitFor({ state: 'hidden' });
  const search = page.getByRole('textbox', { name: /文件夹内智能检索/ }).last();
  await search.fill(cancelledFolderName);
  await search.press('Enter');
  await page.waitForURL(url => url.searchParams.get('q') === cancelledFolderName);
  const cancelledDraftPersisted = state.groups.some(group => group.name === cancelledFolderName);
  assert.equal(cancelledDraftPersisted, phase === 'before');

  state.includeShares = true;
  await home();
  const directAdd = page.getByRole('button', { name: `添加到本组织文件夹 ${sharedAlbum.name}`, exact: true });
  const shareMenu = () => page.getByRole('button', { name: `更多操作 ${sharedAlbum.name}`, exact: true });
  const shareLink = page.getByRole('button', { name: '查看共享', exact: true });
  await page.getByText(sharedAlbum.name, { exact: true }).first().waitFor();
  const homeDirectAdd = await directAdd.isVisible();
  const homeShareLink = await shareLink.isVisible();
  await snapshot('shared-home');

  if (phase === 'after') {
    assert.equal(homeShareLink, true);
    await activate(shareLink);
  } else if (style === 'glass') {
    assert.equal(homeDirectAdd, false);
    const directoryTrigger = page.getByRole('button', { name: '打开相册目录', exact: true });
    if (await directoryTrigger.isVisible()) await activate(directoryTrigger);
    await activate(page.getByRole('button', { name: /^共享/ }).filter({ hasText: '共享' }).first());
  } else {
    assert.equal(homeDirectAdd, true);
    await activate(directAdd);
  }
  if (phase === 'after' || style === 'glass') {
    await page.waitForURL(url => url.searchParams.get('view') === 'shared');
    await page.getByRole('tab', { name: /分享给我的/ }).waitFor();
    if (phase === 'after') {
      await snapshot('shared-entry');
      await activate(shareMenu());
      await activate(page.getByRole('menuitem', { name: '添加到小组空间…', exact: true }));
    } else {
      await snapshot('shared-entry');
      await activate(page.getByRole('button', { name: `更多操作 ${sharedAlbum.name}`, exact: true }));
      await activate(page.getByRole('menuitem', { name: '移动到…', exact: true }));
    }
  }
  const picker = page.getByRole('dialog', { name: phase === 'after' ? '添加到小组空间' : '添加到本组织文件夹', exact: true });
  await picker.getByRole('checkbox', { name: folderNames[0], exact: true }).check();
  assert.ok(await picker.getByRole('checkbox', { name: '媒体资料', exact: true }).isDisabled());
  await activate(picker.getByRole('button', { name: '保存', exact: true }));
  await picker.waitFor({ state: 'hidden' });
  assert.deepEqual(state.groups.find(group => group.id === 'folder-1').projectIds, [76]);
  await page.reload();
  await page.locator('.album-desktop').waitFor();
  if (phase === 'after') {
    await activate(shareMenu());
    await activate(page.getByRole('menuitem', { name: '更改位置…', exact: true }));
    const placement = page.getByRole('dialog', { name: '更改相册位置', exact: true });
    assert.equal(await placement.getByRole('checkbox', { name: folderNames[0], exact: true }).isChecked(), true);
    await activate(placement.getByRole('button', { name: '关闭', exact: true }));
  }
  return { failureText, retryAttempts: records(retryFolderName).length, cancelledDraftPersisted, homeDirectAdd, homeShareLink };
}
const palettes = [
  ['#b2c4cb', '#465f50', '#837161', '#dbc29a'], ['#bac2cc', '#34464f', '#526675', '#ad875a'],
  ['#d2bba8', '#3c5a5c', '#827260', '#e4c2a0'], ['#b8cdd9', '#16372f', '#7d5c44', '#dbb28b'],
  ['#cbc6b2', '#707e60', '#3e5d62', '#c5996b'], ['#c6cfd2', '#5b7663', '#835c50', '#ddc396'],
];

// Synthetic campus façades keep visual comparisons independent of any photo service.
function cover(index) {
  const [sky, landscape, walls, windows] = palettes[index];
  const panes = Array.from({ length: 40 }, (_, i) =>
    `<rect x="${105 + (i % 10) * 64}" y="${190 + Math.floor(i / 10) * 40}" width="44" height="26" fill="${windows}" opacity="${0.28 + (i % 7) * 0.09}"/>`
  ).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 520"><defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="${sky}"/><stop offset="1" stop-color="#ece1cb"/></linearGradient><linearGradient id="shade"><stop stop-color="#182727" stop-opacity=".3"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs><path fill="url(#sky)" d="M0 0h800v520H0z"/><path fill="${landscape}" d="M0 231 124 154 235 221 402 140 515 184 653 155 800 219v301H0Z"/><path fill="${walls}" d="M79 168h673v241H79z"/><path fill="url(#shade)" d="M79 168h673v241H79z"/>${panes}<path fill="${windows}" d="M78 365h674v10H78z"/><path fill="#3e4b42" d="M0 520v-92l123-18 112 28 158-33 94 25 115-27 198 14v103Z"/><path fill="#b1a899" d="m289 520 102-115 60 1 133 114Z"/></svg>`;
}

async function main() {
  assert.ok(['before', 'after'].includes(phase));
  await fs.mkdir(artifacts, { recursive: true });
  const { base, browser, close } = await openOfflineWeb(chromium, dist, {
    handleAsset(pathname, response) {
      const image = pathname.match(/^\/fixture-cover\/([0-5])\.svg$/);
      if (!image) return false;
      response.setHeader('Content-Type', 'image/svg+xml');
      response.end(cover(Number(image[1])));
      return true;
    },
  });
  const results = [];
  try {
    for (const style of ['glass', 'classic']) for (const width of [1440, 390, 320]) {
      if (process.env.MAMAGE_ALBUM_LIBRARY_CASE && process.env.MAMAGE_ALBUM_LIBRARY_CASE !== `${style}-${width}`) continue;
      const context = await browser.newContext({
        viewport: { width, height: width === 1440 ? 900 : 844 },
        hasTouch: width < 800, isMobile: width < 800, deviceScaleFactor: 1,
        reducedMotion: 'reduce', serviceWorkers: 'block', colorScheme: 'light',
      });
      try {
        await context.addInitScript(style => {
          localStorage.setItem('mamage_jwt_token', 'isolated-album-library-fixture');
          localStorage.setItem('mamage-folder-style:v1:7', style);
        }, style);
        const errors = [], searches = [], unexpected = [];
        const state = { groups, writes: [], workspaceRevision: 1, userRevision: 1,
          includeShares: false, isWriting: false, failFolder: null, preferences: { pins: [], colors: {}, recentItems: [] } };
        let canOrganize = true;
        const actor = { id: 7, name: '校园媒体测试员', role: 'admin', activeUnitId: 1,
          permissions: ['projects.view', 'photos.view', 'projects.update', 'projects.delete', 'projects.create'] };
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url()), p = url.pathname;
          if (url.origin !== base) return route.abort();
          const fixtureCover = p.match(/^\/fixture-cover\/([0-5])\.svg$/);
          if (fixtureCover) return route.fulfill({ contentType: 'image/svg+xml', body: cover(Number(fixtureCover[1])) });
          if (!p.startsWith('/api/')) return route.continue();
          if (p === '/api/album-desktop/state' && req.method() === 'PUT') {
            const body = req.postDataJSON();
            if (body.groups) {
              if (!state.isWriting || !canOrganize) unexpected.push('Unexpected folder structure write');
              assert.equal(body.workspaceRevision, state.workspaceRevision);
              const draft = body.groups.find(group => [retryFolderName, cancelledFolderName].includes(group.name)
                && !state.groups.some(saved => saved.id === group.id));
              if (draft) {
                const status = draft.name === state.failFolder ? 503 : 200;
                state.writes.push({ name: draft.name, id: draft.id, status });
                if (status === 503) return route.fulfill({ status, json: { message: '服务暂时不可用' } });
              }
              state.groups = body.groups;
              state.workspaceRevision++;
            }
            if (body.preferences) {
              assert.equal(body.userRevision, state.userRevision);
              state.preferences = body.preferences;
              state.userRevision++;
            }
            return route.fulfill({ json: { workspaceRevision: state.workspaceRevision, userRevision: state.userRevision } });
          }
          if (req.method() !== 'GET') { unexpected.push(`${req.method()} ${p}`); return route.abort(); }
          let data = {};
          if (p === '/api/users/me') data = canOrganize ? actor : { ...actor, role: 'user', permissions: actor.permissions.slice(0, 2) };
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '校园融媒体中心', role: canOrganize ? 'manager' : 'viewer' }] };
          else if (p === '/api/album-desktop') {
            const sharedPlaced = state.groups.some(group => group.projectIds.includes(sharedAlbum.id));
            data = { albums: [...(canOrganize ? albums : albums.map(album => ({ ...album, canEdit: false }))), ...(sharedPlaced ? [sharedAlbum] : [])],
              groups: canOrganize ? state.groups : state.groups.map(group => ({ ...group, canEdit: false })),
              sharedAlbums: state.includeShares ? [sharedAlbum] : [], sharedFolders: [],
              preferences: state.preferences, workspaceRevision: state.workspaceRevision, userRevision: state.userRevision,
              scope: { userId: 7, organizationId: 2, unitId: 1 }, canOrganize, canDeleteFolders: canOrganize && !state.isWriting, sharingStatuses: {} };
          }
          else if (p === '/api/projects/list') data = { list: albums, total: albums.length, hasMore: false };
          else if (p === '/api/projects/import-status') data = { statuses: {} };
          else if (/^\/api\/projects\/\d+$/.test(p)) data = albums.find(album => album.id === Number(p.split('/').at(-1))) || {};
          else if (p === '/api/photos/search') {
            const id = url.searchParams.get('folderId');
            searches.push(id);
            data = { list: [], total: 0, hasMore: false, search: { scope: { type: 'folder', id, includeDescendants: true } } };
          }
          else if (p === '/api/photos' || p.endsWith('/previews')) data = { list: [], total: 0, hasMore: false };
          return route.fulfill({ json: data });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        page.on('pageerror', error => errors.push(error.message));
        const snapshot = async name => {
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({ path: path.join(artifacts, `${artifactPrefix}-${phase}-${style}-${width}-${name}.png`), animations: 'disabled' });
        };
        const activate = locator => width < 800 ? locator.tap() : locator.click();
        const summary = { style, width, height: width === 1440 ? 900 : 844 };
        const openFolder = (name, index) => page.getByRole('button', {
          name: `${style === 'classic' ? '浏览文件夹' : '打开文件夹'} ${name}`, exact: true,
        }).first()[width < 800 ? 'tap' : 'click']().then(() =>
          page.waitForURL(url => url.searchParams.get('folder') === `folder-${index + 1}`));
        const waitForCurrentColumn = async () => {
          if (phase !== 'after' || style !== 'classic') return;
          await page.waitForFunction(() => {
            const rail = document.querySelector('.acp-column-rail');
            const current = rail?.querySelector('.acp-folder-column:last-of-type');
            if (!current) return false;
            const viewport = rail.getBoundingClientRect(), column = current.getBoundingClientRect();
            return column.left >= viewport.left - 10 && column.right <= viewport.right + 10;
          });
        };
        const enterDeepFolder = async () => {
          await page.goto(base);
          await page.locator('.album-desktop .project-card, .acp-column-browser, .album-desktop .acp-collection').first().waitFor();
          for (const [index, name] of folderNames.entries()) await openFolder(name, index);
          await waitForCurrentColumn();
        };
        await enterDeepFolder();
        if (width === 1440) await page.mouse.move(12, 12);
        const title = style === 'glass' ? page.locator('.project-card__title').filter({ hasText: longName }).first()
          : page.locator('.acp-column-row-name').filter({ hasText: longName }).first();
        await title.waitFor();
        await page.evaluate(async () => {
          await Promise.all([...document.querySelectorAll('.acp-albums .project-card__img, .acp-column-album-thumb img')]
            .filter(image => image.getBoundingClientRect().right > 0 && image.getBoundingClientRect().left < innerWidth)
            .map(image => image.decode().catch(() => {})));
        });
        summary.folder = await title.evaluate((node, currentName) => {
          const css = getComputedStyle(node);
          const labels = [...document.querySelectorAll('nav[aria-label*="当前位置"] button, nav[aria-label*="当前位置"] .acp-path-current, .acp-column-path > span')];
          const folderTitle = document.querySelector('.acp-page-heading h1');
          const cover = document.querySelector('.acp-folder-albums .project-card__cover-image');
          return {
            titleLines: Math.round(node.getBoundingClientRect().height / (parseFloat(css.lineHeight) || parseFloat(css.fontSize) * 1.2)),
            titleClipped: node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1,
            documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            visiblePathLabels: labels.filter(item => {
              const bounds = item.getBoundingClientRect(), trail = item.closest('nav').getBoundingClientRect();
              return bounds.width && bounds.left >= trail.left - 1 && bounds.right <= trail.right + 1;
            }).map(item => item.innerText),
            titleWidth: Math.round(node.getBoundingClientRect().width),
            ...(cover && { firstCardY: Math.round(cover.closest('article').getBoundingClientRect().top),
              firstCoverY: Math.round(cover.getBoundingClientRect().top),
              currentNameOccurrences: Number(folderTitle.textContent.includes(currentName)) + labels.filter(label => label.textContent === currentName).length,
              albumCountOccurrences: document.querySelectorAll('.acp-page-heading h1 > span, .acp-folder-albums > .acp-section-heading small').length }),
          };
        }, folderNames.at(-1));
        await snapshot('folder');
        const more = page.getByRole('button', { name: `${style === 'glass' ? '更多操作' : '文件操作'} ${longName}`, exact: true });
        const triggerOpacity = await more.evaluate(node => Number(getComputedStyle(node).opacity));
        if (phase === 'after' && width < 800) {
          await more.scrollIntoViewIfNeeded();
          const box = await more.boundingBox();
          assert.ok(box.width >= 44 && box.height >= 44);
          const edges = await more.evaluate(button => {
            const { left, right, top, bottom, width, height } = button.getBoundingClientRect();
            const x = left + width / 2, y = top + height / 2;
            return [[left + 2, y], [right - 2, y], [x, top + 2], [x, bottom - 2]]
              .map(([px, py]) => button.contains(document.elementFromPoint(px, py)));
          });
          assert.deepEqual(edges, [true, true, true, true], 'all four edges open the album menu');
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 2);
        } else await activate(more);
        const menu = page.getByRole('menu');
        await menu.waitFor();
        assert.equal(await menu.getByRole('menuitem', { name: '移动到…', exact: true }).count(), 1);
        assert.equal(await menu.getByRole('menuitem', { name: '整理到文件夹', exact: true }).count(), 0);
        assert.equal(await menu.getByRole('menuitem', { name: '删除相册' }).count(), 1);
        await snapshot('menu');
        summary.menu = await more.evaluate(button => {
          const trigger = button.getBoundingClientRect(), menu = document.querySelector('[role=menu]');
          const bounds = menu.getBoundingClientRect();
          return { width: Math.round(trigger.width), height: Math.round(trigger.height), withinViewport:
            bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight,
          focused: menu.contains(document.activeElement) };
        });
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        summary.menu.restoredFocus = await more.evaluate(node => node === document.activeElement);
        summary.menu.idleOpacity = triggerOpacity;

        const searchInput = page.getByRole('textbox', { name: /文件夹内智能检索/ }).last();
        await searchInput.fill('校史主题展览');
        await searchInput.press('Enter');
        const match = page.locator('.scoped-search-resources button').filter({ hasText: longName });
        await match.waitFor();
        await page.locator('.scoped-search[aria-busy="false"]').waitFor();
        await snapshot('search');
        summary.search = await match.evaluate(node => {
          const name = node.querySelector('strong, span');
          return { titleClipped: name.scrollWidth > name.clientWidth + 1 || name.scrollHeight > name.clientHeight + 1,
            height: Math.round(node.getBoundingClientRect().height) };
        });
        await activate(match);
        await page.waitForURL(url => url.searchParams.get('projectId') === '1');
        assert.ok(searches.includes('folder-5'), 'The photo search must retain the current folder scope');
        if (phase === 'after') {
          assert.equal(summary.folder.documentOverflow, 0);
          assert.equal(summary.folder.titleClipped, false, 'The title must show the distinguishing suffix');
          assert.deepEqual(summary.folder.visiblePathLabels, ['小组空间', ...(style === 'glass' ? folderNames.slice(0, -1) : folderNames)]);
          if (style === 'glass') {
            assert.equal(summary.folder.currentNameOccurrences, 1);
            assert.equal(summary.folder.albumCountOccurrences, 1);
            if (width === 320) assert.ok(summary.folder.firstCoverY <= 294, 'The first cover should move up by at least 40 px');
          }
          assert.equal(summary.search.titleClipped, false);
          assert.ok(summary.menu.withinViewport && summary.menu.focused && summary.menu.restoredFocus);
          assert.equal(summary.menu.idleOpacity, 1);
          assert.ok(summary.menu.width >= (width < 800 ? 44 : 36) && summary.menu.height >= (width < 800 ? 44 : 36));
          await enterDeepFolder();
          const trail = page.getByRole('navigation', { name: /当前位置/ });
          if (style === 'classic') assert.equal(await trail.locator('[aria-current="location"]').innerText(), folderNames.at(-1));
          else assert.match(await page.locator('.acp-page-heading h1').innerText(), new RegExp(folderNames.at(-1)));
          await trail.getByRole('button', { name: folderNames[2], exact: true }).press('Enter');
          await page.waitForURL(url => url.searchParams.get('folder') === 'folder-3');
          await searchInput.fill(folderNames[4]);
          await searchInput.press('Enter');
          const folderMatch = page.locator('.scoped-search-resources').getByRole('button', { name: folderNames[4], exact: true });
          assert.match(await folderMatch.innerText(), /文件夹 · 大型活动现场摄影与采访/);
          await activate(folderMatch);
          await page.waitForURL(url => url.searchParams.get('folder') === 'folder-5' && !url.searchParams.has('q'));
          await waitForCurrentColumn();
          await more.press('ArrowDown');
          await menu.waitFor();
          assert.equal(await more.getAttribute('aria-expanded'), 'true');
          const focus = await menu.locator('[role^="menuitem"]').first().evaluate(node => ({
            first: node === document.activeElement,
            active: document.activeElement?.outerHTML.slice(0, 160),
          }));
          assert.ok(focus.first, JSON.stringify({ style, width, focus }));
          await page.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });
          assert.ok(await more.evaluate(node => node === document.activeElement && (
            getComputedStyle(node).outlineStyle !== 'none' || getComputedStyle(node).boxShadow !== 'none'
          )));
          await more.press('ArrowDown');
          await menu.waitFor();
          await page.keyboard.press('Tab');
          await menu.waitFor({ state: 'hidden' });
          assert.ok(await page.evaluate(() => document.activeElement !== document.body));

          if (style === 'classic') {
            await activate(page.getByRole('button', { name: `预览相册 ${longName}`, exact: true }));
            await page.getByRole('complementary', { name: '选中相册预览' }).waitFor();
            await activate(page.getByRole('button', { name: '打开相册', exact: true }));
          } else {
            await activate(page.getByRole('button', { name: `进入相册 ${longName}`, exact: true }));
          }
          await page.waitForURL(url => url.searchParams.get('projectId') === '1');

          canOrganize = false;
          await enterDeepFolder();
          await activate(more);
          await menu.waitFor();
          assert.equal(await menu.getByRole('menuitem', { name: /删除相册|编辑相册|移动到…|整理到文件夹/ }).count(), 0);
          assert.equal(await menu.getByRole('menuitemcheckbox').count(), 1, 'Personal pin actions stay available');
          await page.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });
          summary.checked = { ancestorKeyboardNavigation: true, menuKeyboardNavigation: true,
            albumAndFolderSearchEntry: true, directAlbumEntry: true, readOnlyMenu: true };
        }
        state.isWriting = true;
        state.groups = state.groups.map(group => group.name === '媒体资料' ? { ...group, createdBy: 8, canEdit: false } : group);
        canOrganize = true;
        const home = async () => { await page.goto(base); await page.locator('.album-desktop .acp-content').waitFor(); };
        if (phase === 'after') {
          await home();
          const folder = folderNames[0];
          const trigger = page.getByRole('button', { name: `${style === 'glass' ? '更多操作' : '文件操作'} ${folder}`, exact: true });
          if (style === 'classic' && width === 1440) {
            const row = page.getByRole('button', { name: `浏览文件夹 ${folder}`, exact: true });
            await row.click({ button: 'right' });
            await page.getByRole('menu', { name: `${folder}操作`, exact: true }).waitFor();
            await page.keyboard.press('Escape');
            await menu.waitFor({ state: 'hidden' });
            assert.ok(await row.evaluate(node => node === document.activeElement));
          }
          await activate(trigger);
          await activate(menu.getByRole('menuitemcheckbox', { name: style === 'glass' ? `置顶 ${folder}` : '加入我的置顶', exact: true }));
          const pinned = page.getByRole('button', { name: `${style === 'glass' ? '更多置顶操作' : '置顶操作'} ${folder}`, exact: true });
          await activate(pinned);
          await activate(menu.getByRole(style === 'glass' ? 'menuitem' : 'menuitemcheckbox', { name: '取消置顶', exact: true }));
          await pinned.waitFor({ state: 'detached' });
          summary.directUnpin = true;
        }
        summary.writes = await checkWriting({ page, home, activate, snapshot, style, state });
        if (phase === 'after') {
          canOrganize = false;
          await home();
          await activate(page.getByRole('button', { name: '查看共享', exact: true }));
          const receivedTab = page.getByRole('tab', { name: /分享给我的/ });
          const sentTab = page.getByRole('tab', { name: /我分享的/ });
          await receivedTab.waitFor();
          await receivedTab.press('ArrowRight');
          assert.equal(await sentTab.getAttribute('aria-selected'), 'true');
          assert.ok(await sentTab.evaluate(node => node === document.activeElement));
          await sentTab.press('Home');
          assert.equal(await receivedTab.getAttribute('aria-selected'), 'true');
          await activate(page.getByRole('button', { name: `更多操作 ${sharedAlbum.name}`, exact: true }));
          await menu.waitFor();
          assert.equal(await menu.getByRole('menuitem', { name: /添加到小组空间|更改位置/ }).count(), 0);
          await page.keyboard.press('Escape');
          await page.getByRole('button', { name: `打开相册 ${sharedAlbum.name}`, exact: true }).waitFor();
          summary.writes.readOnlyCanOpen = true;
        }
        assert.deepEqual(errors, []);
        assert.deepEqual(unexpected, []);
        results.push(summary);
        console.log(JSON.stringify(summary));
      } finally { await context.close(); }
    }
    await fs.writeFile(path.join(artifacts, `${artifactPrefix}-${phase}-metrics.json`), JSON.stringify(results, null, 2) + '\n');
  } finally {
    await close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
