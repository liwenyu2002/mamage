const { createHash } = require('node:crypto');
const { withTransaction } = require('./db_transaction');
const jobs = require('./queries/ai_news');

const sameId = (left, right) => String(left ?? '') === String(right ?? '');
const pending = jobId => ({ jobId, status: 'pending' });

function createEditorAiSubmission({ pool, checkAndReserveQuota, enqueueJob }) {
  return async function submit({ userId, unitId, organizationId, projectId = null, clientRequestId, prompt, options }) {
    const { purpose, inputFingerprint, organizationScope } = options;
    const receipt = {
      userId, unitId, organizationId: organizationId ?? 0, operation: 'editor',
      // ai_jobs historically compares this ASCII request ID case-insensitively.
      requestKey: clientRequestId.toLowerCase(),
      requestHash: createHash('sha256').update(JSON.stringify([purpose, inputFingerprint, String(projectId ?? '')])).digest('hex'),
    };
    function replay(row) {
      return sameId(row.organization_id, receipt.organizationId) && sameId(row.unit_id, unitId) &&
        row.request_hash === receipt.requestHash ? pending(row.job_id) : null;
    }

    const saved = await jobs.findNewsJobReceipt(pool, receipt);
    if (saved) return replay(saved);
    const legacy = await jobs.findJobByClientRequestId(pool, { userId, clientRequestId });
    if (legacy) {
      const previous = typeof legacy.options === 'string' ? JSON.parse(legacy.options) : legacy.options;
      const sameOrg = organizationScope === undefined
        ? sameId(legacy.organization_id, organizationId)
        : previous?.organizationScope === organizationScope &&
          (legacy.organization_id == null || sameId(legacy.organization_id, organizationId));
      return previous?.purpose === purpose && previous.inputFingerprint === inputFingerprint && sameOrg &&
        sameId(legacy.unit_id, unitId) && sameId(legacy.project_id, projectId) ? pending(legacy.id) : null;
    }

    let jobId;
    try {
      jobId = await withTransaction(pool, async conn => {
        const job = await jobs.insertJob(conn, { userId, projectId, unitId, organizationId, prompt, options, clientRequestId });
        await jobs.insertNewsJobReceipt(conn, { ...receipt, jobId: job.insertId });
        await checkAndReserveQuota(organizationId, 1, conn);
        return job.insertId;
      });
    } catch (error) {
      // The unique receipt decides concurrent requests across API processes.
      if (error.code === 'ER_DUP_ENTRY') {
        const winner = await jobs.findNewsJobReceipt(pool, receipt);
        if (winner) return replay(winner);
      }
      throw error;
    }
    try { await enqueueJob(jobId); }
    catch (error) { console.error('[editor.ai] committed job wake failed', purpose, error.code || error.name); }
    return pending(jobId);
  };
}

module.exports = { createEditorAiSubmission };
