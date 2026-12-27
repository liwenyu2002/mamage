const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const { normalizeUrl } = require('../../server/lib/activity_values');
const root = path.resolve(__dirname, '..');
const origin = 'http://album.test';
const project = { id: 8, name: '秋季论坛', eventDate: '2026-09-23', photos: [] };
const section = { id: 17, name: '圆桌交流' };
const report = { title: '论坛回顾 · ' + 'A'.repeat(90), url: 'https://example.org/review', channel: '公众号',
  articleId: 7, revisionId: 32, publishedAt: '2026-10-10', summary: '迟发报道' };
const hint = { title: '秋季论坛开幕', url: 'https://example.org/forum', channel: '官网新闻',
  publishedAt: '2026-09-24', summary: '开幕式要点', reason: '活动名称与日期吻合' };
const noteUrl = 'https://www.xiaohongshu.com/explore/6ad78f03000000002a00da92';
const trackedNote = noteUrl.replace('/explore/', '/discovery/item/') + '?xsec_token=PRIVATE&from=share#secret';
const shortNote = 'https://xhslink.com/o/AbC123';
const shareText = '论坛花絮 🍁 ... http://xhslink.com/o/AbC123?share_id=PRIVATE 复制后打开【小红书】查看笔记！';
const webNote = { id: 12, title: '论坛回顾 #1 & 问答', channel: '小红书', url: trackedNote,
  sourceLabel: '全网报道', fromWeb: true };
const webHint = { ...hint, sourceLabel: '全网报道', fromWeb: true, reportKey: 'e'.repeat(64),
  reason: '疑似同场：报道提到的会议名称、举办日期和主办单位与本册一致，但未注明具体环节，请核对是否为同一场活动。' };
const refreshedHint = { ...webHint, reportKey: 'f'.repeat(64), title: '秋季论坛现场回顾',
  url: 'https://mp.weixin.qq.com/s/forum23', channel: '公众号', sourceLabel: '公众号', fromSubscription: true };
const intelReports = [
  { ...hint, intelId: 7, version: 'a'.repeat(64) },
  { ...hint, intelId: 8, version: 'b'.repeat(64), title: '圆桌交流实录', url: 'https://example.org/talk' },
];
const meeting = { name: '2026 团代会', eventDate: null, date: '2026-07-20', createdAt: '2026-07-20' };
const suggestedEvent = { name: '共青团北京中关村学院第一次代表大会', date: '2026-07-14' };
const repost = { reportKey: 'c'.repeat(64), title: suggestedEvent.name + '胜利召开', url: 'https://example.org/repost',
  channel: '其他', sourceLabel: '搜狐转载', publishedAt: '2026-07-15', summary: '会议回顾', reason: '活动名称和日期吻合' };
const otherReport = { ...repost, reportKey: 'd'.repeat(64), title: '另一期报道', url: 'https://example.org/other', sourceLabel: undefined };
const photoAlbum = { assetId: 12, projectId: 41, title: '论坛花絮', count: 4, version: 'v1',
  previews: [701, 702, 703, 704].map(id => ({ id, thumbUrl: `/p/related/${id}.jpg?size=thumb` })) };
const dateAlbum = { assetId: 13, projectId: 42, title: '秋季论坛开幕式', day: '2026-09-23', count: 0, version: 'v2', previews: [] };
const anotherAlbum = { assetId: 12, projectId: 43, title: '论坛分会场' + 'A'.repeat(60), count: 2, version: 'v3' };
const material = '论坛回顾\n来源 https://example.org/review';
const coverKey = '1'.repeat(64), discussionKey = 'a'.repeat(64), missingKey = 'f'.repeat(64);
const literalText = '<img src="https://example.org/tracker"> 是一段原文';
const imageResponse = { contentType: 'image/svg+xml',
  body: '<svg width="240" height="160" xmlns="http://www.w3.org/2000/svg"><rect width="240" height="160" fill="#146"/></svg>' };

// Render the album and its real controls without starting a dev server or loading local env files.
async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/activity-panel-test.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    // Keep React's duplicate-key diagnostics for lists with multiple trusted candidates.
    define: { 'process.env.NODE_ENV': JSON.stringify('development') },
    plugins: [{
      name: 'album-component-entry',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id === input) return `
          import React from 'react';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import { bindTabWorkspace, setToken } from './services/sessionToken';
          import './ui/navigation.css';
          import ProjectDetail from './ProjectDetail';
          import './ui/darkTheme.css';
          if (window.testReader) {
            setToken('reader-session');
            bindTabWorkspace({ 'x-mamage-unit-id': '11' });
          }
          const app = createAppRoot();
          window.renderProject = id => app.render(<ProjectDetail projectId={id} shareUnitId={11} compactHeader={window.innerWidth <= 1024}
            currentUser={{ id: 5, permissions: window.allowed ? ['ai.generate'] : [] }} />);
          window.renderProject(8);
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

function fixture({ intel, readOnly, articles, layout, canReview, noDate, canSuggestAlbums, related, notes, web }) {
  const discovery = articles === 'empty';
  const calls = [];
  const first = { id: 21, name: '第一场', date: null, canEdit: true, sectionId: 9, needsReview: true,
    sectionName: '原环节已删除，待重新选定', linkedCount: 0 };
  const second = { id: 22, name: '只读场次', canEdit: false, date: '2026-02-01', sectionId: null, linkedCount: 1, intelCount: 99 };
  const album = { canEdit: !readOnly, canSuggestAlbums, sections: [section], events: intel || discovery ? [] : [first] };
  if (intel) album.intelHints = [hint, { ...hint }];
  if (web) album.monitorHints = [web === 'directory' ? { ...webHint, fromDirectory: true } : webHint];
  else if (discovery) {
    album.suggestedEvent = noDate ? { date: null } : suggestedEvent;
    album.monitorHints = [report, { ...report }, repost, { ...repost, url: 'https://example.org/same' }];
    album.intelHints = [intelReports[0], { ...intelReports[1], url: report.url }];
  }
  const assets = related === 'panel' ? [{ ...hint, id: 1, state: 'pending' }] : [];
  const targets = [{ id: 21, name: '第一场', version: 'v1', albumCount: 1 },
    { id: 24, name: '第二场', version: 'v2', albumCount: 2 }];
  let rejectNext = false;
  function respond(url, method, body) {
    const route = url.pathname.slice('/api/activity-assets'.length);
    calls.push({ method, path: route + url.search, body });
    if (notes && route === '/albums/8/articles') {
      if (method === 'GET') return { canReview: true, editableEvents: targets.slice(0, 1),
        articles: [webNote, ...assets] };
      if (method === 'POST') {
        assets.push({ ...body, id: 13, state: 'linked' });
        return { id: 13 };
      }
    }
    if (notes && route === '/albums/8/articles/12') return { blocks: [{ type: 'paragraph', text: '已存档的笔记正文' }] };
    if (notes && route === '/events/21/candidates') return { candidates: [webNote] };
    if (articles === 'edit' && route === '/albums/8/articles') {
      if (method === 'GET') return { canReview: true, canSuggestAlbums, editableEvents: targets,
        articles: [{ ...hint, eventId: 22, id: 13 }, ...assets.filter(a => a.state === 'linked')] };
      if (method === 'POST') {
        assert.equal(body.eventId, 24);
        assert.equal(body.version, 'v2');
        if (assets.length) {
          if (body.previousState !== 'excluded') throw Error('该链接曾被移除');
          assert.equal(body.url, assets[0].url);
          assets[0].state = 'linked';
        } else assets.push({ ...body, id: 12, state: 'linked' });
        return { id: 12, state: 'linked' };
      }
    }
    if (articles === 'edit' && method === 'DELETE' && route === '/albums/8/articles/12') {
      assert.deepEqual(body, { eventId: 24, version: 'v2' });
      assets[0].state = 'excluded';
      return { id: 12, state: 'excluded' };
    }
    if (method === 'GET') {
      // Include explicitly excluded rows to ensure they cannot trigger a match.
      if (route === '/albums/8/articles' && discovery) return { canReview, canSuggestAlbums,
        pendingWeb: web ? 1 : 0,
        articles: assets.map(item => ({ ...item, channel: '公众号', sourceLabel: '搜狐转载' })) };
      if (route === '/albums/8/articles') return { canReview: true, canSuggestAlbums, pendingWeb: articles === 'many' ? 2 : 0,
        articles: [{ ...report, id: 12, url: layout ? wechatUrl : report.url }, { ...hint, id: 13 }] };
      if (route === '/albums/9/articles') return { articles: [{ ...hint, id: 12, title: '新相册的报道' }] };
      if (route === '/albums/9/article-photos') return { matches: [{ id: 12, state: 'empty', photoIds: [] }] };
      if (route === '/albums/8/article-photos' && discovery) return { matches: [
        { id: 12, photoIds: [103, 101, 102], state: 'ready' },
      ] };
      if (route === '/albums/8/article-photos') return { matches: [
        { id: 12, photoIds: articles === 'many' ? [103, 101, 102, 104, 105] : [103, 3000, 101], state: 'ready' },
        { id: 13, photoIds: [], state: 'unavailable' },
      ] };
      if (route === '/albums/8') return album;
      if (route === '/events') {
        assert.equal(url.searchParams.get('attach'), '1');
        return { events: [{ ...first, albums: [] }] };
      }
      if (route === '/events/22') return { ...second, albums: [], assets: [
        { ...report, id: 14, state: 'linked', stale: true }, { ...report, id: 15, title: '不可见报道', state: 'pending' },
      ] };
      if (route === '/events/23') return { id: 23, canEdit: false, assets: [], albums: [] };
      // Include reviewed rows and duplicates to exercise client-side merging across sources.
      if (route === '/events/21/candidates' && web) return { candidates: [] };
      if (route === '/events/21/candidates' && intel) return { candidates: [report, ...intelReports,
        { ...intelReports[0], url: 'https://example.org/updated' }, { ...intelReports[1], intelId: 9, url: report.url }] };
      if (route === '/events/21/candidates') return { candidates: assets.some(item => item.articleId) ? [] :
        [{ ...report, reason: '活动名称和时间吻合' }] };
      if (route === '/events/21') return { ...first, albums: [], assets };
      if (route === '/events/30' && discovery) return { id: 30, canEdit: true, assets, albums: [] };
      if (route === '/events/30/candidates' && discovery) return { candidates: [
        repost, { ...repost, url: 'https://example.org/same' }, otherReport, report, intelReports[0],
      ] };
      if (route === '/events/30') return { id: 30, canEdit: true, assets: [], albums: [] };
      if (route === '/events/30/candidates') return { candidates: [] };
      if (route === '/events/21/material' || route === '/events/22/material') return { text: material };
    }
    if (method === 'DELETE' && route === '/albums/8/events/21') {
      album.events = [];
      return { id: 21 };
    }
    if (web && method === 'POST' && route === '/albums/8/articles') {
      if (body.reportKey === webHint.reportKey) {
        album.monitorHints = [refreshedHint];
        return { error: 'CONFLICT', message: '报道已过期，请重新核对' };
      }
      // Another event now comes first. The panel must select eventId, not the asset id.
      album.events = [second, { id: 30, name: meeting.name, canEdit: true, linkedCount: 1 }];
      const result = { id: 12, eventId: 30, state: 'linked' };
      assets.push({ ...refreshedHint, ...result });
      return result;
    }
    if (method === 'POST' && route === '/albums/8/events') {
      if (body.eventId) {
        album.events = [{ ...first, needsReview: false, sectionId: body.sectionId, sectionName: section.name }];
        if (intel) album.events[0].intelCount = intelReports.length;
        if (web) assets.push({ ...webHint, id: 12, state: 'pending' });
        return { id: body.eventId };
      }
      album.events.push({ id: 30, ...body, linkedCount: 0, canEdit: true });
      if (!discovery) album.events.push(second, { id: 23, name: '权限变更场次', canEdit: true, intelCount: 2 });
      return { id: 30 };
    }
    if (method === 'POST' && route === '/events/30/assets' && discovery) {
      const source = [repost, otherReport].find(item => item.reportKey === body.reportKey);
      assert.ok(source);
      const id = source === repost ? 12 : 13;
      const { title, url, channel, publishedAt } = source;
      assets.push({ id, title, url, channel, publishedAt, state: body.state });
      return { id };
    }
    if (method === 'POST' && route === '/events/21/assets') {
      if (rejectNext) { rejectNext = false; throw Error('此链接已收录'); }
      const id = assets.length + 1;
      if (body.intelId) {
        const { version, ...source } = intelReports.find(item => item.intelId === body.intelId);
        assets.push({ ...source, id, state: body.state });
        album.events[0].intelCount--;
      } else assets.push(body.articleId ? { ...report, id, state: body.state } :
        { ...body, url: normalizeUrl(body.url), id, state: 'pending' });
      return { id };
    }
    if (method === 'PATCH' && route.startsWith('/events/21/assets/')) {
      const row = assets.find(item => item.id === Number(route.split('/').pop()));
      assert.equal(body.previousState, row.state);
      row.state = body.state;
      return { id: row.id };
    }
    throw Error('未预期的请求 ' + method + ' ' + route);
  }
  return { calls, respond, reject: () => { rejectNext = true; } };
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const tab = (scope, name) => scope.getByRole('radio', { name, exact: true });

const wechatUrl = 'https://mp.weixin.qq.com/s/forum';
const carousel = `<svg style="display:block;pointer-events:none" viewBox="0 0 1080 720">
  <g><foreignObject width="100%" height="100%"><svg viewBox="0 0 1080 720" style="width:100%;background-size:cover" data-article-bg="${coverKey}"></svg></foreignObject></g>
  <g><foreignObject width="100%" height="100%"><svg viewBox="0 0 1080 720" style="width:100%;background-size:cover" data-article-bg="${discussionKey}"></svg></foreignObject>
  <animateTransform attributeName="transform" type="translate" values="0 0;0 0;-1080 0;-1080 0" dur="9s" begin="0s" repeatCount="indefinite"></animateTransform></g>
</svg>`;
const readerLayout = `<section style="color:rgb(69,55,51);padding:8px"><strong>原文标题</strong>
  <img data-article-image="${coverKey}" alt="" style="width:100%;border-radius:8px">
  <p style="margin-bottom:1200px">图下原文</p>
  ${carousel}
  <section style="height:80px;background-size:cover" data-article-bg="${missingKey}"></section>
  ${carousel}
  <section style="height:80px;background-size:cover" data-article-bg="${coverKey}"></section>
</section>`;

async function mockReader(page, data, { dark, layout }) {
  let markup = readerLayout;
  data.setLayout = html => { markup = html; };
  const matches = Promise.withResolvers();
  data.showMatches = async list => {
    await list.getByText('加载中…').waitFor();
    assert.equal(await list.locator('article').count(), 0);
    assert.equal(await page.getByRole('dialog').count(), 0);
    matches.resolve();
  };
  await page.addInitScript(dark => {
    window.testReader = true;
    localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark }));
    const revoke = URL.revokeObjectURL;
    window.revoked = [];
    URL.revokeObjectURL = url => { window.revoked.push(url); revoke.call(URL, url); };
  }, dark);
  const album = origin + '/api/activity-assets/albums/8';
  await page.route(url => url.href.split('?')[0] === album + '/article-photos', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.search) {
      assert.deepEqual(Object.fromEntries(url.searchParams), { cached: '1', assetId: '12' });
      assert.equal(request.headers().authorization, 'Bearer reader-session');
      assert.equal(request.headers()['x-mamage-unit-id'], '11');
    }
    const json = data.respond(url, 'GET');
    json.matches[0].imageMatches = { [coverKey]: 103, [discussionKey]: 101, [missingKey]: 3000 };
    await matches.promise;
    await route.fulfill({ json });
  });
  let retry = false;
  await page.route(album + '/articles/**', route => {
    const req = route.request(), path = req.url().slice(album.length);
    data.calls.push({ method: req.method(), path, headers: req.headers() });
    if (layout && (path === '/articles/12' || path === '/articles/13')) return route.fulfill({ json: {
      layout: markup, blocks: [{ type: 'paragraph', text: '纯文本回退' },
        { type: 'image', key: coverKey, alt: '开幕现场' }, { type: 'image', key: discussionKey, alt: '圆桌交流' },
        { type: 'image', key: missingKey, alt: '册外图片' }],
    } });
    if (layout && path === '/articles/12/images/' + discussionKey) return route.fulfill(imageResponse);
    if (layout && path === '/articles/12/images/' + missingKey) return route.fulfill({ status: 403 });
    if (path === '/articles/12') return route.fulfill({ json: { partial: true, summary: report.summary, blocks: [
      { type: 'heading', text: '论坛开幕' },
      { type: 'image', key: coverKey, width: 240, height: 160, alt: '开幕现场' },
      { type: 'caption', text: '全体合影' },
      { type: 'paragraph', text: literalText },
      { type: 'quote', text: '嘉宾发言' },
      { type: 'list', text: '第一场' }, { type: 'list', text: '第二场' },
      { type: 'paragraph', text: '参会嘉宾围绕议题展开交流。'.repeat(130) },
      { type: 'image', key: discussionKey, alt: '圆桌交流' },
      { type: 'image', key: missingKey, alt: '册外图片' },
      { type: 'image', key: 'https://example.org/untrusted.jpg', alt: '非法图片' },
    ] } });
    if (path === '/articles/13') {
      if (!retry) { retry = true; return route.fulfill({ status: 404 }); }
      return route.fulfill({ json: { blocks: [], summary: '只有摘要的报道' } });
    }
    if (path === '/articles/12/images/' + coverKey) return route.fulfill(imageResponse);
    if (path === '/articles/12/images/' + discussionKey) return route.fulfill(imageResponse);
    if (path === '/articles/12/images/' + missingKey) return route.fulfill({ contentType: 'image/jpeg', body: 'broken' });
    return route.abort();
  });
}

const relatedPath = '/albums/8/article-albums';
const relatedReads = data => data.calls.filter(call => call.path === relatedPath && call.method === 'GET').length;
const relatedWrites = data => data.calls.filter(call => call.path.endsWith('/related-albums'));

async function mockRelated(page, data, { related, dark }) {
  const api = origin + '/api/activity-assets';
  const reply = data.related = { pending: related === 'poll', suggestions: related === 'rail'
    ? [photoAlbum, dateAlbum, anotherAlbum, { ...dateAlbum, assetId: 99, title: '不属于本报道的相册' }] : [] };
  if (related === 'edit') reply.suggestions = [dateAlbum];
  data.thumbnails = [];
  page.on('request', request => {
    if (request.url().startsWith(origin + '/p/related/')) data.thumbnails.push(request.url().slice(origin.length));
  });
  if (dark) await page.addInitScript(() => localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: true })));
  if (related === 'poll') {
    await page.clock.install();
    data.firstRead = page.waitForResponse(api + relatedPath).then(response => response.finished());
  }
  await page.route(api + relatedPath, async route => {
    data.calls.push({ method: route.request().method(), path: relatedPath });
    const { pending, suggestions, retryAfterMs, hold, status = 200 } = reply;
    if (hold) await hold.promise;
    await route.fulfill({ status, json: { pending, suggestions, retryAfterMs } });
  });
  await page.route(api + '/albums/8/articles/*/related-albums', route => {
    const req = route.request();
    data.calls.push({ method: req.method(), path: req.url().slice(api.length), body: req.postDataJSON() });
    if (reply.failWrite) {
      const status = reply.failWrite;
      delete reply.failWrite;
      return route.fulfill({ status, json: { error: 'REJECTED' } });
    }
    return route.fulfill({ json: { ok: true } });
  });
}

async function setup(page, app, scenario) {
  const { allowed, unitId, visible } = scenario;
  const data = fixture(scenario);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (/two children with the same key|unique "key" prop/i.test(message.text())) errors.push('列表项缺少独立的 key');
  });
  page.setDefaultTimeout(6000);
  await page.addInitScript(flag => {
    window.allowed = flag;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedText = text; } } });
    document.execCommand = () => false;
  }, allowed);
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin !== origin) {
      if (scenario.articles === 'reader' || scenario.notes) errors.push('意外的外部请求 ' + url.origin);
      return route.abort();
    }
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(p);
    if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (p === '/api/projects/8' || p === '/api/projects/9') return route.fulfill({ json: { ...project, id: Number(p.split('/').pop()),
      ...(scenario.articles === 'empty' && meeting), unitId,
      photos: scenario.articles ? (scenario.articles === 'many' ? [101, 102, 103, 104, 105] : [101, 102, 103])
        .map(id => ({ id, url: '/p/' + id + '.jpg', thumbUrl: '/p/' + id + '.jpg' })) : [] } });
    if (p.startsWith('/p/')) return route.fulfill(imageResponse);
    if (p.startsWith('/api/activity-assets/')) {
      try {
        return route.fulfill({ json: data.respond(url, req.method(), req.postDataJSON()) });
      } catch (error) {
        if (error.message === '该链接曾被移除') return route.fulfill({
          status: 409, json: { error: 'ARTICLE_EXCLUDED', message: error.message },
        });
        if (error.code === 'INVALID_ACTIVITY_URL') return route.fulfill({
          status: 400, json: { error: error.code, message: error.message },
        });
        if (error.message !== '此链接已收录') errors.push(error.message);
        return route.fulfill({ status: 409, json: { error: 'CONFLICT', message: error.message } });
      }
    }
    return route.fulfill({ json: { list: [], total: 0 } });
  });
  if (scenario.articles === 'reader') await mockReader(page, data, scenario);
  if (scenario.related) await mockRelated(page, data, scenario);
  if (scenario.articles === 'poll') {
    await page.clock.install();
    data.firstRead = page.waitForResponse(origin + '/api/activity-assets/albums/8/article-photos');
    data.photoJob = { pending: true, matches: [] };
    await page.route(origin + '/api/activity-assets/albums/8/article-photos', route => {
      data.calls.push({ path: '/albums/8/article-photos' });
      if (data.photoBusy) return route.fulfill({ status: 429, json: { error: 'MATCH_BUSY' } });
      return route.fulfill({ json: data.photoJob });
    });
  }
  await page.goto(origin + '/?projectId=8');
  if (scenario.articles) return Object.assign(data, { errors });
  await button(page, '打开功能').click();
  await page.getByText('开始 ' + project.eventDate, { exact: true }).waitFor();
  assert.equal(await button(page, '活动资料').count(), visible ? 1 : 0);
  assert.equal(await button(page, '相关文章').count(), visible ? 1 : 0);
  assert.deepEqual(data.calls, []);
  if (visible) await button(page, '活动资料').click();
  return { ...data, errors };
}

async function verifyArticles(page, data, { width, articles }) {
  const toggle = button(page, '相关文章');
  await toggle.waitFor();
  const many = articles === 'many';
  const mobile = width <= 1024;
  const gallery = page.locator('.detail-gallery');
  const before = await gallery.boundingBox();
  if (mobile) {
    assert.deepEqual(data.calls, []);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
  }
  const list = page.getByRole('region', { name: '相关文章' });
  await list.getByText(many ? '本册匹配 5 张' : '本册匹配 2 张').waitFor();
  const unavailable = list.getByRole('article').filter({ hasText: hint.title });
  assert.equal(await list.getByRole('link', { name: '按标题搜索' }).count(), 0);
  const status = unavailable.getByRole('status');
  assert.equal(await status.innerText(), '配图暂无法比对，查看原文');
  const original = status.getByRole('link', { name: '查看原文' });
  assert.equal(await original.getAttribute('href'), hint.url);
  assert.equal(await original.getAttribute('target'), '_blank');
  assert.equal(await original.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const [sidebar, grid] = await Promise.all([list.boundingBox(), gallery.boundingBox()]);
  if (mobile) {
    assert.equal(before.y, grid.y);
    assert.equal(before.width, grid.width);
    assert.equal(await list.evaluate(el => getComputedStyle(el).position), 'fixed');
  } else {
    assert.ok(sidebar.x >= grid.x + grid.width);
    // The test shell omits the app header. A sticky rail may start at its top inset.
    const top = await list.evaluate(el => parseFloat(getComputedStyle(el).top));
    assert.ok(sidebar.y >= grid.y && sidebar.y <= Math.max(grid.y, top) + 1,
      JSON.stringify({ width, sidebar, grid, top }));
    assert.ok(sidebar.width <= 312);
  }
  assert.ok(sidebar.x >= 0 && sidebar.x + sidebar.width <= width);
  assert.match(await list.innerText(), /公众号/);
  assert.equal(await button(list, '查找报道').count(), 0);
  assert.equal(await button(list, '核对新报道 · 2').count(), many ? 1 : 0);
  assert.equal(await list.getByRole('link').first().getAttribute('href'), report.url);
  const previews = list.getByRole('button', { name: /^预览/ });
  assert.equal(await previews.count(), many ? 3 : 2);
  assert.match(await previews.first().locator('img').getAttribute('src'), /103\.jpg/);
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (many) await previews.last().getByText('+2').waitFor();
  await (many ? previews.last() : previews.first()).click();
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  await viewer.getByText(many ? '3 / 5 · 文章配图' : '1 / 2 · 文章配图').waitFor();
  await page.keyboard.press('ArrowRight');
  await viewer.getByText(many ? '4 / 5 · 文章配图' : '2 / 2 · 文章配图').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), many ? '104' : '101');
  if (!mobile) {
    await viewer.getByRole('region', { name: '这张照片的刊用线索' }).waitFor();
  }
  await button(viewer, '关闭').click();
  await toggle.click();
  assert.equal(await list.getByRole('link').count(), 0);
  await toggle.click();
  await previews.first().waitFor();
  if (mobile) {
    // Closing on a thumbnail must not also open the viewer underneath.
    await page.locator('.detail-photo-open').first().evaluate(el => el.click());
    await list.getByRole('link').first().waitFor({ state: 'hidden' });
    assert.equal(await viewer.count(), 0);
  } else {
    await toggle.press('Escape');
    assert.ok((await gallery.boundingBox()).width > grid.width);
  }
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  const read = ['/albums/8/articles', '/albums/8/article-photos'];
  assert.deepEqual(data.calls.map(item => item.path), mobile ? read : [...read, ...read],
    'Only opening the visible inspector adds one read. Flipping slides and reopening the rail reuse it.');
}

async function verifyRelatedPreviews(page, data, card) {
  const links = card.getByRole('link', { name: /中定位配图/ });
  assert.equal(await links.count(), 0);
  assert.deepEqual(data.thumbnails, []);
  await button(card, '关联').press('Enter');
  await links.first().waitFor();
  assert.equal(await links.count(), 3);
  const expected = photoAlbum.previews.slice(0, 3);
  assert.deepEqual(await links.evaluateAll(elements => elements.map(el => el.getAttribute('href'))),
    expected.map(({ id }) => '/?projectId=41&focusPhotoId=' + id));
  await links.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  assert.deepEqual(data.thumbnails.slice().sort(), expected.map(photo => photo.thumbUrl));
  const thumbnail = links.nth(1);
  assert.equal(await thumbnail.getAttribute('target'), '_blank');
  assert.match(await thumbnail.getAttribute('rel'), /noopener/);
  const box = await thumbnail.boundingBox();
  assert.ok(box.width <= 70 && box.height >= 44, JSON.stringify(box));
  const url = origin + '/?projectId=41&focusPhotoId=702';
  await page.context().route(url, route => route.fulfill({ contentType: 'text/plain', body: '定位配图' }));
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.viewportSize().width === 320
    ? thumbnail.tap() : thumbnail.press('Enter')]);
  await popup.waitForURL(url);
  await popup.close();
  await button(card, '确认关联').waitFor();
  assert.deepEqual(relatedWrites(data), []);
}

async function verifyRelatedRail(page, data, { width, dark }) {
  const rail = page.getByRole('region', { name: '相关文章' });
  if (width === 320) await button(rail, '相关文章').tap();
  await rail.getByText('本册匹配 2 张').waitFor();
  const first = rail.getByRole('article').filter({ hasText: report.title });
  const second = rail.getByRole('article').filter({ hasText: hint.title });
  const photo = first.getByRole('group', { name: photoAlbum.title });
  const date = second.getByRole('group', { name: dateAlbum.title });
  await photo.getByText('匹配 4 张配图').waitFor();
  await date.getByText('名称和日期吻合').waitFor();
  assert.equal(await date.locator('time').getAttribute('datetime'), dateAlbum.day);
  assert.equal(relatedReads(data), 1);
  assert.equal(await rail.getByText('发现相关相册').count(), 2);
  assert.doesNotMatch(await rail.innerText(), /0 张|不属于本报道的相册/);
  const link = photo.getByRole('link', { name: photoAlbum.title });
  assert.equal(await link.getAttribute('href'), '/?projectId=41');
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.match(await link.getAttribute('rel'), /noopener/);
  assert.equal(await link.evaluate(el => getComputedStyle(el).color), dark ? 'rgb(243, 243, 244)' : 'rgb(32, 33, 35)');
  await page.context().route(origin + '/?projectId=41', route => route.fulfill({ contentType: 'text/plain', body: '目标相册' }));
  const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  await popup.waitForURL(origin + '/?projectId=41');
  await popup.close();
  assert.equal(relatedReads(data), 1, 'returning from a preview must not restart completed matching');
  const extra = first.getByRole('link', { name: anotherAlbum.title });
  assert.ok(!await extra.isVisible());
  await button(first, '另有 1 本').press('Enter');
  await extra.waitFor();
  await first.getByText('匹配 2 张配图').waitFor();
  assert.ok(await rail.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (width === 320) assert.ok((await button(photo, '关联').boundingBox()).height >= 44);
  await verifyRelatedPreviews(page, data, photo);
  assert.ok(await rail.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await button(photo, '取消').click();
  assert.equal(await photo.locator('img').count(), 0);
  const legacy = first.getByRole('group', { name: anotherAlbum.title });
  await button(legacy, '关联').click();
  assert.equal(await legacy.locator('.article-albums__previews').count(), 0);
  await button(legacy, '取消').click();

  await button(date, '关联').press('Enter');
  const confirm = button(date, '确认关联');
  await date.getByText('只将这篇报道关联到「秋季论坛开幕式」，不会合并相册或带入其他报道。').waitFor();
  assert.equal(await date.locator('.article-albums__previews').count(), 0);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.ok(await confirm.evaluate(el => document.activeElement === el));
  await page.keyboard.press('Escape');
  await button(date, '关联').waitFor();
  assert.deepEqual(relatedWrites(data), []);
  data.related.failWrite = 409;
  await button(date, '关联').click();
  await confirm.click();
  await date.getByRole('alert').filter({ hasText: '过期' }).waitFor();
  data.related.suggestions = [photoAlbum, { ...dateAlbum, version: 'v4' }, anotherAlbum];
  await button(date, '刷新建议').click();
  await button(date, '关联').click();
  assert.equal(relatedWrites(data).length, 1, 'refreshed version needs a new confirmation');
  await confirm.click();
  await second.getByText('已关联这篇报道').waitFor();
  assert.equal(await date.count(), 0);
  assert.deepEqual(relatedWrites(data), ['v2', 'v4'].map(version => ({
    method: 'POST', path: '/albums/8/articles/13/related-albums', body: { projectId: 42, version, action: 'link' },
  })));
  data.related.failWrite = 500;
  await button(photo, '忽略').click();
  await photo.getByRole('alert').filter({ hasText: '重试' }).waitFor();
  await button(photo, '忽略').click();
  await first.getByText('已忽略建议').waitFor();
  assert.equal(await photo.count(), 0);
  await extra.waitFor();
  assert.deepEqual(relatedWrites(data).slice(2), Array(2).fill({
    method: 'POST', path: '/albums/8/articles/12/related-albums', body: { projectId: 41, version: 'v1', action: 'dismiss' },
  }));
  assert.equal(relatedReads(data), 2);
  assert.equal(data.calls.filter(item => item.path.endsWith('/article-photos')).length, 1);
}

async function verifyRelatedPanel(page, data) {
  const panel = page.getByRole('dialog', { name: '活动资料', exact: true });
  const card = item => panel.getByRole('article').filter({ hasText: item.title });
  await tab(panel, '待核对 2').waitFor();
  await tab(panel, '已确认 0').click();
  await panel.getByText('暂无已确认的报道').waitFor();
  assert.equal(relatedReads(data), 0);
  await tab(panel, '待核对 2').click();
  data.related.suggestions = [{ ...dateAlbum, assetId: 1 }];
  await button(card(hint), '确认').click();
  await card(hint).getByText('名称和日期吻合').waitFor();
  assert.equal(relatedReads(data), 1);
  assert.equal(await tab(panel, '已确认 1').getAttribute('aria-checked'), 'true');
  await tab(panel, '待核对 1').click();
  assert.equal(await panel.locator('.article-albums').count(), 0);
  data.related.suggestions.push({ ...photoAlbum, assetId: 2 });
  await button(card(report), '确认').click();
  await card(report).getByText('匹配 4 张配图').waitFor();
  await card(hint).getByText('名称和日期吻合').waitFor();
  assert.equal(relatedReads(data), 2, 'adding a second article refreshes both cards with one read');
  await verifyRelatedPreviews(page, data, card(report));
  await checkFit(panel);
  assert.equal(await page.getByRole('dialog').count(), 1);
  await page.keyboard.press('Escape');
  await button(card(report), '关联').click();
  await button(card(report), '确认关联').click();
  await card(report).getByText('已关联这篇报道').waitFor();
  assert.deepEqual(relatedWrites(data), [{ method: 'POST', path: '/albums/8/articles/2/related-albums',
    body: { projectId: 41, version: 'v1', action: 'link' } }]);
  await button(card(hint), '忽略').click();
  await card(hint).getByText('已忽略建议').waitFor();
  assert.equal(await panel.getByText('发现相关相册').count(), 0);
  assert.equal(await button(panel, '撤销确认').count(), 2);
}

async function verifyPhotoPolling(page, data) {
  const rail = page.getByRole('region', { name: '相关文章' });
  const toggle = button(rail, '相关文章');
  const reads = () => data.calls.filter(item => item.path.endsWith('/article-photos')).length;
  const url = origin + '/api/activity-assets/albums/8/article-photos';
  const read = async response => {
    await (await response).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  };
  const assertWaiting = async () => {
    await rail.getByText('加载中…').waitFor();
    assert.equal(await rail.locator('article, .article-usage:visible, button[data-article-heading]').count(), 0);
    assert.doesNotMatch(await rail.innerText(), /正在匹配|待比对|本册未找到同图/);
  };
  await read(data.firstRead);
  await assertWaiting();
  assert.equal(reads(), 1);
  await toggle.click();
  await page.clock.fastForward(10_000);
  assert.equal(reads(), 1);
  await Promise.all([read(page.waitForResponse(url)), toggle.click()]);
  await assertWaiting();
  data.photoJob = { matches: [{ id: 12, state: 'ready', photoIds: [101] }, { id: 13, state: 'pending' }] };
  await Promise.all([read(page.waitForResponse(url)), page.clock.fastForward(130_000)]);
  assert.equal(reads(), 3);
  await assertWaiting();
  data.photoBusy = true;
  await Promise.all([read(page.waitForResponse(url)), page.clock.fastForward(6100)]);
  await assertWaiting();
  data.photoBusy = false;
  data.photoJob.pending = false;
  data.photoJob.matches = [{ id: 12, state: 'partial', photoIds: [101] }, { id: 13, state: 'ready', photoIds: [] }];
  await page.clock.fastForward(6100);
  await rail.getByText('本册匹配 1 张（部分）').waitFor();
  await rail.getByText('本册未找到同图').waitFor();
  await toggle.click();
  await toggle.click();
  await rail.getByText('本册匹配 1 张（部分）').waitFor();
  await page.clock.fastForward(9000);
  assert.equal(reads(), 5);
  assert.equal(data.calls.filter(item => item.path.endsWith('/articles')).length, 2);
}

async function verifyRelatedPolling(page, data) {
  const rail = page.getByRole('region', { name: '相关文章' });
  const toggle = button(rail, '相关文章');
  const url = origin + '/api/activity-assets' + relatedPath;
  const visibility = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const read = async trigger => {
    const [response] = await Promise.all([page.waitForResponse(url), trigger()]);
    await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  };
  await rail.getByText('本册匹配 2 张').waitFor();
  await data.firstRead;
  assert.equal(relatedReads(data), 1);
  assert.equal(await rail.locator('.article-albums').count(), 0);
  await read(() => page.clock.fastForward(3200));
  await visibility(true);
  await page.clock.fastForward(15000);
  assert.equal(relatedReads(data), 2);
  data.related.suggestions = [photoAlbum];
  await read(() => visibility(false));
  await rail.getByText(photoAlbum.title).waitFor();
  await button(rail, '忽略').click();
  await rail.getByText('已忽略建议').waitFor();
  // The last poll can still return the same version after dismissal.
  data.related.pending = false;
  await read(() => page.clock.fastForward(6100));
  assert.equal(await rail.locator('.article-albums').count(), 0);
  await page.clock.fastForward(9000);
  assert.equal(relatedReads(data), 4);

  await toggle.click();
  data.related.pending = true;
  data.related.suggestions = [];
  await read(() => toggle.click());
  await page.clock.fastForward(121000);
  await visibility(true);
  await visibility(false);
  assert.equal(relatedReads(data), 5, 'expired polling must not restart on visibility changes');
  await toggle.click();
  data.related.status = 403;
  await read(() => toggle.click());
  await rail.getByText('本册匹配 2 张').waitFor();
  assert.equal(await rail.locator('.article-albums, [role=alert]').count(), 0);
  await toggle.click();
  delete data.related.status;
  await read(() => toggle.click());
  await toggle.click();
  await page.clock.fastForward(9000);
  assert.equal(relatedReads(data), 7, 'collapsed sidebar stops polling');

  data.related.pending = false;
  data.related.retryAfterMs = 300000;
  await read(() => toggle.click());
  await page.clock.fastForward(290000);
  await visibility(true);
  await visibility(false);
  assert.equal(relatedReads(data), 8, 'visibility changes must honor the deferred deadline');
  data.related.suggestions = [dateAlbum];
  await read(() => page.clock.fastForward(11000));
  await rail.getByText(dateAlbum.title).waitFor();
  await page.clock.fastForward(301000);
  assert.equal(relatedReads(data), 9, 'only one deferred scan is polled per open view');
  delete data.related.retryAfterMs;
  await toggle.click();

  data.related.hold = Promise.withResolvers();
  data.related.pending = false;
  data.related.suggestions = [photoAlbum];
  await Promise.all([page.waitForRequest(url), toggle.click()]);
  const aborted = page.waitForEvent('requestfailed', request => request.url() === url);
  await page.evaluate(() => window.renderProject(9));
  await rail.getByText('新相册的报道').waitFor();
  await aborted;
  data.related.hold.resolve();
  const status = rail.getByRole('article').getByRole('status');
  assert.equal(await status.innerText(), '未收录配图，查看原文');
  assert.equal(await status.getByRole('link', { name: '查看原文' }).getAttribute('href'), hint.url);
  assert.equal(await rail.locator('.article-albums').count(), 0);
  assert.ok(!data.calls.some(item => item.path === '/albums/9/article-albums'));
}

async function verifyLayout(page, data, { width }) {
  const list = page.getByRole('region', { name: '相关文章' });
  if (width === 320) await button(list, '相关文章').tap();
  await data.showMatches(list);
  const title = button(list, report.title);
  await title.click();
  const reader = page.getByRole('dialog', { name: report.title });
  const body = reader.locator('.mamage-modal-body');
  const layout = reader.locator('.album-reader__layout');
  const cover = layout.locator('img[src^="blob:"]');
  await cover.waitFor();
  assert.equal(await reader.getByRole('link').getAttribute('href'), wechatUrl);
  assert.equal(await layout.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
  assert.equal(await layout.locator('strong').evaluate(el => getComputedStyle(el).color), 'rgb(69, 55, 51)');
  assert.equal(await cover.evaluate(el => getComputedStyle(el).borderRadius), '8px');
  assert.deepEqual(await layout.locator('strong,img,p').evaluateAll(nodes => nodes.map(n => n.localName)), ['strong', 'img', 'p']);
  assert.equal(await reader.getByText('纯文本回退').count(), 0);
  const blob = await cover.getAttribute('src');
  const images = () => data.calls.filter(call => call.path.includes('/images/'));
  assert.deepEqual(images().map(call => call.path), ['/articles/12/images/' + coverKey]);
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  const preview = async (photo, number) => {
    await photo.getByText('本册').waitFor();
    await photo.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const position = await body.evaluate(el => el.scrollTop);
    if (width === 320) await photo.tap();
    else await photo.click();
    await viewer.getByText(number + ' / 2 · 文章配图').waitFor();
    await page.keyboard.press('Escape');
    await reader.waitFor();
    assert.ok(await photo.evaluate(el => document.activeElement === el));
    assert.equal(await body.evaluate(el => el.scrollTop), position);
    assert.equal(await cover.getAttribute('src'), blob);
  };
  await preview(button(layout, '预览本册照片：开幕现场').first(), 1);
  const sliders = layout.locator('svg:has(> g > foreignObject)');
  assert.equal(await sliders.count(), 2);
  assert.equal(await layout.locator('g > animateTransform').count(), 2);
  await sliders.evaluateAll(nodes => nodes.forEach(svg => { svg.pauseAnimations(); svg.setCurrentTime(1); }));
  await sliders.first().evaluate(el => el.scrollIntoView({ block: 'center' }));
  const loaded = layout.locator('foreignObject > svg[data-article-bg][style*="blob:"]');
  await loaded.last().waitFor({ state: 'attached' });
  assert.equal(await loaded.count(), 4);
  const secondBlob = await loaded.nth(1).evaluate(el => el.style.backgroundImage.split('"')[1]);
  const firstSlider = layout.getByRole('button').nth(1);
  await preview(firstSlider.and(button(layout, '预览本册照片：圆桌交流')), 2);
  await sliders.first().evaluate(svg => svg.setCurrentTime(8));
  await preview(firstSlider.and(button(layout, '预览本册照片：开幕现场')), 1);
  const background = layout.locator('section[data-article-bg]').last();
  await background.scrollIntoViewIfNeeded();
  await layout.locator('section[data-article-bg][style*="blob:"]').waitFor();
  assert.ok(await background.evaluate((el, url) => el.style.backgroundImage.includes(url), blob));
  await preview(button(layout, '预览本册照片：开幕现场').last(), 1);
  await checkFit(reader);
  assert.deepEqual(images().map(call => call.path).sort(), [coverKey, discussionKey, missingKey].map(k => '/articles/12/images/' + k));
  for (const call of images()) {
    assert.equal(call.headers.authorization, 'Bearer reader-session');
    assert.equal(call.headers['x-mamage-unit-id'], '11');
  }
  assert.equal(await layout.locator('section[data-article-bg]').first().evaluate(el => el.style.backgroundImage), '');
  await page.keyboard.press('Escape');
  await page.waitForFunction(urls => urls.every(url => window.revoked.includes(url)), [blob, secondBlob]);
  if (width === 320) return;

  // A non-WeChat report must ignore even valid markup. Fail closed on unsafe or stale imports.
  const fallback = async item => {
    await button(list, item.title).click();
    const dialog = page.getByRole('dialog', { name: item.title });
    await dialog.getByText('纯文本回退').waitFor();
    assert.equal(await dialog.locator('.album-reader__layout').count(), 0);
    await button(dialog, '关闭').click();
  };
  await fallback(hint);
  data.setLayout(readerLayout.replace('图下原文', '').replace('原文标题', ''));
  await fallback(report);
  data.setLayout('<p>缺少原有配图</p>');
  await fallback(report);
  for (const unsafe of [
    '<img data-article-image="' + 'b'.repeat(64) + '">',
    '<script>window.articleScript = true</script>',
    '<img src="https://example.org/tracker">',
    '<section onclick="window.articleScript = true"></section>',
    '<section style="background:u&#114;l(/tracker)"></section>',
    '<section style="background:image-set(&quot;https://example.org/tracker&quot; 1x)"></section>',
    '<svg><animateTransform attributeName="href" to="https://example.org"></animateTransform></svg>',
  ]) {
    data.setLayout(readerLayout + unsafe);
    await fallback(report);
  }
  assert.ok(!images().some(call => call.path.endsWith('b'.repeat(64))));
  assert.equal(await page.evaluate(() => window.articleScript), undefined);
}

async function verifyReader(page, data, { width, dark }) {
  const mobile = width === 320;
  const toggle = button(page, '相关文章');
  if (mobile) await toggle.tap();
  const list = page.getByRole('region', { name: '相关文章' });
  await data.showMatches(list);
  const title = button(list, report.title);
  const arrow = list.getByRole('link', { name: `打开《${report.title}》原文` });
  const reader = page.getByRole('dialog', { name: report.title, exact: true });
  const body = reader.locator('.mamage-modal-body');
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  const focused = locator => locator.evaluate(el => document.activeElement === el);
  const reads = () => data.calls.filter(call => call.path.startsWith('/articles/'));
  await title.waitFor();
  assert.ok(await title.evaluate(el => el.offsetHeight <= 2 * parseFloat(getComputedStyle(el).lineHeight) + 1));
  assert.equal(await arrow.getAttribute('href'), report.url);
  assert.equal(await arrow.getAttribute('target'), '_blank');
  assert.match(await arrow.getAttribute('rel'), /noreferrer/);
  await page.context().route(report.url, route => route.fulfill({ contentType: 'text/plain', body: '原文' }));
  const [original] = await Promise.all([page.waitForEvent('popup'), mobile ? arrow.tap() : arrow.click()]);
  await original.waitForURL(report.url, { timeout: 6000 });
  await original.close();
  assert.equal(await reader.count(), 0);
  assert.deepEqual(reads(), []);
  if (mobile) await title.tap();
  else await title.press('Enter');
  await reader.getByRole('heading', { name: '论坛开幕' }).waitFor();
  assert.ok(await focused(body));
  assert.ok(await page.evaluate(() => document.getElementById('root').inert && document.body.style.overflow === 'hidden'));
  assert.equal(await body.evaluate(el => getComputedStyle(el).color), dark ? 'rgb(243, 243, 244)' : 'rgb(32, 33, 35)');
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), report.url);
  await reader.getByText(literalText, { exact: true }).waitFor();
  await reader.getByText(/部分图文未收录/).waitFor();
  assert.equal(await reader.locator('iframe, img[src^="http"]').count(), 0);
  assert.equal(await reader.locator('figure figcaption').innerText(), '全体合影');
  assert.equal(await reader.locator('blockquote').innerText(), '嘉宾发言');
  assert.equal(await reader.getByRole('list').count(), 1);
  assert.deepEqual(await reader.getByRole('listitem').allTextContents(), ['第一场', '第二场']);
  const cover = reader.getByRole('img', { name: '开幕现场' });
  await cover.waitFor();
  const blobUrl = await cover.getAttribute('src');
  assert.match(blobUrl, /^blob:/);
  assert.deepEqual(reads().map(call => call.path), ['/articles/12', '/articles/12/images/' + coverKey]);
  // The first render of an archived image already has its verified album match.
  await button(reader, '预览本册照片：开幕现场').getByText('本册').waitFor();
  await reader.locator('figure').nth(1).scrollIntoViewIfNeeded();
  const photo = button(reader, '预览本册照片：圆桌交流');
  await photo.getByText('本册', { exact: true }).waitFor();
  assert.match(await photo.locator('img').getAttribute('src'), /^blob:/);
  await reader.locator('figure').last().scrollIntoViewIfNeeded();
  await reader.locator('figure').last().getByText('配图暂时无法显示').waitFor();
  assert.equal(await reader.getByRole('button', { name: /^预览本册照片/ }).count(), 2);
  await checkFit(reader);
  await photo.focus();
  await page.keyboard.press('Tab');
  assert.ok(await focused(reader.getByRole('link')));
  await photo.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const position = await body.evaluate(el => el.scrollTop);
  assert.ok(position > 0);
  if (mobile) await photo.tap();
  else await photo.click();
  await viewer.getByText('2 / 2 · 文章配图').waitFor();
  assert.equal(await reader.count(), 0);
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '101');
  await page.keyboard.press('ArrowLeft');
  await viewer.getByText('1 / 2 · 文章配图').waitFor();
  if (mobile) await button(viewer, '关闭').tap();
  else await page.keyboard.press('Escape');
  await reader.waitFor();
  assert.ok(await focused(photo));
  assert.equal(await body.evaluate(el => el.scrollTop), position);
  assert.equal(await cover.getAttribute('src'), blobUrl);
  assert.equal(await page.evaluate(url => window.revoked.includes(url), blobUrl), false);
  assert.deepEqual(reads().map(call => call.path).sort(), ['/articles/12',
    ...[coverKey, discussionKey, missingKey].map(key => '/articles/12/images/' + key)]);
  for (const call of reads()) {
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.authorization, 'Bearer reader-session');
    assert.equal(call.headers['x-mamage-unit-id'], '11');
  }
  await page.keyboard.press('Escape');
  await title.waitFor();
  assert.ok(await focused(title));
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await page.waitForFunction(url => window.revoked.includes(url), blobUrl);
  assert.ok(await page.evaluate(() => !document.getElementById('root').inert && document.body.style.overflow !== 'hidden'));

  const second = page.getByRole('dialog', { name: hint.title });
  await button(list, hint.title).click();
  await second.getByRole('alert').waitFor();
  assert.equal(await second.getByRole('link', { name: '打开原文' }).count(), 0);
  await button(second, '重试').click();
  await second.getByText('只有摘要的报道').waitFor();
  assert.ok(await focused(second.locator('.mamage-modal-body')));
  await second.getByText(/暂未收录正文/).waitFor();
  assert.equal(await second.getByRole('link').getAttribute('href'), hint.url);
  await checkFit(second);
  if (mobile) await page.touchscreen.tap(3, 3);
  else await button(second, '关闭').click();
  await title.waitFor();
  assert.equal(await viewer.count(), 0);
}

async function verifyNotes(page, data, { articles }) {
  const rail = page.getByRole('region', { name: '相关文章' });
  const scope = articles ? rail : page.getByRole('dialog', { name: '活动资料' });
  const card = scope.getByRole('article').filter({ hasText: webNote.title });
  await card.getByText('小红书', { exact: true }).waitFor();
  assert.doesNotMatch(await card.innerText(), /全网报道/);
  const original = card.getByRole('link', { name: /论坛回顾/ });
  const search = card.getByRole('link', { name: '按标题搜索' });
  assert.equal(await original.getAttribute('href'), noteUrl);
  assert.equal(await search.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await search.getAttribute('target'), '_blank');
  const target = new URL(await search.getAttribute('href'));
  assert.equal(target.origin + target.pathname, 'https://www.xiaohongshu.com/search_result');
  assert.deepEqual([...target.searchParams], [['keyword', webNote.title]]);
  if (articles) {
    await button(card, webNote.title).click();
    const reader = page.getByRole('dialog', { name: webNote.title });
    await reader.getByText('已存档的笔记正文').waitFor();
    assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), noteUrl);
    await button(reader, '关闭').click();
    await reader.waitFor({ state: 'hidden' });
  }
  // Intercept the new tab's very first navigation, including target=_blank links.
  const visits = [];
  await page.context().route('**/*', route => {
    visits.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: 'fixture' });
  });
  async function openLink(link, expectedUrl) {
    const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await popup.waitForURL(expectedUrl);
    await popup.close();
  }
  await openLink(search, target.href);
  assert.deepEqual(visits, [target.href]);
  await button(scope, articles ? '添加相关文章' : '补充报道').click();
  const form = articles ? page.getByRole('dialog', { name: '添加相关文章' }) : scope;
  const url = form.getByLabel('原文链接');
  const title = form.getByLabel('报道标题');
  const submit = button(form, articles ? '添加并关联' : '提交待核对');
  await url.fill(shareText);
  assert.equal(await url.inputValue(), shortNote);
  assert.equal(await title.inputValue(), '论坛花絮 🍁');
  await url.fill('https://www.xiaohongshu.com/user/profile/6ad78f03000000002a00da92');
  assert.equal(await title.inputValue(), '');
  assert.ok(await submit.isDisabled());
  await url.fill('https://example.org/article');
  if (!articles) assert.match(await form.getByRole('combobox', { name: '发布渠道' }).innerText(), /公众号/);
  await url.evaluate((input, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, '现场记录\n' + trackedNote + '\n复制后打开【小红书】查看笔记！');
  assert.equal(await url.inputValue(), noteUrl);
  assert.equal(await title.inputValue(), '现场记录');
  await title.fill('自填标题');
  await url.fill(shareText);
  assert.equal(await title.inputValue(), '自填标题');
  if (!articles) {
    assert.match(await form.getByRole('combobox', { name: '发布渠道' }).innerText(), /小红书/);
    await url.fill(trackedNote);
    await form.getByLabel(/报道要点/).fill('现场要点');
  }
  assert.deepEqual(data.calls.filter(item => item.method !== 'GET'), []);
  await submit.click();
  const saved = scope.getByRole('article').filter({ hasText: '自填标题' });
  await saved.getByText('小红书', { exact: true }).waitFor();
  const expected = articles ? shortNote : noteUrl;
  const savedLink = saved.getByRole('link', { name: '自填标题' });
  assert.equal(await savedLink.getAttribute('href'), expected);
  if (!articles) assert.equal(await card.count(), 0, '同一笔记的带参数候选不再重复展示');
  assert.deepEqual(data.calls.filter(item => item.method !== 'GET').map(item => item.body), [{
    title: '自填标题', url: expected, channel: '小红书',
    ...(articles ? { eventId: 21, version: 'v1' } : { summary: '现场要点' }),
  }]);
  assert.doesNotMatch(await scope.innerHTML(), /PRIVATE|xsec_token/);
  assert.deepEqual(visits, [target.href]);
  await openLink(savedLink, expected);
  assert.deepEqual(visits, [target.href, expected]);
}

async function verifyArticleEdits(page, data, { width }) {
  const list = page.getByRole('region', { name: '相关文章' });
  if (width === 320) await button(list, '相关文章').tap();
  const add = button(list, '添加相关文章');
  await add.waitFor();
  assert.equal(await list.getByRole('button', { name: /^移除/ }).count(), 0, 'read-only event');
  const title = '手动关联的文章';
  const address = 'https://mp.weixin.qq.com/s/editor';
  const remove = button(list, '移除《' + title + '》的关联');
  const edit = page.getByRole('dialog', { name: '添加相关文章' });
  const confirm = page.getByRole('dialog', { name: '移除关联' });
  async function fill() {
    await add.click();
    const url = edit.getByLabel('原文链接');
    await url.fill('javascript:alert(1)');
    await edit.getByLabel('报道标题').fill(title);
    await edit.getByRole('alert').waitFor();
    await url.fill(address + '?utm_medium=feed');
    assert.ok(await button(edit, '添加并关联').isDisabled(), 'multiple events need an explicit selection');
    await edit.getByRole('combobox').click();
    await page.getByRole('option', { name: '第二场' }).click();
    await edit.getByText(/2 本相册/).waitFor();
    assert.ok(await edit.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await button(edit, '添加并关联').click();
  }
  if (data.related) {
    await list.getByText('名称和日期吻合').waitFor();
    assert.equal(relatedReads(data), 1);
    data.related.suggestions.push(photoAlbum);
  }
  await fill();
  await remove.waitFor();
  if (data.related) {
    await list.getByRole('article').filter({ hasText: title }).getByText('匹配 4 张配图').waitFor();
    assert.equal(relatedReads(data), 2, 'adding an article in the sidebar refreshes suggestions once');
  }
  assert.equal(data.calls.find(item => item.method === 'POST').body.url, address);
  assert.equal(await list.getByRole('button', { name: /^移除/ }).count(), 1);
  await remove.click();
  await confirm.getByText(/2 本相册/).waitFor();
  await confirm.getByText(/公众号 · mp\.weixin\.qq\.com/).waitFor();
  await button(confirm, '取消').click();
  assert.equal(data.calls.filter(item => item.method === 'DELETE').length, 0);
  await remove.click();
  await button(confirm, '确认移除').click();
  await button(list, '撤销').waitFor();
  await remove.waitFor({ state: 'hidden' });
  await button(list, '撤销').click();
  await remove.click();
  await button(confirm, '确认移除').click();
  await remove.waitFor({ state: 'hidden' });
  await fill();
  await button(edit, '恢复关联').click();
  await remove.waitFor();
  assert.equal(await button(list, '撤销').count(), 0);
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(data.calls.filter(item => item.method !== 'GET').map(item => item.method),
    ['POST', 'DELETE', 'POST', 'DELETE', 'POST', 'POST']);
}

async function verifyDiscovery(page, data, { canReview, noDate, web, width }) {
  const toggle = button(page, '相关文章');
  const list = page.getByRole('region', { name: '相关文章' });
  const find = button(list, '查找报道');
  const review = button(list, '核对新报道 · 1');
  const dialog = page.getByRole('dialog', { name: '活动资料', exact: true });
  const writes = () => data.calls.filter(item => item.method !== 'GET');
  const card = (scope, item) => scope.getByRole('article').filter({ hasText: item.title });
  await toggle.waitFor();
  const pending = web && canReview === true;
  if (!pending || width <= 1024) {
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
  }
  if (pending) {
    await review.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await list.getByText('暂无相关文章').count(), 0);
  } else await list.getByText('暂无相关文章').waitFor();
  assert.deepEqual(data.calls.map(item => item.path), ['/albums/8/articles']);
  assert.equal(await review.count(), web && canReview === true ? 1 : 0);
  if (canReview !== true) {
    assert.equal(await find.count(), 0);
    assert.equal(await button(list, '添加相关文章').count(), 0);
    return;
  }
  if (web) {
    assert.equal(await find.count(), 0);
    await review.click();
    const preview = dialog.locator('details');
    await preview.getByText(`按相册名「${meeting.name}」新建场次，关联整册`).waitFor();
    assert.doesNotMatch(await preview.innerText(), /情报引擎推荐|公众号观察库/);
    const candidate = card(preview, webHint);
    await candidate.getByText('全网报道', { exact: true }).waitFor();
    await candidate.getByText(web === 'directory' ? '公开目录' : 'DeepSeek 检索', { exact: true }).waitFor();
    const reason = candidate.getByText(webHint.reason);
    await reason.waitFor();
    assert.ok(await reason.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1));
    const confirm = button(candidate, '确认关联本册');
    await confirm.waitFor();
    await checkFit(dialog);
    assert.deepEqual(writes(), []);
    if (width === 1440) {
      const hold = Promise.withResolvers();
      await page.route(origin + '/api/activity-assets/albums/8/articles', async route => {
        const req = route.request();
        if (req.method() !== 'POST') return route.fallback();
        const json = data.respond(new URL(req.url()), req.method(), req.postDataJSON());
        if (json.error) return route.fulfill({ status: 409, json });
        await hold.promise;
        return route.fulfill({ status: 201, json });
      });
      const post = item => ({ method: 'POST', path: '/albums/8/articles', body: { reportKey: item.reportKey } });
      await confirm.click();
      await dialog.getByRole('alert').filter({ hasText: '报道已过期' }).waitFor();
      const retry = button(card(preview, refreshedHint), '确认关联本册');
      await retry.waitFor();
      const current = card(preview, refreshedHint);
      await current.getByText('公众号', { exact: true }).waitFor();
      await current.getByText('情报引擎', { exact: true }).waitFor();
      assert.doesNotMatch(await current.innerText(), /DeepSeek|全网报道/);
      const attach = button(dialog, '关联 第一场');
      await attach.waitFor();
      assert.equal(await candidate.count(), 0);
      assert.deepEqual(writes(), [post(webHint)]);
      try {
        await retry.dblclick();
        assert.ok(await retry.isDisabled());
        assert.ok(await attach.isDisabled());
      } finally { hold.resolve(); }
      await button(card(dialog, refreshedHint), '撤销确认').waitFor();
      assert.equal(await tab(dialog, '已确认 1').getAttribute('aria-checked'), 'true');
      assert.deepEqual(writes(), [post(webHint), post(refreshedHint)]);
      return;
    }
    await dialog.getByRole('combobox', { name: '本册范围' }).click();
    await page.getByRole('option', { name: section.name }).click();
    assert.equal(await confirm.count(), 0);
    await button(dialog, '关联 第一场').click();
    await tab(dialog, '待核对 1').waitFor();
    assert.deepEqual(writes(), [{ method: 'POST', path: '/albums/8/events', body: { eventId: 21, sectionId: section.id } }]);
    await button(card(dialog, webHint), '确认').click();
    await tab(dialog, '已确认 1').waitFor();
    assert.deepEqual(writes()[1], { method: 'PATCH', path: '/events/21/assets/12',
      body: { previousState: 'pending', state: 'linked' } });
    return;
  }
  await button(list, '添加相关文章').click();
  await page.getByText('按相册名称创建场次，关联整本相册。').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: '添加相关文章' }).waitFor({ state: 'hidden' });
  await find.click();
  await dialog.getByText('本册还没有关联场次').waitFor();
  const preview = dialog.locator('details');
  await preview.getByText(/推荐报道 · 3 条/).click();
  assert.equal(await preview.getByRole('article').count(), 3);
  for (const [item, source] of [[report, '公众号观察库'], [hint, '情报引擎'], [repost, '受信来源']]) {
    assert.equal(await card(preview, item).getByText(source, { exact: true }).count(), 1);
  }
  assert.match(await card(preview, repost).innerText(), /搜狐转载/);
  assert.doesNotMatch(await card(preview, repost).innerText(), /公众号|情报引擎|手动补充/);
  assert.equal(await preview.getByRole('button').count(), 0);
  await checkFit(dialog);
  await preview.locator('summary').click();
  await tab(dialog, '新建场次').click();
  assert.equal(await dialog.getByLabel('活动名称', { exact: true }).inputValue(), noDate ? meeting.name : suggestedEvent.name);
  assert.equal(await dialog.getByTitle('活动日期', { exact: true }).innerText(), noDate ? '选择活动日期' : suggestedEvent.date);
  assert.deepEqual(writes(), []);
  if (noDate) return;
  await button(dialog, '新建并关联').click();
  await tab(dialog, '待核对 4').waitFor();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/albums/8/events', body: { ...suggestedEvent, sectionId: null } }]);
  assert.equal(await preview.count(), 0);
  await card(dialog, otherReport).getByText('受信来源').waitFor();
  await button(card(dialog, otherReport), '排除').click();
  await tab(dialog, '已排除 1').waitFor();
  assert.deepEqual(writes().at(-1), { method: 'POST', path: '/events/30/assets',
    body: { reportKey: otherReport.reportKey, state: 'excluded' } });

  await page.keyboard.press('Escape');
  await find.waitFor();
  assert.equal(await list.getByRole('article').count(), 0);
  assert.ok(!data.calls.some(item => item.path.endsWith('/article-photos')));
  await find.click();
  await tab(dialog, '待核对 3').waitFor();
  const candidate = card(dialog, repost);
  assert.match(await candidate.innerText(), /搜狐转载/);
  assert.doesNotMatch(await candidate.innerText(), /手动补充|公众号|情报引擎/);
  await button(candidate, '确认').click();
  await tab(dialog, '已确认 1').click();
  assert.deepEqual(writes().at(-1), { method: 'POST', path: '/events/30/assets',
    body: { reportKey: repost.reportKey, state: 'linked' } });
  await tab(dialog, '待核对 2').waitFor();
  assert.doesNotMatch(await candidate.innerText(), /手动补充|公众号|情报引擎/);
  await page.keyboard.press('Escape');
  await list.getByText('本册匹配 3 张').waitFor();
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  assert.equal(await find.count(), 0);
  assert.equal(await list.getByRole('article').count(), 1);
  assert.match(await list.innerText(), /搜狐转载 · 2026-07-15/);
  assert.doesNotMatch(await list.innerText(), /公众号|另一期报道/);
  assert.equal(await list.getByRole('button', { name: /^预览/ }).count(), 3);
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(data.calls.filter(item => item.path.startsWith('/albums/8/article')).map(item => item.path),
    ['/albums/8/articles', '/albums/8/articles', '/albums/8/articles', '/albums/8/article-photos']);
}

async function checkFit(dialog) {
  const metrics = await dialog.evaluate(element => {
    const box = element.getBoundingClientRect();
    const body = element.querySelector('.mamage-modal-body');
    // Glass canvases intentionally extend past the edge. Check the actual controls.
    const controls = [...element.querySelectorAll('button, a, textarea, summary')].map(control => control.getBoundingClientRect())
      .filter(rect => rect.width > 0);
    return [box.left, innerWidth - box.right, box.top, innerHeight - box.bottom,
      body.clientWidth - body.scrollWidth, ...controls.map(rect => Math.min(rect.left - box.left, box.right - rect.right))];
  });
  assert.ok(metrics.every(value => value >= -1), '弹层越界 ' + JSON.stringify(metrics));
}

async function verifyIntel(page, data, readOnly) {
  const dialog = page.getByRole('dialog', { name: '活动资料', exact: true });
  const writes = () => data.calls.filter(item => item.method !== 'GET');
  await dialog.getByText('本册还没有关联场次').waitFor();
  if (readOnly) {
    assert.equal(await dialog.locator('details').count(), 0);
    assert.deepEqual(data.calls.map(call => call.path), ['/albums/8']);
    return;
  }
  const preview = dialog.locator('details');
  const summary = preview.locator('summary');
  assert.equal(await summary.innerText(), '情报引擎推荐 · 1 条');
  assert.equal(await preview.getAttribute('open'), null);
  await tab(dialog, '新建场次').click();
  await summary.click();
  await preview.getByText(/先选对场次.*不会自动确认/).waitFor();
  assert.equal(await preview.getByRole('link', { name: hint.title }).getAttribute('href'), hint.url);
  for (const text of [hint.channel, hint.publishedAt, hint.summary, hint.reason]) await preview.getByText(text).waitFor();
  assert.doesNotMatch(await preview.innerText(), /手动补充|排除/);
  assert.equal(await preview.getByRole('button').count(), 0);
  await checkFit(dialog);
  await summary.click();
  await tab(dialog, '关联已有场次').click();
  assert.deepEqual(writes(), []);
  await button(dialog, '关联 第一场').click();
  await tab(dialog, '待核对 3').waitFor();
  await dialog.getByText(/情报待核对 2 条/).waitFor();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/albums/8/events', body: { eventId: 21, sectionId: null } }]);
  assert.equal(await dialog.getByText('情报引擎', { exact: true }).count(), 2);
  await checkFit(dialog);
  await button(dialog, '添加场次').click();
  await button(dialog, '已关联 第一场').waitFor();
  assert.equal(await preview.count(), 0);
  await button(dialog, '返回资料').click();

  for (const [item, action, state, target, remaining] of [
    [intelReports[0], '确认', 'linked', '已确认 1', 2],
    [intelReports[1], '排除', 'excluded', '已排除 1', 1],
  ]) {
    const card = dialog.getByRole('article').filter({ hasText: item.title });
    await button(card, action).click();
    await tab(dialog, '待核对 ' + remaining).waitFor();
    assert.deepEqual(writes().at(-1), { method: 'POST', path: '/events/21/assets',
      body: { intelId: item.intelId, version: item.version, state } });
    await tab(dialog, target).click();
    await card.getByText('情报引擎').waitFor();
    assert.doesNotMatch(await card.innerText(), /手动补充/);
    await tab(dialog, '待核对 ' + remaining).click();
  }
  await dialog.getByText(report.title).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /情报待核对/);
  await tab(dialog, '已确认 1').click();
  await button(dialog, '撤销确认').click();
  await tab(dialog, '待核对 2').click();
  assert.deepEqual(writes().at(-1), { method: 'PATCH', path: '/events/21/assets/1',
    body: { previousState: 'linked', state: 'pending' } });
  assert.equal(await dialog.getByText('情报引擎', { exact: true }).count(), 1);
}

async function verify(page, data) {
  const dialog = page.getByRole('dialog', { name: '活动资料', exact: true });
  const lastWrite = () => data.calls.filter(item => item.method !== 'GET').at(-1);
  await dialog.getByText(/推荐依据/).waitFor();
  await dialog.getByText(/原环节已删除/).waitFor();
  await checkFit(dialog);
  if (page.viewportSize().width === 320) {
    await button(dialog, '排除').click();
    await tab(dialog, '已排除 1').click();
    assert.deepEqual(lastWrite(), { method: 'POST', path: '/events/21/assets',
      body: { articleId: 7, revisionId: 32, state: 'excluded' } });
    await button(dialog, '撤销排除').click();
    await tab(dialog, '待核对 1').click();
  }
  await button(dialog, '确认').click();
  await tab(dialog, '已确认 1').click();
  assert.deepEqual(lastWrite(), page.viewportSize().width === 320
    ? { method: 'PATCH', path: '/events/21/assets/1', body: { state: 'linked', previousState: 'pending' } }
    : { method: 'POST', path: '/events/21/assets', body: { articleId: 7, revisionId: 32, state: 'linked' } });
  await button(dialog, '复制写稿素材').click();
  await dialog.getByText(/已复制本场/).waitFor();
  assert.equal(await page.evaluate(() => window.copiedText), material);
  await button(dialog, '撤销确认').click();
  await tab(dialog, '待核对 1').click();
  assert.deepEqual(lastWrite().body, { previousState: 'linked', state: 'pending' });
  await button(dialog, '排除').click();
  await tab(dialog, '已排除 1').click();
  assert.deepEqual(lastWrite().body, { previousState: 'pending', state: 'excluded' });
  await button(dialog, '撤销排除').click();
  await tab(dialog, '待核对 1').click();
  assert.deepEqual(lastWrite().body, { previousState: 'excluded', state: 'pending' });
  assert.ok(await button(dialog, '复制写稿素材').isDisabled());

  await button(dialog, '解除关联').click();
  await button(dialog, '确认解除').click();
  await button(dialog, '关联 第一场').waitFor();
  assert.equal(lastWrite().method, 'DELETE');
  assert.equal(data.calls.at(-1).path, '/events?q=' + encodeURIComponent('第一场') + '&attach=1');
  await dialog.getByRole('combobox', { name: '本册范围' }).click();
  await page.getByRole('option', { name: section.name }).click();
  await button(dialog, '关联 第一场').click();
  await tab(dialog, '待核对 1').waitFor();
  assert.deepEqual(lastWrite().body, { eventId: 21, sectionId: 17 });
  assert.equal(await dialog.getByText(/原环节已删除/).count(), 0);
  await dialog.getByText(/圆桌交流/).waitFor();

  await button(dialog, '补充报道').click();
  const title = dialog.getByLabel('报道标题');
  const link = dialog.getByLabel('原文链接');
  const submitReport = button(dialog.locator('.mamage-modal-footer'), '提交待核对');
  assert.equal(await title.getAttribute('maxlength'), '255');
  assert.equal(await link.getAttribute('maxlength'), null);
  assert.equal(await dialog.getByLabel(/报道要点/).getAttribute('maxlength'), '1000');
  await title.fill('保留的标题');
  await link.fill('javascript:void(0)');
  assert.ok(await submitReport.isDisabled());
  const imported = { kind: 'official', title: '论坛新闻', url: 'https://example.org/1', snippet: '会议要点', published_at: '2026-09-24' };
  const choose = async () => {
    await dialog.locator('input[type=file]').setInputFiles({ name: 'forum.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify([imported])) });
    await dialog.getByRole('button', { name: /论坛新闻/ }).click();
  };
  await choose();
  await button(dialog, '保留原内容').click();
  assert.equal(await title.inputValue(), '保留的标题');
  await choose();
  await button(dialog, '替换内容').click();
  assert.equal(await title.inputValue(), imported.title);
  assert.equal(lastWrite().path, '/albums/8/events');
  await checkFit(dialog);
  await title.fill('修订后标题');
  await link.fill(imported.url + '?token=example-placeholder');
  await submitReport.click();
  await dialog.getByRole('alert').filter({ hasText: /请填写不含账号、密码或访问凭据/ }).waitFor();
  const trackedUrl = imported.url + '?utm_source=' + 'a'.repeat(2048);
  await link.fill(trackedUrl);
  assert.equal(await link.inputValue(), trackedUrl);
  data.reject();
  await submitReport.click();
  await dialog.getByRole('alert').filter({ hasText: /此链接已收录/ }).waitFor();
  assert.equal(await title.inputValue(), '修订后标题');
  await link.press('Enter');
  await tab(dialog, '待核对 2').waitFor();
  assert.deepEqual(lastWrite().body, { title: '修订后标题', url: trackedUrl, channel: '官网新闻',
    summary: imported.snippet, publishedAt: imported.published_at });
  assert.equal(await dialog.getByRole('link', { name: '修订后标题', exact: true }).getAttribute('href'), imported.url);
  await dialog.getByText('手动补充').waitFor();
  await button(dialog.getByRole('article').filter({ hasText: '修订后标题' }), '确认').click();
  await tab(dialog, '已确认 1').click();
  assert.equal(lastWrite().path, '/events/21/assets/2');
  assert.deepEqual(lastWrite().body, { previousState: 'pending', state: 'linked' });

  await button(dialog, '添加场次').click();
  await button(dialog, '已关联 第一场').waitFor();
  assert.equal(await button(dialog, '新建并关联').count(), 0);
  assert.equal(data.calls.at(-1).path, '/events?q=&attach=1');
  await tab(dialog, '新建场次').click();
  assert.equal(await dialog.getByLabel('活动名称', { exact: true }).inputValue(), project.name);
  assert.equal(await dialog.getByLabel('活动名称', { exact: true }).getAttribute('maxlength'), '200');
  await button(dialog.locator('.mamage-modal-footer'), '新建并关联').click();
  await dialog.getByText('暂无待核对的报道').waitFor();
  assert.deepEqual(lastWrite().body, { name: project.name, date: project.eventDate, sectionId: null });
  await dialog.getByRole('combobox', { name: '选择场次' }).click();
  assert.doesNotMatch(await page.getByRole('option', { name: /只读场次/ }).innerText(), /情报待核对/);
  await page.getByRole('option', { name: /权限变更场次.*情报待核对 2 条/ }).click();
  await dialog.getByText('暂无已确认的报道').waitFor();
  assert.equal(data.calls.some(call => call.path === '/events/23/candidates'), false);
  assert.doesNotMatch(await dialog.innerText(), /情报待核对/);
  await dialog.getByRole('combobox', { name: '选择场次' }).click();
  await page.getByRole('option', { name: /只读场次/ }).click();
  await dialog.getByText(/原文已更新/).waitFor();
  assert.equal(data.calls.some(call => call.path === '/events/22/candidates'), false);
  assert.doesNotMatch(await dialog.innerText(), /待核对|已排除|不可见报道|补充报道|解除关联|撤销确认/);
  await dialog.getByRole('combobox', { name: '选择场次' }).click();
  assert.doesNotMatch(await page.getByRole('option', { name: /权限变更场次/ }).innerText(), /情报待核对/);
  await page.getByRole('option', { name: /只读场次/ }).click();
  await checkFit(dialog);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('用户拒绝'); }; });
  await button(dialog, '复制写稿素材').click();
  assert.equal(await dialog.getByLabel('写稿素材', { exact: true }).inputValue(), material);
  await button(dialog, '返回资料').click();
  assert.equal(data.calls.at(-1).path, '/events/22/material');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await button(page, '打开功能').evaluate(el => el === document.activeElement));
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const scenario of [
      { width: 1280, allowed: true, unitId: 11, articles: true, notes: true },
      { width: 320, allowed: true, unitId: 11, visible: true, notes: true },
      { width: 1280, allowed: true, unitId: 11, articles: 'poll' },
      { width: 1280, allowed: true, unitId: 11, articles: true, canSuggestAlbums: true, related: 'rail' },
      { width: 320, allowed: true, unitId: 11, articles: true, canSuggestAlbums: true, related: 'rail', dark: true },
      { width: 320, allowed: true, unitId: 11, visible: true, canSuggestAlbums: true, related: 'panel' },
      { width: 1280, allowed: true, unitId: 11, articles: true, canSuggestAlbums: true, related: 'poll' },
      { width: 1280, allowed: true, unitId: 11, articles: 'edit', canSuggestAlbums: true, related: 'edit' },
      { width: 1280, allowed: true, unitId: 11, articles: true, canSuggestAlbums: 'true' },
      { width: 320, allowed: true, unitId: 11, articles: 'empty', canSuggestAlbums: true },
      { width: 1280, allowed: true, unitId: 11, articles: 'edit' },
      { width: 320, allowed: true, unitId: 11, articles: 'edit' },
      { width: 1280, allowed: true, unitId: 11, articles: 'reader', layout: true },
      { width: 320, allowed: true, unitId: 11, articles: 'reader', layout: true, dark: true },
      { width: 1280, allowed: true, unitId: 11, articles: 'reader', dark: false },
      { width: 320, allowed: true, unitId: 11, articles: 'reader', dark: true },
      { width: 1280, allowed: true, unitId: 11, visible: true, articles: true },
      { width: 1120, allowed: true, unitId: 11, visible: true, articles: 'many' },
      { width: 820, allowed: true, unitId: 11, visible: true, articles: 'many' },
      { width: 320, allowed: true, unitId: 11, visible: true, articles: true },
      { width: 1280, allowed: true, unitId: 11, articles: 'empty', canReview: true },
      { width: 320, allowed: true, unitId: 11, articles: 'empty', canReview: true },
      { width: 320, allowed: true, unitId: 11, articles: 'empty', canReview: true, noDate: true },
      { width: 320, allowed: true, unitId: 11, articles: 'empty', canReview: true, web: 'directory' },
      { width: 1440, allowed: true, unitId: 11, articles: 'empty', canReview: true, web: true },
      { width: 1280, allowed: true, unitId: 11, articles: 'empty', canReview: false, web: true },
      { width: 320, allowed: true, unitId: 11, articles: 'empty', canReview: 'true' },
      { width: 320, allowed: true, unitId: 11, articles: 'empty' },
      { width: 1280, allowed: false, unitId: 11, visible: false },
      { width: 320, allowed: true, unitId: 12, visible: false },
      { width: 1280, allowed: true, unitId: '11', visible: true },
      { width: 320, allowed: true, unitId: null, visible: true },
      { width: 320, allowed: true, unitId: 11, visible: true, intel: true },
      { width: 1280, allowed: true, unitId: 11, visible: true, intel: true, readOnly: true },
    ]) {
      const { width, visible } = scenario;
      const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : 800 },
        isMobile: width === 320, hasTouch: width === 320, reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
      try {
        const data = await setup(page, app, scenario);
        if (scenario.notes) await verifyNotes(page, data, scenario);
        else if (scenario.articles === 'poll') await verifyPhotoPolling(page, data);
        else if (scenario.related === 'rail') await verifyRelatedRail(page, data, scenario);
        else if (scenario.related === 'panel') await verifyRelatedPanel(page, data);
        else if (scenario.related === 'poll') await verifyRelatedPolling(page, data);
        else if (scenario.articles === 'edit') await verifyArticleEdits(page, data, scenario);
        else if (scenario.layout) await verifyLayout(page, data, scenario);
        else if (scenario.articles === 'reader') await verifyReader(page, data, scenario);
        else if (scenario.articles === 'empty') await verifyDiscovery(page, data, scenario);
        else if (scenario.articles) await verifyArticles(page, data, scenario);
        else if (scenario.intel) await verifyIntel(page, data, scenario.readOnly);
        else if (visible) await verify(page, data);
        assert.deepEqual(data.errors, []);
        console.log('活动资料相册组件通过', scenario);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
