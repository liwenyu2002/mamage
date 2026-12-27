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

module.exports = { transferNewsOwnership, deleteUserNewsReceipts };
