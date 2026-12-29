const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { pool } = require('../db');
const operations = require('../routes/operations');

test('download history uses the authorized organization and never accepts a scope override', async t => {
  const app = express();
  const workspace = { enabled:true, userId:1, orgId:77, userRole:'superadmin', collegeAdmin:true };
  let permitted = true;
  let offline = false;
  const queries = [];
  t.mock.method(pool, 'query', async (sql, params) => {
    if (sql.includes('FROM users WHERE')) return [[{ role:workspace.userRole }]];
    if (sql.includes('FROM role_permissions')) {
      assert.deepEqual(params, [workspace.userRole, 'users.view_all']);
      return [permitted ? [{}] : []];
    }
    assert.match(sql, /FROM library_transfer_audit WHERE organization_id=\?/);
    assert.doesNotMatch(sql, /peer_ip|sha256|client_id|SELECT\s+\*/i);
    queries.push(params);
    if (offline) throw Error('private database details');
    return [[{ requestId:'example' }]];
  });
  app.use((req, _res, next) => {
    if (req.get('X-Test-Authenticated')) {
      req.user = { id:workspace.userId, organization_id:workspace.orgId };
      req.workspace = workspace;
    }
    next();
  });
  app.use(operations);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/library-transfers';
  const get = (query = '') => fetch(url + query, { headers:{ 'X-Test-Authenticated':'1' } });
  assert.equal((await fetch(url)).status, 401);
  permitted = false;
  assert.equal((await get()).status, 403);
  permitted = true;
  workspace.collegeAdmin = false;
  assert.equal((await get()).status, 403);
  workspace.collegeAdmin = true;
  for (const q of ['orgId=22', 'photoId=0', 'photoId=2&photoId=3', 'photoId=4294967296', 'photoId=']) {
    assert.equal((await get('?' + q)).status, 400);
  }
  assert.deepEqual(queries, []);
  const result = await get('?photoId=101');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { items:[{ requestId:'example' }] });
  assert.equal((await get()).status, 200);
  assert.deepEqual(queries, [[77, 101], [77]]);
  offline = true;
  const failed = await get();
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /private database/);
});
