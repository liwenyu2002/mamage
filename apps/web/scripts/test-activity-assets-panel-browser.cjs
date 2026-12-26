const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://album.test';
const project = { id: 8, name: '秋季论坛', eventDate: '2026-09-23', photos: [] };
const section = { id: 17, name: '圆桌交流' };
const report = { title: '论坛回顾 · ' + 'A'.repeat(90), url: 'https://example.org/review', channel: '公众号',
  articleId: 7, revisionId: 32, publishedAt: '2026-10-10', summary: '迟发报道' };
const material = '论坛回顾\n来源 https://example.org/review';

// Render the album and its real controls without starting a dev server or loading local env files.
async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/activity-panel-test.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'album-component-entry',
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
          createAppRoot().render(<ProjectDetail projectId={8} shareUnitId={11}
            currentUser={{ id: 5, permissions: window.allowed ? ['ai.generate'] : [] }} />);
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

function fixture() {
  const calls = [];
  const first = { id: 21, name: '第一场', date: null, canEdit: true, sectionId: 9, needsReview: true,
    sectionName: '原环节已删除，待重新选定', linkedCount: 0 };
  const second = { id: 22, name: '只读场次', canEdit: false, date: '2026-02-01', sectionId: null, linkedCount: 1 };
  const album = { canEdit: true, sections: [section], events: [first] };
  const assets = [];
  let rejectNext = false;
  function respond(url, method, body) {
    const route = url.pathname.slice('/api/activity-assets'.length);
    calls.push({ method, path: route + url.search, body });
    if (method === 'GET') {
      if (route === '/albums/8') return album;
      if (route === '/events') {
        assert.equal(url.searchParams.get('attach'), '1');
        return { events: [{ ...first, albums: [] }] };
      }
      if (route === '/events/22') return { ...second, albums: [], assets: [
        { ...report, id: 14, state: 'linked', stale: true }, { ...report, id: 15, title: '不可见报道', state: 'pending' },
      ] };
      if (route === '/events/21/candidates') return { candidates: assets.some(item => item.articleId) ? [] :
        [{ ...report, reason: '活动名称和时间吻合' }] };
      if (route === '/events/21') return { ...first, albums: [], assets };
      if (route === '/events/30') return { id: 30, canEdit: true, assets: [], albums: [] };
      if (route === '/events/30/candidates') return { candidates: [] };
      if (route === '/events/21/material' || route === '/events/22/material') return { text: material };
    }
    if (method === 'DELETE' && route === '/albums/8/events/21') {
      album.events = [];
      return { id: 21 };
    }
    if (method === 'POST' && route === '/albums/8/events') {
      if (body.eventId) {
        album.events = [{ ...first, needsReview: false, sectionId: body.sectionId, sectionName: section.name }];
        return { id: body.eventId };
      }
      album.events.push({ id: 30, ...body, linkedCount: 0, canEdit: true }, second);
      return { id: 30 };
    }
    if (method === 'POST' && route === '/events/21/assets') {
      if (rejectNext) { rejectNext = false; throw Error('此链接已收录'); }
      const id = assets.length + 1;
      assets.push(body.articleId ? { ...report, id, state: body.state } : { ...body, id, state: 'pending' });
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
async function setup(page, app, { allowed, unitId, visible }) {
  const data = fixture();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.addInitScript(flag => {
    window.allowed = flag;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedText = text; } } });
    document.execCommand = () => false;
  }, allowed);
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(p);
    if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (p === '/api/projects/8') return route.fulfill({ json: { ...project, unitId } });
    if (p.startsWith('/api/activity-assets/')) {
      try {
        return route.fulfill({ json: data.respond(url, req.method(), req.postDataJSON()) });
      } catch (error) {
        if (error.message !== '此链接已收录') errors.push(error.message);
        return route.fulfill({ status: 409, json: { error: 'CONFLICT', message: error.message } });
      }
    }
    return route.fulfill({ json: { list: [], total: 0 } });
  });
  await page.goto(origin + '/?projectId=8');
  await button(page, '打开功能').click();
  await page.getByText('开始 ' + project.eventDate, { exact: true }).waitFor();
  assert.equal(await button(page, '活动资料').count(), visible ? 1 : 0);
  assert.deepEqual(data.calls, []);
  if (visible) await button(page, '活动资料').click();
  return { ...data, errors };
}

async function checkFit(dialog) {
  const metrics = await dialog.evaluate(element => {
    const box = element.getBoundingClientRect();
    const body = element.querySelector('.mamage-modal-body');
    // Glass canvases intentionally extend past the edge. Check the actual controls.
    const controls = [...element.querySelectorAll('button, a, textarea')].map(control => control.getBoundingClientRect())
      .filter(rect => rect.width > 0);
    return [box.left, innerWidth - box.right, box.top, innerHeight - box.bottom,
      body.clientWidth - body.scrollWidth, ...controls.map(rect => Math.min(rect.left - box.left, box.right - rect.right))];
  });
  assert.ok(metrics.every(value => value >= -1), '弹层越界 ' + JSON.stringify(metrics));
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
  assert.equal(await title.getAttribute('maxlength'), '255');
  assert.equal(await dialog.getByLabel('原文链接').getAttribute('maxlength'), '2048');
  assert.equal(await dialog.getByLabel(/报道要点/).getAttribute('maxlength'), '1000');
  await title.fill('保留的标题');
  await dialog.getByLabel('原文链接').fill('javascript:void(0)');
  assert.ok(await button(dialog, '提交待核对').isDisabled());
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
  data.reject();
  await button(dialog, '提交待核对').click();
  await dialog.getByRole('alert').filter({ hasText: /此链接已收录/ }).waitFor();
  assert.equal(await title.inputValue(), '修订后标题');
  await button(dialog, '提交待核对').click();
  await tab(dialog, '待核对 2').waitFor();
  assert.deepEqual(lastWrite().body, { title: '修订后标题', url: imported.url, channel: '官网新闻',
    summary: imported.snippet, publishedAt: imported.published_at });
  await button(dialog.getByRole('article').filter({ hasText: '修订后标题' }), '确认').click();
  await tab(dialog, '已确认 1').click();
  assert.equal(lastWrite().path, '/events/21/assets/2');
  assert.deepEqual(lastWrite().body, { previousState: 'pending', state: 'linked' });

  await button(dialog, '添加场次').click();
  await button(dialog, '已关联 第一场').waitFor();
  assert.equal(data.calls.at(-1).path, '/events?q=&attach=1');
  await tab(dialog, '新建场次').click();
  assert.equal(await dialog.getByLabel('活动名称', { exact: true }).inputValue(), project.name);
  assert.equal(await dialog.getByLabel('活动名称', { exact: true }).getAttribute('maxlength'), '200');
  await button(dialog, '新建并关联').click();
  await dialog.getByText('暂无待核对的报道').waitFor();
  assert.deepEqual(lastWrite().body, { name: project.name, date: project.eventDate, sectionId: null });
  await dialog.getByRole('combobox', { name: '选择场次' }).click();
  await page.getByRole('option', { name: /只读场次/ }).click();
  await dialog.getByText(/原文已更新/).waitFor();
  assert.equal(data.calls.some(call => call.path === '/events/22/candidates'), false);
  assert.doesNotMatch(await dialog.innerText(), /待核对|已排除|不可见报道|补充报道|解除关联|撤销确认/);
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
      { width: 1280, allowed: false, unitId: 11, visible: false },
      { width: 320, allowed: true, unitId: 12, visible: false },
      { width: 1280, allowed: true, unitId: '11', visible: true },
      { width: 320, allowed: true, unitId: null, visible: true },
    ]) {
      const { width, visible } = scenario;
      const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : 800 },
        isMobile: width === 320, hasTouch: width === 320, reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
      try {
        const data = await setup(page, app, scenario);
        if (visible) await verify(page, data);
        assert.deepEqual(data.errors, []);
        console.log('活动资料相册组件通过', scenario);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
