async function listRecoveryPhotoDetails(db, ids, orgId) {
  const [rows] = await db.query(
    `SELECT p.id, p.project_id AS projectId, p.url, p.thumb_url AS thumbUrl, p.playback_url AS playbackUrl,
            p.type, p.description, p.tags, p.photographer_id AS photographerId, u.name AS photographerName,
            p.capture_time AS captureTime, p.created_at AS createdAt, p.updated_at AS updatedAt,
            p.timeline_section_id AS timelineSectionId, pts.section_time AS timelineSectionTime
       FROM photos p
       LEFT JOIN users u ON u.id = p.photographer_id
       LEFT JOIN project_timeline_sections pts ON pts.id = p.timeline_section_id AND pts.project_id = p.project_id
      WHERE p.id IN (?) AND p.organization_id = ?`, [ids, orgId]);
  return rows;
}

module.exports = { listRecoveryPhotoDetails };
