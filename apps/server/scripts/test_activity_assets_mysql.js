// The workspace verifier provisions a scoped user. Standalone runs can opt in with a local test socket.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');
const express = require('express');
const { once } = require('node:events');
const socketPath = process.env.MAMAGE_ACTIVITY_TEST_SOCKET;
const runId = process.env.MAMAGE_ACTIVITY_TEST_RUN;
const activityDbTest = { skip: runId === undefined && !socketPath && 'Requires the isolated workspace verifier or MAMAGE_ACTIVITY_TEST_SOCKET' };
const sql = name => fs.readFileSync(path.join(__dirname, 'migrations', name + '.sql'), 'utf8');

function sandboxConnection() {
  if (runId !== undefined) {
    const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD } = process.env;
    const port = Number(DB_PORT);
    if (!/^[0-9a-f]{16}$/.test(runId) || DB_HOST !== '127.0.0.1' || !/^\d+$/.test(DB_PORT) ||
        port < 1 || port > 65535 || DB_USER !== `activity_${runId}` || !/^[0-9a-f]{48}$/.test(DB_PASSWORD)) {
      throw Error('Invalid isolated activity test configuration');
    }
    return { host: DB_HOST, port, user: DB_USER, password: DB_PASSWORD };
  }
  if (!socketPath || !path.isAbsolute(socketPath) || !fs.statSync(socketPath).isSocket()) throw Error('A local test socket is required');
  return { socketPath, user: 'root' };
}

async function seed(db) {
  await db.query(`CREATE TABLE projects (id INT UNSIGNED PRIMARY KEY, name VARCHAR(200), organization_id INT,
    unit_id INT, restricted_to_user_id INT, admin_id INT);
    INSERT INTO projects VALUES (1,'零一大讲堂',10,20,NULL,7),(2,'会务相册',10,20,NULL,8),
      (3,'其他小组',10,30,NULL,7),(4,'受限相册',10,20,8,8),(5,'其他组织',11,20,NULL,7);`);
  await db.query(sql('20260708_002_project_timeline_sections').split(';')[0]);
  await db.query("INSERT INTO project_timeline_sections(id,project_id,name) VALUES (11,1,'第16期'),(12,1,'第13期'),(21,2,'其他环节')");
  await db.query(sql('20261025_001_wechat_monitor'));
  await db.query(sql('20261013_003_shared_runtime').split(';')[0]);
  // All activity suites share this schema, including fixtures which only exercise the reader.
  const activityMigrations = [
    '20261226_001_activity_assets',
    '20261226_002_activity_intelligence',
    '20261226_003_activity_article_archives',
    '20261226_004_activity_web',
    '20261226_005_activity_web_photos',
    '20261226_006_activity_related_albums',
    '20261226_007_activity_article_layout',
    '20261226_008_activity_web_layout',
    '20261226_012_activity_article_images',
  ];
  for (const name of activityMigrations) {
    await db.query(sql(name));
    await db.query(sql(name));
  }
  await db.query(`ALTER TABLE projects ADD COLUMN event_date DATE NULL, ADD COLUMN description TEXT NULL,
    ADD COLUMN created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP;
    CREATE TABLE photos(id INT PRIMARY KEY, project_id INT, timeline_section_id INT, capture_time DATE,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY(project_id));`);
  for (const [n, scope] of [[1, '10:20'], [2, '10:30']]) {
    await db.query(`INSERT INTO wechat_monitor_articles (id,account_id,scope_key,canonical_key,source_url,title,author,
      published_at,identity_status,current_revision_id,first_seen_at,last_seen_at)
      VALUES (?,1,?,?,?,'创业企业的财务底层逻辑','测试',?,'biz_verified',?,1,1)`,
    [n, scope, String(n), 'https://mp.weixin.qq.com/s/demo-' + n, Date.parse('2025-10-10T01:00:00Z'), n]);
    await db.query(`INSERT INTO wechat_monitor_revisions (id,article_id,content_hash,blocks,plain_text,style_blocks,visual_features,metadata)
      VALUES (?,?,?,'[]','9月23日，零一大讲堂第十六期邀请雷江分享财务实务。','[]','{}','{}')`, [n, n, String(n)]);
  }
}

async function addPhotoFields(db) {
  await db.query(`ALTER TABLE photos ADD COLUMN organization_id INT DEFAULT 10, ADD COLUMN unit_id INT DEFAULT 20,
    ADD COLUMN thumb_url TEXT, ADD COLUMN url TEXT, ADD COLUMN type TEXT, ADD COLUMN playback_url TEXT,
    ADD COLUMN ocr_text TEXT`);
  await db.query(sql('20261226_014_activity_web_progress'));
}

async function sandbox(run, intelFeeds = new Map(), matchArticlePhotos, reports = new Map(), readImage, webScopes, matchRelatedPhotos, captureOverride) {
  const conn = { ...sandboxConnection(), charset: 'utf8mb4' };
  const name = 'mamage_activity_test_' + (runId ? runId + '_' : '') + crypto.randomBytes(8).toString('hex');
  const provisioner = await mysql.createConnection(conn);
  let db, server, created;
  try {
    await provisioner.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name]);
    created = true;
    db = mysql.createPool({ ...conn, database: name, multipleStatements: true });
    await seed(db);
    const app = express();
    app.use(express.json());
    const { createRouter } = require('../routes/activity_assets');
    const captureArchiveImages = async (pool, scope, article) => {
      const urls = [...new Set(article.blocks.filter(block => block.type === 'image').map(block => block.url))];
      if (!readImage) return { saved: 0, missing: urls.length };
      const digest = value => crypto.createHash('sha256').update(value).digest('hex');
      for (const url of urls) {
        const bytes = await readImage(scope, url);
        await pool.query('INSERT INTO activity_article_archive_images VALUES (?,?,?,?)', [article.id, digest(url), digest(bytes), bytes]);
      }
      return { saved: urls.length, missing: 0 };
    };
    app.use('/api/activity-assets', createRouter({ pool: db, intelFeeds, matchArticlePhotos, reports, captureArchiveImages: captureOverride || captureArchiveImages, webScopes,
      matchRelatedPhotos,
      currentMediaUser: async id => ({ id, organization_id: 10, role: 'editor' }),
      requirePermission: (req, res, next) => req.get('x-test-denied') ? res.sendStatus(403) : next(),
      resolveWorkspace: req => ({ userId: Number(req.get('x-test-user') || 7), enabled: true, orgId: 10, ownPhotosOnly: !!req.get('x-test-own'),
        unitId: Number(req.get('x-test-unit') || 20), role: req.get('x-test-role') || 'manager' }) }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await run(db, 'http://127.0.0.1:' + server.address().port);
  } finally {
    if (server) server.close();
    try {
      if (db) await db.end();
      if (created) await provisioner.query('DROP DATABASE ??', [name]);
    } finally { await provisioner.end(); }
  }
}

if (require.main === module && runId !== undefined) test('the activity database user cannot create schemas outside its literal prefix', async () => {
  const conn = await mysql.createConnection(sandboxConnection());
  const name = `mamageXactivity_test_${runId}_${crypto.randomBytes(8).toString('hex')}`;
  let created = false;
  try {
    await assert.rejects(async () => {
      await conn.query('CREATE DATABASE ??', [name]);
      created = true;
    }, { code: 'ER_DBACCESS_DENIED_ERROR' });
  } finally {
    try {
      if (created) await conn.query('DROP DATABASE ??', [name]);
    } finally { await conn.end(); }
  }
});

if (require.main === module) test('activity assets: migration, review, recovery, isolation, provenance and reverse lookup', activityDbTest, () => sandbox(async (db, base) => {
  async function api(path, method = 'GET', body, status = 200, headers = {}) {
    const res = await fetch(base + '/api/activity-assets' + path, { method, headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body) });
    const text = await res.text();
    assert.equal(res.status, status, method + ' ' + path + ' ' + text.slice(0, 200));
    return res.status === 403 ? {} : JSON.parse(text);
  }
  const member = { 'x-test-role': 'contributor', 'x-test-user': '8' };
  const other = { 'x-test-unit': '30' };
  const addEvent = '/albums/1/events';
  const searchPreview = q => '/search?preview=1&q=' + encodeURIComponent(q);
  const event = { name: '零一大讲堂第16期', sectionId: 11, date: '2025-09-23' };
  await api('/events', 'GET', undefined, 403, { 'x-test-denied': '1' });
  await api(searchPreview('财务'), 'GET', undefined, 403, { 'x-test-denied': '1' });
  await api('/events?photoIds=34,abc', 'GET', undefined, 400);
  for (const album of [3, 4, 5]) await api('/albums/' + album, 'GET', undefined, 404);
  await api(addEvent, 'POST', event, 403, member);
  await api(addEvent, 'POST', { ...event, date: '2025-02-29' }, 400);
  await api(addEvent, 'POST', { ...event, sectionId: 21 }, 400);
  const { id } = await api(addEvent, 'POST', event, 201);
  const root = '/events/' + id;
  await api(addEvent, 'POST', event, 409);
  const second = await api(addEvent, 'POST', { name: '零一大讲堂第13期', sectionId: 12 }, 201);
  assert.equal((await api('/albums/1')).events.length, 2);
  assert.equal((await api('/events?q=16')).events.length, 1);
  assert.equal((await api('/events', 'GET', undefined, 200, other)).events.length, 0);
  await api(root, 'GET', undefined, 404, other);
  const { candidates } = await api(root + '/candidates');
  assert.deepEqual(candidates.map(a => a.articleId), [1]);
  await api(root + '/assets', 'POST', { articleId: 2, revisionId: 2, state: 'linked' }, 409);
  await api(root + '/assets', 'POST', { articleId: 1, revisionId: 20, state: 'linked' }, 409);
  const excluded = await api(root + '/assets', 'POST', { articleId: 1, revisionId: 1, title: '伪造', state: 'excluded' }, 201);
  assert.deepEqual((await api(root + '/candidates')).candidates, []);
  assert.deepEqual((await api(root, 'GET', undefined, 200, member)).assets, []);
  const path = root + '/assets/' + excluded.id;
  const confirm = { previousState: 'pending', state: 'linked' };
  await api(path, 'PATCH', confirm, 409);
  await api(path, 'PATCH', { previousState: 'excluded', state: 'pending' });
  assert.deepEqual((await api(searchPreview('雷江'))).events, []);
  await api(root + '/material?assetId=' + excluded.id, 'GET', undefined, 404);
  await api(path, 'PATCH', confirm, 403, member);
  await api(path, 'PATCH', confirm);
  const sourceName = async () => (await api('/albums/1/articles')).articles.find(a => a.id === excluded.id).sourceLabel;
  assert.equal(await sourceName(), '测试');
  await db.query("UPDATE wechat_monitor_articles SET identity_status='name_matched' WHERE id=1");
  assert.equal(await sourceName(), undefined, '未核实的账号名称不作为刊用来源');
  await db.query("UPDATE wechat_monitor_articles SET identity_status='biz_verified' WHERE id=1");
  const text = (await api(root + '/material')).text;
  assert.match(text, /财务底层逻辑/);
  assert.doesNotMatch(text, /伪造/);
  assert.equal((await api('/events/' + second.id + '/material')).text, '');
  assert.equal((await api('/search?q=雷江')).events.length, 1);
  const [hit] = (await api(searchPreview('第16期 雷江'))).events;
  assert.equal(hit.id, id);
  assert.equal(hit.albums[0].sectionId, 11);
  assert.equal(hit.reports[0].id, excluded.id);
  assert.match(hit.reports[0].excerpt, /雷江/);
  assert.ok(hit.reports[0].excerpt.length <= 120);
  assert.deepEqual((await api(searchPreview('雷江'), 'GET', undefined, 200, other)).events, []);
  const one = await api(root + '/material?assetId=' + excluded.id);
  assert.ok(one.hasOriginal);
  assert.match(one.text, /雷江/);
  assert.equal((await api(root + '/material?sources=1')).sources.length, 1);
  assert.deepEqual((await api('/search?q=雷江', 'GET', undefined, 200, other)).events, []);
  const manual = { url: 'https://example.org/report?utm_source=abc', title: '活动前瞻', channel: '官网新闻', state: 'linked' };
  await api(root + '/assets', 'POST', { ...manual, url: 'javascript:alert(1)' }, 400);
  await api(root + '/assets', 'POST', { ...manual, url: 'https://test:pass@example.org' }, 400);
  const added = await api(root + '/assets', 'POST', manual, 201);
  assert.equal(added.state, 'pending');
  await api('/albums/1/articles/' + added.id, 'GET', undefined, 404);
  await api(root + '/assets', 'POST', { ...manual, url: 'https://example.org/report' }, 409);
  assert.equal((await api(root + '/material')).text, text);
  assert.deepEqual((await api('/search?q=活动前瞻')).events, []);
  const change = root + '/assets/' + added.id;
  const races = await Promise.all(['linked', 'excluded'].map(state => fetch(base + '/api/activity-assets' + change, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...confirm, state }) })));
  assert.deepEqual(races.map(r => r.status).sort(), [200, 409]);
  if ((await api(root)).assets.find(a => a.id === added.id).state === 'excluded') {
    await api(change, 'PATCH', { previousState: 'excluded', state: 'pending' });
    await api(change, 'PATCH', confirm);
  }
  await api('/albums/2/events', 'POST', { eventId: id }, 201);
  const result = await api('/search?q=' + encodeURIComponent(manual.url));
  assert.deepEqual((await api(searchPreview('雷江 活动前瞻'))).events, [], '不能拼接同场不同报道的证据');
  assert.equal((await api(searchPreview(manual.url))).events[0].reports[0].id, added.id);
  assert.equal(result.events[0].albums.length, 2);
  assert.equal(result.events[0].reports.length, 1);
  await db.query('UPDATE wechat_monitor_articles SET current_revision_id=NULL WHERE id=1');
  assert.equal(await sourceName(), undefined, '其他版本的署名不能替代存档来源');
  assert.match((await api(root + '/material')).text, /原文已有更新/);
  await db.query('DELETE FROM project_timeline_sections WHERE id=11');
  const album = (await api('/albums/1')).events.find(e => e.id === id);
  assert.equal(album.needsReview, true);
  assert.equal(album.sectionId, 11);
  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=2');
  await api(root, 'GET', undefined, 404);
  assert.deepEqual((await api('/search?q=雷江')).events, []);
  assert.deepEqual((await api(searchPreview('雷江'))).events, []);
  await api(root + '/material?assetId=' + excluded.id, 'GET', undefined, 404);
  await db.query('UPDATE projects SET restricted_to_user_id=NULL WHERE id=2');
  await api('/albums/2/events/' + id, 'DELETE');
  await api(addEvent + '/' + id, 'DELETE');
  await api(root, 'GET', undefined, 404);
  assert.deepEqual((await api('/events?q=16')).events, []);
  assert.equal((await api('/events?q=16&attach=1')).events.length, 1);
  await api(addEvent, 'POST', { eventId: id, sectionId: 12 }, 201);
  assert.equal((await api(root)).assets.length, 2);
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM activity_history WHERE event_id=?', [id]);
  assert.ok(n >= 9);
}));

if (require.main === module) test('concurrent whole-album creation with no date writes one event and one history entry', activityDbTest, () => sandbox(async (db, base) => {
  const endpoint = base + '/api/activity-assets/albums/1/events';
  const post = () => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '整册活动' }) });
  const results = await Promise.all([post(), post()]);
  assert.deepEqual(results.map(res => res.status).sort(), [201, 409]);
  assert.equal((await results.find(res => res.status === 409).json()).error, 'DUPLICATE_ACTIVITY');
  const { id } = await results.find(res => res.status === 201).json();
  const [[{ total }]] = await db.query('SELECT COUNT(*) AS total FROM activity_events');
  assert.equal(total, 1);
  const [bindings] = await db.query('SELECT project_id, section_id FROM activity_albums WHERE event_id=?', [id]);
  assert.deepEqual(bindings, [{ project_id: 1, section_id: null }]);
  const [history] = await db.query('SELECT action FROM activity_history WHERE event_id=?', [id]);
  assert.deepEqual(history, [{ action: 'create' }]);
}));

if (require.main === module) test('album article edits are atomic, scoped to the selected event and reversible', activityDbTest, () => sandbox(async (db, base) => {
  async function api(path, method = 'GET', body, status = 200, headers = {}) {
    const res = await fetch(base + '/api/activity-assets' + path, { method,
      headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, [path, data.error, data.message].join(' '));
    return data;
  }
  const rail = '/albums/1/articles';
  const viewer = { 'x-test-role': 'contributor', 'x-test-user': '8' };
  const input = { title: '补录测试稿', url: 'https://example.org/news?utm_medium=feed', channel: '其他' };
  const target = event => ({ eventId: event.id, version: event.version });
  await api(rail, 'POST', input, 403, viewer);
  await api(rail, 'POST', { ...input, title: ' ' }, 400);
  await api(rail, 'POST', { ...input, url: 'https://test.invalid/?token=test' }, 400);
  assert.equal((await api('/albums/1')).events.length, 0, 'a failed first addition must not create an empty event');
  const saved = await api(rail, 'POST', { ...input, state: 'excluded', articleId: 2, blocks: [{ text: '伪造' }] }, 201);
  assert.equal(saved.state, 'linked');
  const article = rail + '/' + saved.id;
  const list = await api(rail);
  assert.equal(list.canReview, true);
  assert.equal(list.articles[0].url, 'https://example.org/news');
  const event = list.editableEvents[0];
  assert.equal(event.name, '零一大讲堂');
  assert.equal(event.id, list.articles[0].eventId);
  assert.equal(event.albumCount, 1);
  const root = '/events/' + event.id;
  const scope = target(event);
  assert.equal((await api(rail, 'GET', undefined, 200, viewer)).editableEvents, undefined);
  assert.deepEqual((await api(article)).blocks, []);
  await api(rail, 'POST', input, 409);
  await api(rail, 'POST', { ...scope, ...input, url: list.articles[0].url }, 409);
  await api(article, 'DELETE', scope, 403, viewer);
  await api(article, 'DELETE', scope, 404, { 'x-test-unit': '30' });
  await api('/albums/2/articles/' + saved.id, 'DELETE', scope, 404);
  await api('/albums/2/articles', 'POST', { ...scope, ...input }, 404);
  await api('/albums/2/events', 'POST', { eventId: event.id }, 201);
  await api(article, 'DELETE', scope, 409); // A second album was attached after the editor saw the confirmation.
  const shared = (await api(rail)).editableEvents[0];
  assert.equal(shared.albumCount, 2);
  const other = await api('/albums/1/events', 'POST', { name: '第二场', sectionId: 12 }, 201);
  const second = target((await api(rail)).editableEvents.find(e => e.id === other.id));
  await api(article, 'DELETE', second, 404);
  await api(rail, 'POST', { ...input, ...second }, 201);
  const removed = await api(article, 'DELETE', target(shared));
  assert.equal(removed.state, 'excluded');
  await api(article, 'DELETE', target(shared), 409);
  await api(article, 'GET', undefined, 404);
  assert.equal((await api('/albums/2/articles')).articles.length, 0);
  assert.equal((await api(root + '/material')).text, '');
  assert.deepEqual((await api('/search?q=补录测试稿')).events.map(e => e.id), [other.id]);
  const readd = { ...input, ...target(shared), title: '不能覆盖原文' };
  assert.equal((await api(rail, 'POST', readd, 409)).error, 'ARTICLE_EXCLUDED');
  await api(rail, 'POST', { ...readd, previousState: 'pending' }, 409);
  assert.equal((await api(rail, 'POST', { ...readd, previousState: 'excluded' }, 201)).id, saved.id);
  assert.match((await api(root + '/material')).text, /补录测试稿/);
  const draft = { ...input, url: 'https://example.org/draft' };
  const pending = await api(root + '/assets', 'POST', draft, 201);
  assert.equal((await api(rail, 'POST', { ...draft, ...target(shared) }, 409)).error, 'ARTICLE_PENDING');
  assert.equal((await api(rail, 'POST', { ...draft, ...target(shared), previousState: 'pending' }, 201)).id, pending.id);
}));

if (require.main === module) test('whole-album report from a scoped catalog stays private until reviewed', activityDbTest, async () => {
  const { reportCatalog } = require('../lib/activity_reports');
  const title = '共青团春山学院第一次代表大会胜利召开';
  const url = 'https://www.sohu.com/a/1111111111_222222222';
  const image = 'https://q2.itc.cn/q_70/images03/20250715/0123456789abcdef0123456789abcdef.jpeg';
  const report = { title, url, publishedAt: '2025-07-15', illustrationUrls: [image],
    blocks: [{ type: 'paragraph', text: '独有正文检索词' }, { type: 'image', url: image }, { type: 'caption', text: '图注' }] };
  const catalog = reportCatalog({ '10:20': [report], '10:30': [report] });
  const entry = catalog.get('10:20').get(url);
  const key = entry.reportKey;
  const otherKey = catalog.get('10:30').get(url).reportKey;
  assert.notEqual(key, otherKey);
  assert.throws(() => reportCatalog({ '10:20': [report, report] }));
  assert.throws(() => reportCatalog({ '*': [report] }));
  const requests = [];
  await sandbox(async (db, base) => {
    await addPhotoFields(db);
    await db.query(`INSERT INTO photos(id,project_id,type) VALUES (10,1,'image'),(11,1,'video');
      UPDATE projects SET name='2025 团代会',description=? WHERE id=1`,
    [title + '\n7月14日下午，共青团春山学院第一次代表大会在报告厅召开。']);
    const viewer = { 'x-test-role': 'contributor', 'x-test-user': '8' };
    async function api(path, body, status = body ? 201 : 200, headers = {}) {
      const res = await fetch(base + '/api/activity-assets' + path, { method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      assert.equal(res.status, status, path);
      return res.json();
    }
    const album = '/albums/1';
    const hints = await api(album);
    assert.deepEqual(hints.suggestedEvent, { name: '2025 团代会', date: '2025-07-14' });
    assert.deepEqual(hints.monitorHints.map(a => a.reportKey), [key]);
    assert.equal(JSON.stringify(hints).includes(image), false);
    assert.equal((await api(album, undefined, 200, viewer)).monitorHints, undefined);
    assert.deepEqual(await api(album + '/articles'), { articles: [], canReview: true });
    assert.deepEqual(await api(album + '/articles', undefined, 200, viewer), { articles: [] });
    const event = await api(album + '/events', hints.suggestedEvent);
    const root = '/events/' + event.id;
    const review = { reportKey: key, state: 'linked' };
    await api(root + '/assets', { ...review, intelId: 1 }, 400);
    await api(root + '/assets', { ...review, reportKey: otherKey }, 409);
    await api(root + '/assets', review, 403, viewer);
    assert.deepEqual((await api(root + '/candidates')).candidates.map(c => c.reportKey), [key]);
    const linked = await api(root + '/assets', { ...review, title: '改写', url: 'https://example.org/', illustrationUrls: [],
      blocks: [{ type: 'paragraph', text: '篡改' }] });
    assert.equal((await api('/search?q=独有正文检索词')).events.length, 1);
    await api(root + '/assets', review, 409);
    assert.deepEqual((await api(root + '/candidates')).candidates, []);
    assert.equal((await api(root)).assets[0].sourceLabel, '搜狐转载');
    const result = await api(album + '/articles', undefined, 200, viewer);
    assert.equal(result.articles[0].title, title);
    assert.equal(result.articles[0].url, url);
    assert.equal(result.articles[0].sourceLabel, '搜狐转载');
    assert.equal(JSON.stringify(result).includes(image), false);
    assert.equal(requests.length, 0);
    await api(album + '/article-photos');
    assert.deepEqual(requests[0].photos.map(p => p.id), [10]);
    assert.deepEqual(requests[0].articles[0].illustrationUrls, [image]);
    // Drop the input manifest. Existing approved text, order and protected images still work.
    catalog.get('10:20').clear();
    const reader = album + '/articles/' + linked.id;
    const detail = await api(reader, undefined, 200, viewer);
    assert.deepEqual(detail.blocks.map(b => b.type), ['paragraph', 'image', 'caption']);
    assert.equal(detail.blocks[0].text, '独有正文检索词');
    assert.equal(JSON.stringify(detail).includes(image), false);
    const imageKey = detail.blocks[1].key;
    assert.match(imageKey, /^[0-9a-f]{64}$/);
    const bytes = reader + '/images/' + imageKey;
    const res = await fetch(base + '/api/activity-assets' + bytes, { headers: viewer });
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.match(res.headers.get('cache-control'), /private, no-store/);
    assert.equal(await res.text(), 'image-data');
    await api(reader + '/images/' + 'a'.repeat(64), undefined, 404);
    for (const endpoint of [reader, bytes]) {
      await api(endpoint, undefined, 404, { 'x-test-unit': '30' });
      await api(endpoint.replace('/albums/1/', '/albums/2/'), undefined, 404);
    }
    const [target] = (await api(album + '/articles')).editableEvents;
    const remove = await fetch(base + '/api/activity-assets' + reader, { method: 'DELETE',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventId: target.id, version: target.version }) });
    assert.equal(remove.status, 200);
    catalog.get('10:20').set(url, entry);
    assert.deepEqual((await api(root + '/candidates')).candidates, []);
    await api(reader, undefined, 404);
    await api(bytes, undefined, 404);
    assert.deepEqual(await api('/search?q=独有正文检索词'), { events: [] });
  }, new Map(), input => { requests.push(input); return { matches: [] }; }, catalog, async (scope, url) => {
    assert.equal(scope, '10:20');
    assert.equal(url, image);
    return Buffer.from('image-data');
  });
});

if (require.main === module) test('a WeChat reading copy restores only a verified layout and indexes the missing text', activityDbTest, async () => {
  const { reportCatalog } = require('../lib/activity_reports');
  const { wechatContent } = require('../lib/activity_article_content');
  const url = 'https://mp.weixin.qq.com/s/demo-1';
  const image = 'https://mmbiz.qpic.cn/album/640?wx_fmt=jpeg';
  const title = '创业企业的财务底层逻辑';
  const wechatBlocks = ['<p style="color:#125">独立检索词</p>', '<img src="' + image + '">',
    '<p>会后交流</p>', '<img src="' + image + '">'];
  const { blocks } = wechatContent({ title, blocks: wechatBlocks });
  const catalog = reportCatalog({ '10:20': [{ title, url, publisher: '测试', publishedAt: '2025-10-10', blocks, wechatBlocks }] });
  await sandbox(async (db, base) => {
    const root = base + '/api/activity-assets';
    const reader = root + '/albums/1/articles/1';
    const read = async () => (await fetch(reader)).json();
    const manifest = [{ type: 'image', url: image }, { type: 'image', url: image }];
    await db.query(`INSERT INTO activity_events (id,scope_key,name,event_date,created_by) VALUES (1,'10:20','大会','2025-09-23',7);
      INSERT INTO activity_albums (event_id,project_id) VALUES (1,1);
      INSERT INTO activity_assets (id,event_id,article_id,revision_id,channel,title,source_url,url_hash,published_at,state)
        VALUES (1,1,1,1,'公众号',?,?,'1','2025-10-10','linked');
      UPDATE wechat_monitor_revisions SET blocks=?,plain_text='' WHERE id=1;
      INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,?,'')`,
    [title, url, JSON.stringify(wechatBlocks), JSON.stringify(manifest)]);
    assert.equal((await fetch(reader, { headers: { 'x-test-unit': '30' } })).status, 404);
    const query = root + '/search?q=' + encodeURIComponent('独立检索词');
    const [[before]] = await db.query('SELECT blocks,plain_text,wechat_layout FROM activity_article_archives WHERE asset_id=1');
    for (const suffix of ['', '&preview=1']) {
      const response = await (await fetch(query + suffix)).json();
      assert.deepEqual(response.events.map(event => event.albums[0].projectId), [1]);
      if (suffix) assert.match(response.events[0].reports[0].excerpt, /独立检索词/);
      const denied = await (await fetch(query + suffix, { headers: { 'x-test-unit': '30' } })).json();
      assert.deepEqual(denied.events, []);
    }
    const [[after]] = await db.query('SELECT blocks,plain_text,wechat_layout FROM activity_article_archives WHERE asset_id=1');
    assert.deepEqual(after, before, 'Search must not repair archives as a side effect');
    const original = await read();
    assert.match(original.layout, /color:\s*#125/);
    assert.doesNotMatch(JSON.stringify(original), /mmbiz|wx-img/);
    assert.equal(original.blocks.length, 4);
    assert.equal(original.blocks[1].key, original.blocks[3].key);
    assert.equal((await (await fetch(root + '/search?q=独立检索词')).json()).events.length, 1);
    catalog.get('10:20').clear();
    assert.deepEqual(await read(), original);

    // Older, full-text copies can inherit styles only from the same content.
    await db.query('UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1', [JSON.stringify(wechatBlocks)]);
    await db.query('UPDATE activity_article_archives SET wechat_layout=NULL WHERE asset_id=1');
    assert.deepEqual(await read(), original);
    for (const previous of [[{ type: 'image', url: image + '&other=1' }], [{ type: 'paragraph', text: '已确认的不同版本' }]]) {
      await db.query('UPDATE activity_article_archives SET wechat_layout=NULL,blocks=? WHERE asset_id=1', [JSON.stringify(previous)]);
      const current = await read();
      assert.equal(current.layout, undefined);
      assert.equal(current.blocks.length, 1);
    }
    await db.query(`UPDATE activity_article_archives SET wechat_layout=NULL,blocks=?,plain_text='' WHERE asset_id=1;
      UPDATE wechat_monitor_revisions SET blocks=?,plain_text='从同一版本保留的纯文本' WHERE id=1`,
    [JSON.stringify(manifest), JSON.stringify(wechatBlocks.filter(block => block.startsWith('<img')))]);
    const partial = await read();
    assert.equal(partial.partial, true);
    assert.equal(partial.blocks[0].text, '从同一版本保留的纯文本');
    assert.equal(partial.blocks[1].key, original.blocks[1].key);
  }, new Map(), undefined, catalog);
});

module.exports = { sandbox, addPhotoFields, activityDbTest };

if (require.main === module) test('removed report blocks automatic copies in its event, but still allows a deliberate link', activityDbTest, async () => {
  const { reportCatalog } = require('../lib/activity_reports');
  const { targets } = require('../lib/queries/activity_web');
  const scope = '10:20', eventDate = '2026-06-01', name = '潮汐大讲堂 · 第十六期';
  const title = '海岚大学第16期潮汐大讲堂开讲';
  const lead = '2026年6月1日，海岚大学举办第十六期潮汐大讲堂。';
  const body = lead + '科研团队带来深海浮标，现场演示如何用传感器测量海水盐度。学生分组完成了标定实验，随后把观测数据绘成图表，并讨论了海洋环境的季节变化。';
  const original = 'https://www.sohu.com/a/1111111111_222222222';
  const copy = 'https://www.sohu.com/a/1111111112_222222222';
  const different = 'https://www.sohu.com/a/1111111113_222222222';
  const webCopy = 'https://news.example.org/reprint';
  const image = 'https://q2.itc.cn/q_70/images03/20250715/0123456789abcdef0123456789abcdef.jpeg';
  const report = (url, text) => ({ title, url, publishedAt: eventDate, illustrationUrls: [image],
    blocks: [{ type: 'paragraph', text }, { type: 'image', url: image }] });
  const reports = reportCatalog({ [scope]: [
    report(original, body), report(copy, body.replace('学生分组', '\n学生分组')),
    report(different, body.replace('海洋环境的季节变化', '仪器校准误差')),
  ] });
  const webConfig = { organization: '海岚大学', projects: [1, 2], dailyLimit: 2 };
  await sandbox(async (db, base) => {
    await addPhotoFields(db);
    await db.query('INSERT INTO photos(id,project_id) VALUES (11,1),(12,2)');
    async function api(path, method = 'GET', body, status = 200) {
      const res = await fetch(base + '/api/activity-assets' + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, status, path);
      return res.json();
    }
    const first = await api('/albums/1/events', 'POST', { name, date: eventDate }, 201);
    const second = await api('/albums/2/events', 'POST', { name, date: eventDate }, 201);
    const rail = '/albums/1/articles', event = '/events/' + first.id;
    const saved = await api(event + '/assets', 'POST',
      { reportKey: reports.get(scope).get(original).reportKey, state: 'linked' }, 201);

    const [job] = await targets(db, scope, webConfig, { projectId: 1, eventId: first.id });
    const candidateKey = 'c'.repeat(64);
    await db.query(`INSERT INTO activity_web_candidates
      (scope_key,project_id,event_id,fingerprint,candidate_key,title,source_url,published_at,reason,plain_text,blocks,partial,discovered_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [scope, 1, first.id, job.fingerprint, candidateKey, title, webCopy, eventDate, lead, body,
      JSON.stringify([{ type: 'paragraph', text: body }]), 0, 1]);
    assert.equal((await api(rail)).pendingWeb, 1);
    const [target] = (await api(rail)).editableEvents;
    const binding = { eventId: target.id, version: target.version };
    await api(rail + '/' + saved.id, 'DELETE', binding);
    assert.equal((await api(rail)).pendingWeb, undefined);
    assert.deepEqual((await api(event + '/candidates')).candidates.map(row => row.url), [different]);
    assert.equal((await api('/events/' + second.id + '/candidates')).candidates.some(row => row.url === copy), true);
    await api(event + '/assets', 'POST', { reportKey: candidateKey, state: 'linked' }, 409);
    await api(event + '/assets', 'POST',
      { reportKey: reports.get(scope).get(copy).reportKey, state: 'linked' }, 409);

    const selected = await api(rail, 'POST', { ...binding, url: webCopy }, 201);
    assert.equal((await api(rail + '/' + selected.id)).blocks[0].text, body);
    const restored = await api(rail, 'POST', { ...binding, url: original, previousState: 'excluded' }, 201);
    assert.equal(restored.id, saved.id);
  }, new Map(), null, reports, null, new Map([[scope, webConfig]]));
});
