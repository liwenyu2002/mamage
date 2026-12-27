const { mediaTypeWhere } = require('./photos');

const SAMPLE_LIMIT = 256;
const webPhoto = "(COALESCE(p.type,'') IN ('','normal','cover','photo','image') OR p.type LIKE 'image/%') AND " + mediaTypeWhere('image');

function photoScope({ scope, projectId, sectionId }) {
  if (typeof scope !== 'string' || !/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(scope) ||
      !Number.isSafeInteger(projectId) || projectId < 1 ||
      (sectionId !== null && (!Number.isSafeInteger(sectionId) || sectionId < 1))) return null;
  const [org, unit] = scope.split(':').map(Number);
  const params = [projectId, org, unit];
  if (sectionId !== null) params.push(sectionId);
  const sql = `FROM photos p
      JOIN projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id AND pr.unit_id=p.unit_id
      LEFT JOIN project_timeline_sections s ON s.id=p.timeline_section_id AND s.project_id=p.project_id
      WHERE p.project_id=? AND p.organization_id=? AND p.unit_id=? AND pr.restricted_to_user_id IS NULL
        AND (p.timeline_section_id IS NULL OR s.id IS NOT NULL)
        ${sectionId === null ? '' : 'AND p.timeline_section_id=?'}
        AND ${webPhoto}`;
  return { sql, params };
}

const metadata = `p.id, p.thumb_url AS thumbUrl, s.id AS sectionId, s.name AS sectionName,
      DATE_FORMAT(p.capture_time,'%Y-%m-%d') AS day, LEFT(p.ocr_text,512) AS ocrText,
      p.activity_media_version AS photoVersion,
      CASE WHEN p.activity_media_version=0 THEN UNIX_TIMESTAMP(p.updated_at)*1000 END AS legacyPhotoVersion`;

async function albumSample(db, job, { round = 0 } = {}) {
  const scope = photoScope(job);
  if (!scope) return [];

  // Keep the original, stable sample for context and first discovery. Later
  // passes move every pick one step, wrapping inside its own section. When
  // sections outnumber slots, rotate whole sections and advance the photo
  // only on visits to that section (e.g. 512 sections with two shots each).
  const pass = Number.isSafeInteger(round) && round > 0 ? round : 0;
  const order = 'sectionId IS NULL, total, CRC32(sectionId), sectionId';
  const rotate = pass ? `available AS (
      SELECT sectionId, pos, total, COUNT(*) OVER (PARTITION BY pos) AS span,
        ROW_NUMBER() OVER (PARTITION BY pos ORDER BY ${order}) AS slotNo
      FROM numbered WHERE pos<=${SAMPLE_LIMIT}
    ), slots AS (
      SELECT sectionId, pos, total, IF(span<=${SAMPLE_LIMIT}, ?,
        FLOOR((? * ${SAMPLE_LIMIT} + span - slotNo) / span)) AS shiftBy
      FROM available
      ORDER BY pos, MOD(slotNo - 1 + span - MOD(? * ${SAMPLE_LIMIT}, span), span)
      LIMIT ${SAMPLE_LIMIT}
    )` : `slots AS (
      SELECT sectionId, pos, total, 0 AS shiftBy FROM numbered WHERE pos<=${SAMPLE_LIMIT}
      ORDER BY pos, ${order} LIMIT ${SAMPLE_LIMIT}
    )`;
  const [rows] = await db.query(`WITH numbered AS (
      SELECT p.id, p.timeline_section_id AS sectionId,
        ROW_NUMBER() OVER photoOrder AS pos,
        COUNT(*) OVER (photoOrder ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS total
      ${scope.sql}
      WINDOW photoOrder AS (PARTITION BY p.timeline_section_id ORDER BY p.id)
    ), ${rotate}, picks AS (
      SELECT sectionId, 1 + MOD(shiftBy + IF(COUNT(*) OVER sectionSlots = 1, CEIL(total / 2) - 1,
        ROUND((pos - 1) * (total - 1) / (COUNT(*) OVER sectionSlots - 1))), total) AS targetPos
      FROM slots WINDOW sectionSlots AS (PARTITION BY sectionId)
    )
    SELECT /*+ MAX_EXECUTION_TIME(5000) */ ${metadata}, n.total AS sectionTotal
    FROM picks a
    JOIN numbered n ON n.sectionId <=> a.sectionId AND n.pos=a.targetPos
    STRAIGHT_JOIN photos p ON p.id=n.id
    LEFT JOIN project_timeline_sections s ON s.id=n.sectionId
    ORDER BY s.id IS NULL, s.sort_order, s.id, p.id`, pass ? [...scope.params, pass, pass, pass] : scope.params);
  return rows;
}

// Hints from an earlier pass are lookup keys only. Recheck the live album,
// workspace, section, media type and restriction before validating versions.
async function referencedPhotos(db, job, ids) {
  const scope = photoScope(job);
  if (!scope || !ids.length) return [];
  const [rows] = await db.query(`SELECT /*+ MAX_EXECUTION_TIME(3000) */ ${metadata}
    ${scope.sql} AND p.id IN (?) ORDER BY s.id IS NULL, s.sort_order, s.id, p.id`, [...scope.params, ids]);
  return rows;
}

// Date votes cover only the selected album/section. Deduplicate by thumbnail
// or original path, and count missing or conflicting dates in the denominator.
async function albumDay(db, job) {
  const scope = photoScope(job);
  if (!scope) return null;
  const [[row]] = await db.query(`WITH distinctPhotos AS (
      SELECT CASE WHEN MIN(p.capture_time)=MAX(p.capture_time) THEN MIN(p.capture_time) END AS day
      ${scope.sql}
        AND (NULLIF(p.thumb_url,'') IS NOT NULL OR NULLIF(p.url,'') IS NOT NULL)
      GROUP BY CAST(COALESCE(CONCAT('thumb:',NULLIF(p.thumb_url,'')),CONCAT('original:',NULLIF(p.url,''))) AS BINARY)
    )
    SELECT /*+ MAX_EXECUTION_TIME(5000) */ DATE_FORMAT(day,'%Y-%m-%d') AS day
    FROM (SELECT day,COUNT(*) AS votes,SUM(COUNT(*)) OVER () AS total FROM distinctPhotos GROUP BY day) days
    WHERE day IS NOT NULL AND votes>=3 AND votes*10>=total*7 LIMIT 1`, scope.params);
  return row?.day || null;
}

module.exports = { albumSample, albumDay, referencedPhotos, webPhoto, SAMPLE_LIMIT };
