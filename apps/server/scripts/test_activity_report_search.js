const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const { hash } = require('../lib/wechat_monitor_content');

test('more than two pages of copies leave room for another URL and other albums', activityDbTest, () => sandbox(async (db, base) => {
  const original = 'https://fixture.invalid/report', other = 'https://fixture.invalid/other';
  const ids = Array.from({ length: 61 }, (_, i) => i + 1);
  await db.query('INSERT INTO activity_events(id,scope_key,name,created_by) VALUES ?',
    [ids.map(id => [id, '10:20', '交流会 ' + id, 7])]);
  // The oldest copy of the repeated URL is the only one in album 2.
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES ?',
    [ids.map(id => [id, id === 2 ? 2 : 1])]);
  const assets = ids.map(id => {
    const url = id === 1 ? other : original;
    return [id, id, 'linked', '其他', '现场报道', url, hash(url), id === 1 ? '2025-01-01' : '2026-01-01'];
  });
  await db.query(`INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash,published_at)
    VALUES ?`, [assets]);
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?',
    [ids.map(id => [id, '[]', id === 1 ? '林岚在会上发言。' : '摄影：林岚'])]);

  async function search(projectId) {
    const params = new URLSearchParams({ q: '林岚', preview: '1', ...(projectId && { projectId }) });
    const res = await fetch(base + '/api/activity-assets/search?' + params);
    assert.equal(res.status, 200);
    return (await res.json()).events.flatMap(event => event.reports.map(report => ({
      id: report.id, url: report.url, kinds: report.matchKinds, albums: event.albums.map(album => album.projectId),
    })));
  }
  const hits = await search();
  assert.equal(hits.length, 24);
  assert.deepEqual(hits.find(hit => hit.url === other), { id: 1, url: other, kinds: ['text'], albums: [1] });
  const second = { id: 2, url: original, kinds: ['credit'], albums: [2] };
  assert.deepEqual(hits.find(hit => hit.id === 2), second);
  assert.deepEqual(hits[0], { id: 61, url: original, kinds: ['credit'], albums: [1] });
  assert.deepEqual(await search(2), [second]);
  assert.deepEqual((await search(1)).map(hit => hit.id), [...ids.slice(-23).reverse(), 1]);

  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (2,1)');
  assert.deepEqual((await search()).find(hit => hit.id === 2), { ...second, albums: [1, 2] });
  assert.deepEqual(await search(2), [second]);
  // An inaccessible binding must disqualify the whole event before ranking.
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (1,4),(2,4)');
  assert.deepEqual((await search()).map(hit => hit.id), ids.slice(-24).reverse());
  assert.deepEqual(await search(2), []);
}));

test('a photo credit cannot hide a later subject caption', activityDbTest, () => sandbox(async (db, base) => {
  const first = 'https://fixture.invalid/first', second = 'https://fixture.invalid/second';
  const credit = '摄影：林岚、方舟', caption = '林岚在会上发言（摄影：方舟）';
  const blocks = [
    { type: 'image', url: first }, { type: 'caption', text: credit },
    { type: 'image', url: second }, { type: 'caption', text: caption },
  ];
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,'10:20','交流会',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash)
      VALUES (101,1,'linked','公众号','现场报道','https://fixture.invalid/report','a');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (101,?,?);
    INSERT INTO activity_article_archive_images VALUES ?`,
  [JSON.stringify(blocks), credit + '\n' + caption, [first, second].map(url => [101, hash(url), hash(url), Buffer.from(url)])]);

  async function search(q) {
    const res = await fetch(base + '/api/activity-assets/search?' + new URLSearchParams({ preview: '1', q }));
    assert.equal(res.status, 200);
    return (await res.json()).events[0].reports[0];
  }
  const subject = await search('林岚');
  assert.deepEqual(subject.matchKinds, ['text', 'credit']);
  assert.deepEqual(subject.illustration, { key: hash(second), caption });
  assert.equal(subject.matchedPhotoId, undefined);
  assert.deepEqual((await search('林岚 发言')).illustration, subject.illustration);
  const photographer = await search('方舟');
  assert.deepEqual(photographer.matchKinds, ['credit']);
  assert.equal(photographer.illustration, undefined);
  assert.equal((await search('林岚 方舟')).illustration, undefined);
}));

test('caption subjects survive leading credits and figure labels', activityDbTest, () => sandbox(async (db, base) => {
  const image = 'https://fixture.invalid/photo';
  const descriptions = [
    '（摄影：方舟）林岚在会上发言', '(摄影:方舟)林岚在会上发言', '（图：方舟）林岚在会上发言',
    '图：林岚在会上发言', '图：林岚致辞',
  ];
  const credits = [
    '图：林岚', '图：林岚、方舟', '图 | 林岚 方舟', '图：林岚 文：方舟', '摄影｜林岚', '供图：林岚',
    '图：林岚 摄', '图：林岚（学生记者）', '图：林岚｜文：方舟', '图：林岚 | 文：方舟',
  ];
  const captions = [...descriptions, ...credits];
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,'10:20','交流会',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash) VALUES ?;
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?;
    INSERT INTO activity_article_archive_images VALUES ?`, [
    captions.map((_, i) => [i + 1, 1, 'linked', '公众号', '现场报道', 'https://fixture.invalid/' + i, hash(String(i))]),
    captions.map((text, i) => [i + 1, JSON.stringify([{ type: 'image', url: image }, { type: 'caption', text }]), text]),
    captions.map((_, i) => [i + 1, hash(image), hash(image), Buffer.from(image)]),
  ]);
  async function search(q) {
    const res = await fetch(base + '/api/activity-assets/search?' + new URLSearchParams({ preview: '1', q }));
    assert.equal(res.status, 200);
    return (await res.json()).events[0].reports.sort((a, b) => a.id - b.id);
  }
  const hits = await search('林岚');
  assert.deepEqual(hits.map(hit => [hit.matchKinds, hit.illustration]), [
    ...descriptions.map(caption => [['text'], { key: hash(image), caption }]),
    ...credits.map(() => [['credit'], undefined]),
  ]);
  const bylines = await search('方舟');
  assert.deepEqual(bylines.map(hit => [hit.excerpt, hit.matchKinds, hit.illustration]),
    captions.filter(text => text.includes('方舟')).map(text => [text, ['credit'], undefined]));
}));
