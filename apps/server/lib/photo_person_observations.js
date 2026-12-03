const crypto = require('node:crypto');
const { resolveReferenceRows } = require('./face_review_history');
const { modelVersion, normalizeEvidence, ratioBox } = require('./person_visual_evidence');
const { normalizeProfile } = require('./person_visual_inference');
const { usableFaceSql, identitySourceFor, identityLabel, faceReviewReason } = require('./face_result_policy');
const VERSION = 'face-bound-profile-20261016-v1';
const enabled = () => process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED === '1';

// Identity is resolved at read time; correcting a person must not change the visual observation.
function sourceKey(face) {
  return crypto.createHash('sha256').update(JSON.stringify([VERSION, modelVersion(), Number(face.id), Number(face.photoId),
    ratioBox(face), face.photoUrl || null, face.thumbUrl || null])).digest('hex');
}

async function loadPhotoFaces(photoIds, db = require('../db').pool, reviewOrganization) {
  if (!photoIds.length) return [];
  const [faces] = await db.query(`SELECT pf.id,pf.photo_id AS photoId,pf.person_id AS personId,fp.name AS personName,
    pf.face_no AS faceNo,pf.status,pf.bbox_x AS x,pf.bbox_y AS y,pf.bbox_w AS w,pf.bbox_h AS h,pf.bbox_unit AS unit,
    pf.image_width AS imageWidth,pf.image_height AS imageHeight,p.url AS photoUrl,p.thumb_url AS thumbUrl,
    reviewed.sample_kind,reviewed.event_id,JSON_UNQUOTE(JSON_EXTRACT(pf.extra,'$.clusterDecision')) AS clusterDecision
    FROM photo_faces pf JOIN photos p ON p.id=pf.photo_id
    LEFT JOIN face_persons fp ON fp.id=pf.person_id AND fp.organization_id=pf.organization_id
    LEFT JOIN face_identity_feedback reviewed ON reviewed.face_id=pf.id AND reviewed.photo_id=pf.photo_id
      AND reviewed.organization_id=pf.organization_id AND reviewed.person_id <=> pf.person_id
    WHERE pf.photo_id IN (?) AND pf.organization_id=p.organization_id AND COALESCE(p.type,'')<>'video'
      AND ${usableFaceSql('pf')} ORDER BY pf.photo_id,pf.face_no,pf.id`, [photoIds]);
  if (!reviewOrganization) return faces;
  const rows = faces.map(face => ({...face, face_id:face.id, person_id:face.personId}));
  return resolveReferenceRows(db, reviewOrganization, rows);
}

async function currentObservationRows(faces, db) {
  if (!enabled() || !faces.length) return [];
  const [rows] = await db.query('SELECT face_id,source_key,observation_json,analyzed_at FROM photo_person_observations WHERE face_id IN (?)',
    [faces.map(face => Number(face.id))]);
  const byId = new Map(faces.map(face => [Number(face.id), face]));
  const result = [];
  for (const row of rows) {
    const face = byId.get(Number(row.face_id));
    if (!face || row.source_key !== sourceKey(face) || !ratioBox(face)) continue;
    let raw;
    try { raw = typeof row.observation_json === 'string' ? JSON.parse(row.observation_json) : row.observation_json; }
    catch { continue; }
    if (!raw || raw.version !== VERSION) continue;
    result.push({ face, raw, analyzedAt: row.analyzed_at, key: row.source_key });
  }
  return result;
}

async function readObservations(faces, db = require('../db').pool) {
  const current = await currentObservationRows(faces, db);
  return new Map(current.map(({ face, raw, analyzedAt }) => {
    const evidence = normalizeEvidence(raw);
    return [Number(face.id), { ...evidence, profile: normalizeProfile(raw.profile, evidence.binding),
      model: modelVersion(), analyzedAt, state: 'done' }];
  }));
}

async function captureTransferObservations(db, photoIds) {
  return enabled() ? currentObservationRows(await loadPhotoFaces(photoIds, db), db) : [];
}

async function restoreTransferObservations(db, snapshot, photoIds) {
  if (!snapshot.length) return;
  const faceKey = (photoId, faceNo) => `${photoId}/${faceNo}`;
  const byDestination = new Map(snapshot.map(previous => [
    faceKey(photoIds.get(Number(previous.face.photoId)), previous.face.faceNo), previous,
  ]));
  const copies = [];
  const faces = await loadPhotoFaces([...photoIds.values()], db);
  for (const face of faces) {
    const previous = byDestination.get(faceKey(face.photoId, face.faceNo));
    if (!previous || JSON.stringify(ratioBox(face)) !== JSON.stringify(ratioBox(previous.face))) continue;
    // The originals are byte-identical, but the cache key also includes the photo ID and storage paths.
    const key = sourceKey(face);
    if (Number(face.id) === Number(previous.face.id)) {
      if (key !== previous.key) await db.query(
        'UPDATE photo_person_observations SET source_key = ? WHERE face_id = ? AND source_key = ?',
        [key, face.id, previous.key]
      );
    } else {
      copies.push([face.id, key, JSON.stringify(previous.raw), previous.analyzedAt]);
    }
  }
  for (let start = 0; start < copies.length; start += 100) {
    await db.query(
      'INSERT INTO photo_person_observations (face_id, source_key, observation_json, analyzed_at) VALUES ?',
      [copies.slice(start, start + 100)]
    );
  }
}

async function saveObservation(face, raw, db = require('../db').pool) {
  const evidence = normalizeEvidence(raw);
  if (!ratioBox(face)) return;
  const observation = { ...evidence, profile: normalizeProfile(raw?.profile, evidence.binding), version: VERSION };
  await db.query(`INSERT INTO photo_person_observations (face_id,source_key,observation_json,analyzed_at)
    VALUES (?,?,?,NOW()) ON DUPLICATE KEY UPDATE source_key=VALUES(source_key),
      observation_json=VALUES(observation_json),analyzed_at=NOW()`,
  [face.id, sourceKey(face), JSON.stringify(observation)]);
}

function presentPeople(faces, observations) {
  return faces.map(face => {
    const value = observations.get(Number(face.id));
    const identitySource = identitySourceFor(face);
    return { faceId: Number(face.id), faceNo: Number(face.faceNo), personId: face.personId ? Number(face.personId) : null,
      personName: face.personName || null, identityStatus: face.status, identitySource,
      identityLabel: identityLabel(face.status, identitySource), bbox: ratioBox(face),
      reviewReason: faceReviewReason(face.status, face.personId, face.clusterDecision),
      status: value ? (value.binding === 'clear' ? 'ready' : 'uncertain') : 'not-analyzed',
      ...(value ? { binding: value.binding, visibility: value.visibility, colors: value.colors,
        ...value.profile, analyzedAt: value.analyzedAt } : {}) };
  });
}

module.exports = { VERSION, enabled, sourceKey, loadPhotoFaces, readObservations, saveObservation, presentPeople,
  captureTransferObservations, restoreTransferObservations };
