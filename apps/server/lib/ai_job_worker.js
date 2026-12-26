const { pool } = require('../db');
const { generateFromPrompt, getNewsGenerationAvailability, NEWS_CHANNEL_UNAVAILABLE_MESSAGE,
  WECHAT_PHOTO_EVIDENCE_MESSAGE } = require('../ai_function/ai_for_news/ai_for_news');
const { getTemplateByKey } = require('./channel_templates');
const { acquire, release, recordTokens } = require('./ai_quota');
const { acquireJobLock } = require('./job_lock');
const { addJobTokens, startNewsDispatch, failNewsJob } = require('./queries/ai_news');
const { assertJobActivitySources, ACTIVITY_SOURCE_UNAVAILABLE } = require('./news_activity_evidence');
const running = new Set();
let started = false;
let pumping = false;
let ticker;
let stopping = false;
const OUTCOME_UNKNOWN = 'MODEL_OUTCOME_UNKNOWN';
const outcomeUnknown = '上次模型调用结果未确认。任务已停止，请联系管理员核对用量。';
const rejectedOutput = new Set([
  '模型返回的渠道稿件格式异常，请重试。',
  '模型未返回有效正文，请重试',
  '模型未返回有效内容，请重试',
  '模型输出格式异常（可能被截断），请重试或降低目标字数',
  '模型调用失败（稿件输出被截断，请减少目标字数或配图数量后重试），请稍后重试',
]);

async function processJob(jobId, heldLock = null) {
  const lock = heldLock || await acquireJobLock(pool, `ai-news:${jobId}`);
  if (!lock) return null;
  const db = lock.connection;
  let dispatched = false;
  let withdrawnDuringCall;
  try {
    const [rows] = await db.query('SELECT * FROM ai_jobs WHERE id = ?', [jobId]);
    if (!rows || rows.length === 0) return;
    const job = rows[0];
    if (!['pending', 'running'].includes(job.status)) return null;
    const [saved] = await db.query('SELECT * FROM ai_results WHERE job_id = ? ORDER BY id DESC LIMIT 1', [jobId]);
    if (saved.length) {
      const { readJsonColumn } = require('./json_column');
      await assertJobActivitySources(db, job, readJsonColumn(job.options, {}));
      await lock.assertOwned();
      await db.query('UPDATE ai_jobs SET status = ?, error = NULL, failure_code = NULL, finished_at = NOW() WHERE id = ?', ['succeeded', jobId]);
      return { ...saved[0], placeholders: typeof saved[0].placeholders === 'string'
        ? JSON.parse(saved[0].placeholders || '[]') : (saved[0].placeholders || []) };
    }

    if (job.status === 'running' || job.dispatch_started_at) {
      await lock.assertOwned();
      await failNewsJob(db, jobId, OUTCOME_UNKNOWN, outcomeUnknown);
      return null;
    }

    // call AI — accept options stored as JSON string or already-parsed object
    let options = {};
    try {
      if (!job.options) options = {};
      else if (typeof job.options === 'string') options = JSON.parse(job.options);
      else options = job.options; // already parsed object
    } catch (e) {
      // fallback to empty options
      options = {};
    }

    // 按渠道矩阵生成的 job 会带 channel_key；旧的单渠道路径（POST /generate 默认路径）没有这一列，
    // options 里也就不带 channelTemplate，generateFromPrompt 内部自动回退到 LEGACY_SYSTEM_PROMPT。
    if (job.channel_key) {
      const template = await getTemplateByKey(job.channel_key);
      if (!template) throw new Error(NEWS_CHANNEL_UNAVAILABLE_MESSAGE);
      options = { ...options, channelTemplate: template };
    }

    let usageRecorded = false;
    const recordUsage = async tokens => {
      const orgId = job.organization_id;
      await lock.assertOwned();
      await db.beginTransaction();
      try {
        await addJobTokens(db, jobId, tokens);
        await recordTokens(orgId, tokens, db);
        await db.commit();
        usageRecorded = true;
      } catch (error) {
        await db.rollback().catch(() => null);
        throw error;
      }
      // The adapter acknowledges each metered reply before it may retry a malformed response.
      try { await assertJobActivitySources(db, job, options); }
      catch (error) {
        if (error.code === ACTIVITY_SOURCE_UNAVAILABLE) withdrawnDuringCall = error;
        throw error;
      }
    };

    // Recheck after the global model wait so a withdrawal during that wait takes effect.
    await acquire();
    let result;
    try {
      try {
        await assertJobActivitySources(db, job, options);
      } catch (error) {
        if (error.code === ACTIVITY_SOURCE_UNAVAILABLE) throw error;
        console.warn('[ai_job_worker] activity source check failed', jobId, error.code || error.name);
        throw new Error('暂时无法核验活动报道，请稍后重试。');
      }
      if (options.requiresWechatPhotoEvidence) {
        throw Object.assign(new Error(WECHAT_PHOTO_EVIDENCE_MESSAGE),
          { code: ACTIVITY_SOURCE_UNAVAILABLE });
      }
      if (!options.purpose || options.purpose === 'paragraph-rewrite') {
        const availability = getNewsGenerationAvailability();
        if (!availability.generationAvailable) throw new Error(availability.reason);
      }
      await lock.assertOwned();
      // Commit the dispatch boundary before crossing into the provider. A replacement
      // worker can recover a result, but cannot assume a running call is safe to repeat.
      if (!await startNewsDispatch(db, jobId)) return null;
      dispatched = true;
      result = options.purpose === 'wechat-layout'
        ? await require('./wechat_layout').generateLayout({ options })
        : options.purpose === 'wechat-revision' ? await require('./news_revision').generateRevision({ options })
        : options.purpose === 'wechat-content-template' ? await require('./wechat_content_template').generateContentTemplate({ options })
        : await generateFromPrompt({ prompt: job.prompt_text, options, onUsage: recordUsage });
      if (!options.purpose && Array.isArray(options.newsPlainTextEmoji)) {
        require('./news_plain_text').cleanGeneratedDraft(result, options.newsPlainTextEmoji);
      }
      if (!options.purpose && job.channel_key === 'wechat_article') {
        const { omitReviewPlaceholders, prepareReviewPlaceholders } = require('./wechat_content_template');
        if (options.reviewCredits === false || options.contentTemplate?.reviewCredits === false) {
          result.markdown = omitReviewPlaceholders(result.markdown);
          if (!result.markdown.trim()) throw new Error('模型未返回有效正文，请重试');
          if (typeof result.html === 'string') result.html = result.markdown.replace(/\n/g, '<br/>');
        } else if (options.contentTemplate?.reviewCredits) {
          const prepared = prepareReviewPlaceholders(result.markdown, options.contentTemplate);
          result.markdown = prepared.markdown;
          if (prepared.reviewNotes.length) result.extra = { ...(result.extra || {}),
            reviewNotes: [...(Array.isArray(result.extra?.reviewNotes) ? result.extra.reviewNotes : []), ...prepared.reviewNotes] };
        }
      }
      if (options.purpose === 'paragraph-rewrite') {
        result.markdown = require('./news_paragraphs').validateParagraphRewrite(result.markdown, options.rewrite || {});
        result.title = ''; result.subtitle = ''; result.placeholders = [];
      }
    } finally {
      release();
    }

    if (!usageRecorded && result.tokens) await recordUsage(result.tokens);
    await assertJobActivitySources(db, job, options);
    await lock.assertOwned();
    await db.beginTransaction();
    await db.query(
      `INSERT INTO ai_results (job_id, title, subtitle, markdown, html, placeholders, extra, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        jobId,
        result.title,
        result.subtitle,
        result.markdown,
        result.html,
        JSON.stringify(result.placeholders || []),
        result.extra ? JSON.stringify(result.extra) : null,
      ]
    );

    await db.query('UPDATE ai_jobs SET status = ?, finished_at = NOW(), cost_estimate = ? WHERE id = ?',
      ['succeeded', result.cost || 0, jobId]);
    await db.commit();

    console.log('[ai_job_worker] job succeeded', jobId);
    return result;
  } catch (error) {
    const e = withdrawnDuringCall || error;
    await db.rollback().catch(() => null);
    console.error('[ai_job_worker] job failed', jobId, e && e.stack ? e.stack : e);
    const sourceBlocked = e?.code === ACTIVITY_SOURCE_UNAVAILABLE;
    const ambiguous = dispatched && !sourceBlocked && !rejectedOutput.has(e?.message);
    try {
      await lock.assertOwned();
      await failNewsJob(db, jobId, sourceBlocked ? ACTIVITY_SOURCE_UNAVAILABLE : ambiguous ? OUTCOME_UNKNOWN : null,
        ambiguous ? outcomeUnknown : String(e?.message || e));
    } catch (ee) {}
    if (ambiguous) throw Object.assign(new Error(outcomeUnknown, { cause: e }), { code: OUTCOME_UNKNOWN });
    throw e;
  } finally { await lock.release(); }
}

async function pump() {
  if (pumping || stopping) return;
  pumping = true;
  try {
    const limit = Math.max(1, Math.min(8, Number(process.env.AI_TEXT_CONCURRENCY) || 2));
    const [jobs] = await pool.query("SELECT id FROM ai_jobs WHERE status IN ('pending', 'running') ORDER BY id LIMIT 100");
    for (const job of jobs) {
      if (stopping) break;
      if (running.size >= limit) break;
      if (running.has(job.id)) continue;
      const lock = await acquireJobLock(pool, `ai-news:${job.id}`);
      if (!lock) continue;
      running.add(job.id);
      processJob(job.id, lock).catch(error => console.error('[ai_job_worker] process failed', job.id, error.message))
        .finally(() => { running.delete(job.id); wake(); });
    }
  } finally { pumping = false; }
}

function wake() {
  if (require('./distributed_runtime').distributed() && !require('./distributed_runtime').coordinator.isLeader()) return;
  setImmediate(() => pump().catch(error => console.error('[ai_job_worker] recovery failed', error.message)));
}

function start() {
  if (require('./distributed_runtime').distributed() && !require('./distributed_runtime').coordinator.isLeader()) return;
  if (started || stopping) return;
  started = true;
  ticker = setInterval(wake, 5000);
  ticker.unref?.();
  wake();
}

async function enqueueJob() {
  start();
  wake();
}

// run job synchronously (for sync=true)
async function runJobNow(jobId) {
  return processJob(jobId);
}

async function stop() {
  stopping = true;
  clearInterval(ticker);
  await require('./runtime_lifecycle').waitForIdle(() => !pumping && running.size === 0);
}

module.exports = { enqueueJob, runJobNow, processJob, start, pump, stop, OUTCOME_UNKNOWN };
