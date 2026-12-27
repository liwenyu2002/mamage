const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { before, after, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://video-publication-sync.test';
const storageKey = 'mamage_video_publication_v1:' + JSON.stringify(['7', '11', 'project', '42']);
const item = (platform, revision, body, extra = {}) => ({
  platform, revision, updatedAt: '2026-09-12T12:00:00Z', draft: { body, topics: '', ...extra },
});
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
let browser, assets, html;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/video-publication-sync-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'video-publication-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import VideoPublication from './VideoPublication';
          import { listRenderPublications } from './services/videoPublications';
          import './global.css';
          const headers = { 'x-mamage-unit-id': '11' };
          const projectId = new URL(location.href).searchParams.has('local') ? null : '42';
          const storageKey = 'mamage_video_publication_v1:' + JSON.stringify(['7', '11', projectId ? 'project' : 'local', projectId || 'draft-1']);
          const withExcerpt = new URL(location.href).searchParams.has('excerpt');
          function FixtureExcerpt({ onAppend }) {
            const pending = React.useRef(null);
            async function verify() {
              await new Promise(resolve => { pending.current = resolve; });
              onAppend({ text: '校友参观实验室', sourceTitle: '返校日通讯', activity: { eventId: 24, assetId: 42, version: 'v3' } });
            }
            return <>
              <button onClick={() => onAppend({ text: '已确认的采访原话', sourceTitle: '活动报道' })}>追加夹具引文</button>
              <button onClick={verify}>复核报道选段</button>
              <button onClick={() => pending.current()}>完成选段复核</button>
            </>;
          }
          function App() {
            const [open, setOpen] = React.useState(false);
            return <><button onClick={() => setOpen(true)}>打开文案</button>{open &&
              <VideoPublication storageKey={storageKey} currentCut={{version: 1, fingerprint:'ab'}}
                currentCutLabel="剪辑 v1" offsets={[{clip:{id:'one', title:'成片提示'}, start:0, end:1}]}
                sources={[]} spokenCaptions={[]} previewCaptions={[]} IncomingPublication={withExcerpt ? FixtureExcerpt : null}
                publicationContext={{projectId,userId:7,workspaceId:11,scopeHeaders:headers}}
                onClose={() => setOpen(false)} />}</>;
          }
          window.renderPublications = () => listRenderPublications('91', headers);
          createAppRoot().render(<App />);
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  assets = new Map(output.map(file => ['/' + file.fileName, file]));
  html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(file => file.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><script type="module" src="/' + output.find(file => file.isEntry).fileName + '"></script>';
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

async function device(t, server, { seed, width = 1440, local = false, excerpt = false, token = true } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, isMobile: width === 390,
    hasTouch: width === 390, serviceWorkers: 'block', reducedMotion: 'reduce' });
  const external = [], errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(({ seed, storageKey, token }) => {
    if (token) localStorage.setItem('mamage_jwt_token', 'publication-fixture');
    if (seed && !sessionStorage.getItem('fixture-seeded')) {
      localStorage.setItem(storageKey, JSON.stringify(seed));
      sessionStorage.setItem('fixture-seeded', '1');
    }
  }, { seed, storageKey, token });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) { external.push(url.origin); return route.abort(); }
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html });
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source });
    assert.equal(req.headers()['x-mamage-unit-id'], '11');
    assert.equal(req.headers().authorization, 'Bearer publication-fixture');
    if (url.pathname === '/api/video-projects/renders/91/publications') {
      assert.equal(req.method(), 'GET');
      return route.fulfill({ json: { items: [item('wechat', 9, '该次交付')] } });
    }
    if (url.pathname === '/api/video-projects/42/publications') {
      assert.equal(req.method(), 'GET');
      server.reads++;
      if (server.offline) return route.abort('internetdisconnected');
      return route.fulfill({ json: { items: [...server.items.values()] } });
    }
    const match = /^\/api\/video-projects\/42\/publications\/(wechat|douyin|xiaohongshu)$/.exec(url.pathname);
    assert.ok(match && req.method() === 'PUT', url.pathname);
    const platform = match[1], data = req.postDataJSON();
    server.writes.push({ platform, data });
    if (server.denied) return route.fulfill({ status: 403, json: { error: 'FORBIDDEN' } });
    if (server.offline) return route.abort('internetdisconnected');
    const previous = server.items.get(platform);
    if (previous && JSON.stringify(previous.draft) === JSON.stringify(data.draft)) {
      return route.fulfill({ json: { item: previous } });
    }
    if (data.expectedRevision !== (previous?.revision ?? 0)) {
      return route.fulfill({ status: 409, json: { error: 'VIDEO_PUBLICATION_CHANGED', item: previous || null } });
    }
    const saved = { ...item(platform, data.expectedRevision + 1, ''), draft: data.draft };
    server.items.set(platform, saved);
    await server.pauseReceipt?.(saved);
    return route.fulfill({ json: { item: saved } });
  });
  const options = new URLSearchParams();
  if (local) options.set('local', '1');
  if (excerpt) options.set('excerpt', '1');
  await page.goto(origin + '/?' + options);
  const panel = page.getByRole('dialog', { name: '发布文案', exact: true });
  return {
    page, panel, open: () => button(page, '打开文案').click(), close: () => button(panel, '取消').click(),
    body: panel.getByRole('textbox', { name: '正文', exact: true }),
    title: panel.getByRole('textbox', { name: '标题', exact: true }),
    platform: platform => panel.getByLabel('发布平台').selectOption(platform),
    status: text => panel.getByRole('status').filter({ hasText: text }).waitFor(),
  };
}

const cloud = (...items) => ({ items: new Map(items.map(row => [row.platform, row])), reads: 0, writes: [] });

function holdWechatReceipt(t, server, body) {
  const saved = Promise.withResolvers(), gate = Promise.withResolvers();
  server.pauseReceipt = row => {
    if (row.platform !== 'wechat' || row.draft.body !== body) return;
    saved.resolve(row);
    return gate.promise;
  };
  t.after(() => gate.resolve());
  return { saved: saved.promise, release: gate.resolve };
}

test('打开只读取云稿，各平台防抖，关闭重开等回执时继续编辑并可换设备恢复', { timeout: 25000 }, async t => {
  const server = cloud(item('wechat', 3, '云端原稿', { title: '旧标题' }), item('xiaohongshu', 1, '第三平台原稿'));
  const a = await device(t, server);
  await a.open();
  await a.status('文案已同步到云端');
  assert.equal(await a.body.inputValue(), '云端原稿');
  assert.equal(await a.title.inputValue(), '旧标题');
  await a.platform('douyin');
  await a.status('当前平台尚无云端文案');
  assert.equal(server.writes.length, 0);
  await a.platform('wechat');
  const first = holdWechatReceipt(t, server, '第一笔发送');
  await a.body.fill('不会独立发送');
  await a.body.fill('第一笔发送');
  await first.saved;
  assert.deepEqual(server.writes.map(entry => entry.data.draft.body), ['第一笔发送']);
  assert.equal(server.writes[0].data.expectedRevision, 3);
  assert.equal(server.writes[0].data.draft.reviewedCut, undefined);
  await a.body.fill('关闭前最后一笔');
  await a.platform('douyin');
  await a.body.fill('抖音独立正文');
  await button(a.panel, '按当前片段重新核对').click();
  await button(a.panel, '确认已核对当前剪辑').click();
  const last = holdWechatReceipt(t, server, '关闭前最后一笔');
  await a.close();
  await a.panel.waitFor({ state: 'hidden' });
  first.release();
  assert.equal((await last.saved).revision, 5);
  await a.open();
  await a.status('正在读取云端文案');
  assert.equal(await a.body.inputValue(), '关闭前最后一笔');
  await a.body.fill('重开后接着写');
  assert.equal(server.reads, 1);
  last.release();
  await a.status(/文案已同步到云端|本机文案与云端版本不同/);
  assert.equal(await a.panel.getByRole('region', { name: '云端文案冲突' }).count(), 0);
  assert.deepEqual(server.writes.filter(write => write.platform === 'wechat')
    .map(({ data }) => [data.expectedRevision, data.draft.body]), [
    [3, '第一笔发送'], [4, '关闭前最后一笔'], [5, '重开后接着写'],
  ]);
  assert.equal(server.items.get('wechat').draft.body, '重开后接着写');
  assert.equal(server.items.get('douyin').draft.body, '抖音独立正文');
  assert.deepEqual(server.items.get('douyin').draft.reviewedCut, { version: 1, fingerprint: 'ab' });

  const b = await device(t, server, { width: 390 });
  await b.open();
  await b.status('文案已同步到云端');
  assert.equal(await b.body.inputValue(), '重开后接着写');
  await b.platform('douyin');
  await b.status('文案已同步到云端');
  assert.equal(await b.body.inputValue(), '抖音独立正文');
  await b.platform('xiaohongshu');
  assert.equal(await b.body.inputValue(), '第三平台原稿');
  assert.equal(server.writes.some(entry => entry.platform === 'xiaohongshu'), false);
  assert.equal((await b.page.evaluate(() => window.renderPublications())).items[0].draft.body, '该次交付');
});

test('重开续写等待期间，另一标签页的云端回执不能作为续写基准', { timeout: 15000 }, async t => {
  const server = cloud(item('wechat', 1, '共同底稿'));
  const a = await device(t, server);
  await a.open();
  await a.status('文案已同步到云端');
  const pending = holdWechatReceipt(t, server, '关闭时提交的文案');
  await a.body.fill('关闭时提交的文案');
  await a.close();
  assert.equal((await pending.saved).revision, 2);
  await a.open();
  await a.status('正在读取云端文案');
  await a.body.fill('重开后本机续写');

  const other = await a.page.context().newPage();
  await other.goto(origin);
  server.items.set('wechat', item('wechat', 3, '另一标签页云稿'));
  await other.evaluate(key => {
    localStorage.setItem(key + ':cloud:wechat', JSON.stringify({ revision: 3, head: 'other-tab:1' }));
  }, storageKey);
  pending.release();

  const compare = a.panel.getByRole('region', { name: '云端文案冲突' });
  await compare.getByText('另一标签页云稿', { exact: true }).waitFor();
  assert.equal(await a.body.inputValue(), '重开后本机续写');
  await a.close();
  assert.deepEqual(server.writes.map(write => write.data.draft.body), ['关闭时提交的文案']);
  assert.equal(server.items.get('wechat').draft.body, '另一标签页云稿');
});

test('旧本机稿与云端冲突须选择，409 保住最新输入，并能在断网重开后重试', { timeout: 25000 }, async t => {
  const server = cloud(item('wechat', 2, '设备乙稿'));
  const a = await device(t, server, { width: 390, seed: { wechat: { title: '旧本机标题', body: '未同步旧稿', topics: '#本机' } } });
  const compare = a.panel.getByRole('region', { name: '云端文案冲突' });
  await a.open();
  await compare.getByText('设备乙稿', { exact: true }).waitFor();
  const box = await compare.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 391);
  assert.equal(await a.body.inputValue(), '未同步旧稿');
  assert.equal(server.writes.length, 0);
  await button(compare, '采用云端文案').click();
  await a.status('文案已同步到云端');
  assert.equal(await a.body.inputValue(), '设备乙稿');
  assert.equal(server.items.get('wechat').draft.previousVersions[0].body, '未同步旧稿');

  server.items.set('wechat', item('wechat', 4, '另一设备更新'));
  await a.body.fill('发生冲突的本机稿');
  await compare.getByText('另一设备更新', { exact: true }).waitFor();
  assert.equal(await a.body.inputValue(), '发生冲突的本机稿');
  assert.equal(server.items.get('wechat').revision, 4);
  await button(compare, '保留本机并同步').click();
  await a.status('文案已同步到云端');
  assert.equal(server.items.get('wechat').draft.body, '发生冲突的本机稿');
  assert.ok(server.items.get('wechat').draft.previousVersions.some(draft => draft.body === '另一设备更新'));

  server.offline = true;
  await a.body.fill('断网写作');
  await a.status('云端文案暂不可用');
  await a.close();
  await a.open();
  await a.status('云端文案暂不可用');
  assert.equal(await a.body.inputValue(), '断网写作');
  server.offline = false;
  await button(a.panel, '重试云同步').click();
  await a.status('文案已同步到云端');
  assert.equal(server.items.get('wechat').draft.body, '断网写作');

  const local = await device(t, server, { local: true });
  const traffic = [server.reads, server.writes.length];
  await local.open();
  await local.body.fill('尚未保存的本机工程');
  await local.close();
  await local.open();
  assert.equal(await local.body.inputValue(), '尚未保存的本机工程');
  assert.deepEqual([server.reads, server.writes.length], traffic);
});

test('仅上传允许的文案字段，保留公开出处，超限与无权限均保留本地稿', { timeout: 25000 }, async t => {
  const server = cloud();
  const apiSecret = 'fixture-private-param';
  const seed = { wechat: {
    body: '本机历史稿', topics: '', accessToken: apiSecret, working: true,
    references: [
      { kind: 'manuscript', text: '公开出处', sourceUrl: 'https://example.test/s?article=42', signedUrl: apiSecret },
      { kind: 'manuscript', text: '私有链接', sourceUrl: 'https://example.test/s?x-amz-signature=' + apiSecret },
    ],
    previousVersions: [{ body: '较早版本', topics: '', sessionToken: apiSecret }],
  } };
  const a = await device(t, server, { seed });
  await a.open();
  await a.status('待同步到云端');
  assert.equal(server.writes.length, 0);
  await button(a.panel, '同步到云端').click();
  await a.status('文案已同步到云端');
  assert.equal(server.writes[0].data.expectedRevision, 0);
  assert.deepEqual(server.writes[0].data.draft, {
    body: '本机历史稿', topics: '', references: [
      { kind: 'manuscript', text: '公开出处', sourceUrl: 'https://example.test/s?article=42' },
      { kind: 'manuscript', text: '私有链接' },
    ],
    previousVersions: [{ body: '较早版本', topics: '' }],
  });
  const large = '文'.repeat(90000);
  await a.body.fill(large);
  await a.status('256 KiB');
  assert.equal(server.writes.length, 1);
  await a.close();
  await a.open();
  assert.equal(await a.body.inputValue(), large);
  assert.equal(server.items.get('wechat').draft.body, '本机历史稿');
  server.denied = true;
  await a.body.fill('权限撤回时的本机文案');
  await a.status('云端文案暂不可用');
  assert.equal(await a.body.inputValue(), '权限撤回时的本机文案');
  assert.equal(server.items.get('wechat').draft.body, '本机历史稿');
});

test('其他标签页的本机写入仍走原冲突保护，未保存稿不会进入云队列', { timeout: 25000 }, async t => {
  const server = cloud(item('wechat', 1, '共同底稿'));
  const a = await device(t, server);
  await a.open();
  await a.status('文案已同步到云端');
  const second = await a.page.context().newPage();
  second.setDefaultTimeout(5000);
  await second.goto(origin);
  await button(second, '打开文案').click();
  const panel = second.getByRole('dialog', { name: '发布文案', exact: true });
  const text = panel.getByRole('textbox', { name: '正文', exact: true });
  await panel.getByRole('status').filter({ hasText: '文案已同步到云端' }).waitFor();

  await a.body.fill('甲标签写入');
  await text.fill('乙标签保留待解决');
  await panel.getByText('视频号文案未保存到本机。', { exact: true }).waitFor();
  await a.status('文案已同步到云端');
  assert.deepEqual(server.writes.map(write => write.data.draft.body), ['甲标签写入']);
  await button(panel, '取消').click();
  await button(second, '保留标签页副本并关闭').click();
  await button(second, '打开文案').click();
  assert.equal(await text.inputValue(), '乙标签保留待解决');
  assert.equal(server.items.get('wechat').draft.body, '甲标签写入');
});

test('报道选段复核期间继续修改文案并追加采访，旧回调仍接在最新稿后', { timeout: 15000 }, async t => {
  const server = cloud(item('wechat', 3, '原开场'));
  const a = await device(t, server, { excerpt: true });
  await a.open();
  await a.status('文案已同步到云端');
  await button(a.panel, '复核报道选段').click();
  await a.title.fill('返校日');
  await a.body.fill('新开场');
  await a.panel.getByRole('textbox', { name: '话题', exact: true }).fill('#校园');
  await button(a.panel, '追加夹具引文').click();
  await button(a.panel, '完成选段复核').click();
  await a.panel.getByText('文案出处（2）', { exact: true }).waitFor();
  await a.status('文案已同步到云端');
  const saved = server.items.get('wechat').draft;
  assert.equal(saved.body, '新开场\n\n已确认的采访原话\n\n校友参观实验室');
  assert.equal(saved.title, '返校日');
  assert.equal(saved.topics, '#校园');
  assert.deepEqual(saved.references.map(row => row.sourceTitle), ['活动报道', '返校日通讯']);
  assert.deepEqual(saved.references[1].activity, { eventId: 24, assetId: 42, version: 'v3' });
});

test('已核对稿件载入保留审核，标题、正文、话题和追加引文各自使审核失效', { timeout: 25000 }, async t => {
  const reviewedCut = { version: 1, fingerprint: 'ab' };
  const approved = item('wechat', 1, '已核对正文', { title: '已核对标题', reviewedCut });
  approved.draft.topics = '#原话题';
  const server = cloud(approved);
  const a = await device(t, server, { excerpt: true });
  await a.open();
  await a.status('与当前剪辑一致');
  assert.equal(server.writes.length, 0);

  const savedWith = async (change, matches) => {
    const receipt = a.page.waitForResponse(response => {
      const req = response.request();
      return req.method() === 'PUT' && req.url().endsWith('/publications/wechat') && matches(req.postDataJSON().draft);
    });
    await change();
    assert.ok((await receipt).ok());
    await a.status('文案已同步到云端');
    return server.items.get('wechat').draft;
  };
  const topics = a.panel.getByRole('textbox', { name: '话题', exact: true });
  for (const [field, control, replacement] of [
    ['title', a.title, '改过的标题'], ['body', a.body, '改过的正文'], ['topics', topics, '#改过的话题'],
  ]) {
    const edited = await savedWith(() => control.fill(replacement), draft => draft[field] === replacement);
    assert.equal(edited.reviewedCut, undefined, field + ' 变化后必须清除审核');
    await a.status('文案未核对剪辑版本');
    assert.equal(await a.page.getByRole('dialog').count(), 1);
    const restored = await savedWith(() => control.fill(approved.draft[field]), draft => draft[field] === approved.draft[field]);
    assert.deepEqual(restored.reviewedCut, reviewedCut, field + ' 完全改回时恢复原审核');
    await a.status('与当前剪辑一致');
  }
  const appended = await savedWith(() => button(a.panel, '追加夹具引文').click(),
    draft => draft.body.includes('已确认的采访原话'));
  assert.equal(appended.reviewedCut, undefined);
  assert.equal(appended.references[0].sourceTitle, '活动报道');

  // Restoring only the text cannot revive approval when its evidence changed.
  const textOnly = await savedWith(() => a.body.fill(approved.draft.body), draft => draft.body === approved.draft.body);
  assert.equal(textOnly.reviewedCut, undefined);
  await button(a.panel, '按当前片段重新核对').click();
  const reviewed = await savedWith(() => button(a.panel, '确认已核对当前剪辑').click(), draft => draft.reviewedCut?.fingerprint === 'ab');
  assert.deepEqual(reviewed.reviewedCut, reviewedCut);
  await a.close();
  await a.open();
  await a.status('与当前剪辑一致');
  assert.deepEqual(server.items.get('wechat').draft.reviewedCut, reviewedCut);
});

test('首次打开或输入本机新稿不授予审核，旧本机审核稿原样载入', { timeout: 25000 }, async t => {
  const server = cloud();
  const local = await device(t, server, { local: true, token: false });
  await local.open();
  await local.status('文案未核对剪辑版本');
  await local.body.fill('首次输入本机新稿');
  await local.close();
  await local.open();
  assert.equal(await local.body.inputValue(), '首次输入本机新稿');
  await local.status('文案未核对剪辑版本');
  assert.equal(server.writes.length, 0);

  const reviewedCut = { version: 1, fingerprint: 'ab' };
  const old = await device(t, server, { seed: { wechat: { title: '已确认本机旧稿', body: '本机旧正文', topics: '', reviewedCut } } });
  await old.open();
  await old.status('与当前剪辑一致');
  assert.equal(await old.body.inputValue(), '本机旧正文');
  assert.equal(server.writes.length, 0);
});
