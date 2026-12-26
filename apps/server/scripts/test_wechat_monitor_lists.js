const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const express = require('express');

const dbFile = require.resolve('../db');
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: { pool: {} } };
const { createRouter } = require('../routes/wechat_monitor');
const { PROTOCOL_VERSION } = require('../lib/wechat_monitor_content');

async function serve(t, query) {
  const calls = [];
  const app = express();
  app.use(createRouter({
    noWorker: true,
    requirePermission: (req, res, next) => req.get('x-user') ? next() : res.status(401).json({ error: 'UNAUTHORIZED' }),
    resolveWorkspace: async req => ({ enabled: true, orgId: 2, unitId: Number(req.get('x-unit') || 7), userId: 47 }),
    pool: { async query(sql, params) { calls.push({ sql, params }); return [query(sql)]; } },
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    calls,
    async get(path, { unit, anonymous } = {}) {
      const headers = anonymous ? {} : { 'x-user': '47', ...(unit && { 'x-unit': String(unit) }) };
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('article list keeps workspace, account, scene, literal title and page bound in the DAO', async t => {
  const f = await serve(t, () => Array.from({ length: 31 }, (_, id) => ({
    id: id + 1, account_id: 8, title: '通讯', published_at: 20, scene: 'events',
    analysis: '{"summary":"摘要"}', current_revision_id: 2, analyzed_revision_id: 2,
  })));
  const title = "100%_A\\B'";
  const page = await f.get('/articles?' + new URLSearchParams({ accountId: 8, scene: 'events', q: title, page: 2 }));
  assert.equal(page.status, 200);
  assert.equal(page.body.items.length, 30);
  assert.equal(page.body.items[0].summary, '摘要');
  assert.equal(page.body.hasMore, true);
  const [filtered] = f.calls;
  assert.match(filtered.sql, /WHERE a\.scope_key=\? AND a\.account_id=\? AND n\.scene=\? AND a\.title LIKE \? ORDER BY a\.published_at DESC,a\.id DESC LIMIT 31 OFFSET \?/);
  assert.ok(!filtered.sql.includes(title));
  assert.deepEqual(filtered.params, [PROTOCOL_VERSION, '2:7', 8, 'events', "%100\\%\\_A\\\\B'%", 30]);
  await f.get('/articles?q=' + 'x'.repeat(101), { unit: 9 });
  assert.deepEqual(f.calls[1].params, [PROTOCOL_VERSION, '2:9', '%' + 'x'.repeat(100) + '%', 0]);
  assert.equal((await f.get('/articles?scene=unknown')).body.error, 'INVALID_SCENE');
  assert.equal((await f.get('/articles?accountId=bad')).body.error, 'INVALID_ID');
  assert.equal((await f.get('/articles', { anonymous: true })).status, 401);
  assert.equal(f.calls.length, 2);
});

test('job list keeps workspace, optional filters and cursor, with unchanged response pagination', async t => {
  const f = await serve(t, () => Array.from({ length: 51 }, (_, index) => ({
    id: 100 - index, account_id: 8, status: 'failed', payload: '{"url":"https://example.test/fixture"}',
  })));
  const page = await f.get('/jobs?accountId=8&status=failed&before=101');
  assert.equal(page.status, 200);
  assert.equal(page.body.items.length, 50);
  assert.equal(page.body.items[0].sourceOrigin, 'https://example.test');
  assert.equal(page.body.hasMore, true);
  assert.match(f.calls[0].sql, /WHERE j\.scope_key=\? AND j\.account_id=\? AND j\.status=\? AND j\.id<\? ORDER BY j\.id DESC LIMIT 51/);
  assert.deepEqual(f.calls[0].params, ['2:7', 8, 'failed', 101]);

  await f.get('/jobs', { unit: 9 });
  assert.match(f.calls[1].sql, /WHERE j\.scope_key=\? ORDER BY/);
  assert.deepEqual(f.calls[1].params, ['2:9']);
  assert.equal((await f.get('/jobs?status=unknown')).body.error, 'INVALID_STATUS');
  assert.equal((await f.get('/jobs?before=0')).body.error, 'INVALID_ID');
  assert.equal(f.calls.length, 2);
});
