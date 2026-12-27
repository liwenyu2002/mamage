const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { options, receiveFaces } = require('./sync-faces.cjs');
const exportFaces = require('./export-faces.cjs');

const snapshot = '20261226100000000';
const photos = [[42, 9, '2026-01-01 00:00:00']];
const face = {
  id: 70, photo_id: 42, project_id: 9, face_no: 1, status: 'confirmed', person_id: 3,
  person_no: 38, name: '测试人物', is_cover: 1, bbox_unit: 'ratio',
  bbox_x: .12, bbox_y: .23, bbox_w: .34, bbox_h: .56, image_width: 800, image_height: 600,
};
const line = value => 'faces ' + JSON.stringify(value);

test('face sync needs an explicit user, unit and running snapshot', () => {
  const args = ['--user=6','--unit=8','--snapshot=' + snapshot];
  assert.deepEqual(options(args), { userId: 6, unitId: 8, snapshot });
  for (const removed of args) assert.throws(() => options(args.filter(s => s !== removed)));
  for (const option of ['--host=elsewhere','--snapshot=empty','--user=0']) {
    assert.throws(() => options([...args, option]));
  }
});

test('only visible geometry, names and real review flags survive projection', async () => {
  const records = [
    { ...face, embedding: 'private', normalized_embedding: 'private', phone: 'private', extra: 'private' },
    { ...face, id: 71, face_no: 2, is_cover: 0, sample_kind: 'group' },
    { ...face, id: 72, face_no: 3, person_id: null, status: 'suspect' },
  ];
  const data = await receiveFaces([line(records), line({ count: 3 })], 0, photos);
  assert.doesNotMatch(JSON.stringify(data), /private/);
  assert.deepEqual(data.covers, [70]);
  assert.equal(data.faces.length, 3);
  assert.equal(data.people.length, 1);
  assert.equal(data.reviewed.length, 1);
  assert.equal(data.reviewed[0][2], 71);
  assert.equal(data.reviewed[0][4], 'group');
});

test('truncated exports, failed SSH, wrong album or photo and invalid assignments fail closed', async () => {
  const rows = line([face]), end = line({ count: 1 });
  for (const lines of [[rows], [rows, end, rows], [rows, line({ count: 2 })], [line({ count: 0 })]]) {
    await assert.rejects(receiveFaces(lines, 0, photos));
  }
  await assert.rejects(receiveFaces([rows, end], 1, photos));
  for (const patch of [{ photo_id: 100 }, { project_id: 20 }, { status: 'rejected' },
    { status: 'suspect' }, { person_id: null, sample_kind: 'group' }]) {
    await assert.rejects(receiveFaces([line([{ ...face, ...patch }]), end], 0, photos));
  }
});

// Exercise the exact standalone function sent over SSH, with no network or actual identities.
test('the production projection is read-only and requires both grants and matching media', async () => {
  const calls = [], output = [];
  let denied = false, photoDenied = false, created = photos[0][2];
  const db = {
    async query(sql) {
      calls.push(sql);
      if (sql === 'START TRANSACTION READ ONLY') return;
      assert.match(sql, /^SELECT /);
      if (sql.includes('FROM users')) return [[{ id: 6 }]];
      assert.match(sql, /pr.restricted_to_user_id IS NULL/);
      if (sql.includes('pf.bbox_x')) {
        assert.doesNotMatch(sql, /embedding|email|phone|employee_no|pf\.\*/i);
        return [[face]];
      }
      return [[{ id: 42, project_id: 9, created }]];
    },
    async rollback() { calls.push('rollback'); }, release() {},
  };
  const modules = {
    'node:events': require('node:events'),
    './db': { pool: { getConnection: async () => db, async end() {} } },
    './lib/face_result_policy': require('../../apps/server/lib/face_result_policy'),
    './lib/face_access': { async requireFaceAccess(req, mode) {
      assert.equal(mode, 'search');
      if (denied) throw Error('NO_GRANT');
      return { workspace: { enabled: true, unitId: 8, orgId: 1, role: 'manager' } };
    } },
    './lib/workspace_access': { async requirePhotosAccess(req, ids, mode) {
      assert.equal(mode, 'read');
      if (photoDenied) throw Error('NO_PHOTO');
      assert.equal(ids[0], 42);
    } },
  };
  const run = vm.runInNewContext('(' + exportFaces.toString() + ')', {
    require: key => modules[key], process: { stdout: { write: s => output.push(s.trim()) } },
  });
  const config = { userId: 6, unitId: 8, orgId: 1, photos };
  denied = true;
  await assert.rejects(run(config), /NO_GRANT/);
  denied = false;
  photoDenied = true;
  await assert.rejects(run(config), /NO_PHOTO/);
  assert.deepEqual(output, []);
  created = '2026-01-02 00:00:00';
  await run(config);
  assert.deepEqual(output.splice(0), [line({count: 0})]);
  created = photos[0][2];
  photoDenied = false;
  await run(config);
  assert.equal(calls[0], 'START TRANSACTION READ ONLY');
  assert.equal(calls.at(-1), 'rollback');
  assert.deepEqual(output, [line([face]), line({count: 1})]);
});
