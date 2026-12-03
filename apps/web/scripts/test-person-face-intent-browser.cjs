const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');

const fromServer = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = process.env.PLAYWRIGHT_MODULE ? require(process.env.PLAYWRIGHT_MODULE) : fromServer('playwright');
const dist = path.resolve(process.env.MAMAGE_TEST_DIST || path.join(__dirname, '../dist'));
const screenshots = process.env.MAMAGE_FACE_INTENT_SCREENSHOTS;
const baseline = process.env.MAMAGE_FACE_INTENT_BASELINE === '1';
const name = '林岚';
const album = '秋季交流会';

// Illustrations share geometry and colors, with small differences in hair, frames and outfit.
function portrait(variant) {
  const skin = ['#efbb9e', '#e8b194', '#eec0a3'][variant % 3];
  const shirt = ['#315863', '#677451', '#48536b', '#7c505f'][variant % 4];
  return `<path d="M45 195Q51 158 93 153L105 148H126L145 155Q188 161 194 195Z" fill="${shirt}"/>
    <path d="M104 124h23v33q-12 15-25 0z" fill="#c9886d"/>
    <path d="M78 83q-9-9-9 4t13 17m73-21q9-9 9 4t-13 17" fill="${skin}"/>
    <path d="M78 62Q95 47 144 61L153 84Q154 132 119 142Q82 138 77 94Z" fill="${skin}"/>
    <path d="M77 95Q65 71 76 55Q79 35 115 36Q148 37 158 59Q164 72 153 92L145 72Q120 78 ${variant % 2 ? '90 57' : '94 61'}Q83 65 77 95" fill="#283435"/>
    <path d="M81 63q14-22 43-20m-33 18q22-16 58-6" fill="none" stroke="#415052" stroke-width="3"/>
    <path d="M87 83q8-5 17 0m22 0q8-5 16 0" fill="none" stroke="#5f463e" stroke-width="2.5"/>
    <ellipse cx="97" cy="92" rx="3" ry="3.5" fill="#302a2a"/><ellipse cx="134" cy="92" rx="3" ry="3.5" fill="#302a2a"/>
    ${variant % 3 === 1 ? '<path d="M83 88h25v12H83zm42 0h23v12h-23zm-17 4h17" fill="none" stroke="#354752" stroke-width="2"/>' : ''}
    <path d="M116 92l-4 15q4 2 8 0m-15 12q12 7 23-1" fill="none" stroke="#a26a59" stroke-width="2.5" stroke-linecap="round"/>`;
}

const mood = ['#c6d6cf', '#d7d4be', '#ced2df', '#d9c3ba', '#b9ced0', '#d4c9b6'];
function imageSvg(index, crop) {
  const fog = mood[index % mood.length];
  if (crop) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="49 26 134 134" width="192" height="192">
    <path fill="${fog}" d="M0 0h260v195H0z"/><path d="M63 145V28h135M61 104H184" fill="none" stroke="#ffffff" opacity=".25" stroke-width="7"/>
    ${portrait(index % 4 === 2 ? 1 : index % 4)}</svg>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">
    <path fill="${fog}" d="M0 0h640v400H0z"/><path fill="#f4f0dd" opacity=".6" d="M33 41h574v207H33z"/>
    <path d="M160 42v200m160-200v200m160-200v200M34 135h572" stroke="${fog}" stroke-width="8"/>
    <path d="M0 306q172-31 640-12v106H0z" fill="#8b887c"/>
    <g transform="translate(13 127) scale(1.14)">${portrait(3)}</g>
    <g transform="translate(440 113) scale(1.05)">${portrait(2)}</g>
    <g transform="translate(146 51) scale(1.5)">${portrait(index % 4 === 2 ? 1 : index % 4)}</g>
    <path d="M0 347q338 28 640-10v63H0z" fill="#687c73"/><path d="M0 350q319 31 640-10" stroke="#ede8d3" stroke-width="5" fill="none"/></svg>`;
}

const region = {left: .342, top: .24, width: .32, height: .51};
const faceRows = Array.from({length: 52}, (_, index) => ({
  faceId: String(101 + index), photoId: String(1000 + index), projectId: 9, projectName: album,
  photoTitle: ['开场合照', '展板前', '入场签到', '讨论环节'][index] || `活动照片 ${index + 1}`,
  status: index === 2 ? 'detected' : 'assigned',
  avatarDataUrl: index === 3 ? null : `/fixture/crop-${index}.svg`,
  thumbUrl: `/fixture/photo-${index}.svg`, thumbnailRegion: index === 3 ? null : region
}));
const photos = faceRows.slice(0, 6).map((face, index) => ({
  id: face.photoId, photoId: face.photoId, projectId: 9, projectName: album, title: face.photoTitle,
  url: face.thumbUrl, thumbUrl: face.thumbUrl, width: 640, height: 400,
  ...(index === 0 && { faces: [{ id: 101, faceId: 101, personId: 1, personName: name, photoId: 1000, faceNo: 1,
    left: region.left, top: region.top, width: region.width, height: region.height, unit: 'ratio', imageWidth: 640, imageHeight: 400 }] })
}));
const server = http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://fixture.local').pathname;
    const visual = pathname.match(/^\/fixture\/(crop|photo)-(\d+)\.svg$/);
    if (visual) {
      res.setHeader('Content-Type', 'image/svg+xml');
      res.end(imageSvg(Number(visual[2]), visual[1] === 'crop'));
      return;
    }
    if (pathname.startsWith('/api/')) { res.writeHead(404).end(); return; }
    const file = path.join(dist, pathname === '/' ? 'index.html' : pathname);
    const mime = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(await fs.readFile(file));
  } catch {
    res.writeHead(404).end();
  }
});

async function openProfile(browser, url, width, role = 'maintainer') {
  const page = await browser.newPage({viewport: {width, height: width < 700 ? 844 : 900}, reducedMotion: 'reduce',
    ...(width < 700 && {hasTouch: true, isMobile: true})});
  page.setDefaultTimeout(9000);
  const log = { reads: [], previews: [], writes: [], errors: [] };
  const state = { removed: new Set(), failWrite: false };
  const profile = () => ({person: {personId: '1', name}, avatarFaceId: '101', relatedPhotos: photos,
    total: faceRows.length - state.removed.size, page: 1, hasMore: false});
  page.on('pageerror', error => log.errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'fixture-face-review');
    localStorage.setItem('mamage-entry-pref', 'public');
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  await page.route(`${url}/api/**`, async route => {
    const request = route.request();
    const endpoint = new URL(request.url());
    const {pathname} = endpoint;
    const remaining = faceRows.filter(face => !state.removed.has(face.faceId));
    let body = {}, status = 200;
    if (pathname === '/api/users/me') body = {id: 999, name: '人工核对场景', role: role === 'maintainer' ? 'superadmin' : 'viewer',
      permissions: ['photos.view', 'faces.view', ...(role === 'maintainer' ? ['faces.label', 'faces.merge'] : [])]};
    else if (pathname === '/api/workspaces') body = {enabled: false, units: []};
    else if (pathname === '/api/projects/9') body = {id: 9, projectName: album, images: photos, photos, photoCount: photos.length};
    else if (pathname === '/api/photos/1000') body = photos[0];
    else if (pathname === '/api/photos/1000/faces') body = {faces: photos[0].faces};
    else if (['/api/faces/101/person', '/api/persons/1'].includes(pathname)) {
      if (role === 'denied') { status = 403; body = {error: 'Access denied'}; }
      else body = profile();
    } else if (pathname === '/api/faces/101/avatar') body = {avatarDataUrl: '/fixture/crop-0.svg'};
    else if (pathname === '/api/persons/1/faces') {
      const number = Number(endpoint.searchParams.get('page'));
      const size = Number(endpoint.searchParams.get('pageSize'));
      log.reads.push(number);
      body = {faces: remaining.slice((number - 1) * size, number * size), total: remaining.length, hasMore: number * size < remaining.length};
    } else if (pathname === '/api/persons/1/split-preview') {
      const seeds = request.postDataJSON().seedFaceIds.map(String);
      log.previews.push(seeds);
      const sample = remaining.filter(face => seeds.includes(face.faceId) || Number(face.faceId) < 109);
      const move = face => seeds.includes(face.faceId) || face.faceId === '102';
      const undecided = face => ['103', '104'].includes(face.faceId) && !move(face);
      body = {stats: {totalFaces: sample.length, visibleTotal: remaining.length},
        moveFaces: sample.filter(move), keepFaces: sample.filter(face => !move(face) && !undecided(face)),
        undecidedFaces: sample.filter(undecided)};
    } else if (pathname === '/api/persons/1/split') {
      const payload = request.postDataJSON();
      log.writes.push(payload);
      if (state.failWrite) {
        state.failWrite = false;
        status = 503; body = {error: 'fixture write failure', message: '保存暂不可用，请重试'};
      } else {
        payload.moveFaceIds.forEach(id => state.removed.add(String(id)));
        body = {ok: true, movedFaces: payload.moveFaceIds.length, newPersonId: '4', original: profile()};
      }
    } else if (pathname === '/api/projects/import-status') body = {statuses: {}};
    else if (request.method() !== 'GET') {
      log.errors.push(`Unexpected request: ${request.method()} ${pathname}`);
      status = 400;
    }
    await route.fulfill({status, json: body});
  });
  await page.goto(`${url}/?projectId=9&photoId=1000`);
  await page.getByTitle('显示人脸框', {exact: true}).click();
  await page.locator('.viewer-face-box').filter({hasText: name}).click();
  const panel = page.locator('.person-sheet-modal');
  const button = label => panel.getByRole('button', {name: label, exact: true});
  const face = id => panel.locator(`[data-split-face="${id}"]`);
  return {page, panel, button, face, log, state};
}

async function captured(page, width, stage) {
  if (!screenshots) return;
  await fs.mkdir(screenshots, {recursive: true});
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map(img => img.complete ? null : img.decode().catch(() => {})));
  });
  await page.screenshot({animations: 'disabled',
    path: path.join(screenshots, `face-intent-${baseline ? 'before' : 'after'}-${width}-${stage}.png`)});
}

async function isInView(locator) {
  return locator.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const body = node.closest('.mamage-modal-body').getBoundingClientRect();
    return rect.top >= Math.max(0, body.top) && rect.bottom <= Math.min(innerHeight, body.bottom);
  });
}

async function checkEvidence(page, panel, face, title, pressed, width, stage) {
  const opener = panel.getByRole('button', {name: `查看来源照片：${title}`, exact: true});
  await opener.click();
  const evidence = page.locator('dialog:modal').filter({has: page.getByRole('heading', {name: title, exact: true})});
  await evidence.getByRole('img', {name: '来源照片', exact: true}).waitFor();
  if (title === '讨论环节') {
    await evidence.getByText('来源照片 · 无人脸位置').waitFor();
    assert.equal(await evidence.locator('.face-review-evidence-crop').count(), 0);
    assert.equal(await evidence.locator('.face-review-evidence-source span').count(), 0);
  } else {
    await evidence.getByText('人脸裁图').waitFor();
    assert.equal(await evidence.locator('.face-review-evidence-source span').count(), 1);
  }
  if (stage) await captured(page, width, stage);
  if (width >= 700) await page.keyboard.press('Escape');
  else await evidence.getByRole('button', {name: '返回核对', exact: true}).click();
  await evidence.waitFor({state: 'hidden'});
  assert.equal(await face.getAttribute('aria-pressed'), pressed);
  assert.equal(await opener.evaluate(node => document.activeElement === node), true);
}

async function runReview(browser, url, width) {
  const {page, panel, button, face, log, state} = await openProfile(browser, url, width);
  try {
    await button('拆分人物').waitFor();
    await captured(page, width, 'profile');
    await button('拆分人物').click();
    await face(101).waitFor();
    if (!baseline) {
      await checkEvidence(page, panel, face(101), '开场合照', 'false', width);
      assert.deepEqual(log.previews, []);
      assert.deepEqual(log.writes, []);
    }
    await face(101).click();
    await captured(page, width, 'select');
    const previewVisible = await isInView(button('智能拆分预览'));
    if (!baseline) assert(previewVisible, 'The primary action stays in view while browsing the first page');
    await button('智能拆分预览').click();
    await panel.getByText('拆分预览', {exact: true}).waitFor();
    assert.deepEqual(log.previews, [['101']]);
    assert.equal(await face(103).getAttribute('aria-pressed'), 'false');
    assert.equal(await face(104).getAttribute('aria-pressed'), 'false');
    const firstKept = await panel.locator('.person-split-group').last().locator('[data-split-face]').first().getAttribute('data-split-face');
    if (!baseline) {
      assert.equal(firstKept, '103', 'An undecided face leads the retained group');
      const [moved, retained] = await panel.locator('.person-split-group').evaluateAll(groups =>
        groups.map(group => ({x: group.offsetLeft, y: group.offsetTop})));
      assert.equal(moved.y, retained.y, 'The two groups start on the same row');
      assert(retained.x > moved.x);
    }
    await captured(page, width, 'preview');
    await button('确认拆分').click();
    const confirmation = panel.getByRole('alertdialog', {name: '确认拆分'});
    await confirmation.waitFor();
    const dangerActions = await confirmation.locator('.mamage-button-danger').count();
    if (!baseline) {
      assert.equal(dangerActions, 1);
      assert.equal(await confirmation.locator('.mamage-button-solid').count(), 1);
    }
    await captured(page, width, 'confirm');
    await button('返回检查').click();
    assert.equal(log.writes.length, 0);
    console.log(JSON.stringify({width, phase: baseline ? 'before' : 'after', previewVisible, firstKept, dangerActions}));
    if (baseline) return;

    assert.equal(await button('确认拆分').evaluate(node => document.activeElement === node), true);
    await checkEvidence(page, panel, face(103), '入场签到', 'false', width, 'evidence');
    await checkEvidence(page, panel, face(104), '讨论环节', 'false', width);
    assert.deepEqual(log.previews, [['101']], 'Looking at a photo does not regenerate the preview');
    assert.deepEqual(log.writes, []);
    await face(103).click();
    assert.equal(await face(103).getAttribute('aria-description'), '手动移入');
    await face(103).press('Space');
    assert.equal(await face(103).getAttribute('aria-pressed'), 'false');
    assert.equal(await face(103).getAttribute('aria-description'), '拿不准');
    await button('返回重选').click();
    assert.equal(await face(101).getAttribute('aria-pressed'), 'true');
    await panel.getByRole('button', {name: /加载更多/}).click();
    await face(150).click();
    assert.equal(await face(101).getAttribute('aria-pressed'), 'true');
    await panel.getByRole('status').filter({hasText: '已选 2 张'}).waitFor();
    await button('智能拆分预览').click();
    const newName = panel.getByPlaceholder('新人物姓名（可选，可稍后再改）');
    await newName.fill('陈远');
    await button('确认拆分').click();
    state.failWrite = true;
    await button('保存并继续核对').click();
    await panel.getByRole('alert').filter({hasText: '保存暂不可用，请重试'}).waitFor();
    assert.equal(await newName.inputValue(), '陈远');
    assert.equal(await button('确认拆分').evaluate(node => document.activeElement === node), true);
    assert.equal(await face(150).getAttribute('aria-pressed'), 'true');
    assert.equal(log.writes.length, 1);
    await button('确认拆分').click();
    await button('保存并继续核对').click();
    await face(151).waitFor();
    assert.equal(await face(151).evaluate(node => document.activeElement === node), true);
    assert.equal(await face(151).getAttribute('aria-pressed'), 'false');
    assert.equal(await face(150).count(), 0);
    await panel.getByRole('status').filter({hasText: '已选 0 张'}).waitFor();
    assert(await button('智能拆分预览').isDisabled());
    assert.deepEqual(log.previews, [['101'], ['101', '150']]);
    assert.deepEqual(log.writes[0], log.writes[1]);
    assert.deepEqual(log.writes[1].moveFaceIds, [101, 102, 150]);
    assert.deepEqual(log.writes[1].seedFaceIds, ['101', '150']);
    assert(!log.writes[1].keepFaceIds.includes('103'), 'An undecided face outside edits is not a confirmed reference');
    assert.deepEqual(log.reads, [1, 2, 1, 2]);
    await captured(page, width, 'continued');
    await face(151).press('Space');
    await button('智能拆分预览').click();
    assert.equal(await newName.inputValue(), '');
    await button('确认拆分').click();
    await button('确认并保存').click();
    await button('拆分人物').waitFor();
    assert.deepEqual(log.writes[2].moveFaceIds, [151]);
    assert.deepEqual(log.errors, []);
    console.log(JSON.stringify({width, evidenceOnly: true, undo: true, crossPage: true, writeRetry: true, continued: true, ordinarySave: true}));
  } finally { await page.close(); }
}

async function checkPermissions(browser, url, role) {
  const {page, panel, button, log} = await openProfile(browser, url, 390, role);
  try {
    if (role === 'viewer') {
      await panel.getByText('开场合照', {exact: true}).waitFor();
      await panel.getByText('你没有人物档案维护权限').waitFor();
    } else {
      await panel.getByText('暂无权限查看此人物').waitFor();
      assert.equal(await panel.getByText('开场合照', {exact: true}).count(), 0);
    }
    assert(await button('保存姓名').isDisabled());
    assert.equal(await button('拆分人物').count(), 0);
    assert.equal(await button('合并人物').count(), 0);
    assert.deepEqual(log.reads, []);
    assert.deepEqual(log.writes, []);
    assert.deepEqual(log.errors, []);
    console.log(JSON.stringify({role, writeControlsBlocked: true}));
  } finally { await page.close(); }
}

async function main() {
  await fs.access(path.join(dist, 'index.html'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH && {executablePath: process.env.CHROMIUM_PATH})});
    try {
      for (const width of [1440, 390]) await runReview(browser, url, width);
      for (const role of ['viewer', 'denied']) await checkPermissions(browser, url, role);
    } finally { await browser.close(); }
  } finally { server.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
