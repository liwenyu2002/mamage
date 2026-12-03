const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const [build, artifacts, phase = 'after'] = process.argv.slice(2);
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
  assert.ok(build && artifacts && ['before', 'after'].includes(phase),
    'Usage: node scripts/test-album-library-ux-browser.cjs BUILD_DIR ARTIFACT_DIR before|after');
  const dist = path.resolve(build);
  await fs.access(path.join(dist, 'index.html'));
  await fs.mkdir(artifacts, { recursive: true });
  const types = { '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://fixture').pathname;
    const image = pathname.match(/^\/fixture-cover\/([0-5])\.svg$/);
    if (image) {
      res.setHeader('Content-Type', types['.svg']);
      return res.end(cover(Number(image[1])));
    }
    const file = path.join(dist, pathname);
    const target = file.startsWith(dist + path.sep) && (await fs.stat(file).catch(() => null))?.isFile()
      ? file : path.join(dist, 'index.html');
    res.setHeader('Content-Type', types[path.extname(target)] || 'application/octet-stream');
    res.end(await fs.readFile(target));
  });
  const browser = await chromium.launch();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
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
        let userRevision = 1;
        let canOrganize = true;
        const actor = { id: 7, name: '校园媒体测试员', role: 'admin', activeUnitId: 1,
          permissions: ['projects.view', 'photos.view', 'projects.update', 'projects.delete'] };
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url()), p = url.pathname;
          if (url.origin !== base) return route.abort();
          if (!p.startsWith('/api/')) return route.continue();
          if (p === '/api/album-desktop/state' && req.method() === 'PUT') {
            if (req.postDataJSON()?.groups) unexpected.push('Folder structure write during browsing');
            return route.fulfill({ json: { workspaceRevision: 1, userRevision: ++userRevision } });
          }
          if (req.method() !== 'GET') { unexpected.push(`${req.method()} ${p}`); return route.abort(); }
          let data = {};
          if (p === '/api/users/me') data = canOrganize ? actor : { ...actor, role: 'user', permissions: actor.permissions.slice(0, 2) };
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '校园融媒体中心', role: canOrganize ? 'manager' : 'viewer' }] };
          else if (p === '/api/album-desktop') data = { albums: canOrganize ? albums : albums.map(album => ({ ...album, canEdit: false })),
            groups: canOrganize ? groups : groups.map(group => ({ ...group, canEdit: false })), sharedAlbums: [], sharedFolders: [],
            preferences: { pins: [], colors: {}, recentItems: [] }, workspaceRevision: 1, userRevision,
            scope: { userId: 7, organizationId: 2, unitId: 1 }, canOrganize, canDeleteFolders: canOrganize, sharingStatuses: {} };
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
          await page.screenshot({ path: path.join(artifacts, `album-library-${phase}-${style}-${width}-${name}.png`), animations: 'disabled' });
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
        summary.folder = await title.evaluate(node => {
          const css = getComputedStyle(node);
          const labels = [...document.querySelectorAll('nav[aria-label*="当前位置"] button, nav[aria-label*="当前位置"] .acp-path-current, .acp-column-path > span')];
          return {
            titleLines: Math.round(node.getBoundingClientRect().height / (parseFloat(css.lineHeight) || parseFloat(css.fontSize) * 1.2)),
            titleClipped: node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1,
            documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            visiblePathLabels: labels.filter(item => {
              const bounds = item.getBoundingClientRect(), trail = item.closest('nav').getBoundingClientRect();
              return bounds.width && bounds.left >= trail.left - 1 && bounds.right <= trail.right + 1;
            }).map(item => item.innerText),
            titleWidth: Math.round(node.getBoundingClientRect().width),
          };
        });
        await snapshot('folder');
        const more = page.getByRole('button', { name: `${style === 'glass' ? '更多操作' : '文件操作'} ${longName}`, exact: true });
        const triggerOpacity = await more.evaluate(node => Number(getComputedStyle(node).opacity));
        await activate(more);
        const menu = page.getByRole('menu');
        await menu.waitFor();
        assert.equal(await menu.getByRole('menuitem', { name: '整理到文件夹' }).count(), 1);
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
          assert.deepEqual(summary.folder.visiblePathLabels, ['小组空间', ...folderNames]);
          assert.equal(summary.search.titleClipped, false);
          assert.ok(summary.menu.withinViewport && summary.menu.focused && summary.menu.restoredFocus);
          assert.equal(summary.menu.idleOpacity, 1);
          assert.ok(summary.menu.width >= (width < 800 ? 44 : 36) && summary.menu.height >= (width < 800 ? 44 : 36));
          await enterDeepFolder();
          const trail = page.getByRole('navigation', { name: /当前位置/ });
          assert.equal(await trail.locator('[aria-current="location"]').innerText(), folderNames.at(-1));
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
          const focus = await menu.locator('button').first().evaluate(node => ({
            first: node === document.activeElement,
            active: document.activeElement?.outerHTML.slice(0, 160),
          }));
          assert.ok(focus.first, JSON.stringify({ style, width, focus }));
          await page.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });
          assert.ok(await more.evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle !== 'none'));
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
          assert.equal(await menu.getByRole('menuitem', { name: /删除相册|编辑相册|整理到文件夹/ }).count(), 0);
          assert.equal(await menu.getByRole('menuitemcheckbox').count(), 1, 'Personal pin actions stay available');
          await page.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });
          summary.checked = { ancestorKeyboardNavigation: true, menuKeyboardNavigation: true,
            albumAndFolderSearchEntry: true, directAlbumEntry: true, readOnlyMenu: true };
        }
        assert.deepEqual(errors, []);
        assert.deepEqual(unexpected, []);
        results.push(summary);
        console.log(JSON.stringify(summary));
      } finally { await context.close(); }
    }
    await fs.writeFile(path.join(artifacts, `album-library-${phase}-metrics.json`), JSON.stringify(results, null, 2) + '\n');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
