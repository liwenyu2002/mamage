const assert = require('node:assert/strict');
const { IncomingMessage, ServerResponse } = require('node:http');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');

// Exercise Express routing, JSON parsing and bearer auth without opening an HTTP listener.
function client(app, userId, unitId) {
  const token = userId && jwt.sign({ id: userId }, require('../config/keys').JWT_SECRET);
  async function send(method, suffix, data) {
    const req = new IncomingMessage(new PassThrough());
    req.method = method;
    req.url = '/api/ai/news/publications' + suffix;
    if (token) req.headers.authorization = 'Bearer ' + token;
    if (unitId !== undefined) req.headers['x-mamage-unit-id'] = String(unitId);
    if (data !== undefined) {
      const buffer = Buffer.from(JSON.stringify(data));
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(buffer.length);
      req.push(buffer);
    }
    req.complete = true;
    req.push(null);
    const res = new ServerResponse(req);
    const payload = await new Promise((resolve, reject) => {
      res.end = resolve;
      app.handle(req, res, error => reject(error || Error(`Unhandled ${method} ${req.originalUrl}`)));
    });
    return { method, suffix, status: res.statusCode, body: JSON.parse(payload) };
  }

  async function expectStatus(response, expected) {
    const { method, suffix, status, body } = await response;
    assert.ok([].concat(expected).includes(status), `${method} /publications${suffix}: expected ${expected}, received ${status}`);
    return body;
  }
  const submit = data => send('POST', '', data);
  return {
    list: (query = {}, status = 200) => expectStatus(send('GET', '?' + new URLSearchParams(query)), status),
    get: (id, status = 200) => expectStatus(send('GET', '/' + id), status),
    create: (data, status = [200, 201]) => expectStatus(submit(data), status),
    remove: (id, status = 200) => expectStatus(send('DELETE', '/' + id), status),
    submit,
  };
}

async function seed(pool) {
  async function insert(sql, params) {
    const [result] = await pool.query(sql, params);
    return result.insertId;
  }
  const org = name => insert('INSERT INTO organizations (name) VALUES (?)', [name]);
  const newsroom = await org('校报编辑部');
  const legacy = await org('个人稿库');
  const unit = name => insert('INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)',
    [newsroom, name, name]);
  const campus = await unit('campus');
  const sports = await unit('sports');
  const user = (name, organization = newsroom, active = campus) => insert(
    `INSERT INTO users (student_no, name, role, organization_id, active_unit_id, view_organization_photos)
     VALUES (?, ?, 'photographer', ?, ?, 1)`, ['publication-' + name, name, organization, active]);
  const author = await user('author');
  const peer = await user('peer');
  const viewer = await user('viewer');
  const first = await user('first', legacy, null);
  const second = await user('second', legacy, null);
  await pool.query("INSERT IGNORE INTO role_permissions (role, permission) VALUES ('photographer', 'ai.generate')");
  await pool.query(`INSERT INTO organization_unit_memberships (unit_id, user_id, role) VALUES
    (?, ?, 'editor'), (?, ?, 'editor'), (?, ?, 'viewer'), (?, ?, 'editor')`,
    [campus, author, campus, peer, campus, viewer, sports, author]);
  return { campus, sports, author, peer, viewer, first, second, legacy, org };
}

const article = {
  platform: 'wechat_article', title: '校园开放日｜走进天文台',
  body: '同学们第一次使用望远镜。\n\n值班老师介绍了春季星空。', publishedOn: '2024-02-29',
  url: 'https://news.example.invalid/story?issue=42&section=campus',
};
const empty = { items: [], hasMore: false };

function checkDetail(detail, input) {
  assert.ok(Number.isSafeInteger(detail.id) && detail.id > 0);
  assert.equal(typeof detail.excerpt, 'string');
  assert.ok(detail.excerpt.trim());
  assert.deepEqual(detail, { id: detail.id, url: '', publishedOn: '', ...input, excerpt: detail.excerpt, canRemove: true });
  const { body, ...summary } = detail;
  return summary;
}

test('published news through the real news router and migrated MySQL fixture', async t => {
  mysqlFixtureOptions();
  process.env.ORGANIZATION_UNITS_ACTIVE = '1';
  const { pool } = require('../db');
  t.after(() => pool.end());
  const app = express();
  app.use(express.json());
  app.use('/api/ai/news', require('../routes/ai_news'));
  const { campus, sports, author, peer, viewer, first, second, legacy, org } = await seed(pool);
  const owner = client(app, author, campus);
  const editor = client(app, peer, campus);
  const other = client(app, author, sports);

  await t.test('explicit workspace, editor access and creator-only removal', async () => {
    const saved = await owner.create(article);
    const summary = checkDetail(saved, article);
    assert.deepEqual(await owner.list(), { items: [summary], hasMore: false });
    assert.deepEqual(await editor.list(), { items: [{ ...summary, canRemove: false }], hasMore: false });
    assert.deepEqual(await editor.get(saved.id), { ...saved, canRemove: false });
    await editor.remove(saved.id, [403, 404]);
    assert.deepEqual(await owner.get(saved.id), saved);

    for (const [actor, denied] of [
      [client(app, null, campus), 401], [client(app, viewer, campus), 403],
      [client(app, peer, sports), 403], [client(app, author), [400, 403]],
    ]) {
      await actor.list({}, denied);
      await actor.get(saved.id, denied);
      await actor.create({ platform: 'weibo', title: '未授权发稿', body: '不可写入' }, denied);
      await actor.remove(saved.id, denied);
    }
    assert.deepEqual(await other.list({ q: article.url }), empty);
    await other.get(saved.id, [403, 404]);
    await other.remove(saved.id, [403, 404]);
    const independent = await other.create(article);
    assert.notEqual(independent.id, saved.id);
    assert.equal((await editor.create({ ...article, title: '更新了标题但原文链接不变' }, 409)).existingId, saved.id);
    assert.equal((await editor.create({ ...article, url: '' }, 409)).existingId, saved.id);
    assert.deepEqual(await owner.remove(saved.id), { ok: true });
    await owner.get(saved.id, 404);
    assert.deepEqual(await owner.list(), empty);
    assert.deepEqual(await other.get(independent.id), independent);
    await other.remove(independent.id);
  });

  await t.test('legacy is private to the current account and organization, even with an existing token', async () => {
    const mine = client(app, first, 'legacy');
    const theirs = client(app, second, 'legacy');
    const saved = await mine.create(article);
    checkDetail(saved, article);
    await client(app, first, campus).list({}, 403);
    assert.deepEqual(await theirs.list({ q: article.title }), empty);
    await theirs.get(saved.id, [403, 404]);
    await theirs.remove(saved.id, [403, 404]);
    await theirs.create(article);
    assert.deepEqual(await mine.get(saved.id), saved);
    await pool.query('UPDATE users SET organization_id = ? WHERE id = ?', [await org('新编辑部'), first]);
    assert.deepEqual(await mine.list(), empty);
    await mine.get(saved.id, [403, 404]);
    await mine.remove(saved.id, [403, 404]);
    await pool.query('UPDATE users SET organization_id = ? WHERE id = ?', [legacy, first]);
    assert.deepEqual(await mine.remove(saved.id), { ok: true });
  });

  await t.test('only plain publication fields and valid calendar dates and links are accepted', async () => {
    for (const invalid of [
      { platform: 'draft' }, { title: '' }, { title: '题'.repeat(161) }, { body: '' }, { body: '文'.repeat(20001) },
      { publishedOn: '2025-02-29' }, { publishedOn: '2024-2-9' },
      { url: 'file:///story' }, { url: 'https://user:pass@example.invalid/' }, { url: 'https://example.invalid/' + 'a'.repeat(2048) },
      { body: '<p>富文本</p>' }, { images: [] }, { userId: peer }, { unitId: sports },
    ]) await owner.create({ ...article, ...invalid }, 400);
    assert.deepEqual(await owner.list(), empty);
    const limit = { platform: 'report_brief', title: '题'.repeat(160), body: '文'.repeat(20000),
      url: 'http://example.invalid/'.padEnd(2048, 'a') };
    const saved = await owner.create(limit);
    checkDetail(await owner.get(saved.id), limit);
    await owner.remove(saved.id);
  });

  await t.test('simultaneous registrations conflict once and deletion releases the duplicate', async () => {
    const replies = await Promise.all([owner.submit(article), editor.submit(article)]);
    const winner = replies.findIndex(result => [200, 201].includes(result.status));
    assert.notEqual(winner, -1);
    assert.equal(replies[1 - winner].status, 409);
    const saved = replies[winner].body;
    const summary = checkDetail(saved, article);
    const [creator, colleague] = winner === 0 ? [owner, editor] : [editor, owner];
    assert.deepEqual(await creator.list({ q: article.url }), { items: [summary], hasMore: false });
    assert.deepEqual(await creator.remove(saved.id), { ok: true });
    const restored = await colleague.create(article);
    checkDetail(restored, article);
    assert.deepEqual(await creator.get(restored.id), { ...restored, canRemove: false });
    await colleague.remove(restored.id);
  });

  await t.test('newest first, 12 per page, search by title, full body or complete URL within a platform', async () => {
    const platforms = ['xiaohongshu', 'weibo', 'press_release', 'report_brief', 'wechat_video', 'douyin', 'xiaohongshu_video', 'other'];
    const report = { ...article, body: '现场记录。'.repeat(300) + '远端观测站' };
    const oldest = await owner.create(report);
    const rows = [checkDetail(oldest, report)];
    for (let i = 0; i < 12; i++) {
      const input = { platform: platforms[i % platforms.length], title: `校园开放日第${i + 1}期`, body: `活动回顾第${i + 1}场` };
      rows.unshift(checkDetail(await owner.create(input), input));
    }
    assert.deepEqual(await owner.list({ q: '校园开放日', page: 1 }), { items: rows.slice(0, 12), hasMore: true });
    const last = { items: rows.slice(12), hasMore: false };
    assert.deepEqual(await owner.list({ q: '校园开放日', page: 2 }), last);
    assert.deepEqual(await owner.list({ page: 2 }), last);
    assert.deepEqual(await owner.list({ platform: article.platform, page: 2 }), empty);
    assert.deepEqual(await owner.list({ q: '远端观测站' }), last);
    assert.deepEqual(await owner.list({ q: article.url }), last);
    assert.deepEqual(await owner.list({ q: article.url.split('&')[0] }), empty);
    assert.deepEqual(await owner.list({ q: '校园开放日', platform: article.platform }), last);
    assert.deepEqual(await owner.list({ q: '远端观测站', platform: 'weibo' }), empty);
    assert.deepEqual(await owner.get(oldest.id), oldest);
  });

  await t.test('same-title originals stay distinct when matching platform, URL and supplementary characters', async () => {
    const first = await other.create({ ...article, title: '星空📷', body: '甲🌟' });
    const second = await other.create({ ...article, title: first.title, body: '乙🎉', url: article.url + '&edition=2' });
    const third = await other.create({ platform: 'weibo', title: '星空🎓', body: '丙𠮷' });
    const ids = async query => (await other.list(query)).items.map(item => item.id);
    assert.deepEqual(await ids({ q: first.title }), [second.id, first.id]);
    assert.deepEqual(await ids({ q: '🌟' }), [first.id]);
    assert.deepEqual(await ids({ q: '𠮷' }), [third.id]);
    assert.deepEqual(await ids({ q: '星空', platform: 'weibo' }), [third.id]);
    assert.deepEqual(await ids({ q: second.url, platform: 'weibo' }), []);
    assert.deepEqual(await ids({ q: second.url, platform: second.platform }), [second.id]);
    assert.equal((await other.create({ ...article, title: first.title, body: first.body, url: second.url }, 409)).existingId, second.id);
  });
});
