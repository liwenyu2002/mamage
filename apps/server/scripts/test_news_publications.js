const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { parse } = require('node:querystring');
const express = require('express');

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT, organization_id INTEGER, active_unit_id INTEGER, view_organization_photos INTEGER);
  INSERT INTO users VALUES (1,'editor',10,7,1),(2,'editor',10,7,1),(3,'editor',10,7,1),
    (4,'editor',20,NULL,1),(5,'editor',20,NULL,1);
  CREATE TABLE role_permissions (role TEXT, permission TEXT);
  INSERT INTO role_permissions VALUES ('editor','ai.generate');
  CREATE TABLE organization_units (id INTEGER, organization_id INTEGER, archived_at TEXT);
  INSERT INTO organization_units VALUES (7,10,NULL),(8,10,NULL);
  CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
  CREATE TABLE organization_unit_memberships (unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);
  INSERT INTO organization_unit_memberships VALUES (7,1,'editor',NULL),(7,2,'manager',NULL),(7,3,'viewer',NULL),
    (8,1,'editor',NULL),(8,2,'editor','2026-01-01');
  CREATE TABLE news_publications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id INTEGER, unit_id INTEGER, created_by INTEGER,
    unit_scope_id INTEGER AS (COALESCE(unit_id,0)),
    personal_scope_id INTEGER AS (CASE WHEN unit_id IS NULL THEN created_by ELSE 0 END),
    platform TEXT, title TEXT, body TEXT, url TEXT, published_on TEXT, content_hash BLOB, url_hash BLOB,
    UNIQUE(organization_id,unit_scope_id,personal_scope_id,content_hash),
    UNIQUE(organization_id,unit_scope_id,personal_scope_id,url_hash));
`);
const pool = {
  async query(sql, params) {
    const statement = db.prepare(sql);
    if (sql.startsWith('SELECT')) return [statement.all(...params)];
    try {
      const result = statement.run(...params);
      return [{ insertId: result.lastInsertRowid, affectedRows: result.changes }];
    } catch (error) {
      if (error.errcode === 2067) error.code = 'ER_DUP_ENTRY';
      throw error;
    }
  },
};

function mock(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
mock('../db', { pool });
mock('../lib/request_user', { bearerUserId: req => req.actor });
const { requirePermission } = require('../lib/permissions');
const { resolveWorkspace, sendWorkspaceError } = require('../lib/workspace_access');
const router = express.Router();
require('../routes/news_publications').registerNewsPublicationRoutes(router, { pool, requirePermission, resolveWorkspace, sendWorkspaceError });
const previous = process.env.ORGANIZATION_UNITS_ACTIVE;
process.env.ORGANIZATION_UNITS_ACTIVE = '1';
beforeEach(() => db.exec('DELETE FROM news_publications'));
after(() => {
  db.close();
  if (previous === undefined) delete process.env.ORGANIZATION_UNITS_ACTIVE;
  else process.env.ORGANIZATION_UNITS_ACTIVE = previous;
});

function request(method, suffix = '', { actor = 1, unit = '7', body } = {}) {
  const req = { method, url: '/publications' + suffix, query: parse(suffix.split('?')[1]), actor, body,
    get: name => name === 'x-mamage-unit-id' ? unit : undefined };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set(name, value) { if (name === 'Cache-Control') this.cache = value; return this; },
      json(data) { resolve({ status: this.statusCode, data, cache: this.cache }); },
    };
    router.handle(req, res, error => reject(error || Error('Unmatched publication route')));
  });
}

const article = { platform: 'wechat_article', title: '校园开放日', body: '首场交流。\n\n学生演示了新作品。',
  url: 'https://news.invalid/read?id=3&n=2', publishedOn: '2024-02-29' };
const save = (changes = {}, options = {}) => request('POST', '', { ...options, body: { ...article, ...changes } });

test('editors share immutable text, but only the creator can remove it', async () => {
  const created = await save();
  assert.equal(created.status, 201);
  const { id } = created.data;
  assert.ok(Number.isSafeInteger(id) && id > 0);
  assert.deepEqual(created.data, { ...article, id, canRemove: true, excerpt: '首场交流。 学生演示了新作品。' });
  const peer = { actor: 2 };
  const path = '/' + id;
  const detail = await request('GET', path, peer);
  assert.equal(detail.cache, 'private, no-store');
  assert.deepEqual(detail.data, { ...created.data, canRemove: false });
  const { body, ...summary } = detail.data;
  assert.deepEqual((await request('GET', '', peer)).data, { items: [summary], hasMore: false });
  assert.equal((await request('DELETE', path, peer)).status, 404);
  assert.deepEqual((await request('GET', path)).data, created.data);
  const removed = await Promise.all([request('DELETE', path), request('DELETE', path)]);
  assert.deepEqual(removed.map(r => r.status).sort(), [200, 404]);
  assert.deepEqual(removed.find(r => r.status === 200).data, { ok: true });
  assert.equal((await request('GET', path)).status, 404);
  assert.equal((await save()).status, 201);
});

test('explicit membership, organization and private legacy scopes apply to every operation', async () => {
  const { id } = (await save()).data;
  for (const [method, suffix] of [['GET',''], ['GET','/' + id], ['POST',''], ['DELETE','/' + id]]) {
    for (const [actor, unit, status] of [[1,null,400], [1,'07',400], [3,'7',403], [2,'8',403], [4,'7',403]]) {
      assert.equal((await request(method, suffix, { actor, unit, body: article })).status, status);
    }
  }
  for (const options of [{ unit: '8' }, { actor: 4, unit: 'legacy' }, { actor: 5, unit: 'legacy' }]) {
    assert.deepEqual((await request('GET', '?q=校园', options)).data.items, []);
    assert.equal((await request('GET', '/' + id, options)).status, 404);
    assert.equal((await request('DELETE', '/' + id, options)).status, 404);
    const local = await save({}, options);
    assert.equal(local.status, 201);
    const duplicate = await save({}, options);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.existingId, local.data.id);
    assert.notEqual(duplicate.data.existingId, id);
  }
  const legacy = { actor: 4, unit: 'legacy' };
  const personal = (await request('GET', '', legacy)).data.items;
  assert.equal(personal.length, 1);
  assert.equal((await request('GET', '/' + personal[0].id, { ...legacy, actor: 5 })).status, 404);
  db.exec('UPDATE users SET organization_id=30 WHERE id=4');
  assert.deepEqual((await request('GET', '', legacy)).data.items, []);
  assert.equal((await save({}, legacy)).status, 201);
});

test('concurrent adds use both the original URL and the platform snapshot as unique keys', async () => {
  const replies = await Promise.all([save(), save({}, { actor: 2 })]);
  assert.deepEqual(replies.map(r => r.status).sort(), [201, 409]);
  const savedId = replies.find(r => r.status === 201).data.id;
  assert.equal(replies.find(r => r.status === 409).data.existingId, savedId);
  assert.equal((await save({ url: '' })).data.existingId, savedId);
  assert.equal((await save({ title: '平台修改过的标题' })).data.existingId, savedId);
  assert.equal((await save({ body: '另一个版本', url: article.url.replace('news', 'NEWS') })).status, 409);
  assert.equal((await save({ url: '', publishedOn: '', body: article.body.replaceAll('\n', '\r\n') })).status, 409);
  assert.equal((await save({ url: '', platform: 'weibo' })).status, 201);
  assert.equal((await save({ url: '', title: '另一篇' })).status, 201);
});

test('one scoped lookup resolves duplicate copies, preferring the URL over a different content match', async t => {
  const first = (await save()).data;
  const second = (await save({ body: '同题的另一篇', url: article.url + '&edition=2' })).data;
  const query = t.mock.method(pool, 'query');
  for (const [url, expected] of [[article.url + '&edition=3', first.id], [second.url, second.id], ['', first.id]]) {
    query.mock.resetCalls();
    const duplicate = await save({ url }, { actor: 2 });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.existingId, expected);
    const reads = query.mock.calls.filter(({ arguments: [sql] }) => sql.includes('FROM news_publications'));
    assert.equal(reads.length, 1);
  }
});

test('tracked originals share one public URL for storage, duplicate checks and exact lookup', async () => {
  const note = '0123456789abcdef01234567';
  const cases = [
    ['http://mp.weixin.qq.com/s/open?sessionid=sample#rd', 'https://mp.weixin.qq.com/s/open'],
    ['https://mp.weixin.qq.com/s?mid=12&__biz=a&idx=1&sn=b&pass_ticket=sample#rd',
      'https://mp.weixin.qq.com/s?__biz=a&mid=12&idx=1&sn=b'],
    ['http://xhslink.com/o/Abc?xsec_token=sample#token=sample', 'https://xhslink.com/o/Abc'],
    ['https://xiaohongshu.com/discovery/item/' + note + '?access_token=sample',
      'https://www.xiaohongshu.com/explore/' + note],
  ];
  for (const [url, clean] of cases) {
    const created = await save({ url, title: clean });
    assert.equal(created.status, 201);
    assert.equal(created.data.url, clean);
    assert.equal((await save({ url: clean, body: '修订稿' })).status, 409);
    for (const q of [url, clean]) {
      const result = await request('GET', '?q=' + encodeURIComponent(q));
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.items.map(item => [item.id, item.url]), [[created.data.id, clean]]);
    }
  }
});

test('reject private or invalid originals on both add and URL lookup', async () => {
  for (const url of [
    'https://@news.invalid/', 'https://news.invalid/\u200bpost', 'https://news.invalid/api/image/1?ma=sample',
    'https://news.invalid/download?ma=sample', 'https://news.invalid/?next=%2Fread%3Ftoken%3Dsample',
    'https://news.invalid/?ACCESS%5ftoken=sample', 'https://news.invalid/#/login?api-key=sample',
    'https://news.invalid/#token=sample?from=share', 'https://news.invalid/?id=1#X-Amz-Signature=sample',
    'https://news.invalid/?xsec_token=sample', 'https://mp.weixin.qq.com/s?signature=sample',
    'https://mp.weixin.qq.com/s?__biz=a&mid=12&idx=1&sn=b%3Ftoken%3Dsample', 'https://xhslink.com/m/invalid',
  ]) {
    assert.equal((await save({ url })).status, 400);
    assert.equal((await request('GET', '?q=' + encodeURIComponent(url))).status, 400);
  }
  assert.deepEqual((await request('GET')).data.items, []);
});

test('plain text may include public references and emoji but no media, hidden markup or private links', async () => {
  for (const text of ['现场 PHOTO:3', '现场 PHOTO:local-3', '图 /uploads/a', '图 /api/image/1',
    '前<!-- 内部标记 -->后', '文<b>稿</b>', '![说明][图]', '图 data:image/png;base64,abc',
    '字\u200b', '字\u007f', '\u200d', '字\ud800', '详情 https://news.invalid/?token=sample',
    '现场 https://xhslink.com/o/Abc?xsec_token=sample', '详情 https://a:b@news.invalid/']) {
    assert.equal((await save({ title: text })).status, 400);
    assert.equal((await save({ body: text })).status, 400);
  }
  for (const body of [article.url, '（https://news.invalid/a）\n【HTTPS://news.invalid/b】。', 'https://news.invalid/ \u200d']) {
    assert.equal((await save({ body })).status, 400);
  }
  const body = '👩‍🎓 开放日\r\n\r\n详情见 https://news.invalid/a?id=3#time';
  const created = await save({ body });
  assert.equal(created.status, 201);
  assert.equal(created.data.body, body.replaceAll('\r\n', '\n'));
});

test('newest first, 12 per page, literal search across full text or exact original URL', async () => {
  const first = (await save()).data;
  const body = '文'.repeat(119) + '🎉' + '稿'.repeat(19875) + '末尾%_';
  const recent = [];
  for (let i = 0; i < 12; i++) {
    const created = await save({ platform: 'other', title: '稿件' + i, body, url: undefined, publishedOn: undefined });
    assert.equal(created.status, 201);
    assert.equal(created.data.excerpt, '文'.repeat(119) + '🎉');
    recent.unshift(created.data.id);
  }
  const list = async query => (await request('GET', '?' + query)).data;
  const page = await list('page=1');
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.items.map(row => row.id), recent);
  assert.deepEqual(page.items[0], { id: recent[0], platform: 'other', title: '稿件11', url: '', publishedOn: '',
    excerpt: '文'.repeat(119) + '🎉', canRemove: true });
  assert.equal((await list('page=2')).items[0].id, first.id);
  assert.equal((await list('page=2')).hasMore, false);
  assert.deepEqual(await list('q=末尾%25_&platform=other'), { ...page, hasMore: false });
  assert.equal((await list('q=开放')).items.length, 1);
  assert.equal((await list('q=开放&platform=weibo')).items.length, 0);
  assert.equal((await list('q=news.invalid')).items.length, 0);
  assert.equal((await list('q=' + encodeURIComponent(article.url.split('&')[0]))).items.length, 0);
  assert.equal((await list('q=' + encodeURIComponent(article.url))).items[0].id, first.id);
  await save({ platform: 'other', title: '稿件0', body: '同题的另一篇', url: '' });
  assert.deepEqual((await list('platform=other&page=2')).items.map(row => row.id), [recent.at(-1)]);
});

test('reject invalid fields, non-text inputs, credentials, calendar rollovers and ambiguous selectors', async () => {
  for (const changes of [
    { platform: 'unknown' }, { title: ' ' }, { title: '字'.repeat(161) }, { body: ['稿件'] }, { body: '' },
    { body: '文'.repeat(20001) }, { body: '<img src="local">' }, { body: '![说明](local)' },
    { photos: [] }, { created_by: 2 }, { url: null }, { url: 'ftp://news.invalid' }, { url: 'https://a@news.invalid' },
    { url: 'https://a:b@news.invalid' }, { url: 'https:///bad' }, { url: 'https://news.invalid/' + 'a'.repeat(2048) },
    { publishedOn: '2026-02-29' }, { publishedOn: '2024-4-01' }, { publishedOn: '2024-04-31' }, { publishedOn: null },
  ]) assert.equal((await save(changes)).status, 400);
  for (const suffix of ['?page=0', '?page=1&page=2', '?page=1e2', '?q=a&q=b', '?platform=bad', '/1.0', '/9007199254740992']) {
    assert.equal((await request('GET', suffix)).status, 400);
  }
  assert.equal((await save({ title: '字'.repeat(160), body: '稿'.repeat(20000), url: 'http://news.invalid' })).status, 201);
});
