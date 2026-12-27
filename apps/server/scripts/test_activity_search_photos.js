const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { articles, search } = require('../lib/activity_assets');
const { createArticlePhotoLookup, preparedStore } = require('../lib/activity_photo_lookup');
const { hash } = require('../lib/wechat_monitor_content');

const ctx = { scope: '10:20', workspace: { enabled: true, role: 'manager', userId: 7, orgId: 10, unitId: 20 } };
const image = 'https://fixture.invalid/shared';
const other = 'https://fixture.invalid/another';
const fixture = run => () => sandbox(async (db, base) => {
  await addPhotoFields(db);
  await db.query(readFileSync(join(__dirname, 'migrations/20261013_003_shared_runtime.sql'), 'utf8'));
  await db.query(`CREATE TABLE users (id INT PRIMARY KEY, organization_id INT, role VARCHAR(32));
    CREATE TABLE role_permissions (role VARCHAR(32), permission VARCHAR(64));
    CREATE TABLE face_search_grants (organization_id INT, user_id INT, college_wide INT, can_manage INT);
    INSERT INTO users VALUES (7,10,'editor');
    INSERT INTO role_permissions VALUES ('editor','photos.view');
    INSERT INTO face_search_grants VALUES (10,7,1,0);
    CREATE TABLE face_persons (id INT PRIMARY KEY, organization_id INT, name VARCHAR(50), status VARCHAR(16), merged_into INT);
    CREATE TABLE photo_faces (id INT PRIMARY KEY, photo_id INT, project_id INT, organization_id INT,
      person_id INT, status VARCHAR(32), extra JSON);
    CREATE TABLE face_identity_feedback (face_id INT, photo_id INT, organization_id INT, person_id INT, sample_kind VARCHAR(16));
    INSERT INTO face_persons VALUES (1,10,'林岚','active',NULL),(2,10,'方舟','active',NULL),(3,10,'江夏','active',NULL);
    INSERT INTO photos(id,project_id,timeline_section_id,thumb_url) VALUES
      (10,1,11,'thumb/a'),(11,1,11,'thumb/b'),(12,1,11,'thumb/c'),(13,1,12,'thumb/d'),(14,2,21,'thumb/e');
    INSERT INTO photo_faces(id,photo_id,project_id,organization_id,person_id,status) VALUES (1,10,1,10,1,'confirmed'),(2,11,1,10,2,'confirmed'),
      (3,12,1,10,3,'confirmed'),(4,13,1,10,1,'confirmed');
    INSERT INTO face_identity_feedback SELECT id,photo_id,organization_id,person_id,'explicit' FROM photo_faces;
    UPDATE projects SET description='学生社团交流' WHERE id=1;
    UPDATE projects SET description='分册独有条件' WHERE id=2;
    INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,'10:20','主场',7),(2,'10:20','分场',7);
    INSERT INTO activity_albums(event_id,project_id,section_id) VALUES (1,1,11),(1,2,NULL),(2,1,12);
    INSERT INTO activity_assets(id,event_id,state,channel,title,source_url,url_hash,published_at) VALUES
      (101,1,'linked','网站','图集','https://fixture.invalid/a','a','2025-01-01'),
      (102,1,'linked','网站','其他报道','https://fixture.invalid/b','b','2025-01-02'),
      (103,1,'linked','网站','图文报道','https://fixture.invalid/c','c','2025-01-03'),
      (104,1,'linked','网站','通讯','https://fixture.invalid/d','d','2025-01-04'),
      (105,2,'linked','网站','分场报道','https://fixture.invalid/a','a','2025-01-05')`);
  const bodies = [
    [101, '仅配图。'], [102, '另外一篇。'], [103, '林岚介绍活动。' + '正文'.repeat(100) + '\n初审 | 甲乙 林岚\n审核 | 乙丙'],
    [104, '社团招新。文稿 | 甲乙图片｜林岚排版 | 丁丙'], [105, '林岚接受采访。'],
  ];
  await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES ?',
    [bodies.map(([id, text]) => [id, JSON.stringify([{ type: 'paragraph', text },
      { type: 'image', url: image }, { type: 'image', url: other }]), text])]);
  await db.query('INSERT INTO activity_article_archive_images VALUES ?', [bodies.flatMap(([id]) =>
    [image, other].map(url => [id, hash(url), hash(url + id), Buffer.from(url + id)]))]);

  // Use the actual worker's storage and versioning path with deterministic
  // comparison outputs. The HTTP search route never gets to invoke a matcher.
  const worker = createArticlePhotoLookup({ db, prepared: preparedStore(db), matcher: async input => ({
    matches: input.articles.map(({ id }) => {
      const ids = input.projectId === 2 ? (id === 102 ? [14] : [])
        : { 101: [10, 11], 102: [11], 103: [10], 104: [], 105: [] }[id];
      return { id, state: id === 103 ? 'partial' : 'ready', photoIds: ids,
        imageMatches: Object.fromEntries(ids.map((photo, i) => [hash(i ? other : image), photo])) };
    }),
  }) });
  const prepare = (projectId = 1) => worker.prepare({ scope: ctx.scope, projectId }, load => articles(db, ctx, projectId, load));
  const request = async (q = '林岚', projectId, headers) => {
    const params = new URLSearchParams({ q, preview: '1', ...(projectId && { projectId }) });
    const res = await fetch(base + '/api/activity-assets/search?' + params, { headers });
    assert.equal(res.status, 200);
    return (await res.json()).events.flatMap(event => event.reports);
  };
  await run({ db, request, prepare });
}, new Map(), assert.fail);

const photoIds = reports => reports.filter(row => row.matchKinds.includes('photo')).map(row => row.id);
const kinds = reports => Object.fromEntries(reports.map(row => [row.id, row.matchKinds]));

test('preview distinguishes body and credits, and joins only a prepared image of this exact edition', activityDbTest,
  fixture(async ({ db, request, prepare }) => {
    const textOnly = { 103: ['text', 'credit'], 104: ['credit'], 105: ['text'] };
    assert.deepEqual(kinds(await request()), textOnly);
    assert.deepEqual(kinds(await request('社团 林岚')), { 104: ['credit'] });
    await prepare();
    const results = await request();
    assert.deepEqual(kinds(results), { ...textOnly, 101: ['photo'], 103: ['photo', 'text', 'credit'] });
    assert.deepEqual(results.map(row => row.illustration?.key || null), [hash(image), hash(image), null, null]);
    assert.deepEqual(results.map(row => row.matchedPhotoId || null), [10, 10, null, null]);
    assert.doesNotMatch(JSON.stringify(results), /imageMatches|photoIds|manifest|thumb\/|fixture.invalid\/shared/);
    assert.deepEqual(photoIds(await request('方舟')), [102, 101]);
    assert.deepEqual(await request('江夏'), [], 'an annotated but unused photo in the section cannot match');
    assert.deepEqual(await request('方舟 林岚'), [], 'two illustrations in one edition are not one group photo');
    await db.query('UPDATE photo_faces SET photo_id=10 WHERE id=2; UPDATE face_identity_feedback SET photo_id=10 WHERE face_id=2');
    assert.deepEqual(photoIds(await request('方舟 林岚')), [103, 101]);
    assert.deepEqual(kinds(await request('社团 林岚')), { 101: ['photo'], 103: ['photo', 'text', 'credit'], 104: ['credit'] });
    assert.deepEqual(photoIds(await request('林岚 《图集》')), [101]);
    assert.deepEqual(photoIds(await request('林岚 第16期')), [103, 101]);
    assert.deepEqual(photoIds(await request('林岚 分册独有条件')), []);
    assert.deepEqual(photoIds(await request('林岚 会务相册')), []);
    assert.deepEqual(kinds(await request('林岚', 2)), { 103: ['text', 'credit'], 104: ['credit'] });
    assert.deepEqual(photoIds(await request('林岚', 1)), [103, 101]);
    await db.query("UPDATE projects SET event_date='2026-06-08' WHERE id=1; UPDATE projects SET event_date='2025-01-01' WHERE id=2");
    assert.deepEqual(photoIds(await request('林岚 2025年')), []);
    assert.deepEqual(photoIds(await request('林岚 2026年')), [103, 101]);
  }));

test('strong system matches find the exact illustration without becoming reviewed appearances', activityDbTest,
  fixture(async ({ db, request, prepare }) => {
    await prepare();
    const candidates = async (q = '林岚', album, headers) => (await request(q, album, headers))
      .filter(row => row.matchKinds.includes('photoCandidate')).map(row => [row.id, row.matchedPhotoId]);
    await db.query("UPDATE photo_faces SET extra=JSON_OBJECT('clusterDecision','strong_match') WHERE id=1");
    assert.deepEqual(await candidates(), [], 'manual annotations have priority');
    await db.query('UPDATE face_identity_feedback SET person_id=2 WHERE face_id=1');
    assert.deepEqual(await candidates(), [], 'conflicting feedback must block automatic evidence');
    await db.query('DELETE FROM face_identity_feedback WHERE face_id=1');
    const results = await request();
    assert.deepEqual(kinds(results), { 103: ['photoCandidate','text','credit'], 101: ['photoCandidate'],
      104: ['credit'], 105: ['text'] });
    assert.deepEqual(await candidates('林岚', 1), [[103, 10], [101, 10]]);
    assert.deepEqual(await candidates('林岚', 2), []);
    assert.deepEqual(await candidates('林岚', null, { 'x-test-own': '1' }), []);
    assert.deepEqual(await candidates('林岚 方舟'), [], 'different photos do not add up to a group');
    await db.query('UPDATE photo_faces SET photo_id=10 WHERE id=2; UPDATE face_identity_feedback SET photo_id=10 WHERE face_id=2');
    assert.deepEqual(await candidates('林岚 方舟'), [[103, 10], [101, 10]]);
    await db.query("UPDATE photo_faces SET status='suspect' WHERE id=1");
    assert.deepEqual(await candidates(), []);
    await db.query("UPDATE photo_faces SET status='confirmed',extra=JSON_OBJECT('clusterDecision','weak_match') WHERE id=1");
    assert.deepEqual(await candidates(), []);
    await db.query("UPDATE photo_faces SET extra=JSON_OBJECT('clusterDecision','strong_match') WHERE id=1; UPDATE face_search_grants SET college_wide=0");
    assert.deepEqual(await candidates(), []);
    assert.deepEqual(kinds(await request()), { 103: ['text','credit'], 104: ['credit'], 105: ['text'] });
  }));

test('a saved caption is a text hit with the exact preceding illustration, never a face assertion', activityDbTest,
  fixture(async ({ db, request }) => {
    const caption = '林岚在会上发言';
    const set = async blocks => db.query('UPDATE activity_article_archives SET blocks=?,plain_text=? WHERE asset_id=105',
      [JSON.stringify(blocks), caption]);
    const get = async () => (await request('林岚')).find(hit => hit.id === 105);
    const blocks = [{ type: 'image', url: image }, { type: 'image', url: other }, { type: 'caption', text: caption }];
    await db.query('UPDATE face_search_grants SET college_wide=0');
    await set(blocks);
    const hit = await get();
    assert.deepEqual(hit.illustration, { key: hash(other), caption });
    assert.deepEqual(hit.matchKinds, ['text']);
    assert.equal(hit.matchedPhotoId, undefined);
    await set([...blocks.slice(0, 2), { type: 'paragraph', text: caption }]);
    assert.equal((await get()).illustration, undefined);
    await set(blocks);
    await db.query('DELETE FROM activity_article_archive_images WHERE asset_id=105 AND image_key=?', [hash(other)]);
    assert.equal((await get()).illustration, undefined);
  }));

test('two prepared albums on one event keep their own illustrations, filters and gallery revisions', activityDbTest,
  fixture(async ({ db, request, prepare }) => {
    await db.query(`INSERT INTO photo_faces VALUES (5,14,2,10,1,'confirmed',NULL);
      INSERT INTO face_identity_feedback VALUES (5,14,10,1,'group')`);
    await prepare(1);
    await prepare(2);
    const matches = async (query, projectId) => (await request(query, projectId))
      .filter(row => row.matchedPhotoId).map(row => [row.id, row.matchedPhotoId]);
    assert.deepEqual(await matches('林岚'), [[103, 10], [102, 14], [101, 10]]);
    assert.deepEqual(await matches('林岚 分册独有条件'), [[102, 14]]);
    assert.deepEqual(await matches('林岚', 2), [[102, 14]]);
    assert.deepEqual(await matches('林岚', 1), [[103, 10], [101, 10]]);
    await db.query("UPDATE photos SET type='video' WHERE id=14");
    assert.deepEqual(await matches('林岚'), [[103, 10], [101, 10]]);
  }));

test('a photo list alone, an unmapped image or an unavailable result is never evidence', activityDbTest,
  fixture(async ({ db, request, prepare }) => {
    await prepare();
    const [[{ payload }]] = await db.query('SELECT payload FROM runtime_state');
    for (const override of [
      { imageMatches: null }, { imageMatches: { [hash('unrelated')]: 10 } }, { photoIds: [11] },
      { state: 'unavailable' }, { id: 102 },
    ]) {
      const copy = structuredClone(payload);
      const saved = Object.values(copy.articles).find(record => record.id === 101);
      Object.assign(saved.match, override);
      await db.query('UPDATE runtime_state SET payload=?', [JSON.stringify(copy)]);
      assert.deepEqual(photoIds(await request()), [103]);
    }
    await db.query('DELETE FROM runtime_state');
    assert.deepEqual(photoIds(await request()), []);
    const [[row]] = await db.query('SELECT COUNT(*) AS total FROM runtime_state');
    assert.equal(row.total, 0, 'a search never backfills a cold slot or starts an interactive job');
  }));

test('search rechecks person, photo and whole-event access without downgrading ordinary text search', activityDbTest,
  fixture(async ({ db, request, prepare }) => {
    await prepare();
    const withoutFaces = async headers => {
      const results = await request('林岚', null, headers);
      assert.deepEqual(kinds(results), { 103: ['text', 'credit'], 104: ['credit'], 105: ['text'] });
      assert.ok(results.every(row => !('matchedPhotoId' in row)));
    };
    await withoutFaces({ 'x-test-own': '1' });
    await withoutFaces({ 'x-test-user': '8' });
    await withoutFaces({ 'x-test-role': 'viewer' });
    assert.deepEqual(await request('林岚', null, { 'x-test-unit': '30' }), []);
    for (const [table, field, original, revoked, where] of [
      ['face_search_grants','college_wide',1,0,'user_id=7'],
      ['role_permissions','permission','photos.view','photos.edit','role="editor"'],
      ['face_persons','status','active','archived','id=1'],
      ['face_persons','merged_into',null,2,'id=1'],
      ['face_persons','organization_id',10,11,'id=1'],
      ['photo_faces','status','confirmed','suspect','id=1'],
      ['photo_faces','project_id',1,2,'id=1'],
      ['face_identity_feedback','person_id',1,2,'face_id=1'],
      ['face_identity_feedback','photo_id',10,11,'face_id=1'],
      ['face_identity_feedback','sample_kind','explicit','automatic','face_id=1'],
    ]) {
      await db.query('UPDATE ?? SET ??=? WHERE ' + where, [table, field, revoked]);
      await withoutFaces();
      await db.query('UPDATE ?? SET ??=? WHERE ' + where, [table, field, original]);
    }
    await db.query("UPDATE face_identity_feedback SET sample_kind='inherited' WHERE face_id=1");
    assert.deepEqual(photoIds(await request()), [103, 101]);
    await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=2');
    assert.deepEqual(kinds(await request('林岚', 1)), { 105: ['text'] });
    await db.query('UPDATE projects SET restricted_to_user_id=NULL WHERE id=2; UPDATE activity_albums SET detached=1 WHERE project_id=1');
    assert.deepEqual(photoIds(await request()), []);
  }));

test('expired, changed or missing editions, galleries and sections cannot supply photo evidence', activityDbTest,
  fixture(async ({ db, request, prepare }) => {
    await prepare();
    const [[slot]] = await db.query('SELECT payload,expires_at FROM runtime_state');
    await db.query('UPDATE runtime_state SET expires_at=1');
    assert.deepEqual(photoIds(await request()), []);
    await db.query("UPDATE runtime_state SET expires_at=?,payload=JSON_SET(payload,'$.expiresAt',1)", [slot.expires_at]);
    assert.deepEqual(photoIds(await request()), []);
    await db.query('UPDATE runtime_state SET payload=?', [JSON.stringify(slot.payload)]);
    await db.query("UPDATE activity_assets SET state='excluded' WHERE id=101");
    assert.deepEqual(photoIds(await request()), [103]);
    await db.query("UPDATE activity_assets SET state='linked',article_id=1,revision_id=1 WHERE id=101");
    assert.deepEqual(photoIds(await request()), [103]);
    await db.query('UPDATE activity_assets SET article_id=NULL,revision_id=NULL WHERE id=101');
    await db.query('UPDATE activity_article_archive_images SET content_hash=? WHERE asset_id=103 AND image_key=?', [hash('new'), hash(image)]);
    assert.deepEqual(photoIds(await request()), [101]);
    await db.query("UPDATE photos SET thumb_url='thumb/new' WHERE id=13");
    assert.deepEqual(photoIds(await request()), [101], 'a different section has its own inventory');
    await db.query("UPDATE photos SET thumb_url='thumb/new' WHERE id=12");
    assert.deepEqual(photoIds(await request()), [], 'even another photo can change the best match');
    await prepare();
    assert.deepEqual(photoIds(await request()), [103, 101]);
    await db.query('DELETE FROM project_timeline_sections WHERE id=11');
    assert.deepEqual(photoIds(await request()), []);
  }));

test('ordinary misses avoid gallery reads, and verified photo hits are ranked before the preview cap', activityDbTest,
  fixture(async ({ db, prepare, request }) => {
    await prepare();
    const reads = [];
    const conn = { query(sql, args) { reads.push(sql); return db.query(sql, args); } };
    for (const query of ['从未出现', '江夏', '林岚 分册独有条件']) {
      await search(conn, ctx, query, { reports: true, preview: true });
      assert.ok(!reads.some(sql => /thumb_url|\.bytes\b/i.test(sql)));
    }
    assert.ok(reads.every(sql => /^(SELECT|WITH)/.test(sql)));
    await db.query(`INSERT INTO activity_assets(event_id,state,channel,title,source_url,url_hash,published_at,summary)
      VALUES ?`, [Array.from({ length: 25 }, (_, n) =>
      [1,'linked','网站','更新的报道','https://fixture.invalid/new' + n,'new' + n,'2026-01-01','林岚'])]);
    const hits = await request();
    assert.equal(hits.length, 24);
    assert.deepEqual(photoIds(hits), [103, 101]);
    assert.ok(hits.slice(2).every(hit => !hit.matchKinds.length));
  }));
