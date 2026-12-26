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
    reads.push({ sql, rows: result[0].length, bytes: Buffer.byteLength(JSON.stringify(result[0])),
      paramBytes: Buffer.byteLength(JSON.stringify(params ?? [])) });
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
    const body = index === 0 || index === 59 ? '旧闻补救线索，详情含图。' : '常规归档内容';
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

    const query = '旧闻补救线索';
    const old = measure(db), current = measure(db);
    const previous = await dao.legacyReportCandidates(old.conn, fixture, query, [...reports.keys()]);
    const { events } = await activities.search(current.conn, fixture, query, { reports: true, preview: true });
    assert.equal(previous.length, 295, 'old catalog membership loaded every visible legacy archive');
    assert.deepEqual(events.map(event => event.id), [250, 190, 130, 70]);
    assert.ok(events.every(event => event.reports[0].excerpt.includes(query)));
    assert.deepEqual(current.reads.map(read => read.rows), [4, 4]);
    assert.ok(current.reads[0].bytes * 50 < old.reads[0].bytes);
    const queryBytes = ({ bytes, paramBytes }) => bytes + paramBytes;
    assert.ok(queryBytes(current.reads[0]) * 10 < queryBytes(old.reads[0]));
    console.log('300 legacy copies: hydrated rows %d → %d, legacy SQL params and results bytes %d → %d',
      old.reads[0].rows, current.reads[0].rows, queryBytes(old.reads[0]), queryBytes(current.reads[0]));

    const root = base + '/api/activity-assets';
    const params = new URLSearchParams({ q: query });
    const explicit = await (await fetch(root + '/search?' + params)).json();
    assert.deepEqual(explicit.events.map(event => event.id), events.map(event => event.id));
    assert.ok(explicit.events.every(event => event.linkedCount === 1));
    const miss = measure(db);
    assert.deepEqual(await activities.search(miss.conn, fixture, '并不存在的检索词', { reports: true, preview: true }), { events: [] });
    assert.deepEqual(miss.reads.map(read => read.rows), [0, 0]);
    const preview = await (await fetch(root + '/search?preview=1&' + params)).json();
    assert.deepEqual(preview.events, events);
    const mixed = await (await fetch(root + '/search?preview=1&q=' + encodeURIComponent('归档活动 70 ' + query))).json();
    assert.deepEqual(mixed.events.map(event => event.id), [70]);
    const foreign = await (await fetch(root + '/search?preview=1&' + params, { headers: { 'x-test-unit': '30' } })).json();
    assert.deepEqual(foreign.events, []);
    const [[unrepaired]] = await db.query('SELECT plain_text FROM activity_article_archives WHERE asset_id=70');
    assert.equal(unrepaired.plain_text, '');
    const detail = await (await fetch(root + '/albums/1/articles/70')).json();
    assert.match(detail.blocks[0].text, /旧闻补救线索/);

    // A pinned legacy revision can supply text even when the catalog contains
    // no hit and the raw HTML contains an encoded form of the search term.
    const pinned = catalog[1];
    await db.query('UPDATE activity_assets SET article_id=1,revision_id=1 WHERE id=11');
    await db.query('UPDATE wechat_monitor_articles SET source_url=? WHERE id=1', [pinned.url]);
    await db.query("UPDATE wechat_monitor_revisions SET blocks=?,plain_text='' WHERE id=1",
      [JSON.stringify(['<p>编码&#25214;旧文</p>', '<img src="' + pinned.blocks[1].url + '">'])]);
    const encoded = encodeURIComponent('编码找旧文');
    const pinnedPreview = await (await fetch(root + '/search?preview=1&q=' + encoded)).json();
    assert.deepEqual(pinnedPreview.events.map(event => event.id), [11]);
    assert.match(pinnedPreview.events[0].reports[0].excerpt, /编码找旧文/);
  }, new Map(), undefined, new Map([[ctx.scope, reports]]));
});

test('article images recheck whole-event access and return just the selected URL from the archive', activityDbTest, () => sandbox(async (db, base) => {
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (10,'10:20','活动',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash)
      VALUES (8,10,'linked','其他','报道','https://fixture.invalid/report','hash')`);
  const images = Array.from({ length: 30 }, (_, index) => ({ type: 'image', url: 'https://fixture.invalid/图' + index }));
  const blocks = JSON.stringify([{ type: 'paragraph', text: '示'.repeat(160000) }, ...images]);
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (8,?,?)', [blocks, '原文']);
  const before = measure(db), after = measure(db);
  for (const { url } of images) {
    const legacy = await activities.articles(before.conn, ctx, 1, false, 8);
    assert.ok(legacy.archive.blocks.some(block => block.url === url));
    assert.equal(await activities.articleImage(after.conn, ctx, 1, 8, hash(url)), url);
  }
  assert.equal(before.reads.length, 150);
  assert.equal(after.reads.length, 120);
  const transferred = reads => reads.reduce((sum, read) => sum + read.bytes, 0);
  assert.ok(transferred(after.reads) < 40000);
  assert.ok(transferred(before.reads) > 14000000);
  const path = base + '/api/activity-assets/albums/1/articles/8/images/' + hash(images[0].url);
  const served = await fetch(path);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), images[0].url);
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (10,4)');
  assert.equal((await fetch(path)).status, 404);
  assert.equal((await fetch(path, { headers: { 'x-test-user': '8' } })).status, 200);
  console.log('30 image lookups: queries %d → %d, DAO row bytes %d → %d',
    before.reads.length, after.reads.length, transferred(before.reads), transferred(after.reads));
}, new Map(), undefined, new Map(), async (_scope, url) => Buffer.from(url)));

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
