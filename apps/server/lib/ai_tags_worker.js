const { getMediaKind, isImageUrl } = require('./editor_shared/mediaKind.mjs');
const { withTransaction } = require('./db_transaction');
const { getVisionProvider, analyze, analyzePhoto, analyzeDescriptions, headRequest } = require('../ai_function/ai_for_tags/ai_for_tags');
const { pool, buildInternalMediaUrl } = require('../db');
const { analyzeVideo } = require('./video_analysis');
const { probeVideo } = require('./video_render');
const { resolveVideoAnalysisInput } = require('./video_semantic_source');
const { coordinator, distributed } = require('./distributed_runtime');
const { planFailure, taskError, errorDetails } = require('./background_task_failure');
const { automaticDescriptionUpdate, automaticTagUpdate } = require('./photo_editorial_metadata');

const CONCURRENCY = 1; // 串行处理，避免并发调用耗尽本地视觉模型
const MAX_RETRIES = Math.max(0, Math.min(3, Number(process.env.AI_TAGS_MAX_RETRIES || 1)));
const RETRY_DELAY_MS = Math.max(1000, Math.min(120000, Number(process.env.AI_TAGS_RETRY_DELAY_MS || 15000)));
let queue = [];
let lowPriorityQueue = [];
let running = 0;
const queuedIds = new Set(); // 队列中 + 处理中的 photo id，防重复入队（上传路径与启动恢复可能同时命中）
let stopping = false;
const retryTimers = new Set();

async function readPhotoMedia(photoId) {
  const [[row]] = await pool.query('SELECT id,url,thumb_url,type,playback_url FROM photos WHERE id=?', [photoId]);
  return row;
}

function unchangedMedia(row) {
  return {
    sql: 'id = ? AND BINARY url <=> BINARY ? AND BINARY thumb_url <=> BINARY ? AND type <=> ? AND BINARY playback_url <=> BINARY ?',
    params: [row.id, row.url, row.thumb_url, row.type, row.playback_url],
  };
}

async function updatePhotoAiStatus(photoId, status, options = {}) {
  if (!photoId || !status) return;
  const errorMessage = options.error ? String(options.error).slice(0, 255) : null;
  try {
    if (status === 'running') {
      await pool.query(
        `UPDATE photos
         SET ai_status = 'running',
             ai_error = NULL,
             ai_started_at = COALESCE(ai_started_at, NOW()),
             ai_finished_at = NULL
         WHERE id = ?`,
        [photoId]
      );
      return;
    }
    if (status === 'done') {
      await pool.query(
        `UPDATE photos
         SET ai_status = 'done',
             ai_error = NULL,
             ai_finished_at = NOW()
         WHERE id = ?`,
        [photoId]
      );
      return;
    }
    if (status === 'pending') {
      await pool.query(
        `UPDATE photos
         SET ai_status = 'pending',
             ai_error = ?,
             ai_started_at = NULL,
             ai_finished_at = NULL
         WHERE id = ?`,
        [errorMessage, photoId]
      );
      return;
    }
    await pool.query(
      `UPDATE photos
       SET ai_status = ?,
           ai_error = ?,
           ai_finished_at = NOW()
       WHERE id = ?`,
      [status, errorMessage, photoId]
    );
  } catch (err) {
    if (err && (err.code === 'ER_BAD_FIELD_ERROR' || String(err.message || '').includes('Unknown column'))) {
      return;
    }
    console.warn('[ai_tags_worker] update ai status failed:', photoId, status, err && err.message ? err.message : err);
  }
}

function isRetryableAiError(err) {
  const code = String((err && err.code) || '').toUpperCase();
  const message = String((err && err.message) || err || '').toLowerCase();
  if (['AI_GENERATION_EMPTY', 'AI_REQUEST_TIMEOUT', 'AI_REQUEST_ABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(code)) return true;
  if (/deadline exceeded|request timeout|socket timeout|response aborted|socket hang up|connection reset|connection refused/.test(message)) return true;
  const status = Number(err && err.statusCode);
  return Number.isFinite(status) && status >= 500 && status < 600;
}

async function scheduleRetry(item, err) {
  const currentAttempt = Math.max(0, Number(item && item.attempt) || 0);
  if (!item || !item.id || currentAttempt >= MAX_RETRIES || !(isRetryableAiError(err) || ['AI_SOURCE_CHANGED', 'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK'].includes(err?.code))) return false;

  const nextAttempt = currentAttempt + 1;
  const message = String((err && err.message) || err || 'temporary AI failure').slice(0, 180);
  await updatePhotoAiStatus(item.id, 'pending', { error: `temporary failure; retry ${nextAttempt}/${MAX_RETRIES}: ${message}` });
  if (distributed()) throw err;
  const retryItem = { ...item, attempt: nextAttempt };
  if (stopping) return true;
  const timer = setTimeout(() => { retryTimers.delete(timer); enqueue(retryItem); }, RETRY_DELAY_MS);
  retryTimers.add(timer);
  if (typeof timer.unref === 'function') timer.unref();
  console.warn(`[ai_tags_worker] retry scheduled for photo ${item.id}: ${nextAttempt}/${MAX_RETRIES}`);
  return true;
}

function isModelRequestFailure(err) {
  return String(err?.code || '').startsWith('HUB_') || isRetryableAiError(err) || /http [45]\d\d/i.test(String((err && err.message) || ''));
}

function normalizeVideoSemanticTags(analysis) {
  const candidates = [
    ...((analysis && analysis.global && analysis.global.tags) || []),
    ...((analysis && analysis.segments) || []).flatMap((segment) => Array.isArray(segment && segment.tags) ? segment.tags : []),
  ];
  return Array.from(new Set(candidates
    .map((tag) => String(tag || '').trim())
    .filter((tag) => tag && tag.length <= 32))).slice(0, 12);
}

async function persistVideoSemantic(conn, photoId, analysis) {
  try {
    await conn.query(
      `INSERT INTO photo_video_semantics (photo_id, analysis_json, updated_at)
       VALUES (?, ?, NOW())
       ON DUPLICATE KEY UPDATE analysis_json = VALUES(analysis_json), updated_at = NOW()`,
      [photoId, JSON.stringify(analysis)]
    );
  } catch (error) {
    if (distributed() || error.code !== 'ER_NO_SUCH_TABLE') throw error;
    console.warn('[ai_tags_worker] video timeline table missing on legacy installation:', photoId);
  }
}

async function processVideoSemantic(item, row) {
  const input = await resolveVideoAnalysisInput(row);
  const metadata = await probeVideo(input);
  if (!metadata || !metadata.duration) throw new Error('无法识别视频时长');
  const analysis = await analyzeVideo(input, metadata.duration, {
    hasAudio: metadata.hasAudio,
    onProgress: ({ phase, completed, total, transcript }) => {
      if (phase === 'visual') console.log(`[ai_tags_worker] video ${item.id} temporal segment ${completed + 1}/${total}`);
      if (phase === 'transcript' && completed === 0) console.log(`[ai_tags_worker] video ${item.id} local speech-to-text started`);
      if (phase === 'transcript' && completed === total) console.log(`[ai_tags_worker] video ${item.id} local speech-to-text ${transcript && transcript.status ? transcript.status : 'finished'}`);
    },
  });
  const description = analysis && analysis.global && (analysis.global.description || analysis.global.summary)
    ? String(analysis.global.description || analysis.global.summary).slice(0, 2000)
    : null;
  const tags = normalizeVideoSemanticTags(analysis);
  const caption = automaticDescriptionUpdate(description);
  const tagUpdate = automaticTagUpdate(tags.length ? JSON.stringify(tags) : null);
  const target = unchangedMedia(row);
  await withTransaction(pool, async conn => {
    const [updated] = await conn.query(
      `UPDATE photos
       SET ${caption.sql},
           ${tagUpdate.sql},
           ai_status = 'done',
           ai_error = NULL,
           ai_finished_at = NOW()
       WHERE ${target.sql}`,
      [...caption.params, ...tagUpdate.params, ...target.params]
    );
    if (!updated.affectedRows) throw taskError('AI_SOURCE_CHANGED', {stage:'persist'});
    await persistVideoSemantic(conn, item.id, analysis);
  });
  console.log('[ai_tags_worker] full-duration video semantic analysis completed', item.id, {
    duration: analysis && analysis.coverage && analysis.coverage.duration,
    segments: analysis && analysis.coverage && analysis.coverage.segmentCount,
    visualSegments: analysis && analysis.coverage && analysis.coverage.visualSegments,
    status: analysis && analysis.semanticStatus,
  });
}

async function _processOne(item) {
  if (!item || !item.id) return;
  if (distributed() && !item.force) {
    const [rows] = await pool.query('SELECT ai_status FROM photos WHERE id = ?', [item.id]);
    if (!rows.length || rows[0].ai_status === 'done') return;
  }

  try {
    await updatePhotoAiStatus(item.id, 'running');

    // AI 选片 2.0：优先用原图做分析（缩略图上测锐度不可靠）。
    // 视频单独走整段时间线语义理解，绝不能复用封面帧分析。
    // 不依赖调用方传原图路径——自己查库，调用方只需给 id。
    const mediaRow = await readPhotoMedia(item.id);
    if (!mediaRow) return;
    const queuedVideo = item.isVideo || getMediaKind(item) === 'video';
    if (getMediaKind(mediaRow) === 'video' || (queuedVideo && !isImageUrl(mediaRow.url || mediaRow.thumb_url))) {
      await processVideoSemantic(item, mediaRow);
      return;
    }

    if (getVisionProvider() === 'off') {
      await updatePhotoAiStatus(item.id, 'skipped');
      return;
    }
    const thumbRel = mediaRow.thumb_url || mediaRow.url || item.relPath;
    const analysisRel = mediaRow.url || mediaRow.thumb_url || item.originalRel || thumbRel;
    const imageUrl = analysisRel ? buildInternalMediaUrl(analysisRel) : null;
    const thumbUrl = thumbRel ? buildInternalMediaUrl(thumbRel) : null;

    if (!imageUrl) {
      console.warn('[ai_tags_worker] no imageUrl for', item.id);
      await updatePhotoAiStatus(item.id, 'failed', { error: 'image url missing' });
      if (distributed()) throw taskError('IMAGE_SOURCE_MISSING', { stage: 'source' });
      return;
    }

    // 先做 HEAD 检查
    let head = null, headError;
    try {
      head = await headRequest(imageUrl);
    } catch (he) {
      headError = he;
    }

    const contentType = head && head.headers ? (head.headers['content-type'] || head.headers['Content-Type']) : null;
    if (!head || !contentType || !String(contentType).toLowerCase().startsWith('image')) {
      if (distributed()) throw taskError(head?.statusCode === 200 ? 'IMAGE_SOURCE_INVALID' : 'IMAGE_SOURCE_UNAVAILABLE', {
        stage: 'source', cause: headError, ...(head ? { httpStatus: head.statusCode } : {}),
      });
      await updatePhotoAiStatus(item.id, 'failed', { error: `image inaccessible ${head && head.statusCode ? head.statusCode : ''}`.trim() });
      return;
    }

    // 调用分析函数：评分管线失败时回退旧打标管线（缩略图），标签能力不随评分挂掉
    let result = null;
    try {
      result = await analyzePhoto(imageUrl);
    } catch (scoreErr) {
      console.warn('[ai_tags_worker] analyzePhoto failed:', item.id, JSON.stringify(errorDetails(scoreErr)));
      // 本地模型超时/断连时，旧管线仍会调用同一模型；直接重试即可，避免一张图连续
      // 占用两次超时窗口而卡住后续队列。
      if (isModelRequestFailure(scoreErr)) throw scoreErr;
      try {
        result = await analyze(thumbUrl || imageUrl);
      } catch (aiErr) {
      console.error('[ai_tags_worker] analyze failed:', item.id, JSON.stringify(errorDetails(aiErr)));
      throw aiErr;
      }
    }

    if (distributed() && result?.descriptionReviewError) throw result.descriptionReviewError;
    const description = result?.description?.trim() || null;
    const detailedDescription = result?.detailedDescription?.trim() || null;
    const tags = Array.isArray(result?.tags) && result.tags.length ? JSON.stringify(result.tags) : null;
    const caption = automaticDescriptionUpdate(description);
    const tagUpdate = automaticTagUpdate(tags);
    const aiScore = Number.isFinite(result?.score) ? Math.max(0, Math.min(100, Math.round(result.score))) : null;
    const aiQuality = result?.quality ? JSON.stringify(result.quality) : null;
    const hasOcr = typeof result?.ocrText === 'string';

    if (!description && !detailedDescription && !tags && aiScore === null && !aiQuality && !(hasOcr && result.ocrText.trim())) {
      throw taskError('AI_GENERATION_EMPTY', {stage:'generate', reason:'empty'});
    }

    const target = unchangedMedia(mediaRow);
    try {
      const [updated] = await pool.query(
        `UPDATE photos
         SET ${caption.sql},
             detailed_description = ?,
             ${tagUpdate.sql},
             ai_score = COALESCE(?, ai_score),
             ai_quality = COALESCE(?, ai_quality),
             ${hasOcr ? 'ocr_text = ?,' : ''}
             ai_status = 'done',
             ai_error = NULL,
             ai_finished_at = NOW()
         WHERE ${target.sql}`,
        [...caption.params, detailedDescription, ...tagUpdate.params, aiScore, aiQuality, ...(hasOcr ? [result.ocrText || null] : []), ...target.params]
      );
      if (!updated.affectedRows) throw taskError('AI_SOURCE_CHANGED', {stage:'persist'});
      console.log('[ai_tags_worker] updated photo', item.id, aiScore !== null ? `score=${aiScore}` : '(no score)');
      if (process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED === '1') {
        try { await require('./search_visual_worker').enqueuePhoto(item.id); }
        catch { console.warn('[ai_tags_worker] person observation enqueue unavailable:', item.id); }
      }
    } catch (dbErr) {
      if (dbErr.code === 'AI_SOURCE_CHANGED') throw dbErr;
      if (distributed()) throw taskError('AI_PERSIST_FAILED', { stage: 'persist', cause: dbErr });
      // A missing new column must not silently discard the detailed result.
      if (dbErr?.code === 'ER_BAD_FIELD_ERROR' && /detailed_description|description_source|tags_source/i.test(String(dbErr.message))) throw dbErr;
      if (dbErr && (dbErr.code === 'ER_BAD_FIELD_ERROR' || String(dbErr.message || '').includes('Unknown column'))) {
        try {
          const [updated] = await pool.query(
            `UPDATE photos SET ${caption.sql}, ${tagUpdate.sql}, ai_status = 'done', ai_error = NULL, ai_finished_at = NOW()
             WHERE ${target.sql}`,
            [...caption.params, ...tagUpdate.params, ...target.params]
          );
          if (!updated.affectedRows) throw taskError('AI_SOURCE_CHANGED', {stage:'persist'});
          console.warn('[ai_tags_worker] updated photo', item.id, 'WITHOUT ai_score/ai_quality — run migration 20260711_001_ai_quality.sql');
        } catch (fallbackErr) {
          if (fallbackErr.code === 'AI_SOURCE_CHANGED') throw fallbackErr;
          console.error('[ai_tags_worker] DB update failed for', item.id, fallbackErr && fallbackErr.message ? fallbackErr.message : fallbackErr);
        }
      } else {
        await updatePhotoAiStatus(item.id, 'failed', { error: dbErr && dbErr.message ? dbErr.message : dbErr });
        console.error('[ai_tags_worker] DB update failed for', item.id, dbErr && dbErr.message ? dbErr.message : dbErr);
      }
    }
  } catch (err) {
    if (distributed()) {
      const plan = planFailure(err, { kind: 'semantic', attempt: (Number(item.attempt) || 0) + 1, random: () => 0 });
      await updatePhotoAiStatus(item.id, plan.status === 'queued' ? 'pending' : 'failed', {
        error: `${plan.diagnostic.stage}:${plan.diagnostic.code}${plan.diagnostic.causeCode ? ':' + plan.diagnostic.causeCode : ''}`,
      });
      throw err;
    }
    try {
      if (await scheduleRetry(item, err)) return;
    } catch (retryErr) {
      if (distributed()) throw retryErr;
      console.error('[ai_tags_worker] schedule retry failed for', item.id, retryErr && retryErr.stack ? retryErr.stack : retryErr);
    }
    await updatePhotoAiStatus(item.id, 'failed', { error: err && err.message ? err.message : err });
    console.error('[ai_tags_worker] analyze failed for', item.id, err && err.stack ? err.stack : err);
  }
}

function _drain() {
  if (stopping || running >= CONCURRENCY) return;
  // 正常照片任务永远压过全程视频语义任务；视频只利用空闲窗口，不能拖慢新上传照片。
  const item = queue.shift() || lowPriorityQueue.shift();
  if (!item) return;
  running++;
  _processOne(item)
    .catch((e) => console.error('[ai_tags_worker] worker error', e && e.stack ? e.stack : e))
    .finally(() => {
      running--;
      queuedIds.delete(String(item.id));
      // 下一个
      setImmediate(_drain);
    });
}

function enqueue(item, { connection } = {}) {
  if (!item || !item.id) return;
  const lowPriority = item.priority === 'low' || item.isVideo || getMediaKind(item) === 'video';
  if (distributed()) return coordinator.enqueue('semantic', item.id, item, { connection, priority: lowPriority ? 100 : 0 });
  if (stopping) return;
  const key = String(item.id);
  if (queuedIds.has(key)) return; // 已在队列/处理中，跳过
  queuedIds.add(key);
  (lowPriority ? lowPriorityQueue : queue).push(item);
  setImmediate(_drain);
}

function queueLength() {
  return queue.length + lowPriorityQueue.length + running;
}

// 启动恢复：队列纯内存，进程重启会把 ai_status 留在 pending/running 且永不重试。
// 服务启动后扫描这类孤儿重新入队（串行消费，不会挤爆本地 Ollama）。
async function requeueStuckPhotos({ limit = 200 } = {}) {
  if (stopping) return 0;
  try {
    // 只捞"陈旧"孤儿：10 分钟内新建/开始的记录可能正被上传路径或
    // backfill 脚本（独立进程）处理，抢走会导致同一张照片双份分析
    const [rows] = await pool.query(
      `SELECT id, thumb_url AS thumbRel, url, type, playback_url
       FROM photos
      WHERE (
           COALESCE(type, '') <> 'video'
           OR (url IS NOT NULL AND url <> '') OR NULLIF(TRIM(playback_url), '') IS NOT NULL
         )
         AND (
           (ai_status = 'running' AND (ai_started_at IS NULL OR ai_started_at < NOW() - INTERVAL 10 MINUTE))
           OR (ai_status = 'pending' AND created_at < NOW() - INTERVAL 10 MINUTE)
         )
       ORDER BY COALESCE(ai_started_at, created_at) ASC, id ASC
       LIMIT ?`,
      [Math.max(1, Math.min(2000, Number(limit) || 200))]
    );
    for (const row of rows || []) {
      const isVideo = getMediaKind(row) === 'video';
      await enqueue({ id: row.id, relPath: row.thumbRel || row.url, isVideo, priority: isVideo ? 'low' : 'normal' });
    }
    if (rows && rows.length) {
      console.log(`[ai_tags_worker] requeued ${rows.length} stuck media item(s) after restart`);
    }
    return rows ? rows.length : 0;
  } catch (err) {
    console.warn('[ai_tags_worker] requeueStuckPhotos failed:', err && err.message ? err.message : err);
    return 0;
  }
}

async function stop() {
  stopping = true;
  for (const timer of retryTimers) clearTimeout(timer);
  retryTimers.clear();
  await require('./runtime_lifecycle').waitForIdle(() => running === 0);
}

module.exports = { enqueue, queueLength, requeueStuckPhotos, stop };
coordinator.register('semantic', 'vision', (item, meta) => _processOne({ ...item, attempt: meta.attempt - 1 }));
coordinator.register('photo-description', 'vision', async item => {
  const row = await readPhotoMedia(item.photoId);
  if (!row || getMediaKind(row) === 'video') return;
  const source = row.thumb_url || row.url;
  if (!source) throw new Error('DESCRIPTION_SOURCE_MISSING');
  const result = await analyzeDescriptions(buildInternalMediaUrl(source));
  const caption = automaticDescriptionUpdate(result.description);
  const target = unchangedMedia(row);
  await pool.query(`UPDATE photos SET ${caption.sql},detailed_description=? WHERE ${target.sql}`,
    [...caption.params, result.detailedDescription, ...target.params]);
});

// 确保用于记录 AI 错误的表存在（若不存在则创建）
// eslint-disable-next-line no-unused-vars -- 预留：AI 失败表初始化，供迁移脚本复用
async function ensureAiErrorTable() {
  // 表结构：id, photo_id, error_message, error_code, request_id, raw_response, created_at
  const createSql = `
    CREATE TABLE IF NOT EXISTS photo_ai_errors (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      photo_id BIGINT NOT NULL,
      error_message TEXT,
      error_code VARCHAR(255),
      request_id VARCHAR(255),
      raw_response LONGTEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX (photo_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `;

  try {
    await pool.query(createSql);
  } catch (e) {
    console.error('[ai_tags_worker] ensureAiErrorTable failed', e && e.message ? e.message : e);
  }
}
