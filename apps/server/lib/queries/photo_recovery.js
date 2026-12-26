async function listRecoveryPhotoDetails(db, ids, orgId) {
  const [rows] = await db.query(
    `SELECT p.id, p.project_id AS projectId, p.url, p.thumb_url AS thumbUrl, p.playback_url AS playbackUrl,
            p.type, p.description, p.tags, p.photographer_id AS photographerId, u.name AS photographerName,
            p.capture_time AS captureTime, p.created_at AS createdAt, p.updated_at AS updatedAt,
            p.timeline_section_id AS timelineSectionId, pts.section_time AS timelineSectionTime
       FROM photos p
       LEFT JOIN projects pr ON pr.id = p.project_id AND pr.organization_id <=> p.organization_id AND pr.unit_id <=> p.unit_id
       LEFT JOIN users u ON u.id = p.photographer_id AND u.organization_id <=> p.organization_id
       LEFT JOIN project_timeline_sections pts ON pts.id = p.timeline_section_id AND pts.project_id = p.project_id
      WHERE p.id IN (?) AND p.organization_id = ? AND (p.project_id IS NULL OR pr.id IS NOT NULL)`, [ids, orgId]);
  return rows;
}

module.exports = { listRecoveryPhotoDetails };
