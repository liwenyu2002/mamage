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

async function scenario(browser, app, { mobile = false, openRail = true, items = articles, replies = [{ matches }] }, check) {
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
      if (p === '/api/projects/8') return route.fulfill({ json: project });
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
    const cards = rail.getByRole('article');
    await check({ page, rail, cards, calls, mobile, details });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

const previews = card => card.getByRole('button', { name: /^预览《/ });

async function assertNoSummary(rail) {
  assert.equal(await rail.getByRole('button', { name: /照片刊用线索/ }).count(), 0);
  assert.doesNotMatch(await rail.innerText(), /照片刊用线索/);
}

async function verifyArticleCards({ page, rail, cards, calls, mobile }) {
  const activate = button => mobile ? button.tap() : button.press('Enter');
  await cards.first().waitFor();
  await assertNoSummary(rail);
  assert.doesNotMatch(await rail.innerText(), /待核对报道|已移除报道/);
  assert.deepEqual(await cards.getByRole('status').allInnerTexts(),
    ['本册匹配 2 张', '本册匹配 2 张（部分）', '本册匹配 1 张']);
  for (const [index, article, ids] of [[0, first, [103, 101]], [1, second, [103, 104]], [2, first, [103]]]) {
    const card = cards.nth(index);
    assert.equal(await card.getByRole('link', { name: '打开《' + article.title + '》原文' }).getAttribute('href'), article.url);
    const buttons = previews(card);
    assert.equal(await buttons.count(), ids.length);
    assert.deepEqual(await buttons.locator('img').evaluateAll(images => images.map(img => new URL(img.src).pathname)),
      ids.map(id => photo(id).thumbUrl));
    if (mobile) assert.ok(await buttons.evaluateAll(items => items.every(el => el.offsetHeight >= 44)));
  }
  assert.ok(await rail.evaluate(el => [el, el.querySelector('.album-articles__list')]
    .every(node => node.scrollWidth <= node.clientWidth + 1) && el.getBoundingClientRect().right <= innerWidth));
  assert.deepEqual(calls, readMatches);
  await activate(previews(cards.first()).first());
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  await viewer.getByText('1 / 2 · 文章配图').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
  await page.keyboard.press('ArrowRight');
  await viewer.getByText('2 / 2 · 文章配图').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '101');
  if (!mobile) {
    const panel = viewer.getByRole('region', { name: '这张照片的刊用线索' });
    await panel.getByRole('button', { name: /论坛现场/ }).waitFor();
    assert.equal(await panel.getByRole('button').count(), 1);
  }
  await viewer.getByRole('button', { name: '关闭', exact: true }).click();
  const heading = cards.first().getByRole('button', { name: first.title, exact: true });
  await heading.waitFor();
  const expected = mobile ? readMatches : [...readMatches, ...readMatches];
  assert.deepEqual(calls, expected);
  await activate(heading);
  const reader = page.getByRole('dialog', { name: first.title });
  await reader.getByText('相册 · 论坛', { exact: true }).waitFor();
  await reader.getByRole('button', { name: '预览本册照片：开幕合影' }).waitFor();
  await reader.getByRole('img', { name: '开幕合影' }).waitFor();
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), first.url);
  await page.keyboard.press('Escape');
  await heading.waitFor();
  assert.ok(await heading.evaluate(el => el === document.activeElement));
  const toggle = rail.getByRole('button', { name: '相关文章', exact: true });
  await activate(toggle);
  await activate(toggle);
  await previews(cards.first()).first().waitFor();
  await assertNoSummary(rail);
  const afterReading = [...expected, 'articles/1', 'articles/1/images/' + imageKey];
  assert.deepEqual(calls, afterReading);

  // A second event cites the same report but matches only one photo in this album.
  await activate(previews(cards.last()));
  await viewer.getByText('1 / 1 · 文章配图').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
  if (!mobile) await viewer.getByRole('region', { name: '这张照片的刊用线索' }).waitFor();
  assert.deepEqual(calls, mobile ? afterReading : [...afterReading, ...readMatches]);
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    for (const mobile of [false, true]) await scenario(browser, app, {
      mobile, replies: Array.from({ length: mobile ? 1 : 3 }, () => ({ matches })),
    }, verifyArticleCards);
    for (const mobile of [false, true]) await scenario(browser, app, {
      mobile, replies: Array.from({ length: 3 }, () => ({ matches })),
    }, async ({ page, cards, calls }) => {
      const preview = previews(cards.nth(1)).first();
      if (mobile) await preview.tap();
      else await preview.click();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      await viewer.getByText('1 / 2 · 文章配图').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
      if (mobile) await viewer.getByRole('button', { name: '显示信息' }).tap();
      const panel = viewer.getByRole('region', { name: '这张照片的刊用线索' });
      await panel.getByText('2 篇（部分）', { exact: true }).waitFor();
      const sources = panel.getByRole('button', { name: /^查看匹配依据/ });
      assert.equal(await sources.count(), 2, '同一篇报道关联多个活动时只计一次');
      assert.match(await sources.first().innerText(), /校园日报 · news.test.*论坛现场.*2026-03-26/s);
      assert.match(await sources.last().innerText(), /公众号 · interview.test.*嘉宾访谈/s);
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.deepEqual(calls, [...readMatches, ...readMatches], 'Opening the inspector performs one new check');
      await panel.getByRole('button', { name: /论坛现场/ }).click();
      const reader = page.getByRole('dialog', { name: first.title });
      await reader.getByRole('img', { name: '开幕合影' }).waitFor();
      assert.equal(new URL(page.url()).searchParams.has('photoId'), false);
      assert.equal(await viewer.count(), 0);
      if (mobile) await page.goBack();
      else await reader.getByRole('button', { name: '关闭', exact: true }).click();
      await viewer.getByText('1 / 2 · 文章配图').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '103');
      await panel.waitFor();
      await panel.locator('button:focus').filter({ hasText: '论坛现场' }).waitFor();
      await page.keyboard.press('ArrowRight');
      await viewer.getByText('2 / 2 · 文章配图').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('photoId'), '104', '从第一篇报道返回后仍按第二篇的配图翻页');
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
      assert.deepEqual(calls, readMatches);
      await page.keyboard.press('ArrowRight');
      await viewer.getByText('部分报道尚未完成比对').waitFor();
      assert.equal(await viewer.getByRole('button', { name: /论坛现场/ }).count(), 0);
    });
    const denied = Promise.withResolvers();
    try {
      await scenario(browser, app, { mobile: true, replies: [{ matches }, { matches }, () => denied.promise] },
        async ({ page, rail, cards, calls }) => {
          await previews(cards.first()).first().tap();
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
          await viewer.getByRole('button', { name: '关闭', exact: true }).tap();
          await rail.getByText('文章暂时无法加载').waitFor();
          assert.equal(await cards.count(), 0, '复核被拒后不再显示旧报道或配图');
          assert.deepEqual(calls, [...readMatches, ...readMatches, ...readMatches]);
        });
    } finally { denied.resolve({ status: 403, json: { error: 'FORBIDDEN' } }); }
    for (const mobile of [false, true]) await scenario(browser, app, {
      mobile, items: [{ ...first, edition: 'early' }, { ...first, id: 2, edition: 'later' }],
      replies: Array.from({ length: 2 }, () => ({
        matches: [{ id: 1, state: 'ready', photoIds: [101, 102, 103, 104] },
          { id: 2, state: 'ready', photoIds: [101] }],
      })),
    }, async ({ page, cards, calls }) => {
      const thumbnails = previews(cards.first());
      await thumbnails.last().getByText('+1').waitFor();
      assert.equal(await thumbnails.count(), 3);
      await thumbnails.first().click();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      await viewer.getByText('1 / 4 · 文章配图').waitFor();
      if (mobile) await viewer.getByRole('button', { name: '显示信息' }).tap();
      const panel = viewer.getByRole('region', { name: '这张照片的刊用线索' });
      await panel.waitFor();
      const sources = panel.getByRole('button', { name: /论坛现场/ });
      assert.deepEqual(await sources.evaluateAll(items => items.map(el => el.dataset.articleId)), ['1', '2'],
        '同一链接的两个已确认版本均应保留');
      await page.keyboard.press('ArrowRight');
      await viewer.getByText('2 / 4 · 文章配图').waitFor();
      assert.equal(await sources.count(), 1);
      assert.deepEqual(calls, [...readMatches, ...readMatches]);
    });
    const ready = { id: 1, state: 'ready', photoIds: [101] };
    await scenario(browser, app, {
      items: [first, second], replies: [{ matches: [ready, { id: 2, state: 'unavailable', photoIds: [102] }] }],
    }, async ({ cards, calls }) => {
      await cards.first().getByText('本册匹配 1 张', { exact: true }).waitFor();
      assert.equal(await previews(cards.first()).count(), 1);
      assert.equal(await cards.last().getByRole('status').innerText(), '配图暂无法比对，查看原文');
      assert.equal(await cards.last().getByRole('link', { name: '查看原文' }).getAttribute('href'), second.url);
      assert.equal(await previews(cards.last()).count(), 0);
      assert.deepEqual(calls, readMatches);
    });
    const empty = { id: 2, state: 'empty', photoIds: [] };
    await scenario(browser, app, { items: [first, second], replies: [{ pending: true, matches: [ready, empty] }, { matches: [ready, empty] }] },
      async ({ rail, cards, calls }) => {
        await rail.getByText('加载中…').waitFor();
        assert.equal(await cards.count(), 0);
        await cards.first().getByText('本册匹配 1 张', { exact: true }).waitFor();
        assert.equal(await cards.count(), 2);
        assert.equal(await cards.last().getByRole('status').innerText(), '未收录配图，查看原文');
        assert.equal(await previews(cards.last()).count(), 0);
        assert.match(await previews(cards.first()).locator('img').getAttribute('src'), /101\.jpg/);
        assert.deepEqual(calls, ['articles', 'article-photos', 'article-photos']);
      });
    for (const [state, photoIds, cardText] of [
      ['ready', [], '本册未找到同图'],
      ['available', [], '本册未找到同图'],
      ['empty', [], '未收录配图'],
      ['partial', [], '部分图片暂无法比对'],
      ['ready', [9999], '部分图片暂无法比对'],
      ['unavailable', [101], '配图暂无法比对'],
    ]) {
      const result = [{ id: 1, state, photoIds }];
      await scenario(browser, app, { items: [{ ...first, url: '' }], replies: [{ matches: result }] },
        async ({ rail, cards, calls }) => {
          assert.equal(await cards.getByRole('status').innerText(), cardText);
          await assertNoSummary(rail);
          assert.equal(await cards.getByRole('link').count(), 0);
          assert.equal(await previews(cards).count(), 0);
          assert.deepEqual(calls, readMatches);
        });
    }
    for (const failure of [null, { matches: [] }]) {
      await scenario(browser, app, { items: [first], replies: [failure, { matches: [ready] }] },
        async ({ rail, cards, calls }) => {
          const retry = rail.getByRole('button', { name: '重试' });
          await retry.waitFor();
          assert.equal(await cards.count(), 0);
          await retry.click();
          await cards.getByText('本册匹配 1 张', { exact: true }).waitFor();
          assert.equal(await previews(cards).count(), 1);
          assert.deepEqual(calls, [...readMatches, ...readMatches]);
        });
    }
    await scenario(browser, app, { items: extra }, async ({ rail, calls }) => {
      await rail.getByRole('button', { name: '相关文章' }).click();
      await rail.getByText('暂无相关文章').waitFor();
      await assertNoSummary(rail);
      assert.deepEqual(calls, ['articles']);
    });
    console.log('相关文章卡片与单张照片刊用报道通过（桌面、手机、去重、预览与阅读、比对状态和请求次数）');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
