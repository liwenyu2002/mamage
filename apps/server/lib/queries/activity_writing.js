const { photoOwnerFilter } = require('../access_policy');
const { projectListScope } = require('../workspace_access');
const { mediaTypeWhere } = require('./photos');

async function visiblePhotos(db, workspace, ids) {
  const projects = projectListScope(workspace, 'pr');
  const owner = photoOwnerFilter(workspace, 'p');
  const [rows] = await db.query(`SELECT p.id AS photoId, p.project_id AS projectId, p.timeline_section_id AS sectionId
    FROM photos p JOIN projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id
    WHERE p.id IN (?) AND p.organization_id=? AND p.unit_id <=> ?
      AND ${projects.sql} ${owner.sql} AND ${mediaTypeWhere('image')}`,
  [ids, workspace.orgId, workspace.unitId, ...projects.params, ...owner.params]);
  return rows;
}

// Never resolve an unpinned URL to today's article, even for a local monitor.
async function confirmedText(db, scope, eventId, assetId) {
  const [rows] = await db.query(`SELECT c.plain_text AS archiveText, c.partial, r.plain_text AS revisionText
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    LEFT JOIN activity_article_archives c ON c.asset_id=a.id
    LEFT JOIN wechat_monitor_articles m ON m.id=a.article_id AND m.scope_key=e.scope_key
    LEFT JOIN wechat_monitor_revisions r ON r.article_id=m.id AND r.id=a.revision_id
    WHERE e.scope_key=? AND e.id=? AND a.id=? AND a.state='linked'
      AND (a.article_id IS NULL OR r.id IS NOT NULL)`, [scope, eventId, assetId]);
  return rows[0];
}

module.exports = { visiblePhotos, confirmedText };
