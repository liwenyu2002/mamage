const assert = require('node:assert/strict');
const crypto = require('node:crypto');

if (!String(process.env.DB_NAME || '').endsWith('_workspace_test')) {
  throw new Error('Set DB_NAME to an isolated *_workspace_test database');
}
process.env.ORGANIZATION_UNITS_ACTIVE = '1';
process.env.UPLOAD_BASE_URL = 'https://mamage.test/api/image';
process.env.MEDIA_URL_SECRET = 'workspace-integration-test-secret';

const { pool } = require('../db');
const {
  resolveWorkspace, requireProjectAccess, requirePhotoAccess, requirePhotosAccess,
} = require('../lib/workspace_access');
const { resolveFolderSearchScope } = require('../lib/photo_search_scope');
const { listSharedAlbums } = require('../lib/shared_albums');
const { buildMediaUrl, authorizeMediaKey } = require('../lib/media_access');

async function verifyTranscriptBackfill(conn, clip) {
  const { listTranscriptCandidates, readTranscriptCandidate, saveUpdatedTimeline } = require('../lib/queries/video_semantics');
  assert.equal(await readTranscriptCandidate(conn, clip), undefined, 'malformed historical JSON does not break the batch');
  const write = value => conn.query('UPDATE photo_video_semantics SET analysis_json = ? WHERE photo_id = ?', [JSON.stringify(value), clip]);
  for (const transcript of [{status:'done'}, {status:'partial'}, {status:'no-speech'}, {status:'unavailable', reason:'no-audio'}]) {
    await write({ transcript });
    assert.equal(await readTranscriptCandidate(conn, clip), undefined);
  }
  const pending = { version:5, transcript:{status:'unavailable', reason:'runtime-unavailable'}, segments:[{start:0, end:5}] };
  await write(pending);
  await conn.query("UPDATE photos SET type = 'normal', url='/uploads/lecture.MOV' WHERE id = ?", [clip]);
  assert.ok((await listTranscriptCandidates(conn, 10)).includes(clip));
  const before = await readTranscriptCandidate(conn, clip);
  const completed = { ...pending, transcript:{status:'done', text:'五秒钟的采访'} };
  await conn.query("UPDATE photos SET url='/uploads/Lecture.MOV' WHERE id = ?", [clip]);
  assert.equal(await saveUpdatedTimeline(conn, before, completed), false, 'object storage keys are case-sensitive');
  const afterRename = await readTranscriptCandidate(conn, clip);
  const newer = { ...pending, summary:'另一位编辑刚刚核对过' };
  await write(newer);
  assert.equal(await saveUpdatedTimeline(conn, afterRename, completed), false, 'a newer timeline wins');
  const latest = await readTranscriptCandidate(conn, clip);
  assert.deepEqual(JSON.parse(latest.analysisJson), newer);
  assert.equal(await saveUpdatedTimeline(conn, latest, {...newer, transcript:completed.transcript}), true);
  assert.equal(await readTranscriptCandidate(conn, clip), undefined);
}

async function insert(conn, sql, params) {
  const [result] = await conn.query(sql, params);
  return result.insertId;
}

function request(user, unitId) {
  return { user, get(name) {
    return name.toLowerCase() === 'x-mamage-unit-id'
      ? (unitId === null ? 'legacy' : String(unitId)) : undefined;
  } };
}

async function denied(fn) {
  await assert.rejects(fn, (err) => err && err.status === 404);
}

async function main() {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const orgId = await insert(conn,
      'INSERT INTO organizations (name, slug, code) VALUES (?, UUID(), UUID())', ['Workspace test']);
    const unitA = await insert(conn,
      'INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)',
      [orgId, 'a', 'A']);
    const unitB = await insert(conn,
      'INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)',
      [orgId, 'b', 'B']);
    const makeUser = async (role, activeUnitId) => insert(conn,
      'INSERT INTO users (student_no, name, role, organization_id, active_unit_id, view_organization_photos) VALUES (?, ?, ?, ?, ?, 1)',
      [crypto.randomBytes(12).toString('hex'), role, role, orgId, activeUnitId]);
    const ownerId = await makeUser('photographer', unitA);
    const recipientId = await makeUser('photographer', unitB);
    const oldAdminId = await makeUser('admin', null);
    const collegeAdminId = await makeUser('superadmin', unitB);
    await conn.query('INSERT INTO organization_unit_memberships (unit_id, user_id, role) VALUES (?, ?, ?), (?, ?, ?)',
      [unitA, ownerId, 'manager', unitB, recipientId, 'member']);
    await conn.query('INSERT INTO organization_admin_grants (organization_id, user_id) VALUES (?, ?)',
      [orgId, collegeAdminId]);
    const makeProject = async (unitId, name) => insert(conn,
      'INSERT INTO projects (uuid, name, organization_id, unit_id) VALUES (UUID(), ?, ?, ?)',
      [name, orgId, unitId]);
    const projectA = await makeProject(unitA, 'A album');
    const projectB = await makeProject(unitB, 'B album');
    const legacyProject = await makeProject(null, 'Legacy album');
    const keyA = `uploads/units/${unitA}/photo-a.jpg`;
    const makePhoto = async (projectId, unitId, key) => insert(conn,
      `INSERT INTO photos (uuid, project_id, organization_id, unit_id, url, thumb_url)
       VALUES (UUID(), ?, ?, ?, ?, ?)`,
      [projectId, orgId, unitId, `/${key}`, `/${key}`]);
    const photoA = await makePhoto(projectA, unitA, keyA);
    const photoB = await makePhoto(projectB, unitB, `uploads/units/${unitB}/photo-b.jpg`);
    const legacyPhoto = await makePhoto(legacyProject, null, 'uploads/legacy.jpg');
    const clip = await makePhoto(projectA, unitA, 'uploads/lecture.mp4');
    await conn.query("UPDATE photos SET type = 'video' WHERE id = ?", [clip]);
    const { textMatch, addTranscriptEvidence } = require('../lib/photo_search');
    const transcript = { text: '答'.repeat(300000), segments: [{ start: 7001.25, end: 7006.1, text: '课程末尾 ABC_100%#' }] };
    const matchesTranscript = async term => {
      const match = textMatch(term, false);
      const [rows] = await conn.query(`SELECT p.id FROM photos p JOIN projects pr ON pr.id = p.project_id
        LEFT JOIN project_timeline_sections pts ON 0 LEFT JOIN users u ON 0 WHERE p.id = ? AND ${match.sql}`, [clip, ...match.params]);
      return rows.length;
    };
    for (const extra of [{}, { indexTruncated: true }]) {
      await conn.query('REPLACE INTO photo_video_semantics (photo_id, analysis_json) VALUES (?, ?)',
        [clip, JSON.stringify({ transcript: { ...transcript, ...extra } })]);
      assert.equal(await matchesTranscript('abc_100%#'), 1);
      assert.equal(await matchesTranscript('abcX100%#'), 0);
    }
    const result = [{ id: clip, type: 'video' }];
    await addTranscriptEvidence(result, [{ term: 'abc_100%#', pattern: /abc_100%#/i }], conn);
    assert.deepEqual(result[0].matchEvidence, { source: 'transcript', text: 'abc_100%#', excerpt: '课程末尾 ABC_100%#',
      startSeconds: 7001.25, endSeconds: 7006.1 });
    await conn.query("UPDATE photo_video_semantics SET analysis_json = 'legacy incomplete {' WHERE photo_id = ?", [clip]);
    assert.equal(await matchesTranscript('abc'), 0);
    await verifyTranscriptBackfill(conn, clip);
    await conn.query('DELETE FROM photos WHERE id = ?', [clip]);
    const owner = { id: ownerId, role: 'photographer', organization_id: orgId };
    const recipient = { id: recipientId, role: 'photographer', organization_id: orgId };
    const oldAdmin = { id: oldAdminId, role: 'admin', organization_id: orgId };
    const collegeAdmin = { id: collegeAdminId, role: 'superadmin', organization_id: orgId };

    assert.equal((await resolveWorkspace(request(owner, unitA), conn)).role, 'manager');
    assert.equal((await requireProjectAccess(request(owner, unitA), projectA, 'edit', conn)).id, projectA);
    await denied(() => requireProjectAccess(request(recipient, unitB), projectA, 'read', conn));
    await denied(() => requirePhotoAccess(request(recipient, unitB), photoA, 'read', conn));
    await denied(() => requirePhotosAccess(request(recipient, unitB), [photoA, photoB], 'read', conn));
    await denied(() => requireProjectAccess(request(oldAdmin, null), legacyProject, 'edit', conn));
    assert.equal((await requirePhotoAccess(request(oldAdmin, null), legacyPhoto, 'read', conn)).photo_id, legacyPhoto);
    assert.equal((await requirePhotoAccess(request(collegeAdmin, unitB), photoA, 'read', conn)).photo_id, photoA);

    const shareId = await insert(conn,
      `INSERT INTO internal_shares
       (organization_id, source_unit_id, target_unit_id, share_type, mode, project_id, created_by, expires_at)
       VALUES (?, ?, ?, 'album', 'read', ?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))`,
      [orgId, unitA, unitB, projectA, ownerId]);
    const recipientScope = await resolveWorkspace(request(recipient, unitB), conn);
    const privateAlbum = await makeProject(unitB, 'private album');
    await conn.query('UPDATE projects SET restricted_to_user_id = ? WHERE id = ?', [ownerId, privateAlbum]);
    await conn.query('UPDATE projects SET event_date = ? WHERE id IN (?)', ['2024-02-29', [projectA, projectB, privateAlbum]]);
    const filing = [
      {id:'placed', kind:'manual', projectIds:[projectA]},
      {id:'private', kind:'manual', restrictedToUserId:ownerId, projectIds:[projectB]},
      {id:'year', kind:'smart', name:'2024 相册', rule:{year:'2024',text:'album'}},
      {id:'filtered', kind:'smart', name:'限定来源', rule:{group:'placed',year:'2024',text:'album'}},
      {id:'hidden-source', kind:'smart', name:'不可见来源', rule:{group:'private'}},
    ];
    await conn.query('INSERT INTO album_desktop_workspaces (organization_id, unit_key, state) VALUES (?, ?, ?)',
      [orgId, unitB, JSON.stringify({groups:filing})]);
    const smartSearch = id => resolveFolderSearchScope(recipientScope, id, conn);
    const smart = await smartSearch('year');
    assert.deepEqual(new Set(smart.projectIds), new Set([projectA, projectB]));
    assert.deepEqual(smart.sharedProjectIds, [projectA]);
    assert.deepEqual((await smartSearch('filtered')).projectIds, [projectA]);
    assert.deepEqual((await smartSearch('hidden-source')).projectIds, []);
    const received = (await listSharedAlbums(recipientScope, conn)).find(album=>album.id === projectA);
    assert.equal(received.eventDate, '2024-02-29');
    assert.equal(received.year, '2024');
    assert.equal((await requirePhotoAccess(request(recipient, unitB), photoA, 'read', conn)).photo_id, photoA);
    await denied(() => requirePhotoAccess(request(recipient, unitB), photoA, 'edit', conn));

    const link = buildMediaUrl(`/${keyA}`, { userId: recipientId, photoId: photoA });
    assert(link.startsWith(`https://mamage.test/api/image/${keyA}?`));
    const token = new URL(link).searchParams.get('ma');
    assert.equal(await authorizeMediaKey(keyA, token, conn), true);
    await conn.query('UPDATE users SET view_organization_photos = 0 WHERE id = ?', [recipientId]);
    await denied(() => requirePhotoAccess(request(recipient, unitB), photoA, 'read', conn));
    assert.equal(await authorizeMediaKey(keyA, token, conn), false);
    await conn.query('UPDATE users SET view_organization_photos = 1 WHERE id = ?', [recipientId]);
    await conn.query('UPDATE internal_shares SET revoked_at = NOW() WHERE id = ?', [shareId]);
    assert.deepEqual((await smartSearch('year')).projectIds, [projectB]);
    assert.deepEqual((await smartSearch('filtered')).projectIds, []);
    assert.equal(await authorizeMediaKey(keyA, token, conn), false);
    await conn.query('UPDATE internal_shares SET revoked_at = NULL, mode = ? WHERE id = ?', ['collaborate', shareId]);
    assert.equal((await requirePhotoAccess(request(recipient, unitB), photoA, 'edit', conn)).photo_id, photoA);
    await conn.query('UPDATE internal_shares SET mode = ? WHERE id = ?', ['copy', shareId]);
    await denied(() => requirePhotoAccess(request(recipient, unitB), photoA, 'read', conn));
    assert.equal(await authorizeMediaKey(keyA, token, conn), false);
    await conn.query('UPDATE internal_shares SET mode = ? WHERE id = ?', ['collaborate', shareId]);
    await conn.query('UPDATE organization_unit_memberships SET removed_at = NOW() WHERE unit_id = ? AND user_id = ?',
      [unitB, recipientId]);
    assert.equal(await authorizeMediaKey(keyA, token, conn), false);
    console.log('workspace access integration: passed');
  } finally {
    await conn.rollback();
    conn.release();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
