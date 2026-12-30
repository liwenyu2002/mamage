const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const webpack = require('webpack');
const { chromium } = require('../../server/node_modules/playwright');
const { probeVideo, renderProject } = require('../../server/lib/video_render');
const { videoPublicationKey } = require('../src/utils/videoPublicationDraft.mjs');

const draftKey = 'mamage_video_editor_project_v2:7:legacy';
const origin = 'http://mamage-video.test';

async function bundleEditor(dir) {
  const entry = path.join(dir, 'entry.js');
  const editor = path.join(__dirname, '../src/VideoEditor.jsx');
  fs.writeFileSync(entry, `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import Editor from ${JSON.stringify(editor)};
    const params = new URLSearchParams(location.search);
    createRoot(document.getElementById('app')).render(React.createElement(Editor, {
      userId: Number(params.get('user') || 7), workspaceId: params.get('workspace'),
    }));
  `);
  const compiler = webpack({
    mode: 'development',
    devtool: false,
    entry,
    output: { path: dir, filename: 'editor.js', chunkFilename: 'chunk-[id].js' },
    resolve: {
      extensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs'],
      modules: [path.join(__dirname, '../node_modules')],
    },
    module: {
      rules: [
        { test: /\.[jt]sx?$/, exclude: /node_modules/, use: { loader: require.resolve('babel-loader'), options: {
          babelrc: false, configFile: false, presets: [[require.resolve('@babel/preset-react'), { runtime: 'automatic' }], require.resolve('@babel/preset-typescript')],
        } } },
        { test: /\.css$/, use: [require.resolve('style-loader'), require.resolve('css-loader')] },
      ],
    },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => compiler.close(closeError => {
    if (error || closeError) reject(error || closeError);
    else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
    else resolve();
  })));
}

test('local video excerpts distinguish the active WeChat layout from its content draft', { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-video-manuscripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await bundleEditor(dir);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4500);
  const writes = [];
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() !== 'GET') { writes.push(url.pathname); return route.abort(); }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div><div id="app"></div><script src="/editor.js"></script>' });
    if (url.pathname === '/editor.js' || /^\/chunk-[.\w-]+\.js$/.test(url.pathname)) {
      return route.fulfill({ path: path.join(dir, path.basename(url.pathname)), contentType: 'text/javascript' });
    }
    return route.fulfill({ json: { projects: [], assets: [] } });
  });
  await page.goto(origin + '/?workspace=21');
  const active = 'article-active';
  const title = '同一篇公众号推文';
  const oldText = '排版前的内容稿正文。';
  const layoutText = '排版台修订后的正文。';
  const secondParagraph = '这段暂不选入短视频。';
  const layoutBase = 'wechat-composer-draft.v2:7:21';
  const layoutKey = `${layoutBase}:ai:article:${active}`;
  const manualKey = `${layoutBase}:article:manual-current`;
  const contentKey = `mamage.aiNewsWriter.draft.v2:7:21:article:${active}`;
  const currentLayout = {
    title, dirty: true, v: 5, workspaceSavedRevision: 'r1',
    sourceDocument: { markdown: oldText },
    doc: [
      { kind: 'para', html: `<p><strong>${layoutText}</strong></p>` },
      { kind: 'styled', type: 'imageCard', src: '/fixture-only.jpg', caption: '排版图片说明' },
      { kind: 'para', html: `<p>${secondParagraph}</p>` },
    ],
  };
  const seeded = [
    ['mamage.wechat.workflow.v1:7:21:active-article', active],
    [contentKey, { savedAt: 1700000000000, channelContent: { wechat_article: { title, markdownText: oldText } } }],
    [layoutKey, currentLayout], [manualKey, currentLayout],
    [`${layoutKey}:previous`, { ...currentLayout, title: '不得列出排版备份' }],
    [`${layoutBase}:ai:article:inactive`, { ...currentLayout, title: '不得列出非当前稿' }],
  ];
  await page.evaluate(({ seeded, bookmark }) => {
    for (const [key, value] of seeded) localStorage.setItem(key, JSON.stringify(value));
    sessionStorage.setItem(bookmark, 'manual-current');
  }, { seeded, bookmark: layoutBase + ':active-manual' });

  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  await button(page, '发布文案').click();
  const publication = page.getByRole('dialog', { name: '发布文案', exact: true });
  const body = publication.getByRole('textbox', { name: '正文', exact: true });
  await body.fill('保留视频原有文字');
  await button(publication, '从本机稿件选段').click();
  const picker = page.getByRole('dialog', { name: '选段写视频文案' });
  const select = picker.getByRole('combobox', { name: '选择本机稿件' });
  await select.waitFor();
  const layoutLabel = `公众号推文 · 排版稿 · ${title}`;
  const contentLabel = `公众号推文 · 内容稿 · ${title}`;
  assert.deepEqual(await select.locator('option').allTextContents(), [layoutLabel, contentLabel]);
  const check = text => picker.getByRole('checkbox', { name: text, exact: true });
  await select.selectOption({ label: contentLabel });
  await check(oldText).check();
  await select.selectOption({ label: layoutLabel });
  assert.equal(await button(picker, '追加到文案').isEnabled(), false);
  assert.equal(await check('排版图片说明').count(), 0);
  await check(layoutText).check();
  const revisedText = '另一标签页保存了更新的排版正文。';
  await page.evaluate(({ layoutKey, currentLayout, revisedText }) => localStorage.setItem(layoutKey, JSON.stringify({
    ...currentLayout, workspaceSavedRevision: 'r2', doc: [{ kind: 'para', html: `<p>${revisedText}</p>` }, currentLayout.doc[2]],
  })), { layoutKey, currentLayout, revisedText });
  await button(picker, '追加到文案').click();
  await check(revisedText).waitFor();
  assert.equal(await check(revisedText).isChecked(), false);
  assert.equal(await body.inputValue(), '保留视频原有文字');
  await check(revisedText).check();
  await button(picker, '追加到文案').click();
  assert.equal(await body.inputValue(), '保留视频原有文字\n\n' + revisedText);
  await publication.getByText('文案出处（1）', { exact: true }).click();
  await publication.getByText(/公众号推文 · 排版稿 · 本机保存/).waitFor();
  await button(publication, '从本机稿件选段').click();
  await select.waitFor();
  assert.deepEqual(await select.locator('option').allTextContents(), [layoutLabel, `公众号推文 · 手动排版稿 · ${title}`, contentLabel]);
  await select.selectOption({ label: `公众号推文 · 手动排版稿 · ${title}` });
  await check(layoutText).waitFor();
  assert.equal(await body.inputValue(), '保留视频原有文字\n\n' + revisedText);
  for (const query of ['?workspace=22', '?user=8&workspace=21']) {
    await page.goto(origin + '/' + query);
    await button(page, '发布文案').click();
    await button(publication, '从本机稿件选段').click();
    await page.getByText('当前小组还没有可摘录的本机稿件', { exact: true }).waitFor();
    assert.equal(await picker.count(), 0);
  }
  assert.deepEqual(writes, []);
});

test('editor previews overlapping captions, gain and transitions with bounded fallbacks', { timeout: 40000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-preview-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await bundleEditor(dir);
  for (const color of ['red', 'blue']) {
    execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error',
      '-f', 'lavfi', '-i', `color=${color}:s=160x90:r=25:d=2`,
      '-f', 'lavfi', '-i', 'sine=frequency=600:duration=2',
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-c:a', 'libopus', path.join(dir, color + '.webm')], { timeout: 10000 });
  }
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const crossOrigin = 'http://video-cors-fixture.test';
  const serveMedia = (route, filename, blockedCors = false) => {
    const body = fs.readFileSync(path.join(dir, filename));
    // Playwright fills in a permissive CORS header unless the fixture supplies one.
    const headers = { 'accept-ranges': 'bytes', ...(blockedCors && { 'access-control-allow-origin': 'http://other.test' }) };
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
    if (!range) return route.fulfill({ body, contentType: 'video/webm', headers });
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : body.length - 1;
    return route.fulfill({ status: 206, body: body.subarray(start, end + 1), contentType: 'video/webm',
      headers: { ...headers, 'content-range': `bytes ${start}-${end}/${body.length}` } });
  };
  const setup = async ({ slow = false, cors = false, mode = '' } = {}) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors = [];
    let fail = mode === 'failed';
    let slowRequest = mode === 'stall';
    let pendingBlue = false;
    let releaseBlue;
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === crossOrigin && url.pathname === '/red.webm') {
        return serveMedia(route, 'red.webm', true);
      }
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/editor.js"></script>' });
      if (url.pathname.endsWith('.webm')) {
        requests.push({ path: url.pathname, kind: (await route.request().allHeaders())['sec-fetch-dest'] });
        if (url.pathname === '/a1.webm') {
          await new Promise(resolve => setTimeout(resolve, 45));
          return serveMedia(route, 'red.webm');
        }
        if (url.pathname === '/blue.webm') {
          if (fail) return route.fulfill({ status: 503 });
          if (slowRequest) {
            slowRequest = false;
            pendingBlue = true;
            await new Promise(resolve => { releaseBlue = resolve; });
          }
        }
        return serveMedia(route, path.basename(url.pathname));
      }
      if (/^\/(?:editor\.js|chunk-[.\w-]+\.js)$/.test(url.pathname)) {
        return route.fulfill({ path: path.join(dir, path.basename(url.pathname)), contentType: 'text/javascript' });
      }
      return route.fulfill({ json: { assets: [], projects: [] } });
    });
    await page.addInitScript(({ slow, audioUrl, mode }) => {
      Object.defineProperty(navigator, 'hardwareConcurrency', { value: slow ? 2 : 8 });
      // Only the failed-load check needs to inspect every animation callback.
      if (mode === 'failed') {
        const animate = window.requestAnimationFrame.bind(window);
        window.previewTicks = 0;
        window.requestAnimationFrame = callback => animate(now => {
          if (String(callback).includes('blankTime')) window.previewTicks++;
          callback(now);
        });
      }
      window.previewGraphs = new WeakMap();
      window.previewDisconnected = 0;
      window.previewEvents = [];
      if (mode === 'stall') for (const name of ['playing', 'waiting', 'pause', 'ended', 'seeking', 'seeked']) {
        document.addEventListener(name, event => {
          const media = event.target;
          if (!media.matches?.('.ve-preview video, .ve-preview audio')) return;
          window.previewEvents.push([name, media.tagName, media.currentTime]);
        }, true);
      }
      if (mode === 'onset') {
        const boundaries = [];
        const stopped = Promise.withResolvers();
        window.a1Boundaries = stopped.promise;
        const record = (name, media) => {
          if (!media.matches?.('[data-preview-audio]')) return;
          const master = document.querySelector('[data-preview-video]');
          if (!master) return;
          boundaries.push([name, master.currentTime, media.currentTime]);
          if (name === 'pause') stopped.resolve(boundaries.slice());
        };
        document.addEventListener('playing', event => record('playing', event.target), true);
        const play = HTMLMediaElement.prototype.play;
        const pause = HTMLMediaElement.prototype.pause;
        HTMLMediaElement.prototype.play = function () {
          record('play', this);
          return play.call(this);
        };
        HTMLMediaElement.prototype.pause = function () {
          if (!this.paused) record('pause', this);
          return pause.call(this);
        };
      }
      const attach = AudioContext.prototype.createMediaElementSource;
      AudioContext.prototype.createMediaElementSource = function(element) {
        const input = attach.call(this, element);
        const connect = input.connect.bind(input);
        input.connect = node => { window.previewGraphs.set(element, node); return connect(node); };
        const disconnect = input.disconnect.bind(input);
        input.disconnect = () => { window.previewDisconnected++; return disconnect(); };
        return input;
      };
      const transition = { stall: 'cut', same: 'cut', onset: 'cut', fade: 'fade', flash: 'flash' }[mode] || 'dissolve';
      localStorage.setItem('mamage_video_editor_project_v2:7:11', JSON.stringify({
        name: '试听验收', aspectRatio: '9:16',
        sources: [
          { id: 'red', assetId: '1', name: '红', url: '/red.webm', duration: 2, origin: 'production' },
          { id: 'blue', assetId: '2', name: '蓝', url: '/blue.webm', duration: 2, origin: 'production' },
          { id: 'sound', assetId: '3', name: '音轨', url: audioUrl, duration: 2, origin: 'production' },
        ],
        clips: [
          { id: 'r', sourceId: 'red', inPoint: 0, outPoint: 2, volume: 2 },
          { id: 'b', sourceId: 'blue', inPoint: 0, outPoint: 2, volume: 0, transition },
        ],
        audioClips: [{ id: 'audio', sourceId: 'sound', inPoint: mode === 'onset' ? 0.15 : 0,
          outPoint: mode === 'same' ? 1.5 : mode === 'onset' ? 0.65 : 2,
          timelineStart: mode === 'stall' ? 1 : mode === 'onset' ? 0.62 : 0, volume: 4 }],
        captions: [{ id: 'a', start: 0.2, end: 1.5, text: '第一段' }, { id: 'b', start: 0.8, end: 1.2, text: '第二段' }],
      }));
    }, { slow, mode, audioUrl: cors ? crossOrigin + '/red.webm' : mode === 'onset' ? '/a1.webm' : '/red.webm' });
    await page.goto(origin + '/?workspace=11');
    const seek = async seconds => {
      const track = await page.locator('.ve-video-track').boundingBox();
      const ruler = await page.locator('.ve-ruler').boundingBox();
      const zoom = Number(await page.getByLabel('时间线缩放').inputValue());
      await page.mouse.click(track.x + seconds * zoom, ruler.y + ruler.height / 2);
    };
    return { page, seek, errors, requests, awaitingBlue: () => pendingBlue,
      releaseBlue: () => releaseBlue?.(), recover: () => { fail = false; } };
  };
  const regular = await setup();
  const { page } = regular;
  await regular.seek(0.95);
  assert.equal(await page.locator('.ve-preview-caption').innerText(), '第一段');
  await regular.seek(1.85);
  const visibleVideos = () => page.locator('.ve-preview video').evaluateAll(items =>
    items.filter(item => getComputedStyle(item).visibility === 'visible')
      .map(item => [item.getAttribute('src'), Number(getComputedStyle(item).opacity)]));
  try {
    await page.waitForFunction(() => [...document.querySelectorAll('.ve-preview video')]
      .filter(node => getComputedStyle(node).visibility === 'visible').length === 2);
  } catch (error) {
    const state = await page.locator('.ve-preview video').evaluateAll(items => items.map(item => ({
      url: item.getAttribute('src'), ready: item.readyState, time: item.currentTime, seeking: item.seeking,
      visible: getComputedStyle(item).visibility,
    })));
    throw new Error(JSON.stringify({ state, errors: regular.errors, time: await page.locator('.ve-timecode').innerText() }), { cause: error });
  }
  const layers = await visibleVideos();
  assert.deepEqual(layers.map(item => item[0]), ['/red.webm', '/blue.webm']);
  assert.ok(layers[1][1] > 0.25 && layers[1][1] < 0.85);
  await page.getByRole('button', { name: '回到开头' }).click();
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio[data-preview-audio]');
    const video = document.querySelector('video[data-preview-video]');
    return audio && !audio.paused && window.previewGraphs.get(audio)?.gain.value === 4
      && window.previewGraphs.get(video)?.gain.value === 2;
  });
  await page.waitForFunction(() => document.querySelector('.ve-preview video[src="/blue.webm"]')?.currentTime > 0.6);
  assert.ok(await page.evaluate(() => window.previewDisconnected > 0), 'finished audio elements disconnect from Web Audio');
  await page.getByRole('button', { name: '播放', exact: true }).waitFor();
  assert.deepEqual(regular.errors, []);
  // Release each preview's decoders and audio graph before timing the next one.
  await page.close();

  const slow = await setup({ slow: true });
  await slow.seek(1.85);
  await slow.page.getByText('转场预览暂受限，导出保留转场').waitFor();
  assert.equal(await slow.page.locator('.ve-preview video').count(), 1);
  assert.deepEqual(slow.errors, []);
  await slow.page.close();

  const opaque = await setup({ cors: true });
  await opaque.page.getByRole('button', { name: '播放', exact: true }).click();
  await opaque.page.getByText('音量预览最高 100%，导出保留设定音量').waitFor();
  await opaque.page.waitForFunction(() => {
    const audio = document.querySelector('audio[data-preview-audio]');
    return audio && !audio.paused && audio.readyState >= 2 && !audio.crossOrigin && audio.volume === 1
      && !window.previewGraphs.has(audio);
  });
  assert.deepEqual(opaque.errors, []);
  await opaque.page.close();

  const stalled = await setup({ mode: 'stall' });
  await stalled.seek(1.6);
  await stalled.page.getByRole('button', { name: '播放', exact: true }).click();
  const audio = stalled.page.locator('audio[data-preview-audio]');
  await audio.waitFor({ state: 'attached' });
  const before = await audio.elementHandle();
  try {
    await stalled.page.locator('.ve-preview video[src="/blue.webm"]').waitFor();
    await stalled.page.getByText('正在缓冲片段').waitFor();
    assert.ok(stalled.awaitingBlue());
    const at = await audio.evaluate(element => element.currentTime);
    await stalled.page.waitForTimeout(1800);
    assert.ok(await audio.evaluate((element, frozen) => element.paused && Math.abs(element.currentTime - frozen) < 0.08, at));
  } finally { stalled.releaseBlue(); }
  try {
    await stalled.page.waitForFunction(() => {
      const a = document.querySelector('audio[data-preview-audio]');
      return a && !a.paused && document.querySelector('.ve-preview video[src="/blue.webm"]')?.currentTime > 0.1;
    });
  } catch (error) {
    const state = await stalled.page.locator('.ve-preview').evaluate(root => ({
      text: root.innerText, media: [...root.querySelectorAll('video,audio')].map(media => ({
        url: media.getAttribute('src'), ready: media.readyState, paused: media.paused, time: media.currentTime, error: media.error?.code,
      })),
    }));
    const events = await stalled.page.evaluate(() => window.previewEvents);
    throw new Error(JSON.stringify({ state, events, requests: stalled.requests, errors: stalled.errors }), { cause: error });
  }
  await stalled.page.getByRole('button', { name: '暂停', exact: true }).click();
  assert.ok(await audio.evaluate((current, old) => current === old && current.paused, before));
  await stalled.page.getByRole('button', { name: '播放', exact: true }).click();
  await stalled.page.waitForFunction(old => !old.paused && document.querySelector('audio[data-preview-audio]') === old, before);
  await stalled.page.waitForFunction(old => !old.isConnected && !old.hasAttribute('src'), before);
  await before.dispose();
  assert.deepEqual(stalled.errors, []);
  await stalled.page.close();

  const broken = await setup({ mode: 'failed' });
  await broken.seek(1.4);
  await broken.page.getByRole('button', { name: '播放', exact: true }).click();
  const retry = broken.page.getByRole('button', { name: '重新加载片段' });
  await retry.waitFor();
  assert.ok(broken.requests.filter(request => request.path === '/blue.webm').length >= 2);
  await broken.page.getByRole('button', { name: '播放', exact: true }).waitFor();
  const ticks = await broken.page.evaluate(() => window.previewTicks);
  assert.ok(ticks > 0);
  await broken.page.waitForTimeout(200);
  assert.equal(await broken.page.evaluate(() => window.previewTicks), ticks);
  broken.recover();
  await retry.click();
  await broken.page.waitForFunction(() => document.querySelector('.ve-preview video[src="/blue.webm"]')?.readyState >= 3);
  await broken.page.getByRole('button', { name: '播放', exact: true }).click();
  await broken.page.waitForFunction(() => document.querySelector('.ve-preview video[src="/blue.webm"]')?.currentTime > 0.6);
  assert.deepEqual(broken.errors, []);
  await broken.page.close();

  const same = await setup({ mode: 'same' });
  await same.page.getByRole('button', { name: '播放', exact: true }).click();
  await same.page.waitForFunction(() => {
    const video = document.querySelector('video[data-preview-video]');
    return video?.currentTime > 0.4 && window.previewGraphs.get(video)?.gain.value === 6;
  });
  assert.equal(await same.page.locator('audio[data-preview-audio]').count(), 0);
  assert.ok(!same.requests.some(request => request.kind === 'audio'));
  assert.deepEqual(same.errors, []);
  await same.page.close();

  const onset = await setup({ mode: 'onset' });
  const upcoming = onset.page.locator('audio[data-preview-audio]');
  await upcoming.waitFor({ state: 'attached' });
  await onset.page.waitForFunction(() => {
    const media = document.querySelector('audio[data-preview-audio]');
    return media?.readyState >= 2 && !media.seeking && Math.abs(media.currentTime - 0.15) < 0.025;
  });
  assert.equal(await upcoming.evaluate(media => media.paused), true, 'A1 preloads and seeks before playback');
  await onset.page.evaluate(() => {
    // Drop display frames across both cuts without stopping the real media clock.
    const master = document.querySelector('[data-preview-video]');
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const deferred = new Map();
    window.requestAnimationFrame = callback => {
      const id = request(function deliver(now) {
        const time = master.currentTime;
        if ((time >= 0.6 && time < 0.68) || (time >= 1.1 && time < 1.18)) {
          deferred.set(id, request(deliver));
          return;
        }
        deferred.delete(id);
        callback(now);
      });
      return id;
    };
    window.cancelAnimationFrame = id => {
      cancel(deferred.get(id) ?? id);
      deferred.delete(id);
    };
  });
  await onset.page.getByRole('button', { name: '播放', exact: true }).click();
  // Keep Playwright polling and protocol round trips out of the measured frames.
  // The page timeout still applies if the first pause never arrives.
  const snapshot = await onset.page.waitForFunction(() => window.a1Boundaries);
  const boundaries = await snapshot.jsonValue();
  await snapshot.dispose();
  assert.ok(boundaries.some(([name]) => name === 'playing'), 'A1 starts playing before it stops');
  const [, playRequest] = boundaries.find(([name]) => name === 'play');
  assert.ok(playRequest >= 0.619 && playRequest <= 0.655, `A1 play requested at master time ${playRequest}`);
  const [, videoStart, audioStart] = boundaries.find(([name]) => name === 'playing');
  assert.ok(videoStart >= 0.619 && videoStart <= 0.675, `A1 starts at master time ${videoStart}`);
  assert.ok(Math.abs((videoStart - 0.62) - (audioStart - 0.15)) <= 0.035, 'A1 stays aligned to the source in-point');
  const [, videoEnd] = boundaries.find(([name]) => name === 'pause');
  assert.ok(videoEnd >= 1.11 && videoEnd <= 1.16, `A1 stops at master time ${videoEnd}`);
  assert.deepEqual(onset.errors, []);
  await onset.page.close();

  for (const transition of ['fade', 'flash']) {
    const fixture = await setup({ mode: transition });
    const project = await fixture.page.evaluate(() => JSON.parse(localStorage.getItem('mamage_video_editor_project_v2:7:11')));
    const outputPath = path.join(dir, transition + '.mp4');
    await renderProject({ project, outputPath, options: { width: 320, height: 320, fps: 25, preset: 'ultrafast' },
      assetRows: ['red', 'blue', 'red'].map((color, index) => ({
        id: index + 1, storage_path: path.join(dir, color + '.webm'), duration_seconds: 2, has_audio: 1,
      })) });
    const frames = execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-i', outputPath,
      '-map', '0:v:0', '-vf', 'crop=2:2:159:159', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 10000 });
    const zoom = fixture.page.getByLabel('时间线缩放');
    await zoom.press('End');
    for (let step = 48; step > 25; step--) await zoom.press('ArrowLeft');
    assert.equal(await zoom.inputValue(), '25');
    for (const time of [1.68, 1.72, 1.8, 1.88, 1.96]) {
      await fixture.seek(time);
      await fixture.page.waitForFunction(at => {
        const clips = [...document.querySelectorAll('.ve-preview video')];
        return clips.length === 2 && !!document.querySelector('.ve-preview-transition-solid') &&
          clips.every((clip, index) => clip.readyState >= 2 && !clip.seeking && Math.abs(clip.currentTime - (index ? at - 1.65 : at)) < 0.03);
      }, time);
      const preview = await fixture.page.locator('.ve-preview').evaluate(stage => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        const [outgoing, incoming] = stage.querySelectorAll('video');
        const solid = getComputedStyle(stage.querySelector('.ve-preview-transition-solid'));
        ctx.drawImage(outgoing, 0, 0, 1, 1);
        ctx.globalAlpha = Number(solid.opacity);
        ctx.fillStyle = solid.backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        ctx.globalAlpha = Number(getComputedStyle(incoming).opacity);
        ctx.drawImage(incoming, 0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
      });
      const start = Math.round(time * 25) * 12;
      const exported = Array.from(frames.subarray(start, start + 3));
      assert.equal(exported.length, 3);
      assert.ok(preview.every((value, channel) => Math.abs(value - exported[channel]) <= 25),
        `${transition} at ${time}s: preview ${preview}, MP4 ${exported}`);
    }
    assert.deepEqual(fixture.errors, []);
    await fixture.page.close();
  }
});

test('editor exports mixed album footage and recovers playback and separate platform drafts', { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-editor-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await bundleEditor(dir);
  const videoFile = path.join(dir, 'interview.webm');
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=640x360:r=25:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=600:duration=3', '-c:a', 'libopus',
    '-vf', 'drawbox=x=320:y=0:w=320:h=360:color=blue:t=fill', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', videoFile,
  ], { timeout: 10000 });

  const portraitFile = path.join(dir, 'portrait.webm');
  const photoFile = path.join(dir, 'scene.jpg');
  const outputPath = path.join(dir, 'album-portrait.mp4');
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=360x640:r=25:d=3',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', portraitFile], { timeout: 10000 });
  execFileSync(ffmpeg, ['-v', 'error', '-i', videoFile, '-frames:v', '1', photoFile], { timeout: 10000 });

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(4500);
    const errors = [], publicationChunks = [], savedPayloads = [];
    let playbackReady = false, albumPlaybackReady = false, savedProject, exportOptions;
    const audioProbeInputs = [null, portraitFile, videoFile];
    const galleryAudioProbes = [];
    const galleryFiles = new Map([['21', videoFile], ['22', portraitFile]]);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div><div id="app"></div><script src="/editor.js"></script>' });
      if (url.pathname === '/editor.js') return route.fulfill({ path: path.join(dir, 'editor.js'), contentType: 'text/javascript' });
      if (/^\/chunk-[.\w-]+\.js$/.test(url.pathname)) {
        if (url.pathname.startsWith('/chunk-video-publication')) publicationChunks.push(url.pathname);
        return route.fulfill({ path: path.join(dir, path.basename(url.pathname)), contentType: 'text/javascript' });
      }
      if (['POST', 'PUT'].includes(route.request().method())) savedPayloads.push(route.request().postData());
      if (url.pathname === '/interview.webm') return playbackReady
        ? route.fulfill({ status: 403, body: 'expired playback URL' })
        : route.fulfill({ path: videoFile, contentType: 'video/webm' });
      if (url.pathname === '/ready.webm') return route.fulfill({ path: videoFile, contentType: 'video/webm' });
      if (url.pathname === '/api/video-projects/assets' && url.searchParams.has('probeAudioFor')) {
        assert.equal(url.searchParams.get('probeAudioFor'), '8');
        const input = audioProbeInputs.shift();
        return input
          ? route.fulfill({ json: { hasAudio: (await probeVideo(input)).hasAudio } })
          : route.fulfill({ status: 422, json: { error: 'VIDEO_AUDIO_UNVERIFIED' } });
      }
      if (url.pathname === '/api/video-projects/assets' && url.searchParams.has('probeGalleryAudioFor')) {
        const photo = url.searchParams.get('probeGalleryAudioFor');
        galleryAudioProbes.push(photo);
        assert.equal(route.request().headers()['x-mamage-unit-id'], '15');
        return route.fulfill({ json: { hasAudio: (await probeVideo(galleryFiles.get(photo))).hasAudio } });
      }
      if (url.pathname === '/api/video-projects/assets') return route.fulfill({ json: {
        assets: playbackReady ? [{ id: '8', assetId: '8', url: '/ready.webm' }] : [],
      } });
      if (url.pathname === '/api/projects/list') return route.fulfill({ json: { list: [{ id: 42, name: '现场相册' }] } });
      if (url.pathname === '/api/photos') return route.fulfill({ json: { list: [
        { id: 21, projectId: 42, type: 'video', title: '现场横拍', url: '/gallery-landscape.webm', duration: 3 },
        { id: 22, projectId: 42, type: 'video', title: '现场竖拍', url: '/gallery-original.webm', duration: 3,
          ...(albumPlaybackReady ? { playbackUrl: '/gallery-ready.webm' } : { processingStatus: 'transcoding' }) },
        { id: 23, projectId: 42, type: 'photo', title: '现场照片', url: '/scene.jpg' },
      ], hasMore: false } });
      if (url.pathname === '/scene.jpg') return route.fulfill({ path: photoFile, contentType: 'image/jpeg' });
      if (url.pathname === '/gallery-landscape.webm') return route.fulfill({ path: videoFile, contentType: 'video/webm' });
      if (url.pathname === '/gallery-original.webm' && albumPlaybackReady) return route.fulfill({ status: 403, body: 'expired raw URL' });
      if (['/gallery-original.webm', '/gallery-ready.webm'].includes(url.pathname)) {
        return route.fulfill({ path: portraitFile, contentType: 'video/webm' });
      }
      if (url.pathname === '/api/video-projects' && route.request().method() === 'GET') {
        return route.fulfill({ json: { projects: [] } });
      }
      if (url.pathname === '/api/video-projects/1' && route.request().method() === 'GET') {
        return route.fulfill({ json: { project: { id: '1', version: 1, project: savedProject } } });
      }
      if (url.pathname === '/api/video-projects' || url.pathname === '/api/video-projects/1') {
        savedProject = route.request().postDataJSON().project;
        return route.fulfill({ json: { project: { id: '1', version: route.request().method() === 'POST' ? 1 : 2 } } });
      }
      if (url.pathname === '/api/video-projects/1/render') {
        exportOptions = route.request().postDataJSON();
        const result = await renderProject({
          project: savedProject, outputPath, options: exportOptions,
          assetRows: await Promise.all([...galleryFiles].map(async ([id, storage_path]) => ({
            id: 'production-42-' + id, storage_path, duration_seconds: 3, has_audio: Number((await probeVideo(storage_path)).hasAudio),
            source_kind: 'production',
          }))),
        });
        return route.fulfill({ json: { job: { id: '1', projectId: '1', status: 'completed', progress: 100, outputUrl: '/album-portrait.mp4',
          stage: result.captionWarning || '字幕已烧录，可选字幕轨已保留',
        } } });
      }
      return route.abort();
    });
    await page.addInitScript(key => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async value => { window.videoFixtureClipboard = value; },
      } });
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (window.blockPublicationWrites && name.startsWith('mamage_video_publication_v1:')) {
          throw new DOMException('fixture storage quota exceeded', 'QuotaExceededError');
        }
        return write.call(this, name, value);
      };
      if (location.search || localStorage.getItem(key)) return;
      localStorage.setItem(key, JSON.stringify({
        name: '旧版采访草稿',
        sources: [{ id: 'source', assetId: '8', name: '采访原片', url: '/interview.webm', duration: 3, hasAudio: false, analysis: {
          transcript: { status: 'done', segments: [
            { start: 0.5, end: 2, text: '这是会尝' }, { start: 2.1, end: 2.9, text: '没选中的另一句话' },
          ] },
        } }],
        clips: [{ id: 'legacy', sourceId: 'source', assetId: '8', inPoint: 0, outPoint: 1 }],
        captions: [{ id: 'legacy-caption', start: 0, end: 0.5, text: '保留的旧字幕' }],
      }));
    }, draftKey);
    await page.goto(origin);
    const preview = page.locator('.ve-preview');
    const player = preview.locator('video');
    await player.waitFor();
    await page.waitForFunction(() => {
      const video = document.querySelector('.ve-preview video');
      return video?.videoWidth === 640 && video.videoHeight === 360;
    });
    assert.equal(await player.evaluate(video => getComputedStyle(video).objectFit), 'contain');
    assert.equal(await preview.locator('.ve-preview-caption').innerText(), '保留的旧字幕');
    await page.getByRole('button', { name: '9:16', exact: true }).click();
    await page.getByLabel('画面构图').selectOption('cover');
    await page.getByRole('slider', { name: '主体水平位置' }).press('End');
    assert.deepEqual(await player.evaluate(video => {
      const { objectFit, objectPosition } = getComputedStyle(video);
      return [objectFit, objectPosition];
    }), ['cover', '100% 50%']);
    for (const width of [1400, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const size = await preview.boundingBox();
      assert.ok(size.x >= 0 && size.x + size.width <= width + 1, JSON.stringify(size));
      assert.ok(Math.abs(size.width / size.height - 9 / 16) < 0.005, `portrait preview matches the output geometry at ${width}px: ${JSON.stringify(size)}`);
    }
    await page.setViewportSize({ width: 1400, height: 900 });

    await page.locator('.ve-media-card').filter({ hasText: '采访原片' }).click();
    const addAudio = page.getByRole('button', { name: '＋ 音频轨', exact: true });
    const audioTrack = page.locator('.ve-audio-track button');
    await addAudio.click();
    await page.getByText('暂时无法确认此素材的音轨，请稍后重试', { exact: true }).waitFor();
    assert.equal(await audioTrack.count(), 0);
    await addAudio.click();
    await page.getByText('这个素材没有音频轨', { exact: true }).waitFor();
    assert.equal(await audioTrack.count(), 0);
    await addAudio.click();
    await audioTrack.waitFor();
    assert.equal(audioProbeInputs.length, 0);
    await page.getByRole('button', { name: '↶', exact: true }).click();
    await audioTrack.waitFor({ state: 'detached' });

    const transcriptButton = page.locator('.ve-media-list button.ve-transcript-open');
    assert.equal(await transcriptButton.count(), 1, JSON.stringify({
      errors, media: await page.locator('.ve-media-list').allTextContents(),
    }));
    assert.equal(await transcriptButton.getAttribute('aria-label'), '从「采访原片」按原话选段');
    await transcriptButton.click();
    assert.deepEqual(errors, []);
    await page.getByRole('button', { name: /这是会尝/ }).click();
    await page.getByRole('button', { name: '加入时间线和原话字幕' }).click();
    assert.equal(await page.locator('.ve-caption-track .is-transcript').count(), 1);
    assert.equal(await player.evaluate(video => getComputedStyle(video).objectFit), 'contain', 'the second cut keeps its own framing');
    await page.getByLabel('速度').selectOption('2');
    await page.getByRole('button', { name: '校对原话字幕', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '校对原话字幕' });
    await dialog.getByText('成片 1.00 至 1.75 秒，随片段裁切和变速调整。').waitFor();
    assert.equal(await dialog.getByLabel('原始转写').inputValue(), '这是会尝');
    await dialog.getByLabel('字幕内容').fill('这是会场');
    await dialog.getByRole('button', { name: '应用' }).click();
    await preview.getByText('这是会场').waitFor();
    assert.deepEqual(publicationChunks, [], 'publication must not load before the editor opens it');
    await page.getByRole('button', { name: '发布文案', exact: true }).click();
    const publication = page.getByRole('dialog', { name: '发布文案' });
    const text = publication.getByLabel('正文', { exact: true });
    const platform = publication.getByLabel('发布平台');
    await platform.selectOption('xiaohongshu');
    assert.equal(publicationChunks.length, 1);
    const title = publication.getByRole('textbox', { name: '标题', exact: true });
    assert.equal(await title.inputValue(), '采访原片');
    assert.equal(await text.inputValue(), '这是会场');
    await publication.getByText('文案出处（2）', { exact: true }).click();
    await publication.getByText('这是会尝', { exact: true }).waitFor();
    await publication.getByText('校对稿：这是会场', { exact: true }).waitFor();
    await publication.getByText(/成片 00:01\.000–00:01\.750.*原片《采访原片》 00:00\.500–00:02\.000/).waitFor();
    await publication.getByRole('button', { name: '复制出处', exact: true }).click();
    assert.equal(await page.evaluate(() => window.videoFixtureClipboard), [
      '成片 00:00.000–00:01.000 · 片段标题',
      '采访原片',
      '',
      '成片 00:01.000–00:01.750 · 已选原话 · 原片《采访原片》 00:00.500–00:02.000',
      '原转录 · 这是会尝',
      '校对稿 · 这是会场',
    ].join('\n'));
    await publication.getByText('从成片补充', { exact: true }).click();
    const additional = publication.locator('li').filter({ hasText: '保留的旧字幕' });
    await additional.getByRole('button', { name: '加入正文', exact: true }).click();
    assert.match(await text.inputValue(), /保留的旧字幕$/);
    assert.equal(await publication.getByText('没选中的另一句话', { exact: true }).count(), 0);

    const socialTitle = '采访现场';
    const socialText = '这是会场。';
    const topics = '#ICAIS #校园 #采访 #现场 #视频 #剪辑 #活动';
    await title.fill(socialTitle);
    await publication.getByRole('button', { name: '复制标题', exact: true }).click();
    assert.equal(await page.evaluate(() => window.videoFixtureClipboard), socialTitle);
    await page.evaluate(() => { window.blockPublicationWrites = true; });
    await text.fill(socialText);
    await publication.getByLabel('话题', { exact: true }).fill(topics);
    await publication.getByText(/7 个话题/).waitFor();
    await publication.getByRole('button', { name: '复制正文与话题', exact: true }).click();
    assert.equal(await page.evaluate(() => window.videoFixtureClipboard), `${socialText}\n\n${topics}`);
    await platform.selectOption('douyin');
    assert.equal(await title.inputValue(), '', '抖音不带入上一平台的手写标题');
    assert.equal(await text.inputValue(), '采访原片\n\n这是会场');
    assert.equal(await publication.getByLabel('话题', { exact: true }).inputValue(), '');
    await page.evaluate(() => { window.blockPublicationWrites = false; });
    const douyinTitle = '现场对话';
    await title.fill(douyinTitle);
    const douyinText = '用于抖音的现场视频';
    await text.fill(douyinText);
    await publication.getByText('小红书文案未保存到本机。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
    await publication.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByText('仍有未保存的文案', { exact: true }).waitFor();
    await page.getByRole('button', { name: '继续编辑', exact: true }).click();
    await publication.getByRole('button', { name: '重试保存', exact: true }).click();
    await publication.getByText('小红书文案未保存到本机。', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
    await publication.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '立即保存', exact: true }).click();
    await page.waitForFunction(key => Boolean(JSON.parse(localStorage.getItem(key))?.serverProjectId), draftKey);

    playbackReady = true;
    await page.reload();
    await page.waitForFunction(() => {
      const video = document.querySelector('.ve-preview video');
      return video?.getAttribute('src') === '/ready.webm' && video.videoWidth === 640;
    });
    await page.locator('.ve-caption-track .is-transcript', { hasText: '这是会场' }).waitFor();
    const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), draftKey);
    assert.equal(saved.clips[0].framing.x, 1);
    assert.equal(saved.clips[1].transcriptCue.correctedText, '这是会场');
    assert.equal(saved.clips[1].transcriptCue.text, '这是会尝');
    await page.getByRole('button', { name: '发布文案', exact: true }).click();
    await platform.selectOption('xiaohongshu');
    assert.equal(await title.inputValue(), socialTitle);
    assert.equal(await text.inputValue(), socialText);
    assert.equal(await publication.getByLabel('话题', { exact: true }).inputValue(), topics);
    await platform.selectOption('douyin');
    assert.equal(await title.inputValue(), douyinTitle);
    assert.equal(await text.inputValue(), douyinText);
    assert.ok(savedPayloads.every(payload => !payload?.includes('#ICAIS')), 'publication text is not part of project requests');

    await publication.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '新建工程', exact: true }).click();
    await page.getByRole('button', { name: '发布文案', exact: true }).click();
    await platform.selectOption('xiaohongshu');
    assert.equal(await text.inputValue(), '');
    for (const otherScope of ['?user=8', '?workspace=12']) {
      await page.goto(origin + '/' + otherScope);
      await page.getByRole('button', { name: '发布文案', exact: true }).click();
      await platform.selectOption('xiaohongshu');
      assert.equal(await text.inputValue(), '');
    }

    // Seed a pre-title draft in a separate workspace without colliding with the revisions above.
    const legacyWorkspace = '14';
    await page.evaluate(({ editorKey, publicationKey, project }) => {
      localStorage.setItem(editorKey, JSON.stringify(project));
      localStorage.setItem(publicationKey, JSON.stringify({
        xiaohongshu: { body: '旧标题\n\n旧正文', topics: '旧话题', references: [] },
      }));
    }, {
      editorKey: `mamage_video_editor_project_v2:7:${legacyWorkspace}`,
      publicationKey: videoPublicationKey(7, legacyWorkspace, saved.serverProjectId),
      project: saved,
    });
    await page.goto(origin + '/?workspace=' + legacyWorkspace);
    await page.getByRole('button', { name: '发布文案', exact: true }).click();
    await platform.selectOption('xiaohongshu');
    assert.equal(await title.inputValue(), '');
    assert.equal(await text.inputValue(), '旧标题\n\n旧正文');
    await publication.getByRole('button', { name: '复制正文与话题', exact: true }).click();
    assert.equal(await page.evaluate(() => window.videoFixtureClipboard), '旧标题\n\n旧正文\n\n#旧话题');
    await publication.getByRole('button', { name: '取消', exact: true }).click();

    await page.goto(origin + '/?workspace=15');
    await page.getByRole('button', { name: '＋ 相册', exact: true }).click();
    await page.getByRole('checkbox', { name: /现场相册/ }).check();
    await page.getByRole('button', { name: '仅载入', exact: true }).click();
    await page.getByText('视频转码中', { exact: true }).waitFor();
    assert.equal(await page.locator('.ve-media-card').count(), 2, 'still photos are excluded from the video timeline');
    await page.getByRole('button', { name: /现场横拍/ }).dblclick();
    await page.getByRole('button', { name: /现场竖拍/ }).dblclick();
    assert.deepEqual(galleryAudioProbes, [], 'loading the album and adding V1 clips do not probe audio');
    await addAudio.click();
    await page.getByText('这个素材没有音频轨', { exact: true }).waitFor();
    assert.equal(await audioTrack.count(), 0);
    await page.getByRole('button', { name: /现场竖拍.*00:00 到/ }).waitFor();
    await page.locator('.ve-media-card').filter({ hasText: '现场横拍' }).click();
    await addAudio.click();
    await audioTrack.filter({ hasText: '现场横拍' }).waitFor();
    assert.deepEqual(galleryAudioProbes, ['22', '21']);
    await page.getByRole('button', { name: '9:16', exact: true }).click();
    await page.getByLabel('画面构图').selectOption('cover');
    const captionInput = page.getByPlaceholder(/添加字幕/);
    const addCaption = page.getByRole('button', { name: '＋ 字幕', exact: true });
    const titleCaption = '现场标题与完整正文'.repeat(18) + 'ICAIS2026InternationalConferenceOnAppliedIntelligentSystems';
    await page.getByRole('button', { name: '回到开头', exact: true }).click();
    await captionInput.fill(titleCaption);
    await addCaption.click();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const box = page.locator('.ve-preview-caption');
      assert.equal(await box.textContent(), titleCaption);
      const geometry = await box.evaluate(element => {
        const frame = element.closest('.ve-preview').getBoundingClientRect();
        const bounds = element.getBoundingClientRect();
        return { inside: bounds.top >= frame.top + .07 * frame.height && bounds.left >= frame.left &&
          bounds.right <= frame.right && bounds.bottom <= frame.bottom, horizontal: element.scrollWidth > element.clientWidth + 1 };
      });
      assert.deepEqual(geometry, { inside: true, horizontal: false });
      if (width === 390) await page.getByText('字幕超出安全区，可滚动查看全文', { exact: true }).waitFor();
    }
    await page.getByRole('button', { name: '到结尾', exact: true }).click();
    await captionInput.fill('片尾字幕原文');
    await addCaption.click();
    assert.equal(await page.locator('.ve-preview-caption').textContent(), '片尾字幕原文');
    await page.getByRole('button', { name: '到结尾', exact: true }).click();
    await captionInput.fill('片尾冲突的待编辑文字');
    await addCaption.click();
    await page.getByText(/片尾没有足够的空白时间/).waitFor();
    assert.equal(await captionInput.inputValue(), '片尾冲突的待编辑文字');
    const burnCaptions = page.getByRole('checkbox', { name: '烧录字幕' });
    assert.equal(await burnCaptions.isChecked(), false);
    await burnCaptions.check();
    await page.getByRole('button', { name: 'FFmpeg 导出' }).click();
    await page.getByRole('link', { name: '下载 MP4' }).waitFor();
    assert.deepEqual(savedProject.tracks.find(track => track.id === 'A1').clips.map(clip => clip.sourceId), ['production-42-21']);
    assert.equal(exportOptions.burnCaptions, true);
    await page.getByText(/字幕超出烧录安全区.*已保留完整可选字幕轨/).waitFor();
    const srt = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
      { encoding: 'utf8', timeout: 10000 });
    assert.ok(srt.includes(titleCaption));
    assert.match(srt, /00:00:04,500 --> 00:00:06,000\r?\n片尾字幕原文/);
    assert.doesNotMatch(srt, /片尾冲突的待编辑文字/);
    const exported = JSON.parse(execFileSync(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration', '-of', 'json', outputPath,
    ], { encoding: 'utf8', timeout: 10000 })).streams[0];
    assert.deepEqual([exported.width, exported.height, Number(exported.duration)], [1080, 1920, 6]);

    albumPlaybackReady = true;
    await page.goto(origin + '/?workspace=12');
    await page.goto(origin + '/?workspace=15');
    await page.getByRole('button', { name: /现场竖拍.*00:00 到/ }).press('Enter');
    await page.waitForFunction(() => {
      const video = document.querySelector('.ve-preview video');
      return video?.getAttribute('src') === '/gallery-ready.webm' && video.videoHeight === 640;
    });
    await page.getByText('视频转码中', { exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
