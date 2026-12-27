const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://album.test';
const api = '/api/activity-assets/albums/8/';
const readMatches = ['articles', 'article-photos'];
const imageKey = 'a'.repeat(64);
const photo = id => ({ id, originalFilename: 'IMG_' + id + '.jpg', url: '/p/' + id + '.jpg', thumbUrl: '/p/' + id + '.jpg' });
const project = { id: 8, unitId: 11, name: '论坛', photos: [101, 102, 103, 104].map(photo) };
const first = { id: 1, title: '论坛现场', sourceLabel: '校园日报', channel: '其他',
  publishedAt: '2026-03-26', url: 'https://news.test/forum' };
const second = { id: 2, state: 'linked', title: '嘉宾访谈' + 'A'.repeat(90), channel: '公众号',
  url: 'https://interview.test/feature' };
const extra = [
  { id: 3, title: '待核对报道', state: 'pending' },
  { id: 4, title: '已移除报道', state: 'excluded' },
];
const articles = [first, second, ...extra, { ...first, id: 5, eventId: 9 }];
const matches = [
  { id: '1', state: 'ready', photoIds: [103, '103', 101], imageMatches: { [imageKey]: 103 } },
  { id: 2, state: 'partial', photoIds: ['103', 104, 9999] },
  ...[3, 4, 99].map(id => ({ id, state: 'ready', photoIds: [102] })),
  { id: 5, state: 'ready', photoIds: [103] },
];

// Build the actual gallery, rail, reader and viewer in memory without a dev server.
async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/article-usage-test.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': JSON.stringify('development') },
    plugins: [{
      name: 'article-usage-entry',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id === input) return `
          import React from 'react';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import './ui/navigation.css';
          import ProjectDetail from './ProjectDetail';
          import './ui/darkTheme.css';
          createAppRoot().render(<ProjectDetail projectId={8} shareUnitId={11} compactHeader={innerWidth <= 1024}
            currentUser={{ id: 5, permissions: ['ai.generate'] }} />);
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(item => item.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><script type="module" src="/' + output.find(item => item.isEntry).fileName + '"></script>';
  return { html, files: new Map(output.map(item => ['/' + item.fileName, item])) };
}

async function scenario(browser, app, { mobile = false, openRail = true, items = articles, photos = project.photos, replies = [{ matches }] }, check) {
  const page = await browser.newPage({ viewport: mobile ? { width: 320, height: 568 } : { width: 1280, height: 800 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  const calls = [], errors = [], details = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (/two children with the same key|unique "key" prop/i.test(message.text())) errors.push('duplicate key');
  });
  page.setDefaultTimeout(6000);
  try {
    await page.context().route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url()), p = url.pathname;
      if (url.origin !== origin || request.method() !== 'GET') {
        errors.push('unexpected origin or method');
        return route.abort();
      }
      if (p === '/') return route.fulfill({ contentType: 'text/html', body: app.html });
      const asset = app.files.get(p);
      if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: asset.code || asset.source });
      if (p === '/api/projects/8') return route.fulfill({ json: { ...project, photos } });
      if (/^\/api\/photos\/\d+$/.test(p)) {
        const id = Number(p.split('/').at(-1));
        details.push({ id, workspace: request.headers()['x-mamage-unit-id'] });
        return route.fulfill({ json: { ...photo(id), ocrText: '论坛 ' + id, detailedDescription: '现场 ' + id } });
      }
      if (p.startsWith(api)) calls.push(p.slice(api.length));
      if (p === api + 'articles') return route.fulfill({ json: { articles: items } });
      if (p === api + 'article-photos') {
        const reply = replies.shift();
        if (reply === undefined) errors.push('unexpected comparison');
        if (typeof reply === 'function') return reply().then(response => route.fulfill(response));
        return route.fulfill(reply ? { json: reply } : { status: 503, json: {} });
      }
      if (p === api + 'articles/1') return route.fulfill({ json: { blocks: [
        { type: 'image', key: imageKey, alt: '开幕合影' },
      ] } });
      if (p.startsWith('/p/') || p === api + 'articles/1/images/' + imageKey) {
        return route.fulfill({ contentType: 'image/svg+xml', body: '<svg width="80" height="60" xmlns="http://www.w3.org/2000/svg"/>' });
      }
      return route.fulfill({ json: { list: [], total: 0 } });
    });
    await page.goto(origin + '/?projectId=8');
    const rail = page.getByRole('region', { name: '相关文章' });
    const toggle = rail.getByRole('button', { name: '相关文章', exact: true });
    await toggle.waitFor();
    if (mobile) {
      assert.deepEqual(calls, []);
      if (openRail) await toggle.tap();
    }
    const usage = rail.locator('.article-usage');
    const summary = usage.getByRole('button', { name: /照片刊用线索/ });
    await check({ page, rail, usage, summary, calls, mobile, details });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function verifyUsage({ page, rail, usage, summary, calls, mobile }) {
  const activate = button => mobile ? button.tap() : button.press('Enter');
  await summary.getByText('匹配 3 张（部分）').waitFor();
  assert.equal(await summary.getAttribute('aria-expanded'), 'false');
  assert.equal(await usage.locator('img').count(), 0);
  assert.doesNotMatch(await rail.innerText(), /待核对报道|已移除报道/);
  await activate(summary);
  assert.match(await usage.innerText(), /已确认报道.*同一张照片只计一次.*不代表已获授权/);
  const rows = usage.getByRole('group');
  assert.deepEqual(await rows.evaluateAll(items => items.map(el => el.getAttribute('aria-label'))),
    ['IMG_103.jpg', 'IMG_101.jpg', 'IMG_104.jpg']);
  const sources = rows.first().getByRole('button', { name: /^查看匹配依据/ });
  assert.equal(await sources.count(), 2);
  assert.match(await sources.first().innerText(), /校园日报 · news.test.*论坛现场.*2026-03-26/s);
  assert.match(await sources.last().innerText(), /公众号 · interview.test.*嘉宾访谈/s);
  assert.doesNotMatch(await rows.nth(1).innerText(), /嘉宾访谈/);
  assert.doesNotMatch(await rows.last().innerText(), /论坛现场/);
  assert.ok(await rail.evaluate(el => [el, el.querySelector('.album-articles__list'), el.querySelector('.article-usage')]
    .every(node => node.scrollWidth <= node.clientWidth + 1) && el.getBoundingClientRect().right <= innerWidth));
  if (mobile) assert.ok(await usage.getByRole('button').evaluateAll(items => items.every(el => el.offsetHeight >= 44)));
  const preview = rows.first().getByRole('button', { name: /^预览本册照片/ });
  assert.match(await preview.locator('img').getAttribute('src'), /103\.jpg/);
  await activate(preview);
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  await viewer.getByText('1 / 3 · 文章配图').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
  await page.keyboard.press('ArrowRight');
  await viewer.getByText('2 / 3 · 文章配图').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '101');
  if (!mobile) await viewer.getByRole('region', { name: '这张照片的刊用线索' }).waitFor();
  await viewer.getByRole('button', { name: '关闭', exact: true }).click();
  await sources.first().waitFor();
  const expected = mobile ? readMatches : [...readMatches, ...readMatches];
  assert.deepEqual(calls, expected);
  assert.equal(await summary.getAttribute('aria-expanded'), 'true');
  await activate(sources.first());
  const reader = page.getByRole('dialog', { name: first.title });
  await reader.getByText('相册 · 论坛', { exact: true }).waitFor();
  await reader.getByRole('button', { name: '预览本册照片：开幕合影' }).waitFor();
  await reader.getByRole('img', { name: '开幕合影' }).waitFor();
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), first.url);
  await page.keyboard.press('Escape');
  await sources.first().waitFor();
  assert.ok(await sources.first().evaluate(el => el === document.activeElement));
  await activate(summary);
  assert.equal(await summary.getAttribute('aria-expanded'), 'false');
  const toggle = rail.getByRole('button', { name: '相关文章', exact: true });
  await activate(toggle);
  await activate(toggle);
  await summary.getByText('匹配 3 张（部分）').waitFor();
  assert.deepEqual(calls, [...expected, 'articles/1', 'articles/1/images/' + imageKey]);
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    for (const mobile of [false, true]) await scenario(browser, app, {
      mobile, replies: Array.from({ length: mobile ? 1 : 2 }, () => ({ matches })),
    }, verifyUsage);
    for (const mobile of [false, true]) await scenario(browser, app, {
      mobile, replies: Array.from({ length: 3 }, () => ({ matches })),
    }, async ({ page, summary, usage, calls }) => {
      await summary.getByText('匹配 3 张（部分）').waitFor();
      await summary.click();
      await usage.getByRole('button', { name: '预览本册照片：IMG_103.jpg' }).click();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      if (mobile) await viewer.getByRole('button', { name: '显示信息' }).tap();
      const panel = viewer.getByRole('region', { name: '这张照片的刊用线索' });
      await panel.waitFor();
      assert.equal(await panel.getByRole('button').count(), 2);
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.deepEqual(calls, [...readMatches, ...readMatches], 'Opening the inspector performs one new check');
      await panel.getByRole('button', { name: /论坛现场/ }).click();
      const reader = page.getByRole('dialog', { name: first.title });
      await reader.getByRole('img', { name: '开幕合影' }).waitFor();
      assert.equal(new URL(page.url()).searchParams.has('photoId'), false);
      assert.equal(await viewer.count(), 0);
      if (mobile) await page.goBack();
      else await reader.getByRole('button', { name: '关闭', exact: true }).click();
      await viewer.getByText('1 / 3 · 文章配图').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
      await panel.waitFor();
      await panel.locator('button:focus').filter({ hasText: '论坛现场' }).waitFor();
      await page.keyboard.press('ArrowRight');
      await viewer.getByText('2 / 3 · 文章配图').waitFor();
      assert.equal(await panel.getByRole('button').count(), 1);
      await panel.getByRole('button', { name: /论坛现场/ }).waitFor();
      await page.keyboard.press('ArrowRight');
      await viewer.getByText('3 / 3 · 文章配图').waitFor();
      await panel.getByRole('button', { name: /嘉宾访谈/ }).waitFor();
      assert.equal(await panel.getByRole('button').count(), 1);
      assert.deepEqual(calls, [...readMatches, ...readMatches, 'articles/1', 'articles/1/images/' + imageKey, ...readMatches],
        'Returning to the inspector performs one new check, with no further reads on slide changes');
    });
    await scenario(browser, app, { mobile: true, openRail: false }, async ({ page, calls, details }) => {
      await page.locator('[data-photo-id="101"] img').first().tap();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      const show = viewer.getByRole('button', { name: '显示信息' });
      const hide = viewer.getByRole('button', { name: '隐藏信息' });
      await show.waitFor();
      for (const [button, id] of [['下一张', 102], ['下一张', 103], ['上一张', 102], ['上一张', 101]]) {
        await viewer.getByRole('button', { name: button, exact: true }).tap();
        await page.waitForURL(url => url.searchParams.get('photoId') === String(id));
        await show.waitFor();
      }
      assert.deepEqual(details, [], '浏览时不预取隐藏信息栏的 OCR 和详情');
      const ocr = viewer.getByText('图中文字 · AI 识别', { exact: true });
      await show.tap();
      await ocr.waitFor();
      await hide.tap();
      const reopened = page.waitForResponse(response => new URL(response.url()).pathname === '/api/photos/101');
      await show.tap();
      await reopened;
      await ocr.waitFor();
      assert.deepEqual(details, Array(2).fill({ id: 101, workspace: '11' }), '同图重新展开复核一次详情');
      await viewer.getByRole('button', { name: '下一张', exact: true }).tap();
      await ocr.waitFor();
      await ocr.tap();
      await viewer.getByText('论坛 102', { exact: true }).waitFor();
      assert.deepEqual(details, [...Array(2).fill({ id: 101, workspace: '11' }), { id: 102, workspace: '11' }]);
      assert.deepEqual(calls, [], '查看详情不触发文章比对');
    });
    await scenario(browser, app, { mobile: true, openRail: false }, async ({ page, calls }) => {
      await page.locator('[data-photo-id="101"] img').first().tap();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      await viewer.getByRole('button', { name: '显示信息' }).tap();
      const check = viewer.getByRole('button', { name: '查找刊用报道' });
      await check.waitFor();
      assert.deepEqual(calls, [], 'Opening the info panel alone should not trigger an expensive scan');
      await check.tap();
      await viewer.getByRole('button', { name: /论坛现场/ }).waitFor();
      assert.deepEqual(calls, ['articles', 'article-photos']);
      await page.keyboard.press('ArrowRight');
      await viewer.getByText('部分报道尚未完成比对').waitFor();
      assert.equal(await viewer.getByRole('button', { name: /论坛现场/ }).count(), 0);
    });
    const denied = Promise.withResolvers();
    try {
      await scenario(browser, app, { mobile: true, replies: [{ matches }, { matches }, () => denied.promise] },
        async ({ page, usage, summary, calls }) => {
          await summary.getByText('匹配 3 张（部分）').waitFor();
          await summary.tap();
          await usage.getByRole('button', { name: '预览本册照片：IMG_103.jpg' }).tap();
          const viewer = page.getByRole('dialog', { name: '媒体查看器' });
          const publication = viewer.getByRole('region', { name: '这张照片的刊用线索' });
          const show = viewer.getByRole('button', { name: '显示信息', exact: true });
          await show.tap();
          await publication.waitFor();
          await viewer.getByRole('button', { name: '隐藏信息', exact: true }).tap();
          assert.deepEqual(calls, [...readMatches, ...readMatches]);
          const inspecting = page.waitForRequest(request => new URL(request.url()).pathname === api + 'article-photos');
          await show.tap();
          await inspecting;
          assert.equal(await publication.count(), 0, '旧匹配在复核期间不可操作');
          denied.resolve({ status: 403, json: { error: 'FORBIDDEN' } });
          await viewer.getByText('刊用线索暂不可用').waitFor();
          assert.equal(await publication.count(), 0);
          assert.equal(await usage.getByRole('button', { name: /查看匹配依据/ }).count(), 0);
          assert.deepEqual(calls, [...readMatches, ...readMatches, ...readMatches]);
        });
    } finally { denied.resolve({ status: 403, json: { error: 'FORBIDDEN' } }); }
    const many = Array.from({ length: 42 }, (_, i) => photo(300 + i));
    for (const mobile of [false, true]) await scenario(browser, app, {
      mobile, photos: many, items: [{ ...first, edition: 'early' }, { ...first, id: 2, edition: 'later' }],
      replies: Array.from({ length: mobile ? 1 : 2 }, () => ({
        matches: [{ id: 1, state: 'ready', photoIds: many.map(photo => photo.id) },
          { id: 2, state: 'ready', photoIds: [300] }],
      })),
    }, async ({ page, usage, summary, calls }) => {
      await summary.getByText('匹配 42 张').waitFor();
      await summary.click();
      const rows = usage.getByRole('group');
      const thumbnails = usage.getByRole('button', { name: /^预览本册照片/ });
      assert.equal(await thumbnails.count(), 10);
      assert.equal(await rows.count(), 2, 'group only consecutive photos citing the exact same editions');
      assert.equal(await rows.last().getByRole('button', { name: /^查看匹配依据/ }).count(), 1);
      assert.equal(await rows.last().getByRole('button', { name: /^预览本册照片/ }).count(), 9);
      assert.equal(await rows.first().getByRole('button', { name: /^查看匹配依据/ }).count(), 2,
        'the same URL with two confirmed editions must preserve both sources');
      await usage.getByRole('button', { name: '下一页刊用照片' }).click();
      await usage.getByText('11–20 / 42', { exact: true }).waitFor();
      await rows.first().getByText('IMG_310.jpg', { exact: true }).waitFor();
      const query = usage.getByRole('searchbox', { name: '筛选刊用线索' });
      await query.fill('IMg_34');
      assert.equal(await thumbnails.count(), 2);
      assert.equal(await rows.count(), 1);
      assert.ok(await usage.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      await rows.first().getByRole('button', { name: '预览本册照片：IMG_340.jpg' }).click();
      await page.getByText('1 / 2 · 文章配图').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '340');
      if (!mobile) await page.getByRole('region', { name: '这张照片的刊用线索' }).waitFor();
      assert.deepEqual(calls, mobile ? readMatches : [...readMatches, ...readMatches]);
    });
    const ready = { id: 1, state: 'ready', photoIds: [101] };
    await scenario(browser, app, {
      items: [first, second], replies: [{ matches: [ready, { id: 2, state: 'unavailable', photoIds: [102] }] }],
    }, async ({ usage, summary }) => {
      await summary.getByText('匹配 1 张（部分）').waitFor();
      await summary.click();
      assert.equal(await usage.getByRole('group').count(), 1);
      assert.doesNotMatch(await usage.innerText(), /嘉宾访谈|IMG_102/);
    });
    const empty = { id: 2, state: 'empty', photoIds: [] };
    await scenario(browser, app, { items: [first, second], replies: [{ pending: true, matches: [ready, empty] }, { matches: [ready, empty] }] },
      async ({ rail, usage, summary, calls }) => {
        await rail.getByText('加载中…').waitFor();
        assert.equal(await rail.locator('article, .article-usage:visible').count(), 0);
        await summary.getByText('匹配 1 张', { exact: true }).waitFor();
        assert.equal(await rail.getByRole('article').count(), 2);
        assert.equal(await rail.getByText('未收录配图，查看原文', { exact: true }).count(), 1);
        await summary.click();
        await usage.getByRole('group', { name: 'IMG_101.jpg' }).waitFor();
        assert.deepEqual(calls, ['articles', 'article-photos', 'article-photos']);
      });
    for (const [state, photoIds, status, cardText] of [
      ['ready', [], '未匹配到同图', '本册未找到同图'],
      ['available', [], '未匹配到同图', '本册未找到同图'],
      ['empty', [], '未匹配到同图', '未收录配图'],
      ['partial', [], '比对不完整', '部分图片暂无法比对'],
      ['ready', [9999], '比对不完整', '部分图片暂无法比对'],
      ['unavailable', [101], '比对暂不可用', '配图暂无法比对'],
    ]) {
      const result = [{ id: 1, state, photoIds }];
      await scenario(browser, app, { items: [{ ...first, url: '' }], replies: [{ matches: result }] },
        async ({ rail, summary, usage, calls }) => {
          await summary.getByText(status).waitFor();
          const card = rail.getByRole('article');
          assert.equal(await card.getByRole('status').innerText(), cardText);
          assert.equal(await card.getByRole('link').count(), 0);
          await summary.click();
          assert.equal(await usage.getByRole('group').count(), 0);
          assert.deepEqual(calls, ['articles', 'article-photos']);
        });
    }
    for (const failure of [null, { matches: [] }]) {
      await scenario(browser, app, { items: [first], replies: [failure, { matches: [ready] }] },
        async ({ rail, summary, calls }) => {
          const retry = rail.getByRole('button', { name: '重试' });
          await retry.waitFor();
          assert.equal(await rail.locator('article').count(), 0);
          await retry.click();
          await summary.getByText('匹配 1 张', { exact: true }).waitFor();
          assert.deepEqual(calls, [...readMatches, ...readMatches]);
        });
    }
    await scenario(browser, app, { items: extra }, async ({ rail, calls, summary }) => {
      await rail.getByRole('button', { name: '相关文章' }).click();
      await rail.getByText('暂无相关文章').waitFor();
      assert.equal(await summary.count(), 0);
      assert.ok(calls.every(path => path === 'articles'));
    });
    console.log('照片刊用线索通过：桌面、手机、同图去重、预览与阅读、比对状态和请求次数');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
