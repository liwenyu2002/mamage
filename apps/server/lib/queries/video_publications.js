const scope = 'p.user_id = ? AND p.org_id <=> ? AND p.unit_id <=> CAST(? AS UNSIGNED)';
const owner = ({ userId, orgId, unitId }) => [userId, orgId, unitId];
const publicationFields = 'd.platform, d.revision, d.draft_json, d.updated_at';

async function listProjectPublications(db, { projectId, ...access }) {
  const [rows] = await db.query(
    `SELECT ${publicationFields} FROM video_projects p
       LEFT JOIN video_publications d ON d.project_id = p.id AND d.render_job_id = 0
      WHERE p.id = CAST(? AS UNSIGNED) AND ${scope} ORDER BY d.platform`,
    [projectId, ...owner(access)]);
  return rows.length ? rows.filter(row => row.platform !== null) : null;
}

async function listRenderPublications(db, { jobId, ...access }) {
  const [rows] = await db.query(
    `SELECT ${publicationFields}, CAST(j.project_id AS CHAR) AS project_id, j.output_path, j.output_url
       FROM video_render_jobs j
       JOIN video_projects p ON p.id = j.project_id AND p.user_id = j.user_id
       LEFT JOIN video_publications d ON d.project_id = p.id AND d.render_job_id = j.id
      WHERE j.id = CAST(? AS UNSIGNED) AND ${scope} AND j.status = 'completed'
        AND (NULLIF(TRIM(j.output_path), '') IS NOT NULL OR NULLIF(TRIM(j.output_url), '') IS NOT NULL)
      ORDER BY d.platform`,
    [jobId, ...owner(access)]);
  if (!rows.length) return null;
  const { project_id, output_path, output_url } = rows[0];
  return { render: { project_id, output_path, output_url }, publications: rows.filter(row => row.platform !== null) };
}

async function lockOwnedProject(db, { projectId, ...access }) {
  const [rows] = await db.query(
    `SELECT 1 FROM video_projects p WHERE p.id = CAST(? AS UNSIGNED) AND ${scope} FOR UPDATE`,
    [projectId, ...owner(access)]);
  return rows.length > 0;
}

async function readCurrentPublication(db, projectId, platform) {
  const [rows] = await db.query(
    `SELECT ${publicationFields} FROM video_publications d
      WHERE d.project_id = CAST(? AS UNSIGNED) AND d.render_job_id = 0 AND d.platform = ? FOR UPDATE`,
    [projectId, platform]);
  return rows[0] ?? null;
}

async function createCurrentPublication(db, { projectId, platform, draftJson }) {
  await db.query(
    'INSERT INTO video_publications (project_id, render_job_id, platform, revision, draft_json) VALUES (CAST(? AS UNSIGNED), 0, ?, 1, ?)',
    [projectId, platform, draftJson]);
}

async function updateCurrentPublication(db, { projectId, platform, revision, draftJson }) {
  await db.query(
    `UPDATE video_publications SET revision = ?, draft_json = ?
      WHERE project_id = CAST(? AS UNSIGNED) AND render_job_id = 0 AND platform = ?`,
    [revision, draftJson, projectId, platform]);
}

async function insertPublicationSnapshots(db, { projectId, jobId, fingerprint, revisions }) {
  const selections = Object.entries(revisions);
  const [result] = await db.query(
    `INSERT INTO video_publications (project_id, render_job_id, platform, revision, draft_json, updated_at)
      SELECT d.project_id, j.id, d.platform, d.revision, d.draft_json, d.updated_at
        FROM video_publications d JOIN video_render_jobs j ON j.id = CAST(? AS UNSIGNED) AND j.project_id = d.project_id
       WHERE d.project_id = CAST(? AS UNSIGNED) AND d.render_job_id = 0
         AND (${selections.map(() => '(BINARY d.platform = ? AND d.revision = ?)').join(' OR ')})
         AND BINARY CASE WHEN JSON_VALID(d.draft_json)
           THEN JSON_EXTRACT(d.draft_json, '$.reviewedCut.fingerprint') END = BINARY JSON_QUOTE(?)`,
    [jobId, projectId, ...selections.flat(), fingerprint]);
  return result.affectedRows;
}

module.exports = { listProjectPublications, listRenderPublications, lockOwnedProject, readCurrentPublication,
  createCurrentPublication, updateCurrentPublication, insertPublicationSnapshots };
