const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const JSZip = require('jszip');
const fs = require('node:fs/promises');
const root = path.resolve(__dirname, '..');
const origin = 'http://activity.test';
const reportUrl = 'https://news.example.org/post?id=123&source=资料+整理#正文';
const archiveQuery = '档案专属词';
const matchedMaterial = '来源：官网新闻 · 春季论坛报道\n' + reportUrl + '\n' + 'a'.repeat(160);
const material = '活动要点\n\n' + matchedMaterial;
const handoffVersion = 'c'.repeat(64);
const handoffParagraphs = ['主会场开场记录。', '记者选用的原文。', '主会场闭幕记录。'];
const handoffText = ['单篇总相册材料', reportUrl, '', '存档原文', ...handoffParagraphs].join('\n');


// Build the real application in memory. No local env, sign-in or backend is needed.
async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: path.join(root, 'src/index.jsx') } },
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(item => item.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><script type="module" src="/' + output.find(item => item.isEntry).fileName + '"></script>';
  return { html, files: new Map(output.map(item => ['/' + item.fileName, item])) };
}

async function setup(page, app, allowed, { video = false } = {}) {
  const errors = [], writes = [], deliveryReads = [], photoChecks = [];
  const deliveredPhoto = await sharp({ create: { width: 42, height: 26, channels: 3, background: '#6b625a' } }).jpeg().toBuffer();
  page.on('pageerror', error => errors.push(error.message));
  // Keep WebGL active without animating the glass on every pointer move in software Chromium.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(process.env.CI ? 15000 : 6000);
  // Simulate the presence of a session without reading or persisting one.
  await page.addInitScript(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      return key === 'mamage_jwt_token' ? true : read.call(this, key);
    };
  });
  const actor = { id: 7, name: '编辑', activeUnitId: 11,
    permissions: ['photos.view', 'projects.view', ...(allowed ? ['ai.generate'] : [])] };
  const event = { id: 24, name: '春季论坛', date: '2026-03-21', linkedCount: 1, albums: [
    { projectId: 71, title: '会务相册', sectionId: null, sectionName: null },
    { projectId: 72, title: '融媒体相册', sectionId: 8, sectionName: '圆桌交流' },
  ] };
  const calls = [], units = [], videoChecks = [], handoffChecks = [], photoReads = [];
  const videoReport = {
    text: '已确认的春季圆桌记录。', title: '春季论坛报道', url: reportUrl, hasOriginal: true, version: 'a'.repeat(64),
  };
  const revisedReport = { ...videoReport, text: '复核后的春季圆桌记录。', version: 'b'.repeat(64) };
  const old = Promise.withResolvers();
  let revokedAlbum = false, revokedPhoto = false;
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (p === '/api/photos/station-items' && req.method() === 'POST') {
      const { photoIds, projection } = req.postDataJSON();
      photoReads.push(photoIds);
      if (projection) photoChecks.push({ photoIds, projection });
      units.push(req.headers()['x-mamage-unit-id']);
      return route.fulfill({ json: { items: photoIds.toReversed().flatMap(id => id === 104 || (id === 106 && revokedPhoto) ? [] : [{
        id, projectId: id === 106 ? 71 : id === 105 ? 72 : 73, originalFilename: '主会场原片-' + id,
        url: projection === 'editor' ? '/api/image/fixture-' + id + '.jpg?ma=editor' : '/original-' + id + '.jpg',
        thumbUrl: '/thumb-' + id + '.jpg',
      }]) } });
    }
    if (p === '/api/photos/delivery-sources' && req.method() === 'POST') {
      const { photoIds } = req.postDataJSON();
      deliveryReads.push(photoIds);
      units.push(req.headers()['x-mamage-unit-id']);
      return route.fulfill({ json: { items: photoIds.map(id => ({
        id, url: '/api/image/fixture-' + id + '.jpg?ma=delivery&original=1',
      })) } });
    }
    if (/^\/api\/image\/fixture-\d+\.jpg$/.test(p)) return route.fulfill({ contentType: 'image/jpeg', body: deliveredPhoto });
    if (req.method() !== 'GET') writes.push(p);
    if (/^\/thumb-\d+\.jpg$/.test(p)) return route.fulfill({
      contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"/>',
    });
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(p);
    if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (p.startsWith('/api/activity-assets/')) {
      const q = url.searchParams.get('q');
      calls.push([p.slice('/api/activity-assets'.length), q]);
      units.push(req.headers()['x-mamage-unit-id']);
      if (q === '旧查询') await old.promise;
      if (q === '出错') return route.fulfill({ status: 400, json: { error: 'invalid', message: '查询暂不可用' } });
      if (q === '无匹配') return route.fulfill({ json: { events: [] } });
      if (p.endsWith('/search') && url.searchParams.get('preview') === '1') {
        const report = { id: 33, title: q === '旧查询' ? '过期结果' : '春季论坛报道', url: reportUrl, channel: '官网新闻',
          publishedAt: '2026-03-22', excerpt: q === archiveQuery ? '正文提及' + archiveQuery : '3 月 21 日举办春季论坛报道中提及的圆桌交流。' };
        return route.fulfill({ json: { events: [
          { ...event, id: 27, name: '主会场', albums: [{ projectId: 73, title: '总相册' }], reports: [{ ...report, id: 37 }] },
          { ...event, name: '春季论坛报道', reports: [report] },
          ...(q === archiveQuery ? [{ id: 29, name: '无有效绑定的活动', albums: [], reports: [{ ...report, id: 39 }] }] : []),
        ] } });
      }
      if (p.endsWith('/albums/71/articles/33')) return route.fulfill({ json: {
        blocks: [{ type: 'paragraph', text: '已确认的春季圆桌记录' }] } });
      if (p.endsWith('/albums/72/articles/33')) return revokedAlbum
        ? route.fulfill({ status: 404, json: { code: 'ACTIVITY_NOT_FOUND', message: '该报道已不可用' } })
        : route.fulfill({ json: { blocks: [{ type: 'paragraph', text: '融媒体相册正文：' + archiveQuery },
          ...Array.from({ length: 60 }, (_, i) => ({ type: 'paragraph', text: '圆桌交流段落 ' + i }))] } });
      if (p.endsWith('/albums/73/articles/37')) return route.fulfill({ json: {
        blocks: [{ type: 'paragraph', text: '已确认的总相册记录' }] } });
      if (p.endsWith('/search')) return route.fulfill({ json: { events: [{ ...event, reports: [
        { title: q === '旧查询' ? '过期结果' : '春季论坛报道', url: reportUrl, channel: '官网新闻' },
      ] }] } });
      if (p.endsWith('/events') && q) return route.fulfill({ json: { events: [{ ...event, id: 26, name: q }] } });
      if (p.endsWith('/events')) return route.fulfill({ json: { events: [event,
        { ...event, id: 25, date: null, name: '秋季论坛', linkedCount: 0 }] } });
      if (/\/albums\/(71|72)\/article-photos$/.test(p) && url.search === '?cached=1&assetId=33') {
        if (p.includes('/72/') && revokedAlbum) return route.fulfill({
          status: 403, json: { error: 'MATCH_FORBIDDEN', message: '本册照片权限已撤回' },
        });
        return route.fulfill({ json: { matches: [{ id: 33, state: 'ready', photoIds: [106] }] } });
      }
      if (p.endsWith('/albums/73/article-photos') && url.searchParams.get('cached') === '1' &&
          url.searchParams.get('assetId') === '37') {
        handoffChecks.push('matches');
        return route.fulfill({ json: { matches: [{ id: 37, state: 'ready', photoIds: [102, 101, 103, 104, 105] }] } });
      }
      if (p.endsWith('/events/27/material') && url.searchParams.get('assetId') === '37' &&
          url.searchParams.get('versioned') === '1') {
        const version = url.searchParams.get('ifVersion');
        handoffChecks.push(version);
        return route.fulfill({ json: version === handoffVersion ? { unchanged: true }
          : { text: handoffText, title: '春季论坛报道', url: reportUrl, hasOriginal: true, version: handoffVersion } });
      }
      if (video && p.endsWith('/events/24')) return route.fulfill({ json: event });
      if (video && p.endsWith('/events/24/material')) {
        if (url.searchParams.get('assetId') !== '33' || url.searchParams.get('versioned') !== '1') {
          errors.push('视频选段未读取选中报道的版本');
        }
        const checkedVersion = url.searchParams.get('ifVersion');
        if (!checkedVersion) return route.fulfill({ json: videoReport });
        videoChecks.push(checkedVersion);
        if (videoChecks.length === 1) return route.fulfill({
          status: 404, json: { code: 'ACTIVITY_NOT_FOUND', message: '找不到对应报道' },
        });
        return route.fulfill({ json: checkedVersion === revisedReport.version ? { unchanged: true } : revisedReport });
      }
      if (p.endsWith('/events/24/material')) {
        if (url.searchParams.has('assetId')) {
          if (url.searchParams.get('assetId') !== '33') errors.push('取用了错误的文章');
          return route.fulfill({ json: { text: '单篇圆桌记录', title: '春季论坛报道', url: reportUrl,
            hasOriginal: true, version: handoffVersion } });
        }
        const sources = [{ id: 33, title: '春季论坛报道', url: reportUrl }];
        if (url.searchParams.has('catalog')) return route.fulfill({ json: { sources } });
        const version = handoffVersion;
        if (url.searchParams.get('attribute') === '1') {
          Object.assign(sources[0], { start: material.indexOf(matchedMaterial), end: material.length, version });
        }
        return route.fulfill({ json: { text: material, sources, version } });
      }
      if (p.endsWith('/events/26/material')) return route.fulfill({ json: { text: '' } });
      errors.push('未预期的调用 ' + p);
    }
    if (p === '/api/users/me') return route.fulfill({ json: actor });
    if (p === '/api/workspaces') return route.fulfill({ json: { enabled: true, activeUnitId: 11, units: [{ id: 11, name: '测试组' }] } });
    if (p === '/api/album-desktop') return route.fulfill({ json: { albums: [], groups: [], preferences: { pins: [], recentItems: [], colors: {}, dismissed: [] },
      scope: { userId: 7, organizationId: 2, unitId: 11 } } });
    if (p === '/api/projects/72') return route.fulfill({ json: { id: 72, name: '融媒体相册', images: [], timelineSections: [
      { id: 2, name: '签到', sectionTime: '2026-07-08 09:00' }, { id: 8, name: '圆桌交流' },
      ...Array.from({ length: 10 }, (_, index) => ({ id: 10 + index, name: '交流环节' + index })),
    ] } });
    return route.fulfill({ json: { list: [], total: 0 } });
  });
  return { calls, videoChecks, videoReport, revisedReport, handoffChecks, photoReads, photoChecks, deliveryReads, deliveredPhoto, finishOld: old.resolve,
    revokeAlbum: () => { revokedAlbum = true; }, revokePhoto: () => { revokedPhoto = true; }, verify() {
    assert.deepEqual(errors, []);
    assert.ok(units.every(unit => unit === '11'), '活动资料请求应绑定当前空间');
    assert.deepEqual(writes, [], '查找、预览与追加均不得提交写稿任务');
  } };
}

const button = (page, name) => page.getByRole('button', { name, exact: true });
async function checkWidth(dialog) {
  assert.ok(await dialog.evaluate(el => [el, ...el.querySelectorAll('.mamage-modal-body, .mamage-modal-footer')]
    .every(item => item.scrollWidth <= item.clientWidth)), '活动资料不应横向溢出');
}

async function verifySearch(page, allowed, { calls, finishOld }) {
  await page.goto(origin + '/?q=' + encodeURIComponent('春季论坛报道'));
  const resultHeader = page.locator('.app-search-page__header');
  await resultHeader.waitFor();
  const resultLookup = button(resultHeader, '按报道找相册');
  assert.equal(await resultLookup.count(), allowed ? 1 : 0);
  const inline = page.getByRole('region', { name: '相关报道' });
  if (allowed) {
    const read = button(inline, '春季论坛报道').first();
    await read.waitFor();
    assert.equal(await button(inline, '春季论坛报道').count(), 1);
    assert.equal(await inline.locator('.related-reports__albums button').first().innerText(), '会务相册');
    assert.equal(await button(inline, '总相册').count(), 0);
    await button(inline, '展开更多').click();
    assert.equal(await button(inline, '春季论坛报道').count(), 2);
    assert.equal(await button(inline, '总相册').count(), 1);
    await button(inline, '收起').click();
    assert.equal(await button(inline, '春季论坛报道').count(), 1);
    assert.equal(await inline.getByRole('button', { name: /融媒体相册.*圆桌交流/ }).count(), 1);
    assert.equal(await inline.locator('mark').first().innerText(), '春季论坛报道');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(calls, [['/search', '春季论坛报道']]);
    await read.click();
    const reader = page.getByRole('dialog');
    await reader.getByText('已确认的春季圆桌记录').waitFor();
    await checkWidth(reader);
    assert.equal(await button(reader, '用于写稿').count(), 1);
    await page.keyboard.press('Escape');
    await reader.waitFor({ state: 'detached' });
    calls.length = 0;
    await resultLookup.click();
    await page.getByRole('dialog', { name: '按报道找相册' }).getByRole('link', { name: '春季论坛报道' }).first().waitFor();
    assert.deepEqual(calls, [['/search', '春季论坛报道']]);
    await page.keyboard.press('Escape');
    calls.length = 0;
  } else {
    assert.equal(await inline.count(), 0);
    assert.deepEqual(calls, [], '未授权的普通检索不访问活动资料');
  }
  await page.goto(origin);
  await page.locator('.album-desktop').waitFor();
  const header = page.getByRole('search').getByRole('textbox');
  await header.fill(reportUrl);
  const entry = button(page, '按报道找相册');
  if (!allowed) {
    await button(page, '当前小组').waitFor();
    assert.equal(await entry.count(), 0);
    await page.goto(origin + '/function/news');
    await page.waitForURL(origin + '/');
    await page.locator('.album-desktop').waitFor();
    assert.equal(await button(page, '取用活动资料').count(), 0);
    assert.deepEqual(calls, []);
    return;
  }
  if (page.viewportSize().width === 320) await entry.tap();
  else await entry.click();
  const dialog = page.getByRole('dialog', { name: '按报道找相册' });
  const input = dialog.getByRole('textbox');
  const link = dialog.getByRole('link', { name: '春季论坛报道' }).first();
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), reportUrl);
  assert.deepEqual(calls, [['/search', reportUrl]]);
  assert.match(await dialog.innerText(), /官网新闻/);
  assert.match(await dialog.innerText(), /整册/);
  assert.match(await dialog.innerText(), /圆桌交流/);
  await input.fill('   ');
  assert.equal(await button(dialog, '搜索').isDisabled(), true);
  assert.equal(await link.count(), 0);
  for (const q of ['出错', '无匹配', '旧查询', '主讲人']) {
    const requested = page.waitForRequest(req => new URL(req.url()).searchParams.get('q') === q);
    await input.fill(q);
    await input.press('Enter');
    if (q === '出错') await dialog.getByRole('alert').getByText('查询暂不可用').waitFor();
    if (q === '无匹配') await dialog.getByText(/未找到/).waitFor();
    await requested;
  }
  await link.waitFor();
  finishOld();
  await page.waitForFunction(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))));
  assert.equal(await link.count(), 1);
  assert.equal(await dialog.getByRole('link', { name: '过期结果' }).count(), 0);
  assert.deepEqual(calls.map(call => call[1]), [reportUrl, '出错', '无匹配', '旧查询', '主讲人']);
  await checkWidth(dialog);
  await dialog.getByRole('button', { name: /融媒体相册.*圆桌交流/ }).click();
  await page.waitForURL(url => url.searchParams.get('projectId') === '72' && !url.searchParams.has('q'));
  await page.locator('.mamage-project-title-text').filter({ hasText: '融媒体相册' }).first().waitFor();
  await page.locator('section.detail-timeline-section:focus').filter({ hasText: '圆桌交流' }).waitFor();
  assert.equal(await dialog.count(), 0);

  const rail = page.getByRole('navigation', { name: '时间轴快速导航' });
  const url = page.url();
  await rail.getByText('07/08 09:00').waitFor();
  await button(rail, '展开完整时间轴').click();
  const target = rail.getByRole('link').filter({ hasText: '交流环节1' });
  await target.click();
  const section = page.locator('section.detail-timeline-section:focus').filter({ hasText: '交流环节1' });
  await section.waitFor();
  assert.equal(await target.getAttribute('aria-current'), 'location');
  assert.equal(page.url(), url, '相册内跳转不应新建历史条目');
  assert.ok(await section.evaluate(el =>
    Math.abs(el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).scrollMarginTop)) < 2),
  '目标环节应刚好位于吸顶导航下方');
  if (page.viewportSize().width <= 768) await button(rail, '展开完整时间轴').waitFor();
  else await button(rail, '收起时间轴').click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function verifyReportLookup(page, { calls, revokeAlbum, handoffChecks, photoReads, photoChecks, deliveryReads, deliveredPhoto }) {
  calls.length = 0;
  const original = '未提交的采访草稿';
  const field = page.getByRole('textbox', { name: '采访记录', exact: true });
  await page.goto(origin + '/function/news');
  await field.fill(original);
  await page.waitForFunction(value => Object.values(localStorage).some(item => item.includes(value)), original);

  await page.goto(origin + '/?q=' + encodeURIComponent('起始查询'));
  await button(page.locator('.app-search-page__header'), '按报道找相册').click();
  const lookup = page.getByRole('dialog', { name: '按报道找相册' });
  const input = lookup.getByRole('textbox');
  await input.fill(archiveQuery);
  await input.press('Enter');
  await lookup.getByText('正文提及' + archiveQuery).first().waitFor();
  assert.equal(await lookup.getByRole('article').count(), 2);
  assert.equal(await lookup.getByRole('link', { name: '春季论坛报道' }).count(), 2);
  const copy = lookup.getByRole('article').filter({ has: button(page, '阅读正文：融媒体相册') });
  const read = button(copy, '阅读正文：融媒体相册');
  const reader = page.getByRole('dialog', { name: '春季论坛报道' });
  assert.equal(await copy.getByRole('link').getAttribute('href'), reportUrl);
  assert.equal(await copy.getByRole('button', { name: /融媒体相册.*圆桌交流/ }).count(), 1);
  assert.ok(calls.every(([path]) => path === '/search'), '搜索结果不应提前加载正文或材料');
  const searchCalls = calls.length;
  await read.click();
  await reader.getByText('融媒体相册正文：' + archiveQuery).waitFor();
  assert.equal(await lookup.count(), 0, '同一时间只展示一层对话框');
  await checkWidth(reader);
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), reportUrl);
  assert.deepEqual(calls.slice(searchCalls), [['/albums/72/articles/33', null]]);
  await page.keyboard.press('Escape');
  await lookup.waitFor();
  assert.equal(await input.inputValue(), archiveQuery);
  assert.ok(await read.evaluate(el => el === document.activeElement));
  assert.equal(calls.length, searchCalls + 1, '从阅读返回时保留结果，不重查');

  revokeAlbum();
  await read.click();
  await reader.getByRole('alert').getByText('正文暂时无法加载').waitFor();
  assert.equal(await button(reader, '用于写稿').count(), 0);
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).count(), 0);
  assert.deepEqual(calls.slice(searchCalls + 1), [['/albums/72/articles/33', null]], '撤权后不回退到其他相册');
  await button(reader, '关闭').click();

  await button(lookup, '阅读正文：总相册').click();
  await reader.getByText('已确认的总相册记录').waitFor();
  await reader.getByText('相册 · 总相册', { exact: true }).waitFor();
  await button(reader, '用于写稿').click();
  await page.waitForURL(origin + '/function/news');
  const preview = page.getByRole('dialog', { name: '预览活动资料' });
  await preview.getByText(handoffText, { exact: true }).waitFor();
  assert.equal(await field.inputValue(), original);
  assert.deepEqual(handoffChecks, [null]);

  await button(preview, '选段追加').click();
  const excerpt = page.getByRole('dialog', { name: '选择报道原文段落' });
  await excerpt.getByRole('checkbox', { name: handoffParagraphs[1], exact: true }).check();
  await button(excerpt, '确认选段').click();
  await excerpt.waitFor({ state: 'detached' });
  await button(preview, '同时选用本册匹配照片').click();
  const matches = preview.getByRole('region', { name: '本册匹配照片' });
  await matches.getByText('本册可用 3 张 · 已在写作材料 0 张 · 本次选用 0 张').waitFor();
  await matches.getByText(/匹配不代表已获刊用授权/).waitFor();
  await checkWidth(preview);
  assert.deepEqual(await matches.getByRole('listitem').allTextContents(), [
    '1. 主会场原片-102', '2. 主会场原片-101', '3. 主会场原片-103',
  ]);
  const selectAll = button(matches, '全选可用配图');
  assert.equal(await selectAll.count(), 1, '当前报道有多张本册可用配图时可一次勾选');
  await selectAll.click();
  await matches.getByText(/本次选用 3 张/).waitFor();
  await matches.getByRole('checkbox', { name: /主会场原片-103/ }).uncheck();
  await matches.getByText(/本次选用 2 张/).waitFor();
  assert.equal(await field.inputValue(), original, '确认追加前应保留原材料');
  await button(preview, '追加到写作材料').click();
  await preview.waitFor({ state: 'detached' });

  const expectedMaterial = [original, handoffParagraphs[1], reportUrl].join('\n\n');
  assert.equal(await field.inputValue(), expectedMaterial);
  assert.deepEqual(handoffChecks.slice(0, 2), [null, 'matches']);
  assert.deepEqual(handoffChecks.slice(2).sort(), [handoffVersion, 'matches'].sort());
  assert.deepEqual(photoReads, [[102, 101, 103, 104, 105], [102, 101]]);
  const readDraft = text => Object.values(localStorage).map(raw => {
    try { return JSON.parse(raw); } catch { return null; }
  }).find(draft => draft?.formValues?.sourceMaterial === text);
  await page.waitForFunction(readDraft, expectedMaterial);
  const saved = await page.evaluate(readDraft, expectedMaterial);
  assert.deepEqual(saved.selectedPhotos.map(photo => [Number(photo.id), photo.url]), [
    [102, '/api/image/fixture-102.jpg?ma=editor'], [101, '/api/image/fixture-101.jpg?ma=editor'],
  ]);
  assert.deepEqual(saved.formValues.activitySources, [{
    eventId: 27, assetId: 37, url: reportUrl, title: '春季论坛报道', version: handoffVersion, excerpts: [handoffParagraphs[1]],
  }]);

  await button(page, '直接编辑原文').click();
  const editor = page.locator('.news-edit-document');
  await editor.waitFor();
  await page.getByText('已选素材 2 张 · 正文 0 张图', { exact: true }).waitFor();
  assert.equal(await editor.locator('img').count(), 0);
  const exportWord = async () => {
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 6000 }),
      button(page, '导出 Word 文档').click(),
    ]);
    const archive = await JSZip.loadAsync(await fs.readFile(await download.path()));
    const xml = await archive.file('word/document.xml').async('string');
    assert.match(xml, new RegExp(handoffParagraphs[1]));
    const images = archive.file(/^word\/media\//);
    return { xml, images };
  };
  const before = await exportWord();
  assert.equal(before.images.length, 0);
  assert.doesNotMatch(before.xml, /<w:drawing>/);
  assert.deepEqual(deliveryReads, []);

  await editor.locator('[data-news-index="0"]').click();
  const handle = page.locator('[data-news-block-handle="0"]');
  if (page.viewportSize().width <= 390) await handle.tap();
  else { await handle.hover(); await handle.click(); }
  await button(page.getByRole('dialog', { name: '段落操作' }), '在下方插入图片').click();
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByText('本稿配图', { exact: true }).waitFor();
  assert.equal(await picker.getByRole('button', { name: /^选择照片/ }).count(), 2);
  assert.equal(await picker.getByRole('button', { name: /^选择照片/, pressed: true }).count(), 0);
  await button(picker, '选择照片 102').click();
  await button(picker, '使用所选照片').click();
  await picker.waitFor({ state: 'detached' });
  assert.deepEqual(photoChecks, [
    { photoIds: [102, 101], projection: 'editor' },
    { photoIds: [102], projection: 'editor' },
  ]);
  await page.getByText('已选素材 2 张 · 正文 1 张图', { exact: true }).waitFor();
  assert.equal(await editor.locator('img').count(), 1);
  assert.match(await editor.locator('img').getAttribute('src'), /fixture-102\.jpg/);
  const after = await exportWord();
  assert.equal((after.xml.match(/<w:drawing>/g) || []).length, 1);
  assert.equal(after.images.length, 1);
  assert.deepEqual(await after.images[0].async('nodebuffer'), deliveredPhoto);
  assert.deepEqual(deliveryReads, [[102]]);
}

async function verifyReportReturn(page, { calls }) {
  await page.goto(origin + '/?q=' + encodeURIComponent('起始查询'));
  const find = button(page.locator('.app-search-page__header'), '按报道找相册');
  await find.click();
  const lookup = page.getByRole('dialog', { name: '按报道找相册' });
  const reader = page.getByRole('dialog', { name: '春季论坛报道' });
  const read = button(lookup, '阅读正文：融媒体相册');
  const body = reader.getByRole('region', { name: '文章正文' });
  const input = lookup.getByRole('textbox');
  await input.fill(archiveQuery);
  await input.press('Enter');
  await lookup.getByText('正文提及' + archiveQuery).first().waitFor();
  await read.click();
  await reader.getByText('圆桌交流段落 59').waitFor();
  await body.evaluate(el => new Promise(resolve => {
    el.addEventListener('scroll', () => resolve(), { once: true });
    el.scrollTop = 850;
  }));
  const state = await page.evaluate(() => JSON.stringify(history.state));
  assert.ok([archiveQuery, reportUrl, '春季论坛报道', '圆桌交流段落'].every(word => !state.includes(word)));
  await button(reader, '用于写稿').click();
  const preview = page.getByRole('dialog', { name: '预览活动资料' });
  await preview.getByText('单篇圆桌记录', { exact: true }).waitFor();
  calls.length = 0;
  await page.goBack();
  await reader.getByText('圆桌交流段落 59').waitFor();
  assert.ok(calls.some(([path, q]) => path === '/search' && q === archiveQuery));
  assert.ok(calls.some(([path]) => path === '/albums/72/articles/33'), '按返回后重新核对当前授权');
  assert.equal(await body.evaluate(el => el.scrollTop), 850);
  await page.goBack();
  await lookup.waitFor();
  assert.equal(await input.inputValue(), archiveQuery);
  assert.ok(await read.evaluate(el => el === document.activeElement));
  await page.goForward();
  await reader.getByText('圆桌交流段落 59').waitFor();
  assert.equal(await body.evaluate(el => el.scrollTop), 850);
  await button(reader, '关闭').click();
  await lookup.waitFor();
  await page.goBack();
  await lookup.waitFor({ state: 'detached' });
  await find.waitFor();
}

async function verifyWriter(page, { calls }) {
  calls.length = 0;
  await page.goto(origin + '/function/news');
  const field = page.getByRole('textbox', { name: '采访记录', exact: true });
  const original = '手写采访记录  \n';
  const open = button(page, '取用活动资料');
  const preview = button(page, '预览资料');
  const append = button(page, '追加到写作材料');
  await field.fill(original);
  assert.deepEqual(calls, []);
  await open.click();
  await preview.first().waitFor();
  assert.deepEqual(calls, [['/events', '']]);
  assert.ok(await button(page, '暂无已确认资料').isDisabled());
  assert.equal(await append.count(), 0);
  const byName = page.getByRole('textbox', { name: '活动名称', exact: true });
  await byName.fill('夏季论坛');
  await button(page.getByRole('dialog'), '搜索').click();
  await page.getByRole('article', { name: '夏季论坛' }).getByRole('button', { name: '预览资料' }).click();
  await page.getByText('暂无已确认资料可追加').waitFor();
  assert.ok(await append.isDisabled());
  assert.deepEqual(calls.slice(-2), [['/events', '夏季论坛'], ['/events/26/material', null]]);
  await button(page, '返回选择').click();
  assert.equal(await byName.inputValue(), '夏季论坛');
  await button(page, '按报道').click();
  const byReport = page.getByRole('textbox', { name: '报道标题、正文、要点或链接' });
  await byReport.fill('圆桌交流');
  await byReport.press('Enter');
  const reportHit = page.getByRole('article', { name: '春季论坛报道', exact: true });
  await button(reportHit, '预览资料').click();
  const showAll = button(page, '预览命中报道要点');
  await showAll.waitFor();
  assert.deepEqual(calls.slice(-2), [['/search', '圆桌交流'], ['/events/24/material', null]]);
  assert.equal(await page.getByText(material, { exact: true }).count(), 0);
  await showAll.click();
  await page.getByText(matchedMaterial, { exact: true }).waitFor();
  await checkWidth(page.getByRole('dialog', { name: '预览活动资料' }));
  assert.equal(await field.inputValue(), original);
  await page.keyboard.press('Escape');
  assert.equal(await field.inputValue(), original);
  await open.click();
  await preview.first().click();
  await append.click();
  await page.getByRole('dialog', { name: '预览活动资料' }).waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), original + '\n\n' + material);
  await page.goto(origin + '/function/wechat-composer');
  await button(page, '新建推文').click();
  await button(page, 'AI 工作流').click();
  const supplement = page.getByRole('textbox', { name: '详细信息补充' });
  assert.equal(await supplement.inputValue(), '');
  await open.click();
  await preview.first().click();
  await append.click();
  await page.getByRole('dialog', { name: '预览活动资料' }).waitFor({ state: 'detached' });
  assert.equal(await supplement.inputValue(), material);
}

async function verifyMaterialBoundary(page) {
  await page.goto(origin + '/function/news');
  const field = page.getByRole('textbox', { name: '采访记录', exact: true });
  const dialog = page.getByRole('dialog', { name: '预览活动资料' });
  const limit = 20000;
  for (const excess of [1, 0]) {
    const prefix = '字'.repeat(limit - material.length - 2 + excess);
    await field.fill(prefix);
    await page.getByText(`${prefix.length} 字 / ${limit}`, { exact: true }).waitFor();
    await button(page, '取用活动资料').click();
    const event = page.getByRole('dialog', { name: '取用活动资料', exact: true })
      .getByRole('article', { name: '春季论坛', exact: true });
    await button(event, '预览资料').click();
    // The one-click action itself must enforce the limit when no preview was loaded.
    if (excess) await button(dialog, '追加到写作材料').click();
    else await button(dialog, '预览全部要点').click();
    await dialog.getByText(material, { exact: true }).waitFor();
    const expected = excess ? '超出 1 字，请先选择一篇报道' : `追加后 ${limit} / ${limit} 字`;
    const count = dialog.locator('.activity-lookup-count');
    assert.equal(await count.textContent(), expected);
    assert.equal(await count.getAttribute('role'), excess ? 'alert' : 'status');
    const append = button(dialog, '追加到写作材料');
    assert.equal(await append.isDisabled(), Boolean(excess));
    if (excess) await page.keyboard.press('Escape');
    else await append.click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await field.inputValue(), excess ? prefix : prefix + '\n\n' + material);
  }
}

async function verifyHandoff(page) {
  await page.goto(origin + '/?q=' + encodeURIComponent('春季论坛报道'));
  const results = page.getByRole('region', { name: '相关报道' });
  if (page.viewportSize().width === 320) {
    await button(results, '春季论坛报道').tap();
    await button(page.getByRole('dialog'), '用于写稿').tap();
  } else {
    await button(results, '用于写稿').first().click();
  }
  await page.waitForURL(origin + '/function/news');
  const dialog = page.getByRole('dialog', { name: '预览活动资料' });
  await dialog.getByText('单篇圆桌记录', { exact: true }).waitFor();
  await checkWidth(dialog);
  assert.ok(!await page.evaluate(() => JSON.stringify(history.state).includes('春季论坛报道')));
  const field = page.locator('#news-source-material');
  const original = await field.inputValue();
  assert.ok(!original.includes('单篇圆桌记录'));
  await button(dialog, '取消').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), original);
  await page.reload();
  await field.waitFor();
  assert.equal(await dialog.count(), 0, '刷新不应重放上次跳转');
}

async function verifyPlatformChoice(page, label, path) {
  await page.goto(origin + '/?q=' + encodeURIComponent('春季论坛报道'));
  const results = page.getByRole('region', { name: '相关报道' });
  const mobile = page.viewportSize().width === 320;
  if (mobile) await button(results, '春季论坛报道').tap();
  const parent = mobile ? page.getByRole('dialog') : results;
  const choose = button(parent, '选择写稿平台').first();
  if (mobile) {
    assert.ok(await choose.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
    await choose.tap();
  } else await choose.click();
  const destination = page.getByRole('menuitem', { name: label, exact: true });
  if (mobile) await destination.tap();
  else await destination.click();
  await page.waitForURL(origin + path);
  const dialog = page.getByRole('dialog', { name: '预览活动资料' });
  await dialog.getByText('单篇圆桌记录', { exact: true }).waitFor();
  const field = page.locator('#news-source-material');
  assert.ok(!(await field.inputValue()).includes('单篇圆桌记录'));
  await button(dialog, '追加到写作材料').click();
  await dialog.waitFor({ state: 'detached' });
  assert.match(await field.inputValue(), /单篇圆桌记录/);
  assert.ok(!await page.evaluate(() => JSON.stringify(history.state).includes('单篇圆桌记录')));
}

async function verifySameLinkEditions(page, { calls }) {
  const versions = [
    { album: '会务相册', reader: '/albums/71/articles/33', material: '/events/24/material',
      archived: '已确认的春季圆桌记录', writing: '单篇圆桌记录' },
    { album: '总相册', reader: '/albums/73/articles/37', material: '/events/27/material',
      archived: '已确认的总相册记录', writing: handoffText },
  ];
  for (const { album } of versions) {
    for (const version of versions) {
      calls.length = 0;
      await page.goto(origin + '/?q=' + encodeURIComponent(album));
      const results = page.getByRole('region', { name: '相关报道' });
      await button(results, '春季论坛报道').first().waitFor();
      const cards = results.locator('.related-reports__item');
      assert.equal(await button(cards.first(), album).count(), 1);
      const expand = button(results, '展开更多');
      if (await expand.count()) await expand.click();
      assert.equal(await cards.count(), 2, 'distinct approved editions must remain separately selectable');
      const card = cards.filter({ has: button(page, version.album) });
      assert.deepEqual(calls, [['/search', album]], 'do not prefetch either reading copy');
      await button(card, '春季论坛报道').click();
      const reader = page.getByRole('dialog');
      await reader.getByText(version.archived).waitFor();
      assert.equal(calls.at(-1)[0], version.reader);
      await button(reader, '用于写稿').click();
      const preview = page.getByRole('dialog', { name: '预览活动资料' });
      await preview.getByText(version.writing, { exact: true }).waitFor();
      assert.equal(calls.at(-1)[0], version.material);
    }
  }
}

async function verifySearchWritingPhotos(page, { calls, photoReads, revokeAlbum, revokePhoto }) {
  const dialog = page.getByRole('dialog', { name: '预览活动资料' });
  const matches = dialog.getByRole('region', { name: '本册匹配照片' });
  const openMatches = button(matches, '同时选用本册匹配照片');
  const album = matches.getByRole('combobox', { name: '匹配照片所在相册' });
  const field = page.locator('#news-source-material');
  const results = page.getByRole('region', { name: '相关报道' });

  await page.goto(origin + '/?q=' + encodeURIComponent('总相册'));
  const single = results.locator('.related-reports__item').filter({ has: button(page, '总相册') });
  await button(single, '用于写稿').click();
  await dialog.getByText(handoffText, { exact: true }).waitFor();
  await openMatches.waitFor();
  assert.deepEqual(calls.map(([route]) => route), ['/search', '/events/27/material']);
  assert.deepEqual(photoReads, []);
  await openMatches.click();
  await matches.getByRole('checkbox', { name: /主会场原片-102/ }).waitFor();
  assert.deepEqual(photoReads, [[102, 101, 103, 104, 105]]);
  assert.equal(await album.count(), 0);

  calls.length = 0;
  photoReads.length = 0;
  await page.goto(origin + '/?q=' + encodeURIComponent('会务相册'));
  if (page.viewportSize().width === 320) {
    await button(page, '按报道找相册').click();
    const lookup = page.getByRole('dialog');
    const multi = lookup.getByRole('article').filter({ has: page.getByRole('button', { name: /^会务相册/ }) });
    await button(multi, '用于写稿').click();
  } else {
    const multi = results.locator('.related-reports__item').filter({ has: button(page, '会务相册') });
    await button(multi, '用于写稿').click();
  }
  await dialog.getByText('单篇圆桌记录', { exact: true }).waitFor();
  await openMatches.click();
  assert.equal(await album.inputValue(), '');
  assert.deepEqual(await album.getByRole('option').allTextContents(), ['选择相册', '会务相册', '融媒体相册']);
  assert.ok(calls.every(([route]) => ['/search', '/events/24/material'].includes(route)));
  assert.deepEqual(photoReads, []);

  revokeAlbum();
  await album.selectOption('72');
  await matches.getByRole('alert').getByText('本册照片权限已撤回').waitFor();
  assert.equal(await button(matches, '全选可用配图').count(), 0);
  assert.equal(calls.at(-1)[0], '/albums/72/article-photos');
  assert.deepEqual(photoReads, []);
  await album.selectOption('71');
  await matches.getByRole('checkbox', { name: /主会场原片-106/ }).check();
  assert.equal(calls.at(-1)[0], '/albums/71/article-photos');
  const original = await field.inputValue();
  revokePhoto();
  await button(dialog, '追加到写作材料').click();
  await dialog.getByRole('alert').getByText('部分照片已不可用，请重新选择').waitFor();
  assert.deepEqual(photoReads, [[106], [106]]);
  assert.equal(await field.inputValue(), original);
  await button(dialog, '追加到写作材料').click();
  await dialog.waitFor({ state: 'detached' });
  assert.match(await field.inputValue(), /单篇圆桌记录/);
  assert.deepEqual(photoReads, [[106], [106]], '仅追加报道时不应再请求配图');
}

async function openVideoHandoff(page, changeAlbum) {
  await page.goto(origin + '/?q=' + encodeURIComponent('春季论坛报道'));
  const mobile = page.viewportSize().width === 320;
  const operate = target => mobile ? target.tap() : target.click();
  const results = page.getByRole('region', { name: '相关报道' });
  const card = results.locator('.related-reports__item').filter({ has: button(page, '会务相册') });
  await operate(button(card, '春季论坛报道'));
  const reader = page.getByRole('dialog');
  await reader.getByText('已确认的春季圆桌记录', { exact: true }).waitFor();
  if (changeAlbum) {
    await operate(reader.getByRole('combobox', { name: '配图相册' }));
    await operate(page.getByRole('option', { name: /融媒体相册/ }));
    await reader.getByText('融媒体相册正文：' + archiveQuery).waitFor();
  }
  await operate(button(reader, '选择写稿平台'));
  await operate(page.getByRole('menuitem', { name: '视频发布文案', exact: true }));
  await page.waitForURL(origin + '/function/video');
  await operate(button(page, '选段写视频文案'));
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  return { panel, operate };
}

async function verifySourceVideos(page, { calls }) {
  const media = [];
  let sectionId = null;
  await page.route('**/api/activity-assets/events/24', route => {
    assert.equal(route.request().headers()['x-mamage-unit-id'], '11');
    return route.fulfill({ json: { id: 24, assets: [{ id: 33, state: 'linked' }],
      albums: [{ projectId: 71, title: '会务相册' }, { projectId: 72, title: '融媒体相册', sectionId }] } });
  });
  await page.route('**/api/photos?*', route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('mediaType') !== 'video') return route.fallback();
    media.push([params.get('projectId'), route.request().headers()['x-mamage-unit-id']]);
    return route.fulfill({ json: { list: [
      { id: 70, projectId: 72, timelineSectionId: 8, title: '圆桌原片', playbackUrl: '/media/70', duration: 10 },
      { id: 71, projectId: 72, timelineSectionId: 9, title: '其他环节', playbackUrl: '/media/71', duration: 8 },
    ] } });
  });
  const { panel, operate } = await openVideoHandoff(page, true);
  const load = button(panel, '载入来源相册视频');
  const cards = page.locator('.ve-media-card');
  await operate(load);
  await load.click({ trial: true });
  assert.equal(await cards.count(), 0);
  assert.deepEqual(media, [], '阅读时选定的环节已改为整册，不能自动扩大载入范围');
  sectionId = 8;
  await operate(load);
  await cards.filter({ hasText: '圆桌原片' }).waitFor({ state: 'attached' });
  assert.equal(await cards.count(), 1);
  assert.deepEqual(media, [['72', '11']]);
  assert.ok(!calls.some(([route]) => route.endsWith('/material')));
}

async function verifyVideoHandoff(page, { videoChecks, videoReport, revisedReport }) {
  const { panel, operate } = await openVideoHandoff(page, false);
  const body = panel.getByRole('textbox', { name: '正文', exact: true });
  const topics = panel.getByRole('textbox', { name: '话题', exact: true });
  const opening = '已有采访开场。';
  await body.fill(opening);
  await topics.fill('#春季论坛');
  await operate(button(panel, '从带来的报道选段'));
  const picker = page.getByRole('dialog', { name: '选段写视频文案', exact: true });
  const checkbox = text => picker.getByRole('checkbox', { name: text, exact: true });
  await picker.getByText(`出处 · ${reportUrl}`, { exact: true }).waitFor();
  await checkWidth(picker);
  await operate(checkbox(videoReport.text));
  const append = button(picker, '追加到文案');
  await operate(append);
  await picker.getByRole('alert').getByText('找不到对应报道').waitFor();
  assert.equal(await body.inputValue(), opening);
  assert.equal(await panel.getByText('文案出处（1）', { exact: true }).count(), 0);

  await operate(append);
  await picker.getByRole('alert').getByText('报道已更新，请按新版本重新选择段落。').waitFor();
  assert.equal(await checkbox(videoReport.text).count(), 0);
  assert.equal(await checkbox(revisedReport.text).isChecked(), false);
  assert.equal(await append.isDisabled(), true);
  assert.equal(await body.inputValue(), opening);
  await operate(checkbox(revisedReport.text));
  await operate(append);
  await picker.waitFor({ state: 'detached' });
  assert.equal(await body.inputValue(), opening + '\n\n' + revisedReport.text);
  assert.equal(await topics.inputValue(), '#春季论坛');
  assert.deepEqual(videoChecks, [videoReport.version, videoReport.version, revisedReport.version]);
  for (const reload of [false, true]) {
    if (reload) {
      await page.reload();
      await operate(button(page, '发布文案'));
      assert.equal(await button(panel, '从带来的报道选段').count(), 0, '刷新不应重放来稿');
    }
    await operate(panel.getByText('文案出处（1）', { exact: true }));
    await panel.getByText(`活动报道 · 春季论坛报道 · ${reportUrl} · 会务相册 · 整册`, { exact: true }).waitFor();
    assert.equal(await button(panel, '载入会务相册 · 整册的视频').count(), 1);
    assert.equal(await button(panel, '载入融媒体相册 · 圆桌交流的视频').count(), 0);
    assert.equal(await body.inputValue(), opening + '\n\n' + revisedReport.text);
  }
  assert.ok(!await page.evaluate(() => JSON.stringify(history.state).includes('春季论坛报道')));
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    const boundaryOnly = process.argv.includes('--material-boundary');
    const videoOnly = process.argv.includes('--video-handoff');
    const lookupOnly = process.argv.includes('--report-lookup');
    const searchWritingOnly = process.argv.includes('--search-writing');
    const full = !boundaryOnly && !videoOnly && !lookupOnly && !searchWritingOnly;
    for (const [width, allowed] of (full ? [[1280, false], [1280, true], [320, true]] : [[1280, true], [320, true]])) {
      if (allowed && (searchWritingOnly || full)) {
        const page = await browser.newPage({ viewport: { width, height: 720 }, isMobile: width === 320, hasTouch: width === 320 });
        const fixture = await setup(page, app, allowed);
        await verifySearchWritingPhotos(page, fixture);
        fixture.verify();
        await page.close();
        console.log('搜索报道直接写稿并选择配图验证通过', { width });
      }
      if (searchWritingOnly) continue;
      if (allowed && (lookupOnly || full)) {
        const page = await browser.newPage({ viewport: { width, height: 720 }, isMobile: width === 320, hasTouch: width === 320 });
        const fixture = await setup(page, app, allowed);
        await verifyReportReturn(page, fixture);
        await verifyReportLookup(page, fixture);
        fixture.verify();
        await page.close();
        console.log('按报道找相册验证通过', { width });
      }
      if (lookupOnly) continue;
      if (!videoOnly) {
        const page = await browser.newPage({ viewport: { width, height: 720 }, isMobile: width === 320, hasTouch: width === 320 });
        const fixture = await setup(page, app, allowed);
        if (full) await verifySearch(page, allowed, fixture);
        if (allowed) {
          if (full) await verifyWriter(page, fixture);
          await verifyMaterialBoundary(page);
          if (full) {
            await verifyHandoff(page);
            await verifySameLinkEditions(page, fixture);
            await verifyPlatformChoice(page, '小红书笔记', '/function/xiaohongshu');
            await verifyPlatformChoice(page, '公众号推文', '/function/wechat-composer');
          }
        }
        fixture.verify();
        await page.close();
        console.log('活动资料浏览器验证通过', { width, allowed, boundaryOnly });
      }
      if (allowed && !boundaryOnly) {
        for (const verify of [verifySourceVideos, verifyVideoHandoff]) {
          const page = await browser.newPage({ viewport: { width, height: 720 }, isMobile: width === 320, hasTouch: width === 320 });
          const fixture = await setup(page, app, true, { video: true });
          await verify(page, fixture);
          fixture.verify();
          await page.close();
        }
        console.log('活动报道转视频验证通过', { width });
      }
    }
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
