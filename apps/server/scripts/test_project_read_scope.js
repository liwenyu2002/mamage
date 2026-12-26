const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');

const dbModule = require.resolve('../db');
require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: {} };

const source = fs.readFileSync(require.resolve('../routes/projects'), 'utf8');
const photoIds = [11, 12];
const photos = [
  { id: 11, projectId: 9, photographerId: 7, url: '/own.jpg' },
  { id: 12, projectId: 9, photographerId: 8, url: '/other.jpg' },
];
const faceRows = [
  { photoId: 11, personId: 21, personName: '  甲  ' },
  { photoId: 11, personId: 21, personName: '甲' },
  { photoId: 12, personId: 22, personName: '' },
];

function fixture({ ownPhotosOnly, search = true }) {
  const workspace = { enabled: true, userId: 7, orgId: 2, unitId: 3, ownPhotosOnly };
  const reads = { projects: [], faces: [] };
  const pool = { query: async (sql, params) => {
    if (sql.includes('COUNT(*)')) return [[{ total: 1 }]];
    if (sql.includes('FROM projects p')) {
      const hasStoredIds = /p\.photo_ids AS photoIds/.test(sql);
      reads.projects.push({ sql, params, hasStoredIds });
      return [[{ id: 9, ...(hasStoredIds ? { photoIds } : {}) }]];
    }
    if (sql.includes('FROM project_timeline_sections')) return [[]];
    if (sql.includes('FROM photos ph')) {
      return [/ph\.photographer_id = \?/.test(sql) ? photos.filter(p => p.photographerId === params.at(-1)) : photos];
    }
    if (sql.includes('FROM photos p')) return [[photos[0]]];
    if (sql.includes('FROM photo_faces pf')) {
      const rows = /ph\.photographer_id = \?/.test(sql)
        ? faceRows.filter(face => photos.some(p => p.id === face.photoId && p.photographerId === params.at(-1)))
        : faceRows;
      reads.faces.push({ sql, params, rows });
      return [rows];
    }
    throw Error('Unexpected query: ' + sql);
  } };
  const handlers = new Map();
  const router = { get: (path, ...steps) => handlers.set(path, steps.at(-1)), param() {}, post() {}, patch() {}, delete() {} };
  const mocks = {
    express: { Router: () => router },
    '../db': { pool },
    '../lib/request_user': { populateReqUserFromAuthIfPresent: async () => {} },
    '../lib/photo_files': {},
    '../lib/media_access': { buildMediaUrl: path => path },
    '../lib/permissions': { requirePermission: () => {} },
    '../lib/external_import_jobs': {},
    '../lib/external_import_worker': {},
    '../lib/shared_albums': {},
    '../lib/face_access': { getFacePermissions: async () => ({ search }) },
    '../lib/workspace_access': {
      resolveWorkspace: async () => workspace,
      requireProjectAccess: async () => ({ id: 9, organization_id: 2, unit_id: 3 }),
      canAccessProject: async () => false,
      metadataEditScope: () => 'none',
      sendWorkspaceError: (_res, error) => { throw error; },
    },
  };
  new Function('require', 'module', source)(
    name => Object.hasOwn(mocks, name) ? mocks[name] : require(name), { exports: {} }
  );

  async function request(path, query = {}) {
    let body;
    await handlers.get(path)({ params: { id: '9' }, user: { id: 7, organization_id: 2 }, query }, {
      json: value => { body = JSON.parse(JSON.stringify(value)); },
    });
    assert.ok(body);
    return body;
  }
  return { request, reads };
}

test('首页、分页和详情仅在允许查看全相册时读取并返回存量 photoIds', async () => {
  for (const ownPhotosOnly of [true, false]) {
    const { request, reads } = fixture({ ownPhotosOnly });
    const [latest] = await request('/');
    const { list: [paginated] } = await request('/list', { keyword: '11' });
    const detail = await request('/:id');
    assert.equal(paginated.previewImages[0].url, '/own.jpg');
    for (const album of [latest, paginated, detail]) {
      assert.deepEqual(album.photoIds, ownPhotosOnly ? undefined : photoIds);
    }
    assert.equal(reads.projects.length, 3);
    assert.ok(reads.projects.every(read => read.hasStoredIds === !ownPhotosOnly));
    const listRead = reads.projects[1];
    assert.match(listRead.sql, /p\.unit_id = \? AND \(p\.restricted_to_user_id IS NULL OR p\.restricted_to_user_id = \?\)/);
    assert.doesNotMatch(listRead.sql, /p\.photo_ids LIKE \?/);
    assert.match(listRead.sql, /p\.id = \(SELECT ph\.project_id FROM photos ph WHERE ph\.id = \?\s+AND ph\.organization_id = \?/);
    if (ownPhotosOnly) assert.match(listRead.sql, /ph\.photographer_id = \?/);
    else assert.doesNotMatch(listRead.sql, /ph\.photographer_id = \?/);
    assert.deepEqual(listRead.params, [...Array(5).fill('%11%'), 11, 2, ...(ownPhotosOnly ? [7] : []), 2, 3, 7, 6, 0]);
  }
});

test('详情人脸按照片可见范围读取，保留姓名去重、人物编号和别名', async () => {
  for (const ownPhotosOnly of [true, false]) {
    const { request, reads } = fixture({ ownPhotosOnly });
    const detail = await request('/:id', { includeFaces: '1' });
    assert.deepEqual(detail.photos.map(p => [p.id, p.faceNames, p.personNames]), ownPhotosOnly
      ? [[11, ['甲'], ['甲']]]
      : [[11, ['甲'], ['甲']], [12, ['人物#22'], ['人物#22']]]);
    const [faceRead] = reads.faces;
    assert.deepEqual(faceRead.rows.map(row => row.photoId), ownPhotosOnly ? [11, 11] : [11, 11, 12]);
    assert.deepEqual(faceRead.params, ownPhotosOnly ? [9, 2, 7] : [9, 2]);
    if (ownPhotosOnly) {
      assert.match(faceRead.sql, /ph\.id = pf\.photo_id/);
      assert.match(faceRead.sql, /ph\.project_id = pf\.project_id/);
      assert.match(faceRead.sql, /ph\.organization_id <=> pf\.organization_id/);
    }
  }
  const denied = fixture({ ownPhotosOnly: true, search: false });
  const detail = await denied.request('/:id', { includeFaces: '1' });
  assert.equal(detail.photos[0].faceNames, undefined);
  assert.equal(denied.reads.faces.length, 0);
});
