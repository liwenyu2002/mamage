const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const dbFile = require.resolve('../db');
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: {} };
const { reportPhotoHits } = require('../lib/activity_report_search');
const { albumThumbnails } = require('../lib/queries/activity_assets');
const { reportGalleries } = require('../lib/queries/activity_report_search');
const { articleScopeKey, articleMatchKey } = require('../lib/activity_photo_lookup');
const { hash } = require('../lib/wechat_monitor_content');

const scope = '10:20';
const workspace = { enabled: true, userId: 7, orgId: 10, unitId: 20, role: 'manager' };
const name = '林岚';
const url = 'https://example.invalid/report';
const blocks = [{ type: 'paragraph', text: '现场' }, { type: 'image', url: url + '/image' }];
const key = hash(blocks[1].url);
const imageKeys = [[key, hash('bytes')]];
const archive = { blocks, partial: false, imageKeys: [key], matchVersion: hash(imageKeys) };

function galleryDb(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.function('SUBSTRING_INDEX', (value, separator, count) => value?.split(separator).slice(0, count).join(separator));
  sqlite.function('regexp', (pattern, value) => Number(new RegExp(pattern).test(value)));
  sqlite.exec(`CREATE TABLE photos (id INTEGER, project_id INTEGER, organization_id INTEGER, unit_id INTEGER,
    timeline_section_id INTEGER, thumb_url TEXT, activity_media_version INTEGER, url TEXT, type TEXT, playback_url TEXT);
    INSERT INTO photos VALUES
      (1,1,10,20,102,'other section',1,NULL,NULL,NULL),
      (2,2,10,30,NULL,'other unit',1,NULL,NULL,NULL),
      (3,2,11,20,NULL,'other org',1,NULL,NULL,NULL),
      (4,2,10,20,NULL,'video',1,'/clip.mp4',NULL,NULL);`);
  const insert = sqlite.prepare('INSERT INTO photos VALUES (?,?,10,20,?,?,?,NULL,NULL,NULL)');
  const reads = [];
  return { insert, reads, async query(sql, params) {
    const lists = params.filter(Array.isArray);
    const query = sql.replace('<=>', 'IS').replaceAll('IN (?)', () => 'IN (' + lists.shift().map(() => '?').join(',') + ')');
    const rows = sqlite.prepare(query).all(...params.flat());
    reads.push(rows.map(row => row.id));
    return [rows];
  } };
}

// Supply the other reads as fixed authorized editions with the same version
// keys as the background worker.
async function search(t, albums) {
  const { insert, reads, query } = galleryDb(t);
  const faces = [], prepared = [], candidates = [];
  const expiresAt = Date.now() + 60000;
  for (const { projectId, id = projectId, sectionId = null, reviewed = true, changed = false, extra = 0 } of albums) {
    const photoId = projectId * 10;
    const photo = { id: photoId, thumbUrl: 'thumb/' + photoId, sectionId, mediaRevision: '1' };
    const article = { id, url, projectId, photoId, sectionId };
    faces.push({ name, photoId, projectId, reviewed });
    candidates.push(article);
    const version = articleMatchKey({ scope, projectId }, { ...article, archive });
    const match = { id, state: 'ready', photoIds: [photoId], imageMatches: { [key]: photoId } };
    const other = { ...photo, id: photoId + 1 };
    const articles = { [version]: { id, match, manifest: hash([photo, other]) } };
    prepared.push({ stateKey: articleScopeKey({ scope, projectId, assetId: 'prepared' }), expiresAt,
      payload: { state: 'ready', expiresAt, articles } });
    insert.run(other.id, projectId, sectionId, photo.thumbUrl, changed ? 2 : 1);
    insert.run(photo.id, projectId, sectionId, photo.thumbUrl, 1);
    for (let i = 0; i < extra; i++) insert.run(i + 100, projectId, sectionId, photo.thumbUrl, 1);
  }
  const db = { async query(sql, params) {
    if (sql.includes('face_search_grants')) return [[{ college_wide: 1 }]];
    if (sql.includes('role_permissions')) return [[{}]];
    if (sql.includes('FROM face_persons')) return [faces];
    if (sql.includes('FROM runtime_state')) return [prepared];
    if (sql.includes('AS hit')) return [candidates];
    if (sql.includes('AS imageKeys')) return [params.at(-1).map(id => ({ id, blocks, imageKeys }))];
    if (sql.includes('p.thumb_url')) return query(sql, params);
    assert.fail(sql);
  } };
  const hits = await reportPhotoHits(db, { scope, workspace }, name);
  return { reads, hits: [...hits].map(([id, hit]) => [id, hit.photoId, hit.reviewed]) };
}

test('empty selections skip SQL and cannot expand into whole albums in a mixed batch', async t => {
  const db = galleryDb(t);
  assert.deepEqual(await reportGalleries(db, workspace, new Map()), new Map());
  const empty = new Map([[1, []]]);
  assert.deepEqual(await reportGalleries(db, workspace, empty), empty);
  assert.deepEqual(db.reads, []);
  db.insert.run(21, 2, null, 'unassigned', 1);
  const galleries = await reportGalleries(db, workspace, new Map([[1, []], [2, [null]]]));
  assert.deepEqual(db.reads, [[21]]);
  assert.deepEqual(galleries.get(1), []);
  assert.deepEqual(galleries.get(2).map(photo => photo.id), [21]);
});

test('overflow preserves a known empty section but leaves later albums for a full read', async t => {
  const db = galleryDb(t);
  for (let id = 100; id < 4200; id++) db.insert.run(id, 2, null, 'thumb', 1);
  const scopes = new Map([[3, [null]], [2, [null]], [1, [101]]]);
  const galleries = await reportGalleries(db, workspace, scopes);
  assert.deepEqual(galleries, new Map([[1, []]]));
  assert.deepEqual(db.reads.map(rows => rows.length), [4097]);
});

test('multiple sections and whole albums hash exactly like the individual reader queries', async t => {
  const db = galleryDb(t);
  db.insert.run(11, 1, 101, 'first', 1);
  db.insert.run(12, 1, 103, 'second', 2);
  db.insert.run(22, 2, 201, 'third', 3);
  db.insert.run(21, 2, null, 'unassigned', 4);
  const scopes = new Map([[1, [101, 103]], [2, [201, null]]]);
  const galleries = await reportGalleries(db, workspace, scopes);
  assert.deepEqual(db.reads, [[11, 12, 21, 22]]);
  for (const [projectId, sections] of scopes) {
    const expected = await albumThumbnails(db, workspace, projectId, sections);
    assert.equal(hash(galleries.get(projectId)), hash(expected));
  }
});

test('independent report hits share a gallery read and reject only the changed album', async t => {
  const albums = Array.from({ length: 8 }, (_, i) => ({
    projectId: i + 1, sectionId: i % 2 ? null : i + 101, changed: i === 2,
  }));
  const { reads, hits } = await search(t, albums);
  assert.deepEqual(hits, albums.filter(a => !a.changed).map(a => [a.projectId, a.projectId * 10, true]));
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0], albums.flatMap(a => [a.projectId * 10, a.projectId * 10 + 1]));
});

test('a reviewed match supersedes a suggestion and skips later galleries for that edition', async t => {
  const { reads, hits } = await search(t, [
    { projectId: 1, sectionId: 101, id: 9, reviewed: false }, { projectId: 2, id: 9 }, { projectId: 3, id: 9 },
  ]);
  assert.deepEqual(hits, [[9, 20, true]]);
  assert.deepEqual(reads, [[10, 11], [20, 21]]);
});

test('long searches bound gallery batches and verify the last partial batch', async t => {
  const albums = Array.from({ length: 17 }, (_, i) => ({ projectId: i + 10 }));
  const { reads, hits } = await search(t, albums);
  assert.deepEqual(reads.map(rows => rows.length), [16, 16, 2]);
  assert.equal(hits.length, albums.length);
});

test('an oversized gallery batch cannot validate a truncated manifest or hide later albums', async t => {
  const { reads, hits } = await search(t, [
    { projectId: 1, sectionId: 101, extra: 5000 }, { projectId: 2, sectionId: 201 },
  ]);
  assert.deepEqual(hits, [[2, 20, true]]);
  assert.ok(reads[0].length <= 4097);
  assert.equal(reads[1].length, 5002);
  assert.equal(reads[2].length, 2);
});

test('overflow reuses complete galleries before the cutoff and rechecks the entire split album', async t => {
  const { reads, hits } = await search(t, [
    { projectId: 1, sectionId: 101 }, { projectId: 2, extra: 5000 }, { projectId: 3 },
  ]);
  assert.deepEqual(hits, [[1, 10, true], [3, 30, true]]);
  assert.deepEqual(reads.map(rows => rows.length), [4097, 5002, 2]);
});
