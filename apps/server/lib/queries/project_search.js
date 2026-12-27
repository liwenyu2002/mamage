const { projectListScope } = require('../workspace_access');
const { photoOwnerFilter } = require('../access_policy');
const { LIVE_RECIPIENT_GRANT } = require('./internal_shares');
const { IMAGE_EXTENSION_PATTERN } = require('../editor_shared/mediaKind.mjs');

// Workspace search includes current whole-album grants. A collection of shared
// photos, a saved shortcut or a grant from an old source unit conveys no album access.
function albumScope(workspace) {
  const local = projectListScope(workspace, 'a');
  const restriction = workspace.collegeAdmin ? { sql: '1=1', params: [] }
    : { sql: '(a.restricted_to_user_id IS NULL OR a.restricted_to_user_id = ?)', params: [workspace.userId ?? null] };
  if (!workspace.enabled || !workspace.unitId) {
    return { sql: `${local.sql} AND ${restriction.sql}`, params: [...local.params, ...restriction.params] };
  }
  if (!workspace.userId || !workspace.orgId) return local;
  return {
    sql: `((${local.sql}) OR (${restriction.sql} AND EXISTS (
      SELECT 1 FROM internal_shares s
      WHERE s.project_id = a.id AND s.organization_id = a.organization_id
        AND s.source_unit_id = a.unit_id AND s.target_unit_id = ?
        AND (s.target_user_id IS NULL OR s.target_user_id = ?)
        AND s.share_type = 'album' AND s.mode IN ('read', 'collaborate')
        AND ${LIVE_RECIPIENT_GRANT}
    )))`,
    params: [...local.params, ...restriction.params, workspace.unitId, workspace.userId],
  };
}

// The original may be a movie. Accept only an image path, including a video's poster.
function imagePath(column) {
  return `LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(TRIM(${column}), '?', 1), '#', 1)) REGEXP '${IMAGE_EXTENSION_PATTERN}'`;
}

// LOCATE and SUBSTRING both count Unicode characters starting at one.
function excerptSql(column, position) {
  const start = `GREATEST(1, ${position} - 14)`;
  return `CONCAT(IF(${start} > 1, '…', ''), SUBSTRING(${column}, ${start}, 56),
    IF(CHAR_LENGTH(${column}) >= ${start} + 56, '…', ''))`;
}

function albumCard(row) {
  const labels = [];
  if (Number(row.titleHits) > 0) labels.push('名称');
  if (row.tagMatch) labels.push('标签');
  if (row.descriptionMatch) labels.push('描述');
  return {
    id: row.id, name: row.name, eventDate: row.eventDate, photoCount: Number(row.photoCount),
    coverId: row.coverId, coverPath: row.coverPath,
    matchLabel: '相册' + labels.join('、'),
    snippet: (row.descriptionMatch || row.tagMatch || '').replace(/\s+/gu, ' ').trim(),
  };
}

async function searchProjects(db, { orgId, workspace, q, limit = 6, offset = 0 }) {
  const terms = [...new Set(q.trim().split(/[\s，、,]+/u).filter(Boolean))];
  if (!terms.length) return { albums: [], hasMore: false };
  const scope = albumScope(workspace);
  const owner = photoOwnerFilter(workspace, 'p');
  const order = 'exactTitle DESC, titleHits DESC, sortDate DESC, albumId DESC';

  // One row per (visible album, term). Prefer title, then tag, then description
  // for evidence. Legacy tags are plain text, newer albums store JSON arrays.
  // Materialize the page before touching photos. Count and select a cover ID
  // in the same scoped pass so an album with no usable cover can't trigger a
  // backwards scan of the global created_at index.
  const [rows] = await db.query(`WITH hits AS (
      SELECT a.id AS albumId, a.name = ? AS exactTitle, COALESCE(a.event_date, DATE(a.created_at)) AS sortDate,
        LOCATE(t.term, a.name) AS titlePos, LOCATE(t.term, a.description) AS descriptionPos,
        (SELECT ${excerptSql('v.tag', 'LOCATE(t.term, v.tag)')}
          FROM JSON_TABLE(IF(JSON_VALID(a.tags), a.tags, JSON_ARRAY(a.tags)),
            '$[*]' COLUMNS(tag TEXT PATH '$')) v WHERE LOCATE(t.term, v.tag) > 0 LIMIT 1) AS tagMatch
      FROM projects a CROSS JOIN JSON_TABLE(?, '$[*]' COLUMNS(term VARCHAR(160) PATH '$')) t
      WHERE a.organization_id <=> ? AND ${scope.sql}
    ), page AS (
      SELECT albumId, exactTitle, sortDate, SUM(h.titlePos > 0) AS titleHits,
        MAX(IF(h.titlePos = 0, h.tagMatch, NULL)) AS tagMatch,
        MIN(IF(h.titlePos = 0 AND h.tagMatch IS NULL, NULLIF(h.descriptionPos, 0), NULL)) AS descriptionPos,
        COUNT(*) OVER () > ? AS hasMore
      FROM hits h
      WHERE h.titlePos > 0 OR h.tagMatch IS NOT NULL OR h.descriptionPos > 0
      GROUP BY albumId, exactTitle, sortDate HAVING COUNT(*) = ?
      ORDER BY ${order} LIMIT ? OFFSET ?
    )
    SELECT a.id, a.name, CAST(a.event_date AS CHAR) AS eventDate, page.titleHits, page.tagMatch, page.hasMore,
      IF(page.descriptionPos IS NULL, NULL, ${excerptSql('a.description', 'page.descriptionPos')}) AS descriptionMatch,
      media.photoCount, media.coverId,
      IF(${imagePath('cover.thumb_url')}, cover.thumb_url, cover.url) AS coverPath
    FROM page JOIN projects a ON a.id = page.albumId
    JOIN LATERAL (
      SELECT COUNT(*) AS photoCount,
        COALESCE(MAX(IF(${imagePath('p.thumb_url')}, p.id, NULL)), MAX(IF(${imagePath('p.url')}, p.id, NULL))) AS coverId
      FROM photos p WHERE p.project_id = a.id AND p.organization_id <=> a.organization_id
        AND p.unit_id <=> a.unit_id${owner.sql}
    ) media ON TRUE
    LEFT JOIN photos cover ON cover.id = media.coverId
    ORDER BY ${order}`,
  [terms.join(' '), JSON.stringify(terms), orgId, ...scope.params, offset + limit, terms.length, limit, offset, ...owner.params]);
  return { albums: rows.map(albumCard), hasMore: Boolean(rows[0]?.hasMore) };
}

module.exports = { searchProjects };
