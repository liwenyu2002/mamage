const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const sharp = require('sharp');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { createMatcher, createArticlePhotoLookup, illustrations, best, normalizeReportImages, downloadReportImage, download } =
  require('../lib/activity_article_photos');
const { createSharedStore } = require('../lib/shared_runtime_state');
const { hash } = require('../lib/wechat_monitor_content');

const src = 'https://mmbiz.qpic.cn/mmbiz_jpg/a/640';
const html = `<img data-src="${src}" src="data:placeholder"><img src="${src}">`;
const blocks = JSON.stringify([html]);
const article = { id: 1, revisionId: 1, sectionId: 11, blocks };
const photos = [1, 2].map(id => ({ id, sectionId: 11, thumbUrl: 'thumb/' + id }));
const reportUrl = 'https://www.sohu.com/a/1234567890_123456789';
const report = { id: 2, sectionId: 11, url: reportUrl, version: 'v1' };
const cdn = 'https://q2.itc.cn/q_70/images03/20260715/0123456789abcdef0123456789abcdef.jpeg';
const other = 'https://q8.itc.cn/q_70/images03/20240229/abcdef0123456789abcdef0123456789.jpeg';

test('reviewed report images require canonical article and original CDN URLs, in first-seen order', () => {
  assert.deepEqual(normalizeReportImages(reportUrl, [other, cdn, other]), [other, cdn]);
  assert.deepEqual(normalizeReportImages('https://www.sohu.com/a/1_2', []), []);
  const many = Array.from({ length: 61 }, (_, i) => cdn.replace(/[a-f0-9]{32}/, String(i).padStart(32, '0')));
  assert.deepEqual(normalizeReportImages(reportUrl, many.slice(0, 60)), many.slice(0, 60));
  assert.throws(() => normalizeReportImages(reportUrl, many));
  for (const bad of [null, new URL(reportUrl), 'https://mp.weixin.qq.com/s/news', reportUrl + '/',
    reportUrl + '?', reportUrl + '#x', reportUrl.replace('https:', 'http:'), reportUrl.replace('www.', 'x@www.'),
    reportUrl.replace('.com', '.com:443'), reportUrl.replace('.com', '.com.invalid'),
    reportUrl.replace('/a/', '/x/../a/'), reportUrl.replace('_', '-')]) {
    assert.throws(() => normalizeReportImages(bad, [cdn]));
  }
  for (const bad of [undefined, null, cdn, {}, [null], [new URL(cdn)], [[cdn]], Array(1)]) {
    assert.throws(() => normalizeReportImages(reportUrl, bad));
  }
  for (const bad of [src, cdn + '?size=640', cdn + '#', ' ' + cdn, cdn + '\n', cdn.replace('https:', 'http:'),
    cdn.replace('q2.', 'q2.itc.cn@q2.'), cdn.replace('q2.', 'q2x.'), cdn.replace('q2.', 'q2.evil.'),
    cdn.replace('.cn', '.cn:8443'), cdn.replace('.cn', '.cn:443'), cdn.replace('.cn', '.cn.invalid'),
    cdn.replace('q_70', 'q_90'), cdn.replace('q_70', 'x/%2e%2e/q_70'), cdn.replace('images03', 'images04'),
    cdn.replace('20260715', '20260229'), cdn.replace('0123', 'z'), cdn.replace('.jpeg', '.svg')]) {
    assert.throws(() => normalizeReportImages(reportUrl, [cdn, bad]));
  }
  assert.deepEqual(illustrations('<img src="' + cdn + '">'), { urls: [], skipped: true });
});

// Keep the real public HTTPS policy and redirect handling, with no DNS or network access.
function offlineHttps(t, responses = [], privateHost) {
  const requests = [];
  t.mock.method(require('node:dns').promises, 'lookup', async host =>
    [{ address: host === privateHost ? '127.0.0.1' : '93.184.216.34', family: 4 }]);
  t.mock.method(require('node:https'), 'request', (url, options, done) => {
    requests.push(url.href);
    const next = responses.shift();
    if (!next) throw Error('UNEXPECTED_DOWNLOAD');
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.end = () => done(Object.assign(Readable.from([next.body || Buffer.alloc(0)]), {
      statusCode: next.location ? 302 : 200,
      headers: { location: next.location, 'content-type': next.type || 'image/jpeg', 'content-length': next.length },
    }));
    return request;
  });
  return requests;
}

test('downloaders enforce separate allowlists on every hop and bound report image responses', async t => {
  const body = Buffer.from('fixture');
  const responses = [];
  const requests = offlineHttps(t, responses);
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(downloadReportImage(cdn.replace('q_70', 'x/../q_70'), signal));
  await assert.rejects(downloadReportImage(src, signal));
  await assert.rejects(download(cdn, signal));
  await assert.rejects(downloadReportImage(cdn, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(requests, []);

  responses.push({ location: other }, { body, type: 'image/jpeg; charset=binary' }, { body });
  assert.deepEqual(await downloadReportImage(cdn, signal), body);
  assert.deepEqual(await download(src, signal), body);
  assert.deepEqual(requests, [cdn, other, src]);
  responses.push({ location: cdn });
  await assert.rejects(download(src, signal), /UNSUPPORTED_IMAGE/);
  for (const location of [src, other + '?x', other.replace('.cn', '.cn.invalid')]) {
    responses.push({ location });
    await assert.rejects(downloadReportImage(cdn, signal), /UNSUPPORTED_IMAGE/);
  }
  responses.push({ location: other }, { location: cdn });
  await assert.rejects(downloadReportImage(cdn, signal), { code: 'SOURCE_REDIRECT' });
  responses.push({ type: 'text/html' }, { type: 'image/jpeg-fake' });
  await assert.rejects(downloadReportImage(cdn, signal), /INVALID_IMAGE/);
  await assert.rejects(downloadReportImage(cdn, signal), /INVALID_IMAGE/);
  const overLimit = 8 * 1024 * 1024 + 1;
  responses.push({ length: String(overLimit) }, { body: Buffer.alloc(overLimit) });
  await assert.rejects(downloadReportImage(cdn, signal), /IMAGE_TOO_LARGE/);
  await assert.rejects(downloadReportImage(cdn, signal), /IMAGE_TOO_LARGE/);
});

test('a permitted CDN redirect must still resolve to a public address', async t => {
  const requests = offlineHttps(t, [{ location: other }], new URL(other).hostname);
  await assert.rejects(downloadReportImage(cdn, AbortSignal.timeout(5000)), { code: 'PRIVATE_ADDRESS' });
  assert.deepEqual(requests, [cdn]);
});

test('only explicit verified lists supply third-party images, with no fallback to pages or blocks', async t => {
  const requests = offlineHttps(t);
  const tiny = await sharp({ create: { width: 60, height: 60, channels: 3, background: 'blue' } }).png().toBuffer();
  const downloads = [];
  const match = createMatcher({
    async download(url, signal) {
      downloads.push(url);
      signal.throwIfAborted();
      if (url === other) throw Error('MISSING');
      return tiny;
    },
    async readThumbnail() { return tiny; },
    async compare(queries) { return queries.map(() => [[.99, true, 1]]); },
  });
  const articles = [article, { ...report, illustrationUrls: [cdn, cdn, other] },
    { ...report, id: 3, illustrationUrls: [other] }, { ...report, id: 4, illustrationUrls: [] },
    { ...report, id: 5 }, { ...report, id: 6, intelId: 1 }, { ...report, id: 7, revisionId: 1, blocks },
    { ...report, id: 8, illustrationUrls: [cdn, src] }, { ...report, id: 9, illustrationUrls: [cdn], unavailable: true },
    { ...report, id: 10, url: 'https://example.org/article', illustrationUrls: [cdn] }];
  const { matches } = await match({ scope: '1:2', projectId: 1, photos, articles });
  assert.deepEqual(matches.slice(0, 4), [
    { id: 1, state: 'ready', photoIds: [1] }, { id: 2, state: 'partial', photoIds: [1] },
    { id: 3, state: 'unavailable', photoIds: [] }, { id: 4, state: 'empty', photoIds: [] },
  ]);
  assert.deepEqual(matches.slice(4), articles.slice(4).map(({ id }) => ({ id, state: 'unavailable', photoIds: [] })));
  assert.deepEqual(downloads, [src, cdn, other]);
  assert.deepEqual(requests, []);
});

test('default matcher downloads only listed CDN images and keys results by list and article version', async t => {
  const body = await sharp({ create: { width: 60, height: 60, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const requests = offlineHttps(t, Array(4).fill({ body }));
  const match = createMatcher({ async readThumbnail() { return body; }, async compare() { return [[[.99, true, 2]]]; } });
  const run = async fields => (await match({ scope: '1:2', projectId: 1, photos,
    articles: [{ ...report, ...fields }] })).matches[0];
  assert.equal((await run({})).state, 'unavailable');
  assert.equal((await run({ illustrationUrls: [] })).state, 'empty');
  const hit = { id: report.id, state: 'ready', photoIds: [2] };
  assert.deepEqual(await run({ illustrationUrls: [cdn, cdn] }), hit);
  assert.deepEqual(await run({ illustrationUrls: [cdn] }), hit);
  assert.deepEqual(await run({ illustrationUrls: [other] }), hit);
  assert.deepEqual(await run({ illustrationUrls: [other], version: 'v2' }), hit);
  assert.deepEqual(await run({ illustrationUrls: [other], version: 'v2', reportKey: 'edited' }), hit);
  assert.equal((await run({ illustrationUrls: [new URL(cdn)] })).state, 'unavailable');
  assert.deepEqual(requests, [cdn, other, other, other]);
});

test('only actual WeChat body images, deduplicated, never arbitrary remote links', () => {
  const markup = `<img src="${src}2"><div id="js_content">${html}
    <img src="https://mmbiz.qpic.cn.evil.test/photo"><img src="https://127.0.0.1/img"></div>`;
  assert.deepEqual(illustrations(markup, true), { urls: [src], skipped: true });
  assert.deepEqual(illustrations(html), { urls: [src], skipped: false });
  assert.deepEqual(illustrations(`<div style="background-image:url('/api/wx-img?url=${encodeURIComponent(src)}')"></div>`),
    { urls: [src], skipped: false });
  assert.equal(best([[.96, true, 1], [.95, true, 2]]), null);
  assert.equal(best([[.89, false, 3]]), null);
  assert.equal(best([[.85, true, 1], [.98, true, 3]]), 3);
});

test('coalesces identical views, invalidates after upload, keeps missing data distinct from no matches', async () => {
  const tiny = await sharp({ create: { width: 60, height: 60, channels: 3, background: 'red' } }).png().toBuffer();
  const seen = [];
  const match = createMatcher({ async readThumbnail(p) { seen.push(p.id); return tiny; },
    async download(url) { assert.equal(url, src); return tiny; },
    async compare(q, g) { assert.equal(q.length, 1); return [g.length === 1 ? [] : [[.98, true, 2]]]; } });
  const input = { scope: '1:2', projectId: 1, photos: photos.slice(0, 1),
    articles: [article, { id: 2, url: 'https://example.org/' }, { id: 3, revisionId: 3, blocks: '[]' }] };
  const [a, b] = await Promise.all([match(input), match(input)]);
  assert.deepEqual(a, b);
  assert.deepEqual(seen, [1]);
  assert.deepEqual(a.matches.map(row => row.state), ['ready', 'unavailable', 'empty']);
  assert.deepEqual(a.matches[0].photoIds, []);
  const updated = await match({ ...input, photos });
  assert.deepEqual(updated.matches[0].photoIds, [2]);
  assert.deepEqual(seen, [1, 1, 2]);
});

const background = { background: true };

test('background matching ranks all 31 batches together, including the last 103 photos', async t => {
  const deadlines = t.mock.method(AbortSignal, 'timeout');
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const gallery = Array.from({ length: 3943 }, (_, i) => ({ ...photos[0], id: i + 1 }));
  const images = Array.from({ length: 19 }, (_, i) => ({ type: 'image', url: src + '/' + i }));
  const input = { scope: '1:2', projectId: 1, photos: gallery, readImage: async () => tiny,
    articles: [{ ...article, archive: { blocks: images } }] };
  const batches = [];
  const match = createMatcher({ readThumbnail: async () => tiny, async compare(queries, batch) {
    batches.push(batch.map(p => p.id));
    assert.equal(queries.length, 19);
    const ranks = queries.map(() => []);
    if (batch[0].id === 1) ranks[0] = [[.98, true, 1]];
    if (batch.at(-1).id === 3943) {
      ranks[0] = [[.96, true, 3942]]; // Makes the first batch's hit ambiguous.
      ranks[1] = [[.99, true, 3943]];
    }
    return ranks;
  } });
  assert.deepEqual(await match(input, background), { pending: true, matches: [] });
  assert.equal((await match(input, background)).pending, true);
  const result = await match(input);
  assert.deepEqual(result.matches[0].photoIds, [3943]);
  // Independent batches may reach the comparator in either order.
  assert.deepEqual(batches.sort((a, b) => a[0] - b[0]).flat(), gallery.map(p => p.id));
  assert.equal(batches.length, 31);
  assert.deepEqual(await match(input, background), result);
  assert.equal(deadlines.mock.callCount(), 1);
  assert.equal(deadlines.mock.calls[0].arguments[0], 945_000);
});

test('polls share only identical visible manifests and cannot evict an active job', async () => {
  const hold = Promise.withResolvers();
  const match = createMatcher({ download: () => hold.promise });
  const input = { scope: '1:2', projectId: 1, photos, articles: [article] };
  const otherScope = { ...input, scope: '1:3' };
  const restricted = { ...input, photos: photos.slice(1) };
  await match(input, background);
  for (let i = 0; i < 65; i++) await match({ ...input, projectId: i + 10, articles: [] });
  assert.equal((await match(otherScope, background)).pending, true);
  assert.equal((await match(input, background)).pending, true);
  await assert.rejects(match(restricted, background), { status: 429, code: 'MATCH_BUSY' });
  hold.reject(Error('offline'));
  const [result] = await Promise.all([match(input), match(otherScope)]);
  assert.deepEqual(result.matches, [{ id: 1, state: 'unavailable', photoIds: [] }]);
  assert.deepEqual(await match(input, background), result);
  assert.equal((await match(restricted, background)).pending, true);
  await match(restricted);
});

test('cached article lookup never starts a comparison and requires the current section manifest', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  let comparisons = 0;
  const match = createMatcher({ readThumbnail: async () => tiny, async compare(queries) {
    comparisons++;
    return queries.map(() => [[.98, true, 1]]);
  } });
  const input = { scope: '1:2', projectId: 1, photos: [...photos, { id: 3, sectionId: 12 }], articles: [article], readImage: async () => tiny };
  const cachedOnly = { cachedOnly: true };
  assert.deepEqual(await match(input, cachedOnly), { matches: [] });
  assert.equal(comparisons, 0);
  const result = await match(input);
  assert.equal(result.matches[0].imageMatches[hash(src)], 1);
  assert.deepEqual(await match({ ...input, photos }, cachedOnly), result);
  assert.deepEqual(await match({ ...input, photos: photos.slice(1) }, cachedOnly), { matches: [] });
  assert.deepEqual(await match({ ...input, scope: '1:3' }, cachedOnly), { matches: [] });
  assert.deepEqual(await match({ ...input, articles: [{ ...article, revisionId: 2 }] }, cachedOnly), { matches: [] });
  const lookup = createArticlePhotoLookup({ matcher: match, store: createSharedStore('article-photo-warm-fixture', { enabled: false }) });
  assert.deepEqual(await lookup({ scope: input.scope, projectId: input.projectId, assetId: 1 },
    async withPhotos => ({ ...input, photos: withPhotos(input) ? photos : undefined }), cachedOnly),
    { ...result, state: 'ready' });
  assert.equal(comparisons, 1);
});

test('whole-album and single-article jobs join only with the identical ordered gallery', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  const matcher = createMatcher({ readThumbnail: async () => tiny, async compare(queries, gallery) {
    calls.push({ queries: queries.length, ids: gallery.map(photo => photo.id) });
    entered.resolve();
    await release.promise;
    return queries.map(() => [[.98, true, 1]]);
  } });
  const saved = { ...article, archive: { blocks: [{ type: 'image', url: src }], imageKeys: [hash(src)] } };
  const second = { ...saved, id: 2 };
  const input = { scope: '1:2', projectId: 1, photos, articles: [saved, second], readArchived: async () => tiny };
  assert.equal((await matcher(input, background)).pending, true);
  await entered.promise;
  const waiting = { background: true, wait: true };
  const single = matcher({ ...input, articles: [saved] }, waiting);
  const reordered = matcher({ ...input, articles: [saved], photos: [...photos].reverse() }, waiting);
  release.resolve();
  assert.deepEqual((await single).matches.map(row => row.id), [1]);
  await reordered;
  assert.deepEqual(calls, [{ queries: 2, ids: [1, 2] }, { queries: 1, ids: [2, 1] }]);
  const noKeys = await matcher({ ...input, projectId: 2, articles: [{ ...saved, archive: { blocks: saved.archive.blocks } }] }, waiting);
  assert.equal(noKeys.matches[0].state, 'unavailable');
});

test('a finished mixed-section album is readable one article at a time without sharing different batches', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const fixture = lookupFixture(2);
  const first = await fixture.load(true);
  const other = { ...first.articles[0], id: 2, sectionId: 12 };
  const album = { ...first, articles: [first.articles[0], other], readArchived: async () => tiny,
    photos: [...first.photos, { ...first.photos[0], id: 3, sectionId: 12 }] };
  const calls = [];
  const matcher = createMatcher({ readThumbnail: async () => tiny, async compare(queries, gallery) {
    calls.push(gallery.map(row => row.id));
    return queries.map(q => [[.98, true, gallery.find(photo => photo.section === q.section).id]]);
  } });
  const { matches } = await matcher(album, { background: true, wait: true });
  assert.deepEqual(matches.map(row => row.photoIds), [[1], [3]]);
  const single = { ...album, articles: [other], photos: album.photos.slice(2) };
  assert.deepEqual(await matcher(single, { cachedOnly: true }), { matches: [matches[1]] });
  assert.deepEqual(await matcher({ ...single, ownPhotoUserId: 9 }, { cachedOnly: true }), { matches: [] });
  assert.deepEqual(await matcher({ ...single, photos: [] }, { cachedOnly: true }), { matches: [] });
  assert.deepEqual(calls, [[1, 2, 3]]);
  await matcher(single, { background: true, wait: true });
  assert.deepEqual(calls, [[1, 2, 3], [3]], 'a different batch must not be silently treated as the same job');
});

function lookupFixture(photoCount = 2000) {
  let current = { scope: '1:2', projectId: 1, articles: [{ ...article,
    archive: { blocks: [{ type: 'image', url: src }], imageKeys: [hash(src)] } }] };
  let manifest = Array.from({ length: photoCount }, (_, i) => ({ id: i + 1, sectionId: 11, thumbUrl: '/fixture/' + i, mediaRevision: 'v1' }));
  let reads = 0, loads = 0;
  return {
    identity: { scope: current.scope, projectId: current.projectId, assetId: 1 },
    get reads() { return reads; },
    get loads() { return loads; },
    revisePhoto() { manifest = [{ ...manifest[0], mediaRevision: 'v2' }, ...manifest.slice(1)]; },
    reviseArticle() { current = { ...current, articles: [{ ...current.articles[0], revisionId: 2 }] }; },
    load: async withPhotos => {
      loads++;
      if (!(typeof withPhotos === 'function' ? withPhotos(current) : withPhotos)) return current;
      reads++;
      return { ...current, photos: manifest };
    },
  };
}

async function waitForLookup(read) {
  for (let i = 0; i < 200; i++) {
    const result = await read();
    if (!result.pending) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('the photo match did not settle');
}

test('every archived article gets a comparison even when combined illustrations exceed one batch', async () => {
  const tiny = await sharp({ create: { width: 60, height: 60, channels: 3, background: 'blue' } }).png().toBuffer();
  const articles = [1, 2, 3].map(id => {
    const blocks = Array.from({ length: 21 }, (_, n) => ({ type: 'image', url: src + n }));
    return { id, sectionId: 11, archive: { blocks, imageKeys: blocks.map(b => hash(b.url)) } };
  });
  const batches = [];
  const matcher = createMatcher({
    readThumbnail: async () => tiny,
    compare: async queries => {
      batches.push(queries.length);
      return queries.map(() => [[1, true, 1]]);
    },
  });
  const data = await matcher({ scope: '1:2', projectId: 1, articles, photos, readArchived: async () => tiny },
    { background: true, wait: true });
  assert.deepEqual(data.matches.map(row => [row.state, Object.keys(row.imageMatches).length]),
    articles.map(() => ['ready', 21]));
  assert.deepEqual(batches, [42, 21]);
});

test('a prepared album is immediately readable on another API, only for the exact approved photos and editions', async () => {
  const prepared = createSharedStore('prepared', { enabled: false });
  const fixture = lookupFixture(2);
  const identity = { ...fixture.identity, viewerUserId: 9 };
  const data = { matches: [{ id: 1, state: 'ready', photoIds: [1], imageMatches: { [hash(src)]: 1 } }] };
  let calls = 0;
  const worker = createArticlePhotoLookup({ prepared, matcher: async () => { calls++; return data; } });
  const api = createArticlePhotoLookup({ prepared, matcher: assert.fail });
  const read = () => api.album(identity, fixture.load, { canStart: () => false });
  await worker.prepare(identity, fixture.load);
  await worker.prepare(identity, fixture.load);
  assert.equal(calls, 1);
  assert.deepEqual(await read(), data);
  assert.deepEqual(await api(identity, fixture.load, { cachedOnly: true }), { ...data, state: 'ready' });
  await assert.rejects(api.album(identity, async () => { throw Error('denied'); }), /denied/);
  const limited = { ...identity, ownPhotoUserId: 9 };
  assert.equal((await api.album(limited, fixture.load, { canStart: () => false })).state, 'miss');
  fixture.revisePhoto();
  assert.equal((await read()).state, 'miss');
  assert.equal((await api(identity, fixture.load, { cachedOnly: true })).state, 'miss');
  await worker.prepare(identity, fixture.load);
  assert.equal(calls, 2);
  fixture.reviseArticle();
  assert.equal((await read()).state, 'miss');
  assert.equal((await api(identity, fixture.load, { cachedOnly: true })).state, 'miss');
});

test('two APIs share the album job and deliver its separate approved hits only to current readers', async () => {
  const store = createSharedStore('album-claim-fixture', { enabled: false });
  const fixture = lookupFixture();
  const original = await fixture.load(true);
  const other = { ...original.articles[0], id: 2, sectionId: 12 };
  const input = { ...original, articles: [...original.articles, other],
    photos: [...original.photos, { ...original.photos[0], id: 5555, sectionId: 12 }] };
  const calls = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
  const data = { matches: [1, 5555].map((photoId, i) => ({
    id: i + 1, photoIds: [photoId], imageMatches: { [hash(src)]: photoId }, state: 'ready',
  })) };
  const matcher = async (album, options) => {
    assert.deepEqual(options, { background: true, wait: true });
    calls.push(album.photos.length);
    entered.resolve();
    await release.promise;
    return data;
  };
  let reads = 0, allowed = true;
  const identity = { scope: original.scope, projectId: original.projectId };
  const load = async shouldRead => {
    if (!allowed) throw Object.assign(Error('not visible'), { status: 403 });
    const metadata = { ...input, photos: undefined };
    if (!shouldRead(metadata)) return metadata;
    reads++;
    return input;
  };
  const a = createArticlePhotoLookup({ matcher, store });
  const b = createArticlePhotoLookup({ matcher, store });
  const cachedOnly = { cachedOnly: true };
  try {
    assert.equal((await a.album(identity, load)).pending, true);
    await entered.promise;
    for (let i = 0; i < 4; i++) assert.equal((await b.album(identity, load)).pending, true);
    assert.equal(reads, 1, 'pending polls re-check visibility without fetching the entire album');
    assert.equal((await b(fixture.identity, fixture.load, cachedOnly)).pending, true);
    assert.equal(fixture.reads, 1);
    allowed = false;
    await assert.rejects(b.album(identity, load), { status: 403 });
    allowed = true;
  } finally { release.resolve(); }
  const ready = await waitForLookup(() => b.album(identity, load));
  assert.deepEqual(ready.matches, data.matches);
  assert.deepEqual(calls, [2001]);
  assert.deepEqual((await b(fixture.identity, fixture.load, cachedOnly)).matches, [data.matches[0]]);
  const readSecond = async withPhotos => {
    const row = { ...identity, articles: [other] };
    return withPhotos && withPhotos(row) ? { ...row, photos: input.photos.slice(-1) } : row;
  };
  assert.deepEqual((await b({ ...identity, assetId: 2 }, readSecond, cachedOnly)).matches, [data.matches[1]]);
  assert.deepEqual((await b({ ...identity, assetId: 2, ownPhotoUserId: 7 }, readSecond, cachedOnly)).matches, []);
  assert.deepEqual((await b({ ...identity, scope: '3:4', assetId: 2 }, readSecond, cachedOnly)).matches, []);
  fixture.revisePhoto();
  assert.deepEqual((await b(fixture.identity, fixture.load, cachedOnly)).matches, []);
  other.revisionId++;
  assert.deepEqual((await b({ ...identity, assetId: 2 }, readSecond, cachedOnly)).matches, []);
  const serialized = JSON.stringify(await store.values());
  assert.ok(!serialized.includes('/fixture/') && !serialized.includes(src));
  assert.deepEqual(calls, [2001]);
});

test('an unchanged visible revision reuses a lease, a new one supersedes a pending or failed album', async () => {
  const store = createSharedStore('album-visible-revisions', { enabled: false });
  const first = await lookupFixture(1).load(true);
  const release = Promise.withResolvers(), calls = [];
  let visibleId = 1, reads = 0;
  const load = async withPhotos => {
    const input = { ...first, photos: undefined, photoRevision: { count: 1, checksum: visibleId } };
    if (withPhotos(input)) {
      reads++;
      input.photos = [{ ...first.photos[0], id: visibleId }];
    }
    return input;
  };
  const lookup = createArticlePhotoLookup({ store, matcher: async input => {
    const photoId = input.photos[0].id;
    calls.push(photoId);
    if (photoId === 1) await release.promise;
    if (photoId === 2) throw Error('temporary error');
    return { matches: [{ id: 1, state: 'ready', photoIds: [photoId] }] };
  } });
  const poll = () => lookup.album(first, load);
  try {
    assert.equal((await poll()).pending, true);
    assert.equal((await poll()).pending, true);
    assert.equal(reads, 1);
    visibleId = 2;
    assert.equal((await poll()).pending, true);
    assert.deepEqual(calls, [1, 2]);
    await assert.rejects(waitForLookup(poll), { status: 422 });
    await assert.rejects(poll(), { status: 422 });
    assert.equal(reads, 2, 'temporary failure does not rescan the gallery');
    visibleId = 3;
    assert.deepEqual((await waitForLookup(poll)).matches[0].photoIds, [3]);
  } finally { release.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await poll()).matches[0].photoIds, [3]);
  assert.deepEqual(calls, [1, 2, 3]);
});

test('assembling an album cannot renew an old hit in memory or on another API instance', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const fixture = lookupFixture(2);
  const first = await fixture.load(true);
  const second = { ...first.articles[0], id: 2 };
  const album = { ...first, articles: [second, ...first.articles], readArchived: async () => tiny };
  const store = createSharedStore('album-hit-expiry', { enabled: false });
  let time = Date.now(), comparisons = 0;
  const now = () => time;
  const matcher = createMatcher({ now, readThumbnail: async () => tiny, async compare(queries) {
    comparisons++;
    return queries.map(() => [[.98, true, 1]]);
  } });
  const local = createArticlePhotoLookup({ matcher, store, now });
  const other = createArticlePhotoLookup({ matcher: async () => assert.fail('cached polls never start work'), store, now });
  const read = api => api(fixture.identity, fixture.load, { cachedOnly: true });
  const poll = () => local.album(first, async shouldRead =>
    shouldRead(album) ? album : { ...album, photos: undefined });
  await matcher({ ...first, readArchived: album.readArchived }, { background: true, wait: true });
  time += 3599000;
  assert.deepEqual((await waitForLookup(poll)).matches.map(row => row.id), [2, 1]);
  assert.equal((await read(other)).state, 'ready');
  time += 1001;
  assert.equal((await read(other)).state, 'miss');
  assert.equal((await read(local)).state, 'miss');
  assert.deepEqual((await waitForLookup(poll)).matches.map(row => row.id), [2, 1]);
  assert.equal(comparisons, 3);
});

test('different visible event sets cannot displace each other and old album work cannot publish over a newer revision', async () => {
  const store = createSharedStore('album-claim-fencing', { enabled: false });
  const fixture = lookupFixture(1);
  const first = await fixture.load(true);
  const release = Promise.withResolvers();
  const calls = [];
  const api = createArticlePhotoLookup({ store, matcher: async input => {
    const { id, revisionId } = input.articles[0];
    calls.push([id, revisionId]);
    if (revisionId === 1) await release.promise;
    return { matches: [{ id, state: 'ready', photoIds: [input.photos[0].id] }] };
  } });
  const poll = (viewerUserId, revisionId, photoId = 1) => {
    const article = { ...first.articles[0], id: viewerUserId, revisionId };
    const metadata = { scope: first.scope, projectId: first.projectId, articles: [article] };
    return api.album({ ...metadata, viewerUserId }, async withPhotos => {
      if (!withPhotos(metadata)) return metadata;
      return { ...metadata, photos: [{ ...first.photos[0], id: photoId }] };
    });
  };
  try {
    assert.equal((await poll(7, 1)).pending, true);
    assert.deepEqual((await waitForLookup(() => poll(8, 2))).matches[0].photoIds, [1]);
    assert.equal((await poll(7, 1)).pending, true);
    assert.deepEqual(calls, [[7, 1], [8, 2]]);
    assert.deepEqual((await waitForLookup(() => poll(7, 3, 2))).matches[0].photoIds, [2]);
  } finally { release.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await poll(7, 3, 2)).matches[0].photoIds, [2]);
  assert.deepEqual((await poll(8, 2)).matches[0].photoIds, [1]);
  assert.deepEqual((await waitForLookup(() => poll(7, 3, 3))).matches[0].photoIds, [3]);
  assert.deepEqual(calls, [[7, 1], [8, 2], [7, 3], [7, 3]]);
});

test('cold and pending reads skip a 2000-photo manifest; one job serves concurrent readers and validates on delivery', async () => {
  const fixture = lookupFixture();
  const store = createSharedStore('article-photo-fixture', { enabled: false });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const data = { matches: [{ id: 1, state: 'ready', photoIds: [1], imageMatches: { [hash(src)]: 1 } }] };
  let comparisons = 0;
  const matcher = async (input, options) => {
    assert.deepEqual(options, { background: true, wait: true });
    assert.equal(input.photos.length, 2000);
    comparisons++;
    entered.resolve();
    await release.promise;
    return data;
  };
  const a = createArticlePhotoLookup({ matcher, store });
  const b = createArticlePhotoLookup({ matcher, store });
  const read = (lookup = b) => lookup(fixture.identity, fixture.load, { cachedOnly: true });
  assert.deepEqual(await read(), { state: 'miss', matches: [] });
  assert.equal(fixture.reads, 0);
  try {
    assert.ok((await Promise.all([a(fixture.identity, fixture.load), b(fixture.identity, fixture.load)])).every(row => row.pending));
    await entered.promise;
    for (let i = 0; i < 3; i++) assert.equal((await read()).state, 'pending');
    assert.equal(fixture.reads, 1, 'only the job read the manifest');
    assert.equal(comparisons, 1);
    release.resolve();
    assert.deepEqual(await waitForLookup(read), { ...data, state: 'ready' });
    assert.equal(fixture.reads, 3, 'claim, publication and delivery each use a current manifest');
    const beforeWarm = fixture.loads;
    assert.deepEqual(await read(), { ...data, state: 'ready' });
    assert.equal(fixture.loads, beforeWarm + 1, 'ready delivery authorizes, loads its article and validates its manifest together');
    assert.equal(fixture.reads, 4);
    fixture.revisePhoto();
    assert.deepEqual(await read(), { state: 'miss', matches: [] });
    assert.equal(fixture.reads, 5);
    assert.deepEqual(await read(), { state: 'miss', matches: [] });
    assert.equal(fixture.reads, 5, 'an invalidated entry cannot trigger another scan');
  } finally { release.resolve(); }
});

test('a failure or expired lease is visible and repeated status or trigger reads do not start another job', async () => {
  const now = { value: Date.now() };
  const fixture = lookupFixture();
  const store = createSharedStore('article-photo-failure-fixture', { enabled: false });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let comparisons = 0;
  const lookup = createArticlePhotoLookup({ store, now: () => now.value, matcher: async () => {
    comparisons++;
    entered.resolve();
    await release.promise;
    throw Error('fixture failure');
  } });
  assert.equal((await lookup(fixture.identity, fixture.load)).state, 'pending');
  await entered.promise;
  now.value += 20 * 60_000 + 30_000;
  try {
    for (const cachedOnly of [true, false, false]) {
      assert.deepEqual(await lookup(fixture.identity, fixture.load, { cachedOnly }),
        { state: 'failed', matches: [], error: 'MATCH_TIMEOUT', retryAfterMs: 120_000 });
    }
    assert.equal(comparisons, 1);
    assert.equal(fixture.reads, 1);
    fixture.reviseArticle();
    assert.equal((await lookup(fixture.identity, fixture.load, { cachedOnly: true })).state, 'miss');
  } finally { release.resolve(); }
});

test('a revoked grant after comparison starts cannot publish its photo IDs', async () => {
  const fixture = lookupFixture();
  const store = createSharedStore('article-photo-revoked-fixture', { enabled: false });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let permitted = true;
  const lookup = createArticlePhotoLookup({ store, matcher: async () => {
    entered.resolve();
    await release.promise;
    return { matches: [{ id: 1, photoIds: [1], imageMatches: { [hash(src)]: 1 } }] };
  } });
  const load = async withPhotos => {
    if (withPhotos && !permitted) throw Object.assign(Error('forbidden'), { status: 403 });
    return fixture.load(withPhotos);
  };
  assert.equal((await lookup(fixture.identity, load)).state, 'pending');
  await entered.promise;
  permitted = false;
  release.resolve();
  const result = await waitForLookup(() => lookup(fixture.identity, load, { cachedOnly: true }));
  assert.deepEqual([result.state, result.error, result.matches], ['failed', 'MATCH_CHANGED', []]);
  assert.equal(fixture.reads, 1);
});

test('single-article candidate read failure cools down, while a legitimate empty result remains ready', async () => {
  for (const state of ['unavailable', 'ready']) {
    const { identity, load } = lookupFixture(state === 'ready' ? 0 : 2);
    let calls = 0;
    const lookup = createArticlePhotoLookup({ store: createSharedStore('article-photo-state-fixture', { enabled: false }),
      matcher: async () => {
        calls++;
        return { matches: [{ id: 1, state, photoIds: [] }] };
      },
    });
    await lookup(identity, load);
    const result = await waitForLookup(() => lookup(identity, load, { cachedOnly: true }));
    if (state === 'ready') assert.deepEqual(result, { matches: [{ id: 1, state, photoIds: [] }], state: 'ready' });
    else {
      assert.equal(result.state, 'failed');
      assert.equal(result.error, 'MATCH_UNAVAILABLE');
      assert.ok(result.retryAfterMs > 0);
      assert.equal((await lookup(identity, load)).state, 'failed');
    }
    assert.equal(calls, state === 'ready' ? 0 : 1);
  }
});

test('an authorized whole-album success takes precedence over a cached single-article failure', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const fixture = lookupFixture();
  const matcher = createMatcher({ readThumbnail: async () => tiny, async compare(queries) {
    if (queries.length === 1) throw Error('fixture failure');
    return queries.map(() => [[.98, true, 1]]);
  } });
  const load = async withPhotos => {
    const input = await fixture.load(withPhotos);
    return { ...input, ...(input.photos && { photos }), readArchived: async () => tiny };
  };
  const lookup = createArticlePhotoLookup({ matcher, store: createSharedStore('article-photo-success-fixture', { enabled: false }) });
  const read = () => lookup(fixture.identity, load, { cachedOnly: true });
  await lookup(fixture.identity, load);
  assert.equal((await waitForLookup(read)).state, 'failed');
  const input = await load(true);
  await matcher({ ...input, articles: [...input.articles, { ...input.articles[0], id: 2 }] }, { background: true, wait: true });
  const result = await read();
  assert.equal(result.state, 'ready');
  assert.equal(result.matches[0].imageMatches[hash(src)], 1);
});

test('the job deadline is capped and aborts cannot be cached as negative matches', async t => {
  const controller = new AbortController();
  const deadlines = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const match = createMatcher({ async download() { throw Error('offline'); } });
  const input = { scope: '1:2', projectId: 1, photos: Array(6000).fill(photos[0]), articles: [article] };
  await match(input, background);
  assert.equal(deadlines.mock.calls[0].arguments[0], 20 * 60_000);
  controller.abort();
  await assert.rejects(match(input), { code: 'MATCH_UNAVAILABLE' });
  await assert.rejects(match(input, background), { status: 422 });
});

test('an unresponsive illustration reader cannot hold a background slot after the deadline', { timeout: 1000 }, async t => {
  const controller = new AbortController();
  const deadlines = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const entered = Promise.withResolvers(), stalled = Promise.withResolvers();
  let reads = 0, thumbnailReads = 0;
  const match = createMatcher({ async readThumbnail() { thumbnailReads++; } });
  const input = { scope: '1:2', projectId: 1, photos, articles: [article], readImage() {
    if (++reads === 2) entered.resolve();
    return stalled.promise;
  } };
  await match(input, background);
  await match({ ...input, projectId: 2 }, background);
  await entered.promise;
  const waiting = match(input);
  controller.abort();
  await assert.rejects(waiting, { code: 'MATCH_UNAVAILABLE' });
  await assert.rejects(match(input, background), { code: 'MATCH_UNAVAILABLE' });
  deadlines.mock.restore();
  assert.deepEqual(await match({ ...input, projectId: 3, articles: [], photos: [] }), { matches: [] });

  stalled.resolve(await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(thumbnailReads, 0);
});

test('a failed batch ends polling even when the initiating reader disconnected', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const failed = Promise.withResolvers();
  let calls = 0;
  const match = createMatcher({ download: async () => tiny, readThumbnail: async () => tiny,
    async compare() { calls++; failed.resolve(); throw Error('failed'); } });
  const input = { scope: '1:2', projectId: 1, photos, articles: [article] };
  assert.equal((await match(input, background)).pending, true);
  await failed.promise;
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 2; i++) {
    await assert.rejects(match(input, background), { status: 422, code: 'MATCH_UNAVAILABLE' });
  }
  assert.equal(calls, 1);
});

const python = process.env.IMAGE_SIMILARITY_PYTHON_PATH || process.env.PYTHON_PATH || 'python3';
function hasOpenCV() {
  try {
    execFileSync(python, ['-c', 'import cv2, numpy'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}
const skipOpenCV = !hasOpenCV() && 'requires opencv-python-headless';

test('scene and montage candidates preserve distinct group runners-up and do not alter the main ranking', {
  skip: skipOpenCV,
}, () => {
  execFileSync(python, ['-B', path.join(__dirname, 'test_activity_photo_match.py')]);
});

test('real visual match against compressed crop in the bound section only', {
  skip: skipOpenCV,
}, async () => {
  const marks = Array.from({ length: 120 }, (_, i) =>
    `<circle cx="${i * 353 % 500}" cy="${i * 197 % 360}" r="${3 + i % 13}" fill="hsl(${i * 49 % 360},60%,${i % 70 + 15}%)"/>`);
  const image = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="360">
    <rect width="500" height="360" fill="white"/>${marks.join('')}</svg>`)).png().toBuffer();
  const cropped = await sharp(image).extract({ top: 32, left: 90, width: 330, height: 280 })
    .resize(300).jpeg({ quality: 65 }).toBuffer();
  const match = createMatcher({ async readThumbnail() { return image; }, async download() { return cropped; } });
  const input = { scope: '1:2', projectId: 1, articles: [article], photos: [photos[0], { ...photos[1], sectionId: 12 }] };
  assert.deepEqual((await match(input)).matches[0].photoIds, [1]);
  assert.deepEqual((await match({ ...input, photos })).matches[0].photoIds, []); // identical copies are ambiguous
});

test('a recurring gallery corner stamp can differ, a changed subject or one-off graphic cannot', {
  skip: skipOpenCV,
}, async t => {
  const gallery = [], thumbs = new Map();
  const render = async (seed, stamp, change = false) => {
    const marks = Array.from({ length: 155 }, (_, i) =>
      `<circle cx="${(i*353 + seed*i*i*17) % 500}" cy="${(i*197 + seed*i*i*9) % 360}"
        r="${3 + i % 13}" fill="hsl(${i*49 % 360},60%,${i % 70 + 15}%)"/>`);
    const logo = '<rect x="380" y="323" width="102" height="22" fill="#707070"/>' +
      Array.from({ length: 11 }, (_, i) => `<rect x="${385+i*9}" y="326" width="4" height="16" fill="white"/>`).join('');
    const changeMark = '<rect x="228" y="150" width="17" height="16" fill="black"/>';
    return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="360">
      <rect width="500" height="360" fill="white"/>${marks.join('')}${stamp ? logo : ''}${change ? changeMark : ''}</svg>`)).png().toBuffer();
  };
  for (let id = 1; id <= 10; id++) {
    gallery.push({ id, sectionId: 11, thumbUrl: 'thumb/' + id });
    thumbs.set(id, await render(id, true));
  }
  const match = createMatcher({ async readThumbnail(p) { return thumbs.get(p.id); },
    async download(url) { return render(1, false, url.endsWith('changed')); } });
  const input = { scope: '1:2', projectId: 1, articles: [article,
    { ...article, id: 2, revisionId: 2, blocks: JSON.stringify([`<img src="${src}/changed">`]) }] };
  assert.deepEqual((await match({ ...input, photos: gallery.slice(0, 1) })).matches[0].photoIds, []);
  const { matches } = await match({ ...input, photos: gallery });
  assert.deepEqual(matches.map(m => m.photoIds), [[1], []]);

  await t.test('a publisher stamp needs distinct evidence in one article and cannot mask a changed subject', async () => {
    const publisher = createMatcher({
      readThumbnail: p => render(p.id, false),
      download: url => {
        const id = Number(url.split('/').pop());
        return render(id > 10 ? 1 : id, true, id === 2);
      },
    });
    const issue = (id, ids) => ({ ...article, id, revisionId: id,
      blocks: JSON.stringify(ids.map(n => '<img src="' + src + '/' + n + '">')) });
    const run = async articles => (await publisher({ ...input, photos: gallery.slice(0, 2), articles }))
      .matches.map(row => row.photoIds);
    const ids = gallery.map(p => p.id);
    assert.deepEqual(await run([issue(1, ids)]), [[1]]);
    assert.deepEqual(await run([issue(2, ids.slice(0, 5)), issue(3, ids.slice(5))]), [[], []]);
    assert.deepEqual(await run([issue(4, [1, 2, 3, 4, 5, 6, 7, 11, 12, 13])]), [[]]);
  });

  await t.test('three reviewed JPEGs match the stamped album in report order', async t => {
    const requests = offlineHttps(t);
    const originals = new Map([[cdn, 7], [other, 1], [cdn.replace('0123', '9876'), 4]]);
    const reviewed = createMatcher({
      async readThumbnail(p) { return thumbs.get(p.id); },
      async download(url) { return sharp(await render(originals.get(url), false)).jpeg({ quality: 85 }).toBuffer(); },
    });
    const result = await reviewed({ ...input, photos: gallery,
      articles: [{ ...report, illustrationUrls: [...originals.keys()] }] });
    assert.deepEqual(result.matches, [{ id: report.id, state: 'ready', photoIds: [7, 1, 4] }]);
    assert.deepEqual(requests, []);
  });
});

test('the worker prepares linked albums before any viewer, skips private and detached albums and refreshes changed photos', activityDbTest, async () => {
  const { createWorker } = require('../lib/activity_photo_worker');
  const calls = [];
  await sandbox(async (db, base) => {
    await addPhotoFields(db);
    await db.query(`INSERT INTO photos(id,project_id,timeline_section_id,type) VALUES (1,1,11,'image');
      INSERT INTO activity_events (id,scope_key,name,created_by) VALUES (1,'10:20','公开',7),(2,'10:20','受限',8);
      INSERT INTO activity_albums(event_id,project_id,detached) VALUES(1,1,0),(1,2,1),(2,4,0);
      INSERT INTO activity_assets(id,event_id,article_id,revision_id,channel,title,source_url,url_hash,state)
        VALUES(1,1,1,1,'公众号','报道','https://mp.weixin.qq.com/s/demo-1','a','linked'),
        (2,2,1,1,'公众号','其他','https://mp.weixin.qq.com/s/demo-1','b','linked');
      UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1`, [blocks]);
    await db.query('INSERT INTO activity_article_archives (asset_id,blocks,plain_text) VALUES (1,?,?)',
      [JSON.stringify([{ type: 'paragraph', text: '正文' }, { type: 'image', url: src }]), '正文']);
    await db.query('INSERT INTO activity_article_archive_images VALUES (1,?,?,?)', [hash(src), '0'.repeat(64), Buffer.from('fixture')]);
    const worker = createWorker({ db, matcher: async input => {
      calls.push([input.projectId, input.photos.length]);
      return { matches: [{ id: 1, state: 'ready', photoIds: [input.photos.at(-1).id] }] };
    } });
    const api = async (path = '') => (await fetch(base + '/api/activity-assets/albums/1/article-photos' + path)).json();
    await worker.sweep();
    await worker.sweep();
    assert.deepEqual(calls, [[1, 1]]);
    assert.deepEqual((await api()).matches[0].photoIds, [1]);
    assert.deepEqual((await api('?cached=1&assetId=1')).matches[0].photoIds, [1]);
    await db.query("INSERT INTO photos(id,project_id,timeline_section_id,type) VALUES (2,1,11,'image')");
    assert.equal((await api('?cached=1&assetId=1')).state, 'miss');
    await worker.sweep();
    assert.deepEqual(calls, [[1, 1], [1, 2]]);
    assert.deepEqual((await api()).matches[0].photoIds, [2]);
    await db.query("UPDATE activity_assets SET state='excluded' WHERE id=1");
    assert.deepEqual((await api()).matches, []);
  }, new Map(), assert.fail);
});

test('album article endpoints respect workspace, source revision, own photos, video and deleted sections', activityDbTest, async () => {
  const requests = [];
  await sandbox(async (db, base) => {
    await addPhotoFields(db);
    await db.query(`ALTER TABLE photos ADD COLUMN photographer_id INT DEFAULT 7;
      INSERT INTO photos(id,project_id,timeline_section_id,photographer_id,type) VALUES
        (1,1,11,7,'image'), (2,1,11,8,'image'), (3,1,12,7,'image'), (4,1,11,7,'video'), (5,2,11,7,'image');
      INSERT INTO activity_events (id,scope_key,name,created_by) VALUES (1,'10:20','一场',7);
      INSERT INTO activity_albums(event_id,project_id,section_id) VALUES(1,1,11);
      INSERT INTO activity_assets(id,event_id,article_id,revision_id,channel,title,source_url,url_hash,state)
      VALUES (1,1,1,1,'公众号','报道','https://mp.weixin.qq.com/s/demo-1','a','linked'),
        (2,1,NULL,NULL,'官网新闻','未确认','https://example.org','b','pending'),
        (3,1,2,2,'公众号','跨小组','https://mp.weixin.qq.com/s/demo-2','c','linked');
      UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1;
      UPDATE wechat_monitor_articles SET current_revision_id=NULL WHERE id=1`, [blocks]);
    const api = (target, headers) => fetch(base + '/api/activity-assets/albums/1/' + target, { headers });
    assert.equal((await api('article-photos', { 'x-test-unit': '30' })).status, 404);
    assert.equal((await api('articles', { 'x-test-denied': '1' })).status, 403);
    const { articles } = await (await api('articles')).json();
    assert.deepEqual(articles.map(a => a.id), [1]);
    assert.equal(articles[0].blocks, undefined);
    assert.equal(requests.length, 0);
    assert.equal((await (await api('article-photos')).json()).pending, true);
    assert.equal((await api('article-photos', { 'x-test-denied': '1' })).status, 403);
    assert.deepEqual(requests[0].photos.map(p => p.id), [1, 2]);
    assert.equal(requests[0].articles[0].blocks, blocks);
    const member = { 'x-test-role': 'contributor', 'x-test-user': '8' };
    const reading = await (await api('articles/1', member)).json();
    assert.ok(reading.blocks.some(block => block.type === 'paragraph'), 'the pinned text is still readable');
    assert.deepEqual((await db.query('SELECT asset_id FROM activity_article_archives WHERE asset_id=1'))[0], [],
      'matching or reading without edit rights must not materialize the archive');
    await api('article-photos', { 'x-test-own': '1' });
    assert.deepEqual(requests[1].photos.map(p => p.id), [1]);
    await db.query('DELETE FROM project_timeline_sections WHERE id=11');
    await api('article-photos');
    assert.deepEqual(requests[2].photos, []);
    assert.equal(requests[2].articles[0].unavailable, true);

    const cached = 'article-photos?cached=1&assetId=';
    assert.equal((await api(cached + '1', { 'x-test-unit': '30' })).status, 404);
    assert.equal((await api(cached + '1', { 'x-test-denied': '1' })).status, 403);
    for (const assetId of [2, 3]) assert.equal((await api(cached + assetId)).status, 404);
    assert.equal(requests.length, 3, 'unreadable assets never reach the cache');
    assert.deepEqual(await (await api(cached + '1')).json(), { matches: [], state: 'unavailable' });
    assert.equal(requests.length, 3, 'a deleted section never reaches the matcher');
    await db.query("INSERT INTO project_timeline_sections(id,project_id,name) VALUES (11,1,'已恢复')");
    await db.query('DELETE FROM activity_article_archives WHERE asset_id=1');
    assert.deepEqual(await (await api(cached + '1', { 'x-test-own': '1' })).json(), { matches: [], state: 'unavailable' });
    assert.equal(requests.length, 3, 'cold cache reads never reach the matcher');
    const [archives] = await db.query('SELECT asset_id FROM activity_article_archives WHERE asset_id=1');
    assert.deepEqual(archives, [], 'cache reads must not backfill the archive');
  }, new Map(), (input, options) => {
    requests.push(input);
    return options.cachedOnly ? { matches: [] } : { pending: options.background, matches: [] };
  });
});

test('pending album claims follow only visible changes in the bound section', activityDbTest, async t => {
  const dao = require('../lib/queries/activity_assets');
  const readManifest = dao.albumThumbnails;
  const reads = [], comparisons = [];
  const release = Promise.withResolvers();
  t.mock.method(dao, 'albumThumbnails', async (...args) => {
    const photos = await readManifest(...args);
    reads.push(photos.map(row => row.id));
    return photos;
  });
  const matcher = async input => {
    const ids = input.photos.map(row => row.id);
    comparisons.push(ids);
    if (comparisons.length === 1) await release.promise;
    return { matches: [{ id: 1, photoIds: ids, state: 'ready' }] };
  };
  await sandbox(async (db, base) => {
    await addPhotoFields(db);
    await db.query(`ALTER TABLE photos ADD COLUMN photographer_id INT DEFAULT 7;
      INSERT INTO photos(id,project_id,timeline_section_id,photographer_id,type) VALUES
        (1,1,11,7,'image'),(2,1,11,8,'image'),(3,1,12,7,'image'),(4,1,11,7,'video');
      INSERT INTO activity_events(id,scope_key,name,created_by) VALUES(1,'10:20','发布会',7);
      INSERT INTO activity_albums(event_id,project_id,section_id) VALUES(1,1,11);
      INSERT INTO activity_assets(id,event_id,article_id,revision_id,channel,title,source_url,url_hash,state)
        VALUES(1,1,1,1,'公众号','会后发布','https://mp.weixin.qq.com/s/news','a','linked');`);
    const read = async () => {
      const response = await fetch(base + '/api/activity-assets/albums/1/article-photos', { headers: { 'x-test-own': '1' } });
      assert.equal(response.status, 200);
      return response.json();
    };
    try {
      assert.equal((await read()).pending, true);
      await db.query("UPDATE photos SET thumb_url='/fixture/replaced' WHERE id IN (2,3,4)");
      await db.query("UPDATE photos SET ocr_text='改正文字' WHERE id=1");
      assert.equal((await read()).pending, true);
      assert.deepEqual(reads, [[1]], 'metadata, videos and other users or sections cannot invalidate the lease');
      await db.query("INSERT INTO photos(id,project_id,timeline_section_id,type) VALUES(5,1,11,'image')");
      assert.deepEqual((await waitForLookup(read)).matches[0].photoIds, [1, 5]);
      await db.query('UPDATE photos SET timeline_section_id=11 WHERE id=3');
      assert.deepEqual((await waitForLookup(read)).matches[0].photoIds, [1, 3, 5]);
      await db.query('DELETE FROM photos WHERE id=1');
      assert.deepEqual((await waitForLookup(read)).matches[0].photoIds, [3, 5]);
      assert.deepEqual(comparisons, [[1], [1, 5], [1, 3, 5], [3, 5]]);
    } finally { release.resolve(); }
  }, new Map(), matcher);
});

test('single article HTTP keeps cold reads and polling off the album manifest and rejects stale delivery', activityDbTest, async t => {
  const dao = require('../lib/queries/activity_assets');
  const readManifest = dao.albumThumbnails;
  const manifests = [];
  t.mock.method(dao, 'albumThumbnails', async (...args) => {
    const rows = await readManifest(...args);
    manifests.push(rows.length);
    return rows;
  });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let jobs = 0;
  const matcher = async (input, { wait }) => {
    assert.equal(wait, true);
    assert.deepEqual(input.articles.map(row => row.id), [1]);
    jobs++;
    entered.resolve();
    await release.promise;
    return { matches: [{ id: 1, photoIds: [1], state: 'ready', imageMatches: { [hash(src)]: 1 } }] };
  };
  await sandbox(async (db, base) => {
    await addPhotoFields(db);
    await db.query(`ALTER TABLE photos ADD COLUMN photographer_id INT;
      INSERT INTO activity_events(id,scope_key,name,created_by) VALUES(1,'10:20','夹具',7);
      INSERT INTO activity_albums(event_id,project_id) VALUES(1,1);
      INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
        VALUES(1,1,'公众号','报道','https://mp.weixin.qq.com/s/fixture','fixture','linked');`);
    await db.query('INSERT INTO activity_article_archives (asset_id,blocks,plain_text) VALUES (1,?,?)',
      [JSON.stringify([{ type: 'paragraph', text: '正文' }, { type: 'image', url: src }]), '正文']);
    await db.query('INSERT INTO activity_article_archive_images VALUES (1,?,?,?)', [hash(src), '0'.repeat(64), Buffer.from('fixture')]);
    await db.query('INSERT INTO photos(id,project_id,photographer_id,thumb_url,type) VALUES ?',
      [Array.from({ length: 2000 }, (_, i) => [i + 1, 1, i % 2 ? 8 : 7, '/fixture/' + i, 'image'])]);
    const api = (tail = '&cached=1', headers) => fetch(base + '/api/activity-assets/albums/1/article-photos?assetId=1' + tail, { headers });
    const read = async () => (await api()).json();
    try {
      assert.deepEqual(await read(), { matches: [], state: 'miss' });
      assert.deepEqual(manifests, []);
      assert.equal((await (await api('')).json()).pending, true);
      await entered.promise;
      assert.ok((await Promise.all([read(), read(), api('').then(res => res.json())])).every(data => data.pending));
      assert.deepEqual(manifests, [2000]);
      assert.equal(jobs, 1);
      assert.equal((await api(undefined, { 'x-test-denied': '1' })).status, 403);
      assert.equal((await api(undefined, { 'x-test-unit': '30' })).status, 404);
      const own = await api(undefined, { 'x-test-own': '1' });
      assert.deepEqual(await own.json(), { matches: [], state: 'miss' });
      assert.deepEqual(manifests, [2000]);
      release.resolve();
      const ready = await waitForLookup(read);
      assert.equal(ready.matches[0].imageMatches[hash(src)], 1);
      assert.deepEqual(manifests, [2000, 2000, 2000]);
      await db.query('UPDATE activity_article_archive_images SET content_hash=? WHERE asset_id=1', ['1'.repeat(64)]);
      assert.deepEqual(await read(), { matches: [], state: 'miss' });
      assert.deepEqual(manifests, [2000, 2000, 2000], 'changed archive version misses before reading the gallery');
      assert.equal((await (await api('')).json()).pending, true);
      assert.equal((await waitForLookup(read)).state, 'ready');
      await db.query('UPDATE photos SET updated_at=DATE_ADD(updated_at, INTERVAL 1 SECOND) WHERE id=1');
      assert.equal((await read()).state, 'ready', 'ordinary edits do not change the visual evidence');
      await db.query("UPDATE photos SET thumb_url='/fixture/replaced' WHERE id=1");
      assert.deepEqual(await read(), { matches: [], state: 'miss' });
      assert.deepEqual(await read(), { matches: [], state: 'miss' });
      assert.deepEqual(manifests, Array(8).fill(2000));
      await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES(1,4)');
      assert.equal((await api()).status, 404);
      assert.equal(jobs, 2);
    } finally { release.resolve(); }
  }, new Map(), matcher);
});

test('two API instances share a durable claim and can read the same terminal failure', activityDbTest, () => sandbox(async db => {
  const schema = readFileSync(path.join(__dirname, 'migrations/20261013_003_shared_runtime.sql'), 'utf8');
  await db.query(schema.split(';')[0]);
  const fixture = lookupFixture();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const matcher = async () => {
    calls++;
    entered.resolve();
    await release.promise;
    throw Error('fixture comparison failed');
  };
  const api = () => createArticlePhotoLookup({ matcher, store: createSharedStore('article-photo-replica-test', { db, enabled: true }) });
  const a = api(), b = api();
  try {
    assert.ok((await Promise.all([a(fixture.identity, fixture.load), b(fixture.identity, fixture.load)])).every(data => data.pending));
    await entered.promise;
    assert.equal((await b(fixture.identity, fixture.load, { cachedOnly: true })).state, 'pending');
    assert.equal(fixture.reads, 1);
    assert.equal(calls, 1);
    release.resolve();
    const result = await waitForLookup(() => b(fixture.identity, fixture.load, { cachedOnly: true }));
    assert.equal(result.state, 'failed');
    assert.equal(result.error, 'MATCH_UNAVAILABLE');
    assert.equal((await a(fixture.identity, fixture.load)).state, 'failed');
    assert.equal(calls, 1);
  } finally { release.resolve(); }
}));
