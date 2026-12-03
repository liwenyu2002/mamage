const { VIDEO_MEDIA_SQL } = require('./photos');

// Historical timelines are MEDIUMTEXT and several versions of the object exist.
const VALID_TIMELINE_SQL = `IF(JSON_VALID(v.analysis_json),
  JSON_TYPE(v.analysis_json) = 'OBJECT' AND JSON_LENGTH(v.analysis_json) > 0, FALSE)`;

const SAME_MEDIA_SQL = 'BINARY p.url <=> BINARY ? AND BINARY p.playback_url <=> BINARY ?';
const TRANSCRIPT_CANDIDATES = `FROM photo_video_semantics v JOIN photos p ON p.id = v.photo_id
  WHERE ${VIDEO_MEDIA_SQL} AND IF(${VALID_TIMELINE_SQL},
    COALESCE(LOWER(JSON_UNQUOTE(JSON_EXTRACT(v.analysis_json, '$.transcript.status'))), '')
      NOT IN ('done', 'partial', 'no-speech')
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(v.analysis_json, '$.transcript.reason')), '') <> 'no-audio', FALSE)`;

async function listTranscriptCandidates(db, limit) {
  const [rows] = await db.query(`SELECT p.id ${TRANSCRIPT_CANDIDATES} ORDER BY v.updated_at, p.id LIMIT ?`, [limit]);
  return rows.map(row => row.id);
}

async function readTranscriptCandidate(db, id) {
  const [rows] = await db.query(`SELECT p.id, p.url, p.playback_url, v.analysis_json AS analysisJson
    ${TRANSCRIPT_CANDIDATES} AND p.id = ?`, [id]);
  return rows[0];
}

async function saveUpdatedTimeline(db, row, next) {
  const [saved] = await db.query(
    `UPDATE photo_video_semantics v JOIN photos p ON p.id = v.photo_id
     SET v.analysis_json = ?, v.updated_at = NOW() WHERE v.photo_id = ? AND ${VIDEO_MEDIA_SQL}
       AND ${SAME_MEDIA_SQL} AND BINARY v.analysis_json = BINARY ?`,
    [JSON.stringify(next), row.id, row.url, row.playback_url, row.analysisJson]
  );
  return saved.affectedRows > 0;
}

async function copyVideoTimeline(conn, source, photoId) {
  const [copied] = await conn.query(
    `INSERT INTO photo_video_semantics (photo_id, analysis_json)
     SELECT ?, v.analysis_json FROM photo_video_semantics v JOIN photos p ON p.id = v.photo_id
     WHERE v.photo_id = ? AND ${SAME_MEDIA_SQL}
       AND ${VALID_TIMELINE_SQL}`,
    [photoId, source.id, source.url, source.playback_url ?? null]
  );
  return copied.affectedRows > 0;
}

module.exports = { copyVideoTimeline, listTranscriptCandidates, readTranscriptCandidate, saveUpdatedTimeline };
