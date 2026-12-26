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

function fixture() {
  const assets = new Map(), images = new Map();
  const conn = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, params) {
      if (sql.includes('FROM activity_history')) {
        const [eventId, id] = params;
        const article = assets.get(id);
        return [article?.eventId === eventId ? [{ id: article.approvalId }] : []];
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
      if (sql.startsWith('SELECT COUNT')) return [[{ count: [...images.keys()].filter(key => key.startsWith(params[0] + ':')).length }]];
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
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 0, missing: 2 });
  assert.equal(rounds, 0);
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const expired = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async () => { rounds++; controller.abort(); throw controller.signal.reason; },
  });
  assert.deepEqual(await expired(state.pool, scope, article), { saved: 0, missing: 2 });
  assert.equal(rounds, 1);
  const removed = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async () => {
      state.assets.get(1).linked = false;
      return sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    },
  });
  t.mock.restoreAll();
  assert.deepEqual(await removed(state.pool, scope, article), { saved: 0, missing: 2 });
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
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 20, missing: 1 });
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
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 32, missing: 28 });
  assert.equal(maxActive, 3);
  for (const block of [photos[0], photos.at(-1)]) assert.ok(await dao.archivedImage(state.conn, scope, 1, hash(block.url)));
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
      assert.deepEqual(await pending, { saved: 0, missing: 1 });
      assert.equal(await dao.archivedImage(db, scope, article.id, hash(a.url)), undefined);

      const reapproved = { ...article, approvalId: laterApproval };
      assert.deepEqual(await capture(db, scope, reapproved, async () => false), { saved: 0, missing: 1 });
      assert.equal(await dao.archivedImage(db, scope, article.id, hash(a.url)), undefined);
      assert.deepEqual(await capture(db, scope, reapproved, async () => true), { saved: 1, missing: 0 });
      assert.equal((await sharp(await dao.archivedImage(db, scope, article.id, hash(a.url))).metadata()).format, 'webp');
    } finally { resume.resolve(); }
  }));
