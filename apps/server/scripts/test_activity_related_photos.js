const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const sharp = require('sharp');
const { compare } = require('../lib/activity_article_photos');
const { createRelatedMatcher } = require('../lib/activity_related_photos');

const range = n => Array.from({ length: n }, (_, i) => i + 1);
const image = id => ({ type: 'image', url: 'https://news.example.org/' + id + '.jpg' });
const photo = (id, token = id) => ({ id, thumbUrl: 'thumb/' + token, sectionId: id % 2 + 1, day: '2026-01-21' });
const album = (projectId, ids) => ({ projectId, photos: ids.map(id => photo(id)) });
const readImage = (scope, url) => Buffer.from(new URL(url).pathname.slice(1, -4));
const job = (ids = [1, 2], albums = [album(101, [1, 2])]) => ({
  scope: '1:2', article: { id: 8, url: 'https://news.example.org/story',
    archive: { blocks: ids.map(image), partial: false } }, readImage, albums,
});
const stall = () => new Promise(() => {});

// Each numbered token stands for a distinct direction. Keep the actual top-five
// selection, album batching, cache and best() margin even in large fixtures.
const fake = {
  feature(bytes) {
    const vector = new Float32Array(33);
    vector[Number(bytes) <= 32 ? Number(bytes) : 0] = 1;
    return vector;
  },
  readThumbnail: p => Buffer.from(p.thumbUrl.slice(6)),
  reduceImage: bytes => bytes.toString(),
  compare: (queries, gallery) => queries.map(q => gallery.filter(p => p.data === q.data).map(p => [.99, true, p.id])),
};

test('requires a reader, two distinct illustrations and two eligible originals before scanning', async () => {
  let reads = 0;
  const match = createRelatedMatcher({ ...fake, readThumbnail() { reads++; } });
  const duplicate = job([1, 1]);
  duplicate.article.archive.blocks[1].url += '?another=size';
  for (const input of [job([]), job([1]), job([2, 2]), duplicate, { ...job(), readImage: undefined },
    { ...job(), article: { id: 1, url: 'https://news.example.org' } }, job([1, 2], []),
    job([1, 2], [{ projectId: 101, photos: [photo(1), photo(1), { id: 2, photoUrl: 'original' }] }])]) {
    assert.deepEqual(await match(input), []);
  }
  assert.equal(reads, 0);
});

test('uses only archive URLs, skipping decoration, file photos and unrelated recommendations', async () => {
  const input = job();
  input.article.archive = { partial: true, blocks: [
    null, image('logo'), image('share-icon'), image('qr-code'), image('file-photo'), image(1), image(1),
    { ...image(3), alt: '扫码关注' }, { ...image(4), alt: '往届合影' },
    image(5), { type: 'caption', text: '会议现场（资料图）' },
    { type: 'paragraph', url: image(6).url }, image(2), { type: 'caption', text: '会议现场' },
    { type: 'heading', text: '推荐阅读' }, image(7),
  ] };
  const calls = [];
  input.readImage = (...args) => { calls.push(args); return readImage(...args); };
  assert.deepEqual(await createRelatedMatcher(fake)(input), [{ projectId: 101, photoIds: [1, 2] }]);
  assert.deepEqual(calls.map(args => args.slice(0, 2)), [[input.scope, image(1).url], [input.scope, image(2).url]]);
  assert.ok(calls.every(([, , signal]) => signal instanceof AbortSignal));
});

test('competes within each album, preserves illustration order and counts each original once', async () => {
  const input = job([3, 1, 2, 4], [
    { projectId: 101, photos: [photo(21, 2), photo(22, 3), photo(22, 3)] },
    { projectId: 119, photos: [photo(31, 1), photo(32, 4), photo(33, 3)] },
    { projectId: 120, photos: [photo(41, 1), photo(42, 9)] },
  ]);
  const batches = [];
  const match = createRelatedMatcher({ ...fake, compare(queries, gallery) {
    batches.push({ queries, gallery });
    return fake.compare(queries, gallery);
  } });
  assert.deepEqual(await match(input), [
    { projectId: 101, photoIds: [22, 21] }, { projectId: 119, photoIds: [33, 31, 32] },
  ]);
  assert.deepEqual(batches.map(b => b.gallery.map(p => p.id)), [[21, 22], [31, 32, 33]]);
  for (const { queries, gallery } of batches) {
    for (const q of queries) assert.deepEqual(q, { data: q.data, section: null });
    for (const p of gallery) assert.deepEqual(Object.keys(p).sort(), ['data', 'id', 'section']);
  }
});

test('only the five strongest correlations of at least .58 per illustration go to verification', async () => {
  const scores = [.58, .66, .72, .79, .84, .93, .99, .579, .58, .579];
  const checked = [];
  const match = createRelatedMatcher({ ...fake,
    feature(bytes, illustration) {
      if (illustration) return fake.feature(bytes);
      const id = Number(bytes), score = scores[id - 1];
      const vector = Array(33).fill(0);
      vector[id <= 7 ? 1 : id <= 9 ? 2 : 3] = score;
      vector[0] = Math.sqrt(1 - score * score);
      return vector;
    },
    compare(queries, gallery) {
      checked.push([queries.map(q => q.data), gallery.map(p => p.id)]);
      return queries.map(() => []); // Correlation alone can never confirm an album.
    },
  });
  assert.deepEqual(await match(job([1, 2, 3], [album(101, range(10))])), []);
  assert.deepEqual(checked, [[['1', '2'], [3, 4, 5, 6, 7, 9]]]);
});

test('rejects unreliable winners, near ties, foreign IDs and repeated hits on the same original', async () => {
  const input = job();
  for (const second of [[[.99, false, 2]], [[.99, true, 2], [.95, false, 1]],
    [[.99, true, 77]], [[.99, true, 1]]]) {
    const match = createRelatedMatcher({ ...fake, feature: () => [1],
      compare: () => [[[.99, true, 1]], second] });
    assert.deepEqual(await match(input), []);
  }
});

test('a different ID for the same reduced original cannot supply a second hit', async () => {
  const input = job([1, 2], [{ projectId: 101, photos: [photo(1, 7), photo(2, 7)] }]);
  const match = createRelatedMatcher({ ...fake, feature: () => [1],
    compare: () => [[[.99, true, 1]], [[.99, true, 2]]] });
  assert.deepEqual(await match(input), []);
});

test('combines runner-ups across 128-photo batches before best(), and discards an incomplete ranking', async () => {
  const input = job(range(32), [album(101, range(160))]);
  const sizes = [];
  let fail = false;
  const match = createRelatedMatcher({ ...fake,
    feature: bytes => fake.feature((Number(bytes) - 1) % 32 + 1),
    compare(queries, gallery) {
      sizes.push(gallery.length);
      const later = gallery[0].id === 129;
      if (later && fail) throw Error('geometry unavailable');
      return queries.map(({ data }) => {
        if (data === '1') return later ? [[.95, false, 129]] : [[.99, true, 1]];
        if (data === '2' && !later) return [[.99, true, 2]];
        if (data === '32' && later) return [[.99, true, 160]];
        return [];
      });
    },
  });
  assert.deepEqual(await match(input), [{ projectId: 101, photoIds: [2, 160] }]);
  assert.deepEqual(sizes, [128, 32]);
  fail = true;
  assert.deepEqual(await match(input), []);
});

test('samples up to 32 slots across a longer report, including both ends', async () => {
  const input = job(range(60), [album(101, [1, 60])]);
  const calls = [];
  input.readImage = (scope, url) => { calls.push(url); return readImage(scope, url); };
  assert.deepEqual(await createRelatedMatcher(fake)(input), [{ projectId: 101, photoIds: [1, 60] }]);
  assert.equal(calls.length, 32);
  assert.equal(calls[0], image(1).url);
  assert.equal(calls.at(-1), image(60).url);
});

test('scans all 6200 photos with bounded reads, caches only features and evicts old entries', async () => {
  const large = album(101, range(6200));
  large.photos = large.photos.map(p => photo(p.id, 0));
  large.photos[6123] = photo(6124, 15);
  large.photos[6198] = photo(6199, 19);
  large.photos[6199] = photo(6200, 14);
  const input = job(range(19), [large]);
  let active = 0, peak = 0;
  const reads = [], comparisons = [];
  const match = createRelatedMatcher({ ...fake,
    async readThumbnail(p) {
      reads.push(p.id);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return fake.readThumbnail(p);
    },
    compare(queries, gallery) {
      comparisons.push(gallery.map(p => p.id));
      return fake.compare(queries, gallery);
    },
  });
  const expected = [{ projectId: 101, photoIds: [6200, 6124, 6199] }];
  assert.deepEqual(await match(input), expected);
  assert.equal(peak, 4);
  assert.equal(reads.length, 6203);
  reads.length = 0;
  assert.deepEqual(await match(input), expected);
  assert.deepEqual(reads, [6124, 6199, 6200]);
  assert.deepEqual(comparisons, [[6124, 6199, 6200], [6124, 6199, 6200]]);
  await match(job([1, 2], [album(102, [6201, 6202])]));
  reads.length = 0;
  await match(job([1, 2], [{ projectId: 101, photos: large.photos.slice(0, 3) }]));
  assert.ok(reads.includes(1) && reads.includes(2));
});

test('cache keys include scope, photo ID and thumbnail URL, and successful entries expire', async () => {
  let now = 100, reads = 0;
  const match = createRelatedMatcher({ ...fake, now: () => now,
    readThumbnail(p) { reads++; return fake.readThumbnail(p); } });
  const input = job([1, 2], [album(101, [3, 4])]);
  await match(input);
  await match(input);
  assert.equal(reads, 2);
  input.albums[0].photos[0].id = 5;
  await match(input);
  assert.equal(reads, 3);
  input.albums[0].photos[1].thumbUrl = 'thumb/6';
  await match(input);
  assert.equal(reads, 4);
  input.scope = '2:3';
  await match(input);
  assert.equal(reads, 6);
  now += 5 * 60 * 1000;
  await match(input);
  assert.equal(reads, 8);
});

test('a media revision at the same thumbnail URL refreshes only one descriptor in a full cache', async () => {
  const input = job([1, 2], [album(101, range(6200))]);
  const replaced = input.albums[0].photos[1];
  replaced.mediaVersion = '1';
  const extracted = [];
  const match = createRelatedMatcher({ ...fake,
    readThumbnail: p => p.mediaVersion === '1' ? Buffer.from('3') : fake.readThumbnail(p),
    feature(bytes, illustration) {
      if (!illustration) extracted.push(Number(bytes));
      return fake.feature(bytes);
    },
  });
  assert.deepEqual(await match(input), []);
  extracted.length = 0;
  replaced.mediaVersion = '2';
  const expected = [{ projectId: 101, photoIds: [1, 2] }];
  assert.deepEqual(await match(input), expected);
  assert.deepEqual(await match(input), expected);
  assert.deepEqual(extracted, [2]);
});

test('isolates missing and stalled reads, then retries them on the next job', { timeout: 3000 }, async () => {
  const input = job(range(6), [album(101, range(6))]);
  let failing = true, timedOut, attempts = 0;
  input.readImage = (scope, url) => {
    if (failing && url === image(3).url) throw Error('missing');
    if (failing && url === image(4).url) return stall();
    return readImage(scope, url);
  };
  const match = createRelatedMatcher({ ...fake, imageTimeoutMs: 25,
    readThumbnail(p, signal) {
      if (failing && p.id === 5) { timedOut = signal; return stall(); }
      if (failing && p.id === 6 && ++attempts === 2) throw Error('gone during verification');
      return fake.readThumbnail(p);
    },
  });
  assert.deepEqual(await match(input), [{ projectId: 101, photoIds: [1, 2] }]);
  assert.ok(timedOut.aborted);
  failing = false;
  assert.deepEqual(await match(input), [{ projectId: 101, photoIds: range(6) }]);
});

test('an unavailable verifier skips just that album and never caches the failure', { timeout: 3000 }, async () => {
  const input = job([1, 2], [album(101, [1, 2]), { projectId: 119, photos: [photo(3, 1), photo(4, 2)] }]);
  let stalled;
  const match = createRelatedMatcher({ ...fake, compareTimeoutMs: 25,
    compare(queries, gallery, signal) {
      if (!stalled) { stalled = signal; return stall(); }
      return fake.compare(queries, gallery);
    },
  });
  assert.deepEqual(await match(input), [{ projectId: 119, photoIds: [3, 4] }]);
  assert.ok(stalled.aborted);
  assert.deepEqual(await match(input), [{ projectId: 101, photoIds: [1, 2] }, { projectId: 119, photoIds: [3, 4] }]);
});

test('cancellation stops pending article and thumbnail reads without starting more', { timeout: 3000 }, async () => {
  const input = job(range(10), [album(101, range(12))]);
  let calls = 0;
  const pending = [];
  const match = createRelatedMatcher({ ...fake, readThumbnail(p, signal) { pending.push(signal); return stall(); } });
  const read = () => { calls++; return stall(); };
  assert.deepEqual(await match({ ...input, signal: AbortSignal.abort(), readImage: read }), []);
  assert.equal(calls, 0);
  const first = new AbortController();
  setImmediate(() => first.abort());
  assert.deepEqual(await match({ ...input, signal: first.signal, readImage: read }), []);
  assert.equal(calls, 3);
  assert.equal(pending.length, 0);
  const second = new AbortController();
  setImmediate(() => second.abort());
  assert.deepEqual(await match({ ...input, signal: second.signal }), []);
  assert.equal(pending.length, 4);
  assert.ok(pending.every(s => s.aborted));
});

test('a descriptor completed after cancellation cannot populate the cache', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  let release, attempts = 0;
  const match = createRelatedMatcher({ ...fake, feature(bytes, illustration) {
    if (!illustration && Number(bytes) === 1 && ++attempts === 1) {
      setImmediate(() => controller.abort());
      return new Promise(resolve => { release = () => resolve(fake.feature(7)); });
    }
    return fake.feature(bytes);
  } });
  assert.deepEqual(await match({ ...job(), signal: controller.signal }), []);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await match(job()), [{ projectId: 101, photoIds: [1, 2] }]);
  assert.equal(attempts, 2);
});

test('cancelling verification discards results even from an already verified album', { timeout: 3000 }, async () => {
  const controller = new AbortController(), signals = [];
  const input = job([1, 2], [album(101, [1, 2]), { projectId: 119, photos: [photo(3, 1), photo(4, 2)] }]);
  const match = createRelatedMatcher({ ...fake, compare(queries, gallery, signal) {
    signals.push(signal);
    if (signals.length === 2) {
      setImmediate(() => controller.abort());
      return stall();
    }
    return fake.compare(queries, gallery);
  } });
  assert.deepEqual(await match({ ...input, signal: controller.signal }), []);
  assert.equal(signals.length, 2);
  assert.ok(signals[1].aborted);
});

// Deterministic textured images for real Sharp and OpenCV, with no files or network.
function pattern(seed) {
  const pixels = Buffer.alloc(40 * 30);
  for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
  }
  return sharp(pixels, { raw: { width: 40, height: 30, channels: 1 } })
    .resize(400, 300, { kernel: 'nearest' }).png().toBuffer();
}

test('Sharp ignores invalid, flat, tiny and banner images and normalizes brightness and EXIF rotation', async () => {
  const a = await pattern(1), b = await pattern(2);
  const images = [await sharp(a).rotate(270).withMetadata({ orientation: 6 }).jpeg().toBuffer(),
    await sharp(b).linear(.65, 50).png().toBuffer(),
    await sharp(a).resize(60, 60).png().toBuffer(),
    await sharp(b).resize(1000, 200, { fit: 'fill' }).png().toBuffer(),
    await sharp({ create: { width: 400, height: 300, channels: 3, background: 'white' } }).png().toBuffer(),
    Buffer.from('not an image')];
  const input = job(range(images.length), [album(101, [1, 2, 3])]);
  input.readImage = (scope, url) => images[Number(readImage(scope, url)) - 1];
  const batches = [];
  const match = createRelatedMatcher({
    readThumbnail: p => [a, b, images[5]][p.id - 1],
    compare(queries, gallery) {
      batches.push([queries.length, gallery.map(p => p.id)]);
      return [[[.99, true, 1]], [[.99, true, 2]]];
    },
  });
  assert.deepEqual(await match(input), [{ projectId: 101, photoIds: [1, 2] }]);
  assert.deepEqual(batches, [[2, [1, 2]]]);
});

function hasOpenCV() {
  try {
    execFileSync(process.env.IMAGE_SIMILARITY_PYTHON_PATH || process.env.PYTHON_PATH || 'python3',
      ['-c', 'import cv2, numpy'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

test('real local geometry accepts recompression but rejects a changed subject and identical tied frames', {
  skip: !hasOpenCV() && 'requires opencv-python-headless',
}, async () => {
  const originals = await Promise.all(range(3).map(pattern));
  const images = await Promise.all(originals.map(bytes => sharp(bytes).jpeg({ quality: 92 }).toBuffer()));
  const changed = await sharp(originals[2]).composite([{ input: {
    create: { width: 40, height: 40, channels: 3, background: 'black' },
  } }]).png().toBuffer();
  const gallery = [originals[0], originals[1], changed, originals[0], originals[0], originals[1]];
  const input = job([2, 3, 1], [album(101, [1, 2, 3]), album(119, [4, 5, 6])]);
  input.readImage = (scope, url) => images[Number(readImage(scope, url)) - 1];
  const batches = [];
  const match = createRelatedMatcher({
    readThumbnail: p => gallery[p.id - 1],
    compare(queries, photos, signal) {
      batches.push(photos.map(p => p.id));
      return compare(queries, photos, signal);
    },
  });
  assert.deepEqual(await match(input), [{ projectId: 101, photoIds: [2, 1] }]);
  assert.deepEqual(batches, [[1, 2, 3], [4, 5, 6]]);
});
