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

async function bundle(dir) {
  const entry = path.join(dir, 'fixture.jsx');
  const editor = path.resolve(__dirname, '../src/VideoEditor.jsx');
  fs.writeFileSync(entry, `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import Editor from ${JSON.stringify(editor)};
    function IncomingPublication({ userId, workspaceId, projectId, platform, onAppend }) {
      return <button onClick={() => onAppend({
        text: '手动选中的稿件段落', sourceTitle: '现场报道', sourceVersion: '修订 3',
      })}>从稿件追加到{platform}（{userId}/{workspaceId}/{projectId}）</button>;
    }
    createRoot(document.getElementById('app')).render(<Editor userId={7} workspaceId={11} IncomingPublication={IncomingPublication} />);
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

test('edits distinguish delivery versions, preserve old copies and MP4s, and allow an explicit article excerpt', { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-delivery-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await bundle(dir);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    const errors = [], saves = [], jobs = [], renderedVersions = [];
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
      if (pathname === '/api/video-projects/42' && req.method() === 'PUT') {
        const update = req.postDataJSON();
        assert.equal(update.expectedVersion, version);
        saves.push(update);
        return route.fulfill({ json: { project: { id: '42', version: ++version } } });
      }
      if (pathname === '/api/video-projects/42/render') {
        const { expectedVersion } = req.postDataJSON();
        assert.equal(expectedVersion, version);
        renderedVersions.push(version);
        const job = { id: String(jobs.length + 1), status: 'completed', progress: 100,
          outputUrl: `/cut-v${version}.mp4`, options: { projectVersion: version } };
        jobs.push(job);
        return route.fulfill({ json: { job: jobs.length === 1 ? { ...job, status: 'queued', outputUrl: null } : job } });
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
    await download.waitFor();
    assert.equal(await download.getAttribute('href'), '/cut-v1.mp4');
    await page.getByText('导出自剪辑 v1 · 画面与当前剪辑一致').waitFor();
    await button('发布文案').click();
    await body.fill('人工写的简介');
    await button('从稿件追加到wechat（7/11/42）').click();
    const original = '人工写的简介\n\n手动选中的稿件段落';
    assert.equal(await body.inputValue(), original);
    await panel.getByText('文案出处（1）').click();
    await panel.getByText('稿件 · 现场报道 · 修订 3').waitFor();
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
    await panel.getByText('历史文案').click();
    await button('复制旧版文案').click();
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
    await button('复制旧版文案').click();
    assert.equal(await page.evaluate(() => window.copied), original);
    assert.deepEqual(renderedVersions, [1, 2]);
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
    await secondButton('发布文案').click();
    await secondPanel.getByText('本机草稿暂不可读，已有文案不会被覆盖。', { exact: true }).waitFor();
    assert.equal(await secondBody.inputValue(), '容量不足时写的文字');
    await secondBody.fill('读取失败时继续编辑的文字');
    await second.evaluate(() => { window.blockPublicationReads = false; });
    await secondButton('重试保存').click();
    await secondPanel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor({ state: 'hidden' });
    await secondButton('取消').click();
    await second.goto(origin);
    await secondButton('发布文案').click();
    assert.equal(await secondBody.inputValue(), '读取失败时继续编辑的文字');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
