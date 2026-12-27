const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const sharp = require('sharp');
const { createArchiveCapture, encodeArchiveImage } = require('../lib/activity_article_images');
const { loadArchives, legacySearchText } = require('../lib/activity_article_archive');
const { createMatcher } = require('../lib/activity_article_photos');
const { forReader } = require('../lib/activity_article_content');
const dao = require('../lib/queries/activity_assets');
const { hash } = require('../lib/wechat_monitor_content');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');

const scope = '10:20';
const url = 'https://mp.weixin.qq.com/s/offline';
const photo = id => ({ type: 'image', url: 'https://mmbiz.qpic.cn/album/' + id + '/640' });
const [a, b] = ['a', 'b'].map(photo);
const paragraph = text => ({ type: 'paragraph', text });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('补齐已关联的纯文字稿时核对公众号版本，不改动其他正文、已有配图或只读请求', async () => {
  const title = '迎新赛回顾', publishedAt = '2026-11-20';
  const report = { url, title, publishedAt, publisher: '研究生会', blocks: [paragraph('第一届羽毛球赛'), a], layout: '<p>版式</p>' };
  const ctx = { scope, reports: new Map([[url, report]]) };
  const text = [paragraph('第一届“羽毛球赛”')];
  let writes = 0;
  const read = async (overrides = {}, blocks = text, options = {}) => {
    const article = { id: 1, title, publishedAt, url, ...overrides };
    const db = { async query(sql) {
      if (sql.startsWith('SELECT')) return [[{ id: 1, blocks, partial: 1 }]];
      writes++;
      return [{ affectedRows: 1 }];
    } };
    await loadArchives(db, ctx, [article], { capture: true, ...options });
    return article;
  };
  for (const item of [await read({ title: '其他标题' }), await read({ publishedAt: '2025-11-20' }),
    await read({ url: url + '-else' }), await read({}, [paragraph('另一届比赛')]),
    await read({}, [...text, b]), await read({}, text, { persist: false }), await read({}, text, { capture: false })]) {
    assert.equal(item.archive.partial, true);
  }
  assert.equal(writes, 0);
  const restored = await read();
  assert.equal(writes, 1);
  assert.equal(restored.archive.layout, report.layout);
  assert.deepEqual(restored.capture.blocks, report.blocks);
  assert.equal(restored.capture.unverified, false);
});

function fixture() {
  const assets = new Map(), images = new Map();
  const conn = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, params) {
      if (sql.includes('FROM activity_history')) {
        const [eventId, id] = params;
        const article = assets.get(id);
        return [article?.eventId === eventId ? [{ id: article.approvalId, action: article.linked ? 'linked' : 'excluded' }] : []];
      }
      if (sql.includes('SELECT image_key AS imageKey')) {
        const prefix = params[0] + ':';
        return [[...images].filter(([key]) => key.startsWith(prefix)).map(([key, image]) =>
          ({ imageKey: key.slice(prefix.length), imageBytes: image.bytes.length }))];
      }
      if (sql.includes('FOR UPDATE')) {
        assert.match(sql, /a.state='linked'.*e.scope_key=.*a.source_url=/s);
        assert.match(sql, /c.blocks=CAST/);
        const [id, eventId, workspace, original, blocks] = params;
        const asset = assets.get(id);
        const linked = asset?.linked && asset.eventId === eventId && asset.scope === workspace && asset.url === original &&
          JSON.stringify(asset.blocks) === blocks;
        return [linked ? [{ asset_id: id }] : []];
      }
      if (sql.startsWith('INSERT')) {
        for (const [id, key, contentHash, bytes] of params[0]) {
          const record = id + ':' + key;
          if (!images.has(record)) images.set(record, { digest: contentHash, bytes });
        }
        return [{}];
      }
      assert.match(sql, /SHA2\(image.url,256\)=p.image_key/);
      const [key, id, workspace] = params;
      const asset = assets.get(id);
      return [[asset?.linked && asset.scope === workspace && asset.blocks.some(block => block.url && hash(block.url) === key)
        ? images.get(id + ':' + key) : undefined].filter(Boolean)];
    },
  };
  return { assets, images, conn, pool: { getConnection: async () => conn } };
}

test('same image address captures independent editions and survives removal at the source', async () => {
  let upstream, downloads = 0;
  const state = fixture();
  const capture = createArchiveCapture({
    verify: async article => ({ blocks: article.blocks }),
    download: async () => { downloads++; if (!upstream) throw Error('gone'); return upstream; },
  });
  const read = id => dao.archivedImage(state.conn, scope, id, hash(a.url));
  for (const [id, background] of [[1, 'red'], [2, 'blue']]) {
    const article = { id, eventId: id, approvalId: id, url, blocks: [paragraph('版 ' + id), a, a], linked: true, scope };
    state.assets.set(id, article);
    upstream = await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
    assert.deepEqual(await capture(state.pool, scope, article), { saved: 1, missing: 0 });
  }
  upstream = null;
  assert.notDeepEqual(await read(1), await read(2));
  assert.equal(downloads, 2);
  assert.equal(await dao.archivedImage(state.conn, '10:30', 2, hash(a.url)), undefined);
  state.assets.get(1).linked = false;
  assert.equal(await read(1), undefined);
  assert.ok(await read(2));
  const entry = state.images.get('2:' + hash(a.url));
  assert.equal(entry.digest, digest(entry.bytes));
  entry.bytes = Buffer.from('changed');
  assert.equal(await read(2), undefined);
});

test('changed source, deadline and unlinked confirmation cannot seed missing images', async t => {
  const state = fixture();
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('已确认正文'), a, b], linked: true, scope };
  state.assets.set(1, { ...article });
  let rounds = 0;
  const capture = createArchiveCapture({
    verify: async () => ({ blocks: [paragraph('已确认正文'), b, a] }),
    download: async () => { rounds++; },
  });
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 0, missing: 2, reason: 'source_changed', retryable: false });
  assert.equal(rounds, 0);
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const expired = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async () => { rounds++; controller.abort(); throw controller.signal.reason; },
  });
  assert.deepEqual(await expired(state.pool, scope, article), { saved: 0, missing: 2, reason: 'incomplete', retryable: true });
  assert.equal(rounds, 1);
  const removed = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async () => {
      state.assets.get(1).linked = false;
      return sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    },
  });
  t.mock.restoreAll();
  assert.deepEqual(await removed(state.pool, scope, article), { saved: 0, missing: 2, reason: 'access_changed', retryable: false });
  assert.equal(state.images.size, 0);
});

test('a 21-image article archives the closing photo and reports missing unique positions', async () => {
  const state = fixture();
  const photos = Array.from({ length: 21 }, (_, id) => photo(id));
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('正文'), photos[0], ...photos],
    linked: true, scope };
  state.assets.set(1, article);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  const detailed = await sharp(randomBytes(1200 * 900 * 3), { raw: { width: 1200, height: 900, channels: 3 } }).png().toBuffer();
  const requested = [];
  const capture = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async address => {
      requested.push(address);
      if (address === photos[0].url) throw Error('source restricted');
      return address === photos[1].url ? detailed : png;
    },
  });
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 20, missing: 1, reason: 'incomplete', retryable: true });
  assert.deepEqual(requested, photos.map(block => block.url));
  assert.ok(await dao.archivedImage(state.conn, scope, 1, hash(photos.at(-1).url)));
  const stored = [...state.images.values()];
  assert.ok(stored.every(({ bytes }) => bytes.length <= Math.floor(4 * 1024 * 1024 / photos.length)));
  const imageKeys = [...state.images.keys()].map(key => key.slice(2));
  const view = forReader({ ...article, imageKeys });
  assert.equal(view.partial, true);
  assert.deepEqual(view.images, { saved: 20, missing: 1 });
  assert.deepEqual(view.blocks.slice(1, 4).map(block => block.imageStatus), ['missing', 'missing', 'saved']);
  assert.equal(view.blocks[1].key, view.blocks[2].key);
  await assert.rejects(encodeArchiveImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')),
    /INVALID_IMAGE/);
});

function animation(frames, format) {
  const width = 64, pageHeight = 48;
  const pixels = Buffer.concat(frames.map(rgba =>
    Buffer.alloc(width * pageHeight * 4, Buffer.from(rgba))));
  const image = sharp(pixels, { raw: { width, height: pageHeight * frames.length, pageHeight, channels: 4 } });
  return image[format]({ delay: frames.map(() => 60), loop: 0 }).toBuffer();
}

async function assertVisibleBlueStill(bytes, limit) {
  assert.ok(bytes.length <= limit);
  assert.equal((await sharp(bytes).metadata()).pages || 1, 1);
  const [r, g, b, alpha] = await sharp(bytes).ensureAlpha().raw().toBuffer();
  assert.ok(b > Math.max(r, g) + 40 && alpha > 240);
}

test('animation byte fallback keeps a visible frame and fitting GIF stays animated', async () => {
  const white = [255, 255, 255, 255];
  const frames = [white, ...Array.from({ length: 12 }, (_, i) => [25 + i * 7, 30, 160, 255])];
  const source = await animation(frames, 'gif');
  assert.ok((await sharp(await encodeArchiveImage(source)).metadata()).pages > 1);
  const limit = 350;
  await assertVisibleBlueStill(await encodeArchiveImage(source, limit), limit);
});

test('animation over the GIF frame limit keeps a visible static frame', async () => {
  const frames = [[255, 255, 255, 255], ...Array.from({ length: 240 }, (_, i) => [20 + i % 2 * 42, 32, 180, 255])];
  const source = await animation(frames, 'gif');
  assert.equal((await sharp(source).metadata()).pages, 241);
  const limit = 1000;
  await assertVisibleBlueStill(await encodeArchiveImage(source, limit), limit);
});

test('animation WebP static fallback skips transparent and white frames', async () => {
  const source = await animation([[240, 3, 5, 0], [255, 255, 255, 255], [20, 30, 160, 255]], 'webp');
  assert.equal((await sharp(source).metadata()).pages, 3);
  const limit = 350;
  await assertVisibleBlueStill(await encodeArchiveImage(source, limit), limit);
});

test('a white static photo still follows the ordinary encoding path', async () => {
  const source = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'white' } }).png().toBuffer();
  const result = await encodeArchiveImage(source, 350);
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, 'webp');
  assert.deepEqual([metadata.width, metadata.height], [64, 48]);
  assert.ok(result.length <= 350);
});

test('animation with no visible frame in the bounded sample stays missing', async () => {
  const frames = Array.from({ length: 24 }, (_, i) => [255, 255, 255, i % 2 ? 255 : 0]);
  const source = await animation([...frames, [20, 30, 160, 255]], 'webp');
  assert.equal((await sharp(source).metadata()).pages, 25);
  await assert.rejects(encodeArchiveImage(source, 350), /IMAGE_NO_VISIBLE_FRAME/);
});

test('an over-limit article samples the whole gallery while storing at most 32 URLs', async () => {
  const state = fixture();
  const photos = Array.from({ length: 60 }, (_, id) => photo(id));
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('正文'), ...photos], linked: true, scope };
  state.assets.set(1, article);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  let active = 0, maxActive = 0;
  const capture = createArchiveCapture({ verify: async () => ({ blocks: article.blocks }), download: async () => {
    maxActive = Math.max(maxActive, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return png;
  } });
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 32, missing: 28, reason: 'limit', retryable: false });
  assert.equal(maxActive, 3);
  for (const block of [photos[0], photos.at(-1)]) assert.ok(await dao.archivedImage(state.conn, scope, 1, hash(block.url)));
});

test('the third archive and duplicate work report busy; retry downloads only missing images', async () => {
  const state = fixture();
  const items = [1, 2, 3].map(id => ({
    id, eventId: id, approvalId: id, url, blocks: [paragraph('正文'), a, b], linked: true, scope,
  }));
  for (const item of items) state.assets.set(item.id, item);
  const first = Buffer.from(await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer());
  const changed = Buffer.from(await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer());
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let started = 0, allowB = false;
  const reads = [];
  const capture = createArchiveCapture({
    async verify(item) {
      if (++started === 2) ready.resolve();
      await release.promise;
      return { blocks: item.blocks };
    },
    async download(url) {
      reads.push(url);
      if (url === b.url && !allowB) throw Error('offline');
      return allowB ? changed : first;
    },
  });
  const running = items.slice(0, 2).map(article => capture(state.pool, scope, article));
  await ready.promise;
  try {
    for (const item of [items[0], items[2]]) {
      assert.deepEqual(await capture(state.pool, scope, item), { saved: 0, missing: 2, reason: 'busy', retryable: true });
    }
    assert.equal(started, 2);
  } finally { release.resolve(); }
  await Promise.all(running);
  assert.deepEqual(await capture(state.pool, scope, items[2]), { saved: 1, missing: 1, reason: 'incomplete', retryable: true });
  const old = await dao.archivedImage(state.conn, scope, 3, hash(a.url));
  reads.length = 0;
  allowB = true;
  assert.deepEqual(await capture(state.pool, scope, { ...items[2], imageKeys: [hash(a.url)], imageBytes: old.length }),
    { saved: 2, missing: 0 });
  assert.deepEqual(reads, [b.url]);
  assert.deepEqual(await dao.archivedImage(state.conn, scope, 3, hash(a.url)), old);
});

test('retry blocks credential-bearing and private sources before a network request', async t => {
  const dns = t.mock.method(require('node:dns').promises, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  const https = t.mock.method(require('node:https'), 'request', () => { throw Error('must not open a connection'); });
  const capture = createArchiveCapture({ download: async () => assert.fail('unverified pages must not download images') });
  const article = { id: 1, eventId: 1, approvalId: 1, title: '正文', blocks: [paragraph('已确认正文'), a] };
  const pool = { getConnection: async () => assert.fail('unverified pages must not write') };
  for (const unsafe of ['https://127.0.0.1/private', 'https://private.example.org/article',
    'https://user:pass@example.org/article', 'https://news.example.org/article?token=private-value']) {
    assert.deepEqual(await capture(pool, scope, { ...article, url: unsafe }),
      { saved: 0, missing: 1, reason: 'source_unavailable', retryable: true });
  }
  assert.deepEqual(await capture(pool, scope, { ...article, url, unverified: true }),
    { saved: 0, missing: 1, reason: 'archive_unverified', retryable: false });
  assert.equal(dns.mock.calls.length, 1);
  assert.equal(https.mock.calls.length, 0);
});

test('legacy repair needs a pinned revision and preserves repeated image order', async t => {
  const current = [a, b, a];
  const article = { id: 1, url, revisionId: 19, title: '旧稿', publishedAt: '2026-01-01' };
  const html = (text, photos) => ['<p>' + text + '</p>', ...photos.map(block => '<img src="' + block.url + '">')];
  const pinned = { id: 19, url, blocks: html('已确认正文', current) };
  const wrongOrder = { ...pinned, blocks: html('替换正文', [a, a, b]) };
  const report = { ...article, publisher: '同名媒体', blocks: [paragraph('替换正文'), a, a, b] };
  const ctx = { scope, reports: new Map([[url, report]]) };
  const snapshots = t.mock.method(dao, 'articleSnapshots', async () => new Map([[19, wrongOrder]]));
  const writes = [];
  const db = { async query(sql, params) {
    if (sql.startsWith('SELECT')) return [[{ id: 1, blocks: JSON.stringify(current), partial: 0 }]];
    writes.push(params);
    return [{ affectedRows: 1 }];
  } };
  assert.equal(legacySearchText({ ...article, savedBlocks: current }, report), '');
  assert.equal(legacySearchText({ ...article, savedBlocks: current, revisionBlocks: wrongOrder.blocks }), '');
  const mismatch = { ...article };
  await loadArchives(db, ctx, [mismatch], { includeLayout: true });
  assert.deepEqual(mismatch.archive.blocks, current);
  assert.equal(mismatch.archive.partial, true);
  assert.equal(writes.length, 0);
  snapshots.mock.mockImplementation(async () => new Map([[19, pinned]]));
  const restored = { ...article };
  await loadArchives(db, ctx, [restored], { includeLayout: true });
  assert.deepEqual(restored.archive.blocks, [paragraph('已确认正文'), ...current]);
  assert.equal(writes.length, 1);
  assert.equal(forReader(restored.archive).partial, true);
});

test('photo matching cannot share a source URL between archived editions', async () => {
  const readIds = [];
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const matcher = createMatcher({
    readThumbnail: async () => bytes,
    download: async () => assert.fail('the matcher must not fetch a live or legacy image'),
    compare: async queries => queries.map(({ group }) => [[.99, true, group + 1]]),
  });
  const articles = [1, 2, 3].map(id => ({ id, archive: { blocks: [a], imageKeys: id < 3 ? [hash(a.url)] : [] } }));
  const input = { articles, scope, projectId: 1, photos: [1, 2].map(id => ({ id, thumbUrl: `fixture/${id}` })),
    readArchived: async (_scope, url, _signal, id) => {
      assert.equal(url, a.url);
      readIds.push(id);
      return bytes;
    } };
  const { matches } = await matcher(input);
  assert.deepEqual(readIds, [1, 2]);
  assert.deepEqual(matches.map(row => row.photoIds), [[1], [2], []]);
  assert.equal(matches[2].state, 'unavailable');
});

test('capture does not hold a database lock during download or write after a new approval',
  { ...activityDbTest, timeout: 7000 }, () => sandbox(async db => {
    const article = { id: 1, eventId: 1, url, blocks: [paragraph('已确认正文'), a] };
    await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'离线会务',7);
      INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
      INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
        VALUES (1,1,'公众号','离线正文',?,?,'linked');
      INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,?,'已确认正文')`,
    [scope, url, hash(url), JSON.stringify(article.blocks)]);
    const context = { workspace: { userId: 7 } };
    article.approvalId = await dao.record(db, context, article.eventId, 'linked', { assetId: article.id });
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    const downloading = Promise.withResolvers(), resume = Promise.withResolvers();
    const capture = createArchiveCapture({
      verify: async () => ({ blocks: article.blocks }),
      download: async () => { downloading.resolve(); await resume.promise; return png; },
    });
    const pending = capture(db, scope, article);
    await downloading.promise;
    try {
      await dao.setAssetState(db, article.eventId, article.id, 'excluded');
      await dao.record(db, context, article.eventId, 'excluded', { assetId: article.id });
      await dao.setAssetState(db, article.eventId, article.id, 'linked');
      const laterApproval = await dao.record(db, context, article.eventId, 'linked', { assetId: article.id });
      resume.resolve();
      assert.deepEqual(await pending, { saved: 0, missing: 1, reason: 'access_changed', retryable: false });
      assert.equal(await dao.archivedImage(db, scope, article.id, hash(a.url)), undefined);

      const reapproved = { ...article, approvalId: laterApproval };
      assert.deepEqual(await capture(db, scope, reapproved, async () => false), { saved: 0, missing: 1, reason: 'access_changed', retryable: false });
      assert.equal(await dao.archivedImage(db, scope, article.id, hash(a.url)), undefined);
      assert.deepEqual(await capture(db, scope, reapproved, async () => true), { saved: 1, missing: 0 });
      assert.equal((await sharp(await dao.archivedImage(db, scope, article.id, hash(a.url))).metadata()).format, 'webp');
    } finally { resume.resolve(); }
  }));

test('confirmation and authorized retry supplement a stored edition without replacing bytes or accepting URLs',
  { ...activityDbTest, timeout: 8000 }, async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    const stored = await encodeArchiveImage(png);
    const blocks = [paragraph('已确认正文'), a, b];
    const reads = [];
    const capture = createArchiveCapture({
      verify: async article => ({ blocks: article.blocks }),
      download: async address => { reads.push(address); return png; },
    });
    let busy = true;
    await sandbox(async (db, base) => {
      const root = base + '/api/activity-assets';
      const path = root + '/events/1/assets/1';
      const reader = root + '/albums/1/articles/1';
      const send = (body, headers = {}) => fetch(path, { method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'离线会务',7);
        INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
        INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
          VALUES (1,1,'公众号','离线正文',?,?,'pending');
        INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,?,'已确认正文');
        INSERT INTO activity_article_archive_images VALUES (1,?,?,?)`,
      [scope, url, hash(url), JSON.stringify(blocks), hash(a.url), digest(stored), stored]);
      const linked = await send({ state: 'linked', previousState: 'pending' });
      assert.equal(linked.status, 200);
      assert.deepEqual((await linked.json()).images, { saved: 1, missing: 1, reason: 'busy', retryable: true });
      const status = await (await fetch(reader)).json();
      assert.deepEqual(status.archiveRetry, { eventId: 1 });
      busy = false;
      const retry = { action: 'retryArchiveImages', url: 'http://127.0.0.1/private', blocks: [] };
      assert.equal((await send(retry, { 'x-test-role': 'viewer' })).status, 403);
      assert.equal((await send(retry, { 'x-test-unit': '30' })).status, 404);
      assert.equal((await (await fetch(reader, { headers: { 'x-test-role': 'viewer' } })).json()).archiveRetry, undefined);
      assert.deepEqual(reads, []);
      const result = await send(retry);
      assert.equal(result.status, 200);
      assert.deepEqual((await result.json()).images, { saved: 2, missing: 0 });
      assert.deepEqual(reads, [b.url]);
      assert.deepEqual(await dao.archivedImage(db, scope, 1, hash(a.url)), stored);
      assert.deepEqual((await (await send(retry)).json()).images, { saved: 2, missing: 0 });
      assert.deepEqual(reads, [b.url]);
      await send({ state: 'pending', previousState: 'linked' });
      assert.equal((await send(retry)).status, 409);
      assert.deepEqual(reads, [b.url]);
    }, new Map(), undefined, new Map(), undefined, undefined, undefined, (pool, workspace, article, authorize) =>
      busy ? { saved: article.imageKeys.length, missing: 1, reason: 'busy', retryable: true }
        : capture(pool, workspace, article, authorize));
  });
