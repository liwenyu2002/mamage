const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');

if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) {
  throw new Error('Use a loopback-only *_workspace_test database');
}
process.env.ORGANIZATION_UNITS_ACTIVE = '1';
process.env.MEDIA_URL_SECRET = 'album-transfer-test-only';
process.env.UPLOAD_BASE_URL = 'https://mamage.test/api/image';

const { pool } = require('../db');
const storage = require('../lib/cos_storage');
const { buildMediaUrl, authorizeMediaKey } = require('../lib/media_access');
const { getBakedEdit } = require('../lib/photo_tone/artifacts.cjs');
const photosRouter = require('../routes/photos');

const create = async (sql, params) => (await pool.query(sql, params))[0].insertId;
const readPhoto = async id => (await pool.query('SELECT * FROM photos WHERE id = ?', [id]))[0][0];
const albumRows = async id => (await pool.query('SELECT photo_ids FROM projects WHERE id = ?', [id]))[0][0].photo_ids;

async function main() {
  const objects = new Map();
  let failCopy = () => false;
  let onCopy = null;
  storage.copyObject = async (input, key) => {
    const source = storage.keyFromUrlOrPath(input);
    if (!objects.has(source) || failCopy(source)) throw new Error('storage fixture failure');
    objects.set(key, objects.get(source));
    if (onCopy) await onCopy();
    return { key };
  };
  storage.deleteObjects = async keys => {
    keys.forEach(key => objects.delete(key));
    return { deleted: keys };
  };
  const org = await create('INSERT INTO organizations (name, slug, code) VALUES (?, ?, ?)', ['Transfer test', 'transfer-test', 'TRF-TEST']);
  const foreignOrg = await create('INSERT INTO organizations (name, slug, code) VALUES (?, ?, ?)', ['Other college', 'transfer-other', 'TRF-OTHER']);
  const makeUnit = (name, orgId = org) => create('INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)', [orgId, name, name]);
  const sourceUnit = await makeUnit('source');
  const targetUnit = await makeUnit('recipient');
  const archivedUnit = await makeUnit('archive');
  const foreignUnit = await makeUnit('foreign', foreignOrg);
  const makeUser = async (name, role, ownOnly = false) => {
    const userId = await create(
      'INSERT INTO users (student_no, name, role, organization_id, active_unit_id, view_organization_photos) VALUES (?, ?, ?, ?, ?, ?)',
      [`transfer-${name}`, name, 'photographer', org, sourceUnit, ownOnly ? 0 : 1]
    );
    await pool.query('INSERT INTO organization_unit_memberships (unit_id, user_id, role) VALUES (?, ?, ?)', [sourceUnit, userId, role]);
    return userId;
  };
  const actor = await makeUser('contributor', 'member');
  const colleague = await makeUser('colleague', 'member');
  const viewer = await makeUser('viewer', 'viewer');
  const limited = await makeUser('limited', 'member', true);
  await pool.query("INSERT IGNORE INTO role_permissions (role, permission) VALUES ('photographer', 'photos.view')");
  const makeAlbum = (name, unit = sourceUnit, orgId = org, restricted = null) => create(
    'INSERT INTO projects (uuid, name, organization_id, unit_id, restricted_to_user_id) VALUES (UUID(), ?, ?, ?, ?)',
    [name, orgId, unit, restricted]
  );
  const original = await makeAlbum('Original');
  const second = await makeAlbum('Second original');
  const local = await makeAlbum('Local target');
  const shared = await makeAlbum('Collaborative target', targetUnit);
  const readOnly = await makeAlbum('Read-only album', targetUnit);
  const stale = await makeAlbum('Grant to revoke', targetUnit);
  const restricted = await makeAlbum('Private', sourceUnit, org, colleague);
  const archived = await makeAlbum('Archived', archivedUnit);
  const foreign = await makeAlbum('Foreign', foreignUnit, foreignOrg);
  const makeGrant = (album, mode, unit = targetUnit) => create(
    `INSERT INTO internal_shares (organization_id, source_unit_id, target_unit_id, share_type, mode, project_id, created_by)
     VALUES (?, ?, ?, 'album', ?, ?, ?)`, [org, unit, sourceUnit, mode, album, actor]
  );
  await makeGrant(shared, 'collaborate');
  await makeGrant(readOnly, 'read');
  const staleGrant = await makeGrant(stale, 'collaborate');
  await makeGrant(archived, 'collaborate', archivedUnit);
  await pool.query('UPDATE organization_units SET archived_at = NOW() WHERE id = ?', [archivedUnit]);

  const section = await create("INSERT INTO project_timeline_sections (project_id, name, sort_order) VALUES (?, 'First', 0)", [original]);
  const photo = async (name, album = original, owner = actor, unit = sourceUnit, type = 'normal') => {
    const key = `uploads/units/${unit}/${name}.${type === 'video' ? 'mp4' : 'jpg'}`;
    objects.set(key, name);
    if (type !== 'video') objects.set(key.replace('.jpg', '-thumb.webp'), `${name} preview`);
    const photoId = await create(
      `INSERT INTO photos (uuid, project_id, organization_id, unit_id, url, thumb_url,
         photographer_id, original_filename, type, title, tags, description)
       VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, JSON_ARRAY('fixture'), 'description')`,
      [album, org, unit, `/${key}`, type === 'video' ? null : `/${key.replace('.jpg', '-thumb.webp')}`, owner, name, type, name]
    );
    const previous = await albumRows(album);
    await pool.query('UPDATE projects SET photo_ids = ? WHERE id = ?', [JSON.stringify([...(previous || []), photoId]), album]);
    return photoId;
  };
  const first = await photo('first');
  const moved = await photo('moved');
  const otherUploader = await photo('colleague-only', original, colleague);
  const secondPhoto = await photo('second', second);
  const video = await photo('video', second, actor, sourceUnit, 'video');
  const readSharedPhoto = await photo('read-shared', readOnly, colleague, targetUnit);
  const privatePhoto = await photo('private', restricted, colleague);
  await pool.query('UPDATE photos SET timeline_section_id = ? WHERE id = ?', [section, moved]);
  await pool.query(
    `INSERT INTO photo_faces (photo_id, project_id, organization_id, face_no, bbox_x, bbox_y, bbox_w, bbox_h, bbox_unit, model_name)
     VALUES (?, ?, ?, 1, .1, .1, .2, .2, 'ratio', 'test')`, [moved, original, org]
  );
  const revision = randomUUID();
  const editPrefix = `uploads/photo-edits/${first}/${revision}/`;
  const baked = { photoId: first, revision, width: 1200, height: 800,
    url: editPrefix + 'image.jpg', thumbUrl: editPrefix + 'thumb.webp' };
  objects.set(baked.url, 'adjusted photo');
  objects.set(baked.thumbUrl, 'adjusted preview');
  await pool.query('UPDATE photos SET adjustments = ? WHERE id = ?', [JSON.stringify({ exposure: 12, baked }), first]);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const id = Number(req.get('x-test-user'));
    if (![actor, viewer, limited, colleague].includes(id)) return res.sendStatus(401);
    req.user = { id, role: 'photographer', organization_id: org };
    next();
  });
  app.use('/api/photos', photosRouter);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const request = async (path, { user = actor, data, status = 200 } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/photos${path}`, {
      method: data ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-test-user': String(user) },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await res.json();
    assert.equal(res.status, status, `${path}: ${JSON.stringify(result)}`);
    return result;
  };
  const transfer = (photoIds, targetProjectId, mode, status = 200, user) =>
    request('/album-transfer', { data: { photoIds, targetProjectId, mode }, status, user });
  try {
    const { albums, maxPhotos } = await request(`/album-transfer-targets?photoIds=${first},${secondPhoto}`);
    assert.equal(maxPhotos, 100);
    assert.deepEqual(albums.map(album => [album.id, album.shared]), [[shared, true], [stale, true], [local, false]]);
    assert.equal((await request('/album-transfer-targets', { user: viewer, status: 403 })).error, 'ALBUM_TRANSFER_FORBIDDEN');

    for (const id of [readOnly, archived, foreign, restricted]) {
      assert.equal((await transfer([first], id, 'copy', 404)).error, 'ALBUM_TRANSFER_TARGET_UNAVAILABLE');
    }
    assert.equal((await transfer([first], original, 'copy', 400)).error, 'ALBUM_TRANSFER_SAME_ALBUM');
    assert.equal((await transfer([true], local, 'copy', 400)).error, 'INVALID_PHOTO_IDS');
    assert.equal((await transfer([video], local, 'copy', 400)).error, 'ALBUM_TRANSFER_PHOTOS_ONLY');
    assert.equal((await transfer([first, 999999], local, 'copy', 404)).error, 'PHOTO_NOT_FOUND');
    assert.equal((await transfer([readSharedPhoto], local, 'copy', 404)).error, 'PHOTO_NOT_FOUND');
    assert.equal((await transfer([privatePhoto], local, 'copy', 404)).error, 'PHOTO_NOT_FOUND');
    assert.equal((await transfer([first], local, 'copy', 404, limited)).error, 'PHOTO_NOT_FOUND');
    assert.equal((await transfer([otherUploader], local, 'move', 403)).error, 'PHOTO_DELETE_FORBIDDEN');
    assert.equal((await transfer([readSharedPhoto], local, 'move', 403)).error, 'ALBUM_TRANSFER_MOVE_FORBIDDEN');

    const before = objects.size;
    failCopy = key => key.endsWith('-thumb.webp');
    assert.equal((await transfer([first, secondPhoto], shared, 'copy', 502)).error, 'ALBUM_TRANSFER_STORAGE_ERROR');
    assert.equal(objects.size, before);
    assert.equal(await albumRows(shared), null);
    failCopy = key => key === baked.thumbUrl;
    assert.equal((await transfer([first], shared, 'copy', 502)).error, 'ALBUM_TRANSFER_STORAGE_ERROR');
    assert.equal(objects.size, before, 'rollback cleans regular and baked copies');
    assert.equal(await albumRows(shared), null);
    failCopy = () => false;
    onCopy = async () => {
      onCopy = null;
      await pool.query('UPDATE internal_shares SET revoked_at = NOW() WHERE id = ?', [staleGrant]);
    };
    assert.equal((await transfer([first], stale, 'copy', 404)).error, 'ALBUM_TRANSFER_TARGET_UNAVAILABLE');
    assert.equal(objects.size, before, 'a revoked grant must not leave written files');

    const copied = await transfer([first, secondPhoto, first], shared, 'copy');
    assert.equal(copied.photoIds.length, 2);
    const copy = await readPhoto(copied.photoIds[0]);
    const copyEdit = getBakedEdit(copy);
    assert.ok(copyEdit, 'copied edits are valid for the new photo ID');
    assert.equal(copy.adjustments.exposure, 12);
    assert.equal(copy.project_id, shared);
    assert.equal(copy.unit_id, targetUnit);
    assert.equal(copy.photographer_id, actor);
    assert.equal(copy.title, 'first');
    assert.deepEqual(copy.tags, ['fixture']);
    assert.equal(copy.source_attribution.sourcePhotoId, first);
    assert.equal((await readPhoto(first)).project_id, original);
    assert.equal((await readPhoto(secondPhoto)).project_id, second);
    assert.deepEqual(await albumRows(shared), copied.photoIds);
    assert.equal(objects.get(storage.keyFromUrlOrPath(copy.url)), 'first');
    assert.equal(objects.get(copyEdit.url), 'adjusted photo');
    await storage.deleteObjectsForPhotoRows([await readPhoto(first)]);
    assert.equal(objects.get(storage.keyFromUrlOrPath(copy.url)), 'first');
    assert.equal(objects.get(copyEdit.url), 'adjusted photo');

    const sameUnitMove = await transfer([secondPhoto], local, 'move');
    assert.deepEqual(sameUnitMove.photoIds, [secondPhoto]);
    assert.equal((await readPhoto(secondPhoto)).url, `/uploads/units/${sourceUnit}/second.jpg`);
    assert.deepEqual(await albumRows(second), [video]);
    assert.deepEqual(await albumRows(local), [secondPhoto]);

    const singleShare = await create(
      `INSERT INTO internal_shares (organization_id, source_unit_id, target_unit_id, share_type, mode, created_by)
       VALUES (?, ?, ?, 'collection', 'read', ?)`, [org, sourceUnit, targetUnit, actor]
    );
    await pool.query('INSERT INTO internal_share_items (share_id, photo_id) VALUES (?, ?)', [singleShare, moved]);
    assert.equal((await transfer([moved], shared, 'move', 409)).error, 'ALBUM_TRANSFER_PHOTO_SHARED');
    await pool.query('UPDATE internal_shares SET revoked_at = NOW() WHERE id = ?', [singleShare]);
    const old = await readPhoto(moved);
    const mediaToken = (url, id) => new URL(buildMediaUrl(url, { userId: actor, photoId: id })).searchParams.get('ma');
    const oldToken = mediaToken(old.url, moved);
    assert.ok(oldToken && await authorizeMediaKey(storage.keyFromUrlOrPath(old.url), oldToken));
    const movedResult = await transfer([moved], shared, 'move');
    assert.deepEqual(movedResult.photoIds, [moved]);
    const result = await readPhoto(moved);
    assert.equal(result.uuid, old.uuid);
    assert.equal(result.unit_id, targetUnit);
    assert.equal(result.project_id, shared);
    assert.equal(result.timeline_section_id, null);
    assert.equal(result.photographer_id, actor);
    assert.match(result.url, new RegExp(`^/uploads/units/${targetUnit}/`));
    assert.equal(await authorizeMediaKey(storage.keyFromUrlOrPath(old.url), oldToken), false);
    assert.equal(await authorizeMediaKey(storage.keyFromUrlOrPath(result.url), mediaToken(result.url, moved)), true);
    assert.deepEqual(await albumRows(original), [first, otherUploader]);
    assert.deepEqual(await albumRows(shared), [...copied.photoIds, moved]);
    const [[face]] = await pool.query('SELECT project_id FROM photo_faces WHERE photo_id = ?', [moved]);
    assert.equal(face.project_id, shared);
    console.log('album photo transfer: permissions, cross-unit media, independent copies, and atomic rollback passed');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
