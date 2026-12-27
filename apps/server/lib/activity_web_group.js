const { createHash } = require('node:crypto');
const { webPhoto } = require('./queries/activity_web_album');
const { parseStoredJson, cosine } = require('./face_feedback');

const HUB = 'https://llm.inner.bza.edu.cn/hub';
const MAX_FACES = 96; // groupAgreement rejects larger sets. Never truncate a group.
const SINGLE_MIN = 6;
const validId = id => Number.isSafeInteger(id) && id > 0;

function enabled({ metadataOnly = false } = {}) {
  const base = process.env.ZGCAI_BASE_URL || HUB;
  if (base !== HUB && base !== HUB + '/') return false;
  const provider = process.env.FACE_INFERENCE_PROVIDER;
  const approval = process.env.FACE_HUB_LEGACY_SPACE_APPROVED;
  // The read-only API can run without inference configuration. If configured,
  // a provider switch or withdrawal of approval invalidates old evidence too.
  if (metadataOnly && provider === undefined && approval === undefined) return true;
  return provider === 'zgcai' && approval === '1';
}

const faceScope = `f.photo_id=p.id AND f.organization_id=p.organization_id AND f.project_id=p.project_id`;
const faceStatus = "f.status IN ('detected','clustered','confirmed','suspect')";
const faceModel = "(CAST(f.model_name AS BINARY)='buffalo_l' AND f.model_version IS NULL)";
const faceQuality = `f.bbox_unit='ratio' AND f.bbox_x>=0 AND f.bbox_y>=0 AND f.bbox_w>=0.005 AND f.bbox_h>=0.005
      AND f.bbox_x+f.bbox_w<=1 AND f.bbox_y+f.bbox_h<=1
      AND f.detection_score BETWEEN 0.65 AND 1 AND f.normalized_embedding IS NOT NULL`;

function eligiblePhotos({ scope, projectId, sectionId }, ids, ranking = false) {
  if (typeof scope !== 'string' || !/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(scope) ||
      !validId(projectId) || (sectionId !== null && !validId(sectionId)) ||
      !Array.isArray(ids) || ids.length < (ranking ? 2 : 1) || ids.length > (ranking ? 16 : 2)) return null;
  const photoIds = Array.from({ length: ids.length }, (_, i) => ids[i]);
  if (!photoIds.every(validId) || new Set(photoIds).size !== photoIds.length) return null;
  if (!ranking) photoIds.sort((a, b) => a - b);
  const filter = photoIds.length === 1 ? 'p.id=?' : `p.id IN (${photoIds.map(() => '?').join(',')})`;
  const params = [...photoIds, projectId, ...scope.split(':').map(Number)];
  if (sectionId !== null) params.push(sectionId);
  const sql = `WITH eligible AS (
      SELECT p.id, p.timeline_section_id, p.project_id, p.organization_id, p.activity_media_version
      FROM photos p
      JOIN projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id AND pr.unit_id=p.unit_id
      LEFT JOIN project_timeline_sections s ON s.id=p.timeline_section_id AND s.project_id=p.project_id
      WHERE ${filter} AND p.project_id=? AND p.organization_id=? AND p.unit_id=?
        AND pr.restricted_to_user_id IS NULL AND (p.timeline_section_id IS NULL OR s.id IS NOT NULL)
        ${sectionId === null ? '' : 'AND p.timeline_section_id=?'}
        AND ${webPhoto}
    )`;
  return { sql, params, photoIds };
}

async function snapshot(db, job, ids, vectors) {
  const eligible = eligiblePhotos(job, ids);
  if (!eligible) return null;
  const { photoIds } = eligible;
  const { scope, projectId, sectionId } = job;
  const single = photoIds.length === 1;
  const minFaces = single ? SINGLE_MIN : 4;
  // A missing photo invalidates the pair. A present photo with no usable faces
  // can still be the runner-up, so check the peer before joining face rows.
  // LIMIT materializes only keys and metadata. The extra row guarantees one
  // group exceeds MAX_FACES before quality filtering or loading any vectors.
  const [rows] = await db.query(`${eligible.sql}, bounded AS (
      SELECT f.id, f.photo_id, p.activity_media_version, ${single ? 'NULL' : 'peer.activity_media_version'} AS peer_version,
        ${faceModel} AS compatible
      FROM eligible p ${single ? '' : 'JOIN eligible peer ON peer.id<>p.id AND peer.timeline_section_id <=> p.timeline_section_id'}
      STRAIGHT_JOIN photo_faces f ON ${faceScope}
      WHERE ${faceStatus}
      LIMIT ${photoIds.length * MAX_FACES + 1}
    ), sizes AS (
      SELECT photo_id, COUNT(*) AS n, MIN(compatible) AS compatible FROM bounded GROUP BY photo_id
    )
    SELECT /*+ MAX_EXECUTION_TIME(3000) */ f.id, f.photo_id, f.status, UNIX_TIMESTAMP(f.updated_at) AS updated_at,
      b.activity_media_version, b.peer_version, f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h, f.detection_score
      ${vectors ? ', f.normalized_embedding' : ''}
    FROM bounded b STRAIGHT_JOIN photo_faces f ON f.id=b.id
    WHERE (SELECT MAX(n) BETWEEN ${minFaces} AND ${MAX_FACES} AND MIN(compatible)=1 FROM sizes)
      AND ${faceQuality}
    ORDER BY f.photo_id, f.id`, eligible.params);

  if (rows.length > photoIds.length * MAX_FACES) return null;
  const groups = photoIds.map(id => rows.filter(row => row.photo_id === id));
  if (groups.some(group => group.length > MAX_FACES) || !groups.some(group => group.length >= minFaces)) return null;
  // updated_at has second precision. A position correction can share its timestamp.
  const metadata = rows.map(r => [r.photo_id, r.id, r.status, r.updated_at, r.activity_media_version, r.peer_version,
    r.bbox_x, r.bbox_y, r.bbox_w, r.bbox_h, r.detection_score]);
  const revision = createHash('sha256').update(JSON.stringify([scope, projectId, sectionId, photoIds, metadata])).digest('hex');
  return { groups, revision, minFaces };
}

async function groupRevision(db, job, ids) {
  if (!enabled({ metadataOnly: true })) return null;
  try {
    const data = await snapshot(db, job, ids, false);
    return enabled({ metadataOnly: true }) ? data?.revision ?? null : null;
  } catch { return null; }
}

function galleryFace(row) {
  const v = parseStoredJson(row.normalized_embedding);
  if (!Array.isArray(v) || v.length !== 512 || !v.every(Number.isFinite) || Math.abs(cosine(v, v) - 1) > 0.001) return null;
  return {
    bbox: { left: Number(row.bbox_x), top: Number(row.bbox_y), width: Number(row.bbox_w),
      height: Number(row.bbox_h), normalized: true, unit: 'ratio' },
    score: Number(row.detection_score), modelName: 'buffalo_l', modelVersion: null, normalizedEmbedding: v,
  };
}

// The pool wait and hub image preparation may outlive the caller's deadline.
async function interruptible(signal, pending) {
  let abort;
  const cancelled = new Promise(resolve => {
    abort = () => resolve(null);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([pending, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

async function preferredGroupPhoto(db, job, ids, signal) {
  if (!enabled() || signal?.aborted) return null;
  try {
    const eligible = eligiblePhotos(job, ids, true);
    if (!eligible) return null;
    require('./hub_inference').assertLegacyFaceCompatibility();
    // Bound each photo separately so an oversized group cannot hide a later candidate.
    const pending = db.query(`${eligible.sql}
      SELECT /*+ MAX_EXECUTION_TIME(3000) */ p.id AS photo_id, COUNT(CASE WHEN b.good THEN 1 END) AS usable
      FROM eligible p JOIN LATERAL (
        SELECT ${faceModel} IS TRUE AS compatible, (${faceQuality}) AS good
        FROM photo_faces f WHERE ${faceScope} AND ${faceStatus}
        LIMIT ${MAX_FACES + 1}
      ) b ON TRUE
      GROUP BY p.id
      HAVING COUNT(*) BETWEEN ${SINGLE_MIN} AND ${MAX_FACES} AND MIN(b.compatible)=1 AND usable>=${SINGLE_MIN}`, eligible.params);
    const result = signal ? await interruptible(signal, pending) : await pending;
    if (!result || signal?.aborted || !enabled()) return null;
    const counts = new Map(result[0].map(row => [row.photo_id, row.usable]));
    let best = null, most = SINGLE_MIN - 1;
    for (const id of eligible.photoIds) {
      const n = counts.get(id);
      if (Number.isSafeInteger(n) && n > most && n <= MAX_FACES) {
        best = id;
        most = n;
      }
    }
    return best;
  } catch { return null; }
}

async function verifyGroup(db, job, ids, image, signal, options = {}) {
  if (!enabled() || signal?.aborted || !Buffer.isBuffer(image) || !image.length) return null;
  try {
    const hub = require('./hub_inference');
    hub.assertLegacyFaceCompatibility();
    const timeoutMs = options.timeoutMs ?? 8000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const data = await interruptible(stop, snapshot(db, job, ids, true));
    if (!data || stop.aborted || !enabled()) return null;
    const galleries = data.groups.filter(rows => rows.length >= data.minFaces)
      .map(rows => rows.map(galleryFace))
      .filter(faces => faces.every(Boolean));
    if (!galleries.length) return null;

    const detect = options.detectFaces || hub.detectFaces;
    const compare = options.groupAgreement || require('./activity_group_faces').groupEvidence;
    const result = await interruptible(stop, detect(image, { baseUrl: HUB, embed: true, signal: stop, timeoutMs }));
    const faces = result?.faces;
    const compatible = value => value?.modelName === 'buffalo_l' && value.modelVersion === null;
    if (stop.aborted || !enabled() || !Array.isArray(faces) || faces.length < data.minFaces || faces.length > MAX_FACES ||
        !compatible(result) || !compatible(result.meta) || result.meta.backend !== 'zgcai' ||
        result.meta.total !== faces.length || !faces.every(compatible)) return null;
    // Distinguish missing evidence (null) from a strong conflict (false).
    // A single poorly detected frame cannot rule out a cropped group.
    let conflict = galleries.length === 2;
    for (const gallery of galleries) {
      const agreement = await compare(faces, gallery);
      if (stop.aborted || !enabled()) return null;
      if (data.groups.length === 1) {
        // The matcher counts distinct usable faces on the smaller side.
        const { corroborated, matched, compared } = agreement ?? {};
        return corroborated === true && Number.isSafeInteger(matched) && Number.isSafeInteger(compared) &&
          matched >= SINGLE_MIN && matched <= compared && compared <= Math.min(faces.length, gallery.length) &&
          2 * matched >= compared ? data.revision : null;
      }
      if (agreement?.corroborated === true) return data.revision;
      // Missing geometric inliers, ties and duplicate detections are inconclusive.
      conflict &&= agreement?.compared >= 6 && agreement.disjoint === true;
    }
    return conflict ? false : null;
  } catch { return null; }
}

module.exports = { verifyGroup, groupRevision, preferredGroupPhoto };
