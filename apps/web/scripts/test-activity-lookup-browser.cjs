const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://activity.test';
const reportUrl = 'https://news.example.org/post?id=123&source=资料+整理#正文';
const material = '活动要点\n来源：官网新闻 · 春季论坛报道\n' + reportUrl + 'a'.repeat(160);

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

async function setup(page, app, allowed) {
  const errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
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
  const calls = [], units = [];
  const old = Promise.withResolvers();
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (req.method() !== 'GET') writes.push(p);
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
        const report = { id: 33, title: '春季论坛报道', url: reportUrl, channel: '官网新闻',
          publishedAt: '2026-03-22', excerpt: '3 月 21 日举办春季论坛报道中提及的圆桌交流。' };
        return route.fulfill({ json: { events: [
          { ...event, id: 27, name: '主会场', albums: [{ projectId: 73, title: '总相册' }], reports: [{ ...report, id: 37 }] },
          { ...event, name: '春季论坛报道', reports: [report] },
        ] } });
      }
      if (p.endsWith('/albums/71/articles/33')) return route.fulfill({ json: {
        blocks: [{ type: 'paragraph', text: '已确认的春季圆桌记录' }] } });
      if (p.endsWith('/search')) return route.fulfill({ json: { events: [{ ...event, reports: [
        { title: q === '旧查询' ? '过期结果' : '春季论坛报道', url: reportUrl, channel: '官网新闻' },
      ] }] } });
      if (p.endsWith('/events') && q) return route.fulfill({ json: { events: [{ ...event, id: 26, name: q }] } });
      if (p.endsWith('/events')) return route.fulfill({ json: { events: [event,
        { ...event, id: 25, date: null, name: '秋季论坛', linkedCount: 0 }] } });
      if (p.endsWith('/events/24/material')) {
        if (url.searchParams.has('assetId')) {
          if (url.searchParams.get('assetId') !== '33') errors.push('取用了错误的文章');
          return route.fulfill({ json: { text: '单篇圆桌记录', title: '春季论坛报道', url: reportUrl, hasOriginal: true } });
        }
        return route.fulfill({ json: { text: material } });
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
  return { calls, finishOld: old.resolve, verify() {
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
    const read = button(inline, '春季论坛报道');
    await read.waitFor();
    assert.equal(await read.count(), 1, '同一篇跨相册报道只展示一次');
    assert.equal(await inline.locator('.related-reports__albums button').first().innerText(), '会务相册');
    assert.equal(await button(inline, '总相册').count(), 0);
    await button(inline, '展开更多').click();
    assert.equal(await button(inline, '总相册').count(), 1);
    await button(inline, '收起').click();
    assert.equal(await inline.getByRole('button', { name: /融媒体相册.*圆桌交流/ }).count(), 1);
    assert.equal(await inline.locator('mark').innerText(), '春季论坛报道');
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
    await page.getByRole('link', { name: '春季论坛报道' }).waitFor();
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
  const link = dialog.getByRole('link', { name: '春季论坛报道' });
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

async function verifyWriter(page, { calls }) {
  calls.length = 0;
  await page.goto(origin + '/function/news');
  const field = page.getByRole('textbox', { name: '写作材料', exact: true });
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
  await preview.first().click();
  await page.getByText(material, { exact: true }).waitFor();
  assert.deepEqual(calls.slice(-2), [['/search', '圆桌交流'], ['/events/24/material', null]]);
  await checkWidth(page.getByRole('dialog', { name: '预览活动资料' }));
  assert.equal(await field.inputValue(), original);
  await page.keyboard.press('Escape');
  assert.equal(await field.inputValue(), original);
  await open.click();
  await preview.first().click();
  await append.click();
  await page.getByRole('dialog', { name: '预览活动资料' }).waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), original + '\n\n' + material);
  for (const excess of [1, 0]) {
    const prefix = '字'.repeat(20000 - material.length - 2 + excess);
    await field.fill(prefix);
    await open.click();
    await preview.first().click();
    await page.getByText(material, { exact: true }).waitFor();
    assert.equal(await append.isDisabled(), Boolean(excess));
    if (excess) {
      await page.getByRole('alert').filter({ hasText: /超出 1 字/ }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await field.inputValue(), prefix);
    } else {
      await append.click();
      await page.getByRole('dialog', { name: '预览活动资料' }).waitFor({ state: 'detached' });
      assert.equal(await field.inputValue(), prefix + '\n\n' + material);
    }
  }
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

async function verifyHandoff(page) {
  await page.goto(origin + '/?q=' + encodeURIComponent('春季论坛报道'));
  const results = page.getByRole('region', { name: '相关报道' });
  if (page.viewportSize().width === 320) {
    await button(results, '春季论坛报道').tap();
    await button(page.getByRole('dialog'), '用于写稿').tap();
  } else {
    await button(results, '用于写稿').click();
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

async function main() {
  const app = await bundle();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const [width, allowed] of [[1280, false], [1280, true], [320, true]]) {
      const page = await browser.newPage({ viewport: { width, height: 720 }, isMobile: width === 320, hasTouch: width === 320 });
      const fixture = await setup(page, app, allowed);
      await verifySearch(page, allowed, fixture);
      if (allowed) {
        await verifyWriter(page, fixture);
        await verifyHandoff(page);
      }
      fixture.verify();
      await page.close();
      console.log('活动资料浏览器验证通过', { width, allowed });
    }
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
