// Explicit, scoped synchronization. No face data is written to the catalog or stdout.
const { parseArgs } = require('node:util');
const { init, runningSnapshot, catalog, serverRequire, socket } = require('./paths.cjs');
const { verifySnapshotDatabase } = require('./database.cjs');
const { runExport } = require('./sync.cjs');
const exportFaces = require('./export-faces.cjs');

function options(args) {
  const { values } = parseArgs({ args, options: {
    user: { type: 'string' }, unit: { type: 'string' }, snapshot: { type: 'string' },
  } });
  if (![values.user, values.unit].every(id => /^[1-9]\d{0,9}$/.test(id)) ||
      !/^\d{17}$/.test(values.snapshot)) throw Error('INVALID_ARGUMENTS');
  return { userId: +values.user, unitId: +values.unit, snapshot: values.snapshot };
}

async function localScope(db, profile, unitId) {
  await verifySnapshotDatabase(db, profile);
  const [[seed]] = await db.query(`SELECT s.id FROM dev_seed s JOIN users u ON u.id=1 AND u.student_no='dev-admin'
    JOIN face_search_grants g ON g.organization_id=u.organization_id AND g.user_id=u.id
    WHERE u.organization_id=1 AND u.active_unit_id=1 AND g.college_wide=1 AND g.can_manage=0`);
  if (seed?.id !== profile.id) throw Error('LOCAL_ACCESS');
  const data = catalog(profile);
  const orgId = data.projects[0]?.organization_id;
  if (!Number.isSafeInteger(orgId) || !data.projects.every(p =>
    p.organization_id === orgId && p.unit_id === unitId && p.restricted_to_user_id === null)) throw Error('UNIT');
  const [rows] = await db.query(`SELECT p.id,p.project_id,DATE_FORMAT(p.created_at,'%Y-%m-%d %H:%i:%s') AS created
    FROM photos p JOIN projects pr ON p.project_id=pr.id AND pr.organization_id=1 AND pr.unit_id=1
      AND pr.restricted_to_user_id IS NULL
    WHERE p.organization_id=1 AND p.unit_id=1 AND p.type<>'video'
      AND p.url=CONCAT('/uploads/units/1/snapshot/',p.id,'.jpg') AND p.thumb_url=p.url ORDER BY p.id`);
  const original = new Map(data.photos.filter(p => !p.missing).map(p => [p.id,p]));
  const photos = rows.filter(p => original.get(p.id)?.project_id === p.project_id &&
    original.get(p.id).created_at === p.created).map(p => [p.id,p.project_id,p.created]);
  if (!photos.length) throw Error('NO_PHOTOS');
  return { orgId, photos };
}

async function receiveFaces(lines, finished, photos) {
  const allowed = new Map(photos);
  const faces = [], people = new Map(), covers = [], reviewed = [];
  let end, bytes = 0;
  for await (const line of lines) {
    if (!line.startsWith('faces ')) continue;
    bytes += Buffer.byteLength(line);
    if (end !== undefined || bytes > 128 * 1024 ** 2) throw Error('INVALID_STREAM');
    const batch = JSON.parse(line.slice(6));
    if (!Array.isArray(batch)) {
      if (!Number.isSafeInteger(batch?.count)) throw Error('INVALID_STREAM');
      end = batch;
      continue;
    }
    for (const f of batch) {
      if (!allowed.has(f.photo_id) || allowed.get(f.photo_id) !== f.project_id ||
          !Number.isSafeInteger(f.id) || f.id <= 0 || !['confirmed','suspect','detected','clustered'].includes(f.status) ||
          !['ratio','pixel','px'].includes(f.bbox_unit) || !(f.bbox_w > 0 && f.bbox_h > 0)) throw Error('INVALID_FACE');
      if (f.person_id != null) {
        if (f.status !== 'confirmed' || !Number.isSafeInteger(f.person_id) || !Number.isSafeInteger(f.person_no)) throw Error('INVALID_PERSON');
        people.set(f.person_id, [f.person_id, 1, f.person_no, f.name, 'import']);
        if (f.is_cover) covers.push(f.id);
      }
      if (f.sample_kind != null) {
        if (!f.person_id || !['explicit','group','inherited'].includes(f.sample_kind)) throw Error('INVALID_FEEDBACK');
        reviewed.push([1, f.person_id, f.id, f.photo_id, f.sample_kind, JSON.stringify({
          x: f.bbox_x, y: f.bbox_y, w: f.bbox_w, h: f.bbox_h, unit: f.bbox_unit,
          width: f.image_width, height: f.image_height,
        }), 'snapshot']);
      }
      const decision = /^[a-z_]{1,48}$/.test(f.decision || '') ? f.decision : null;
      faces.push([f.id, f.photo_id, f.project_id, 1, f.person_id, f.face_no, f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h,
        f.bbox_unit, f.image_width, f.image_height, f.status, 'snapshot', JSON.stringify({ clusterDecision: decision })]);
    }
  }
  if (await finished !== 0 || !faces.length || end?.count !== faces.length) throw Error('INCOMPLETE');
  return { people: [...people.values()], faces, reviewed, covers };
}

async function replaceFaces(db, profile, unitId, scope, { people, faces, reviewed, covers }) {
  const key = 'dev-faces-' + profile.id;
  async function insert(sql, rows) {
    for (let i = 0; i < rows.length; i += 400) await db.query(sql, [rows.slice(i, i + 400)]);
  }
  await db.beginTransaction();
  try {
    const current = await localScope(db, profile, unitId);
    if (JSON.stringify(scope) !== JSON.stringify(current)) throw Error('CHANGED');
    // Only refresh an isolated mirror. Never mix a mirror with locally curated faces.
    const [events] = await db.query('SELECT id,operation_key FROM face_feedback_events FOR UPDATE');
    const [[counts]] = await db.query(`SELECT
      (SELECT COUNT(*) FROM photo_faces WHERE model_name<>'snapshot') AS other_faces,
      (SELECT COUNT(*) FROM face_persons WHERE source<>'import') AS other_people,
      (SELECT COUNT(*) FROM photo_faces) + (SELECT COUNT(*) FROM face_persons) AS total`);
    if (+counts.other_faces || +counts.other_people || events.length > 1 ||
        (events.length ? events[0].operation_key !== key : +counts.total > 0)) throw Error('LOCAL_CHANGES');
    if (events.length) {
      await db.query('DELETE FROM face_identity_feedback WHERE event_id=?', [events[0].id]);
      await db.query("DELETE FROM photo_faces WHERE organization_id=1 AND model_name='snapshot'");
      await db.query("DELETE FROM face_persons WHERE organization_id=1 AND source='import'");
      await db.query('DELETE FROM face_feedback_events WHERE id=?', [events[0].id]);
    }
    const [event] = await db.query(`INSERT INTO face_feedback_events(organization_id,action,operation_key,details)
      VALUES (1,'dev_snapshot',?,JSON_OBJECT('snapshot',?))`, [key, profile.id]);
    await insert('INSERT INTO face_persons(id,organization_id,person_no,name,source) VALUES ?', people);
    await insert(`INSERT INTO photo_faces(id,photo_id,project_id,organization_id,person_id,face_no,
      bbox_x,bbox_y,bbox_w,bbox_h,bbox_unit,image_width,image_height,status,model_name,extra) VALUES ?`, faces);
    for (let i = 0; i < covers.length; i += 400) {
      await db.query(`UPDATE face_persons fp JOIN photo_faces pf ON pf.person_id=fp.id
        SET fp.cover_face_id=pf.id WHERE fp.organization_id=1 AND pf.id IN (?)`,
      [covers.slice(i, i + 400)]);
    }
    await insert(`INSERT INTO face_identity_feedback(organization_id,person_id,face_id,photo_id,sample_kind,bbox,model_name,event_id)
      VALUES ?`, reviewed.map(row => [...row, event.insertId]));
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

async function main(args) {
  init();
  const { snapshot, userId, unitId } = options(args);
  const profile = await runningSnapshot(snapshot);
  const db = await serverRequire('mysql2/promise').createConnection({
    socketPath: socket, user: 'root', database: profile.database,
  });
  try {
    const scope = await localScope(db, profile, unitId);
    console.log('本地副本', snapshot, '可核对照片', scope.photos.length);
    const data = await runExport(exportFaces, { userId, unitId, ...scope },
      (lines, finished) => receiveFaces(lines, finished, scope.photos));
    await replaceFaces(db, profile, unitId, scope, data);
    console.log('已同步人脸框', data.faces.length, '人物', data.people.length, '人工关联依据', data.reviewed.length);
  } finally { await db.end(); }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  // SQL errors may include private values.
  const code = error.code || error.message;
  console.error('人脸同步未完成。', /^[A-Z_]+$/.test(code) ? code : error.name);
  process.exitCode = 1;
});
module.exports = { options, receiveFaces, replaceFaces };
