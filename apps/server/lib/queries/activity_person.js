const { projectListScope } = require('../workspace_access');
const { PROTECTED_FEEDBACK_KINDS_SQL } = require('../face_result_policy');
const { mediaTypeWhere } = require('./photos');

async function canViewPhotos(db, workspace) {
  const [rows] = await db.query(`SELECT 1 FROM users u
    JOIN role_permissions rp ON rp.role=u.role AND rp.permission='photos.view'
    WHERE u.id=? AND u.organization_id=? LIMIT 1`, [workspace.userId, workspace.orgId]);
  return rows.length > 0;
}

async function eventAlbums(db, { workspace, scope }, personId, limit) {
  const visible = projectListScope(workspace, 'pr');
  // A confirmed face can also be an automatic assignment. Require the current
  // human decision (including copies), then count each photo in one section.
  const [rows] = await db.query(`WITH visible_projects AS (
      SELECT pr.id, pr.name FROM projects pr WHERE pr.organization_id=? AND ${visible.sql}
    ), evidence AS (
      SELECT p.project_id, p.timeline_section_id, COUNT(DISTINCT p.id) AS photoCount
      FROM face_persons fp
      JOIN photo_faces pf ON pf.person_id=fp.id AND pf.organization_id=fp.organization_id
      JOIN face_identity_feedback f ON f.face_id=pf.id AND f.person_id=fp.id
        AND f.photo_id=pf.photo_id AND f.organization_id=pf.organization_id
      JOIN photos p ON p.id=pf.photo_id AND p.organization_id=pf.organization_id
      JOIN visible_projects vp ON vp.id=p.project_id
      WHERE fp.id=? AND fp.organization_id=? AND fp.status='active' AND fp.merged_into IS NULL
        AND pf.status='confirmed' AND f.sample_kind IN ${PROTECTED_FEEDBACK_KINDS_SQL}
        AND (pf.project_id IS NULL OR pf.project_id=p.project_id)
        AND p.unit_id <=> ? AND ${mediaTypeWhere('image')}
      GROUP BY p.project_id, p.timeline_section_id
    )
    SELECT e.id AS eventId, e.name, DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDate,
      pr.id AS projectId, pr.name AS title, b.section_id AS sectionId, s.name AS sectionName,
      SUM(ev.photoCount) AS photoCount
    FROM evidence ev
    JOIN activity_albums b ON b.project_id=ev.project_id AND b.detached=0
    JOIN activity_events e ON e.id=b.event_id AND e.scope_key=?
    JOIN visible_projects pr ON pr.id=b.project_id
    LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=b.project_id
    WHERE (b.section_id IS NULL OR s.id=ev.timeline_section_id)
      -- Check every live binding, including albums with no matching photos.
      AND NOT EXISTS (
        SELECT 1 FROM activity_albums other
        LEFT JOIN visible_projects allowed ON allowed.id=other.project_id
        WHERE other.event_id=e.id AND other.detached=0 AND allowed.id IS NULL
      )
    GROUP BY e.id, e.name, e.event_date, pr.id, pr.name, b.section_id, s.name
    ORDER BY e.event_date DESC, e.id DESC, pr.id LIMIT ?`,
  [workspace.orgId, ...visible.params, personId, workspace.orgId, workspace.unitId, scope, limit]);
  return rows;
}

// Only the pinned revision in this workspace can validate a monitor article.
async function linkedReports(db, scope, eventIds, perEvent) {
  const [rows] = await db.query(`WITH ranked AS (
      SELECT a.event_id AS eventId, a.id,
        ROW_NUMBER() OVER (PARTITION BY a.event_id ORDER BY a.published_at DESC, a.id DESC) AS positionNo
      FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
      LEFT JOIN wechat_monitor_articles m ON m.id=a.article_id AND m.scope_key=e.scope_key
      LEFT JOIN wechat_monitor_revisions r ON r.article_id=m.id AND r.id=a.revision_id
      WHERE e.scope_key=? AND e.id IN (?) AND a.state='linked'
        AND ((a.article_id IS NULL AND a.revision_id IS NULL) OR r.id IS NOT NULL)
    )
    SELECT ranked.eventId, a.id, a.title, a.source_url AS url, a.channel,
      DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt
    FROM ranked JOIN activity_assets a ON a.id=ranked.id
    WHERE ranked.positionNo<=? ORDER BY ranked.eventId, ranked.positionNo`, [scope, eventIds, perEvent]);
  return rows;
}

module.exports = { canViewPhotos, eventAlbums, linkedReports };
