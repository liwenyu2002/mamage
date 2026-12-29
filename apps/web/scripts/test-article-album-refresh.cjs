const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookRoot, loadSource } = require('./fixtures/hook.cjs');

async function mount(t, file, useValue) {
  const root = hookRoot(t);
  const reads = [];
  const subscribe = () => () => {};
  const modules = {
    react: React, 'lucide-react': {}, './ui': {}, './utils/photoFocus': {}, './ArticleAlbumSuggestions.css': {},
    './services/visiblePolling': require('../src/services/visiblePolling.js'),
    './services/sessionToken': { subscribeSessionChange: subscribe, getToken: () => null, tabWorkspaceHeaders: () => undefined },
    './services/transferStore': { subscribe, getStationScopeKey: () => 'fixture' },
    './activityAssetsApi': { activityRequest(path, { signal }) {
      const reply = Promise.withResolvers();
      reads.push({ ...reply, path, signal });
      return reply.promise;
    } },
  };
  const hook = loadSource(file, modules);
  let value;
  function Probe() {
    value = useValue(hook);
    return null;
  }
  await React.act(async () => root.render(React.createElement(Probe)));
  return { reads, current: () => value };
}

function mountSuggestions(t) {
  return mount(t, 'ArticleAlbumSuggestions.jsx', hook => hook.useArticleAlbums(7, true, [{ id: 11 }, { id: 12 }]));
}

test('相关相册手动刷新失败后可重试，且只有成功响应能替换建议版本', async t => {
  const { reads, current } = await mountSuggestions(t);
  const reply = version => ({ suggestions: [{ assetId: 11, projectId: 9, version }] });
  await React.act(async () => reads[0].resolve(reply('v1')));
  const initial = current();
  assert.equal(initial.refreshable, true);
  await React.act(async () => current().refresh());
  assert.equal(current().refreshable, false);
  assert.equal(current().refreshing, true, '过期建议的刷新操作也应等待本次请求');
  await React.act(async () => reads[1].reject(Object.assign(Error('busy'), { status: 503 })));
  assert.equal(current().refreshing, false);
  assert.equal(current().refreshable, true, '临时失败不能永久隐藏刷新入口');
  assert.equal(current().revision, initial.revision, '失败不能解除旧版建议的过期提示');
  assert.equal(current().byAsset, initial.byAsset);

  await React.act(async () => current().refresh());
  await React.act(async () => reads[2].resolve(reply('v2')));
  assert.notEqual(current().revision, initial.revision);
  assert.equal(current().byAsset.get('11')[0].version, 'v2');
  assert.deepEqual(reads.map(read => read.path), Array(3).fill('/albums/7/article-albums'));
});

test('相关相册刷新被拒后移除旧建议', async t => {
  const { reads, current } = await mountSuggestions(t);
  await React.act(async () => reads[0].resolve({ suggestions: [{ assetId: 11, projectId: 9 }] }));
  await React.act(async () => current().refresh());
  await React.act(async () => reads[1].reject(Object.assign(Error('denied'), { status: 403 })));
  assert.equal(current(), null);
  assert.equal(reads.length, 2);
});

test('阅读页切回前台保留配图匹配的剩余等待时间，只启动一次比对', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const key = 'a'.repeat(64);
  const detail = { blocks: [{ type: 'image', key }] };
  const { reads, current } = await mount(t, 'useArticlePhotoLookup.js', hook =>
    hook.default({ active: true, projectId: 7, articleId: 11, detail }));
  const visibility = hidden => React.act(async () => {
    document.hidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await React.act(async () => reads[0].resolve({ state: 'miss' }));
  await React.act(async () => current().lookup());
  await React.act(async () => reads[1].resolve({ state: 'pending', retryAfterMs: 2000 }));
  await visibility(true);
  t.mock.timers.tick(500);
  await visibility(false);
  t.mock.timers.tick(1499);
  assert.equal(reads.length, 2, '切回前台不应提前轮询');
  t.mock.timers.tick(1);
  const cached = '/albums/7/article-photos?cached=1&assetId=11';
  assert.equal(reads.length, 3, '到期后应继续轮询');
  await React.act(async () => reads[2].resolve({ state: 'pending', retryAfterMs: 5000 }));
  await visibility(true);
  t.mock.timers.tick(6000);
  assert.equal(reads.length, 3, '页面隐藏期间不轮询');
  await visibility(false);
  assert.deepEqual(reads.map(read => read.path), [cached, '/albums/7/article-photos?assetId=11', cached, cached]);
  await React.act(async () => reads[3].resolve({ matches: [{ id: 11, state: 'ready', imageMatches: { [key]: 42 } }] }));
  assert.deepEqual(current().images, { [key]: 42 });
  await visibility(true);
  await visibility(false);
  t.mock.timers.tick(15000);
  assert.equal(reads.length, 4, '完成后不再轮询');
});
