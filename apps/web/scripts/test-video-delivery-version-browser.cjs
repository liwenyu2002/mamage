const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const webpack = require('webpack');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const origin = 'http://video-delivery.test';
const draftKey = 'mamage_video_editor_project_v2:7:11';

let dir;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-delivery-version-'));
  await bundle(dir);
});
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

async function bundle(dir) {
  const entry = path.join(dir, 'fixture.jsx');
  const editor = path.resolve(__dirname, '../src/VideoEditor.jsx');
  fs.writeFileSync(entry, `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import Editor from ${JSON.stringify(editor)};
    import { getNavigation } from ${JSON.stringify(path.resolve(__dirname, '../src/utils/navigation.js'))};
    import { bindTabWorkspace } from ${JSON.stringify(path.resolve(__dirname, '../src/services/sessionToken.js'))};
    window.fixtureNav = getNavigation();
    function IncomingPublication({ userId, workspaceId, projectId, platform, onAppend }) {
      return <button onClick={() => onAppend({
        text: '手动选中的稿件段落', sourceTitle: '现场报道', sourceVersion: '修订 3',
      })}>从稿件追加到{platform}（{userId}/{workspaceId}/{projectId}）</button>;
    }
    const params = new URLSearchParams(location.search);
    const source = params.has('activity') ? {
      activityIntent: { eventId: 24, assetId: 42, name: '校友圆桌报道', projectId: params.get('project'),
        matchAlbums: params.getAll('match').map(projectId => ({ projectId })) },
    } : params.has('publication-title')
      ? { incoming: { name: '新闻稿', title: '来稿标题', text: '可单独选用的来稿段落。' } }
      : { IncomingPublication };
    window.bindWorkspace = id => bindTabWorkspace({ 'x-mamage-unit-id': String(id) });
    if (source.activityIntent) window.bindWorkspace(11);
    const root = createRoot(document.getElementById('app'));
    window.openEditor = workspaceId => root.render(<Editor userId={7} workspaceId={workspaceId} {...source} />);
    window.openEditor(11);
  `);
  const compiler = webpack({
    mode: 'development', devtool: false, entry, output: { path: dir, filename: 'fixture.js', chunkFilename: 'chunk-[id].js' },
    resolve: {
      extensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs'],
      modules: [path.resolve(__dirname, '../node_modules')],
    },
    module: { rules: [
      { test: /\.[jt]sx?$/, exclude: /node_modules/, use: { loader: require.resolve('babel-loader'), options: {
        babelrc: false, configFile: false,
        presets: [[require.resolve('@babel/preset-react'), { runtime: 'automatic' }], require.resolve('@babel/preset-typescript')],
      } } },
      { test: /\.css$/, use: [require.resolve('style-loader'), require.resolve('css-loader')] },
    ] },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => compiler.close(closeError => {
    if (error || closeError) reject(error || closeError);
    else if (stats.hasErrors()) reject(Error(stats.toString({ all: false, errors: true })));
    else resolve();
  })));
}

test('edits distinguish delivery versions, preserve old copies and MP4s, and allow an explicit article excerpt', { timeout: 30000 }, async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    const errors = [], saves = [], jobs = [], renderedVersions = [], renderRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    let version = 1;
    await context.addInitScript(key => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
      const read = Storage.prototype.getItem, write = Storage.prototype.setItem;
      const publication = name => name.startsWith('mamage_video_publication_v1:');
      Storage.prototype.getItem = function (name) {
        if (this === localStorage && window.blockPublicationReads && publication(name)) throw new DOMException('blocked', 'SecurityError');
        return read.call(this, name);
      };
      Storage.prototype.setItem = function (name, value) {
        if (this === localStorage && window.blockPublicationWrites && publication(name)) throw new DOMException('full', 'QuotaExceededError');
        return write.call(this, name, value);
      };
      if (new URL(location.href).searchParams.has('unreadable')) window.blockPublicationReads = true;
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, JSON.stringify({
        serverProjectId: '42', cloudVersion: 1, cloudSynced: true, name: '版本夹具',
        aspectRatio: '9:16', clips: [{ id: 'opening', kind: 'blank', inPoint: 0, outPoint: 2 }],
      }));
    }, draftKey);
    await context.route('**/*', route => {
      const req = route.request();
      const { origin: host, pathname } = new URL(req.url());
      if (host !== origin) return route.abort();
      if (pathname === '/') return route.fulfill({ contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/fixture.js"></script>' });
      if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(pathname)) {
        return route.fulfill({ path: path.join(dir, path.basename(pathname)), contentType: 'text/javascript' });
      }
      if (pathname === '/api/video-projects') return route.fulfill({ json: { projects: [] } });
      if (pathname === '/api/video-projects/42' && req.method() === 'GET') {
        return route.fulfill({ json: { project: { id: '42', version } } });
      }
      if (pathname === '/api/video-projects/42' && req.method() === 'PUT') {
        const update = req.postDataJSON();
        assert.equal(update.expectedVersion, version);
        saves.push(update);
        return route.fulfill({ json: { project: { id: '42', version: ++version } } });
      }
      if (pathname === '/api/video-projects/42/render') {
        const payload = req.postDataJSON();
        const { expectedVersion, publicationCutFingerprint } = payload;
        renderRequests.push(payload);
        if (renderRequests.length === 2) {
          return route.fulfill({ json: { job: { ...jobs[0], status: 'queued', outputUrl: null }, replayed: true } });
        }
        assert.equal(expectedVersion, version);
        assert.match(publicationCutFingerprint, /^[a-f0-9]{1,16}$/);
        renderedVersions.push(version);
        const job = { id: String(jobs.length + 1), projectId: '42', status: 'completed', progress: 100,
          outputUrl: `/cut-v${version}.mp4`, options: { projectVersion: version } };
        jobs.push(job);
        if (jobs.length === 1) return route.abort('connectionreset');
        return route.fulfill({ json: { job } });
      }
      const job = jobs.find(item => pathname === `/api/video-projects/renders/${item.id}`);
      return job ? route.fulfill({ json: { job } }) : route.abort();
    });

    const button = name => page.getByRole('button', { name, exact: true });
    const panel = page.getByRole('dialog', { name: '发布文案' });
    const body = panel.getByRole('textbox', { name: '正文', exact: true });
    const download = page.getByRole('link', { name: '下载 MP4' });
    await page.goto(origin);
    await button('FFmpeg 导出').click();
    await page.getByText(/未收到导出回执.*核对上次/).waitFor();
    await page.reload();
    await page.getByText(/未收到导出回执.*核对上次/).waitFor();
    await button('FFmpeg 导出').click();
    await download.waitFor();
    assert.deepEqual(renderRequests[1], renderRequests[0]);
    assert.match(renderRequests[0].clientRequestId, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(await download.getAttribute('href'), '/cut-v1.mp4');
    await page.getByText('导出自剪辑 v1 · 画面与当前剪辑一致').waitFor();
    await button('发布文案').click();
    await body.fill('人工写的简介');
    await button('从稿件追加到wechat（7/11/42）').click();
    const original = '人工写的简介\n\n手动选中的稿件段落';
    assert.equal(await body.inputValue(), original);
    await panel.getByText('文案出处（1）').click();
    await panel.getByText('稿件 · 现场报道 · 修订 3').waitFor();
    await panel.getByText('文案未核对剪辑版本', { exact: true }).waitFor();
    await button('按当前片段重新核对').click();
    await button('确认已核对当前剪辑').click();
    await panel.getByText('文案对应剪辑 v1 · 与当前剪辑一致').waitFor();
    await button('取消').click();

    await button('＋ 留白').click();
    await page.getByText('导出自剪辑 v1 · 旧版成片').waitFor();
    assert.equal(await download.getAttribute('href'), '/cut-v1.mp4');
    await button('立即保存').click();
    await page.getByText('当前剪辑 v2', { exact: true }).waitFor();
    await button('发布文案').click();
    await panel.getByText('文案对应剪辑 v1 · 待复核').waitFor();
    await button('按当前片段重新核对').click();
    await button('确认已核对当前剪辑').click();
    assert.equal(await body.inputValue(), original);
    await panel.getByText('文案对应剪辑 v2 · 与当前剪辑一致').waitFor();
    await body.fill('改为第二版简介');
    await panel.getByText('文案未核对剪辑版本', { exact: true }).waitFor();
    const copyFirstVersion = panel.locator('li').filter({ has: page.getByText('剪辑 v1', { exact: true }) })
      .getByRole('button', { name: '复制旧版文案' });
    await panel.getByText('历史文案').click();
    await copyFirstVersion.click();
    assert.equal(await page.evaluate(() => window.copied), original);
    await button('取消').click();
    await button('FFmpeg 导出').click();
    await page.getByText('导出自剪辑 v2 · 画面与当前剪辑一致').waitFor();
    assert.equal(await download.getAttribute('href'), '/cut-v2.mp4');
    await page.getByText('历史导出').click();
    await button('查看 v1 导出').click();
    await page.getByText('导出自剪辑 v1 · 旧版成片').waitFor();
    assert.equal(await download.getAttribute('href'), '/cut-v1.mp4');

    await page.reload();
    await page.getByText('历史导出').click();
    await button('查看 v2 导出').click();
    assert.equal(await download.getAttribute('href'), '/cut-v2.mp4');
    await button('发布文案').click();
    assert.equal(await body.inputValue(), '改为第二版简介');
    await panel.getByText('历史文案').click();
    await copyFirstVersion.click();
    assert.equal(await page.evaluate(() => window.copied), original);
    assert.deepEqual(renderedVersions, [1, 2]);
    assert.notEqual(renderRequests[2].clientRequestId, renderRequests[0].clientRequestId);
    assert.ok(saves.every(payload => !JSON.stringify(payload).includes('手动选中的稿件段落')));
    const second = await context.newPage();
    second.setDefaultTimeout(4500);
    const secondButton = name => second.getByRole('button', { name, exact: true });
    const secondPanel = second.getByRole('dialog', { name: '发布文案' });
    const secondBody = secondPanel.getByRole('textbox', { name: '正文', exact: true });
    await second.goto(origin);
    await secondButton('发布文案').click();
    assert.equal(await secondBody.inputValue(), '改为第二版简介');
    await body.fill('甲页的文字');
    await secondBody.fill('乙页的文字');
    await secondPanel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor();
    assert.equal(await secondBody.inputValue(), '乙页的文字');
    assert.equal(await body.inputValue(), '甲页的文字');
    const platform = secondPanel.getByLabel('发布平台');
    await platform.selectOption('douyin');
    await secondBody.fill('抖音独立保存');
    await secondPanel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor();
    await platform.selectOption('wechat');
    assert.equal(await secondBody.inputValue(), '乙页的文字');

    await secondButton('取消').click();
    await secondButton('保留标签页副本并关闭').click();
    await second.reload();
    await secondButton('发布文案').click();
    assert.equal(await secondBody.inputValue(), '乙页的文字');
    await secondPanel.getByText('查看已保存版本（1）').click();
    await secondPanel.getByText('甲页的文字', { exact: true }).waitFor();
    await secondButton('保留此标签页文案').click();
    await secondButton('确认保留').click();
    await secondPanel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor({ state: 'hidden' });
    await secondPanel.getByText('历史文案', { exact: true }).click();
    await secondPanel.locator('li').filter({ hasText: '甲页的文字' }).getByRole('button', { name: '复制旧版文案' }).click();
    assert.equal(await second.evaluate(() => window.copied), '甲页的文字');

    await second.evaluate(() => { window.blockPublicationWrites = true; });
    await secondBody.fill('容量不足时写的文字');
    await secondPanel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor();
    const outgoing = second.waitForEvent('download');
    await secondButton('下载未保存文案备份').click();
    const backup = await outgoing;
    assert.equal(JSON.parse(fs.readFileSync(await backup.path(), 'utf8')).wechat.body, '容量不足时写的文字');
    await secondButton('取消').click();
    await secondButton('保留标签页副本并关闭').click();
    await second.goto(origin + '/?unreadable=1');
    assert.ok(await second.evaluate(() => window.fixtureNav.navigate('/function/video')));
    await secondButton('发布文案').click();
    await secondPanel.getByText('本机草稿暂不可读，已有文案不会被覆盖。', { exact: true }).waitFor();
    assert.equal(await secondBody.inputValue(), '容量不足时写的文字');
    await secondBody.fill('读取失败时继续编辑的文字');
    const prompts = [];
    second.on('dialog', dialog => {
      prompts.push(dialog.type());
      return dialog.dismiss();
    });
    const beforeUnloadBlocked = () => second.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    const leave = () => second.evaluate(() => window.fixtureNav.navigate('/function/news'));
    assert.ok(await beforeUnloadBlocked());
    await second.goBack();
    await second.waitForURL(origin + '/function/video');
    assert.deepEqual(prompts, ['confirm']);
    assert.equal(await secondBody.inputValue(), '读取失败时继续编辑的文字');
    await secondButton('取消').click();
    await secondButton('继续编辑').waitFor();
    assert.equal(await leave(), false);
    assert.deepEqual(prompts, ['confirm'], '已有关闭确认时不再弹出离开确认');
    await secondButton('继续编辑').click();
    assert.equal(await leave(), false);
    assert.deepEqual(prompts, ['confirm', 'confirm']);
    await second.evaluate(() => { window.blockPublicationReads = false; });
    await secondButton('重试保存').click();
    await secondPanel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await beforeUnloadBlocked(), false);
    assert.ok(await leave());
    assert.deepEqual(prompts, ['confirm', 'confirm'], '重试保存成功后允许离开');
    await secondButton('取消').click();
    await second.goto(origin);
    await secondButton('发布文案').click();
    assert.equal(await secondBody.inputValue(), '读取失败时继续编辑的文字');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});


test('导出保存中撤销字幕，成片保留提交版，工程按回执版本自动补存', { timeout: 20000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const writes = [], exports = [];
  const hold = Promise.withResolvers();
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({
      serverProjectId: '42', cloudVersion: 1, cloudSynced: true, name: '撤销字幕',
      clips: [{ id: 'opening', kind: 'blank', inPoint: 0, outPoint: 5 }],
    }));
  }, draftKey);
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin: host, pathname } = new URL(request.url());
    if (host !== origin) return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/fixture.js"></script>' });
    if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(pathname)) {
      return route.fulfill({ path: path.join(dir, path.basename(pathname)), contentType: 'text/javascript' });
    }
    if (pathname === '/api/video-projects') return route.fulfill({ json: { projects: [] } });
    if (pathname === '/api/video-projects/42') {
      if (request.method() === 'PUT') {
        writes.push(request.postDataJSON());
        if (writes.length === 1) await hold.promise;
      }
      return route.fulfill({ json: { project: { id: '42', version: writes.length + 1 } } });
    }
    if (pathname === '/api/video-projects/42/render') {
      exports.push(request.postDataJSON());
      return route.fulfill({ json: { job: { id: '19', projectId: '42', status: 'completed', progress: 100,
        options: { projectVersion: 2 }, outputUrl: '/cut-v2.mp4' } } });
    }
    return route.abort();
  });
  await page.goto(origin);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.getByPlaceholder(/添加字幕/).fill('临时字幕');
  const saving = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/video-projects/42'));
  await button('＋ 字幕').click();
  await button('FFmpeg 导出').click();
  await saving;
  await page.getByTitle('撤销', { exact: true }).click();
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).captions?.length === 0, draftKey);
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).cloudSynced, draftKey), false,
    '旧版仍在写入，撤销结果不能在刷新时误认为已同步');
  assert.equal(await page.locator('.ve-save-status.is-saved').count(), 0);
  hold.resolve();
  await page.getByText('当前剪辑 v3', { exact: true }).waitFor();
  await page.getByText('导出自剪辑 v2 · 旧版成片', { exact: true }).waitFor();
  assert.deepEqual(writes.map(item => item.expectedVersion), [1, 2]);
  assert.deepEqual(writes.map(item => item.project.captions.map(cue => cue.text)), [['临时字幕'], []]);
  assert.deepEqual(exports.map(item => item.expectedVersion), [2]);
  const { videoCutFingerprint } = await import('../src/utils/videoDeliveryVersion.mjs');
  assert.equal(exports[0].publicationCutFingerprint, videoCutFingerprint(writes[0].project));
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), draftKey);
  assert.equal(saved.cloudSynced, true);
  assert.equal(saved.cloudVersion, 3);
  assert.deepEqual(saved.captions, []);
});

test('已受理的导出按工作空间接续，历史预览不替换轮询、取消或随片文案', { timeout: 30000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const activeKey = 'mamage_video_renders_v1:["7","11","42"]:active';
  const activeId = () => page.evaluate(key => localStorage.getItem(key), activeKey);
  const errors = [], submitted = [], reads = [], history = [], canceled = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(key => {
    for (const workspace of [11, 12]) {
      localStorage.setItem(key.replace(/11$/, workspace), JSON.stringify({
        serverProjectId: '42', cloudVersion: 2, cloudSynced: true, name: '工程 ' + workspace,
        clips: [{ id: 'opening', kind: 'blank', inPoint: 0, outPoint: 2 }],
      }));
    }
  }, draftKey);
  const old = { id: '88', projectId: '42', projectVersion: 1, status: 'completed', progress: 100,
    outputUrl: '/88.mp4', options: { publicationCount: 1 } };
  const checking = Promise.withResolvers(), release = Promise.withResolvers();
  let job;
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const pathName = url.pathname;
    const unit = req.headers()['x-mamage-unit-id'];
    const reply = json => route.fulfill({ json });
    if (url.origin !== origin) { errors.push(url.origin); return route.abort(); }
    if (pathName === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/fixture.js"></script>' });
    if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(pathName)) {
      return route.fulfill({ path: path.join(dir, path.basename(pathName)), contentType: 'text/javascript' });
    }
    if (pathName === '/api/video-projects') return reply({ projects: [] });
    if (pathName === '/api/video-projects/42' && req.method() === 'GET') {
      history.push([unit, url.search]);
      return reply({ project: { id: '42', version: 2 }, renderHistory: { jobs: [old], nextBeforeId: null } });
    }
    if (pathName === '/api/video-projects/42/render') {
      submitted.push(req.postDataJSON());
      job = { id: String(90 + submitted.length), projectId: '42', status: 'queued',
        options: { projectVersion: 2, publicationCount: 1, submission: { cut: submitted.at(-1).publicationCutFingerprint } } };
      return reply({ job });
    }
    if (pathName === '/api/video-projects/renders/88/publications') {
      return route.fulfill({ status: 403, json: { error: 'forbidden' } });
    }
    if (pathName === '/api/video-projects/renders/91') {
      reads.push(unit);
      checking.resolve();
      await release.promise;
      return reply({ job });
    }
    if (pathName === '/api/video-projects/renders/91/publications') {
      return reply({ items: [{ platform: 'wechat', revision: 1, draft: { body: '随片保留的原稿', topics: '' } }] });
    }
    if (pathName === '/api/video-projects/renders/92') return reply({ job });
    if (pathName === '/api/video-projects/renders/92/cancel') {
      canceled.push(unit);
      return reply({ job: { ...job, status: 'canceled' } });
    }
    if (pathName === '/api/video-projects/renders/93') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
    if (pathName === '/api/video-projects/renders/94') return reply({ job: { ...old, id: '94', projectId: '43' } });
    if (pathName === '/api/video-projects/renders/95') return reply({ job: old });
    errors.push(req.method() + ' ' + pathName);
    return route.abort();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const start = button('FFmpeg 导出'), cancel = button('取消导出'), back = button('返回当前导出');
  const preview = async () => {
    if (!await button('查看 v1 导出').isVisible()) await page.getByText('历史导出', { exact: true }).click();
    await button('查看 v1 导出').click();
    await page.locator('a[href="/88.mp4"]').waitFor();
  };
  await page.goto(origin);
  await start.click();
  await cancel.waitFor();
  assert.equal(await activeId(), '91');
  await page.evaluate(() => window.openEditor(12));
  await page.waitForFunction(() => document.querySelector('[aria-label="工程名称"]').value === '工程 12');
  await page.getByText('历史导出', { exact: true }).waitFor();
  assert.equal(await start.isEnabled(), true);
  assert.deepEqual(reads, []);
  await page.evaluate(() => window.openEditor(11));
  await checking.promise;
  assert.equal(await start.isDisabled(), true);
  assert.equal(await cancel.count(), 0);
  job = { ...job, status: 'running', progress: 35 };
  release.resolve();
  await cancel.waitFor();
  await page.reload();
  await cancel.waitFor();
  await preview();
  await page.getByText(/当前导出 35%/).waitFor();
  assert.equal(await cancel.isVisible(), true);
  assert.equal(await start.isDisabled(), true);
  await start.evaluate(node => node.click());
  await back.click();
  assert.equal(await page.getByRole('link', { name: '下载 MP4' }).count(), 0);
  await preview();
  job = { ...job, status: 'completed', progress: 100, outputUrl: '/91.mp4' };
  await page.getByText(/当前导出 100%/).waitFor();
  assert.equal(await activeId(), null);
  assert.equal(await page.locator('a[href="/88.mp4"]').isVisible(), true);
  assert.equal(submitted.length, 1);
  assert.ok(reads.length >= 3 && reads.every(unit => unit === '11'));
  assert.deepEqual(history, ['11', '12', '11', '11'].map(unit => [unit, '?includeRenderHistory=1']));
  await back.click();
  await page.locator('a[href="/91.mp4"]').waitFor();
  await button('随片文案').click();
  await page.getByText('随片保留的原稿').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await start.click();
  await cancel.waitFor();
  await preview();
  await button('查看 v2 导出').waitFor();
  await button('随片文案').click();
  await page.getByText('当前无法访问此工程的导出历史。').waitFor();
  assert.equal(await activeId(), '92');
  assert.equal(await start.isDisabled(), true);
  await button('重试读取历史').click();
  await page.locator('a[href="/88.mp4"]').waitFor();
  await cancel.click();
  await cancel.waitFor({ state: 'hidden' });
  assert.deepEqual(canceled, ['11']);
  assert.equal(await activeId(), null);
  assert.equal(await start.isEnabled(), true);
  assert.notEqual(submitted[0].clientRequestId, submitted[1].clientRequestId);
  for (const id of ['93', '94', '95']) {
    await page.evaluate(([key, id]) => localStorage.setItem(key, id), [activeKey, id]);
    await page.reload();
    await page.waitForFunction(key => localStorage.getItem(key) === null, activeKey);
    assert.equal(await page.getByRole('link', { name: '下载 MP4' }).count(), 0);
    assert.equal(await start.isEnabled(), true);
  }
  assert.equal(submitted.length, 2);
  assert.deepEqual(errors, []);
});

test('云端导出历史按当前工程恢复，支持分页、撤权和迟到响应隔离', { timeout: 30000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(4500);
  const errors = [], requests = [], unexpected = [];
  page.on('pageerror', error => errors.push(error.message));
  const { videoCutFingerprint } = await import('../src/utils/videoDeliveryVersion.mjs');
  const timeline = {
    aspectRatio: '16:9', audioClips: [],
    captions: [{ id: 'a1', at: 2, end: 4, text: '第二组发言' }, { id: 'a2', at: 4, end: 6, text: '未采用的字幕' }],
    sources: [{ id: 'a', productionPhotoId: '21', name: '大会采访', duration: 6 }],
    clips: [{ id: 'opening', sourceId: 'a', inPoint: 0, outPoint: 6,
      transcriptCue: { start: 0, end: 2, text: '三十明', correctedText: '十三名' } }],
  };
  const reviewedCut = { version: 9, fingerprint: videoCutFingerprint(timeline) };
  const quote = { kind: 'quote', source: '大会采访', original: '三十明', text: '十三名',
    start: 0, end: 2, sourceStart: 0, sourceEnd: 2 };
  const caption = { kind: 'caption', start: 2, end: 4, text: '第一组发言' };
  const oldCut = { version: 4, fingerprint: videoCutFingerprint({ ...timeline, captions: [caption] }) };
  const project = (id, version = 9) => ({ id, name: '工程 ' + id, version, project: timeline });
  const cachedKey = 'mamage_video_renders_v1:' + JSON.stringify(['7', '11', '42']);
  await context.addInitScript(({ draftKey, cachedKey, timeline }) => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
    if (!localStorage.getItem(draftKey)) localStorage.setItem(draftKey, JSON.stringify({
      serverProjectId: '42', cloudVersion: 9, cloudSynced: true, name: '工程 42',
      ...timeline,
    }));
    localStorage.setItem(cachedKey, JSON.stringify([{ id: '700', version: 7, fingerprint: 'local-only' }]));
  }, { draftKey, cachedKey, timeline });
  let finishPage;
  let pageStarted;
  const pendingPage = new Promise(resolve => { pageStarted = resolve; });
  let cursorBehavior = 'success';
  let textBehavior = 'retry';
  const renderedCopies = [];
  const job = (id, projectId, projectVersion) => ({
    id, projectId, projectVersion, options: { projectVersion: 9,
      ...(id === '124' && { publicationCount: 3, submission: { cut: reviewedCut.fingerprint } }),
      ...(id === '43' && { publicationCount: 1, submission: { cut: oldCut.fingerprint } }),
      ...(id === '125' && { publicationCount: 0 }) },
    finishedAt: id === '125' ? '2026-07-12T08:30:00Z' : '2026-07-11T08:00:00Z',
    status: 'completed', progress: 100, outputUrl: '/fixture-render-' + id + '.mp4',
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { unexpected.push(url.href); return route.abort(); }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/fixture.js"></script>' });
    if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(url.pathname)) {
      return route.fulfill({ path: path.join(dir, path.basename(url.pathname)), contentType: 'text/javascript' });
    }
    if (request.method() !== 'GET') { unexpected.push(request.method() + ' ' + url.pathname); return route.abort(); }
    if (url.pathname === '/api/video-projects') return route.fulfill({ json: { projects: [project('42'), project('43')] } });
    if (url.pathname === '/api/video-projects/renders/43/publications') {
      return route.fulfill({ json: { items: [{ platform: 'xiaohongshu', revision: 3,
        draft: { body: '第一组发言', topics: '', reviewedCut: oldCut, references: [caption] } }] } });
    }
    if (url.pathname === '/api/video-projects/renders/124/publications') {
      renderedCopies.push(request.headers()['x-mamage-unit-id']);
      if (textBehavior === 'denied') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      if (textBehavior === 'retry') return route.fulfill({ json: { items: [] } });
      return route.fulfill({ json: { items: [
        { platform: 'douyin', revision: 2, draft: { title: '抖音发布标题', body: '投票现场', topics: '#代表大会 #校园',
          reviewedCut, references: [quote, { ...caption, text: '第二组发言' }] } },
        { platform: 'xiaohongshu', revision: 3, draft: { body: '第一组发言', topics: '', reviewedCut, references: [caption] } },
        { platform: 'wechat', revision: 1, draft: { title: '代表们在闭幕会上发言', body: '三十名代表发言', topics: '校园',
          reviewedCut, references: [{ ...quote, text: '三十名' }] } },
      ] } });
    }
    const id = /^\/api\/video-projects\/(42|43)$/.exec(url.pathname)?.[1];
    if (!id) { unexpected.push(url.pathname); return route.abort(); }
    assert.equal(request.headers()['x-mamage-unit-id'], '11');
    const current = project(id);
    if (url.searchParams.get('includeRenderHistory') !== '1') return route.fulfill({ json: { project: current } });
    const cursor = url.searchParams.get('renderBeforeId');
    requests.push([id, cursor]);
    const reply = (jobs, nextBeforeId) => route.fulfill({ json: { project: current, renderHistory: { jobs, nextBeforeId } } });
    if (id === '43') return reply([job('43', '43', 4)], null);
    if (cursorBehavior === 'empty') return reply([], null);
    if (!cursor) return reply([job('125', '42', 9), job('124', '42', 9), job('123', '42', null), job('122', '43', 8)], '123');
    if (cursorBehavior === 'paused') {
      await new Promise(resolve => { finishPage = resolve; pageStarted(); });
      return reply([job('120', '42', 2)], null).catch(() => {});
    }
    if (cursorBehavior === 'denied') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
    if (cursor === '123') return reply([], '121');
    return reply([job('123', '42', null), job('120', '42', 2)], null);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const history = page.getByText('历史导出', { exact: true });
  const download = page.getByRole('link', { name: '下载 MP4' });
  const projects = page.getByLabel('载入云端工程');
  await page.goto(origin);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 720 });
  const actions = page.locator('.ve-delivery-actions button');
  await actions.first().waitFor();
  assert.deepEqual(await actions.allTextContents(), ['立即保存', '发布文案', 'FFmpeg 导出']);
  const boxes = await actions.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
  assert.ok(boxes.every(box => box.top === boxes[0].top && box.left >= 0 && box.right <= 320 && box.height >= 44));
  await page.setViewportSize(desktop);
  await history.click();
  const sameCut = button('查看 v9 导出');
  const withCopy = sameCut.filter({ hasText: '随片文案 3 份' });
  assert.equal(await sameCut.count(), 2);
  for (const [entry, date] of [[withCopy, '2026-07-11T08:00:00Z'], [sameCut.filter({ hasText: '随片文案 0 份' }), '2026-07-12T08:30:00Z']]) {
    const time = await page.evaluate(value => new Date(value).toLocaleString('zh-CN'), date);
    assert.ok((await entry.innerText()).includes(time));
  }
  await withCopy.press('Enter');
  await page.getByText('导出自剪辑 v9 · 画面与当前剪辑一致').waitFor();
  assert.equal(await download.getAttribute('href'), '/fixture-render-124.mp4');
  const copies = button('随片文案');
  const copyDialog = page.getByRole('dialog', { name: '导出时的文案 · 剪辑 v9' });
  assert.ok(await copies.evaluate(node => node === document.activeElement));
  assert.deepEqual(renderedCopies, []);
  await copies.click();
  await copyDialog.getByText('暂时无法读取这次导出的文案。').waitFor();
  assert.equal(await copyDialog.getByRole('button', { name: '复制文案' }).count(), 0);
  textBehavior = 'success';
  await button('重试').click();
  await copyDialog.getByText('代表们在闭幕会上发言').waitFor();
  const handoff = async () => {
    const outgoing = page.waitForEvent('download');
    await button('下载随片交接单').click();
    const sheet = await outgoing;
    return fs.readFileSync(await sheet.path(), 'utf8');
  };
  await copyDialog.getByText('文案待复核 · 字幕已改，请核对引语').waitFor();
  await copyDialog.getByText('取用时「三十名」 · 导出时校订「十三名」').waitFor();
  const pending = await handoff();
  assert.match(pending, /文案待复核 · 字幕已改，请核对引语/);
  assert.match(pending, /三十名代表发言/);
  assert.match(pending, /校对稿 · 三十名\n本次校订 · 十三名/);
  await button('复制标题').click();
  await page.waitForFunction(() => window.copied === '代表们在闭幕会上发言');
  await copyDialog.getByRole('button', { name: '抖音', exact: true }).click();
  assert.equal(await copyDialog.getByText(/文案待复核/).count(), 0);
  const reviewed = await handoff();
  assert.match(reviewed, /已核对本版文案/);
  assert.doesNotMatch(reviewed, /本次校订|三十名/);
  await button('复制文案').click();
  await page.waitForFunction(() => window.copied === '投票现场\n\n#代表大会 #校园');
  await copyDialog.getByRole('button', { name: '小红书', exact: true }).click();
  await copyDialog.getByText('文案待复核 · 手动字幕已改，请核对正文').waitFor();
  const manual = await handoff();
  assert.match(manual, /文案待复核 · 手动字幕已改，请核对正文/);
  assert.match(manual, /预览字幕\n第一组发言\n本次校订 · 第二组发言/);
  assert.doesNotMatch(manual, /核对引语|已核对本版|未采用的字幕|十三名/);
  await page.keyboard.press('Escape');
  await copyDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(renderedCopies, ['11', '11']);
  assert.equal(await button('查看 v7 导出').count(), 0);
  assert.equal(await button('查看 v8 导出').count(), 0);
  await button('查看版本未知的导出').click();
  await page.getByText('导出版本未知', { exact: true }).waitFor();
  assert.equal(await download.getAttribute('href'), '/fixture-render-123.mp4');
  assert.ok(await download.evaluate(node => node === document.activeElement));
  assert.equal(await copies.count(), 0);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).searchParams.get('renderBeforeId') === '123'),
    button('加载更多导出').click(),
  ]);
  await button('加载更多导出').click();
  await button('查看 v2 导出').click();
  await page.getByText('导出自剪辑 v2 · 旧版成片').waitFor();
  assert.equal(await button('查看版本未知的导出').count(), 1);
  assert.deepEqual(requests, [['42', null], ['42', '123'], ['42', '121']]);

  await page.reload();
  await history.click();
  cursorBehavior = 'paused';
  await button('加载更多导出').click();
  await pendingPage;
  await projects.selectOption('43');
  await page.waitForFunction(() => document.querySelector('[aria-label="工程名称"]').value === '工程 43');
  finishPage();
  if (!(await button('查看 v4 导出').isVisible())) await history.click();
  await button('查看 v4 导出').click();
  assert.equal(await download.getAttribute('href'), '/fixture-render-43.mp4');
  await copies.click();
  const oldDialog = page.getByRole('dialog', { name: '导出时的文案 · 剪辑 v4' });
  await oldDialog.getByText('随片历史记录 · 未比对导出时的字幕').waitFor();
  const historical = await handoff();
  assert.match(historical, /随片历史记录/);
  assert.match(historical, /第一组发言/);
  assert.doesNotMatch(historical, /已核对本版|文案待复核|第二组发言|本次校订/);
  await page.keyboard.press('Escape');
  await oldDialog.waitFor({ state: 'hidden' });
  assert.equal(await button('查看 v2 导出').count(), 0);
  assert.equal(await button('查看 v7 导出').count(), 0);

  await projects.selectOption('42');
  await page.waitForFunction(() => document.querySelector('[aria-label="工程名称"]').value === '工程 42');
  await history.waitFor();
  if (!(await withCopy.isVisible())) await history.click();
  await withCopy.click();
  textBehavior = 'denied';
  await copies.click();
  await page.getByText('当前无法访问此工程的导出历史。').waitFor();
  await download.waitFor({ state: 'hidden' });
  await copyDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(renderedCopies, ['11', '11', '11']);
  await button('重试读取历史').click();
  await download.waitFor();
  assert.equal(await download.getAttribute('href'), '/fixture-render-124.mp4');
  await history.click();
  cursorBehavior = 'denied';
  await button('加载更多导出').click();
  await page.getByText('当前无法访问此工程的导出历史。').waitFor();
  await download.waitFor({ state: 'hidden' });
  assert.equal(await button('查看 v7 导出').count(), 0);
  cursorBehavior = 'empty';
  await button('重试读取历史').click();
  await page.locator('.ve-render-card').waitFor({ state: 'hidden' });
  assert.equal(await history.count(), 0);
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cachedKey),
    [{ id: '700', version: 7, fingerprint: 'local-only' }]);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
});

test('带来的报道可只取来源环节视频，撤权或关联变化时保留稿件和剪辑', { timeout: 20000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4500);
  const errors = [], reads = [], media = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(key => {
    localStorage.setItem('mamage_jwt_token', 'video-offline');
    localStorage.setItem(key, JSON.stringify({
      name: '返校日初剪', creationKey: 'return-day',
      sources: [{ id: 'camera', name: '开场原片', duration: 12 }],
      clips: [{ id: 'intro', sourceId: 'camera', inPoint: 1, outPoint: 8 }],
    }));
  }, draftKey);
  const album = { projectId: 55, title: '返校日', sectionId: 8, sectionName: '圆桌' };
  let state = 'linked', denied = false, changeAt = 0, withdrawAt = 0;
  const firstRead = Promise.withResolvers();
  let hold;
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin || req.method() !== 'GET') {
      errors.push(req.method() + ' ' + url.pathname);
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div><div id="app"></div><script src="/fixture.js"></script>' });
    if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(url.pathname)) {
      return route.fulfill({ path: path.join(dir, path.basename(url.pathname)), contentType: 'text/javascript' });
    }
    if (url.pathname === '/api/video-projects') return route.fulfill({ json: { projects: [] } });
    if (url.pathname.startsWith('/api/')) reads.push([url.pathname, req.headers()['x-mamage-unit-id']]);
    if (url.pathname === '/api/activity-assets/events/24') {
      const current = reads.length === changeAt ? { ...album, sectionId: 9 } : album;
      const status = reads.length === withdrawAt ? 'pending' : state;
      const respond = () => route.fulfill({ json: { id: 24, assets: [{ id: 41, state: 'linked' }, { id: 42, state: status }],
        albums: [{ projectId: 56, title: '其他相册' }, current] } });
      if (reads.length === hold?.at) {
        hold.started.resolve();
        return hold.release.promise.then(respond);
      }
      return reads.length === 1 ? firstRead.promise.then(respond) : respond();
    }
    if (url.pathname === '/api/photos') {
      media.push([url.searchParams.get('projectId'), url.searchParams.get('mediaType')]);
      if (denied) return route.fulfill({ status: 403, json: { message: '本册读取权限已撤回' } });
      return route.fulfill({ json: { list: [
        { id: 70, projectId: 55, timelineSectionId: 8, title: '圆桌原片', playbackUrl: '/media/70', duration: 10 },
        { id: 71, projectId: 55, timelineSectionId: 9, title: '其他环节', playbackUrl: '/media/71', duration: 8 },
      ] } });
    }
    if (url.pathname.startsWith('/api/')) errors.push(url.pathname);
    return route.fulfill({ status: 404, body: '' });
  });
  const open = () => page.getByRole('button', { name: '选段写视频文案' }).click();
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  const load = panel.getByRole('button', { name: '载入来源相册视频', exact: true });
  await page.goto(origin + '/?activity&match=55&match=56');
  await open();
  await panel.getByRole('button', { name: '从带来的报道选段' }).waitFor();
  assert.equal(await load.count(), 0, '多个候选相册不能默认取第一个');
  await page.goto(origin + '/?activity&project=55');
  await open();
  const field = name => panel.getByRole('textbox', { name, exact: true });
  const copy = { 标题: '返校日', 正文: '已有采访开场。', 话题: '#校友' };
  for (const [name, text] of Object.entries(copy)) await field(name).fill(text);
  const saved = () => page.evaluate(key => ({
    clips: JSON.parse(localStorage.getItem(key)).clips,
    drafts: Object.entries(localStorage).filter(([name]) => name.startsWith('mamage_video_publication_v1:')).sort(),
  }), draftKey);
  const before = await saved();
  assert.ok(before.drafts.length && before.clips.length);
  assert.deepEqual(reads, [], '进入发布文案不预读报道或素材');
  assert.ok(await load.isVisible(), '应能直接载入来源视频，无需先选段写入文案');
  const cards = page.locator('.ve-media-card');
  state = 'rejected';
  await load.click();
  assert.ok(await load.isDisabled(), '复核期间不应重复载入');
  firstRead.resolve();
  await page.getByText('找不到对应报道', { exact: true }).waitFor();
  state = 'linked';
  album.needsReview = true;
  await load.click();
  await page.getByText('无法确认报道的来源相册或环节', { exact: true }).waitFor();
  album.needsReview = false;
  changeAt = reads.length + 2;
  await load.click();
  await page.getByText('报道的相册或环节关联已变化，请重新取用报道', { exact: true }).waitFor();
  assert.deepEqual(media, []);
  withdrawAt = reads.length + 2;
  await load.click();
  await page.waitForFunction(() => !document.querySelector('.ve-manuscript-source button[disabled]'));
  assert.deepEqual(media, [], '二次核对时报道被撤回，不能再读相册视频');
  assert.equal(await cards.count(), 1);
  for (const action of ['cancel', 'rebind']) {
    hold = { at: reads.length + 2, started: Promise.withResolvers(), release: Promise.withResolvers() };
    await load.click();
    await hold.started.promise;
    if (action === 'cancel') {
      await panel.getByRole('button', { name: '取消', exact: true }).click();
      await panel.waitFor({ state: 'hidden' });
    } else {
      await page.evaluate(() => { window.bindWorkspace(12); window.bindWorkspace(11); });
    }
    hold.release.resolve();
    await page.waitForFunction(() => !document.querySelector('.ve-ai-run').disabled);
    assert.equal(await cards.count(), 1, action + ' 后不能写入视频');
    assert.deepEqual(media, []);
    if (action === 'cancel') await open();
  }
  denied = true;
  await load.click();
  await page.getByText('本册读取权限已撤回', { exact: true }).waitFor();
  assert.equal(await cards.count(), 1);
  denied = false;
  await load.click();
  await page.getByText('已从 1 个相册载入 1 个视频', { exact: true }).waitFor();
  assert.deepEqual(media, [['55', 'video'], ['55', 'video']]);
  assert.ok(reads.every(([, scope]) => scope === '11'));
  for (const [name, text] of Object.entries(copy)) assert.equal(await field(name).inputValue(), text);
  assert.deepEqual(await saved(), before, '保留原剪辑、文案版本和已有出处');
  assert.equal(await cards.count(), 2);
  assert.match(await cards.last().innerText(), /圆桌原片/);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(origin + '/?activity&match=55');
  await open();
  hold = { at: reads.length + 2, started: Promise.withResolvers(), release: Promise.withResolvers() };
  await load.click();
  await hold.started.promise;
  const count = reads.length;
  await page.evaluate(() => window.openEditor(12));
  await panel.waitFor({ state: 'hidden' });
  hold.release.resolve();
  await open();
  assert.equal(await cards.count(), 0, '空间切换后旧请求不能写入新工程');
  await load.click();
  await page.getByText('账号或工作空间已变化，请重新打开来源报道', { exact: true }).waitFor();
  assert.equal(reads.length, count, '空间绑定不符时不能请求来源资料');
  assert.deepEqual(errors, []);
});

test('视频号和抖音分别采用或编辑标题，旧稿和正文复制兼容桌面与手机', { timeout: 30000 }, async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1440, 390]) {
      const mobile = width === 390;
      const context = await browser.newContext({ viewport: { width, height: 825 }, isMobile: mobile, hasTouch: mobile,
        serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        const errors = [], writes = [], external = [];
        page.on('pageerror', error => errors.push(error.message));
        const newsKey = 'mamage.aiNewsWriter.draft.v2:7:11:press_release';
        const publicationKey = 'mamage_video_publication_v1:' + JSON.stringify(['7', '11', 'project', '42']);
        await context.addInitScript(({ draftKey, publicationKey, newsKey }) => {
          Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
          if (!localStorage.getItem(draftKey)) localStorage.setItem(draftKey, JSON.stringify({
            serverProjectId: '42', cloudVersion: 1, cloudSynced: true, name: '标题夹具',
            clips: [{ id: 'opening', kind: 'blank', inPoint: 0, outPoint: 2 }],
          }));
          if (!localStorage.getItem(publicationKey)) localStorage.setItem(publicationKey, JSON.stringify({
            wechat: { body: '旧视频号正文', topics: '#校友' },
            douyin: { body: '旧抖音正文', topics: '#摄影' },
          }));
          if (!localStorage.getItem(newsKey)) localStorage.setItem(newsKey, JSON.stringify({
            channelContent: { press_release: { title: '原本机标题', markdownText: '本机原稿正文。' } },
          }));
        }, { draftKey, publicationKey, newsKey });
        await context.route('**/*', route => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== origin) { external.push(url.origin); return route.abort(); }
          if (request.method() !== 'GET') { writes.push(url.pathname); return route.abort(); }
          if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
            body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script src="/fixture.js"></script>' });
          if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(url.pathname)) {
            return route.fulfill({ path: path.join(dir, path.basename(url.pathname)), contentType: 'text/javascript' });
          }
          if (url.pathname === '/api/video-projects') return route.fulfill({ json: { projects: [] } });
          return route.abort();
        });
        const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
        const excerpts = page.getByRole('dialog', { name: '选段写视频文案', exact: true });
        const title = panel.getByRole('textbox', { name: '标题', exact: true });
        const body = panel.getByRole('textbox', { name: '正文', exact: true });
        const topics = panel.getByRole('textbox', { name: '话题', exact: true });
        const platform = panel.getByLabel('发布平台');
        const button = (scope, name) => scope.getByRole('button', { name, exact: true });
        const open = () => button(page, '发布文案').click();
        const copy = async (name, text) => {
          await page.evaluate(() => { window.copied = null; });
          await button(panel, name).click();
          await page.waitForFunction(value => window.copied === value, text);
        };
        const fits = async (locator, minimumHeight) => {
          const box = await locator.boundingBox();
          assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1 && box.height >= minimumHeight,
            `element at viewport ${width}: ${JSON.stringify(box)}`);
        };
        await page.goto(origin + '/?publication-title=1');
        await open();
        const cases = [['wechat', '视频号', '#校友'], ['douyin', '抖音', '#摄影']];
        const editedTitles = new Map();
        for (const [key, label, tags] of cases) {
          await platform.selectOption(key);
          const oldBody = `旧${label}正文`;
          assert.equal(await title.inputValue(), '');
          assert.equal(await body.inputValue(), oldBody);
          assert.equal(await button(panel, '复制标题').isDisabled(), true);
          await button(panel, '从来稿选段').click();
          const adopt = button(excerpts, '采用来稿标题');
          await adopt.waitFor();
          await fits(adopt, mobile ? 44 : 1);
          if (mobile) await adopt.tap();
          else await adopt.click();
          assert.equal(await button(excerpts, '已采用来稿标题').isDisabled(), true);
          assert.equal(await title.inputValue(), '来稿标题');
          assert.equal(await body.inputValue(), oldBody);
          assert.equal(await topics.inputValue(), tags);
          await excerpts.getByRole('checkbox', { name: '可单独选用的来稿段落。', exact: true }).check();
          await button(excerpts, '追加到文案').click();
          const revisedTitle = label + '独立标题'.repeat(12);
          editedTitles.set(key, revisedTitle);
          await title.fill(revisedTitle);
          await fits(title, 1);
          await fits(button(panel, '复制标题'), mobile ? 44 : 1);
          await copy('复制标题', revisedTitle);
          await copy('复制文案', [oldBody, '可单独选用的来稿段落。', tags].join('\n\n'));
        }
        await page.reload();
        await open();
        for (const [key, label, tags] of cases) {
          await platform.selectOption(key);
          assert.equal(await title.inputValue(), editedTitles.get(key));
          await copy('复制文案', [`旧${label}正文`, '可单独选用的来稿段落。', tags].join('\n\n'));
        }

        await button(panel, '从本机稿件选段').click();
        await excerpts.getByRole('heading', { name: /原本机标题/ }).waitFor();
        await page.evaluate(key => {
          const saved = JSON.parse(localStorage.getItem(key));
          saved.channelContent.press_release.title = '更新后的本机标题';
          localStorage.setItem(key, JSON.stringify(saved));
        }, newsKey);
        await button(excerpts, '采用来稿标题').click();
        await excerpts.getByRole('heading', { name: /更新后的本机标题/ }).waitFor();
        assert.equal(await title.inputValue(), editedTitles.get('douyin'));
        await button(excerpts, '采用来稿标题').click();
        assert.equal(await title.inputValue(), '更新后的本机标题');
        await button(excerpts, '取消').click();
        await copy('复制标题', '更新后的本机标题');
        await copy('复制文案', '旧抖音正文\n\n可单独选用的来稿段落。\n\n#摄影');
        await platform.selectOption('wechat');
        assert.equal(await title.inputValue(), editedTitles.get('wechat'));
        await title.fill('');
        await page.reload();
        await open();
        assert.equal(await title.inputValue(), '');
        assert.equal(await button(panel, '复制标题').isDisabled(), true);
        assert.deepEqual(errors, []);
        assert.deepEqual(writes, []);
        assert.deepEqual(external, []);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
});

test('导出等待已核对版本的回执，断线按原请求重试，冲突须先确认只导出视频', { timeout: 30000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const publicationKey = 'mamage_video_publication_v1:' + JSON.stringify(['7', '11', 'project', '42']);
  const errors = [], submissions = [], writes = [];
  const putStarted = Promise.withResolvers(), releasePut = Promise.withResolvers();
  let remote;
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(key => {
    localStorage.setItem('mamage_jwt_token', 'offline-video-publication');
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify({
      serverProjectId: '42', cloudVersion: 1, cloudSynced: true, name: '发布交接',
      aspectRatio: '9:16', clips: [{ id: 'opening', kind: 'blank', inPoint: 0, outPoint: 2 }],
    }));
  }, draftKey);
  await page.route('**/*', async route => {
    const req = route.request();
    const { pathname, origin: host } = new URL(req.url());
    if (host !== origin) return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/fixture.js"></script>' });
    if (/^\/(fixture|chunk-[.\w-]+)\.js$/.test(pathname)) {
      return route.fulfill({ path: path.join(dir, path.basename(pathname)), contentType: 'text/javascript' });
    }
    if (pathname === '/api/video-projects') return route.fulfill({ json: { projects: [] } });
    if (pathname === '/api/video-projects/42') return route.fulfill({ json: { project: { id: '42', version: 1 } } });
    if (pathname === '/api/video-projects/42/publications') return route.fulfill({ json: { items: remote ? [remote] : [] } });
    if (pathname === '/api/video-projects/42/publications/wechat') {
      const data = req.postDataJSON();
      writes.push(data);
      if (writes.length === 1) {
        putStarted.resolve();
        await releasePut.promise;
      }
      remote = { platform: 'wechat', draft: data.draft, revision: data.expectedRevision + 1 };
      return route.fulfill({ json: { item: remote } });
    }
    if (pathname === '/api/video-projects/42/render') {
      submissions.push(req.postDataJSON());
      if (submissions.length === 1) return route.abort();
      if (submissions.length === 3) return route.fulfill({ status: 409, json: { error: 'VIDEO_PUBLICATION_CHANGED' } });
      const id = String(submissions.length);
      return route.fulfill({ status: 202, json: { job: { id, projectId: '42', status: 'completed', progress: 100,
        options: { projectVersion: 1 }, outputUrl: '/delivery-' + id + '.mp4' } } });
    }
    return route.abort();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = page.getByRole('dialog', { name: '发布文案' });
  await page.goto(origin);
  await button('发布文案').click();
  await panel.getByText('当前平台尚无云端文案').waitFor();
  await panel.getByRole('textbox', { name: '正文', exact: true }).fill('仅本次视频使用的第一版文案');
  await button('按当前片段重新核对').click();
  await button('确认已核对当前剪辑').click();
  await button('取消').click();
  await putStarted.promise;
  await button('FFmpeg 导出').click();
  await page.getByRole('button', { name: '处理中…' }).waitFor();
  assert.equal(submissions.length, 0, 'must wait for the closing PUT to acknowledge the draft');
  releasePut.resolve();
  await page.getByText(/未收到导出回执/).waitFor();
  assert.deepEqual(submissions[0].publicationRevisions, { wechat: 1 });
  assert.equal(JSON.stringify(submissions).includes('第一版文案'), false);
  assert.equal(await page.evaluate(() => JSON.stringify(sessionStorage).includes('第一版文案')), false);
  // A different device has edited the same text while the response was missing.
  await page.evaluate(key => {
    const checkpoint = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...checkpoint, revision: 2 }));
  }, publicationKey + ':cloud:wechat');
  await page.reload();
  await page.getByText(/未收到导出回执/).waitFor();
  await button('FFmpeg 导出').click();
  await page.getByRole('link', { name: '下载 MP4' }).waitFor();
  assert.deepEqual(submissions[1], submissions[0]);
  await button('FFmpeg 导出').click();
  await page.getByText(/云端文案已更新/).waitFor();
  assert.deepEqual(submissions[2].publicationRevisions, { wechat: 2 });
  assert.equal(submissions.length, 3);
  await button('仅导出 MP4').click();
  await page.locator('a[href$="/delivery-4.mp4"]').waitFor();
  assert.deepEqual(submissions[3].publicationRevisions, {});
  assert.notEqual(submissions[3].clientRequestId, submissions[2].clientRequestId);
  await page.evaluate(key => sessionStorage.setItem(key + ':working', JSON.stringify({
    wechat: { draft: { body: '未保存的本机修订', topics: '' } },
  })), publicationKey);
  await button('FFmpeg 导出').click();
  await page.getByText(/视频号有未保存的修改/).waitFor();
  await button('取消').click();
  await button('立即保存').waitFor();
  assert.equal(submissions.length, 4);
  assert.deepEqual(errors, []);
});
