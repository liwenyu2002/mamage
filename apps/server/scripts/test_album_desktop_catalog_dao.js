const assert = require('node:assert/strict');
const { test } = require('node:test');

const dbFile = require.resolve('../db');
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: {} };
const { listWorkspaceAlbumIds, listWorkspaceAlbumCards } = require('../lib/queries/album_desktop');

function recordingConnection(result) {
  const calls = [];
  return { calls, async query(sql, params) {
    calls.push({ sql, params });
    return [result];
  } };
}

const member = { enabled: true, orgId: 7, unitId: 19, userId: 13, collegeAdmin: false };

test('only accessible workspace album IDs are read when validating desktop edits', async () => {
  for (const [scope, where, params] of [
    [{}, /p\.unit_id = \? AND \(p\.restricted_to_user_id IS NULL OR p\.restricted_to_user_id = \?\)/, [7, 19, 13]],
    [{ collegeAdmin: true }, /p\.unit_id = \?$/, [7, 19]],
    [{ enabled: false }, /p\.unit_id IS NULL$/, [7]],
    [{ unitId: null }, /p\.unit_id IS NULL$/, [7]],
  ]) {
    const db = recordingConnection([{ id: '42' }]);
    assert.deepEqual(await listWorkspaceAlbumIds(db, { ...member, ...scope }), [42]);
    assert.equal(db.calls.length, 1);
    const [query] = db.calls;
    assert.match(query.sql, /^SELECT p\.id FROM projects p WHERE p\.organization_id = \?/);
    assert.match(query.sql, where);
    assert.doesNotMatch(query.sql, /\bphotos\b/);
    assert.deepEqual(query.params, params);
  }
});

test('workspace cards count only media from the album and allowed uploader', async () => {
  const card = { id: 42, count: 2 };
  const db = recordingConnection([card]);
  assert.deepEqual(await listWorkspaceAlbumCards(db, { ...member, ownPhotosOnly: true }), [card]);
  assert.equal(db.calls.length, 1);
  const [{ sql, params }] = db.calls;
  assert.match(sql, /COUNT\(\*\) FROM photos ph WHERE ph\.organization_id = p\.organization_id\s+AND ph\.project_id = p\.id AND ph\.photographer_id = \?/);
  assert.match(sql, /p\.organization_id = \? AND p\.unit_id = \? AND \(p\.restricted_to_user_id IS NULL OR p\.restricted_to_user_id = \?\)/);
  assert.deepEqual(params, [13, 7, 19, 13]);
  assert.equal((sql.match(/\?/g) || []).length, params.length);

  const admin = recordingConnection([]);
  assert.deepEqual(await listWorkspaceAlbumCards(admin, { ...member, collegeAdmin: true }), []);
  assert.doesNotMatch(admin.calls[0].sql, /photographer_id|restricted_to_user_id/);
  assert.deepEqual(admin.calls[0].params, [7, 19]);
});
