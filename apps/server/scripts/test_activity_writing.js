const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { forPhotos, material, archivedSources } = require('../lib/activity_writing');
const { loadArchives } = require('../lib/activity_article_archive');
const { forReader } = require('../lib/activity_article_content');
const { hash } = require('../lib/wechat_monitor_content');
const { loadActivityEvidence, selectedSources } = require('../lib/news_activity_evidence');
const activities = require('../lib/activity_assets');

const ctx = { scope: '10:20', workspace: { enabled: true, orgId: 10, unitId: 20, role: 'manager', userId: 7 } };

test('only explicit source IDs with an intact source link can select a report', () => {
  const ref = { eventId: 1, assetId: 12, url: 'https://example.org/b' };
  const sourceMaterial = '要点\n' + ref.url + '\n其他材料';
  const raws = [null, { ...ref, assetId: [12] }, { ...ref, eventId: -1 }, ref, { ...ref, text: '伪造' }];
  assert.deepEqual(selectedSources({ sourceMaterial, activitySources: raws }), [ref]);
  assert.deepEqual(selectedSources({ sourceMaterial: ref.url + '/other', activitySources: raws }), []);
  assert.deepEqual(selectedSources({ sourceMaterial, monitorReferences: [ref] }), []);
});

test('invalid selectors fail before querying or falling back to all reports', async () => {
  for (const value of ['', undefined, ['1'], '1,,2', '1,0', '1.2', '9007199254740992', Array(31).fill(1).join(',')]) {
    await assert.rejects(forPhotos(null, ctx, value), { status: 400 });
  }
  for (const assetId of ['', ['1'], '1,2', '-1']) {
    await assert.rejects(material(null, ctx, 1, { assetId }), { status: 400 });
  }
});

test('photo matches require a live binding, full album access and linked material', async () => {
  const db = { async query(sql) {
    if (sql.includes('FROM photos')) return [[{ photoId: 34, projectId: 1, sectionId: 11 }]];
    if (sql.includes('AS eventId')) {
      const row = { id: 1, bindingCount: 1, sectionId: null };
      return [[
        { ...row, eventId: 1 },
        { ...row, eventId: 2, sectionId: 11, sectionName: '专场' },
        { ...row, eventId: 3, sectionId: 11, sectionName: null },
        { ...row, eventId: 4, sectionId: 12, sectionName: '其他' },
        { ...row, eventId: 5, bindingCount: 2 },
        { ...row, eventId: 6 },
      ]];
    }
    if (sql.includes('COUNT(*) AS n')) return [[1, 2, 3, 4, 5].map(event_id => ({ event_id, n: 2 }))];
    assert.fail(sql);
  } };
  const { events } = await forPhotos(db, ctx, '34,35');
  assert.deepEqual(events.map(e => e.id), [1, 2]);
});

test('automatic selection requires one authorized event covering every selected photo', async () => {
  const bindings = [
    { eventId: 1, id: 1, bindingCount: 1, sectionId: null },
    { eventId: 2, id: 1, bindingCount: 1, sectionId: 11, sectionName: '专场' },
    { eventId: 3, id: 1, bindingCount: 2, sectionId: null }, // Other album is inaccessible.
    { eventId: 4, id: 1, bindingCount: 1, sectionId: null }, // No confirmed reports.
    { eventId: 5, id: 2, bindingCount: 1, sectionId: null },
  ];
  const photos = new Map([
    [34, { projectId: 1, sectionId: 11 }],
    [35, { projectId: 1, sectionId: 12 }],
    [36, { projectId: 2, sectionId: null }],
  ]);
  const db = { async query(sql, params) {
    if (sql.includes('FROM photos')) return [params[0].filter(photoId => photos.has(photoId)).map(photoId => ({ photoId, ...photos.get(photoId) }))];
    if (sql.includes('AS eventId')) return [bindings.filter(binding => params.at(-1).includes(binding.id))];
    if (sql.includes('COUNT(*) AS n')) return [params.at(-1).filter(id => id !== 4).map(event_id => ({ event_id, n: 1 }))];
    assert.fail(sql);
  } };
  const match = photoIds => forPhotos(db, ctx, photoIds, { requireAll: true });
  assert.deepEqual((await match('34,35')).events.map(event => event.id), [1]);
  assert.deepEqual(await match('34'), { events: [], ambiguous: true });
  assert.deepEqual(await match('35,36'), { events: [], ambiguous: true });
  assert.deepEqual(await match('34,37'), { events: [] });
  assert.deepEqual((await forPhotos(db, ctx, '34,35')).events.map(event => event.id), [1, 2]);
});

test('图片说明保留在阅读器原位，不写入原文，真实图注和段落仍按顺序取用', async () => {
  const image = { type: 'image', url: 'https://mmbiz.qpic.cn/album/a/640', alt: '替代说明' };
  const caption = { type: 'caption', text: '现场图注' };
  const paragraph = { type: 'paragraph', text: '采访正文' };
  for (const [blocks, expected] of [[[image], ''], [[image, caption, paragraph, image], '现场图注\n采访正文']]) {
    let stored;
    const article = { id: 8, url: 'https://mp.weixin.qq.com/s/mock' };
    const db = { async query(sql, params) {
      if (sql.startsWith('SELECT')) return [[{ id: article.id }]];
      assert.match(sql, /^INSERT INTO activity_article_archives/);
      stored = params;
      return [{}];
    } };
    await loadArchives(db, ctx, [article], { approvedReport: { url: article.url, blocks } });
    assert.deepEqual(JSON.parse(stored[0]), blocks);
    assert.equal(stored[1], expected);
    const reader = forReader(article.archive);
    assert.deepEqual(reader.blocks.map(block => block.alt || block.text), blocks.map(block => block.alt || block.text));
  }
});

test('旧稿取材和事实核对都排除图片说明，保留独立正文和锁定版本', async () => {
  const image = { type: 'image', url: 'https://mmbiz.qpic.cn/album/a/640', alt: '师生合影' };
  const rows = [
    { archiveText: '师生合影\n师生合影', blocks: [image, image] },
    { archiveText: '报道正文\n师生合影\n真实图注', blocks: [{ type: 'paragraph', text: '报道正文' }, image,
      { type: 'caption', text: '真实图注' }] },
    { archiveText: '编辑核对后的正文', blocks: [image] },
    { archiveText: '师生合影', blocks: [image], revisionText: '锁定版本正文' },
  ].map((row, i) => ({ ...row, id: i + 1, assetId: i + 1, state: 'linked', title: '校园新闻',
    url: 'https://mp.weixin.qq.com/s/item' + i, channel: '公众号', summary: '已确认摘要', partial: 0 }));
  let checks = 0;
  const db = { async query(sql, params) {
    if (sql.includes('AS eventId')) return [[{ eventId: 1, eventName: '活动', id: 1, bindingCount: 1 }]];
    if (sql.includes('AS altBlocks')) {
      checks++;
      assert.match(sql, /e.scope_key=\? AND e.id=\? AND a.state='linked'/);
      assert.deepEqual(params.slice(0, 2), [ctx.scope, 1]);
      return [rows.filter(row => params.at(-1).includes(row.id)).map(row =>
        ({ assetId: row.id, altBlocks: row.id % 2 ? JSON.stringify(row.blocks) : row.blocks }))];
    }
    const ids = params.at(-1);
    return [rows.filter(row => [ids].flat().includes(row.id)).map(({ blocks, ...row }) =>
      sql.includes('AS archiveText') ? row : { ...row, archiveDigest: hash(row.archiveText), revisionDigest: null })];
  } };
  const sources = await archivedSources(db, ctx, 1, [1, 2, 3, 4]);
  assert.equal(checks, 1);
  assert.equal(sources.get(1).hasOriginal, false);
  assert.equal(sources.get(2).original, '报道正文\n真实图注');
  assert.equal(sources.get(3).original, '编辑核对后的正文');
  assert.equal(sources.get(4).original, '锁定版本正文');
  const selection = { assetId: '1', versioned: '1' };
  const preview = await material(db, ctx, 1, selection);
  assert.equal(preview.hasOriginal, false);
  assert.match(preview.text, /已确认摘要/);
  assert.doesNotMatch(preview.text, /存档原文|师生合影/);
  assert.deepEqual(await material(db, ctx, 1, { ...selection, ifVersion: preview.version }), { unchanged: true });
  const mixed = await material(db, ctx, 1, { assetId: '2' });
  assert.ok(mixed.hasOriginal && mixed.text.endsWith('报道正文\n真实图注'));
});

test('writing uses the full approved archive and preserves the original notes', async () => {
  const original = '报道正文'.repeat(6000) + '末段';
  const article = { id: 8, state: 'linked', title: '旧标题', channel: '公众号', url: 'https://example.org/a',
    summary: '要点', publishedAt: null, stale: true };
  const db = { async query(sql, params) {
    if (sql.includes('AS eventId')) return [[{ eventId: 1, eventName: '活动', id: 1, bindingCount: 1 }]];
    if (sql.includes('AS archiveText')) {
      assert.match(sql, /a.state='linked'.*a.id=\?/);
      return [params.at(-1) === 8 ? [{ ...article, archiveText: original, partial: 1, revisionText: '其他版本' }] : []];
    }
    if (sql.includes('AS stale')) return [sql.includes("a.state='linked'") ? [article]
      : [article, { ...article, id: 9, state: 'pending', title: '待确认' }]];
    assert.fail(sql);
  } };
  const notes = await material(db, ctx, 1, {});
  const { state, summary, ...source } = article;
  assert.deepEqual(await material(db, ctx, 1, { sources: '1' }), { ...notes, sources: [source] });
  const result = await material(db, ctx, 1, { assetId: '8' });
  assert.ok(result.text.startsWith(notes.text) && result.text.endsWith(original));
  assert.match(result.text, /确认时的版本/);
  assert.doesNotMatch(result.text, /待确认|其他版本/);
  assert.ok(result.hasOriginal && result.partial && result.stale);
  await assert.rejects(material(db, ctx, 1, { assetId: '9' }), { status: 404 });
});

test('manual photo lookup ranks coverage and names only authorized matches across albums', activityDbTest, () => sandbox(async (db, base) => {
  await addPhotoFields(db);
  await db.query(`ALTER TABLE photos ADD COLUMN photographer_id INT DEFAULT 7, ADD COLUMN original_filename VARCHAR(512);
    INSERT INTO photos(id,project_id,timeline_section_id,photographer_id,original_filename) VALUES
      (34,1,11,7,'开场.JPG'),(35,1,12,7,'圆桌.JPG'),(36,2,21,7,NULL),(37,2,21,8,'他人.JPG'),
      (38,3,NULL,7,'跨组.JPG'),(39,4,NULL,8,'限阅.JPG'),(40,5,NULL,7,'跨组织.JPG');
    UPDATE photos SET unit_id=30 WHERE id=38;
    UPDATE photos SET organization_id=11 WHERE id=40;
    INSERT INTO activity_events(id,scope_key,name,event_date,created_by) VALUES
      (21,'10:20','跨册开幕','2026-03-01',7),(22,'10:20','圆桌','2026-03-02',7),
      (23,'10:20','含受限册的活动','2026-03-03',7),(24,'10:30','跨组活动','2026-03-04',7),
      (25,'10:20','旧关联','2026-03-05',7),(26,'10:20','无确认报道','2026-03-06',7);
    INSERT INTO activity_albums(event_id,project_id,section_id,detached) VALUES
      (21,1,11,0),(21,2,21,0),(22,1,12,0),(23,1,NULL,0),(23,4,NULL,0),(24,3,NULL,0),
      (25,1,11,1),(26,1,NULL,0);
    INSERT INTO activity_assets(event_id,state,channel,title,source_url,url_hash)
      SELECT id,IF(id=26,'pending','linked'),'其他',name,'https://fixture.invalid/report','a' FROM activity_events;`);
  async function lookup(ids, headers, status = 200) {
    const response = await fetch(base + '/api/activity-assets/events?photoIds=' + ids, { headers });
    assert.equal(response.status, status);
    return status === 200 ? response.json() : null;
  }
  const { events, photos } = await lookup('36,35,34,34,38,39,40');
  assert.deepEqual(events.map(event => [event.id, event.matchedPhotoIds]), [[21, [36, 34]], [22, [35]]]);
  assert.deepEqual(photos, [
    { photoId: 36, projectId: 2, originalFilename: null },
    { photoId: 35, projectId: 1, originalFilename: '圆桌.JPG' },
    { photoId: 34, projectId: 1, originalFilename: '开场.JPG' },
  ]);
  assert.ok(events.every(event => event.albums.every(album => album.projectId <= 2)));
  const own = await lookup('34,36,37', { 'x-test-own': '1' });
  assert.deepEqual(own.events.map(event => event.matchedPhotoIds), [[34, 36]]);
  assert.deepEqual(own.photos.map(photo => photo.photoId), [34, 36]);
  const otherUnit = await lookup('34,38', { 'x-test-unit': '30' });
  assert.deepEqual(otherUnit.events.map(event => [event.id, event.matchedPhotoIds]), [[24, [38]]]);
  assert.deepEqual(otherUnit.photos.map(photo => photo.photoId), [38]);
  await lookup('34', { 'x-test-denied': '1' }, 403);

  await db.query('DELETE FROM project_timeline_sections WHERE id=11');
  const afterSectionDeleted = await lookup('34,35,36');
  assert.deepEqual(afterSectionDeleted.events.map(event => [event.id, event.matchedPhotoIds]), [[22, [35]], [21, [36]]]);
  assert.deepEqual(afterSectionDeleted.photos.map(photo => photo.photoId), [35, 36]);

  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=2');
  const afterRevocation = await lookup('34,35,36');
  assert.deepEqual(afterRevocation.events.map(event => [event.id, event.matchedPhotoIds]), [[22, [35]]]);
  assert.deepEqual(afterRevocation.photos.map(photo => photo.photoId), [35]);
}));

test('photo scope, confirmed sources and pinned revisions in isolated MySQL', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  await db.query(`ALTER TABLE photos ADD COLUMN photographer_id INT DEFAULT 7, ADD COLUMN original_filename VARCHAR(512);
    INSERT INTO photos(id,project_id,timeline_section_id,photographer_id) VALUES
      (34,1,11,7),(35,1,12,8),(36,2,NULL,7),(37,1,11,7),(38,1,11,7),(39,1,11,7);
    UPDATE photos SET unit_id=30 WHERE id=37;
    UPDATE photos SET organization_id=11 WHERE id=38;
    UPDATE photos SET type='video' WHERE id=39;
    INSERT INTO activity_events(id,scope_key,name,created_by) VALUES
      (1,'10:20','专场',7),(2,'10:20','整册',7),(3,'10:20','受限',7),
      (4,'10:20','空活动',7),(5,'10:30','跨空间',7),(6,'10:20','移除',7);
    INSERT INTO activity_albums(event_id,project_id,section_id,detached) VALUES
      (1,1,11,0),(2,1,NULL,0),(3,1,NULL,0),(3,4,NULL,0),(4,1,NULL,0),
      (5,1,NULL,0),(6,1,NULL,1),(6,2,NULL,0);
    INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state,summary) VALUES
      (11,1,'公众号','首篇','https://mp.weixin.qq.com/s/demo-1','1','linked','首篇摘要'),
      (12,1,'其他','次篇','https://example.org/b','2','linked','次篇摘要'),
      (13,1,'其他','候选','https://example.org/c','3','pending',''),
      (14,1,'其他','撤回','https://example.org/d','4','excluded','');
    INSERT INTO activity_assets(event_id,channel,title,source_url,url_hash,state)
      SELECT id,'其他',name,'https://example.org','1','linked' FROM activity_events WHERE id IN (2,3,5,6);
    UPDATE activity_assets SET article_id=1,revision_id=1 WHERE id=11;
    INSERT INTO wechat_monitor_revisions(id,article_id,content_hash,blocks,plain_text,style_blocks,visual_features,metadata)
      VALUES (3,1,'3','[]','更新后的内容','[]','{}','{}');
    UPDATE wechat_monitor_articles SET current_revision_id=3 WHERE id=1;`);
  const ids = async (photos, workspace = ctx.workspace) =>
    (await forPhotos(db, { ...ctx, workspace }, photos)).events.map(e => e.id);
  assert.deepEqual(await ids('34,35'), [2, 1]);
  assert.deepEqual(await ids('35'), [2]);
  assert.deepEqual(await ids('35', { ...ctx.workspace, ownPhotosOnly: true }), []);
  assert.deepEqual(await ids('36'), [6]);
  assert.deepEqual(await ids('37,38,39'), []);
  const evidence = (form, photos = [], batch) => loadActivityEvidence(db, ctx, form, photos, batch);
  const form = { sourceMaterial: '首篇要点\nhttps://mp.weixin.qq.com/s/demo-1',
    activitySources: [{ eventId: 1, assetId: 11, url: 'https://mp.weixin.qq.com/s/demo-1' }] };
  const noted = await evidence(form, [34, 36]);
  assert.equal(noted.mode, 'selected');
  assert.equal(noted.reports.length, 1);
  assert.match(noted.reports[0].text, /财务实务/);
  assert.ok(noted.reports[0].stale);
  assert.doesNotMatch(noted.reports[0].text, /更新后的内容/);
  assert.equal((await evidence(form, [], { unit_id: 30 })).status, 'unavailable');
  assert.equal((await evidence({}, [34])).status, 'ambiguous');
  assert.equal((await evidence({}, [35, 36])).status, 'ambiguous');
  assert.equal(await evidence({}, [35, 38]), null);
  assert.equal(await evidence({}, [37, 38, 39]), null);
  const other = { eventId: 2, assetId: 15, url: 'https://example.org' };
  assert.equal((await evidence({ sourceMaterial: form.sourceMaterial + '\n' + other.url,
    activitySources: [...form.activitySources, other] })).status, 'ambiguous');
  for (const [assetId, url] of [[12, 'https://wrong.test'], [13, 'https://example.org/c'], [14, 'https://example.org/d']]) {
    const ref = { assetId, url, eventId: 1 };
    assert.deepEqual((await evidence({ sourceMaterial: url, activitySources: [ref] })).reports, []);
  }
  await db.query("UPDATE activity_assets SET summary='整册现场记录' WHERE event_id=2");
  for (const photos of [[35], [34, 35]]) {
    const inferred = await evidence({}, photos);
    assert.equal(inferred.mode, 'photos');
    assert.deepEqual(inferred.reports.map(r => [r.eventId, r.text, r.summaryOnly]), [[2, '整册现场记录', true]]);
  }
  await db.query('DELETE FROM project_timeline_sections WHERE id=11');
  assert.deepEqual(await ids('34'), [2]);

  const all = await material(db, ctx, 1, { sources: '1' });
  assert.equal(all.text, (await activities.material(db, ctx, 1)).text);
  assert.deepEqual(all.sources.map(s => s.id), [12, 11]);
  assert.doesNotMatch(all.text, /候选|撤回/);
  const single = assetId => material(db, ctx, 1, { assetId });
  const first = await single('11');
  assert.ok(first.hasOriginal && first.stale);
  assert.match(first.text, /财务实务/);
  assert.doesNotMatch(first.text, /更新后的内容|次篇/);
  const second = await single('12');
  assert.equal(second.hasOriginal, false);
  assert.match(second.text, /次篇摘要/);
  for (const assetId of ['13', '14']) await assert.rejects(single(assetId), { status: 404 });
  for (const eventId of [2, 3, 5]) {
    await assert.rejects(material(db, ctx, eventId, { assetId: '11' }), { status: 404 });
  }
  await db.query("INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial) VALUES (11,'[]','已存档正文',1)");
  const archived = await single('11');
  assert.ok(archived.partial);
  assert.match(archived.text, /已存档正文/);
  assert.doesNotMatch(archived.text, /财务实务/);

  const extra = Array.from({ length: 7 }, (_, index) => ({
    eventId: 1, assetId: 30 + index, url: `https://example.org/extra-${index}`,
  }));
  const evidenceWith = refs => evidence({ sourceMaterial: refs.map(ref => ref.url).join('\n'), activitySources: refs });
  assert.deepEqual(await evidenceWith([...form.activitySources, ...extra, other]), { status: 'source_changed', reports: [] },
    '不存在的引用不能被跨场次状态掩盖');
  await db.query(`INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state,summary) VALUES ?`,
    [extra.map(({ assetId, eventId, url }) => [assetId, eventId, '其他', `报道 ${assetId}`, url, String(assetId), 'linked', '核实摘要'])]);
  const last = extra.at(-1);
  await db.query("INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial) VALUES (?,'[]','确认的尾篇正文',0)", [last.assetId]);
  const { version } = await material(db, ctx, 1, { assetId: String(last.assetId), versioned: '1' });
  assert.match(version, /^[a-f0-9]{64}$/);
  const sameEvent = [...form.activitySources, ...extra.slice(0, -1), { ...last, version }];
  const capped = await evidenceWith(sameEvent);
  assert.equal(capped.status, 'available');
  assert.equal(capped.incomplete, true);
  assert.deepEqual(capped.reports.map(report => report.assetId), [11, 30, 31, 32, 33, 34]);
  const mixed = [...sameEvent, other];
  assert.deepEqual(await evidenceWith(mixed), { status: 'ambiguous', reports: [] }, '跨场次判断须覆盖第六篇之后的来源');

  await db.query("UPDATE activity_article_archives SET plain_text='已更新的尾篇正文' WHERE asset_id=?", [last.assetId]);
  for (const refs of [sameEvent, mixed]) {
    assert.deepEqual(await evidenceWith(refs), { status: 'source_changed', reports: [] }, '第六篇之后的版本变化仍须阻断核对');
  }
}));

test('material recovers only the approved legacy revision and revalidates it on confirmation', activityDbTest, () => sandbox(async (db, base) => {
  const url = 'https://mp.weixin.qq.com/s/demo-1';
  const image = 'https://mmbiz.qpic.cn/album/640?wx_fmt=jpeg';
  const oldText = '旧版原文锚点', currentText = '同链接新版本锚点';
  const html = text => JSON.stringify(['<p>' + text + '</p>', '<img src="' + image + '">']);
  const manifest = JSON.stringify([{ type: 'image', url: image }]);
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES
      (10,'10:20','旧活动',7),(20,'10:20','新活动',7),(30,'10:20','待核对活动',7),(40,'10:20','来源不一致活动',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1),(20,2),(30,1),(40,1);
    INSERT INTO activity_assets (id,event_id,state,channel,title,source_url,url_hash,article_id,revision_id)
      VALUES (51,10,'linked','公众号','同标题',?,'a',1,1),
      (52,20,'linked','公众号','同标题',?,'a',1,3),
      (53,30,'pending','公众号','同标题',?,'a',1,1),
      (54,40,'linked','公众号','来源不一致','https://mp.weixin.qq.com/s/different-link','b',1,1);
    UPDATE wechat_monitor_revisions SET blocks=?,plain_text='' WHERE id=1;
    INSERT INTO wechat_monitor_revisions (id,article_id,content_hash,blocks,plain_text,style_blocks,visual_features,metadata)
      VALUES (3,1,'3',?,'','[]','{}','{}');
    UPDATE wechat_monitor_articles SET current_revision_id=3 WHERE id=1;`,
  [url, url, url, html(oldText), html(currentText)]);
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?',
    [[51, 52, 53, 54].map(id => [id, manifest, ''])]);
  const root = base + '/api/activity-assets';
  const match = await fetch(root + '/search?' + new URLSearchParams({ preview: '1', q: oldText }));
  assert.deepEqual((await match.json()).events.map(event => event.reports[0].id), [51]);

  const endpoint = (eventId, assetId, ifVersion) => root + '/events/' + eventId + '/material?' +
    new URLSearchParams({ assetId, versioned: '1', ...(ifVersion && { ifVersion }) });
  const request = async (eventId, assetId, version) => {
    const response = await fetch(endpoint(eventId, assetId, version));
    assert.equal(response.status, 200);
    return response.json();
  };
  const [old, current] = await Promise.all([request(10, 51), request(20, 52)]);
  assert.equal(old.hasOriginal, true);
  assert.equal(current.hasOriginal, true);
  assert.ok(old.text.endsWith(oldText));
  assert.ok(current.text.endsWith(currentText));
  assert.notEqual(old.version, current.version);
  assert.deepEqual(await request(10, 51, old.version), { unchanged: true });
  assert.equal((await request(40, 54)).hasOriginal, false);
  assert.equal((await fetch(endpoint(30, 53))).status, 404);
  assert.equal((await fetch(endpoint(20, 51))).status, 404);
  assert.deepEqual((await db.query('SELECT DISTINCT plain_text FROM activity_article_archives'))[0], [{ plain_text: '' }]);

  // Changing the pinned data in the fixture must invalidate the handoff digest.
  await db.query('UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1', [html('夹具变更的旧版正文')]);
  const changed = await request(10, 51, old.version);
  assert.notEqual(changed.version, old.version);
  assert.ok(changed.text.endsWith('夹具变更的旧版正文'));
  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=1');
  assert.equal((await fetch(endpoint(10, 51, changed.version))).status, 404);
  assert.equal((await fetch(endpoint(20, 52, current.version))).status, 200);
}));
