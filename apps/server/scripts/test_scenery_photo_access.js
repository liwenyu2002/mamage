const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { listSceneryPhotos } = require('../lib/queries/photos');

test('scenery needs affirmative no-face evidence and a current grant in the selected workspace', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.function('JSON_CONTAINS', (raw, tag) => {
      if (raw === null) return null;
      return Number(JSON.parse(raw).includes(JSON.parse(tag)));
    });
    sqlite.function('SUBSTRING_INDEX', (text, delimiter, count) => text.split(delimiter).slice(0, count).join(delimiter));
    sqlite.function('REGEXP', (pattern, text) => Number(new RegExp(pattern).test(text)));
    sqlite.function('NOW', () => '2026-12-07 00:00:00');
    sqlite.exec(`
      CREATE TABLE projects (id INTEGER, organization_id INTEGER, unit_id INTEGER, name TEXT, restricted_to_user_id INTEGER);
      CREATE TABLE photos (id INTEGER, organization_id INTEGER, unit_id INTEGER, project_id INTEGER, photographer_id INTEGER,
        type TEXT, title TEXT, original_filename TEXT, description TEXT, url TEXT, thumb_url TEXT, playback_url TEXT, adjustments TEXT,
        tags TEXT, ai_status TEXT);
      CREATE TABLE photo_faces (photo_id INTEGER, organization_id INTEGER);
      CREATE TABLE internal_shares (id INTEGER, project_id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
        target_user_id INTEGER, share_type TEXT, mode TEXT, expires_at TEXT, revoked_at TEXT, folder_share_id INTEGER);
      CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
      CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
        target_user_id INTEGER, mode TEXT, expires_at TEXT, revoked_at TEXT);
      INSERT INTO projects VALUES
        (1, 1, 10, 'Own workspace', NULL), (2, 1, 10, 'Private', 70), (3, 2, 10, 'Other organization', NULL),
        (4, 1, 30, 'Active share', NULL), (5, 1, 30, 'Unshared', NULL), (6, 1, 30, 'Expired', NULL),
        (7, 1, 30, 'Revoked folder', NULL), (8, 1, 30, 'Different recipient', NULL), (9, 1, NULL, 'Legacy', NULL);
      INSERT INTO internal_shares VALUES
        (1, 4, 1, 30, 10, NULL, 'album', 'read', NULL, NULL, NULL),
        (2, 6, 1, 30, 10, NULL, 'album', 'read', '2025-01-01', NULL, NULL),
        (3, 7, 1, 30, 10, NULL, 'album', 'read', NULL, NULL, 100),
        (4, 8, 1, 30, 10, 70, 'album', 'read', NULL, NULL, NULL),
        (5, NULL, 1, 30, 10, 7, 'collection', 'read', NULL, NULL, NULL);
      INSERT INTO internal_share_items VALUES (5, 18);
      INSERT INTO folder_shares VALUES (100, 1, 30, 10, NULL, 'read', NULL, '2025-01-01');
      INSERT INTO photo_faces VALUES (4, 1);
    `);
    const photo = sqlite.prepare(`INSERT INTO photos (id, organization_id, unit_id, project_id, photographer_id, type, tags, ai_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const addPhoto = (id, { org = 1, unit = 10, project = 1, owner = 7, kind = 'normal', tags = ['无人脸'], status = 'done' } = {}) =>
      photo.run(id, org, unit, project, owner, kind, JSON.stringify(tags), status);
    addPhoto(1);
    addPhoto(2, { status: 'pending' });
    addPhoto(3, { tags: ['建筑'] });
    addPhoto(4); // Even an unnamed detection rules the photo out.
    addPhoto(5, { tags: ['无人脸', '侧脸'] });
    addPhoto(6, { kind: 'video' });
    addPhoto(7, { project: 2 });
    addPhoto(8, { org: 2, project: 3 });
    addPhoto(9, { unit: 30, project: 4, owner: 8 });
    addPhoto(10, { unit: 30, project: 5 });
    addPhoto(11, { unit: 30, project: 6 });
    addPhoto(12, { unit: 30, project: 7 });
    addPhoto(13, { unit: 30, project: 8 });
    addPhoto(14, { project: 999 });
    addPhoto(15, { unit: null, project: 9 });
    addPhoto(16, { tags: ['无人', '背影'] });
    addPhoto(17, { tags: ['无人物'] });
    addPhoto(18, { unit: 30, project: 5 });
    addPhoto(19);
    sqlite.exec("UPDATE photos SET url = 'recording.mp4' WHERE id = 19");
    const db = {
      query(sql, params) {
        // SQLite supplies the same null-safe comparison with IS.
        return [sqlite.prepare(sql.replaceAll('<=>', 'IS')).all(...params)];
      }
    };
    const workspace = { enabled: true, orgId: 1, unitId: 10, role: 'viewer', userId: 7, ownPhotosOnly: false, collegeAdmin: false };
    const ids = async (scope, before = null, limit = 36) =>
      (await listSceneryPhotos(db, scope, { before, limit })).map(row => row.id);
    assert.deepEqual(await ids(workspace), [18, 17, 9, 1]);
    assert.deepEqual(await ids(workspace, null, 2), [18, 17]);
    assert.deepEqual(await ids(workspace, 9), [1]);
    assert.deepEqual(await ids({ ...workspace, ownPhotosOnly: true }), [18, 17, 1]);
    assert.deepEqual(await ids({ ...workspace, role: null }), [18, 9]);
    assert.deepEqual(await ids({ ...workspace, unitId: null }), [15]);
    assert.deepEqual(await ids({ ...workspace, orgId: 2 }), [8]);
  } finally {
    sqlite.close();
  }
});
