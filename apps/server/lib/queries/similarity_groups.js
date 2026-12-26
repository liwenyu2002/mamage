async function listProjectPhotoEmbeddings(db, { projectId, modelName, orgId, scoped, unitId, photographerId }) {
  const projectUnitId = scoped ? Number(unitId) || null : null;
  const unitFilter = scoped ? (projectUnitId ? 'AND p.unit_id = ?' : 'AND p.unit_id IS NULL') : '';
  const ownPhotosOnly = photographerId !== null;
  const [rows] = await db.query(
    `SELECT p.id AS photo_id, e.embedding
     FROM ai_image_embeddings e
     JOIN photos p ON e.photo_id = p.id
     WHERE p.project_id = ? AND e.model_name = ? AND p.organization_id <=> ?
       ${unitFilter}
       ${ownPhotosOnly ? 'AND p.photographer_id = ?' : ''}`,
    [projectId, modelName, orgId, ...(projectUnitId ? [projectUnitId] : []), ...(ownPhotosOnly ? [photographerId] : [])]
  );
  return rows || [];
}

async function isLegacyProjectInOrganization(db, { projectId, orgId }) {
  const [rows] = await db.query(
    'SELECT unit_id FROM projects WHERE id = ? AND organization_id = ? LIMIT 1', [projectId, orgId]
  );
  const project = rows?.[0];
  return Boolean(project && !project.unit_id);
}

module.exports = { listProjectPhotoEmbeddings, isLegacyProjectInOrganization };
