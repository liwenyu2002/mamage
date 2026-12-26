const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const sharp = require('sharp');
const { visualMatches } = require('../lib/activity_web_visual');

const site = 'https://news.example.org/';
const image = name => ({ type: 'image', url: site + name + '.jpg' });
const page = (name, ids) => ({ url: site + name, blocks: ids.map(image) });
const range = (n, start = 1) => Array.from({ length: n }, (_, i) => start + i);
const photos = n => range(n).map(id => ({ id, thumbUrl: 'thumb/' + id, sectionId: 11 }));
const input = (pages, count = 3) => ({ scope: '10:20', projectId: 1, sectionId: 11, photos: photos(count), pages });
const solid = (grey, width = 320, height = 220) => sharp({ create: { width, height, channels: 3,
  background: { r: grey, g: grey, b: grey } } }).png().toBuffer();

// Keep the real decoder, thumbnail reduction, batching and candidate selection.
function fixture() {
  const downloads = [], reads = [], comparisons = [];
  const deps = {
    downloadWebImage(url, signal) {
      signal.throwIfAborted();
      downloads.push(url);
      return solid(parseInt(new URL(url).pathname.slice(1)) * 5);
    },
    readThumbnail(photo, signal) {
      signal.throwIfAborted();
      reads.push(photo.id);
      return solid(photo.id * 5);
    },
    compare(queries, gallery, signal) {
      signal.throwIfAborted();
      comparisons.push({ sections: queries.map(q => q.section), gallery: gallery.map(p => p.id) });
      return queries.map(q => gallery.filter(p => p.data === q.data).map(p => [.99, true, p.id]));
    },
  };
  return { deps, downloads, reads, comparisons };
}

test('deduplicates URLs, decoded copies and photo IDs, preserving each original article order', async () => {
  const a = page('one?utm_source=feed', [3, 1, 1, 2]), b = page('two', [2, 3]);
  const alias = { ...image(1), url: image(1).url + '?size=320' };
  a.blocks.splice(2, 0, alias);
  const duplicate = { url: site + 'repeat', blocks: [image(1), alias, image(1)] };
  const job = input([a, b, duplicate]);
  job.photos.push(job.photos[0], { id: 4, thumbUrl: 'thumb/4', sectionId: 12 }, { id: 5, sectionId: 11 });
  const { deps, downloads, reads, comparisons } = fixture();
  const hits = await visualMatches(job, deps);
  assert.deepEqual(hits, new Map([[a.url, [3, 1, 2]], [b.url, [2, 3]], [duplicate.url, [1]]]));
  assert.deepEqual(downloads, [image(3).url, image(1).url, alias.url, image(2).url]);
  assert.deepEqual(reads, [1, 2, 3]);
  assert.deepEqual(comparisons, [{ sections: [11, 11, 11], gallery: [1, 2, 3] }]);
});

test('a single long report gets the sixteen slots, keeping both ends after removing decorations', async () => {
  const single = fixture();
  const article = page('single', ['header', ...range(17), 'qrcode']);
  const job = input([article], 17);
  job.photos = job.photos.filter(p => [1, 2, 17].includes(p.id));
  assert.deepEqual(await visualMatches(job, single.deps), new Map([[article.url, [1, 2, 17]]]));
  assert.deepEqual(single.downloads, range(17).filter(id => id !== 9).map(id => image(id).url));
});

test('excludes file photos, stock illustrations and recommendations outside the story', async () => {
  const { deps, downloads } = fixture();
  const article = { url: site + 'news', blocks: [
    image(1), { type: 'caption', text: '图为往届会议现场（资料图）' },
    { ...image(2), alt: '历史图片' }, image(3), { type: 'caption', text: '会议现场' },
    { type: 'heading', text: '推荐阅读' }, image(4),
  ] };
  assert.deepEqual(await visualMatches(input([article], 4), deps), new Map([[article.url, [3]]]));
  assert.deepEqual(downloads, [image(3).url]);
});

test('shares sixteen slots across four publishers', async () => {
  const batch = fixture();
  const pages = range(5, 0).map(i => page('story-' + i, range(10, i * 10 + 1)));
  const hits = await visualMatches(input(pages, 40), batch.deps);
  assert.equal(batch.downloads.length, 16);
  assert.equal(batch.reads.length, 40);
  assert.equal(batch.comparisons.length, 1);
  assert.equal(hits.size, 4);
  for (const i of range(4, 0)) assert.deepEqual(hits.get(pages[i].url), [1, 4, 7, 10].map(j => i * 10 + j));
});

test('inspects only public original image blocks and isolates decorations, invalid data and missing thumbnails', async () => {
  const { deps, downloads, reads, comparisons } = fixture();
  const a = page('a', [3, 4, 5, 6, 2, 1]);
  a.blocks.unshift({ type: 'paragraph', url: image(7).url }, null, image('logo'), image('share-icon'),
    image('qr-code'), { ...image(8), alt: '扫码关注' },
    ...['https://127.0.0.1/8.jpg', 'data:image/png,foo', 'https://other.example.org/endpoint', '/pixel.gif',
      'https://user@news.example.org/8.jpg'].map(url => ({ type: 'image', url })));
  const b = page('b', [1, 2, 7]);
  const job = input([a, b, { ...a, url: 'https://localhost/a', blocks: [image(8), image(9)] }], 7);
  const hits = await visualMatches(job, {
    ...deps,
    downloadWebImage(url, signal) {
      if (url === image(3).url) return solid(15, 64, 64);
      if (url === image(4).url) return solid(20, 1200, 180);
      if (url === image(5).url) return Buffer.from('unreadable');
      if (url === image(6).url) throw Error('gone');
      return deps.downloadWebImage(url, signal);
    },
    readThumbnail(photo, signal) {
      if (photo.id === 7) throw Error('unavailable');
      return deps.readThumbnail(photo, signal);
    },
    compare(queries, gallery, signal) {
      const ranks = deps.compare(queries, gallery, signal);
      ranks[2] = [[.99, true, 7]]; // An unread thumbnail cannot substantiate an ID.
      return ranks;
    },
  });
  assert.deepEqual(hits, new Map([[a.url, [2, 1]], [b.url, [1, 2]]]));
  assert.deepEqual(downloads, [image(2).url, image(1).url, image(7).url]);
  assert.deepEqual(reads, range(6));
  assert.deepEqual(comparisons, [{ sections: [11, 11, 11], gallery: range(6) }]);
});

test('compares across both gallery batches before accepting reliable, unambiguous album IDs', async () => {
  const a = page('a', range(6)), b = page('b', [1, 2, 3]);
  const job = { ...input([a, b], 257), sectionId: null };
  job.photos[128].sectionId = 12;
  const { deps } = fixture();
  const thumb = await solid(65);
  const batches = [];
  const hits = await visualMatches(job, {
    ...deps,
    readThumbnail: () => thumb,
    compare(queries, gallery) {
      batches.push([queries.map(q => q.section), gallery.map(p => p.id)]);
      return gallery[0].id === 1
        ? [[[.99, true, 1]], [[.99, false, 2]], [[.99, true, 3]], [[.99, true, 3]], [], [[.99, true, 999]]]
        : [[[.95, false, 130]], [], [], [], [[.98, true, 129]], []];
    },
  });
  // Check the two complete slices independently of parallel completion order.
  batches.sort((left, right) => left[1][0] - right[1][0]);
  assert.deepEqual(batches, [[Array(6).fill(null), range(128)], [Array(6).fill(null), range(128, 129)]]);
  assert.deepEqual(hits, new Map([[a.url, [3, 129]], [b.url, [3]]]));
});

test('reports one verified ID for a single illustration or repeated copies of it', async () => {
  const a = page('a', [1]), b = page('b', [1, 1]), c = page('c', [2]);
  const { deps, downloads } = fixture();
  assert.deepEqual(await visualMatches(input([a, b, c], 1), deps), new Map([[a.url, [1]], [b.url, [1]]]));
  assert.deepEqual(downloads, [image(1).url, image(2).url]);
});

test('does no work without potential matches and treats comparison failure as missing evidence', async () => {
  const job = input([page('a', [1, 2])]);
  const { deps, downloads } = fixture();
  for (const change of [{ active: () => false }, { photos: [] }, { pages: [page('a', [])] },
    { pages: [] }, { sectionId: 12 }]) {
    assert.deepEqual(await visualMatches({ ...job, ...change }, deps), new Map());
  }
  assert.deepEqual(downloads, []);
  assert.deepEqual(await visualMatches(job, { ...deps, compare() { throw Error('unavailable'); } }), new Map());
});

test('a stalled asset cannot suppress the other images, and the batch deadline cancels pending I/O', {
  timeout: 3000,
}, async () => {
  const a = page('a', [1, 2, 3]);
  const job = input([a]);
  const { deps } = fixture();
  let slow, pending;
  const hits = await visualMatches(job, {
    ...deps, imageTimeoutMs: 30,
    downloadWebImage(url, signal) {
      if (url !== image(3).url) return deps.downloadWebImage(url, signal);
      slow = signal;
      return new Promise(() => {});
    },
  });
  assert.ok(slow.aborted);
  assert.deepEqual(hits, new Map([[a.url, [1, 2]]]));
  assert.deepEqual(await visualMatches(job, {
    ...deps, timeoutMs: 50,
    downloadWebImage(url, signal) { pending = signal; return new Promise(() => {}); },
  }), new Map());
  assert.ok(pending.aborted);
});

test('losing leadership cancels in-flight work and prevents subsequent reads', { timeout: 3000 }, async () => {
  const { deps, reads } = fixture();
  let active = true;
  const signals = [];
  const job = input([page('a', range(6))]);
  const hits = await visualMatches({ ...job, active: () => active }, {
    ...deps,
    downloadWebImage(url, signal) {
      signals.push(signal);
      setImmediate(() => { active = false; });
      return new Promise(() => {});
    },
  });
  assert.deepEqual(hits, new Map());
  assert.equal(signals.length, 3);
  assert.ok(signals.every(s => s.aborted));
  assert.deepEqual(reads, []);
});

test('discards completed rankings if the job stopped during comparison', async () => {
  const { deps } = fixture();
  let active = true;
  const hits = await visualMatches({ ...input([page('a', [1, 2])]), active: () => active }, {
    ...deps,
    compare(queries, gallery, signal) {
      active = false;
      return deps.compare(queries, gallery, signal);
    },
  });
  assert.equal(active, false);
  assert.deepEqual(hits, new Map());
});

function hasOpenCV() {
  try {
    execFileSync(process.env.IMAGE_SIMILARITY_PYTHON_PATH || process.env.PYTHON_PATH || 'python3',
      ['-c', 'import cv2, numpy'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

test('real downloader and local matcher accept recompressed crops, reject a changed subject and tied frames', {
  skip: !hasOpenCV() && 'requires opencv-python-headless',
}, async t => {
  const originals = [];
  for (const seed of range(4)) {
    const marks = range(155).map(i => '<circle cx="' + (i * 353 + seed * i * i * 17) % 500 +
      '" cy="' + (i * 197 + seed * i * i * 9) % 360 + '" r="' + (3 + i % 13) +
      '" fill="hsl(' + (i * 49 % 360) + ',60%,' + (i % 70 + 15) + '%)"/>');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="360">' +
      '<rect width="500" height="360" fill="white"/>' + marks.join('') + '</svg>';
    originals.push(await sharp(Buffer.from(svg)).png().toBuffer());
  }
  const crop = bytes => sharp(bytes).extract({ top: 32, left: 90, width: 330, height: 280 })
    .resize(300).jpeg({ quality: 65 }).toBuffer();
  const changed = await sharp(originals[3]).composite([{ input: await solid(0, 42, 42) }]).jpeg().toBuffer();
  const images = [await crop(originals[1]), originals[2], await crop(originals[0]), changed];
  const requests = [], lookups = [];
  t.mock.method(require('node:dns').promises, 'lookup', async host => {
    lookups.push(host);
    return [{ address: host === 'private.example.org' ? '127.0.0.1' : '93.184.216.34', family: 4 }];
  });
  t.mock.method(require('node:https'), 'request', (url, options, done) => {
    requests.push(url.href);
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.end = () => {
      if (url.pathname === '/redirect.jpg') return done(Object.assign(Readable.from([]), {
        statusCode: 302, headers: { location: 'https://private.example.org/hidden.jpg' },
      }));
      done(Object.assign(Readable.from([images[parseInt(url.pathname.slice(1)) - 1]]), {
        statusCode: 200, headers: { 'content-type': url.pathname === '/2.jpg' ? 'image/png' : 'image/jpeg' },
      }));
    };
    return request;
  });
  const article = page('a', [...range(4), 'redirect']);
  const hits = await visualMatches(input([article], 5), {
    readThumbnail: photo => originals[photo.id === 5 ? 2 : photo.id - 1],
  });
  assert.ok(lookups.includes('private.example.org'));
  assert.deepEqual(requests.sort(), article.blocks.map(b => b.url));
  assert.deepEqual(hits, new Map([[article.url, [2, 1]]]));
});
