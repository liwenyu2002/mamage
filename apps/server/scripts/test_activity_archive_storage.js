const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { saveImage, imageBytes, saveEdition, resolveEdition, offloadEditions } = require('../lib/activity_archive_storage');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const dao = require('../lib/queries/activity_assets');
const { loadArchives } = require('../lib/activity_article_archive');
const { hash } = require('../lib/wechat_monitor_content');

function fixture() {
  const objects = new Map();
  return {
    objects, isConfigured: () => true, keyFromUrlOrPath: key => key, isSafeKey: () => true,
    async uploadBuffer(key, bytes, options) {
      assert.match(key, /^private\/activity-articles\/[0-9a-f]{64}\.(webp|json)$/);
      assert.equal(options.cacheControl, 'private, no-store');
      objects.set(key, bytes);
    },
    async getObject(key) {
      const bytes = objects.get(key);
      if (!bytes) throw Error('MISSING_OBJECT');
      return { Body: Readable.from([bytes]), ContentLength: bytes.length };
    },
  };
}

const scope = '10:20';
const signal = () => AbortSignal.timeout(2000);
test('article objects are bound to scope and bytes, not a mutable publisher URL', async () => {
  const storage = fixture();
  const bytes = Buffer.alloc(65536, 1);
  const { sha, reference } = await saveImage(scope, bytes, signal(), storage);
  const image = { bytes: reference, digest: sha };
  assert.ok(reference.length < 20);
  assert.deepEqual(await imageBytes(scope, image, signal(), storage), bytes);
  assert.deepEqual(await imageBytes(scope, { ...image, bytes }), bytes);
  await assert.rejects(imageBytes('10:22', image, signal(), storage), /MISSING_OBJECT/);
  await saveImage(scope, bytes, signal(), storage);
  assert.equal(storage.objects.size, 1);
  storage.objects.set(storage.objects.keys().next().value, Buffer.alloc(bytes.length));
  await assert.rejects(imageBytes(scope, image, signal(), storage), /ARCHIVE_DIGEST_MISMATCH/);
});

test('article layout resolves after authorization and never leaks a broken reference', async () => {
  const storage = fixture();
  const copy = { blocks: [{ type: 'paragraph', text: '新闻' }], layout: '<p>新闻</p>' };
  const ref = await saveEdition(scope, copy, storage);
  assert.deepEqual(await resolveEdition(scope, { ...copy, layout: ref }, storage), copy);
  assert.deepEqual(await resolveEdition(scope, { ...copy }, storage), copy);
  storage.objects.clear();
  assert.deepEqual(await resolveEdition(scope, { ...copy, layout: ref }, storage), { blocks: copy.blocks });
});

test('private editions preserve archive limits and an editorial change wins during object upload', activityDbTest, () => sandbox(async db => {
  const storage = fixture();
  const blocks = [{ type: 'image', url: 'https://mmbiz.qpic.cn/album/a/640' }];
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES(1,'10:20','发布',7);
    INSERT INTO activity_assets (id,event_id,state,channel,title,source_url,url_hash)
    VALUES(8,1,'linked','公众号','新闻','https://mp.weixin.qq.com/s/news','h');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text,wechat_layout) VALUES(8,?,'新闻','<p>新闻</p>')`,
  [JSON.stringify(blocks)]);
  const { sha, reference } = await saveImage(scope, Buffer.alloc(9012), signal(), storage);
  await dao.insertArchivedImages(db, [[8, hash(blocks[0].url), sha, reference]]);
  assert.equal(Number((await dao.archivedImageInventory(db, 8))[0].imageBytes), 9012);
  const article = { id: 8, url: 'https://mp.weixin.qq.com/s/news' };
  await loadArchives(db, { scope }, [article], { capture: true });
  assert.equal(article.capture.imageBytes, 9012);
  await offloadEditions(db, () => true, { ...storage, async uploadBuffer(...args) {
    await storage.uploadBuffer(...args);
    await db.query("UPDATE activity_article_archives SET wechat_layout='<p>修改</p>' WHERE asset_id=8");
  } });
  const read = async () => (await db.query('SELECT wechat_layout AS layout FROM activity_article_archives WHERE asset_id=8'))[0][0];
  assert.equal((await read()).layout, '<p>修改</p>');
  await offloadEditions(db, () => true, storage);
  assert.match((await read()).layout, /^cos:v1:/);
  assert.equal((await resolveEdition(scope, await read(), storage)).layout, '<p>修改</p>');
}));
