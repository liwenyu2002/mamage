const assert = require('node:assert/strict');
const { test } = require('node:test');
const React = require('react');
const { hookRoot, loadSource } = require('./fixtures/hook.cjs');
const { mergePage } = require('../src/utils/mergePage.js');
const failure = require('../src/services/searchFailure.js');

const { readPhotoSearchStream } = loadSource('services/photoSearchStream.js', { './searchFailure': failure });

// Drive the hook through refresh without mounting the UI or starting a transport.
function fixture(searchPhotos) {
  const states = [], normalized = [];
  const { default: useResults } = loadSource('usePhotoSearchResults.js', {
    react: {
      useState: initial => [initial, next => states.push(typeof next === 'function' ? next(states.at(-1)) : next)],
      useRef: current => ({ current }), useCallback: fn => fn, useEffect: () => {},
    },
    './services/searchFailure': failure,
    './services/photoQueryService': {
      searchPhotos, mergePhotoSearchPage: mergePage,
      normalizeSearchPhoto(photo) { normalized.push(photo.id); return { ...photo }; },
    },
  });
  return { states, normalized, actions: useResults({ q: '论坛', projectId: 1, pageSize: 200 }) };
}

test('cumulative album frames normalize each row once and completion only updates metadata', async () => {
  const photos = Array.from({ length: 200 }, (_, id) => ({ id: id + 1 }));
  const frames = [0, 8, 72, 136].map(start => ({
    type: 'results', data: { list: photos.slice(start, start + (start ? 64 : 8)) },
  }));
  frames.push({ type: 'complete', data: { total: 210, hasMore: true } });
  const response = new Response(frames.map(frame => JSON.stringify(frame)).join('\n'), {
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
  const { actions, states, normalized } = fixture(options => readPhotoSearchStream(response, options));
  await actions.refresh();
  assert.deepEqual(states.map(state => state.list.length), [0, 8, 72, 136, 200, 200]);
  assert.equal(normalized.length, 200);
  const complete = states.at(-1);
  assert.equal(complete.list, states.at(-2).list);
  assert.deepEqual(complete.list, photos);
  assert.equal(complete.total, 210);
  assert.equal(complete.hasMore, true);
  assert.equal(complete.loading, false);
});

test('a replacement snapshot can update the same ID and remove earlier hits', async () => {
  const first = { id: 1 }, old = { id: 2, title: '旧' }, updated = { id: 2, title: '新' };
  const { actions, states, normalized } = fixture(({ onProgress }) => {
    onProgress({ type: 'results', data: { list: [first, old] } });
    onProgress({ type: 'results', data: { list: [first, updated] } });
    return { list: [first], total: 1 };
  });
  await actions.refresh();
  assert.deepEqual(states[1].list, [first, old]);
  assert.deepEqual(states[2].list, [first, updated]);
  assert.deepEqual(states.at(-1).list, [first]);
  assert.deepEqual(normalized, [1, 2, 2]);
});

test('switching modes discards late frames and completion from the cancelled request', async () => {
  const requests = [];
  const { actions, states, normalized } = fixture(options =>
    new Promise(resolve => requests.push({ ...options, resolve })));
  const strict = actions.refresh();
  const current = actions.setRelated(true);
  const [old, active] = requests;
  assert.equal(old.signal.aborted, true);
  assert.equal(active.related, true);
  const data = { list: [{ id: 1, title: '相关' }], total: 1 };
  active.onProgress({ type: 'results', data });
  active.resolve(data);
  await current;
  const complete = states.at(-1);
  old.onProgress({ type: 'results', data: { list: [{ id: 2 }] } });
  old.resolve({ list: [{ id: 3 }], total: 1 });
  await strict;
  assert.equal(states.at(-1), complete);
  assert.deepEqual(complete.list, data.list);
  assert.deepEqual(normalized, [1]);
});

function photoSearch(t) {
  const root = hookRoot(t);
  const requests = [];
  const { default: useResults } = loadSource('usePhotoSearchResults.js', {
    react: React,
    './services/searchFailure': failure,
    './services/photoQueryService': {
      searchPhotos: options => new Promise((resolve, reject) => requests.push({ ...options, resolve, reject })),
      mergePhotoSearchPage: mergePage, normalizeSearchPhoto: row => row,
    },
  });
  let results;
  function Probe({ options }) {
    results = useResults(options);
    return null;
  }
  const open = q => React.act(async () => root.render(React.createElement(Probe, { options: { q } })));
  return { requests, open, get results() { return results; } };
}

test('rapid pagination and stale refreshes cannot cancel another photo search', async t => {
  const search = photoSearch(t);
  const { requests, open } = search;
  await open('A');
  await React.act(async () => requests[0].resolve({ list: [{ id: 5 }], hasMore: true }));
  const stale = search.results;
  await React.act(async () => { stale.loadMore(); stale.loadMore(); });
  assert.equal(requests.length, 2);
  await open('B');
  assert.equal(requests[1].signal.aborted, true);
  await React.act(async () => { stale.loadMore(); void stale.refresh(); });
  assert.equal(requests[2].signal.aborted, false);
  assert.deepEqual(requests.map(r => [r.q, r.page]), [['A', 1], ['A', 2], ['B', 1]]);
  await React.act(async () => requests[2].resolve({ list: [{ id: 8 }] }));
  await React.act(async () => requests[1].resolve({ list: [{ id: 9 }] }));
  assert.deepEqual(search.results.list, [{ id: 8 }]);
});

test('a second refresh during page one retains the original pagination target', async t => {
  const search = photoSearch(t);
  const { requests } = search;
  await search.open('A');
  await React.act(async () => requests[0].resolve({ list: [{ id: 1 }], hasMore: true }));
  await React.act(async () => { search.results.loadMore(); });
  await React.act(async () => requests[1].resolve({ list: [{ id: 2 }], hasMore: true }));
  const refresh = () => React.act(async () => { void search.results.refresh({ keepLoadedPages: true }); });
  await refresh();
  await refresh();
  assert.equal(requests[2].signal.aborted, true);
  await React.act(async () => requests[2].resolve({ list: [{ id: 3 }], hasMore: true }));
  await React.act(async () => requests[3].resolve({ list: [{ id: 4 }], hasMore: true }));
  assert.deepEqual(requests.map(r => r.page), [1, 2, 1, 1, 2]);
  await React.act(async () => requests[4].resolve({ list: [{ id: 5 }], hasMore: true }));
  assert.deepEqual(search.results.list, [{ id: 4 }, { id: 5 }]);
  assert.equal(requests.length, 5);

  // Once the result shrinks to one page, a later refresh must not resurrect the old target.
  await refresh();
  await React.act(async () => requests[5].resolve({ list: [{ id: 6 }], hasMore: false }));
  await refresh();
  await React.act(async () => requests[6].resolve({ list: [{ id: 7 }], hasMore: true }));
  assert.deepEqual(requests.slice(5).map(r => r.page), [1, 1]);
  assert.deepEqual(search.results.list, [{ id: 7 }]);
});

test('retry resumes a multi-page refresh from the failed page through the original target', async t => {
  const search = photoSearch(t);
  const { requests } = search;
  const finishPage = id => React.act(async () => requests.at(-1).resolve({ list: [{ id }], hasMore: true }));
  await search.open('A');
  await finishPage(1);
  for (const id of [2, 3]) {
    await React.act(async () => { search.results.loadMore(); });
    await finishPage(id);
  }

  await React.act(async () => { void search.results.refresh({ keepLoadedPages: true }); });
  for (const page of [1, 2]) {
    await React.act(async () => requests.at(-1).reject(new Error('temporary failure')));
    await React.act(async () => { void search.results.retry(); });
    await finishPage(page + 3);
    assert.equal(requests.at(-1).page, page + 1);
  }
  await finishPage(6);
  assert.deepEqual(requests.map(r => r.page), [1, 2, 3, 1, 1, 2, 2, 3]);
  assert.deepEqual(search.results.list, [{ id: 4 }, { id: 5 }, { id: 6 }]);
  assert.equal(search.results.error, null);
});

test('switching mode during pagination invalidates the old refresh and ignores late pages', async t => {
  const search = photoSearch(t);
  const { requests } = search;
  await search.open('A');
  await React.act(async () => requests[0].resolve({ list: [{ id: 1 }], hasMore: true }));
  await React.act(async () => { search.results.loadMore(); });
  const previous = search.results;
  await React.act(async () => { void previous.setRelated(true); });
  await React.act(async () => { void previous.refresh({ keepLoadedPages: true }); });
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].signal.aborted, false);
  assert.deepEqual(requests.map(r => [r.page, r.related]), [[1, false], [2, false], [1, true]]);
  await React.act(async () => requests[2].resolve({ list: [{ id: 3 }], hasMore: true }));
  await React.act(async () => requests[1].resolve({ list: [{ id: 2 }], hasMore: true }));
  assert.deepEqual(search.results.list, [{ id: 3 }]);
  assert.equal(search.results.mode, 'related');
});

test('retrying a failed continuation cannot restore a previous mode', async t => {
  const search = photoSearch(t);
  const { requests } = search;
  await search.open('A');
  await React.act(async () => requests[0].resolve({ list: [{ id: 1 }], hasMore: true }));
  await React.act(async () => { search.results.loadMore(); });
  await React.act(async () => requests[1].reject(new Error('page failed')));
  const { retry } = search.results;
  await React.act(async () => { void search.results.setUnconfirmed(true); void retry(); });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].unconfirmed, true);
  assert.equal(requests[2].signal.aborted, false);
  await React.act(async () => requests[2].resolve({ list: [{ id: 3 }] }));
  assert.deepEqual(search.results.list, [{ id: 3 }]);
  await React.act(async () => { void search.results.refresh({ keepLoadedPages: true }); });
  assert.equal(requests[3].unconfirmed, true);
  await React.act(async () => requests[3].resolve({ list: [{ id: 4 }], hasMore: true }));
  assert.equal(requests.length, 4);
  assert.deepEqual(search.results.list, [{ id: 4 }]);
});
