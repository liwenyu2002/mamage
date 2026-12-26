const { photoOwnerFilter } = require('../access_policy');
const { projectListScope } = require('../workspace_access');
const { mediaTypeWhere } = require('./photos');
const { visibleEvents } = require('./activity_assets');

async function visiblePhotos(db, workspace, ids, { includeFilename = false } = {}) {
  const projects = projectListScope(workspace, 'pr');
  const owner = photoOwnerFilter(workspace, 'p');
  const [rows] = await db.query(`SELECT p.id AS photoId, p.project_id AS projectId, p.timeline_section_id AS sectionId
    ${includeFilename ? ', p.original_filename AS originalFilename' : ''}
    FROM photos p JOIN projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id
    WHERE p.id IN (?) AND p.organization_id=? AND p.unit_id <=> ?
      AND ${projects.sql} ${owner.sql} AND ${mediaTypeWhere('image')}`,
  [ids, workspace.orgId, workspace.unitId, ...projects.params, ...owner.params]);
  return rows;
}

const confirmed = `FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    LEFT JOIN wechat_monitor_articles m ON m.id=a.article_id AND m.scope_key=e.scope_key
    LEFT JOIN wechat_monitor_revisions r ON r.article_id=m.id AND r.id=a.revision_id`;
const usableLink = "a.state='linked' AND (a.article_id IS NULL OR r.id IS NOT NULL)";
const linked = `e.scope_key=? AND e.id=? AND ${usableLink}`;
const archiveJoin = 'LEFT JOIN activity_article_archives c ON c.asset_id=a.id';
const recoverable = `r.id IS NOT NULL AND BINARY m.source_url=BINARY a.source_url
  AND JSON_LENGTH(c.blocks)>0 AND r.blocks IS NOT NULL
  AND COALESCE(NULLIF(TRIM(c.plain_text),''),NULLIF(TRIM(r.plain_text),'')) IS NULL`;
const texts = `c.plain_text AS archiveText, r.plain_text AS revisionText,
  IF(${recoverable},c.blocks,NULL) AS savedBlocks, IF(${recoverable},r.blocks,NULL) AS revisionBlocks`;
// Select JSON only for the legacy fallback. Conditional requests compare its
// digest alongside the ordinary text hashes without transferring the blocks.
const legacyDigest = `IF(${recoverable},SHA2(CONCAT(SHA2(c.blocks,256),SHA2(r.blocks,256)),256),NULL) AS legacyDigest`;
const digests = 'SHA2(c.plain_text,256) AS archiveDigest, SHA2(r.plain_text,256) AS revisionDigest';
const versionFields = 'c.partial, ' + digests + ', ' + legacyDigest;
const sourceFields = `a.id, a.title, a.source_url AS url, a.channel,
    DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
    ((a.article_id IS NOT NULL AND NOT (a.revision_id <=> m.current_revision_id))
      OR (ir.asset_id IS NOT NULL AND NOT (ir.version <=> ia.version))) AS stale`;
const materialFields = sourceFields + ', a.summary, a.state';
const reviewJoins = `LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    LEFT JOIN activity_intel_articles ia ON ia.id=ir.intel_id AND ia.scope_key=e.scope_key`;

// Never resolve an unpinned URL to today's article, even for a local monitor.
async function confirmedTexts(db, scope, eventId, assetIds) {
  if (!assetIds.length) return [];
  const [rows] = await db.query(`SELECT a.id AS assetId, a.source_url AS url, ${texts}, c.partial ${confirmed} ${archiveJoin}
    WHERE ${linked} AND a.id IN (?)`, [scope, eventId, assetIds]);
  return rows;
}

async function confirmedMaterial(db, scope, eventId, assetId, { digestOnly = false } = {}) {
  const content = digestOnly ? digests : texts;
  const [rows] = await db.query(`SELECT ${materialFields}, c.partial, ${content}, ${legacyDigest}
    ${confirmed} ${archiveJoin} ${reviewJoins} WHERE ${linked} AND a.id=?`, [scope, eventId, assetId]);
  return rows[0];
}

async function linkedSources(db, scope, eventId, { assetIds, limit, catalogOnly = false, withVersions = false } = {}) {
  if (assetIds && !assetIds.length) return [];
  const filter = assetIds ? ' AND a.id IN (?)' : '';
  const max = limit === undefined ? '' : ' LIMIT ?';
  const fields = catalogOnly ? sourceFields : materialFields;
  const [rows] = await db.query(`SELECT ${fields}${withVersions ? ', ' + versionFields : ''}
    ${confirmed} ${reviewJoins} ${withVersions ? archiveJoin : ''}
    WHERE ${linked}${filter} ORDER BY a.published_at DESC,a.id DESC${max}`,
    [scope, eventId, ...(assetIds ? [assetIds] : []), ...(limit === undefined ? [] : [limit])]);
  return rows;
}

async function visibleConfirmedSources(db, { scope, workspace }, { eventIds, assetIds, withVersions = false }) {
  const visible = visibleEvents(workspace, eventIds);
  const fields = withVersions ? materialFields + ', ' + versionFields +
    ", e.name AS eventName, DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDate" : 'a.id, a.source_url AS url';
  const [rows] = await db.query(`SELECT ${fields}, a.event_id AS eventId
    ${confirmed} JOIN (${visible.sql}) visible ON visible.id=e.id
    ${withVersions ? archiveJoin + ' ' + reviewJoins : ''}
    WHERE a.id IN (?) AND ${usableLink}`, [scope, ...visible.params, assetIds]);
  return rows;
}

module.exports = { visiblePhotos, confirmedTexts, confirmedMaterial, linkedSources, visibleConfirmedSources };
