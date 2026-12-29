const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const assert = require('node:assert/strict'), { test } = require('node:test');

async function albumSnapshot(ownPhotosOnly = false) {
  const photos = [
    { id: 11, projectId: 9, type: 'video', url: '/raw-new.mov', thumbUrl: null, playbackUrl: null, photographerId: 7 },
    { id: 12, projectId: 9, type: 'video', url: '/legacy.mp4', thumbUrl: null, playbackUrl: null },
    { id: 13, projectId: 9, type: 'video', url: '/ready.mov', playbackUrl: '/ready.mp4' },
    { id: 14, projectId: 9, type: 'video', url: '/failed.mov', playbackUrl: null },
  ];
  const tasks = [{ dedupe_key: '11', status: 'running' }, { dedupe_key: '14', status: 'failed' }];
  let handler, body, status = 200;
  const pool = { query: async (sql, params) => {
    if (sql.includes('FROM projects p')) {
      return [[{ id: 9, meta: {}, ...(sql.includes('p.photo_ids AS photoIds') ? { photoIds: '[11,12,13,14]' } : {}) }]];
    }
    if (sql.includes('FROM photos ph')) {
      if (!ownPhotosOnly) return [photos.map(p => ({ ...p }))];
      assert.match(sql, /ph\.photographer_id = \?/);
      assert.deepEqual(Array.from(params), [9, 2, 7]);
      return [photos.filter(p => p.photographerId === 7).map(p => ({ ...p }))];
    }
    if (sql.includes('runtime_tasks')) return [tasks];
    throw Error('Unexpected read query: ' + sql);
  } };
  const source = fs.readFileSync(path.join(__dirname, '../routes/projects.js'), 'utf8');
  const helperPath = path.join(__dirname, '../lib/video_processing_state.js');
  const stateHelpers = fs.existsSync(helperPath) ? require(helperPath) : {};
  const readState = stateHelpers.attachVideoProcessingState;
  const globals = { console, pool, ...stateHelpers,
    ...require('../lib/photo_response_fields'),
    attachVideoProcessingState: (items, options) => readState(items, { ...options, enabled: true }),
    router: { get: (_path, callback) => { handler = callback; } },
    populateReqUserFromAuthIfPresent: async () => {}, getScopedOrgIdFromReq: () => 2,
    parseMeta: value => value, parseTags: value => value, parsePhotoAdjustments: value => value,
    attachTimelineToProject: async () => {}, mediaUrl: (_req, value) => value,
    resolveWorkspace: async () => ({ enabled: true, userId: 7, orgId: 2, unitId: 1, ownPhotosOnly }),
    photoOwnerFilter: require('../lib/access_policy').photoOwnerFilter,
    sendWorkspaceError: (_res, err) => { throw err; },
    require: name => { assert.equal(name, '../lib/photo_tone/artifacts.cjs'); return require(name); },
    projectReadAccess: Symbol('projectReadAccess'),
    requireProjectAccess: async () => ({ id: 9, organization_id: 2, unit_id: 1 }),
    canAccessProject: async () => true, metadataEditScope: () => 'organization', hasInternalShare: async () => false,
    chooseCoverFromPhotos: () => ({}),
    uploadDao: require('../lib/queries/upload'), photosDao: require('../lib/queries/photos'),
    projectsDao: require('../lib/queries/projects'), facesDao: require('../lib/queries/faces'),
  };
  vm.runInNewContext(source.slice(source.indexOf("router.get('/:id', async"), source.indexOf('// 4. 创建项目')), globals);
  await handler({ params: { id: '9' }, query: { includeFaces: '0' }, user: { id: 7, organization_id: 2 } }, {
    status: value => { status = value; return { json: value => { body = value; } }; },
    json: value => { body = JSON.parse(JSON.stringify(value)); },
  });
  assert.equal(status, 200);
  return body;
}

test('refresh keeps an uploaded video visible as transcoding until the durable task finishes', async () => {
  const album = await albumSnapshot();
  assert.deepEqual(album.photos.map(photo => photo.id), [11, 12, 13, 14]);
  assert.equal(album.photos.find(photo => photo.id === 11).processingStatus, 'transcoding', 'Fresh GET must restore the durable processing state, not just an optimistic upload badge');
});

test('a failed processing task stays visible, but missing playback alone does not mark legacy videos pending', async () => {
  const album = await albumSnapshot();
  assert.equal(album.photos.find(photo => photo.id === 14).processingStatus, 'failed');
  assert.ok(!album.photos.find(photo => photo.id === 12).processingStatus);
  assert.ok(!album.photos.find(photo => photo.id === 13).processingStatus);
});

test('preview checks durable tasks for legacy video rows and ignores poster-only playback URLs', async () => {
  const { attachVideoProcessingState } = require('../lib/video_processing_state');
  const photos = [
    { id: 21, type: 'video/quicktime' },
    { id: 22, type: null, url: '/clip.MOV?v=2' },
    { id: 23, type: 'video', playbackUrl: '/poster.jpg?v=3' },
    { id: 24, type: 'image', url: '/still.jpg' },
    { id: 25, type: 'video', playback_url: '/ready.mp4' },
  ];
  let queried;
  const db = { query: async (_, [ids]) => {
    queried = ids;
    return [ids.map(dedupe_key => ({ dedupe_key, status: 'running' }))];
  } };
  const rows = await attachVideoProcessingState(photos, { db, enabled: true });
  assert.deepEqual(queried, ['21', '22', '23']);
  assert.deepEqual(rows.map(row => row.processingStatus), ['transcoding', 'transcoding', 'transcoding', undefined, null]);
});

test('own-only album details scope photos before serialization and omit the unfiltered stored ID list', async () => {
  const album = await albumSnapshot(true);
  assert.deepEqual(album.photos.map(photo => photo.id), [11]);
  assert.equal(album.photoIds, undefined);
});
