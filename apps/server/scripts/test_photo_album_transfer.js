const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');

if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) {
  throw new Error('Use a loopback-only *_workspace_test database');
}
process.env.ORGANIZATION_UNITS_ACTIVE = '1';
process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED = '1';
process.env.MAMAGE_DISTRIBUTED_RUNTIME = '1';
process.env.MEDIA_URL_SECRET = 'album-transfer-test-only';
process.env.DIRECT_STORAGE_ALLOWED_HOSTS = '127.0.0.1';
process.env.UPLOAD_BASE_URL = 'https://mamage.test/api/image';

const { pool } = require('../db');
const storage = require('../lib/cos_storage');
const { buildMediaUrl, authorizeMediaKey } = require('../lib/media_access');
const { getBakedEdit } = require('../lib/photo_tone/artifacts.cjs');
const { loadPhotoFaces, readObservations, saveObservation, presentPeople } = require('../lib/photo_person_observations');
let duringDetection;
require('../lib/face_detector').detectFacesForPhoto = async () => {
  const afterRead = duringDetection;
  duringDetection = null;
  if (afterRead) await afterRead();
  return { faces: [{ bbox: { left: .1, top: .1, width: .2, height: .2 }, embedding: [1, 0], modelName: 'fixture-embedding' }] };
};
const { detectAndClusterPhoto } = require('../lib/face_auto_pipeline');
const { mock } = require('node:test');
const photoEdit = require('../lib/photo_tone/save.cjs');
const prepareEdit = photoEdit.preparePhotoEdit;
let fixturePixels;
const mediaFixture = mock.method(photoEdit, 'preparePhotoEdit', input => prepareEdit(
  fixturePixels ? { ...input, loadOriginal: async () => fixturePixels } : input));
const photosRouter = require('../routes/photos');
mediaFixture.mock.restore();
const facesRouter = require('../routes/faces');

const create = async (sql, params) => (await pool.query(sql, params))[0].insertId;
const readPhoto = async id => (await pool.query('SELECT * FROM photos WHERE id = ?', [id]))[0][0];
const albumRows = async id => (await pool.query('SELECT photo_ids FROM projects WHERE id = ?', [id]))[0][0].photo_ids;

async function verifyEditCommitRecovery(editId, request, objects) {
  fixturePixels = await require('sharp')({create:{width:40,height:32,channels:3,background:'#768fa1'}}).jpeg().toBuffer();
  const configured = mock.method(storage, 'isConfigured', () => true);
  const writeObject = mock.method(storage, 'uploadBuffer', async (key, bytes) => objects.set(key, bytes));
  const getConnection = pool.getConnection.bind(pool);
  const lostAck = mock.method(pool, 'getConnection', async () => {
    const connection = await getConnection();
    const commit = connection.commit.bind(connection);
    connection.commit = async () => { await commit(); throw Error('Fixture lost commit acknowledgement'); };
    return connection;
  });
  try {
    await request('/'+editId, { method:'PATCH', data:{description:'编辑保存', adjustments:{exposure:.5}}, status:500 });
    const saved = await readPhoto(editId);
    assert.equal(saved.description, '编辑保存');
    const edit = getBakedEdit(saved);
    assert.ok(edit && objects.has(edit.url) && objects.has(edit.thumbUrl), 'Committed media survives a lost acknowledgement');
    lostAck.mock.restore();
    const beforeFailure = [...objects.keys()].sort();
    const failedWrite = mock.method(require('../lib/queries/photos'), 'saveEditedMetadata', async () => { throw Error('Fixture failed before commit'); });
    try {
      await request('/'+editId, {method:'PATCH', data:{adjustments:{exposure:.7}}, status:500});
    } finally { failedWrite.mock.restore(); }
    assert.deepEqual([...objects.keys()].sort(), beforeFailure, 'A confirmed uncommitted edit cleans only its own renders');
    assert.equal(getBakedEdit(await readPhoto(editId)).url, edit.url);
  } finally {
    lostAck.mock.restore();
    writeObject.mock.restore();
    configured.mock.restore();
    fixturePixels = null;
  }
}

async function verifyConcurrentMetadata(photoId, request) {
  const patch = (data, status=200) => request('/'+photoId, { method:'PATCH', data, status });
  await patch({description:'开幕记录', tags:['校园活动']});
  await patch({description:'编辑甲补充了开幕时间', expectedMetadata:{description:'开幕记录'}});
  await patch({tags:['校园活动','合影'], expectedMetadata:{tags:['校园活动']}});
  const stale = {description:'编辑乙补充了最后的合影', tags:['毕业季'],
    expectedMetadata:{description:'开幕记录', tags:['校园活动','合影']}};
  const conflict = await patch(stale, 409);
  assert.equal(conflict.error, 'PHOTO_METADATA_CHANGED');
  assert.deepEqual(conflict.fields, ['description']);
  assert.equal(conflict.current.description, '编辑甲补充了开幕时间');
  assert.deepEqual((await readPhoto(photoId)).tags, ['校园活动','合影'], 'Neither field is written on a conflict');
  await patch({...stale, expectedMetadata:{...stale.expectedMetadata,description:conflict.current.description}});
  await patch(stale); // A second delivery of an already accepted edit is harmless.
  const tagConflict = await patch({tags:['合影'],expectedMetadata:{tags:['校园活动']}}, 409);
  assert.deepEqual(tagConflict.fields, ['tags']);
  assert.deepEqual(tagConflict.current.tags, ['毕业季']);
  await pool.query("UPDATE photos SET description='稍后生成的 AI 描述',description_source='ai' WHERE id=?", [photoId]);
  await patch({description:'编辑核实的活动描述',expectedMetadata:{description:''}});
  const saved = await readPhoto(photoId);
  assert.deepEqual([saved.description,saved.description_source,saved.tags],['编辑核实的活动描述','editor',['毕业季']]);
}

async function main() {
  await require('./test_photo_quality_policy').verifyPhotoQualitySql(pool);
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
  const [fixturePermission] = await pool.query("INSERT IGNORE INTO role_permissions (role, permission) VALUES ('photographer', 'photos.view')");
  await pool.query('INSERT INTO face_search_grants (organization_id, user_id, college_wide, can_manage, granted_by) VALUES (?, ?, 1, 1, ?)',
    [org, actor, actor]);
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
  const sharedGrant = await makeGrant(shared, 'collaborate');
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
  await pool.query("UPDATE photos SET thumb_url=CONCAT(thumb_url,'?size=preview#image') WHERE id=?", [secondPhoto]);
  const video = await photo('video', second, actor, sourceUnit, 'video');
  const pending = await photo('pending-face', second);
  const rejected = await photo('rejected-face', second);
  const faceTaskKeys = [String(pending), String(rejected)];
  const readSharedPhoto = await photo('read-shared', readOnly, colleague, targetUnit);
  const privatePhoto = await photo('private', restricted, colleague);
  const person = await create('INSERT INTO face_persons (organization_id, person_no, name) VALUES (?, ?, ?)',
    [org, 1, 'Confirmed fixture person']);
  await pool.query(
    `INSERT INTO photo_faces (photo_id, project_id, organization_id, person_id, face_no,
        bbox_x, bbox_y, bbox_w, bbox_h, bbox_unit, model_name, status)
     VALUES (?, ?, ?, ?, 1, .1, .1, .2, .2, 'ratio', 'test', 'confirmed'),
            (?, ?, ?, ?, 2, .1, .1, .2, .2, 'ratio', 'test', 'rejected'),
            (?, ?, ?, ?, 3, .1, .1, .2, .2, 'ratio', 'test', 'legacy_blocked'),
            (?, ?, ?, NULL, 1, .2, .2, .2, .2, 'ratio', 'test', 'detected'),
            (?, ?, ?, NULL, 1, .2, .2, .2, .2, 'ratio', 'test', 'rejected')`,
    [first, original, org, person, first, original, org, person, first, original, org, person,
      secondPhoto, second, org, rejected, second, org]
  );
  await pool.query(
    `INSERT INTO runtime_tasks (kind, dedupe_key, lane, status, payload, available_at)
     VALUES ('face', ?, 'face', 'running', JSON_OBJECT('photoId', ?), 0),
            ('face', ?, 'face', 'queued', JSON_OBJECT('photoId', ?), 0)`,
    [faceTaskKeys[0], pending, faceTaskKeys[1], rejected]);
  await pool.query('UPDATE photos SET timeline_section_id = ? WHERE id = ?', [section, moved]);
  await pool.query(
    `INSERT INTO photo_faces (photo_id, project_id, organization_id, face_no, bbox_x, bbox_y, bbox_w, bbox_h, bbox_unit, model_name)
     VALUES (?, ?, ?, 1, .1, .1, .2, .2, 'ratio', 'test')`, [moved, original, org]
  );
  const sourceFaces = await loadPhotoFaces([first, moved, secondPhoto], pool);
  for (const face of sourceFaces) {
    await saveObservation(face, { binding: 'clear', visibility: 'clear', colors: ['blue'],
      observation: 'Fixture clothing observation' }, pool);
  }
  await pool.query(
    'UPDATE photo_person_observations SET source_key = REPEAT(\'0\', 64) WHERE face_id = ?',
    [sourceFaces.find(face => face.photoId === secondPhoto).id]);
  await pool.query(
    `INSERT INTO ai_image_embeddings (photo_id, model_name, embedding)
     VALUES (?, 'resnet50', JSON_ARRAY(0, 0)), (?, 'resnet50', JSON_ARRAY(1, 2)), (?, 'other-model', JSON_ARRAY(3, 4))`,
    [first, first, first]);
  const revision = randomUUID();
  const editPrefix = `uploads/photo-edits/${first}/${revision}/`;
  const baked = { photoId: first, revision, width: 1200, height: 800,
    url: editPrefix + 'image.jpg', thumbUrl: editPrefix + 'thumb.webp' };
  objects.set(baked.url, 'adjusted photo');
  objects.set(baked.thumbUrl, 'adjusted preview');
  await pool.query(`UPDATE photos SET adjustments = ?, capture_time = '2026-10-01', ai_score = 92,
    ai_quality = JSON_OBJECT('fixture', 1), ocr_text = 'fixture OCR', detailed_description = 'fixture detail' WHERE id = ?`,
  [JSON.stringify({ exposure: 12, baked }), first]);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const id = Number(req.get('x-test-user'));
    if (![actor, viewer, limited, colleague].includes(id)) return res.sendStatus(401);
    req.user = { id, role: 'photographer', organization_id: org };
    next();
  });
  app.use('/api', facesRouter);
  app.use('/api/photos', photosRouter);
  app.use('/api/projects', require('../routes/projects'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const request = async (path, { user = actor, data, status = 200, method = data ? 'POST' : 'GET' } = {}) => {
    const apiPath = path.startsWith('/api/') ? path : '/api/photos' + path;
    const res = await fetch(`http://127.0.0.1:${server.address().port}${apiPath}`, {
      method, headers: { 'Content-Type': 'application/json', 'x-test-user': String(user) },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await res.json();
    assert.equal(res.status, status, `${path}: ${JSON.stringify(result)}`);
    return result;
  };
  const transfer = (photoIds, targetProjectId, mode, status = 200, user) =>
    request('/album-transfer', { data: { photoIds, targetProjectId, mode }, status, user });
  const writeAi = async (id, description) => {
    const { automaticDescriptionUpdate, automaticTagUpdate } = require('../lib/photo_editorial_metadata');
    const summary = automaticDescriptionUpdate(description);
    const labels = automaticTagUpdate(JSON.stringify([description]));
    await pool.query(`UPDATE photos SET ${summary.sql}, ${labels.sql} WHERE id=?`,
      [...summary.params,...labels.params,id]);
  };
  try {
    await writeAi(first,'重新识图');
    const legacy = await readPhoto(first);
    assert.deepEqual([legacy.description,legacy.tags,legacy.description_source,legacy.tags_source],
      ['description',['fixture'],null,null]);
    await pool.query('UPDATE photos SET tags=NULL, description=NULL WHERE id=?',[first]);
    await writeAi(first,'首轮识图');
    await writeAi(first,'复核结果');
    const edited = await request('/'+first,{method:'PATCH',data:{description:'人工图注'}});
    assert.deepEqual([edited.descriptionSource,edited.tagsSource,edited.tags],['editor','ai',['复核结果']]);
    await writeAi(first,'补充标签');
    assert.equal((await readPhoto(first)).description,'人工图注');
    const recommend = () => request('/'+first,{method:'PATCH',data:{recommend:true}});
    const recommended = await Promise.all([recommend(), recommend()]);
    for (const result of recommended) {
      assert.deepEqual(result.tags, ['补充标签','推荐']);
      assert.equal(result.tagsSource, 'editor');
    }
    const removePick = () => request('/'+first,{method:'PATCH',data:{recommend:false}});
    await pool.query('UPDATE photos SET tags=JSON_ARRAY(?,?,?,?,?) WHERE id=?',
      ['补充标签','AI recommended',' 推荐 ','推荐','不推荐背景',first]);
    for (const result of await Promise.all([removePick(), removePick()])) {
      assert.deepEqual(result.tags, ['补充标签','AI recommended','不推荐背景']);
    }
    await pool.query("UPDATE photos SET tags=JSON_ARRAY('补充标签'), tags_source='ai' WHERE id=?", [first]);
    assert.equal((await removePick()).tagsSource, 'ai', 'Repeated unpicking must not claim automatic tags as editor-owned');
    await request('/'+first,{method:'PATCH',data:{recommend:'false'},status:400});
    await request('/'+first,{method:'PATCH',data:{recommend:false,tags:[]},status:400});
    await recommend();
    const { searchPhotos } = require('../lib/photo_search');
    const scopedSearch = (q, extra) => searchPhotos({ q, orgId: org, projectId: original, enableAi: false,
      faceSearchAllowed: false, ...extra });
    await pool.query("UPDATE photos SET ai_quality=JSON_SET(ai_quality, '$.tier', 'medium') WHERE id=?", [first]);
    const picks = await scopedSearch('人工推荐的照片');
    assert.deepEqual(picks.list.map(photo => Number(photo.id)), [first]);
    assert.ok(picks.search.chips.includes('人工推荐'));
    assert.deepEqual(picks.tokens, []);
    assert.ok(!(await scopedSearch('排除人工推荐')).list.some(photo => Number(photo.id) === first));
    assert.ok(!(await scopedSearch('AI 推荐')).list.some(photo => Number(photo.id) === first));
    assert.ok((await scopedSearch('AI 中等')).list.some(photo => Number(photo.id) === first));
    await pool.query("UPDATE photos SET ai_quality=JSON_REMOVE(ai_quality, '$.tier'), tags=JSON_QUOTE(?) WHERE id=?",
      ['校园活动，AI rejected；推荐', first]);
    assert.ok((await scopedSearch('AI 不推荐')).list.some(photo => Number(photo.id) === first),
      'Search reads the same legacy defect tag as the album badge, even on a high-scoring photo');
    assert.ok(!(await scopedSearch('AI 推荐')).list.some(photo => Number(photo.id) === first));
    await pool.query("UPDATE photos SET ai_quality=JSON_SET(ai_quality, '$.tier', 'medium') WHERE id=?", [first]);
    const onlyMine = await scopedSearch('人工推荐', { ownPhotosOnly: true, userId: limited });
    assert.deepEqual(onlyMine.list, []);
    await request('/'+first,{method:'PATCH',data:{tags:[],recommend:true},status:400});
    await request('/'+first,{method:'PATCH',data:{tags:[]}});
    await writeAi(first,'再分析');
    const sharedPreview = await photo('collaborative-source', stale, colleague, targetUnit);
    const previewIds = [sharedPreview, readSharedPhoto, first, privatePhoto, 999999];
    const previewTransferSources = (ids, user = actor) => request('/album-transfer-targets?sourceAvailability=1&photoIds=' + ids.join(','), {user});
    const mixed = await previewTransferSources(previewIds);
    assert.deepEqual(mixed.availablePhotoIds, [sharedPreview, first], 'Only locally copyable and collaborative sources appear, in submitted order');
    assert.ok(mixed.albums.some(album => album.id === local));
    assert.ok(mixed.albums.every(album => ![original, stale].includes(album.id)));
    assert.deepEqual(await previewTransferSources(previewIds, limited), { maxPhotos:100, availablePhotoIds:[], albums:[] });
    await request('/album-transfer-targets?photoIds=' + previewIds.join(','), {status:404});
    const { albums, maxPhotos } = await request(`/album-transfer-targets?photoIds=${first},${secondPhoto}`);
    assert.equal(maxPhotos, 100);
    const tooMany = Array.from({length:maxPhotos + 1}, (_, i) => i + 1);
    assert.equal((await request('/album-transfer-targets?photoIds=' + tooMany.join(','), {status:413})).error, 'ALBUM_TRANSFER_LIMIT');
    assert.equal((await transfer(tooMany, local, 'copy', 413)).error, 'ALBUM_TRANSFER_LIMIT');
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
    assert.equal((await request(`/api/projects/${stale}/sharing-status`, { status: 404 })).error, 'PROJECT_NOT_FOUND');
    assert.equal(objects.size, before, 'a revoked grant must not leave written files');
    assert.deepEqual((await previewTransferSources([first, sharedPreview])).availablePhotoIds, [first]);
    await transfer([first, sharedPreview], local, 'copy', 404);
    assert.equal(objects.size, before, 'Submitting a batch with a revoked source makes no copies');


    const importedSource = { type: 'external_import', provider: 'photoplus', sourcePhotoId: 'vendor-photo-42',
      sourceAlbumTitle: '原始活动相册', importJobId: 42 };
    await pool.query('UPDATE photos SET source_attribution = ? WHERE id = ?', [JSON.stringify(importedSource), secondPhoto]);
    const copied = await transfer([first, secondPhoto, first], shared, 'copy');
    const sharingStatus = await request(`/api/projects/${copied.targetProjectId}/sharing-status`);
    assert.equal(sharingStatus.sharing.direction, 'received');
    assert.equal(sharingStatus.sharing.mode, 'collaborate');
    const targetDetails = await request(`/api/projects/${copied.targetProjectId}?includeFaces=0`);
    assert.ok(targetDetails.photos.some(photo => photo.id === copied.photoIds[0]));
    assert.ok(targetDetails.photos.every(photo => photo.id !== first));
    const importedCopy = (await readPhoto(copied.photoIds[1])).source_attribution;
    assert.equal(importedCopy.sourcePhotoId, 'vendor-photo-42');
    assert.equal(importedCopy.sourceAlbumTitle, importedSource.sourceAlbumTitle);
    assert.equal(importedCopy.sourceUnitId, sourceUnit);
    assert.equal(importedCopy.localSourcePhotoId, secondPhoto);
    assert.ok(importedCopy.copiedAt);
    assert.deepEqual((await readPhoto(secondPhoto)).source_attribution, importedSource);
    assert.equal(copied.photoIds.length, 2);
    const copy = await readPhoto(copied.photoIds[0]);
    const copyEdit = getBakedEdit(copy);
    assert.ok(copyEdit, 'copied edits are valid for the new photo ID');
    assert.equal(copy.adjustments.exposure, 12);
    assert.equal(copy.project_id, shared);
    assert.equal(copy.unit_id, targetUnit);
    assert.equal(copy.photographer_id, actor);
    assert.equal(copy.title, 'first');
    assert.deepEqual(copy.tags, []);
    assert.equal(copy.tags_source,'editor');
    assert.equal(copy.description_source,'editor');
    await writeAi(copy.id,'副本重分析');
    const reanalyzed = await readPhoto(copy.id);
    assert.deepEqual([reanalyzed.description,reanalyzed.tags],['人工图注',[]]);
    assert.equal(copy.original_filename, 'first');
    assert.equal(copy.description, '人工图注');
    assert.equal(copy.detailed_description, 'fixture detail');
    assert.equal(copy.ocr_text, 'fixture OCR');
    assert.equal((await request('/' + copy.id)).ocrText, 'fixture OCR');
    const hidden = await request('/' + first, { user: limited, status: 404 });
    assert.equal(hidden.ocrText, undefined);

    assert.equal(copy.ai_score, 92);
    assert.deepEqual(copy.ai_quality, { fixture: 1, tier: 'medium' });
    assert.deepEqual(copy.capture_time, (await readPhoto(first)).capture_time);
    assert.equal(copy.source_attribution.sourcePhotoId, first);
    const [copiedFaces] = await pool.query(
      'SELECT person_id, project_id, status FROM photo_faces WHERE photo_id = ?', [copy.id]);
    assert.deepEqual(copiedFaces, [{ person_id: person, project_id: shared, status: 'confirmed' }],
      'copies must retain confirmed faces under the target album');
    const facialDetail = await request(`/${copy.id}/faces`);
    assert.equal(facialDetail.total, 1);
    assert.equal(Number(facialDetail.faces[0].personId), person);
    assert.equal((await request(`/${copy.id}/faces`, { user: colleague, status: 403 })).error, 'FACE_SEARCH_GRANT_REQUIRED');
    const [freshFace, staleFace] = (await loadPhotoFaces(copied.photoIds, pool)).sort((a, b) => a.photoId - b.photoId);
    const observations = await readObservations([freshFace, staleFace], pool);
    assert.notEqual(freshFace.id, sourceFaces.find(face => face.photoId === first).id);
    assert.deepEqual(observations.get(freshFace.id).colors, ['blue']);
    assert.equal(observations.has(staleFace.id), false, 'stale visual evidence is not reused under a new key');
    const [embeddings] = await pool.query(
      'SELECT model_name, embedding FROM ai_image_embeddings WHERE photo_id = ? ORDER BY model_name', [copy.id]);
    assert.deepEqual(embeddings, [{ model_name: 'other-model', embedding: [3, 4] }, { model_name: 'resnet50', embedding: [1, 2] }]);
    assert.equal((await readPhoto(first)).project_id, original);
    assert.equal((await readPhoto(secondPhoto)).project_id, second);
    assert.deepEqual(await albumRows(shared), copied.photoIds);
    assert.equal(objects.get(storage.keyFromUrlOrPath(copy.url)), 'first');
    assert.equal(objects.get(copyEdit.url), 'adjusted photo');
    await storage.deleteObjectsForPhotoRows([await readPhoto(first)]);
    assert.equal(objects.get(storage.keyFromUrlOrPath(copy.url)), 'first');
    assert.equal(objects.get(copyEdit.url), 'adjusted photo');

    await pool.query("UPDATE photos SET ai_status='running' WHERE id=?", [pending]);
    for (const [kind, lane] of [['semantic','vision'], ['image-similarity','similarity']]) {
      await pool.query("INSERT INTO runtime_tasks (kind,dedupe_key,lane,status,payload,available_at) VALUES (?,?,?,'queued',JSON_OBJECT('id',?),0)",
        [kind, String(pending), lane, pending]);
    }
    const pendingCopy = await transfer([pending, rejected], local, 'copy');
    const newPendingId = pendingCopy.photoIds[0];
    const newPending = await readPhoto(newPendingId);
    const [analysis] = await pool.query("SELECT kind, payload FROM runtime_tasks WHERE dedupe_key=? AND kind IN ('semantic','image-similarity') ORDER BY kind", [String(newPendingId)]);
    assert.equal(newPending.ai_status, 'pending');
    assert.deepEqual(analysis, [
      { kind: 'image-similarity', payload: { insertedId: newPendingId, thumbRel: newPending.thumb_url } },
      { kind: 'semantic', payload: { id: newPendingId, relPath: newPending.thumb_url } },
    ]);
    faceTaskKeys.push(...pendingCopy.photoIds.map(String));
    const [copyFaceTasks] = await pool.query("SELECT payload, status FROM runtime_tasks WHERE kind = 'face' AND dedupe_key IN (?)",
      [pendingCopy.photoIds.map(String)]);
    assert.deepEqual(copyFaceTasks, [{ payload: { photoId: pendingCopy.photoIds[0], uploaderId: actor }, status: 'queued' }],
      'only an unfinished original without a reviewed face gets a new detection task');

    const sameUnitMove = await transfer([secondPhoto], local, 'move');
    assert.deepEqual(sameUnitMove.photoIds, [secondPhoto]);
    assert.equal((await readPhoto(secondPhoto)).url, `/uploads/units/${sourceUnit}/second.jpg`);
    assert.deepEqual(await albumRows(second), [video, pending, rejected]);
    assert.deepEqual(await albumRows(local), [...pendingCopy.photoIds, secondPhoto]);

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
    assert.equal(result.source_attribution.sourceUnitId, sourceUnit);
    assert.equal(result.source_attribution.sourceProjectId, original);
    assert.ok(result.source_attribution.movedAt);
    assert.equal(result.source_attribution.copiedAt, undefined);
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
    const [movedFace] = await loadPhotoFaces([moved], pool);
    assert.equal(movedFace.id, sourceFaces.find(face => face.photoId === moved).id);
    assert.deepEqual((await readObservations([movedFace], pool)).get(movedFace.id).colors, ['blue']);
    const retrySource = await photo('retryable-copy');
    const copyRequest = { photoIds: [retrySource], targetProjectId: local, mode: 'copy', clientRequestId: 'retry-same-selection' };
    const previousIds = await albumRows(local);
    const previousObjects = objects.size;
    const [a, b] = await Promise.all([request('/album-transfer', { data: copyRequest }), request('/album-transfer', { data: copyRequest })]);
    assert.deepEqual(b, a, 'Concurrent submissions of the same action return the same copy');
    assert.deepEqual(await albumRows(local), [...previousIds, ...a.photoIds]);
    assert.equal(objects.size, previousObjects + 2, 'Only one original and thumbnail remain after concurrent copies');
    const storedAfterCopy = [...objects.keys()].sort();
    assert.deepEqual(await request('/album-transfer', { data: copyRequest }), a);
    assert.deepEqual([...objects.keys()].sort(), storedAfterCopy, 'Replaying a receipt creates no more stored files');
    const conflict = await request('/album-transfer', { data: { ...copyRequest, targetProjectId: shared }, status: 409 });
    assert.equal(conflict.error, 'ALBUM_TRANSFER_REQUEST_CONFLICT');
    const independent = { ...copyRequest, clientRequestId: 'intentional-second-copy' };
    failCopy = key => {
      if (key.endsWith('-thumb.webp')) throw Object.assign(new Error('changed preview'), { $metadata: { httpStatusCode: 412 } });
      return false;
    };
    const replaced = await request('/album-transfer', { data: independent, status: 409 });
    assert.equal(replaced.error, 'ALBUM_TRANSFER_SOURCE_CHANGED');
    assert.deepEqual([...objects.keys()].sort(), storedAfterCopy, 'A changed thumbnail also cleans up its staged original');
    failCopy = () => true;
    await request('/album-transfer', { data: independent, status: 502 });
    failCopy = () => false;
    const secondReceipt = await request('/album-transfer', { data: independent });
    assert.notDeepEqual(secondReceipt.photoIds, a.photoIds, 'A failed attempt can retry and an intentional second copy is independent');
    const moveRequest = { ...copyRequest, mode: 'move', clientRequestId: 'retry-after-move' };
    const moveReceipt = await request('/album-transfer', { data: moveRequest });
    assert.deepEqual(await request('/album-transfer', { data: moveRequest }), moveReceipt);
    assert.deepEqual(moveReceipt.photoIds, [retrySource]);
    const upload = require('../routes/upload');
    await upload.appendPhotoIdToProjectBestEffort(original, retrySource);
    assert.ok(!(await albumRows(original)).includes(retrySource), 'Late upload completion must not put a moved photo back in its old ordering');
    await upload.appendPhotoIdToProjectBestEffort(local, retrySource);
    assert.equal((await albumRows(local)).filter(id => id === retrySource).length, 1);
    const detectingPhoto = await photo('moved-during-recognition');
    duringDetection = () => transfer([detectingPhoto], local, 'move');
    const completed = await detectAndClusterPhoto({ photoId: detectingPhoto, force: false });
    assert.equal(completed.insertedRows, 1);
    const faceLocation = () => pool.query('SELECT id, project_id FROM photo_faces WHERE photo_id = ?', [detectingPhoto])
      .then(([rows]) => rows);
    const [detectedFace] = await faceLocation();
    const identityOf = async photoId => presentPeople(await loadPhotoFaces([photoId], pool, org), new Map())[0];
    assert.equal((await identityOf(detectingPhoto)).identitySource, 'automatic');
    assert.equal(detectedFace.project_id, local, 'A background result belongs to the album that owns the photo when detection finishes');
    duringDetection = () => transfer([detectingPhoto], original, 'move');
    await request('/' + detectingPhoto + '/faces/detect', { data: { force: true }, status: 409 });
    assert.deepEqual(await faceLocation(), [{ id: detectedFace.id, project_id: original }], 'An interactive refresh started in the old album must preserve the moved face');
    const changingPhoto = await photo('replacement-during-detection');
    duringDetection = () => pool.query("UPDATE photos SET url=REPLACE(url,'.jpg','.JPG') WHERE id=?", [changingPhoto]);
    const obsoleteDetection = await detectAndClusterPhoto({ photoId: changingPhoto, force: false });
    assert.equal(obsoleteDetection.reason, 'photo_media_changed', 'Results from the earlier file must be discarded even in the same album');
    const faceIds = () => pool.query('SELECT id FROM photo_faces WHERE photo_id=?', [changingPhoto]).then(([rows]) => rows);
    assert.deepEqual(await faceIds(), []);
    const fresh = await detectAndClusterPhoto({ photoId: changingPhoto, force: false });
    assert.equal(fresh.insertedRows, 1);
    const savedFaceIds = await faceIds();
    duringDetection = () => pool.query("UPDATE photos SET public_download_url='/uploads/new-rendition.jpg' WHERE id=?", [changingPhoto]);
    const mediaConflict = await request('/' + changingPhoto + '/faces/detect', { data: { force: true }, status: 409 });
    assert.match(mediaConflict.error, /文件/);
    assert.deepEqual(await faceIds(), savedFaceIds, 'A stale interactive result leaves the existing rows intact');
    const parallelPhoto = await photo('concurrent-recognition');
    let earlierResult;
    duringDetection = async () => { earlierResult = await detectAndClusterPhoto({ photoId: parallelPhoto, force: false }); };
    const late = await detectAndClusterPhoto({ photoId: parallelPhoto, force: false });
    assert.equal(earlierResult.insertedRows, 1);
    assert.equal(late.reason, 'already_has_faces', 'Non-forced workers retain a result completed during detection');
    const labelFace = (faceId, personId) => request('/api/faces/label', { data: { faceId, personId } });
    duringDetection = () => labelFace(detectedFace.id, person);
    await request('/' + detectingPhoto + '/faces/detect', { data: { force: true }, status: 409 });
    const feedbackOf = async photoId => (await pool.query(
      'SELECT event_id, face_id, person_id, sample_kind, normalized_embedding FROM face_identity_feedback WHERE photo_id = ?',
      [photoId]))[0];
    const [review] = await feedbackOf(detectingPhoto);
    assert.equal(review.face_id, detectedFace.id);
    assert.equal(review.sample_kind, 'explicit');
    assert.equal((await identityOf(detectingPhoto)).identitySource, 'explicit');
    assert.deepEqual(review.normalized_embedding, [1, 0]);
    const copyReviewed = async (id, target) => (await transfer([id], target, 'copy')).photoIds[0];
    const firstCopy = await copyReviewed(detectingPhoto, local);
    const secondCopy = await copyReviewed(firstCopy, original);
    await pool.query('DELETE FROM photos WHERE id = ?', [detectingPhoto]);
    for (const id of [firstCopy, secondCopy]) {
      const result = await detectAndClusterPhoto({ photoId: id, force: true });
      assert.equal(result.reason, 'manual_faces_protected', 'Copies retain review protection when the original is gone');
      const [inherited] = await feedbackOf(id);
      assert.equal(inherited.event_id, review.event_id);
      assert.equal(inherited.person_id, person);
      assert.equal(inherited.sample_kind, 'inherited');
      assert.equal((await identityOf(id)).identitySource, 'inherited');
      assert.equal(inherited.normalized_embedding, null, 'Copying must not manufacture additional human training samples');
    }
    await labelFace((await feedbackOf(firstCopy))[0].face_id, null);
    const [unassigned] = await feedbackOf(firstCopy);
    assert.equal(unassigned.sample_kind, 'explicit');
    assert.equal(unassigned.person_id, null);
    const unlabeledCopy = await copyReviewed(firstCopy, original);
    const [inheritedRemoval] = await feedbackOf(unlabeledCopy);
    assert.equal(inheritedRemoval.person_id, null, 'Human removal of an identity also survives copying');
    assert.equal(inheritedRemoval.event_id, unassigned.event_id);
    const candidatePhoto = await photo('candidate-review', local);
    const newPerson = await create("INSERT INTO face_persons(organization_id,person_no,name) VALUES (?,100000,'候选乙')", [org]);
    const privatePerson = await create("INSERT INTO face_persons(organization_id,person_no,name) VALUES (?,100001,'私有素材人物')", [org]);
    const addFace = (photoId, projectId, personId, status) => create(`INSERT INTO photo_faces
      (photo_id,project_id,organization_id,person_id,face_no,bbox_x,bbox_y,bbox_w,bbox_h,model_name,status)
      VALUES (?,?,?,?,91,.1,.1,.2,.2,'fixture',?)`, [photoId, projectId, org, personId, status]);
    await addFace(otherUploader, original, newPerson, 'confirmed');
    await addFace(privatePhoto, restricted, privatePerson, 'confirmed');
    const uncertain = await addFace(candidatePhoto, local, null, 'suspect');
    const reviewPath = '/api/faces/' + uncertain + '/person?compact=1&includeAvatar=0';
    const rankings = async ids => pool.query('UPDATE photo_faces SET extra=? WHERE id=?',
      [JSON.stringify({clusterDecision:'ambiguous_match', clusterCandidates:ids.map(personId => ({personId}))}), uncertain]);
    await rankings([newPerson, privatePerson, person]);
    assert.equal((await request(reviewPath)).reviewCandidates, undefined);
    await pool.query('INSERT INTO face_search_grants(organization_id,user_id,college_wide,can_manage,granted_by) VALUES (?,?,1,0,?)',
      [org, viewer, actor]);
    assert.equal((await request(reviewPath + '&reviewCandidates=1', {user: viewer})).reviewCandidates, undefined);
    const reviewChoices = async () => (await request(reviewPath + '&reviewCandidates=1')).reviewCandidates;
    assert.deepEqual((await reviewChoices()).map(item => item.personId), [String(newPerson)],
      'Only visible people from the original first two ranks are presented');
    await rankings([newPerson, person]);
    assert.deepEqual((await reviewChoices()).map(item => item.personId), [String(newPerson), String(person)]);
    assert.deepEqual(await feedbackOf(candidatePhoto), [], 'Opening and comparing candidates is read-only');
    const candidateLabel = (id, status) => request('/api/faces/label',
      { data: {faceId: uncertain, personId: id, reviewCandidate: true}, status });
    await pool.query('UPDATE face_persons SET merged_into=? WHERE id=?', [person, newPerson]);
    assert.equal((await candidateLabel(newPerson, 409)).error, 'FACE_REVIEW_CHANGED');
    assert.deepEqual((await reviewChoices()).map(item => item.personId), [String(person)]);
    assert.deepEqual(await feedbackOf(candidatePhoto), []);
    await candidateLabel(person, 200);
    const [chosen] = await feedbackOf(candidatePhoto);
    assert.deepEqual([chosen.sample_kind, chosen.person_id], ['explicit', person]);
    assert.equal((await candidateLabel(newPerson, 409)).error, 'FACE_REVIEW_CHANGED');
    assert.deepEqual(await feedbackOf(candidatePhoto), [chosen], 'A stale review cannot overwrite a previous confirmation');

    const tagAlbum = await makeAlbum('Legacy tag gallery');
    const cover = await photo('editor-cover', tagAlbum);
    const oldTags = ['合影', '推荐', '毕业季'];
    await pool.query('UPDATE photos SET tags=JSON_QUOTE(?) WHERE id=?', ['合影， 推荐；毕业季', cover]);
    await pool.query('UPDATE projects SET tags=JSON_QUOTE(?) WHERE id=?', ['校园; 活动', tagAlbum]);
    for (let i = 0; i < 6; i++) await photo('recent-frame-' + i, tagAlbum);
    const newer = await photo('not-the-cover', tagAlbum);
    await pool.query('UPDATE photos SET tags=JSON_ARRAY(?, ?) WHERE id=?', ['合影花絮','不推荐', newer]);
    assert.deepEqual((await request('/' + cover)).tags, oldTags);
    const listed = await request('/?projectId=' + tagAlbum + '&limit=50');
    assert.deepEqual(listed.find(p => p.id === cover).tags, oldTags);
    await pool.query("UPDATE projects SET type='scenery' WHERE id=?", [tagAlbum]);
    const scenery = await request('/scenery/random?random=0&limit=100');
    assert.deepEqual(scenery.find(p => p.id === cover).tags, oldTags);
    const page = await request('/api/projects/list?keyword=Legacy%20tag%20gallery');
    assert.deepEqual(page.list[0].tags, ['校园', '活动']);
    assert.match(page.list[0].coverUrl, /editor-cover[.]jpg/);
    assert.equal(page.list[0].previewImages.length, 6);
    assert.ok(!page.list[0].previewImages.some(p => p.id === cover));
    const videosAlbum = await makeAlbum('Campus video material');
    const fileOnly = await photo('archived-movie', videosAlbum);
    await pool.query("UPDATE photos SET url='/uploads/old-interview.MOV?quality=full' WHERE id=?", [fileOnly]);
    const withPlayback = await photo('old-playback', videosAlbum);
    await pool.query("UPDATE photos SET playback_url='/uploads/proxy.mp4' WHERE id=?", [withPlayback]);
    const configured = storage.isConfigured;
    const signedGet = storage.signedGetUrl;
    try {
      storage.isConfigured = () => true;
      storage.signedGetUrl = async (key, options) => ({signedUrl:'https://media.example.test/?' +
        new URLSearchParams({key, name:options.downloadName}), expiresIn:60});
      for (const [id, key, suffix] of [[fileOnly, 'uploads/old-interview.MOV', '.mov'], [withPlayback, 'uploads/proxy.mp4', '_播放版.mp4']]) {
        const signed = new URL((await request('/' + id + '/direct-url?variant=original&download=1')).url);
        assert.equal(signed.searchParams.get('key'), key);
        assert.ok(signed.searchParams.get('name').endsWith(suffix));
        const media = await request('/' + id);
        const refreshed = new URL(id === fileOnly ? media.url : media.playbackUrl);
        assert.equal(refreshed.pathname, '/api/image/' + key);
        assert.ok(await authorizeMediaKey(key, refreshed.searchParams.get('ma')));
      }
    } finally {
      storage.isConfigured = configured;
      storage.signedGetUrl = signedGet;
    }
    const recentClip = await photo('current-clip', videosAlbum, actor, sourceUnit, 'video');
    const stills = [];
    for (let i = 0; i < 12; i++) stills.push(await photo('newer-still-' + i, videosAlbum));
    await pool.query("UPDATE photos SET playback_url='/uploads/old-preview.JPG?size=small' WHERE id=?", [stills[0]]);
    await pool.query("UPDATE photos SET created_at='2024-01-01' WHERE id IN (?)", [[fileOnly, withPlayback, recentClip]]);
    const previews = await require('../lib/project_previews').createProjectPreviewReader(pool)(videosAlbum, org);
    assert.deepEqual(previews.photos.map(item => item.id).sort((a,b) => a-b), stills,
      'Album representatives exclude original and proxy-only videos and keep photos with JPEG previews');
    const legacyMediaPage = await request('/?projectId=' + videosAlbum + '&limit=500&includeVideoAnalysis=1');
    assert.equal(legacyMediaPage.length, 10);
    assert(legacyMediaPage.every(row => row.type !== 'video'));
    const videoUrl = '/?projectId=' + videosAlbum + '&limit=2&mediaType=video&cursor=';
    const videosPage = await request(videoUrl);
    assert.deepEqual(videosPage.list.map(row => row.id), [recentClip, withPlayback]);
    assert.equal(videosPage.hasMore, true);
    await photo('newly-imported-video', videosAlbum, actor, sourceUnit, 'video');
    const lastVideos = await request(videoUrl + videosPage.nextCursor);
    assert.deepEqual(lastVideos.list.map(row => row.id), [fileOnly]);
    assert.equal(lastVideos.list[0].mediaType, 'video');
    assert.equal(lastVideos.hasMore, false);
    assert.equal(lastVideos.nextCursor, null);
    assert.equal((await transfer([fileOnly], local, 'copy', 400)).error, 'ALBUM_TRANSFER_PHOTOS_ONLY');
    assert.equal((await transfer([withPlayback], local, 'move', 400)).error, 'ALBUM_TRANSFER_PHOTOS_ONLY');
    const searchUrl = '/search?projectId=' + videosAlbum + '&mediaType=image&sort=newest&pageSize=7';
    const searchFirst = await request(searchUrl);
    const searchNext = await request(searchUrl + '&page=2');
    assert.deepEqual([...searchFirst.list, ...searchNext.list].map(row => row.id), stills.toReversed());
    assert.deepEqual([searchFirst.total, searchFirst.hasMore, searchNext.total, searchNext.hasMore], [12, true, 12, false]);
    assert.equal((await request(searchUrl + '&q=' + encodeURIComponent('只看视频'))).total, 0);
    const videosFound = await request('/search?projectId=' + videosAlbum + '&mediaType=video');
    assert.equal(videosFound.total, 4);
    assert.ok(videosFound.list.every(row => row.mediaType === 'video'));
    await request('/search?mediaType=other', { status: 400 });
    const imagesUrl = '/?projectId=' + videosAlbum + '&mediaType=image&limit=7&cursor=';
    const firstImages = await request(imagesUrl);
    assert.deepEqual(firstImages.list.map(row => row.id), stills.toReversed().slice(0, 7));
    await photo('newer-than-cursor', videosAlbum);
    const lastImages = await request(imagesUrl + firstImages.nextCursor);
    assert.deepEqual(lastImages.list.map(row => row.id), stills.toReversed().slice(7));
    assert.equal(lastImages.hasMore, false);
    const sourceId = stills[2];
    const getKey = async (albumId, id) => {
      const found = await request('/search?mediaType=image&pageSize=200&projectId=' + albumId);
      const item = found.list.find(row => row.id === id);
      assert.ok(item?.selectionKey);
      assert.equal(Object.hasOwn(item, 'copy_origin_id'), false);
      return item.selectionKey;
    };
    const sourceKey = await getKey(videosAlbum, sourceId);
    assert.notEqual(await getKey(videosAlbum, stills[1]), sourceKey);
    const firstCopyId = (await transfer([sourceId], local, 'copy')).photoIds[0];
    assert.equal((await readPhoto(firstCopyId)).copy_origin_id, sourceId);
    assert.equal(await getKey(local, firstCopyId), sourceKey);
    await pool.query('UPDATE photos SET copy_origin_id=NULL WHERE id=?', [firstCopyId]);
    assert.equal(await getKey(local, firstCopyId), sourceKey, 'historical same-unit object keys identify the direct source');
    const nextCopyId = (await transfer([firstCopyId], shared, 'copy')).photoIds[0];
    assert.equal((await readPhoto(nextCopyId)).copy_origin_id, sourceId);
    assert.equal(await getKey(shared, nextCopyId), sourceKey);
    assert.equal(await getKey(shared, copied.photoIds[1]), await getKey(local, secondPhoto));
    const dated = [await makeAlbum('Calendar A'), await makeAlbum('Calendar B')];
    await pool.query("UPDATE projects SET event_date='2024-02-29', created_at='2024-01-01' WHERE id IN (?)", [dated]);
    for (const [index, expected] of dated.toReversed().entries()) {
      const page = await request('/api/projects/list?keyword=2024-02-29&dateFrom=2024-02-29&dateTo=2024-02-29&pageSize=1&page=' + (index + 1));
      assert.equal(page.total, 2);
      assert.equal(page.list[0].id, expected);
      assert.equal(page.hasMore, index === 0);
    }
    const excluded = await request('/api/projects/list?keyword=Calendar&dateFrom=2024-03-01');
    assert.equal(excluded.total, 0);
    const latest = await request('/api/projects/?limit=50');
    assert.match(latest.find(p => p.id === tagAlbum).coverUrl, /editor-cover[.]jpg/);
    const details = await request('/api/projects/' + tagAlbum + '?includeFaces=0');
    assert.match(details.coverFullUrl, /editor-cover[.]jpg/);
    assert.deepEqual(details.photos.find(p => p.id === cover).tags, oldTags);
    const context = await require('../lib/news_photo_context').hydrateNewsPhotoContext(
      {user: {id: actor, organization_id: org, role: 'photographer'}, get: () => undefined}, {selectedPhotos: [{id: cover}]});
    assert.deepEqual(context.selectedPhotos[0].tags, oldTags);
    assert.deepEqual(context.photoContext.albums[0].tags, ['校园', '活动']);
    const legacyPicks = await require('../lib/photo_search').searchPhotos({
      orgId: org, unitId: sourceUnit, userId: actor, projectId: tagAlbum,
      q: '人工推荐', enableAi: false, faceSearchAllowed: false,
    });
    assert.deepEqual(legacyPicks.list.map(p => [p.id, p.tags]), [[cover, oldTags]]);
    const repaired = await request('/' + cover, {method: 'PATCH', data: {recommend: true}});
    assert.deepEqual(repaired.tags, oldTags);
    assert.deepEqual((await readPhoto(cover)).tags, oldTags);
    await pool.query(`UPDATE projects SET admin_id=?, description='活动纪实', event_date='2026-11-23',
      meta=JSON_OBJECT('eventDate', '2026-11-23', 'origin', 'archive') WHERE id=?`, [actor, tagAlbum]);
    const updateAlbum = data => request('/api/projects/' + tagAlbum + '/update', {data});
    const renamed = await updateAlbum({projectName: '重命名的活动'});
    assert.deepEqual(renamed.tags, ['校园', '活动'], 'Renaming from the desktop must preserve album tags');
    assert.equal(renamed.description, '活动纪实');
    assert.equal(renamed.eventDate, '2026-11-23');
    const calendarEntry = await request('/api/projects/' + tagAlbum + '?includeFaces=0');
    assert.equal(calendarEntry.eventDate, '2026-11-23');
    assert.equal(renamed.meta.eventDate, '2026-11-23');
    assert.equal(renamed.meta.origin, 'archive');
    const [albumDate] = await pool.query("SELECT DATE_FORMAT(event_date, '%Y-%m-%d') AS iso FROM projects WHERE id=?", [tagAlbum]);
    assert.equal(albumDate[0].iso, '2026-11-23');
    const cleared = await updateAlbum({projectName: '重命名的活动', description: '', eventDate: null, tags: []});
    assert.deepEqual(cleared.tags, []);
    assert.equal(cleared.description, '');
    assert.equal(cleared.eventDate, null);
    assert.deepEqual(cleared.meta, {origin: 'archive'});
    await verifyConcurrentMetadata(await photo('concurrent-photo-edits'), request);
    await verifyEditCommitRecovery(await photo('edit-during-database-reconnect'), request, objects);
    const worker = require('../lib/face_auto_worker');
    const queued = await photo('recognition-in-progress');
    const declined = await photo('previously-rejected');
    const noJob = await photo('no-face-job');
    await pool.query("UPDATE photos SET ai_status='done' WHERE id IN (?)", [[queued, declined, noJob]]);
    await addFace(declined, original, null, 'rejected');
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    duringDetection = () => { entered.resolve(); return resume.promise; };
    let freshCopies;
    process.env.MAMAGE_DISTRIBUTED_RUNTIME = '0';
    process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED = '0';
    try {
      assert.equal(worker.enqueueFaceAutoJob({photoId:queued}), true);
      await entered.promise;
      assert.equal(worker.enqueueFaceAutoJob({photoId:declined}), true);
      freshCopies = (await transfer([queued, declined, noJob], shared, 'copy')).photoIds;
      assert.deepEqual([...await worker.pendingFaceIds(freshCopies)], [freshCopies[0]]);
    } finally {
      resume.resolve();
      await require('../lib/runtime_lifecycle').waitForIdle(() => worker.queueLength() === 0);
      process.env.MAMAGE_DISTRIBUTED_RUNTIME = '1';
      process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED = '1';
    }
    const [freshFaces] = await pool.query('SELECT photo_id, project_id FROM photo_faces WHERE photo_id IN (?) ORDER BY photo_id', [freshCopies]);
    assert.deepEqual(freshFaces, [{ photo_id: freshCopies[0], project_id: shared }], 'An independently scheduled copy finishes recognition in its destination album');
    const reviewStatus = await request(`/api/projects/${shared}/sharing-status`);
    assert.equal(reviewStatus.sharing.mode, 'collaborate');
    await pool.query('UPDATE internal_shares SET revoked_at = NOW() WHERE id = ?', [sharedGrant]);
    const afterRevocation = await request(`/api/projects/${shared}?includeFaces=0`, { status: 404 });
    assert.deepEqual(afterRevocation, { error: 'PROJECT_NOT_FOUND' });
    console.log('album photo transfer: permissions, independent media, face and similarity data, and rollback passed');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await pool.query("DELETE FROM runtime_tasks WHERE kind = 'face' AND dedupe_key IN (?)", [faceTaskKeys]);
    if (fixturePermission.insertId) await pool.query('DELETE FROM role_permissions WHERE id = ?', [fixturePermission.insertId]);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
