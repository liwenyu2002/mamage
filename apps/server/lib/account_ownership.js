// 017 may not be installed yet. Keep this fallback local to statements that
// reference only news_publications.
async function publicationQuery(db, sql, params) {
  try {
    const [result] = await db.query(sql, params);
    return result;
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return null;
    throw error;
  }
}

async function countNewsPublications(db, userId) {
  const rows = await publicationQuery(db, 'SELECT COUNT(*) AS n FROM news_publications WHERE created_by = ?', [userId]);
  return Number(rows?.[0]?.n ?? 0);
}

const publicationConflict = () => Object.assign(new Error('两个账号的个人已发稿库中有相同稿件或原文链接，请先核对后再合并'),
  { code: 'NEWS_PUBLICATION_MERGE_CONFLICT', status: 409 });

async function publicationMergeBlock(db, from, to) {
  // Only personal rows change unique-key scope. Probe each unique index separately.
  const matches = column => `EXISTS (SELECT 1 FROM news_publications dst
    WHERE dst.organization_id = src.organization_id AND dst.unit_scope_id = 0
      AND dst.personal_scope_id = ? AND dst.${column} = src.${column})`;
  const orgId = Number(from.organization_id) === Number(to.organization_id) ? to.organization_id : null;
  const rows = await publicationQuery(db, `SELECT src.organization_id FROM news_publications src
    WHERE src.created_by = ? AND (NOT (src.organization_id <=> ?)
      OR (src.unit_id IS NULL AND (${matches('content_hash')}
        OR (src.url_hash IS NOT NULL AND ${matches('url_hash')}))))
    LIMIT 1`, [from.id, orgId, to.id, to.id]);
  if (!rows?.length) return null;
  if (Number(rows[0].organization_id) !== Number(orgId)) {
    return Object.assign(new Error('来源账号有跨组织的已发稿件，不能合并'),
      { code: 'NEWS_PUBLICATION_SCOPE_CONFLICT', status: 409 });
  }
  return publicationConflict();
}

// Account merges preserve the author's rights. The administrative cutover
// uses transferNewsOwnership separately and must never inherit these rights.
async function mergeNewsPublications(conn, from, to) {
  try {
    const result = await publicationQuery(conn,
      'UPDATE news_publications SET created_by = ? WHERE organization_id = ? AND created_by = ?',
      [to.id, to.organization_id, from.id]);
    return result?.affectedRows || 0;
  } catch (error) {
    // A concurrent insert can still collide after the preview.
    if (error.code === 'ER_DUP_ENTRY') throw publicationConflict();
    throw error;
  }
}

async function transferNewsOwnership(conn, { sourceId, targetId, organizationId }) {
  // Move a receipt only if its job and its entire scope still agree. The
  // surviving account's receipt or legacy reservation keeps priority.
  const [receipts] = await conn.query(`
    UPDATE ai_news_job_receipts source
    JOIN ai_jobs job ON job.id = source.job_id AND job.user_id = source.user_id
      AND job.organization_id = source.organization_id AND job.unit_id <=> source.unit_id
    LEFT JOIN ai_news_job_receipts target ON target.user_id = ?
      AND target.operation = source.operation AND target.request_key = source.request_key
    LEFT JOIN ai_jobs legacy ON source.operation = 'generate' AND legacy.user_id = ?
      AND legacy.client_request_id = source.request_key AND legacy.batch_id IS NULL
      AND (CASE WHEN JSON_VALID(legacy.options) THEN JSON_EXTRACT(legacy.options, '$.purpose') END) IS NULL
    SET source.user_id = ?
    WHERE source.user_id = ? AND source.organization_id = ? AND target.user_id IS NULL AND legacy.id IS NULL`,
  [targetId, targetId, targetId, sourceId, organizationId]);

  // History and child jobs retain their IDs. A colliding request key remains
  // bound to the surviving account's original batch.
  const [batches] = await conn.query(`
    UPDATE ai_job_batches source
    LEFT JOIN ai_job_batches target ON target.user_id = ? AND target.client_request_id = source.client_request_id
    SET source.client_request_id = CASE
      WHEN target.id IS NOT NULL OR source.organization_id IS NULL OR NOT (source.organization_id <=> ?)
      THEN NULL ELSE source.client_request_id END,
      source.user_id = ?
    WHERE source.user_id = ?`, [targetId, organizationId, targetId, sourceId]);
  const [jobs] = await conn.query('UPDATE ai_jobs SET user_id = ? WHERE user_id = ?', [targetId, sourceId]);
  return {
    'ai_news_job_receipts.user_id': receipts.affectedRows,
    'ai_job_batches.user_id': batches.affectedRows,
    'ai_jobs.user_id': jobs.affectedRows,
  };
}

async function deleteUserNewsReceipts(conn, userIds) {
  await conn.query('DELETE FROM ai_news_job_receipts WHERE user_id IN (?)', [userIds]);
}

module.exports = { countNewsPublications, publicationMergeBlock, mergeNewsPublications, transferNewsOwnership, deleteUserNewsReceipts };
