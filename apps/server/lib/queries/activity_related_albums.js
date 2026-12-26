const { mediaTypeWhere } = require('./photos');
const { record } = require('./activity_assets');
const { hash } = require('../wechat_monitor_content');

// A suggestion must have one unambiguous destination. Never widen a section,
// resurrect a removed link, or distribute a story to a third album by accident.
async function targets(db, { scope, workspace: w }, source, ids) {
  if (ids && !ids.length) return [];
  const [rows] = await db.query(`WITH dismissed AS (
      SELECT DISTINCT h.project_id
      FROM activity_events old_event
      JOIN activity_history h ON h.event_id=old_event.id AND h.action='dismiss_album'
      JOIN activity_assets old ON old.id=h.asset_id AND old.event_id=old_event.id
      JOIN activity_assets source ON source.id=? AND source.event_id=?
      LEFT JOIN activity_intel_reviews oi ON oi.asset_id=old.id
      LEFT JOIN activity_intel_reviews si ON si.asset_id=source.id
      LEFT JOIN activity_web_reviews ow ON ow.asset_id=old.id
      LEFT JOIN activity_web_reviews sw ON sw.asset_id=source.id
      LEFT JOIN activity_article_archives oa ON oa.asset_id=old.id
      LEFT JOIN activity_article_archives sa ON sa.asset_id=source.id
      WHERE old_event.scope_key=? AND h.project_id IS NOT NULL
        AND (old.id=source.id
          OR (old.article_id=source.article_id AND old.revision_id=source.revision_id)
          OR (oi.intel_id=si.intel_id AND oi.version=si.version)
          OR ow.candidate_key=sw.candidate_key
          OR (old.url_hash=source.url_hash AND JSON_LENGTH(sa.blocks)>0 AND oa.blocks=sa.blocks
            AND old.article_id IS NULL AND source.article_id IS NULL
            AND oi.asset_id IS NULL AND si.asset_id IS NULL AND ow.asset_id IS NULL AND sw.asset_id IS NULL))
    )
    SELECT t.id AS projectId,t.name AS title,b.event_id AS eventId,e.name AS eventName,
      DATE_FORMAT(t.event_date,'%Y-%m-%d') AS albumDay,
      DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDay,
      DATE_FORMAT(COALESCE(e.event_date,t.event_date),'%Y-%m-%d') AS day
    FROM projects t
    LEFT JOIN activity_albums b ON b.project_id=t.id AND b.detached=0
    LEFT JOIN activity_events e ON e.id=b.event_id AND e.scope_key=?
    WHERE t.organization_id=? AND t.unit_id=? AND t.restricted_to_user_id IS NULL
      AND t.id<>? ${ids ? 'AND t.id IN (?)' : ''}
      AND (b.event_id IS NULL OR (e.id IS NOT NULL AND b.section_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM activity_albums x
          WHERE x.project_id=t.id AND x.detached=0 AND x.event_id<>b.event_id)
        AND NOT EXISTS (SELECT 1 FROM activity_albums x
          WHERE x.event_id=b.event_id AND x.detached=0 AND x.project_id<>t.id)))
      AND NOT EXISTS (SELECT 1 FROM activity_albums x WHERE x.project_id=t.id AND x.event_id=?)
      AND NOT EXISTS (SELECT 1 FROM activity_albums x JOIN activity_assets a ON a.event_id=x.event_id
        WHERE x.project_id=t.id AND a.url_hash=?)
      AND NOT EXISTS (SELECT 1 FROM dismissed d WHERE d.project_id=t.id)
    ORDER BY t.id`, [source.id, source.eventId, scope, scope, w.orgId, w.unitId, source.projectId,
    ...(ids ? [ids] : []), source.eventId, hash(source.url)]);
  return rows;
}

// A narrow capture span can seed an undated album. Don't infer a day for
// collections spanning different events or write inferred dates to the album.
async function captureDay(db, { workspace: w }, projectId) {
  const [[row]] = await db.query(`SELECT DATE_FORMAT(MIN(p.capture_time),'%Y-%m-%d') AS day
    FROM photos p WHERE p.project_id=? AND p.organization_id=? AND p.unit_id=? AND ${mediaTypeWhere('image')}
    HAVING DATEDIFF(MAX(p.capture_time),MIN(p.capture_time))<=3`, [projectId, w.orgId, w.unitId]);
  return row?.day || null;
}

const PHOTO_SCAN_LIMIT = 6200;

function photoScope(w, projectIds, window) {
  return {
    sql: `FROM photos p JOIN projects t ON t.id=p.project_id
      LEFT JOIN project_timeline_sections s ON s.id=p.timeline_section_id AND s.project_id=p.project_id
      WHERE p.project_id IN (?) AND p.organization_id=? AND p.unit_id=?
        AND t.organization_id=p.organization_id AND t.unit_id=p.unit_id AND t.restricted_to_user_id IS NULL
        AND (p.timeline_section_id IS NULL OR s.id IS NOT NULL)
        AND p.thumb_url IS NOT NULL AND p.thumb_url<>'' AND ${mediaTypeWhere('image')}
        ${window ? `AND (DATEDIFF(p.capture_time,?) BETWEEN ? AND ?
          OR (p.capture_time IS NULL AND p.project_id IN (?)))` : ''}`,
    params: [projectIds, w.orgId, w.unitId,
      ...(window ? [window.anchor, -window.before, window.after, window.dated.length ? window.dated : [null]] : [])],
  };
}

// A single grouped metadata read detects inserts, moves, removals and changed
// evidence without reading thumbnails or materializing the candidate photos.
async function photoRevisions(db, { workspace: w }, projectIds, window) {
  if (!projectIds.length) return new Map();
  const { sql, params } = photoScope(w, projectIds, window);
  const rowChecksum = 'CRC32(JSON_ARRAY(p.id,p.thumb_url,p.timeline_section_id,p.capture_time,p.activity_media_version))';
  const [rows] = await db.query(`SELECT p.project_id AS projectId,COUNT(*) AS count,
      BIT_XOR(${rowChecksum}) AS checksum,SUM(${rowChecksum}) AS total
    ${sql} GROUP BY p.project_id`, params);
  return new Map(rows.map(row => [Number(row.projectId), row]));
}

async function photos(db, { workspace: w }, projectIds, { ids, lock, window } = {}) {
  if (!projectIds.length || (ids && !ids.length)) return [];
  const { sql, params } = photoScope(w, projectIds, window);
  const [rows] = await db.query(`SELECT p.id,p.project_id AS projectId,p.thumb_url AS thumbUrl,
      p.timeline_section_id AS sectionId,DATE_FORMAT(p.capture_time,'%Y-%m-%d') AS day,
      CAST(p.activity_media_version AS CHAR) AS mediaVersion
    ${sql} ${ids ? 'AND p.id IN (?)' : ''}
    ORDER BY FIELD(p.project_id,?),p.id LIMIT ${PHOTO_SCAN_LIMIT} ${lock ? 'FOR UPDATE' : ''}`,
  [...params, ...(ids ? [ids] : []), projectIds]);
  return rows;
}

async function scans(db, projectId, ids, lock = false) {
  if (!ids.length) return new Map();
  const [rows] = await db.query(`SELECT asset_id,fingerprint,scan_key,next_run,matches FROM activity_album_scans
    WHERE source_project_id=? AND asset_id IN (?) ${lock ? 'FOR UPDATE' : ''}`, [projectId, ids]);
  return new Map(rows.map(row => [row.asset_id, row]));
}

// A process crash only delays the next attempt. An expired worker cannot
// replace a more recent result even when the article has not changed.
async function claim(db, { id, projectId, fingerprint }, key, now, invalidatedScanKey = null) {
  await db.query(`INSERT INTO activity_album_scans
    (asset_id,source_project_id,fingerprint,scan_key,next_run) VALUES (?,?,?,?,0)
    ON DUPLICATE KEY UPDATE asset_id=asset_id`, [id, projectId, fingerprint, key]);
  const [changed] = await db.query(`UPDATE activity_album_scans SET
      matches=CASE WHEN fingerprint=? AND JSON_TYPE(matches)='OBJECT' THEN JSON_SET(matches,'$.running',TRUE) ELSE NULL END,
      fingerprint=?,scan_key=?,next_run=?
    WHERE asset_id=? AND source_project_id=? AND (fingerprint<>? OR next_run<=?
      ${invalidatedScanKey ? 'OR (scan_key=? AND matches IS NOT NULL)' : ''})`,
  [fingerprint, fingerprint, key, now + 120000, id, projectId, fingerprint, now, ...(invalidatedScanKey ? [invalidatedScanKey] : [])]);
  return changed.affectedRows === 1;
}

async function finish(db, { id, projectId }, key, matches, nextRun) {
  await db.query(`UPDATE activity_album_scans SET matches=?,next_run=?
    WHERE asset_id=? AND source_project_id=? AND scan_key=?`, [JSON.stringify(matches), nextRun, id, projectId, key]);
}

// Copy only the pinned reading copy and its provenance. Editors of either
// album can subsequently remove the association independently.
async function copyArticle(db, ctx, article, eventId) {
  const [result] = await db.query(`INSERT INTO activity_assets
      (event_id,article_id,revision_id,channel,title,source_url,url_hash,published_at,summary,state)
    SELECT ?,article_id,revision_id,channel,title,source_url,url_hash,published_at,summary,state
      FROM activity_assets WHERE id=? AND event_id=? AND state='linked'`, [eventId, article.id, article.eventId]);
  const ids = [result.insertId, article.id];
  await db.query(`INSERT INTO activity_intel_reviews(asset_id,intel_id,version)
    SELECT ?,intel_id,version FROM activity_intel_reviews WHERE asset_id=?`, ids);
  await db.query(`INSERT INTO activity_web_reviews(asset_id,candidate_key)
    SELECT ?,candidate_key FROM activity_web_reviews WHERE asset_id=?`, ids);
  await db.query(`INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial,wechat_layout)
    SELECT ?,blocks,plain_text,partial,wechat_layout FROM activity_article_archives WHERE asset_id=?`, ids);
  await db.query(`INSERT INTO activity_article_archive_images(asset_id,image_key,content_hash,bytes)
    SELECT ?,image_key,content_hash,bytes FROM activity_article_archive_images WHERE asset_id=?`, ids);
  await record(db, ctx, eventId, 'linked', { assetId: result.insertId });
}

module.exports = { PHOTO_SCAN_LIMIT, targets, captureDay, photoRevisions, photos, scans, claim, finish, copyArticle };
