const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { mentionsAlbum } = require('../lib/activity_candidates');

process.env.UPLOAD_BASE_URL = 'http://127.0.0.1:1/api/image';
process.env.MEDIA_URL_SECRET = require('node:crypto').randomBytes(32).toString('hex');

const day = '2025-09-23';
const news = { title: '校园新动态', publishedAt: '2025-09-28' };
const title = '零一大讲堂第十六期';
const paragraph = '9月23日，零一大讲堂第十六期举行。';
const sentence = { type: 'paragraph', text: paragraph };
const image = n => ({ type: 'image', url: 'https://mmbiz.qpic.cn/article/' + n });
const basePath = '/albums/1/article-albums';
const endpoint = '/albums/1/articles/1/related-albums';

test('reverse text evidence requires a distinctive name, the right occurrence and a local event date', () => {
  const match = (text, name = title, article = news) => mentionsAlbum({ title: name, day }, article, text.split('。'));
  assert.ok(match(paragraph));
  assert.ok(!match('零一大讲堂第十六期举行。9月23日，某活动开幕。'));
  assert.ok(!match('9月23日，零一大讲堂第十五期举行。'));
  assert.ok(!match('2024年9月23日，零一大讲堂第十六期举行。'));
  assert.ok(!match('9月23日，校园活动举行。', '校园活动'));
  assert.ok(!match('9月23日，零一大讲堂第十六期报名截止。'));
  assert.ok(!match(paragraph, title, { ...news, title: '活动预告' }));
  assert.ok(!match(paragraph, title, { ...news, publishedAt: '2026-09-23' }));
});

test('a failed album verification keeps valid suggestions and retries sooner than a full scan', { timeout: 3000 }, async t => {
  const { createRelatedAlbums } = require('../lib/activity_related_albums');
  const { createRelatedMatcher } = require('../lib/activity_related_photos');
  const activities = require('../lib/activity_assets');
  const assets = require('../lib/queries/activity_assets');
  const dao = require('../lib/queries/activity_related_albums');
  const workspace = { orgId: 10, unitId: 20, userId: 7, role: 'manager', enabled: true };
  const ctx = { scope: '10:20', workspace };
  const conn = { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query() { return [[{ id: 1, blocks: [image(1), image(2)], partial: 0 }]]; } };
  const targets = [2, 3].map(projectId => ({ projectId, title: '相册' + projectId, day }));
  const photos = targets.flatMap(({ projectId }) => [1, 2].map(n => ({
    id: projectId * 10 + n, projectId, thumbUrl: '/uploads/units/20/' + n + '.webp', day, sectionId: null,
  })));
  const source = { ...news, id: 1, eventId: 5, url: 'https://mp.weixin.qq.com/s/example' };
  t.mock.method(activities, 'album', async () => ({ id: 1, albumDate: day, organization_id: 10, unit_id: 20 }));
  t.mock.method(activities, 'list', async () => [{ id: 5, date: day, canEdit: true, albums: [] }]);
  t.mock.method(assets, 'linkedArticles', async () => [{ ...source }]);
  t.mock.method(assets, 'articleSnapshots', async () => new Map());
  t.mock.method(dao, 'targets', async (_db, _ctx, _source, ids) =>
    ids ? targets.filter(target => ids.includes(target.projectId)) : targets);
  t.mock.method(dao, 'photos', async (_db, _ctx, ids, options) =>
    photos.filter(p => ids.includes(p.projectId) && (!options.ids || options.ids.includes(p.id))));
  t.mock.method(dao, 'photoRevisions', async (_db, _ctx, ids) => new Map(ids.map(id => {
    const rows = photos.filter(photo => photo.projectId === id);
    return [id, { count: rows.length, checksum: JSON.stringify(rows) }];
  })));

  let now = Date.now(), scan, fail = true, claims = 0;
  let finished = Promise.withResolvers();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(dao, 'scans', async () => new Map([[source.id, scan]]));
  t.mock.method(dao, 'claim', async (_db, article, key, _now, oldKey) => {
    if (oldKey) assert.equal(oldKey, scan.scan_key);
    claims++;
    scan = { fingerprint: article.fingerprint, scan_key: key, next_run: now + 120000, matches: null };
    return true;
  });
  t.mock.method(dao, 'finish', async (_db, article, key, matches, nextRun) => {
    scan = { fingerprint: article.fingerprint, scan_key: key, next_run: nextRun, matches: JSON.stringify(matches) };
    finished.resolve();
  });
  const match = createRelatedMatcher({
    readThumbnail: p => String(p.id % 10),
    feature: token => token === '1' ? [1, 0] : [0, 1],
    reduceImage: token => token,
    compare: (queries, gallery) => {
      if (fail && gallery[0].id === 21) throw Error('offline geometry');
      return queries.map(q => gallery.filter(p => p.data === q.data).map(p => [.99, true, p.id]));
    },
  });
  const related = createRelatedAlbums({ pool: { getConnection: async () => conn }, match,
    readImage: (_scope, url) => url.split('/').at(-1) });
  assert.equal((await related.suggest(ctx, 1)).pending, true);
  await finished.promise;
  const partial = await related.suggest(ctx, 1);
  assert.deepEqual(partial.suggestions.map(m => m.projectId), [3]);
  assert.equal(partial.retryAfterMs, 5 * 60_000);
  assert.equal(scan.next_run - now, 5 * 60_000);

  fail = false;
  now = scan.next_run;
  finished = Promise.withResolvers();
  assert.equal((await related.suggest(ctx, 1)).pending, true);
  await finished.promise;
  assert.deepEqual((await related.suggest(ctx, 1)).suggestions.map(m => m.projectId), [2, 3]);
  assert.equal(scan.next_run - now, 12 * 3600_000);

  photos[0].thumbUrl += '?changed=1';
  finished = Promise.withResolvers();
  const responses = await Promise.all([related.suggest(ctx, 1), related.suggest(ctx, 1)]);
  assert.ok(responses.every(response => response.pending));
  assert.deepEqual(responses[0].suggestions.map(m => m.projectId), [3]);
  await finished.promise;
  assert.equal(claims, 3);
  assert.deepEqual((await related.suggest(ctx, 1)).suggestions.map(m => m.projectId), [2, 3]);
});

function fixture(run, match = async () => [{ projectId: 2, photoIds: [21, 22] }], blocks = [image(1), image(2)]) {
  return sandbox(async (db, base) => {
    const request = (path, body, headers = {}) => fetch(base + '/api/activity-assets' + path, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body),
    });
    async function api(path, body, status = 200, headers) {
      const response = await request(path, body, headers);
      assert.equal(response.status, status, path + ' expected ' + status + ', got ' + response.status);
      return response.json();
    }
    await addPhotoFields(db);
    await db.query(`UPDATE projects SET event_date=?;
      INSERT INTO photos(id,project_id,thumb_url,capture_time,timeline_section_id) VALUES
        (11,1,'/uploads/units/20/a.webp',?,NULL),(21,2,'/uploads/units/20/b.webp',?,21),
        (22,2,'/uploads/units/20/c.webp',?,NULL),(23,2,'/uploads/units/20/d.webp',?,999),
        (31,3,'/uploads/units/30/else.webp',?,NULL),(41,4,'/uploads/units/20/private.webp',?,NULL),
        (51,5,'/uploads/units/20/else.webp',?,NULL),(24,2,'/uploads/units/20/video.webp',?,NULL);
      UPDATE photos SET type='video' WHERE id=24;`, Array(9).fill(day));
    const { id } = await api('/albums/1/events', { name: title, date: day }, 201);
    await api('/events/' + id + '/assets', { articleId: 1, revisionId: 1, state: 'linked' }, 201);
    await db.query(`UPDATE activity_article_archives SET blocks=?,plain_text=?,partial=0 WHERE asset_id=1`,
      [JSON.stringify(blocks), paragraph]);
    async function ready() {
      for (let i = 0; i < 60; i++) {
        const { pending, suggestions } = await api(basePath);
        if (!pending) return suggestions;
        await wait(15);
      }
      assert.fail('scan did not finish');
    }
    await run({ db, api, request, ready });
  }, new Map(), undefined, new Map(), undefined, undefined, match);
}

const confirm = item => ({ projectId: item.projectId, version: item.version, action: 'link' });

test('only managers can request suggestions or confirm, comparison is scoped and does not block the article', activityDbTest, async () => {
  const { promise, resolve } = Promise.withResolvers();
  let requests = 0, input;
  await fixture(async ({ db, api, request, ready }) => {
    const roles = [{ 'x-test-role': 'contributor' }, { 'x-test-role': 'viewer' }, { 'x-test-own': '1' }];
    for (const role of roles) {
      assert.equal((await api('/albums/1/articles', null, 200, role)).canSuggestAlbums, undefined);
      assert.equal((await api('/albums/1', null, 200, role)).canSuggestAlbums, undefined);
      await api(basePath, null, 403, role);
    }
    await api('/albums/3/article-albums', null, 404);
    await api('/albums/4/article-albums', null, 403, { 'x-test-user': '8' });
    assert.equal((await api('/albums/1')).canSuggestAlbums, true);
    assert.equal((await api('/albums/1/articles')).canSuggestAlbums, true);
    assert.equal(requests, 0);
    const results = await Promise.all([api(basePath), api(basePath)]);
    assert.ok(results.every(item => item.pending && !item.suggestions.length));
    assert.equal((await api('/albums/1/articles')).articles.length, 1);
    resolve();
    const [item, extra] = await ready();
    assert.equal(extra, undefined);
    assert.equal(requests, 1);
    assert.equal(input.scope, '10:20');
    assert.deepEqual(input.albums.map(a => [a.projectId, a.photos.map(p => p.id)]), [[2, [21, 22]]]);
    assert.deepEqual([item.projectId, item.assetId, item.title, item.count], [2, 1, '会务相册', 2]);
    assert.deepEqual(item.previews.map(p => p.id), [21, 22]);
    assert.ok(item.previews.every(p => p.thumbUrl.includes('ma=')));
    assert.equal((await api('/albums/2/articles')).articles.length, 0);
    assert.equal((await api('/albums/2')).events.length, 0);
    const [[cache]] = await db.query('SELECT matches FROM activity_album_scans');
    assert.doesNotMatch(JSON.stringify(cache), /uploads|https:|thumbUrl|会务相册/);
    const body = confirm(item);
    for (const role of roles) await api(endpoint, body, 403, role);
    await api(endpoint, { ...body, projectId: 3 }, 404);
    await api(endpoint, { ...body, projectId: 1 }, 400);
    await api(endpoint, { ...body, action: 'attach' }, 400);
    await api(endpoint, { ...body, version: 'forged' }, 409);
    const replies = await Promise.all([request(endpoint, body), request(endpoint, body)]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    assert.deepEqual(await ready(), []);
    const [copies] = await db.query(`SELECT a.id,event_id,article_id,revision_id,c.plain_text
      FROM activity_assets a JOIN activity_article_archives c ON c.asset_id=a.id ORDER BY a.id`);
    assert.equal(copies.length, 2);
    assert.notEqual(copies[1].event_id, copies[0].event_id);
    assert.deepEqual(copies.map(c => [c.article_id, c.revision_id, c.plain_text]), [[1, 1, paragraph], [1, 1, paragraph]]);
    assert.equal((await api('/albums/2/articles')).articles[0].title, (await api('/albums/1/articles')).articles[0].title);
    const [[audit]] = await db.query("SELECT actor_id,project_id,asset_id FROM activity_history WHERE action='link_album'");
    assert.deepEqual(audit, { actor_id: 7, project_id: 2, asset_id: 1 });
    await db.query("UPDATE activity_assets SET state='excluded' WHERE id=?", [copies[1].id]);
    assert.deepEqual(await ready(), []);
    assert.equal((await api('/albums/1/articles')).articles.length, 1);
  }, async args => {
    requests++;
    input = args;
    await promise;
    return [{ projectId: 2, photoIds: [21, 21, 22, 23, 24, 31] }, { projectId: 3, photoIds: [21, 22] }];
  });
});

test('dismissal survives rescans and leaves the target untouched', activityDbTest, () => fixture(async ({ db, api, ready }) => {
  const [item] = await ready();
  await api(endpoint, { ...confirm(item), action: 'dismiss' });
  assert.deepEqual(await ready(), []);
  await api(endpoint, confirm(item), 409);
  await db.query('UPDATE activity_album_scans SET next_run=0');
  assert.deepEqual(await ready(), []);
  assert.equal((await api('/albums/2')).events.length, 0);
  assert.equal((await api('/albums/2/articles')).articles.length, 0);
}));

test('dismissal follows the copied pinned revision in this group, but leaves a different revision eligible', activityDbTest, () =>
  fixture(async ({ db, api, ready }) => {
    await db.query('UPDATE projects SET name=? WHERE id=2', [title]);
    await db.query('INSERT INTO projects(id,name,organization_id,unit_id,admin_id,event_date) VALUES(6,?,10,20,7,?)', [title, day]);
    const items = await ready();
    const third = items.find(item => item.projectId === 6);
    await api(endpoint, { ...confirm(third), action: 'dismiss' });
    await api(endpoint, confirm(items.find(item => item.projectId === 2)));
    const [[copy]] = await db.query('SELECT id FROM activity_assets WHERE id<>1');
    const fromCopy = '/albums/2/article-albums';
    const readCopy = async () => {
      for (let i = 0; i < 60; i++) {
        const result = await api(fromCopy);
        if (!result.pending) return result.suggestions;
        await wait(15);
      }
      assert.fail('copy scan did not finish');
    };
    assert.deepEqual(await readCopy(), []);
    await db.query(`INSERT INTO wechat_monitor_revisions(article_id,content_hash,blocks,plain_text,style_blocks,visual_features,metadata)
      SELECT article_id,'another-version',blocks,plain_text,style_blocks,visual_features,metadata FROM wechat_monitor_revisions WHERE id=1;
      UPDATE activity_assets SET revision_id=LAST_INSERT_ID() WHERE id=?`, [copy.id]);
    await db.query('UPDATE activity_album_scans SET next_run=0 WHERE asset_id=?', [copy.id]);
    assert.deepEqual((await readCopy()).map(item => item.projectId), [6]);
  }, () => assert.fail('dated text does not need thumbnails'), [sentence]));

test('undated publication cannot cross years or reuse a conflicting target event', activityDbTest, () =>
  fixture(async ({ db, api, ready }) => {
    await db.query('UPDATE activity_assets SET published_at=NULL WHERE id=1');
    await db.query(`UPDATE projects SET name=? WHERE id=2;
      INSERT INTO projects(id,name,organization_id,unit_id,admin_id,event_date) VALUES
        (6,?,10,20,7,'2024-09-23'),(7,?,10,20,7,'2026-09-23'),
        (8,?,10,20,7,'2025-09-23'),(9,?,10,20,7,'2025-09-24')`, Array(5).fill(title));
    const current = await api('/albums/2/events', { name: title, date: day }, 201);
    await api('/albums/8/events', { name: '星海研究合作签约仪式', date: day }, 201);
    await api('/albums/9/events', { name: title, date: day }, 201);
    const [item, ...other] = await ready();
    assert.deepEqual(other, []);
    assert.equal(item.projectId, 2);
    assert.equal(item.day, day);
    const [[before]] = await db.query('SELECT scan_key FROM activity_album_scans WHERE asset_id=1');
    await db.query("UPDATE activity_events SET event_date='2025-09-24' WHERE id=?", [current.id]);
    await api(endpoint, confirm(item), 409);
    const result = await api(basePath);
    assert.deepEqual(result.suggestions, []);
    assert.equal(result.pending, false);
    const [[after]] = await db.query('SELECT scan_key FROM activity_album_scans WHERE asset_id=1');
    assert.equal(after.scan_key, before.scan_key, 'an incompatible album is removed without rescanning the other albums');
    assert.deepEqual((await api('/albums/2/articles')).articles, []);
  }, () => assert.fail('dated text does not need thumbnails'), [sentence]));

test('text without a source year requires an explicit year in the matching sentence', activityDbTest, () =>
  fixture(async ({ db, ready }) => {
    await db.query(`UPDATE projects SET event_date=NULL WHERE id=1;
      UPDATE activity_events SET event_date=NULL WHERE id=1;
      UPDATE activity_assets SET published_at=NULL WHERE id=1;
      UPDATE photos SET capture_time=NULL WHERE project_id=1;
      UPDATE projects SET name=? WHERE id=2`, [title]);
    assert.deepEqual(await ready(), []);
    await db.query('UPDATE activity_article_archives SET blocks=? WHERE asset_id=1',
      [JSON.stringify([{ ...sentence, text: '2025年' + paragraph }])]);
    assert.deepEqual((await ready()).map(item => [item.projectId, item.day]), [[2, day]]);
  }, () => assert.fail('dated text does not need thumbnails'), [sentence]));

test('no stale, moved, private, ambiguous or unlinked evidence is accepted', activityDbTest, () => fixture(async ({ db, api, ready }) => {
  const [item] = await ready();
  const body = confirm(item);
  await db.query('UPDATE photos SET project_id=1 WHERE id=22');
  assert.deepEqual(await ready(), []);
  await api(endpoint, body, 409);
  await db.query("UPDATE photos SET project_id=2 WHERE id=22; UPDATE projects SET name='已改名' WHERE id=2");
  await api(endpoint, body, 409);
  await db.query("UPDATE projects SET name='会务相册', restricted_to_user_id=7 WHERE id=2");
  assert.deepEqual(await ready(), []);
  await api(endpoint, body, 403);
  await db.query('UPDATE projects SET restricted_to_user_id=NULL WHERE id=2');
  await api('/albums/2/events', { name: '仅某环节', date: day, sectionId: 21 }, 201);
  await api(endpoint, body, 409);
  await db.query('UPDATE activity_album_scans SET next_run=0');
  assert.deepEqual(await ready(), []);
  await db.query("UPDATE activity_assets SET state='excluded' WHERE id=1");
  await api(endpoint, body, 409);
  assert.deepEqual(await ready(), []);
}));

test('same-day text evidence reuses one existing whole-album event, ignores recommendation footers', activityDbTest, () =>
  fixture(async ({ db, api, ready }) => {
    await db.query('UPDATE projects SET name=? WHERE id=2', [title]);
    const event = await api('/albums/2/events', { name: title, date: day }, 201);
    assert.deepEqual(await ready(), []);
    await db.query('UPDATE activity_article_archives SET blocks=? WHERE asset_id=1', [JSON.stringify([sentence])]);
    const [item] = await ready();
    assert.equal(item.count, 0);
    assert.deepEqual(item.previews, []);
    await api(endpoint, confirm(item));
    assert.deepEqual((await api('/albums/2')).events.map(e => e.id), [event.id]);
    assert.equal((await api('/albums/2/articles')).articles.length, 1);
  }, () => assert.fail('text-only comparison must not read images'), [{ type: 'paragraph', text: '相关阅读' }, sentence]));

test('one distinct photo, even when repeated, does not justify a suggestion', activityDbTest, () =>
  fixture(async ({ ready }) => assert.deepEqual(await ready(), []), async () => [{ projectId: 2, photoIds: [22, 22] }]));

test('undated albums can match on capture dates without inventing an event date', activityDbTest, () =>
  fixture(async ({ db, api, ready }) => {
    await db.query('UPDATE projects SET event_date=NULL; UPDATE activity_events SET event_date=NULL; UPDATE activity_assets SET published_at=NULL');
    const [item] = await ready();
    assert.equal(item.count, 2);
    await api(endpoint, confirm(item));
    assert.equal((await api('/albums/2')).events[0].date, null);
  }));

test('undated target with old or undated photos is not scanned', activityDbTest, () =>
  fixture(async ({ db, ready }) => {
    await db.query("UPDATE projects SET event_date=NULL WHERE id=2; UPDATE photos SET capture_time=NULL WHERE id=21; UPDATE photos SET capture_time='2024-09-23' WHERE id=22");
    assert.deepEqual(await ready(), []);
  }, () => assert.fail('no eligible photos')));

test('one story at a time, keeping web and feed review provenance independent', activityDbTest, () =>
  fixture(async ({ db, api, ready }) => {
    await db.query(`UPDATE activity_assets SET article_id=NULL,revision_id=NULL WHERE id=1;
      INSERT INTO activity_web_candidates(candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,
        published_at,reason,plain_text,blocks,partial,discovered_at)
        SELECT 'web','10:20',1,event_id,'old',title,source_url,published_at,'match','text','[]',0,1 FROM activity_assets;
      INSERT INTO activity_web_reviews(asset_id,candidate_key) VALUES (1,'web');
      INSERT INTO activity_assets(event_id,channel,title,source_url,url_hash,published_at,state)
        VALUES (1,'公众号','另一篇','https://example.org/2',SHA2('https://example.org/2',256),'2025-09-24','linked');
      INSERT INTO activity_intel_reviews(asset_id,intel_id,version) VALUES (2,18,'original');
      INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial)
        SELECT 2,blocks,'another',partial FROM activity_article_archives WHERE asset_id=1`);
    const items = await ready();
    assert.equal(items.length, 2);
    await api(endpoint, confirm(items.find(item => item.assetId === 1)));
    const target = await api('/albums/2/articles');
    assert.equal(target.articles.length, 1);
    assert.equal(target.articles[0].channel, '公众号');
    assert.equal(target.articles[0].sourceLabel, '公众号');
    const [[origin]] = await db.query('SELECT candidate_key FROM activity_web_reviews WHERE asset_id=?', [target.articles[0].id]);
    assert.equal(origin.candidate_key, 'web');
    await api('/albums/1/articles/2/related-albums', confirm(items.find(item => item.assetId === 2)), 409);
    const [remaining] = await ready();
    assert.equal(remaining.assetId, 2);
    await api('/albums/1/articles/2/related-albums', confirm(remaining));
    const [[copy]] = await db.query('SELECT intel_id,version FROM activity_intel_reviews WHERE asset_id>2');
    assert.deepEqual(copy, { intel_id: 18, version: 'original' });
    assert.equal((await api('/albums/2/articles')).articles.length, 2);
    assert.deepEqual(await ready(), []);
  }));


test('new, renamed, redated and changed-photo candidates update only their own album before cache expiry', activityDbTest, async () => {
  const compared = [];
  await fixture(async ({ db, api, ready }) => {
    const version = items => items.find(item => item.projectId === 2)?.version;
    const first = await ready();
    assert.deepEqual(first.map(item => item.projectId), [2]);
    const [[initial]] = await db.query('SELECT next_run FROM activity_album_scans WHERE asset_id=1');
    assert.ok(initial.next_run > Date.now() + 3600_000);
    await db.query(`
      INSERT INTO projects(id,name,organization_id,unit_id,admin_id,event_date) VALUES (6,'新相册',10,20,7,?);
      INSERT INTO photos(id,project_id,thumb_url,capture_time) VALUES
        (61,6,'/uploads/units/20/new1.webp',?),(62,6,'/uploads/units/20/new2.webp',?)`, [day, day, day]);
    assert.deepEqual((await ready()).map(item => item.projectId), [2, 6]);
    assert.deepEqual(compared, [[2], [6]]);
    assert.equal(version(await ready()), version(first));

    await db.query("UPDATE projects SET name='修改名称' WHERE id=2");
    const renamed = await ready();
    assert.equal(renamed[0].title, '修改名称');
    assert.notEqual(version(renamed), version(first));
    await db.query("UPDATE projects SET event_date='2025-09-24' WHERE id=2");
    const redated = await ready();
    assert.equal(redated[0].day, '2025-09-24');
    assert.notEqual(version(redated), version(renamed));

    await db.query("UPDATE photos SET thumb_url='/uploads/units/20/replaced.webp' WHERE id=22");
    await api(endpoint, confirm(redated[0]), 409);
    const replaced = await ready();
    assert.notEqual(version(replaced), version(redated));
    await db.query('DELETE FROM photos WHERE id=22');
    assert.deepEqual((await ready()).map(item => item.projectId), [6]);
    await db.query("INSERT INTO photos(id,project_id,thumb_url,capture_time) VALUES (25,2,'/uploads/units/20/added.webp',?)", [day]);
    assert.deepEqual((await ready()).map(item => item.projectId), [2, 6]);
    assert.deepEqual(compared, [[2], [6], [2], [2], [2], [2]]);
  }, async ({ albums }) => {
    compared.push(albums.filter(album => album.photos.length >= 2).map(album => album.projectId));
    return albums.map(album => ({ projectId: album.projectId, photoIds: album.photos.slice(0, 2).map(photo => photo.id) }));
  });
});

test('replacing an original at the same thumbnail address expires the cross-album suggestion', activityDbTest, async () => {
  let compares = 0;
  await fixture(async ({ db, api, ready }) => {
    const [before] = await ready();
    assert.equal(before.projectId, 2);
    assert.equal(compares, 1);
    await db.query("UPDATE photos SET url='/uploads/units/20/new-original.jpg' WHERE id=21");
    await api(endpoint, confirm(before), 409);
    assert.deepEqual(await ready(), []);
    assert.equal(compares, 2);
    await ready();
    assert.equal(compares, 2, 'the same media version does not trigger another comparison');
  }, async () => ++compares === 1 ? [{ projectId: 2, photoIds: [21, 22] }] : []);
});

test('leader warms one cross-album batch after all local matches and rotates past changed sources', activityDbTest, () =>
  fixture(async ({ db, api }) => {
    const { createWorker } = require('../lib/activity_photo_worker');
    await db.query(`INSERT INTO projects(id,name,organization_id,unit_id,admin_id,event_date)
      VALUES(6,'另一本册',10,20,7,'2025-09-23');
      INSERT INTO activity_events(id,scope_key,name,created_by) VALUES(6,'10:20','活动',7);
      INSERT INTO activity_albums(event_id,project_id,detached) VALUES(6,6,0);
      INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
        VALUES(2,1,'公众号','同册','https://example.org/2','b','linked'),
              (3,6,'公众号','另册','https://example.org/3','c','linked'),
              (4,6,'公众号','待审','https://example.org/4','d','pending');
      INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial)
        SELECT a.id,c.blocks,'正文',0 FROM activity_assets a JOIN activity_article_archives c ON c.asset_id=1 WHERE a.id>1`);
    const calls = [];
    let leader = false;
    const worker = createWorker({ db, isLeader: () => leader, reports: new Map(),
      matcher: async ({ projectId, articles }) => {
        calls.push(['local', projectId]);
        return { matches: articles.map(({ id }) => ({ id, state: 'empty', photoIds: [] })) };
      },
      matchRelatedPhotos: async ({ scope, article, albums }) => {
        calls.push([scope, article.id, albums.map(a => a.projectId)]);
        return [{ projectId: 2, photoIds: [21, 22] }];
      },
    });
    await worker.sweep();
    assert.deepEqual(calls, []);
    leader = true;
    await worker.sweep();
    assert.deepEqual(calls, [['local', 1], ['local', 6], ['10:20', 1, [2]]]);
    await db.query("UPDATE activity_assets SET title='已更新' WHERE id=1");
    await worker.sweep();
    await worker.sweep();
    assert.deepEqual(calls.slice(3), [['10:20', 2, [2]], ['10:20', 3, [2]]]);
    await worker.sweep();
    await worker.sweep();
    assert.deepEqual(calls.slice(5), [['10:20', 1, [2]]]);
    assert.deepEqual((await db.query('SELECT asset_id FROM activity_album_scans ORDER BY asset_id'))[0]
      .map(row => row.asset_id), [1, 2, 3]);
    assert.deepEqual((await api('/albums/2')).events, []);
    const page = await api(basePath);
    assert.equal(page.pending, false);
    assert.deepEqual(page.suggestions.map(item => item.assetId).sort(), [1, 2]);
    await worker.stop();
  }, () => assert.fail('the page should reuse the prepared results')));

test('background rechecks native unrestricted sources, skips broken bindings and never saves archives', activityDbTest, () =>
  fixture(async ({ db }) => {
    const { createRelatedAlbums } = require('../lib/activity_related_albums');
    const source = { projectId: 1, assetId: 1, orgId: 10, unitId: 20 };
    const related = createRelatedAlbums({ pool: db, match: async () => [] });
    for (const change of [{ orgId: 11 }, { unitId: 30 }, { unitId: null }, { assetId: 2 }]) {
      assert.equal(await related.prepare({ ...source, ...change }), false);
    }
    await db.query('UPDATE projects SET restricted_to_user_id=7 WHERE id=1');
    assert.equal(await related.prepare(source), false);
    await db.query('UPDATE projects SET restricted_to_user_id=NULL WHERE id=1; UPDATE activity_albums SET section_id=999');
    assert.equal(await related.prepare(source), false);
    await db.query("UPDATE activity_albums SET section_id=NULL; UPDATE activity_assets SET state='excluded'");
    assert.equal(await related.prepare(source), false);
    assert.deepEqual((await db.query('SELECT * FROM activity_album_scans'))[0], []);
    await db.query("UPDATE activity_assets SET state='linked'; DELETE FROM activity_article_archives");
    await related.prepare(source);
    assert.deepEqual((await db.query('SELECT asset_id FROM activity_article_archives'))[0], []);
  }));

function photoWorkerFixture(t, ids, prune = async () => [{ affectedRows: 0 }]) {
  const { createWorker } = require('../lib/activity_photo_worker');
  const assets = require('../lib/queries/activity_assets');
  const checks = [];
  t.mock.method(require('../lib/activity_archive_storage'), 'enabled', () => false);
  t.mock.method(assets, 'project', async () => ({ id: 1, organization_id: 10, unit_id: 20, albumDate: day }));
  t.mock.method(assets, 'eventRows', async () => [{ id: 1, eventId: 5, bindingCount: 1 }]);
  t.mock.method(assets, 'counts', async () => new Map());
  t.mock.method(assets, 'linkedArticles', async (_, scope, events, assetId) => {
    if (assetId) { checks.push(assetId); return []; }
    return ids.map(id => ({ id, eventId: 5, blocks: '[]' }));
  });
  const revision = t.mock.method(assets, 'albumPhotoRevision', async () => ({ count: 0 }));
  t.mock.method(assets, 'albumThumbnails', async () => []);
  const db = {
    async getConnection() {
      return { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, async query() { return [[]]; } };
    },
    async query(sql) {
      if (sql.startsWith('DELETE FROM runtime_state')) return prune();
      if (sql.includes('FROM projects p')) return [[{ projectId: 1, orgId: 10, unitId: 20 }]];
      return [[]];
    },
  };
  const worker = createWorker({ db, reports: new Map(), matcher: async () => ({ matches: [] }) });
  t.after(() => worker.stop());
  return { worker, checks, revision };
}

test('photo worker wraps immediately after a full final group of idle checks', async t => {
  const ids = Array.from({ length: 16 }, (_, i) => i + 1);
  const { worker, checks } = photoWorkerFixture(t, ids);
  for (const start of [0, 8, 0]) {
    await worker.sweep();
    assert.deepEqual(checks.splice(0), ids.slice(start, start + 8));
  }
});

test('photo worker retries from its cursor after a failed album read', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const ids = Array.from({ length: 9 }, (_, i) => i + 1);
  const { worker, checks, revision } = photoWorkerFixture(t, ids);
  await worker.sweep();
  assert.deepEqual(checks.splice(0), ids.slice(0, 8));
  revision.mock.mockImplementationOnce(async () => { throw Error('read failed'); });
  await worker.sweep();
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(checks, []);
  await worker.sweep();
  assert.deepEqual(checks, [9]);
});

test('photo worker wraps in the same sweep if the remaining articles disappear', async t => {
  const ids = Array.from({ length: 9 }, (_, i) => i + 1);
  const { worker, checks } = photoWorkerFixture(t, ids);
  await worker.sweep();
  assert.deepEqual(checks.splice(0), ids.slice(0, 8));
  ids.pop();
  await worker.sweep();
  assert.deepEqual(checks, ids);
});

test('photo worker still checks related albums if expired cache cleanup fails', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const { worker, checks } = photoWorkerFixture(t, [1], async () => { throw Error('cleanup failed'); });
  await worker.sweep();
  assert.deepEqual(checks, [1]);
  assert.equal(warning.mock.callCount(), 1);
});

test('photo worker shares concurrent sweeps and drains the active one before stopping', async t => {
  const { createWorker } = require('../lib/activity_photo_worker');
  t.mock.method(require('../lib/activity_archive_storage'), 'enabled', () => false);
  const release = Promise.withResolvers(), events = [];
  const db = { async query() {
    events.push('start');
    await release.promise;
    events.push('finish');
    return [[]];
  } };
  const worker = createWorker({ db, reports: new Map() });
  const jobs = [worker.sweep(), worker.sweep(), worker.stop().then(() => events.push('stop'))];
  worker.start(); // A restart must not reactivate a sweep that is still draining.
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all(jobs);
  assert.deepEqual(events, ['start', 'finish', 'stop']);
});

test('photo worker merges ticks during a failed sweep and retries on the next interval', async t => {
  const { createWorker } = require('../lib/activity_photo_worker');
  t.mock.method(require('../lib/activity_archive_storage'), 'enabled', () => false);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const warning = t.mock.method(console, 'warn', () => {});
  const first = Promise.withResolvers();
  let attempts = 0;
  const db = { async query(sql) {
    if (sql.includes('FROM projects p') && ++attempts === 1) return first.promise;
    return [[]];
  } };
  const worker = createWorker({ db, reports: new Map() });
  t.after(() => worker.stop());
  worker.start();
  worker.start();
  const running = worker.sweep();
  t.mock.timers.tick(300000);
  assert.equal(worker.sweep(), running);
  first.reject(Error('offline'));
  await assert.rejects(running, /offline/);
  assert.equal(warning.mock.callCount(), 1);
  t.mock.timers.tick(299999);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  assert.equal(attempts, 2);
  await worker.stop();
  t.mock.timers.tick(300000);
  assert.equal(attempts, 2);
});

test('photo worker restarts once after shutdown and resumes the pending articles', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const ids = Array.from({ length: 9 }, (_, i) => i + 1);
  const { worker, checks } = photoWorkerFixture(t, ids);
  worker.start();
  await worker.sweep();
  assert.deepEqual(checks.splice(0), ids.slice(0, 8));
  await worker.stop();
  t.mock.timers.tick(300000);
  await worker.sweep();
  assert.deepEqual(checks, []);
  worker.start(() => false);
  await worker.sweep();
  assert.deepEqual(checks, []);
  await worker.stop();
  worker.start(() => true);
  worker.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checks, [9]);
  t.mock.timers.tick(300000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checks, [9, ...ids.slice(0, 8)]);
});

test('worker uses a null-user reader, shares the page lock and advances past a failed full batch', async t => {
  const { createRelatedAlbums } = require('../lib/activity_related_albums');
  const activities = require('../lib/activity_assets');
  const assets = require('../lib/queries/activity_assets');
  const dao = require('../lib/queries/activity_related_albums');
  const conn = { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query() { return [[{ id: 1, blocks: [image(1), image(2)] }]]; } };
  const pool = { getConnection: async () => conn };
  const source = { orgId: 10, unitId: 20, projectId: 1, assetId: 1 };
  const project = { id: 1, organization_id: 10, unit_id: 20, albumDate: day };
  t.mock.method(assets, 'project', async () => project);
  t.mock.method(activities, 'album', async () => project);
  t.mock.method(activities, 'list', async (_, ctx, options) => {
    assert.deepEqual(options, { projectId: 1, unrestricted: true, lock: false });
    if (!ctx.workspace.userId) assert.deepEqual(ctx.workspace,
      { enabled: true, role: 'viewer', orgId: 10, unitId: 20, userId: null });
    return [{ id: 5, date: day, canEdit: !!ctx.workspace.userId, albums: [{ projectId: 1 }] }];
  });
  t.mock.method(assets, 'linkedArticles', async (_, scope, events, id, lock) => {
    assert.deepEqual([scope, events, lock], ['10:20', [5], false]);
    return [{ ...news, id: 1, eventId: 5, url: 'https://example.org/a' }];
  });
  t.mock.method(dao, 'targets', async () => [2, 3].map(projectId => ({ projectId, day })));
  t.mock.method(dao, 'photoRevisions', async () => new Map([2, 3].map(id => [id, { count: dao.PHOTO_SCAN_LIMIT }])));
  t.mock.method(dao, 'photos', async (_, ctx, ids) => ids.map(projectId => ({ id: projectId, projectId })));
  let now = Date.now(), scan;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(dao, 'scans', async () => new Map([[1, scan]]));
  t.mock.method(dao, 'claim', async () => true);
  t.mock.method(dao, 'finish', async (_, article, key, matches, next_run) => {
    scan = { fingerprint: article.fingerprint, scan_key: key, matches, next_run };
  });
  const calls = [];
  const worker = createRelatedAlbums({ pool, match: async ({ albums, onIncomplete }) => {
    calls.push(albums.map(a => a.projectId));
    onIncomplete(2);
    return [];
  } });
  const page = createRelatedAlbums({ pool, match: async () => [] });
  const ctx = { scope: '10:20', workspace: { enabled: true, role: 'manager', userId: 7, orgId: 10, unitId: 20 } };
  await Promise.all([worker.prepare(source), worker.prepare(source)]);
  assert.deepEqual(calls, [[2]]);
  now = scan.next_run;
  assert.equal(await worker.prepare(source), true);
  assert.deepEqual(calls, [[2], [3]]);
  assert.equal((await page.suggest(ctx, 1)).pending, true);
  assert.equal(await worker.prepare(source), false);
  await new Promise(resolve => setImmediate(resolve));
});
