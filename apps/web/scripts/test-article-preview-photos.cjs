const assert = require('node:assert/strict');
const { test } = require('node:test');
const React = require('react');
const { hookRoot, loadSource } = require('./fixtures/hook.cjs');

const key = 'a'.repeat(64);
const saved = { type: 'image', key, imageStatus: 'saved' };
const missing = { ...saved, key: 'b'.repeat(64), imageStatus: 'missing' };
const detail = { blocks: [saved, missing] };

function reader(t) {
  const root = hookRoot(t);
  const reads = [];
  const { default: useLookup } = loadSource('useArticlePhotoLookup.js', {
    react: React,
    './services/visiblePolling': loadSource('services/visiblePolling.js', {}),
    './activityAssetsApi': {
      activityRequest: (path, { signal }) => new Promise(resolve => reads.push({ path, signal, resolve })),
      isArticleAccessDenied: () => false,
    },
  });
  let current;
  function Probe(props) {
    current = useLookup(props);
    return null;
  }
  const render = props => React.act(async () => root.render(React.createElement(Probe, {
    active: true, projectId: 7, articleId: 11, detail, ...props,
  })));
  return { render, reads, get current() { return current; } };
}

test('the preview waits for a usable illustration and only checks the cache on open', async t => {
  const view = reader(t);
  await view.render({ detail: null });
  await view.render({ detail: { blocks: [{ type: 'paragraph', text: '报道' }] } });
  await view.render({ detail: { blocks: [missing] } });
  await view.render();
  await view.render();
  assert.deepEqual(view.reads.map(r => r.path), ['/albums/7/article-photos?cached=1&assetId=11']);
});

test('switching albums discards old matches and lookup actions', async t => {
  const view = reader(t);
  await view.render();
  await React.act(async () => view.reads[0].resolve({
    matches: [{ id: 11, state: 'ready', imageMatches: { [key]: 42, [missing.key]: 43 } }],
  }));
  assert.deepEqual(view.current.images, { [key]: 42 });
  const old = view.current;
  await view.render({ projectId: 8 });
  assert.deepEqual(view.current, { preparing: true });
  await React.act(async () => old.recheck());
  assert.deepEqual(view.reads.map(r => r.path), [
    '/albums/7/article-photos?cached=1&assetId=11', '/albums/8/article-photos?cached=1&assetId=11',
  ]);
  assert.equal(view.reads[1].signal.aborted, false);
});

test('reactivating the same article waits for fresh status', async t => {
  const view = reader(t);
  await view.render();
  await React.act(async () => view.reads[0].resolve({ state: 'miss', matches: [] }));
  assert.equal(typeof view.current.lookup, 'function');
  await view.render({ active: false });
  await view.render();
  assert.deepEqual(view.current, { preparing: true });
});

test('one explicit lookup starts one job and polls only cached results', async t => {
  const view = reader(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await view.render();
  await React.act(async () => view.reads[0].resolve({ state: 'miss', matches: [] }));
  const start = view.current.lookup;
  await React.act(async () => start());
  await React.act(async () => start());
  await React.act(async () => view.reads[1].resolve({ state: 'pending', retryAfterMs: 3000 }));
  await React.act(async () => view.current.recheck?.());
  const wake = () => React.act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await wake();
  assert.equal(view.reads.length, 2);
  now += 3000;
  await wake();
  const cached = '/albums/7/article-photos?cached=1&assetId=11';
  assert.deepEqual(view.reads.map(r => r.path), [cached, '/albums/7/article-photos?assetId=11', cached]);
  await React.act(async () => view.reads[2].resolve({
    matches: [{ id: '11', state: 'partial', imageMatches: { [key]: 42 } }],
  }));
  assert.deepEqual(view.current.images, { [key]: 42 });
  assert.equal(view.current.label, '本册匹配 1 张（部分）');
});

async function imagePool(t) {
  const root = hookRoot(t);
  const reads = [];
  const { default: useImages } = loadSource('useArticleImages.js', {
    react: React,
    './services/request': { request: () => new Promise((resolve, reject) => reads.push({ resolve, reject })) },
  });
  let observe;
  function Probe() {
    observe = useImages('/albums/7/articles/11', detail);
    return null;
  }
  await React.act(async () => root.render(React.createElement(Probe)));
  const urls = [];
  const mount = (imageKey = key) => observe(null, new Map([[{}, [{ key: imageKey, show: url => urls.push(url) }]]]));
  return { mount, reads, urls };
}

test('a later preview can recover from a temporary archive failure and still share the image', async t => {
  const { mount, reads, urls } = await imagePool(t);
  const stop = mount();
  await React.act(async () => reads[0].reject(Object.assign(new Error(), { status: 503 })));
  assert.deepEqual(urls, ['']);
  stop();
  mount();
  mount();
  assert.equal(reads.length, 2);
  await React.act(async () => reads[1].resolve(new Blob(['fixture'])));
  assert.match(urls[1], /^blob:/);
  assert.equal(urls[1], urls[2]);
});

test('missing keys and access failures never trigger repeated archive reads', async t => {
  const { mount, reads, urls } = await imagePool(t);
  mount(missing.key);
  assert.equal(reads.length, 0);
  mount();
  await React.act(async () => reads[0].reject(Object.assign(new Error(), { status: 403 })));
  await React.act(async () => { mount(); });
  assert.equal(reads.length, 1);
  assert.deepEqual(urls, ['', '', '']);
});
