const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const activities = require('../lib/activity_assets');
const { material } = require('../lib/activity_writing');
const { evidenceFor, selectedSources } = require('../lib/news_activity_evidence');
const dao = require('../lib/queries/activity_assets');
const { hash } = require('../lib/wechat_monitor_content');

const ctx = { scope: '10:20', workspace: { userId: 7, enabled: true, orgId: 10, unitId: 20, role: 'manager' } };

function measure(db) {
  const reads = [];
  return { reads, conn: { async query(sql, params) {
    const result = await db.query(sql, params);
    reads.push({ sql, params, rows: result[0].length, bytes: Buffer.byteLength(JSON.stringify(result[0])),
      paramBytes: Buffer.byteLength(JSON.stringify(params || [])) });
    return result;
  } } };
}

test('activity previews return only matching reports and album destinations after applying access', activityDbTest, () => sandbox(async db => {
  const ids = Array.from({ length: 600 }, (_, index) => index + 1);
  await db.query('INSERT INTO activity_events(id,scope_key,name,created_by) VALUES ?',
    [ids.map(id => [id, '10:20', '活动 ' + id, 7])]);
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES ?', [ids.map(id => [id, 1]).concat([[600, 4]])]);
  await db.query(`INSERT INTO activity_assets (id,event_id,state,channel,title,source_url,url_hash,published_at)
    VALUES ?`, [ids.map(id => [id, id, 'linked', '其他', '报道', 'https://fixture.invalid/' + id, hash(String(id)), '2026-01-01'])]);
  const body = 'a'.repeat(20000) + ' 海试报告 指定词';
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?',
    [ids.map(id => [id, '[]', body])]);
  const { conn, reads } = measure(db);
  const { events } = await activities.search(conn, ctx, '海试报告 指定词', { reports: true, preview: true });
  assert.deepEqual(events.map(event => event.id), ids.slice(575, 599).reverse());
  assert.ok(events.every(event => !('linkedCount' in event) && !('canEdit' in event) &&
    event.albums.length === 1 && event.albums[0].projectId === 1 && event.reports.length === 1 &&
    event.reports[0].excerpt.includes('海试报告 指定词')));
  assert.deepEqual(reads.map(read => read.rows), [0, 24]);
  assert.match(reads[0].sql, /archive.plain_text=''/);
  assert.match(reads[1].sql, /LIMIT 24[\s\S]+AS excerpt/);
  assert.match(reads[1].sql, /LOCATE\(\?,e\.name\)>0 OR LOCATE\(\?,COALESCE/);
  const previous = measure(db);
  const displayed = events.map(event => event.id);
  await dao.eventRows(previous.conn, ctx, { eventIds: displayed });
  await dao.counts(previous.conn, ctx.scope, displayed);
  assert.deepEqual(previous.reads.map(read => read.rows), [24, 24]);
  console.log('600-report preview: queries 4 → %d; SQL result rows 72 → %d',
    reads.length, reads.reduce((sum, read) => sum + read.rows, 0));

  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (599,2)');
  await db.query(`INSERT INTO activity_assets (id,event_id,state,channel,title,source_url,url_hash,published_at)
    VALUES (601,599,'linked','其他','海试报告 指定词','https://fixture.invalid/more','second','2026-03-01')`);
  const repeated = await activities.search(db, ctx, '海试报告 指定词', { reports: true, preview: true });
  assert.deepEqual(repeated.events[0].albums.map(album => album.projectId), [1, 2]);
  assert.deepEqual(repeated.events[0].reports.map(report => report.id), [601, 599]);
  const direct = measure(db);
  const linked = await activities.search(direct.conn, ctx, 'https://fixture.invalid/more', { reports: true, preview: true });
  assert.deepEqual(linked.events[0].reports.map(report => report.id), [601]);
  assert.equal(direct.reads.length, 1, 'direct link search needs no legacy lookup');
}));

test('legacy preview hydrates only possible body hits and retains scope, edition and explicit search', activityDbTest, () => {
  const title = '旧稿标题';
  const date = '2026-01-01';
  const catalog = Array.from({ length: 60 }, (_, index) => {
    const url = 'https://mp.weixin.qq.com/s/fixture-' + index;
    const image = 'https://mmbiz.qpic.cn/album/' + 'a'.repeat(768) + index;
    const sample = index === 0 || index === 59 ? '旧闻补救线索，详情含图。' : '常规归档内容';
    const body = sample + '合成目录正文'.repeat(4000);
    return { title, publisher: '离线账号', url, publishedAt: date,
      blocks: [{ type: 'paragraph', text: body }, { type: 'image', url: image }] };
  });
  const reports = new Map(catalog.map(report => [report.url, report]));
  const fixture = { ...ctx, reports };
  return sandbox(async (db, base) => {
    const entries = Array.from({ length: 300 }, (_, index) => {
      const report = catalog[index % catalog.length];
      return { id: index + 10, report };
    });
    const hidden = entries.filter(({ report }) => report === catalog[59]).map(({ id }) => [id, 4]);
    await db.query('INSERT INTO activity_events(id,scope_key,name,created_by) VALUES ?',
      [entries.map(({ id }) => [id, ctx.scope, '归档活动 ' + id, 7])]);
    await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES ?',
      [entries.map(({ id }) => [id, 1]).concat(hidden)]);
    await db.query(`INSERT INTO activity_assets (id,event_id,state,channel,title,source_url,url_hash,published_at)
      VALUES ?`, [entries.map(({ id, report }) =>
      [id, id, 'linked', '公众号', id === 10 ? title + '异版' : title, report.url, hash(report.url), date])]);
    await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?',
      [entries.map(({ id, report }) => [id, JSON.stringify([report.blocks[1]]), ''])]);

    const root = base + '/api/activity-assets';
    const request = async (q, preview = true, headers) => {
      const res = await fetch(root + '/search?' + new URLSearchParams({ q, ...(preview && { preview: '1' }) }), { headers });
      assert.equal(res.status, 200);
      return (await res.json()).events;
    };
    // A catalog entry alone cannot identify the edition of an image-only archive.
    const unpinned = measure(db);
    const { events } = await activities.search(unpinned.conn, fixture, '旧闻补救线索', { reports: true, preview: true });
    assert.deepEqual(events, []);
    assert.deepEqual(unpinned.reads.map(read => read.rows), [0, 0]);
    assert.ok(Buffer.byteLength(JSON.stringify(catalog)) > 4000000);
    assert.ok(unpinned.reads[0].paramBytes < 5000, 'the catalog contributes only identifiers');
    assert.ok(!JSON.stringify(unpinned.reads[0].params).includes('合成目录正文'));

    // The pinned edition has verified text even though JSON contains an HTML
    // entity and neither the searchable column nor the catalog contains it.
    const pinned = catalog[1];
    await db.query('UPDATE activity_assets SET article_id=1,revision_id=1,source_url=? WHERE id IN (11,69)', [pinned.url]);
    await db.query('UPDATE activity_article_archives SET blocks=? WHERE asset_id=69', [JSON.stringify([pinned.blocks[1]])]);
    await db.query('UPDATE wechat_monitor_articles SET source_url=? WHERE id=1', [pinned.url]);
    // Some early monitor rows have no serialized blocks. Even a matching
    // anchor in a malformed copy must leave unrelated reports searchable.
    for (const invalid of ['', '编码找旧文{']) {
      await db.query("UPDATE wechat_monitor_revisions SET blocks=?,plain_text='' WHERE id=1", [invalid]);
      const unavailable = await activities.search(db, ctx, '编码找旧文', { reports: true, preview: true });
      assert.deepEqual(unavailable.events, []);
    }
    const pinnedBlocks = JSON.stringify(['<p>编码&#25214;<span>旧</span>文，别名北岸会，编号100%_。</p>',
      '<img src="' + pinned.blocks[1].url + '">']);
    await db.query("UPDATE wechat_monitor_revisions SET blocks=?,plain_text='' WHERE id=1", [pinnedBlocks]);
    const current = measure(db);
    const query = '编码找旧文';
    const { events: hits } = await activities.search(current.conn, fixture, query, { reports: true, preview: true });
    assert.deepEqual(hits.map(event => event.id), [11]);
    assert.match(hits[0].reports[0].excerpt, /编码找旧文/);
    assert.deepEqual(current.reads.map(read => read.rows), [1, 1]);
    assert.equal(current.reads[1].params.filter(value =>
      typeof value === 'string' && value.includes('编码找旧文，别名北岸会')).length, 1);
    // Verified HTML must also work for editions no longer in the local catalog.
    const noCatalog = measure(db);
    const cold = await activities.search(noCatalog.conn, ctx, query, { reports: true, preview: true });
    assert.deepEqual(cold.events, hits);
    assert.deepEqual(noCatalog.reads.map(read => read.rows), [1, 1]);
    const encodedShort = measure(db);
    const encoded = await activities.search(encodedShort.conn, ctx, '找旧', { reports: true, preview: true });
    assert.deepEqual(encoded.events.map(event => event.id), [11], 'the first character exists only as a numeric entity');
    assert.deepEqual(encodedShort.reads.map(read => read.rows), [1, 1]);
    try {
      await db.query('UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1',
        [JSON.stringify(['<p>独立段<span>落</span></p>', '<img src="' + pinned.blocks[1].url + '">'])]);
      const inline = await activities.search(db, ctx, '段落', { reports: true, preview: true });
      assert.deepEqual(inline.events.map(event => event.id), [11], 'inline markup splits the term without a numeric entity');
    } finally {
      await db.query('UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1', [pinnedBlocks]);
    }
    const miss = measure(db);
    assert.deepEqual((await activities.search(miss.conn, ctx, '从未出现在文章的关键词', { reports: true, preview: true })).events, []);
    assert.deepEqual(miss.reads.map(read => read.rows), [0, 0]);
    assert.ok(miss.reads.every(read => read.bytes === 2));
    const commonPrefix = measure(db);
    const absentQuote = '编码找旧文，别名北岸会，编号不存在于这份旧稿';
    assert.deepEqual((await activities.search(commonPrefix.conn, ctx, absentQuote, { reports: true, preview: true })).events, []);
    assert.deepEqual(commonPrefix.reads.map(read => read.rows), [0, 0]);
    console.log('300 legacy copies: one authorized manifest in two SQL statements, catalog inputs %d bytes',
      unpinned.reads[0].paramBytes);
    assert.deepEqual(await request(query), hits);
    const titled = await request('零一大讲堂 ' + query);
    assert.deepEqual(titled.map(event => event.id), [11]);
    assert.deepEqual(await request(query, true, { 'x-test-unit': '30' }), []);
    for (const preview of [false, true]) {
      const alias = await request('零一大讲堂 北岸会 100%_', preview);
      assert.deepEqual(alias.map(event => event.id), [11]);
      assert.deepEqual(await request('零一大讲堂 北岸会 100__', preview), [], 'SQL wildcard characters are literal');
      const recovered = await request(query, preview);
      assert.deepEqual(recovered.map(event => event.id), [11]);
      if (!preview) assert.equal(recovered[0].linkedCount, 1);
    }
    const [[unrepaired]] = await db.query('SELECT plain_text FROM activity_article_archives WHERE asset_id=11');
    assert.equal(unrepaired.plain_text, '');
    const detail = await (await fetch(root + '/albums/1/articles/11')).json();
    assert.match(detail.blocks[0].text, /编码找旧文/);
    // With the same pinned body searchable directly, explicit search still
    // returns the legacy shape and counts.
    const explicit = await request(query, false);
    assert.deepEqual(explicit.map(event => event.id), [11]);
    assert.equal(explicit[0].linkedCount, 1);
  }, new Map(), undefined, new Map([[ctx.scope, reports]]));
});

test('article images recheck whole-event access and return just the selected saved bytes from the archive', activityDbTest, () => sandbox(async (db, base) => {
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (10,'10:20','活动',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash)
      VALUES (8,10,'linked','其他','报道','https://fixture.invalid/report','hash')`);
  const images = Array.from({ length: 30 }, (_, index) => ({ type: 'image', url: 'https://fixture.invalid/图' + index }));
  const blocks = JSON.stringify([{ type: 'paragraph', text: '示'.repeat(160000) }, ...images]);
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (8,?,?)', [blocks, '原文']);
  const digest = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  await db.query('INSERT INTO activity_article_archive_images VALUES ?',
    [images.map(({ url }) => [8, hash(url), digest(Buffer.from(url)), Buffer.from(url)])]);
  const before = measure(db), after = measure(db);
  for (const { url } of images) {
    const legacy = await activities.articles(before.conn, ctx, 1, false, 8);
    assert.ok(legacy.archive.blocks.some(block => block.url === url));
    assert.deepEqual(await activities.articleImage(after.conn, ctx, 1, 8, hash(url)), Buffer.from(url));
  }
  assert.equal(before.reads.length, 150);
  assert.equal(after.reads.length, 30, 'authorize and fetch with one SELECT per image');
  const parallel = measure(db);
  assert.deepEqual(await Promise.all(images.slice(0, 6).map(({ url }) =>
    activities.articleImage(parallel.conn, ctx, 1, 8, hash(url)))), images.slice(0, 6).map(({ url }) => Buffer.from(url)));
  assert.equal(parallel.reads.length, 6);
  assert.ok(parallel.reads.every(({ sql }) => /NOT EXISTS[\s\S]+bound_project\.id IS NULL/.test(sql)));
  const transferred = reads => reads.reduce((sum, read) => sum + read.bytes, 0);
  assert.ok(transferred(after.reads) < 40000);
  assert.ok(transferred(before.reads) > 14000000);
  const path = base + '/api/activity-assets/albums/1/articles/8/images/' + hash(images[0].url);
  const served = await fetch(path);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), images[0].url);
  assert.equal(served.headers.get('cache-control'), 'private, no-store');
  const checkMissing = async (target, code, headers) => {
    const response = await fetch(target, { headers });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error, code);
  };
  await checkMissing(path.replace('/albums/1/', '/albums/2/'), 'ACTIVITY_NOT_FOUND');
  await checkMissing(path.replace(hash(images[0].url), 'bad-key'), 'IMAGE_NOT_FOUND');
  await checkMissing(path, 'ACTIVITY_NOT_FOUND', { 'x-test-unit': '30' });

  // An old image row is insufficient after the approved manifest changes.
  await db.query('UPDATE activity_article_archives SET blocks=? WHERE asset_id=8',
    [JSON.stringify([{ type: 'paragraph', text: '新版正文' }, ...images.slice(1)])]);
  await checkMissing(path, 'IMAGE_NOT_FOUND');
  assert.equal((await fetch(path.replace(hash(images[0].url), hash(images[1].url)))).status, 200);
  await db.query('UPDATE activity_article_archives SET blocks=? WHERE asset_id=8', [blocks]);
  await db.query('UPDATE activity_article_archive_images SET content_hash=? WHERE asset_id=8 AND image_key=?',
    ['0'.repeat(64), hash(images[0].url)]);
  await checkMissing(path, 'IMAGE_NOT_FOUND');
  await db.query('UPDATE activity_article_archive_images SET content_hash=? WHERE asset_id=8 AND image_key=?',
    [digest(Buffer.from(images[0].url)), hash(images[0].url)]);

  // The newest monitor revision may change while this approved revision remains readable.
  await db.query('UPDATE activity_assets SET article_id=1,revision_id=1 WHERE id=8');
  await db.query('UPDATE wechat_monitor_articles SET current_revision_id=NULL WHERE id=1');
  assert.equal((await fetch(path)).status, 200);
  await db.query('UPDATE activity_assets SET revision_id=2 WHERE id=8');
  await checkMissing(path, 'ACTIVITY_NOT_FOUND');
  await db.query('UPDATE activity_assets SET article_id=NULL,revision_id=NULL WHERE id=8');
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (10,4)');
  await checkMissing(path, 'ACTIVITY_NOT_FOUND');
  assert.equal((await fetch(path, { headers: { 'x-test-user': '8' } })).status, 200);
  await db.query('UPDATE activity_albums SET detached=1 WHERE event_id=10 AND project_id=4');
  assert.equal((await fetch(path)).status, 200);
  await db.query('UPDATE activity_albums SET detached=0 WHERE event_id=10 AND project_id=4');
  await db.query("INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (11,'10:20','另一本相册',8)");
  await require('../lib/queries/activity_related_albums').copyArticle(db, ctx, { id: 8, eventId: 10 }, 11);
  const [[copy]] = await db.query('SELECT id FROM activity_assets WHERE event_id=11');
  await db.query("UPDATE activity_assets SET state='excluded' WHERE id=8");
  assert.equal((await fetch(path, { headers: { 'x-test-user': '8' } })).status, 404);
  assert.deepEqual(await dao.archivedImage(db, ctx.scope, copy.id, hash(images[0].url)), Buffer.from(images[0].url));
  const [[retained]] = await db.query('SELECT COUNT(*) AS count FROM activity_article_archive_images WHERE asset_id=8');
  assert.equal(retained.count, images.length, 'excluded sources retain their recoverable reading copy');
  await db.query('DELETE FROM activity_events WHERE id=10');
  const [[purged]] = await db.query('SELECT COUNT(*) AS count FROM activity_article_archive_images WHERE asset_id=8');
  assert.equal(purged.count, 0, 'permanent deletion cascades to the original image bytes');
  assert.deepEqual(await dao.archivedImage(db, ctx.scope, copy.id, hash(images[0].url)), Buffer.from(images[0].url));
  console.log('6 parallel image lookups: %d SELECTs', parallel.reads.length);
  console.log('30 image lookups: queries %d → %d, DAO row bytes %d → %d',
    before.reads.length, after.reads.length, transferred(before.reads), transferred(after.reads));
}));

test('archive image lookup preserves legacy albums without unit bindings', activityDbTest, () => sandbox(async db => {
  const image = 'https://fixture.invalid/legacy.png';
  const bytes = Buffer.from('legacy bytes');
  const digest = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  await db.query(`UPDATE projects SET unit_id=NULL WHERE id=1;
    INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (10,'10:0','旧活动',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash)
      VALUES (8,10,'linked','其他','旧报道','https://fixture.invalid/legacy','hash');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (8,?,'');
    INSERT INTO activity_article_archive_images VALUES(8,?,?,?)`,
  [JSON.stringify([{ type: 'image', url: image }]), hash(image), digest, bytes]);
  const legacy = { scope: '10:0', workspace: { ...ctx.workspace, enabled: false, unitId: null } };
  const lookup = measure(db);
  assert.deepEqual(await activities.articleImage(lookup.conn, legacy, 1, 8, hash(image)), bytes);
  assert.equal(lookup.reads.length, 1);
  await assert.rejects(activities.articleImage(db, ctx, 1, 8, hash(image)), { code: 'ACTIVITY_NOT_FOUND' });
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (10,3)');
  await assert.rejects(activities.articleImage(db, legacy, 1, 8, hash(image)), { code: 'ACTIVITY_NOT_FOUND' });
}));

test('the material catalog omits archived content and every request rechecks event access', async () => {
  let allowed = true;
  const seeded = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1, title: '报道 ' + index, url: 'https://fixture.invalid/' + index,
    channel: '其他', publishedAt: '2026-01-01', stale: 0,
  }));
  const { conn, reads } = measure({ async query(sql, params) {
    if (sql.includes('AS bindingCount')) return [allowed
      ? [{ eventId: 10, eventName: '活动', id: 1, name: '相册', bindingCount: 1 }]
      : []];
    assert.match(sql, /a.state='linked'/);
    assert.deepEqual(params, [ctx.scope, 10]);
    return [/a\.summary/.test(sql) ? seeded.map(source => ({
      ...source, state: 'linked', summary: '原稿要点'.repeat(225),
    })) : seeded];
  } });
  const query = { sources: '1', versioned: '1' };
  const catalog = await material(conn, ctx, 10, { ...query, catalog: '1' });
  assert.deepEqual(catalog, { sources: seeded.map(source => ({ ...source, stale: false })) });
  assert.doesNotMatch(reads.at(-1).sql, /a\.summary|plain_text|\.blocks/);
  const entire = await material(conn, ctx, 10, query);
  assert.ok(entire.text.includes('原稿要点'));
  assert.deepEqual(entire.sources, catalog.sources);
  const catalogBytes = Buffer.byteLength(JSON.stringify(catalog));
  const fullBytes = Buffer.byteLength(JSON.stringify(entire));
  assert.ok(catalogBytes * 10 < fullBytes);
  console.log('100 reports: source catalog %d bytes, complete material %d bytes', catalogBytes, fullBytes);
  assert.deepEqual(reads.map(row => row.rows), [1, 100, 1, 100]);

  allowed = false;
  await assert.rejects(material(conn, ctx, 10, { ...query, catalog: '1' }), { code: 'ACTIVITY_NOT_FOUND' });
  await assert.rejects(material(conn, ctx, 10, query), { code: 'ACTIVITY_NOT_FOUND' });
  assert.deepEqual(reads.slice(-2).map(row => row.rows), [0, 0], 'revocation never reads the source or material rows');
});

test('material version confirmation keeps permissions and skips the full selected archive on a hit', activityDbTest, () => sandbox(async (db, base) => {
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (10,'10:20','活动',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1)`);
  await db.query(`INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash) VALUES ?`,
    [Array.from({ length: 400 }, (_, index) =>
      [index + 1, 10, 'linked', '其他', '报道', 'https://fixture.invalid/' + index, hash(String(index))])]);
  const original = '原'.repeat(18000);
  await db.query("INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,'[]',?)", [original]);
  const { conn, reads } = measure(db);
  const old = await material(conn, ctx, 10, { assetId: '1' });
  assert.ok(old.text.endsWith(original));
  assert.equal(old.version, undefined);
  const preview = await material(conn, ctx, 10, { assetId: '1', versioned: '1' });
  assert.deepEqual({ ...preview, version: undefined }, { ...old, version: undefined });
  const check = { assetId: '1', versioned: '1', ifVersion: preview.version };
  const confirmation = await material(conn, ctx, 10, check);
  assert.deepEqual(confirmation, { unchanged: true });
  assert.deepEqual(reads.map(read => read.rows), [1, 1, 1, 1, 1, 1]);
  assert.match(reads.at(-1).sql, /SHA2/);
  assert.ok(reads.at(-1).bytes < 1024);
  console.log('material confirmation JSON bytes: legacy %d, conditional %d',
    Buffer.byteLength(JSON.stringify(old)), Buffer.byteLength(JSON.stringify(confirmation)));
  const form = { sourceMaterial: original.slice(0, 12) + '\n\n' + preview.url,
    activitySources: [{ eventId: 10, assetId: 1, url: preview.url }] };
  const evidence = await evidenceFor(db, ctx, selectedSources(form), []);
  assert.equal(evidence.mode, 'selected');
  assert.equal(evidence.reports[0].text, original, 'a short excerpt still verifies against the approved full source');
  const endpoint = base + '/api/activity-assets/events/10/material?';
  await db.query("UPDATE activity_article_archives SET plain_text='核对后正文' WHERE asset_id=1");
  const latest = await (await fetch(endpoint + new URLSearchParams(check))).json();
  assert.ok(latest.text.endsWith('核对后正文'));
  assert.notEqual(latest.version, preview.version);
  const summaries = await material(conn, ctx, 10, { sources: '1', versioned: '1' });
  assert.equal(summaries.sources.length, 400);
  assert.deepEqual(await material(conn, ctx, 10, { sources: '1', versioned: '1', ifVersion: summaries.version }),
    { unchanged: true });
  await db.query("UPDATE activity_assets SET state='excluded' WHERE id=1");
  assert.equal((await fetch(endpoint + new URLSearchParams(check))).status, 404);
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (10,4)');
  assert.equal((await fetch(endpoint + 'sources=1&versioned=1&ifVersion=' + summaries.version)).status, 404);
}));

test('album report preview scopes before ranking and preserves all-binding visibility', activityDbTest, () => sandbox(async (db, base) => {
  const ids = Array.from({ length: 28 }, (_, i) => i + 1);
  await db.query('INSERT INTO activity_events(id,scope_key,name,created_by) VALUES ?',
    [ids.map(id => [id, '10:20', '学生社团节 ' + id, 7])]);
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES ?',
    [ids.map(id => [id, 1]).concat([[1, 2], [2, 2], [2, 4], [3, 2]])]);
  await db.query('UPDATE activity_albums SET detached=1 WHERE event_id=3 AND project_id=2');
  await db.query(`INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash,published_at)
    VALUES ?`, [ids.map(id => [id, id, 'linked', '其他', '社团报道', 'https://fixture.invalid/' + id, hash(String(id)), '2026-01-01'])]);
  const search = base + '/api/activity-assets/search?q=' + encodeURIComponent('社团报道');
  assert.equal((await (await fetch(search + '&preview=1')).json()).events.length, 24);
  const local = search + '&preview=1&projectId=2';
  const response = await fetch(local);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.events.map(event => event.id), [1]);
  assert.deepEqual(result.events[0].albums.map(album => Number(album.projectId)), [2]);
  assert.deepEqual(result.events[0].reports.map(report => report.id), [1]);
  assert.equal((await fetch(local, { headers: { 'x-test-denied': '1' } })).status, 403);
  assert.equal((await fetch(local, { headers: { 'x-test-unit': '30' } })).status, 404);
  assert.equal((await fetch(search + '&preview=1&projectId=no')).status, 400);
  assert.equal((await fetch(search + '&projectId=2')).status, 400);
}));
