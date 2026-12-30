const assert = require('node:assert/strict');
const { test } = require('node:test');
const photos = require('../lib/queries/photos');

const workspace = { enabled: true, unitId: 7, userId: 47, collegeAdmin: false, ownPhotosOnly: true };
const galleryOptions = { orgId: 2, workspace, limit: 10 };

function database(run = () => [[{ id: 11 }]]) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params: [...params] });
      return run(sql, params);
    },
  };
}

test('authorized album gallery keeps its album unit, own-photo and private-album filters on every cursor page', async () => {
  const db = database();
  const type = "normal' OR 1=1";
  assert.deepEqual(await photos.listGalleryPhotos(db, {
    ...galleryOptions, album: { unit_id: 8 }, projectId: 91, type, mediaType: 'image', paged: true, cursor: 15,
  }), [{ id: 11 }]);
  const [{ sql, params }] = db.calls;
  assert.ok(sql.startsWith('SELECT /*+ NO_BNL(u, pts) */'), 'keep the cursor scan ordered through the metadata joins');
  assert.deepEqual(params, [2, 8, 47, type, 91, 15, 47, 11]);
  assert.match(sql, /p\.organization_id <=> \? AND p\.unit_id <=> \?/);
  assert.match(sql, /restricted\.id = p\.project_id[\s\S]*restricted\.restricted_to_user_id <> \?/);
  assert.match(sql, /p\.type = \? AND p\.project_id = \? AND p\.id < \? AND p\.photographer_id = \?/);
  assert.match(sql, /p\.playback_url/);
  assert.match(sql, /ORDER BY p\.id DESC LIMIT \?/);
  assert.ok(!sql.includes(type));
});

test('legacy gallery browsing preserves the distinction between an unscoped list and a null-unit album', async () => {
  const db = database();
  const legacy = { ...workspace, enabled: false, unitId: null, ownPhotosOnly: false };
  await photos.listGalleryPhotos(db, { ...galleryOptions, workspace: legacy, orgId: null });
  await photos.listGalleryPhotos(db, { ...galleryOptions, workspace: legacy, album: { unit_id: null }, projectId: 4, orgId: null });
  await photos.listGalleryPhotos(db, { ...galleryOptions, workspace: { ...workspace, unitId: null, collegeAdmin: true } });

  assert.doesNotMatch(db.calls[0].sql, /p\.unit_id/);
  assert.doesNotMatch(db.calls[0].sql, /NO_BNL|TRIM\(p\.thumb_url\)/);
  assert.deepEqual(db.calls[0].params, [null, 10]);
  assert.match(db.calls[1].sql, /p\.unit_id <=> \?/);
  assert.deepEqual(db.calls[1].params, [null, null, 4, 10]);
  assert.match(db.calls[2].sql, /p\.unit_id <=> \?/);
  assert.doesNotMatch(db.calls[2].sql, /restricted_to_user_id/);
  assert.deepEqual(db.calls[2].params, [2, null, 47, 10]);
});

test('gallery listing retries missing analysis schema with identical authorization and paging parameters', async () => {
  for (const code of ['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE']) {
    const db = database(sql => {
      if (sql.includes('photo_video_semantics')) throw Object.assign(Error('Missing schema'), { code });
      return [[{ id: 11 }]];
    });
    assert.deepEqual(await photos.listGalleryPhotos(db, {
      ...galleryOptions, includeVideoAnalysis: true, paged: true, cursor: 12,
    }), [{ id: 11 }]);
    const [main, fallback] = db.calls;
    assert.equal(db.calls.length, 2);
    assert.deepEqual(main.params, fallback.params);
    assert.equal(main.sql.slice(main.sql.indexOf('WHERE p.organization_id')),
      fallback.sql.slice(fallback.sql.indexOf('WHERE p.organization_id')));
    assert.match(main.sql, /p\.ai_score AS aiScore/);
    assert.match(main.sql, /pvs\.analysis_json AS videoAnalysis/);
    assert.doesNotMatch(fallback.sql, /p\.ai_score|p\.ai_quality|pvs\.|photo_video_semantics/);
    assert.match(fallback.sql, /p\.ai_status AS aiStatus/);
  }
  const databaseError = Object.assign(Error('Lock contention'), { code: 'ER_LOCK_DEADLOCK' });
  const unavailable = database(() => { throw databaseError; });
  await assert.rejects(photos.listGalleryPhotos(unavailable, galleryOptions), error => error === databaseError);
  assert.equal(unavailable.calls.length, 1);
});

test('scenery albums scope by project unit and keep the original random and recent orders', async () => {
  const db = database();
  await photos.listSceneryAlbumPhotos(db, { ...galleryOptions, random: true });
  await photos.listSceneryAlbumPhotos(db, { ...galleryOptions, random: false });
  const [random, recent] = db.calls;
  assert.deepEqual(random.params, [2, 7, 47, 47, 10]);
  assert.deepEqual(recent.params, random.params);
  assert.match(random.sql, /pr\.type = 'scenery' AND p\.organization_id <=> \?/);
  assert.match(random.sql, /pr\.unit_id <=> \?/);
  assert.doesNotMatch(random.sql, /p\.unit_id/);
  assert.match(random.sql, /pr\.restricted_to_user_id IS NULL OR pr\.restricted_to_user_id = \?/);
  assert.match(random.sql, /p\.photographer_id = \?/);
  assert.match(random.sql, /ORDER BY RAND\(\) LIMIT \?/);
  assert.match(recent.sql, /ORDER BY p\.created_at DESC LIMIT \?/);
});

test('detail and media lookups keep organization scope and their distinct projections', async () => {
  const row = { id: 11, url: 'uploads/full.jpg', thumb_url: 'uploads/thumb.jpg' };
  const db = database(() => [[row]]);
  assert.equal(await photos.findPhotoForDisplay(db, 11, { workspace: { ...workspace, orgId: 2 }, projectId: 89, unitId: 8 }), row);
  assert.equal(await photos.readPhotoMediaInOrganization(db, 11, null), row);
  const [detail, media] = db.calls;
  assert.deepEqual(detail.params, [11, 2, 89, 8, 47]);
  assert.deepEqual(media.params, [11, null]);
  assert.match(detail.sql, /p\.source_attribution AS sourceAttribution/);
  assert.match(detail.sql, /pvs\.analysis_json AS videoAnalysis/);
  assert.match(detail.sql, /WHERE p\.id = \? AND p\.organization_id <=> \? AND p\.project_id <=> \? AND p\.unit_id <=> \? AND p\.photographer_id = \?/);
  assert.match(media.sql, /pr\.organization_id <=> p\.organization_id AND pr\.unit_id <=> p\.unit_id/);
  assert.match(media.sql, /WHERE p\.id = \? AND p\.organization_id <=> \? AND \(p\.project_id IS NULL OR pr\.id IS NOT NULL\) LIMIT 1/);
});

test('deletion and timeline assignment lock scoped photos, and moving to unassigned keeps the same scope', async () => {
  const ids = [11, 12];
  const conn = database(sql => sql.startsWith('UPDATE') ? [{ affectedRows: 2 }] : [[{ id: 11 }, { id: 12 }]]);
  const locked = await photos.lockPhotosForDeletion(conn, ids, 2);
  assert.deepEqual(await photos.lockPhotosForSectionAssignment(conn, ids, 2), locked);
  assert.equal(await photos.assignPhotosToTimelineSection(conn, { ids, orgId: 2, sectionId: null }), 2);
  const [deletion, move, update] = conn.calls;
  assert.match(deletion.sql, /public_download_url AS publicDownloadUrl/);
  for (const query of [deletion, move]) {
    assert.match(query.sql, /WHERE id IN \(\?\) AND organization_id <=> \? FOR UPDATE$/);
    assert.deepEqual(query.params, [ids, 2]);
  }
  assert.match(update.sql, /SET timeline_section_id = \? WHERE id IN \(\?\) AND organization_id <=> \?/);
  assert.deepEqual(update.params, [null, ids, 2]);
});

test('section selection filters authorized gallery rows before the cursor limit', async () => {
  const db = database();
  const options = { ...galleryOptions, album: { unit_id: 8 }, projectId: 91, mediaType: 'image', paged: true, cursor: 15 };
  await photos.listGalleryPhotos(db, { ...options, timelineSectionId: 3 });
  await photos.listGalleryPhotos(db, { ...options, timelineSectionId: null });
  assert.match(db.calls[0].sql, /p\.timeline_section_id = pts\.id AND pts\.project_id = p\.project_id/);
  assert.match(db.calls[0].sql, /pts\.id = \? AND p\.id < \?/);
  assert.deepEqual(db.calls[0].params, [2, 8, 47, 91, 3, 15, 47, 11]);
  assert.match(db.calls[1].sql, /pts\.id IS NULL AND p\.id < \?/);
  assert.deepEqual(db.calls[1].params, [2, 8, 47, 91, 15, 47, 11]);
});
