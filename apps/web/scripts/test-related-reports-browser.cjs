const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { default: collectRelatedReports } = require('../src/collectRelatedReports.js');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

test('an older body mention surfaces before newer credits, keeping all twelve editions', () => {
  const reports = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, title: '校园报道', url: 'https://example.invalid/' + i, matchKinds: ['credit'],
  }));
  reports[11] = { ...reports[11], title: '团代会', matchKinds: ['credit', 'text'] };
  const hits = collectRelatedReports([{ id: 8, albums: [{ projectId: 1 }], reports }], '林岚');
  assert.deepEqual(hits.map(hit => hit.article.id), [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('exact title wins, then strongest evidence per public URL, with separate archive destinations', () => {
  const shared = 'https://mp.weixin.qq.com/s/shared';
  const events = [
    { id: 10, albums: [{ projectId: 1, title: '校庆' }], reports: [
      { id: 1, url: shared + '?from=feed', matchKinds: ['text'] },
      { id: 2, title: ' 校庆 ', matchKinds: ['credit'] },
      { id: 3, url: 'https://example.invalid/text', matchKinds: ['text'] },
    ] },
    { id: 11, albums: [{ projectId: 2 }], reports: [
      { id: 4, url: shared, matchKinds: ['credit', 'photo'] },
      { id: 5, matchKinds: ['credit'] },
      { id: 6, matchKinds: ['photoCandidate'] },
    ] },
  ];
  const hits = collectRelatedReports(events, '校庆');
  assert.deepEqual(hits.map(({ article, albums }) => [article.id, albums[0].projectId]),
    [[2, 1], [4, 2], [6, 2], [3, 1], [5, 2], [1, 1]]);
});

test('same-event reposts hide behind the original unless they show stronger evidence', () => {
  const collect = kind => collectRelatedReports([{ id: 10, albums: [{ projectId: 1 }], reports: [
    { id: 2, title: '学院团代会', channel: '其他', url: 'https://example.invalid/news', matchKinds: [kind] },
    { id: 1, title: '学院团代会', channel: '公众号', url: 'https://mp.weixin.qq.com/s/a', matchKinds: ['text'] },
  ] }], '团代会');
  assert.deepEqual(collect('text').map(hit => [hit.article.id, Boolean(hit.additionalEdition)]), [[1, false], [2, true]]);
  assert.deepEqual(collect('photo').map(hit => [hit.article.id, Boolean(hit.additionalEdition)]), [[2, false], [1, false]]);
});

test('legacy editions keep exact title, album relevance and stable server order', () => {
  const events = ['其他', '论坛', '主会场', '分会场'].map((title, index) => ({
    id: index + 1, albums: [{ projectId: index + 1, title }],
    reports: [{ id: index + 1, title: index === 2 ? '论坛' : '新闻', url: 'https://example.invalid/shared' }],
  }));
  assert.deepEqual(collectRelatedReports(events, '论坛').map(hit => hit.article.id), [3, 2, 1, 4]);
});

test('the exact album represents a shared article even when every event matches the query', () => {
  const events = ['新生杯开幕', '新生杯决赛', ' 新生杯 '].map((title, i) => ({
    id: i + 1, name: '新生杯', albums: [{ projectId: 10 + i, title }],
    reports: [{ id: 20 + i, title: '新生杯回顾', url: 'https://example.invalid/cup' }],
  }));
  const hits = collectRelatedReports(events, '新生杯');
  assert.deepEqual(hits.map(hit => hit.article.id), [22, 20, 21]);
  assert.deepEqual(hits.filter(hit => !hit.additionalEdition).map(hit => hit.albums[0].projectId), [12]);
});

test('related reports distinguish confirmed appearances from text and credits in compact results', async t => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/related-reports-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'related-reports-fixture',
      resolveId: id => id === input ? input : undefined,
      load: id => id === input ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './ui/base.css';
        import './ui/glass.css';
        import './searchFeedback.css';
        import RelatedReports from './RelatedReports';
        import './ui/darkTheme.css';
        createRoot(document.getElementById('root')).render(
          <RelatedReports query="林岚 社团" onOpenAlbum={(id, section) => window.album = [id, section]}
            onOpenPhoto={id => window.previewed = id}
            onWrite={article => window.selected = [article.eventId, article.id]} />
        );
      ` : undefined,
    }],
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(5000);
  const origin = 'http://reports.test';
  const calls = [];
  const report = { title: '社团活动' + 'A'.repeat(140), channel: '校园报', publishedAt: '2026-05-03',
    url: 'https://example.invalid/report', excerpt: '研讨会'.repeat(12) + '林岚参加交流' + '长摘要'.repeat(30) };
  const albums = [{ projectId: 8, title: '社团活动' + '相册'.repeat(40), sectionId: 7, sectionName: '合影' },
    { projectId: 9, title: '第二相册' }, { projectId: 10, title: '第三相册' }];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <link rel="stylesheet" href="/${output.find(file => file.fileName.endsWith('.css')).fileName}">
      <div id="root" class="app-search-page" style="padding-inline:16px"></div>
      <script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>` });
    const file = output.find(item => '/' + item.fileName === url.pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'text/javascript' : 'text/css',
      body: file.code ?? file.source });
    calls.push([route.request().method(), url.pathname, url.searchParams.get('preview'), url.searchParams.get('q')]);
    if (url.pathname === '/api/activity-assets/search') return route.fulfill({ json: { events: [
      { id: 15, albums, reports: [
        { ...report, id: 2, matchKinds: ['credit'], url: 'javascript:alert(1)' },
        { ...report, id: 1, matchKinds: ['credit', 'photo', 'text', 'photo', 'unknown'], matchedPhotoId: 103 },
        { ...report, id: 3, matchKinds: ['text'], matchedPhotoId: 100, url: 'https://example.invalid/text' },
        { ...report, id: 4, matchKinds: ['photo'], matchedPhotoId: '101x', excerpt: '' },
        { ...report, id: 5 },
        { ...report, id: 6, matchKinds: 'photo' },
      ] },
      { id: 16, albums: [], reports: [{ ...report, id: 7, matchKinds: ['photo'] }] },
    ] } });
    return route.abort();
  });
  await page.goto(origin);
  const results = page.getByRole('region', { name: '相关报道' });
  const cards = results.locator('.related-reports__item');
  const first = cards.first();
  const labels = index => cards.nth(index).locator('.report-match-kinds > [data-kind]').allTextContents();
  await first.waitFor();
  assert.equal(await cards.count(), 3);
  assert.deepEqual(await labels(0), ['配图出镜', '正文提及', '署名']);
  assert.deepEqual(await labels(1), ['正文提及']);
  assert.deepEqual(await labels(2), ['署名']);
  assert.equal(await cards.nth(2).getByRole('link').count(), 0);
  assert.equal(await cards.nth(2).locator('mark').count(), 0);
  assert.equal(await first.locator('mark').innerText(), '林岚');
  assert.ok(await cards.evaluateAll(list => list.every(el =>
    el.offsetTop === list[0].offsetTop && el.offsetHeight <= 164 && el.clientWidth < 430 &&
    el.scrollWidth <= el.clientWidth)), 'desktop previews must share a row of compact cards');
  const title = first.getByRole('button', { name: report.title, exact: true });
  await title.focus();
  await page.keyboard.press('Tab');
  const link = first.getByRole('link', { name: `打开《${report.title}》原文` });
  assert.ok(await link.evaluate(el => el === document.activeElement && el.relList.contains('noreferrer')));
  assert.equal(await link.getAttribute('href'), report.url);
  await page.keyboard.press('Tab');
  const photo = first.getByRole('button', { name: /配图出镜.*预览.*照片/ });
  assert.ok(await photo.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.previewed), 103);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => window.album), [8, 7]);
  await first.getByRole('button', { name: '用于写稿' }).press('Enter');
  assert.deepEqual(await page.evaluate(() => window.selected), [15, 1]);

  const light = await photo.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.evaluate(() => { document.documentElement.dataset.glassTheme = 'dark'; });
  assert.notEqual(await photo.evaluate(el => getComputedStyle(el).backgroundColor), light);
  await page.setViewportSize({ width: 768, height: 640 });
  await cards.nth(2).waitFor({ state: 'detached' });
  assert.equal(await cards.count(), 2);
  assert.ok(await first.evaluate(el => el.offsetHeight <= 164 && el.scrollWidth <= el.clientWidth));
  await page.setViewportSize({ width: 320, height: 640 });
  await cards.nth(1).waitFor({ state: 'detached' });
  assert.ok(await first.evaluate(el => el.offsetHeight <= 156));
  assert.ok(await first.locator('.related-reports__albums span').evaluateAll(labels =>
    labels.length === 2 && labels.every(label => label.clientWidth >= 36)), 'both album titles remain readable');
  await results.getByRole('button', { name: '展开更多' }).press('Enter');
  assert.equal(await cards.count(), 6);
  assert.deepEqual(await labels(3), ['配图出镜']);
  assert.equal(await results.getByRole('button', { name: /配图出镜/ }).count(), 1);
  await cards.nth(3).getByRole('button', { name: '用于写稿' }).press('Enter');
  assert.deepEqual(await page.evaluate(() => window.selected), [15, 4]);
  for (const index of [4, 5]) {
    assert.deepEqual(await labels(index), []);
    assert.equal(await cards.nth(index).locator('mark').innerText(), '林岚');
  }
  await first.getByRole('button', { name: '第三相册' }).waitFor();
  assert.ok(await cards.evaluateAll(items => items.every(el => el.scrollWidth <= el.clientWidth &&
    [...el.querySelectorAll('button, a, [data-kind]')].every(child => child.getBoundingClientRect().right <= innerWidth))));
  assert.deepEqual(calls, [['GET', '/api/activity-assets/search', '1', '林岚 社团']]);
});
