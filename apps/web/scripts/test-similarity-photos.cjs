const assert = require('node:assert/strict');
const { test } = require('node:test');

const groupsPath = '/api/similarity/groups/simple';
const stationPath = '/api/photos/station-items';
const photo = id => ({ id, url: '/photo/' + id, projectId: 7 });

test('similarity reuses distinct album entries with deletion ownership, AI scores and display URLs', async () => {
  const { readSimilarityPhotos } = await import('../src/services/similarityPhotos.js');
  const groups = [[1, 2], [2, 3]];
  const calls = [];
  const snapshot = [1, 2, 3].map(id => ({
    id, uploaderId: 12, aiScore: 80, thumbSrc: `/thumb/${id}`, originalSrc: `/photo/${id}`,
  }));
  const { photos } = await readSimilarityPhotos(7, snapshot, async path => {
    calls.push(path);
    return { groups };
  });
  assert.deepEqual(calls, [groupsPath]);
  assert.deepEqual(Object.keys(photos), ['1', '2', '3']);
  assert.equal(photos[1].uploaderId, 12);
  assert.equal(photos[1].aiScore, 80);
  assert.equal(photos[1].thumbUrl, '/thumb/1');
  assert.equal(photos[1].url, '/photo/1');
});

test('240 members from the full album use zero metadata requests even when search only shows one', async () => {
  const { readSimilarityPhotos } = await import('../src/services/similarityPhotos.js');
  const ids = Array.from({ length: 240 }, (_, i) => i + 1);
  const groups = Array.from({ length: 120 }, (_, i) => [ids[i * 2], ids[i * 2 + 1]]);
  const album = Array.from({ length: 4000 }, (_, i) => photo(i + 1));
  const calls = [];
  const { photos } = await readSimilarityPhotos(7, album, async (path, options) => {
    calls.push([path, options.data]);
    return { groups };
  });
  assert.deepEqual(calls, [[groupsPath, { projectId: 7 }]]);
  assert.equal(Object.keys(photos).length, 240);
  assert.equal(photos[240].url, '/photo/240');
});

test('only missing members are batched (239 individual reads become two) with fresh authorization', async () => {
  const { readSimilarityPhotos } = await import('../src/services/similarityPhotos.js');
  const ids = Array.from({ length: 240 }, (_, i) => i + 1);
  const headers = { 'x-mamage-unit-id': '23' };
  const calls = [];
  let active = 0, peak = 0;
  const { photos } = await readSimilarityPhotos(7, [photo(1)], async (path, options) => {
    calls.push(path);
    assert.equal(options.headers, headers);
    assert.equal(options.cache, 'no-store');
    if (path === groupsPath) return { groups: [ids] };
    assert.equal(options.method, 'POST');
    const batch = calls.length === 2 ? ids.slice(1, 201) : ids.slice(201);
    assert.deepEqual(options.data, { photoIds: batch });
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { items: [...batch.filter(id => id !== 2).reverse().map(photo), photo(999)] };
  }, { headers });
  assert.deepEqual(calls, [groupsPath, stationPath, stationPath, groupsPath]);
  assert.equal(peak, 1);
  assert.equal(photos[1].previewOnly, undefined);
  assert.equal(photos[2], undefined, 'an omitted item must not get metadata or an individual fallback');
  assert.equal(photos[240].previewOnly, true);
  assert.equal(photos[999], undefined);
});

test('a permission change, failed batch or cancellation cannot publish a previous grant', async () => {
  const { readSimilarityPhotos } = await import('../src/services/similarityPhotos.js');
  for (const change of ['changed membership', '403', 'switched workspace', 'abort']) {
    const controller = new AbortController();
    const calls = [];
    let current = true;
    await assert.rejects(readSimilarityPhotos(7, [photo(1)], async path => {
      calls.push(path);
      if (path === groupsPath) return { groups: calls.length === 1 ? [[1, 2]] : [] };
      if (change === '403') throw Object.assign(Error('forbidden'), { status: 403 });
      if (change === 'switched workspace') current = false;
      if (change === 'abort') controller.abort();
      return { items: [photo(2)] };
    }, { signal: controller.signal, checkScope() {
      if (!current) throw new DOMException('workspace changed', 'AbortError');
    } }), change === 'changed membership' ? /分组已变化/ : change === '403' ? { status: 403 } : { name: 'AbortError' });
    assert.deepEqual(calls, change === 'changed membership' ? [groupsPath, stationPath, groupsPath] : [groupsPath, stationPath]);
  }
});

test('missing rows are omitted, failed batches can be retried, and pre-abort sends nothing', async () => {
  const { readSimilarityPhotos } = await import('../src/services/similarityPhotos.js');
  const calls = [];
  let denied = true;
  const request = async path => {
    calls.push(path);
    if (path === groupsPath) return { groups: [[1, 2]] };
    if (denied) throw Object.assign(Error('denied'), { status: 403 });
    // Both photos disappeared after grouping. The batch omits them instead of returning per-photo 404s.
    return { items: [] };
  };
  await assert.rejects(readSimilarityPhotos(7, [], request), { message: 'denied', status: 403 });
  assert.deepEqual(calls, [groupsPath, stationPath]);
  denied = false;
  assert.deepEqual((await readSimilarityPhotos(7, [], request)).photos, {});
  assert.deepEqual(calls.slice(2), [groupsPath, stationPath, groupsPath]);
  calls.length = 0;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readSimilarityPhotos(7, [], request, { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, []);
});

test('demo uses the public group permission and does not request private missing metadata', async () => {
  const { readSimilarityPhotos } = await import('../src/services/similarityPhotos.js');
  const calls = [];
  const { photos } = await readSimilarityPhotos(7, [photo(1)], async (path, { data }) => {
    calls.push([path, data]);
    return { groups: [[1, 2]] };
  }, { readOnly: true });
  assert.deepEqual(calls, [[groupsPath, { projectId: 7, demo: 1 }]]);
  assert.deepEqual(Object.keys(photos), ['1']);
});
