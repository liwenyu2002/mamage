const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const { hash } = require('../lib/wechat_monitor_content');

test('search preserves independently approved copies with the same title and URL', activityDbTest, () => sandbox(async (db, base) => {
  const title = '同一标题';
  const url = 'https://fixture.invalid/shared-report';
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES
      (10,'10:20','主册活动',7),(20,'10:20','分册活动',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1),(20,2);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash,published_at)
      VALUES (101,10,'linked','其他',?,?,?,'2026-03-01'),(102,20,'linked','其他',?,?,?,'2026-03-01')`,
  [title, url, hash(url), title, url, hash(url)]);
  const bodies = ['主册确认正文。主册分册联查。', '分册确认正文。主册分册联查。'];
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?',
    [bodies.map((text, index) => [101 + index, JSON.stringify([{ type: 'paragraph', text }]), text])]);

  const root = base + '/api/activity-assets';
  const preview = query => root + '/search?' + new URLSearchParams({ q: query, preview: '1' });
  for (const query of [title, url, '主册', '分册']) {
    const { events } = await (await fetch(preview(query))).json();
    assert.deepEqual(events.map(event => [event.id, event.albums[0].projectId, event.reports[0].id]),
      [[20, 2, 102], [10, 1, 101]]);
  }
  for (const [index, body] of bodies.entries()) {
    const projectId = index + 1, assetId = 101 + index, eventId = projectId * 10;
    const otherAssetId = 102 - index;
    const reader = await (await fetch(root + `/albums/${projectId}/articles/${assetId}`)).json();
    assert.equal(reader.blocks[0].text, body);
    const material = await (await fetch(root + `/events/${eventId}/material?assetId=${assetId}`)).json();
    assert.ok(material.text.endsWith(body));
    assert.equal((await fetch(root + `/albums/${projectId}/articles/${otherAssetId}`)).status, 404);
    assert.equal((await fetch(root + `/events/${eventId}/material?assetId=${otherAssetId}`)).status, 404);
  }

  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (20,4)');
  const { events } = await (await fetch(preview(title))).json();
  assert.deepEqual(events.map(event => event.reports[0].id), [101], 'partial album access must hide the whole edition');
}));

test('album names combine with report keywords only through live, authorized bindings', activityDbTest, () => sandbox(async (db, base) => {
  await db.query(`UPDATE projects SET name=CASE id WHEN 1 THEN '青峦图集' WHEN 2 THEN '北岭图集'
      WHEN 3 THEN '跨组图集' WHEN 4 THEN '私有图集' ELSE name END;
    INSERT INTO activity_events(id,scope_key,name,created_by) VALUES
      (10,'10:20','同名研讨',7),(20,'10:20','同名研讨',7),(30,'10:30','同名研讨',7);
    INSERT INTO activity_albums(event_id,project_id,detached) VALUES
      (10,1,0),(10,4,1),(20,2,0),(30,3,0);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash) VALUES
      (41,10,'linked','其他','同名稿','https://fixture.invalid/first','a'),
      (42,20,'linked','其他','同名稿','https://fixture.invalid/second','a'),
      (43,10,'pending','其他','待核准','https://fixture.invalid/draft','b'),
      (44,30,'linked','其他','同名稿','https://fixture.invalid/outside','a');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES
      (41,'[]','林岚说明海潮关键词'),(42,'[]','另一场同名活动'),(43,'[]','候审专属原文'),
      (44,'[]','林岚说明海潮关键词')`);
  const root = base + '/api/activity-assets/search?';
  for (const preview of [false, true]) {
    const search = async (q) => {
      const res = await fetch(root + new URLSearchParams({ q, ...(preview && { preview: '1' }) }));
      assert.equal(res.status, 200);
      return (await res.json()).events;
    };
    const [hit] = await search('青峦图集 林岚 海潮关键词');
    assert.equal(hit.id, 10);
    assert.deepEqual(hit.albums.map(album => album.projectId), [1]);
    assert.deepEqual(hit.reports.map(report => report.url), ['https://fixture.invalid/first']);
    for (const q of ['北岭图集 林岚 海潮关键词', '私有图集 林岚 海潮关键词',
      '跨组图集 林岚 海潮关键词', '青峦图集 候审专属原文']) assert.deepEqual(await search(q), []);
  }
  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=1');
  const revoked = await fetch(root + new URLSearchParams({ q: '青峦图集 林岚', preview: '1' }));
  assert.deepEqual((await revoked.json()).events, []);
}));

test('writer and preview search find the same reports by the activity name alone', activityDbTest, () => sandbox(async (db, base) => {
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES
      (10,'10:20','银杏公益周',7),(20,'10:30','银杏公益周',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1),(10,2),(20,3);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash) VALUES
      (41,10,'linked','其他','五月简讯','https://fixture.invalid/notes','a'),
      (42,10,'pending','其他','待核准简讯','https://fixture.invalid/draft','b'),
      (43,20,'linked','其他','另一组简讯','https://fixture.invalid/outside','c');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES
      (41,'[]','林岚介绍现场工作。')`);
  const root = base + '/api/activity-assets';
  async function search(preview) {
    const response = await fetch(root + '/search?' + new URLSearchParams({ q: '银杏公益周',
      ...(preview ? { preview: '1' } : {}) }));
    assert.equal(response.status, 200);
    return (await response.json()).events;
  }
  for (const preview of [false, true]) {
    const events = await search(preview);
    assert.deepEqual(events.map(event => [event.id, event.albums.map(album => album.projectId),
      event.reports.map(report => report.url)]), [[10, [1, 2], ['https://fixture.invalid/notes']]]);
    if (preview) assert.equal(events[0].reports[0].id, 41);
  }
  const material = await fetch(root + '/events/10/material?assetId=41');
  assert.equal(material.status, 200);
  assert.match((await material.json()).text, /林岚介绍现场工作/);
  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=2');
  for (const preview of [false, true]) assert.deepEqual(await search(preview), []);
}));

test('scoped reports take the album title and fallback date from the same visible binding', activityDbTest, () => sandbox(async (db, base) => {
  await db.query(`UPDATE projects SET name='主册图集',event_date='2026-06-10' WHERE id=1;
    UPDATE projects SET name='会务分册',event_date='2025-06-10' WHERE id=2;
    INSERT INTO activity_events(id,scope_key,name,event_date,created_by) VALUES
      (10,'10:20','现场活动',NULL,7),(20,'10:20','往届活动','2025-06-10',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (10,1),(10,2),(20,1);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash) VALUES
      (41,10,'linked','其他','现场访谈','https://fixture.invalid/new','a'),
      (42,20,'linked','其他','现场访谈','https://fixture.invalid/old','b');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES
      (41,'[]','林岚介绍海潮关键词'),(42,'[]','林岚介绍海潮关键词')`);
  async function search(q, projectId, preview = true) {
    const params = new URLSearchParams({ q, ...(preview ? { preview: '1' } : {}), ...(projectId ? { projectId } : {}) });
    const response = await fetch(base + '/api/activity-assets/search?' + params);
    assert.equal(response.status, 200);
    return (await response.json()).events.map(event => event.id);
  }
  assert.deepEqual(await search('会务分册 海潮关键词'), [10]);
  assert.deepEqual(await search('会务分册 海潮关键词', 1), []);
  assert.deepEqual(await search('会务分册 海潮关键词', 2), [10]);
  assert.deepEqual(await search('主册图集 会务分册 海潮关键词'), []);
  assert.deepEqual(await search('会务分册 2026年 海潮关键词'), []);
  assert.deepEqual(await search('《主册图集》 林岚 2026年 海潮关键词'), [10]);
  assert.deepEqual(await search('《现场访谈》 林岚 2026年'), [10]);
  assert.deepEqual(await search('《现场访》 林岚 2026年'), []);
  assert.deepEqual(await search('林岚 2026-06-09 至 2026-06-10', 1), [10]);
  assert.deepEqual(await search('林岚 2026-06-09 至 2026-06-09', 1), []);
  assert.deepEqual(await search('2026 年 6 月 10 日，林岚', 1), [10]);
  assert.deepEqual(await search('林岚 2026-06-10 至 2026-06-09', 1), []);
  assert.deepEqual(await search('林岚 2026年', null, false), [10]);
  assert.deepEqual(await search('林岚 2026-02-30'), []);
  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=2');
  assert.deepEqual(await search('林岚 2026年', 1), []);
}));

test('exact approved titles rank above recent mentions before the preview cap', activityDbTest, () => sandbox(async (db, base) => {
  const query = '海潮专题报道';
  const ids = Array.from({ length: 26 }, (_, index) => index + 1);
  await db.query('INSERT INTO activity_events(id,scope_key,name,created_by) VALUES ?',
    [ids.map(id => [id, '10:20', '活动 ' + id, 7])]);
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES ?',
    [ids.map(id => [id, id === 26 ? 4 : 1])]);
  await db.query(`INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash,published_at,summary)
    VALUES ?`, [ids.map(id => [id, id, 'linked', '其他', id === 1 || id === 26 ? query : '新报道 ' + id,
    'https://fixture.invalid/' + id, hash(String(id)), id === 1 ? '2025-01-01' : '2026-01-01', id === 1 ? '' : query])]);
  const res = await fetch(base + '/api/activity-assets/search?' + new URLSearchParams({ preview: '1', q: query }));
  assert.equal(res.status, 200);
  const reports = (await res.json()).events.flatMap(event => event.reports);
  assert.deepEqual(reports.map(report => report.id), [1, ...ids.slice(2, 25).reverse()]);
  assert.equal(reports[0].title, query);
}));
