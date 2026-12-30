const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://writer.test';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const materialPath = '/events/24/material';
const article = materialPath + '?versioned=1&assetId=123';
const originalVersion = 'a'.repeat(64);
const changedVersion = 'b'.repeat(64);
const original = '论坛报道\n出处：官网\nhttps://news.test/post\n确认时的原文';
const photoArticle = '论坛报道\nhttps://news.test/post\n\n存档原文\n第一段原文。\n第二段原文。\n第三段原文。';
const summary = '次日报道\n未存原文，仅含摘要';

// Mount only the real writer. All draft and API data lives in an isolated browser context.
async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/activity-writer-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'writer-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id === input) return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import Writer from './AiNewsWriter';
          import { bindTabWorkspace } from './services/sessionToken';
          const read = Storage.prototype.getItem;
          Storage.prototype.getItem = function(key) {
            return key === 'mamage_jwt_token' ? true : read.call(this, key);
          };
          bindTabWorkspace({ 'x-mamage-unit-id': '11' });
          const mode = location.pathname.slice(1);
          const props = {
            workspaceId: 11, currentUser: { id: 7, permissions: mode === 'denied' ? [] : ['ai.generate'] },
            draftStorageKey: 'fixture', initialChannelKey: 'press_release',
            activityIntent: ['photos', 'restore-tab'].includes(mode) ? null : { eventId: 24, assetId: 123, name: '论坛',
              ...(mode === 'matched-photos' ? { projectId: 71 } : {}) },
            initialDraft: mode === 'restore-tab' || location.search === '?restore' ? null : {
              formValues: { sourceMaterial: '原材料' },
              selectedPhotos: [34, '35', 'local-file'].map(id => ({ id, url: '/test.jpg' })),
              channelContent: mode === 'photos' ? {} : { press_release: { title: '旧标题', markdownText: '已有正文' } }
            }
          };
          createRoot(document.getElementById('root')).render(<Writer {...props} />);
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

async function verify(browser, app, width) {
  const context = await browser.newContext({ viewport: { width, height: 720 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(process.env.CI ? 15000 : 5000);
  const errors = [], calls = [], reviews = [];
  let removed = false, matched = false, changed = false, pending, revoked = false, photoMode = false, photoForbidden = false;
  const photoReads = [];
  let elapsedSeconds = 0;
  const matchIds = [43, 34, 41, 43, 74, 98];
  const sameTitle = '同名报道';
  const focusReports = [123, 124, 125].map(id => ({ id, title: sameTitle, url: `https://news.test/report-${id}`, version: originalVersion }));
  const focusFragments = ['甲独有要点。\n\n两版共有。\n\n待人工校订。', '乙独有全文。\n\n两版共有。', '丙也命中。']
    .map((text, index) => `${text}\n${focusReports[index].url}`);
  let reportSearch = false;
  const mainAlbum = { projectId: 71, title: '会务相册', sectionId: 8, sectionName: '开幕' };
  const secondAlbum = { projectId: 72, title: '融媒体相册', sectionId: null, sectionName: null };
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin === origin && req.method() === 'POST' && p === '/api/ai/news/check') {
      reviews.push(req.postDataJSON());
      const source = { assetId: 123, title: '官网论坛活动报道', channel: '官网', url: 'https://news.test/post' };
      return route.fulfill({ json: reviews.length === 1 ? {
        issues: [{ type: 'activity_speaker', message: '请核对这段发言的归属', found: '李明', expect: '周雨',
          assetId: 123, snippet: '李明表示，大家要坚持学习。', evidence: '周雨表示，大家要坚持学习。' }],
        forbiddenHits: [{ word: '测试用词', snippet: '普通规则提醒' }],
        activity: { status: 'available', mode: 'selected', sources: [source] },
      } : { activity: { status: 'ambiguous', sources: [] }, issues: [] } });
    }
    if (url.origin === origin && req.method() === 'POST' && p === '/api/photos/station-items') {
      if (req.headers()['x-mamage-unit-id'] !== '11') errors.push('照片工作空间错误');
      const { photoIds: ids, projection } = req.postDataJSON();
      // photo_station caps station URLs at 300 seconds. Editor URLs use the normal media lifetime.
      const expires = elapsedSeconds + (projection === 'editor' ? 14400 : 300);
      photoReads.push(ids);
      return route.fulfill({ json: { items: ids.toReversed().flatMap(id => {
        if (id === 74 || (id === 41 && revoked)) return [];
        return [{ id, projectId: id === 98 ? 72 : 71,
          url: '/original-' + id + '.jpg', thumbUrl: '/thumb-' + id + '.jpg?expires=' + expires, originalFilename: '原片-' + id }];
      }) } });
    }
    if (req.method() !== 'GET') errors.push(req.method() + ' ' + p);
    if (url.origin !== origin) return route.abort();
    if (p.startsWith('/thumb-')) {
      if (elapsedSeconds > Number(url.searchParams.get('expires'))) return route.fulfill({ status: 403 });
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"/>' });
    }
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(p);
    if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (p.startsWith('/api/activity-assets/')) {
      if (req.headers()['x-mamage-unit-id'] !== '11') errors.push('工作空间错误');
      const key = p.slice('/api/activity-assets'.length) + url.search;
      calls.push(key);
      if (key === '/albums/71/article-photos?cached=1&assetId=123') {
        if (photoForbidden) return route.fulfill({ status: 403, json: { message: '无本册照片权限' } });
        return route.fulfill({ json: { matches: [{ id: 123, state: 'ready', photoIds: matchIds }] } });
      }
      if (removed) return route.fulfill({ status: 404, json: { message: '已移除' } });
      if (p.endsWith('/search')) {
        assert.equal(url.searchParams.get('preview'), '1');
        reportSearch = true;
        return route.fulfill({ json: { events: [{ id: 24, name: '同名报道联动', albums: [mainAlbum, secondAlbum],
          reports: [focusReports[0], focusReports[2]] }] } });
      }
      if (key === '/events?photoIds=34,35') return route.fulfill({ json: matched ? {
        events: [
          { id: 24, name: '跨册论坛', linkedCount: 2, albums: [mainAlbum, secondAlbum], matchedPhotoIds: [34, 35] },
          { id: 25, name: '部分活动', linkedCount: 1, albums: [mainAlbum, secondAlbum], matchedPhotoIds: [35] },
        ],
        photos: [
          { photoId: 34, projectId: 71, originalFilename: '开场.JPG' },
          { photoId: 35, projectId: 72, originalFilename: null },
        ],
      } : { events: [], photos: [] } });
      if (p.endsWith('/events')) return route.fulfill({ json: { events: [{ id: 24, name: '论坛', linkedCount: 2, albums: [] }] } });
      if (p.endsWith(materialPath)) {
        const assetId = url.searchParams.get('assetId');
        const ifVersion = url.searchParams.get('ifVersion');
        if (url.searchParams.get('versioned') !== '1') errors.push('资料请求缺少版本协商');
        if (reportSearch) {
          if (ifVersion === originalVersion) return route.fulfill({ json: { unchanged: true } });
          if (url.searchParams.has('catalog')) return route.fulfill({ json: { sources: focusReports } });
          if (url.searchParams.has('attribute')) {
            let start = 0;
            const sources = focusReports.map((source, index) => {
              const range = { ...source, start, end: start + focusFragments[index].length };
              start = range.end + 2;
              return range;
            });
            return route.fulfill({ json: { text: focusFragments.join('\n\n'), sources, version: originalVersion } });
          }
          const index = focusReports.findIndex(source => source.id === Number(assetId));
          if (index >= 0) return route.fulfill({ json: { ...focusReports[index], text: focusFragments[index] } });
        }
        if (url.searchParams.get('sources') === '1') {
          const sources = [{ id: 123, title: '论坛报道'.repeat(30), channel: '官网', stale: true }, { id: 124, title: '次日报道' }];
          return route.fulfill({ json: url.searchParams.has('catalog') ? { sources } : { text: '两篇报道要点', sources } });
        }
        if (assetId === '124') return route.fulfill({ json: { text: summary, title: '次日报道', hasOriginal: false } });
        if (assetId === '123') {
          const preview = changed ? {
            text: '重新确认的节选', title: '论坛报道', url: 'https://news.test/post',
            hasOriginal: true, partial: true, version: changedVersion,
          } : {
            text: photoMode ? photoArticle : original, title: '论坛报道', url: 'https://news.test/post',
            hasOriginal: true, stale: true, version: originalVersion,
          };
          const reply = () => route.fulfill({ json: ifVersion === preview.version ? { unchanged: true } : preview });
          return pending ? pending.promise.then(reply) : reply();
        }
      }
      errors.push(key);
    }
    return route.fulfill({ json: { list: [] } });
  });
  const field = page.locator('#news-source-material');
  const dialog = page.getByRole('dialog');
  const append = button(dialog, '追加到写作材料');
  const open = button(page, '取用活动资料');
  const range = dialog.getByRole('combobox');
  await page.goto(origin + '/denied');
  await field.waitFor({ state: 'attached' });
  assert.equal(await dialog.count(), 0);
  await page.goto(origin + '/direct');
  await dialog.getByText(original, { exact: true }).waitFor();
  assert.deepEqual(calls, [article]);
  assert.equal(await range.count(), 0);
  assert.equal(await dialog.getByRole('link').getAttribute('href'), 'https://news.test/post');
  await dialog.getByText(/原文已更新/).waitFor();
  await button(dialog, '取消').click();
  assert.equal(await field.inputValue(), '原材料');
  assert.ok(await field.isHidden());
  await button(page, '补充材料 / 重新生成').click();
  await open.click();
  await dialog.getByText(/所选照片暂无/).waitFor();
  assert.equal(calls.at(-1), '/events?photoIds=34,35');
  await button(dialog, '全部活动').click();
  await button(dialog, '预览资料').waitFor();
  assert.equal(calls.at(-1), '/events?q=');
  await page.keyboard.press('Escape');

  await page.goto(origin + '/direct');
  await append.click();
  assert.equal(calls.at(-1), article + '&ifVersion=' + originalVersion);
  await field.waitFor();
  assert.equal(await field.inputValue(), '原材料\n\n' + original);
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).formValues.sourceMaterial.includes('确认时的原文'));
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.fixture).channelContent.press_release.markdownText), '已有正文');
  assert.equal(await dialog.count(), 0);
  const review = page.getByRole('region', { name: '稿件核对' });
  const check = button(page, '核对当前稿');
  await check.click();
  await review.getByText(/周雨表示/).waitFor();
  assert.equal(reviews[0].title, '旧标题');
  assert.deepEqual(reviews[0].photoIds, [34, 35]);
  assert.deepEqual(reviews[0].form.activitySources, [{
    eventId: 24, assetId: 123, url: 'https://news.test/post', title: '论坛报道', version: originalVersion,
    excerpts: ['论坛报道\n出处：官网', '确认时的原文'],
  }]);
  assert.equal(await review.getByRole('link').first().getAttribute('href'), 'https://news.test/post');
  assert.ok(await review.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.waitForFunction(() => localStorage.fixture.includes('普通规则提醒'));
  assert.ok(!await page.evaluate(() => localStorage.fixture.includes('周雨表示') || localStorage.fixture.includes('官网论坛活动报道')));
  await button(review, '收起').click();
  await button(page, '展开待核对项').click();
  await field.fill('删除引用');
  await review.getByText('普通规则提醒').waitFor();
  assert.equal(await review.getByRole('link').count(), 0);
  assert.equal(await review.getByText(/周雨表示/).count(), 0);
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).formValues.sourceMaterial === '删除引用');
  assert.ok(!await page.evaluate(() => localStorage.fixture.includes('周雨表示')));
  await check.click();
  await review.getByText(/涉及多个场次/).waitFor();
  assert.equal(reviews[1].form.activitySources, undefined);
  assert.equal(await review.getByRole('link').count(), 0);

  await page.goto(origin + '/direct');
  await dialog.getByText(original, { exact: true }).waitFor();
  changed = true;
  await append.click();
  await dialog.getByText(/资料已变化/).waitFor();
  await dialog.getByText('仅存部分原文').waitFor();
  assert.equal(calls.at(-1), article + '&ifVersion=' + originalVersion);
  assert.equal(await field.inputValue(), '原材料');
  changed = false;
  pending = Promise.withResolvers();
  await append.click();
  await button(dialog, '正在核对资料…').waitFor();
  assert.equal(calls.at(-1), article + '&ifVersion=' + changedVersion);
  await button(dialog, '取消').click();
  pending.resolve();
  pending = null;
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), '原材料');

  await page.reload();
  await dialog.getByText(original, { exact: true }).waitFor();
  removed = true;
  await append.click();
  await dialog.getByRole('alert').waitFor();
  assert.ok(await append.isDisabled());
  assert.equal(await field.inputValue(), '原材料');
  await page.reload();
  await dialog.getByRole('alert').waitFor();
  assert.ok(await append.isDisabled());

  removed = false;
  matched = true;
  await page.goto(origin + '/photos');
  await field.fill('字'.repeat(19999));
  await open.click();
  const full = dialog.getByRole('article', { name: '跨册论坛', exact: true });
  const partial = dialog.getByRole('article', { name: '部分活动', exact: true });
  await full.getByText('覆盖所选 2 / 2 张照片', { exact: true }).waitFor();
  assert.equal(await partial.getByText('覆盖所选 1 / 2 张照片', { exact: true }).count(), 1);
  assert.equal(await full.getByText('开场.JPG', { exact: true }).count(), 1);
  assert.equal(await full.getByText('照片 #35', { exact: true }).count(), 1);
  assert.equal(await full.getByText('会务相册 · 开幕', { exact: true }).count(), 1);
  assert.equal(await partial.getByText('融媒体相册 · 整册', { exact: true }).count(), 1);
  assert.equal(await partial.getByText('开场.JPG', { exact: true }).count(), 0);
  assert.equal(await partial.getByText('会务相册 · 开幕', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(/刊用需核对报道配图/).count(), 1);
  const beforeCatalog = calls.length;
  await button(full, '预览资料').click();
  await range.waitFor();
  assert.deepEqual(calls.slice(beforeCatalog), [materialPath + '?versioned=1&sources=1&catalog=1']);
  assert.equal(await dialog.getByText('两篇报道要点').count(), 0);
  assert.equal(await dialog.getByText(/刊用需核对报道配图/).count(), 1);
  assert.equal(await dialog.getByText('覆盖所选 2 / 2 张照片', { exact: true }).count(), 1);
  assert.equal(await range.getByRole('option', { name: '活动全部要点' }).count(), 1);
  assert.equal(await range.inputValue(), '');
  const beforeSwitch = calls.length;
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  for (const value of ['123', '124', '123']) {
    await range.evaluate((select, id) => {
      select.value = id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await page.clock.runFor(30);
  }
  assert.deepEqual(calls.slice(beforeSwitch), [], 'each intermediate selection stays local');
  await page.clock.runFor(120);
  await page.clock.resume();
  await dialog.getByText(original, { exact: true }).waitFor();
  assert.deepEqual(calls.slice(beforeSwitch), [article], 'rapid A → B → A issues one full-text request');
  assert.ok(await append.isDisabled());
  const multipleAlbums = dialog.getByRole('region', { name: '本册匹配照片' });
  const toggleMatches = button(multipleAlbums, '同时选用本册匹配照片');
  await toggleMatches.click();
  const matchAlbum = multipleAlbums.getByRole('combobox', { name: '匹配照片所在相册' });
  assert.equal(await matchAlbum.inputValue(), '');
  assert.deepEqual(await matchAlbum.getByRole('option').allTextContents(), ['选择相册', '会务相册', '融媒体相册']);
  assert.equal(calls.filter(call => call.includes('article-photos')).length, 0);
  await toggleMatches.click();
  await matchAlbum.waitFor({ state: 'detached' });
  assert.ok(await dialog.evaluate(el => [el, ...el.querySelectorAll('.mamage-modal-body, .mamage-modal-footer')]
    .every(node => node.scrollWidth <= node.clientWidth)));
  await page.keyboard.press('Escape');
  assert.equal(await field.inputValue(), '字'.repeat(19999));
  await field.fill('旧材料');
  await open.click();
  await button(full, '预览资料').click();
  await range.selectOption('124');
  await dialog.getByText('未存原文，提供已确认摘要').waitFor();
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), '旧材料\n\n' + summary);
  photoMode = true;
  await page.goto(origin + '/matched-photos');
  const chooser = dialog.getByRole('region', { name: '本册匹配照片' });
  await dialog.getByText(photoArticle, { exact: true }).waitFor();
  const openMatches = button(chooser, '同时选用本册匹配照片');
  const selectAll = button(chooser, '全选可用配图');
  const clearPicked = button(chooser, '清空本次选用');
  assert.equal(calls.filter(call => call.includes('article-photos')).length, 0);
  photoForbidden = true;
  await openMatches.click();
  await chooser.getByRole('alert').getByText('无本册照片权限').waitFor();
  assert.equal(await selectAll.count(), 0);
  assert.deepEqual(photoReads, []);
  photoForbidden = false;
  await button(chooser, '刷新本册匹配').click();
  await chooser.getByText('本册可用 3 张 · 已在写作材料 1 张 · 本次选用 0 张').waitFor();
  assert.deepEqual(photoReads[0], [43, 34, 41, 74, 98]);
  assert.deepEqual(await chooser.getByRole('listitem').allTextContents(), [
    '1. 原片-43', '2. 原片-34（已在写作材料）', '3. 原片-41',
  ]);
  assert.ok(await chooser.getByRole('checkbox', { name: /原片-34/ }).isDisabled());
  await selectAll.click();
  await chooser.getByText(/本次选用 2 张/).waitFor();
  await clearPicked.click();
  assert.equal(await chooser.getByRole('checkbox', { checked: true }).count(), 1);
  assert.ok(await chooser.getByRole('checkbox', { name: /原片-34/ }).isChecked());
  await selectAll.click();
  assert.equal(photoReads.length, 1, '勾选和清空不重新取图');
  assert.equal(await field.inputValue(), '原材料');
  revoked = true;
  await append.click();
  await dialog.getByRole('alert').getByText('部分照片已不可用，请重新选择').waitFor();
  assert.deepEqual(photoReads.at(-1), [43, 41]);
  assert.equal(await field.inputValue(), '原材料');

  revoked = false;
  await openMatches.click();
  await selectAll.click();
  await openMatches.click();
  await openMatches.click();
  await chooser.getByText(/本次选用 0 张/).waitFor();
  assert.equal(await chooser.getByRole('checkbox', { checked: true }).count(), 1);
  await selectAll.click();
  const beforeReorder = photoReads.length;
  [matchIds[0], matchIds[2]] = [matchIds[2], matchIds[0]];
  await append.click();
  await dialog.getByText('本册匹配已变化，请重新选择照片').waitFor();
  assert.equal(photoReads.length, beforeReorder);
  assert.equal(await field.inputValue(), '原材料');
  [matchIds[0], matchIds[2]] = [matchIds[2], matchIds[0]];
  await openMatches.click();
  await chooser.getByRole('checkbox', { name: /原片-41/ }).check();
  await selectAll.click();
  await button(dialog, '选段追加').click();
  const excerpt = page.getByRole('dialog', { name: '选择报道原文段落' });
  await excerpt.waitFor();
  await page.keyboard.press('Escape');
  await excerpt.waitFor({ state: 'hidden' });
  await dialog.waitFor();
  await button(dialog, '选段追加').click();
  await excerpt.getByRole('checkbox', { name: '第三段原文。' }).check();
  await excerpt.getByRole('checkbox', { name: '第一段原文。' }).check();
  await button(excerpt, '确认选段').click();
  await excerpt.waitFor({ state: 'hidden' });
  await dialog.getByText(/已选摘录/).waitFor();
  pending = Promise.withResolvers();
  const versionRead = page.waitForRequest(request => request.url().includes('ifVersion=' + originalVersion));
  const matchRead = page.waitForResponse(response => response.url().includes('/article-photos?cached=1&assetId=123'));
  const beforeConfirmation = photoReads.length;
  await append.click();
  await Promise.all([versionRead, matchRead]);
  assert.equal(photoReads.length, beforeConfirmation, 'match and version overlap, originals wait for both');
  await button(dialog, '正在核对资料…').waitFor();
  assert.ok(await clearPicked.isDisabled());
  await field.evaluate(el => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '其他操作刚追加的材料');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  pending.resolve();
  pending = null;
  await dialog.getByRole('alert').getByText('写作材料已变化，请核对后重新追加').waitFor();
  assert.equal(await field.inputValue(), '其他操作刚追加的材料');
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), '其他操作刚追加的材料\n\n第一段原文。\n\n第三段原文。\n\nhttps://news.test/post');
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).selectedPhotos.length === 5);
  const saved = await page.evaluate(() => JSON.parse(localStorage.fixture));
  assert.deepEqual(saved.selectedPhotos.map(photo => String(photo.id)), ['34', '35', 'local-file', '43', '41']);
  assert.deepEqual(saved.selectedPhotos.slice(-2).map(photo => photo.url), ['/original-43.jpg', '/original-41.jpg']);
  assert.deepEqual(saved.formValues.activitySources, [{
    eventId: 24, assetId: 123, url: 'https://news.test/post', title: '论坛报道', version: originalVersion,
    excerpts: ['第一段原文。\n\n第三段原文。'],
  }]);
  assert.equal(saved.channelContent.press_release.markdownText, '已有正文');

  // Keep the last hand-picked image, then fill only the remaining places in report order.
  const extraIds = Array.from({ length: 26 }, (_, index) => 100 + index);
  matchIds.push(...extraIds);
  await page.goto(origin + '/matched-photos');
  await openMatches.click();
  await chooser.getByRole('checkbox', { name: /原片-125/ }).check();
  await button(chooser, '按顺序再选 26 张').click();
  await chooser.getByText('已达稿件配图上限').waitFor();
  assert.ok(await chooser.getByRole('checkbox', { name: /原片-124/ }).isDisabled());
  assert.ok(await chooser.getByRole('checkbox', { name: /原片-125/ }).isChecked());
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(photoReads.at(-1), [43, 41, ...extraIds.slice(0, 24), 125]);
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).selectedPhotos.length === 30);

  elapsedSeconds = 301;
  await page.goto(origin + '/matched-photos?restore');
  await openMatches.click();
  await chooser.getByText('本册可用 29 张 · 已在写作材料 28 张 · 本次选用 0 张').waitFor();
  await chooser.getByText('已达稿件配图上限').waitFor();
  assert.equal(await chooser.getByRole('checkbox', { disabled: false }).count(), 0);
  assert.equal(await chooser.getByRole('checkbox', { checked: true }).count(), 28);
  assert.equal(await selectAll.count(), 0);
  await button(dialog, '取消').click();
  await button(page, '补充材料 / 重新生成').click();
  const restored = page.locator('.news-photo-strip img').nth(3);
  await restored.scrollIntoViewIfNeeded();
  assert.ok(await restored.evaluate(img => img.decode().then(() => true, () => false)),
    '追加的第 43 号匹配图在 301 秒后重开稿件仍应可见');

  // One photo slot remains. Reusing the same report adds no text, even at the text limit.
  await button(page, '移除配图 30').click();
  const currentText = await field.inputValue();
  const fullText = '字'.repeat(20000 - currentText.length - 2) + '\n\n' + currentText;
  await field.fill(fullText);
  await page.waitForFunction(() => {
    const draft = JSON.parse(localStorage.fixture);
    return draft.selectedPhotos.length === 29 && draft.formValues.sourceMaterial.length === 20000;
  });
  await page.reload();
  await openMatches.click();
  await button(chooser, '按顺序再选 1 张').click();
  assert.ok(await chooser.getByRole('checkbox', { name: /原片-124/ }).isChecked());
  assert.ok(await append.isEnabled(), '已在材料中的同篇全文不应重复占用字数，仍可补图');
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), fullText);
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).selectedPhotos.length === 30);
  const updated = await page.evaluate(() => JSON.parse(localStorage.fixture));
  assert.deepEqual(updated.selectedPhotos.map(photo => String(photo.id)),
    ['34', '35', 'local-file', '43', '41', ...extraIds.slice(0, 25).map(String)]);
  assert.equal(updated.formValues.activitySources.length, 1);
  assert.equal(updated.channelContent.press_release.markdownText, '已有正文');

  const showHits = async () => {
    await open.click();
    await dialog.getByText('按报道', { exact: true }).click();
    await dialog.getByRole('textbox', { name: '报道标题、正文、要点或链接' }).fill('检索正文里的词');
    await button(dialog, '搜索').click();
    await dialog.getByText('命中 2 篇报道', { exact: true }).waitFor();
    await button(dialog, '预览资料').click();
    await dialog.getByRole('option', { name: '命中报道要点' }).waitFor({ state: 'attached' });
  };
  await page.goto(origin + '/photos');
  await showHits();
  assert.equal(await range.inputValue(), '');
  await button(dialog, '预览命中报道要点').click();
  await dialog.getByText(/甲独有要点/).waitFor();
  assert.equal(await dialog.getByText(/乙独有全文/).count(), 0);
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  const matchedMaterial = '原材料\n\n' + focusFragments[0] + '\n\n' + focusFragments[2];
  assert.equal(await field.inputValue(), matchedMaterial);
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).formValues.activitySources?.length === 2);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.fixture).formValues.activitySources.map(ref => ref.assetId)), [123, 125]);
  await showHits();
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), matchedMaterial);

  await showHits();
  await range.selectOption({ label: `${sameTitle} · #124` });
  await dialog.getByText(/乙独有全文/).waitFor();
  await append.click();
  await dialog.waitFor({ state: 'hidden' });
  await field.fill((await field.inputValue()).replace('待人工校订。', '已手工校订。'));
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).formValues.sourceMaterial.includes('已手工校订'));
  const secondTab = await context.newPage();
  await secondTab.goto(origin + '/restore-tab');
  const secondMaterial = secondTab.locator('#news-source-material');
  await secondMaterial.waitFor({ state: 'attached' });
  const olderText = await secondMaterial.inputValue();
  assert.match(olderText, /甲独有要点/);
  await page.getByText('引用报道（3）', { exact: true }).click();
  await button(page, '移除引用 123').click();
  await button(page, '确认移除').click();
  await page.getByText(/无法确认出处的材料已保留/).waitFor();
  assert.doesNotMatch(await field.inputValue(), /甲独有要点/);
  assert.match(await field.inputValue(), /已手工校订/);
  assert.match(await field.inputValue(), /两版共有/);
  await page.waitForFunction(() => JSON.parse(localStorage.fixture).formValues.activitySources.length === 2);
  await secondMaterial.fill(olderText + '\n另一标签尚未保存');
  await secondTab.getByText(/本机已有其他版本，未覆盖/).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.fixture).formValues.activitySources.map(ref => ref.assetId)), [125, 124]);
  await secondTab.close();
  assert.deepEqual(errors, []);
  await context.close();
  console.log('写稿活动资料验证通过', width);
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const width of [1280, 320]) await verify(browser, app, width);
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
