const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
if (process.env.DB_HOST !== '127.0.0.1' || !String(process.env.DB_NAME).endsWith('_workspace_test')) {
  throw Error('Run against the isolated workspace test database');
}
const { pool } = require('../db');
const { updatePersonProfile, findLabelCandidates, listPersonFacePage, countPersonFaces, listSplitPreviewFaces, lockSplitAssignments } = require('../lib/queries/faces');
const { readBackfillOptions, resetOrganizationFaces } = require('./backfill_faces');

async function main() {
  for (const args of [['--photoId=bad', '--force'], ['--orgId=1.2'], ['--limit=-1'], ['--org=2'], ['--threshold=0.1'],
    ['--withCluster=maybe'], ['--resetOrg'], ['--projectId'], ['--photoId=0'], ['--offset=-3']]) {
    assert.throws(() => readBackfillOptions(args));
  }
  const options = readBackfillOptions(['--photoId', '123', '--orgId=2', '--limit=50', '--withCluster=0', '--dryRun', '--threshold=.4', '--offset=0']);
  assert.deepEqual(options, {photoId:123, orgId:2, projectId:null, defaultOrgId:null, limit:50, offset:0, withCluster:false,
    dryRun:true, threshold:0.4, resetOrg:false, force:false, help:false});
  const ids = {};
  const create = async (sql, params) => (await pool.query(sql, params))[0].insertId;
  const count = async sql => Number((await pool.query(sql, [ids.org]))[0][0].n);
  const counts = () => Promise.all([count('SELECT COUNT(*) n FROM photo_faces WHERE organization_id=?'),
    count('SELECT COUNT(*) n FROM face_persons WHERE organization_id=?')]);
  const expectProtected = () => assert.rejects(resetOrganizationFaces(pool, ids.org), /preserve/);
  try {
    const key = randomUUID();
    ids.org = await create('INSERT INTO organizations(name,slug,code) VALUES(?,?,?)', ['Reset fixture', key, key]);
    ids.project = await create('INSERT INTO projects(uuid,name,organization_id) VALUES(UUID(),?,?)', ['Fixture',ids.org]);
    ids.photo = await create("INSERT INTO photos(uuid,project_id,organization_id,url) VALUES(UUID(),?,?,'test.jpg')", [ids.project,ids.org]);
    for (const no of [1, 2]) {
      ids['person' + no] = await create("INSERT INTO face_persons(organization_id,person_no,note) VALUES(?,?,'auto-cluster')", [ids.org, no]);
    }
    ids.face = await create(`INSERT INTO photo_faces(photo_id,project_id,organization_id,person_id,face_no,
      bbox_x,bbox_y,bbox_w,bbox_h) VALUES(?,?,?,?,1,0,0,1,1)`,[ids.photo,ids.project,ids.org,ids.person1]);
    // Exercise real SQL paging and keep an older, explicitly selected example in a bounded preview.
    const grid = await pool.getConnection();
    try {
      await grid.beginTransaction();
      const scope = {sql: 'FROM photo_faces pf JOIN photos p ON p.id=pf.photo_id LEFT JOIN projects pr ON pr.id=p.project_id WHERE pf.person_id=? AND pf.organization_id=?',
        params:[ids.person1,ids.org]};
      for (let first = 2; first <= 5003; first += 400) {
        const values = Array.from({length:Math.min(400, 5004 - first)}, (_, i) => [ids.photo,ids.project,ids.org,ids.person1,first+i,0,0,1,1]);
        await grid.query('INSERT INTO photo_faces(photo_id,project_id,organization_id,person_id,face_no,bbox_x,bbox_y,bbox_w,bbox_h) VALUES ?', [values]);
      }
      assert.equal(await countPersonFaces(grid, scope), 5003);
      const last = await listPersonFacePage(grid, scope, 4, 5000);
      assert.equal(last.length, 3); assert.equal(last[2].id, ids.face); assert(!('embedding' in last[0]));
      const extraAlbums = [];
      for (const title of ['Early event', 'Other event']) {
        const [project] = await grid.query('INSERT INTO projects(uuid,name,organization_id) VALUES(UUID(),?,?)', [title, ids.org]);
        const [photo] = await grid.query("INSERT INTO photos(uuid,project_id,organization_id,url) VALUES(UUID(),?,?,'older.jpg')", [project.insertId, ids.org]);
        await grid.query(`INSERT INTO photo_faces(photo_id,project_id,organization_id,person_id,face_no,bbox_x,bbox_y,bbox_w,bbox_h,created_at)
          VALUES(?,?,?,?,1,0,0,1,1,'2020-01-01')`, [photo.insertId, project.insertId, ids.org, ids.person1]);
        extraAlbums.push(project.insertId);
      }
      const recent = await listPersonFacePage(grid, scope, 4, 0);
      assert(recent.every(face => face.photo_project_id === ids.project));
      const diverse = await listPersonFacePage(grid, scope, 4, 0, 'albums');
      assert.deepEqual(new Set(diverse.map(face => face.photo_project_id)), new Set([ids.project, ...extraAlbums]));
      const more = await listPersonFacePage(grid, scope, 4, 4, 'albums');
      assert.equal(new Set([...diverse, ...more].map(face => face.id)).size, 8);
      const sample = await listSplitPreviewFaces(grid, scope, [ids.face], 4);
      assert.equal(sample.length, 4); assert.equal(sample[0].id, ids.face);
      assert('normalized_embedding' in sample[0]);
      const chosen = await lockSplitAssignments(grid, scope, [ids.face, sample[1].id]);
      assert.deepEqual(chosen.map(face => face.id), [ids.face, sample[1].id]);
      const other = {...scope, params:[ids.person2,ids.org]};
      assert.equal((await lockSplitAssignments(grid, other, [ids.face])).length, 0);
    } finally { await grid.rollback(); grid.release(); }
    // A partial profile edit uses the saved name and staff number when resolving namesakes.
    const save = (personId, fields) => updatePersonProfile(pool, {personId, orgId:ids.org, userId:1, fields});
    await save(ids.person1, {name:'测试同名', employee_no:'A'});
    assert.deepEqual(await save(ids.person2, {name:'测试同名', employee_no:'A'}), {conflictId:ids.person1});
    assert.deepEqual(await save(ids.person2, {name:'测试同名', employee_no:'B'}), {updated:true});
    assert.deepEqual(await save(ids.person2, {employee_no:'A'}), {conflictId:ids.person1});
    const candidates = () => findLabelCandidates(pool, {name:'测试同名', orgId:ids.org});
    assert.deepEqual((await candidates()).map(p => p.personId), [String(ids.person1)]);
    const otherFace = await create(`INSERT INTO photo_faces(photo_id,project_id,organization_id,person_id,face_no,
      bbox_x,bbox_y,bbox_w,bbox_h) VALUES(?,?,?,?,2,0,0,1,1)`, [ids.photo,ids.project,ids.org,ids.person2]);
    assert.deepEqual((await candidates()).map(p => p.employeeNo).sort(), ['A','B']);
    await expectProtected();
    await pool.query('DELETE FROM photo_faces WHERE id=?', [otherFace]);
    await pool.query('UPDATE face_persons SET name=NULL,employee_no=NULL,updated_by=NULL WHERE organization_id=?', [ids.org]);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query("UPDATE face_persons SET department='edited in another session' WHERE id=?", [ids.person1]);
      let lockStarted;
      const locking = new Promise(resolve => { lockStarted = resolve; });
      const blocked = assert.rejects(resetOrganizationFaces({getConnection: async () => {
        const inner = await pool.getConnection();
        return { beginTransaction: () => inner.beginTransaction(), commit: () => inner.commit(),
          rollback: () => inner.rollback(), release: () => inner.release(),
          query: (sql, params) => { const pending = inner.query(sql, params); lockStarted(); return pending; } };
      }}, ids.org), /preserve/);
      await locking;
      await conn.commit();
      await blocked;
    } finally { await conn.rollback(); conn.release(); }
    assert.deepEqual(await counts(), [1, 2]);
    await pool.query('UPDATE face_persons SET department=NULL WHERE id=?', [ids.person1]);
    ids.event = await create("INSERT INTO face_feedback_events(organization_id,action,details) VALUES(?,'split',JSON_OBJECT())", [ids.org]);
    await pool.query('INSERT INTO face_person_separations(organization_id,person_low_id,person_high_id,event_id) VALUES(?,?,?,?)',
      [ids.org, ids.person1, ids.person2, ids.event]);
    await expectProtected();
    await pool.query('DELETE FROM face_person_separations WHERE organization_id=?', [ids.org]);
    await pool.query(`INSERT INTO face_identity_feedback(organization_id,person_id,face_id,photo_id,sample_kind,bbox,model_name,event_id)
      VALUES(?,?,?,?,'inherited',JSON_OBJECT(),'fixture',?)`, [ids.org, ids.person1, ids.face, ids.photo, ids.event]);
    await expectProtected();
    await pool.query('DELETE FROM face_identity_feedback WHERE organization_id=?', [ids.org]);
    // A failed second delete must roll back the first delete and preserve the face-to-person link.
    await pool.query(`CREATE TRIGGER reject_fixture_person_reset BEFORE DELETE ON face_persons
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture reset failure'`);
    try { await assert.rejects(resetOrganizationFaces(pool, ids.org), /fixture reset failure/); }
    finally { await pool.query('DROP TRIGGER reject_fixture_person_reset'); }
    assert.deepEqual(await counts(), [1, 2]);
    assert.equal((await pool.query('SELECT person_id FROM photo_faces WHERE id=?',[ids.face]))[0][0].person_id, ids.person1);
    assert.deepEqual(await resetOrganizationFaces(pool, ids.org), {faces: 1, people: 2});
    assert.deepEqual(await counts(), [0, 0]);
    console.log('Organization face reset preserves human work and rolls back partial changes');
  } finally {
    if (ids.org) {
      for (const table of ['face_identity_feedback','face_person_separations','face_feedback_events','photo_faces','face_persons','photos','projects']) {
        await pool.query(`DELETE FROM ${table} WHERE organization_id=?`, [ids.org]);
      }
      await pool.query('DELETE FROM organizations WHERE id=?', [ids.org]);
    }
    await pool.end();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
