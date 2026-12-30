const { acquireJobLock } = require('./job_lock');
const { withTransaction } = require('./db_transaction');
const { configuredFeeds } = require('./activity_intel_config');
const { isRestricted } = require('./activity_web_backoff');
const { archiveLinked, signature } = require('./activity_article_archive');
const { archiveImagePlan, archiveImageResult, createArchiveCapture } = require('./activity_article_images');
const { readPublicArticle } = require('./activity_wechat_browser');
const { parseWechatEdition } = require('./activity_wechat_edition');

const HOUR = 3600000;
const MAX_ATTEMPTS = 3;
const retryDelay = attempts => attempts === 1 ? HOUR : 6 * HOUR;

// A copied archive can have a complete block list but no job and only some
// of the image bytes. The layout (inline or a COS reference) is not an inventory.
const missingImage = `EXISTS (
  SELECT 1 FROM JSON_TABLE(c.blocks, '$[*]' COLUMNS (
    kind VARCHAR(24) PATH '$.type', url TEXT PATH '$.url'
  )) AS image
  WHERE CAST(image.kind AS BINARY)='image' AND image.url IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM activity_article_archive_images p
      WHERE p.asset_id=c.asset_id AND p.image_key=SHA2(image.url,256))
)`;

// Both discovery and writes check the current approval and the original feed.
// Never promote an arbitrary URL pasted by a user to a scheduled network job.
async function findTarget(db, feeds, now, expected) {
  const clauses = [], args = [];
  for (const [scope, sources] of feeds) {
    const keys = [...sources].filter(([, feed]) => feed.kind === 'wechat').map(([key]) => key);
    if (!keys.length || (expected && expected.scope !== scope)) continue;
    clauses.push('(e.scope_key=? AND i.feed_key IN (?))');
    args.push(scope, keys);
  }
  if (!clauses.length) return;
  const filter = expected ? 'a.id=? AND h.id=? AND i.version=? AND i.id=? AND i.feed_key=?' :
    `(j.asset_id IS NULL OR j.approval_id<>h.id OR (j.state IN ('retry','blocked') AND j.next_run<=?))
      AND (c.partial=1 OR j.approval_id=h.id OR
        (JSON_CONTAINS_PATH(c.blocks,'one','$[*].text') AND ${missingImage}))`;
  args.push(...(expected ? [expected.id, expected.approvalId, expected.version, expected.intelId, expected.feedKey] : [now]));
  const [rows] = await db.query(`SELECT a.id,a.event_id AS eventId,a.title,a.source_url AS url,c.partial,
      DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,e.scope_key AS scope,
      h.id AS approvalId,i.version,i.id AS intelId,i.feed_key AS feedKey,IF(j.approval_id=h.id,j.attempts,0) AS attempts
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    JOIN activity_intel_reviews v ON v.asset_id=a.id
    JOIN activity_intel_articles i ON i.id=v.intel_id AND i.version=v.version AND i.scope_key=e.scope_key
      AND BINARY i.source_url=BINARY a.source_url AND BINARY i.title=BINARY a.title AND i.published_at=a.published_at
    JOIN activity_article_archives c ON c.asset_id=a.id
    JOIN activity_history h ON h.id=(SELECT MAX(t.id) FROM activity_history t WHERE t.event_id=e.id
      AND t.asset_id=a.id AND t.action IN ('linked','pending','excluded')) AND h.action='linked'
    LEFT JOIN activity_wechat_archive_jobs j ON j.asset_id=a.id
    WHERE a.state='linked' AND a.article_id IS NULL AND a.revision_id IS NULL AND a.channel='公众号'
      AND NOT EXISTS (SELECT 1 FROM activity_web_reviews w WHERE w.asset_id=a.id)
      AND a.source_url LIKE 'https://mp.weixin.qq.com/s%' AND (${clauses.join(' OR ')}) AND ${filter}
      AND EXISTS (SELECT 1 FROM activity_albums b WHERE b.event_id=e.id AND b.detached=0)
      AND NOT EXISTS (SELECT 1 FROM activity_albums b LEFT JOIN projects p ON p.id=b.project_id
        LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=p.id
        WHERE b.event_id=e.id AND b.detached=0 AND (p.id IS NULL OR p.restricted_to_user_id IS NOT NULL
          OR (b.section_id IS NOT NULL AND s.id IS NULL)
          OR NOT (e.scope_key <=> CONCAT(p.organization_id,':',COALESCE(p.unit_id,0)))))
    ORDER BY COALESCE(j.next_run,0),a.id LIMIT 1${expected ? ' FOR UPDATE' : ''}`, args);
  return rows[0];
}

async function record(conn, job, { state, code, delay }, now) {
  await conn.query(`INSERT INTO activity_wechat_archive_jobs(asset_id,approval_id,attempts,state,last_code,next_run)
    VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE approval_id=VALUES(approval_id),attempts=VALUES(attempts),
    state=VALUES(state),last_code=VALUES(last_code),next_run=VALUES(next_run)`,
  [job.id, job.approvalId, job.attempts, state, code, delay ? now + delay : 0]);
  return { state, code };
}

function outcome(error, attempts) {
  // The article reader supplies Retry-After in milliseconds, including on 503.
  const retryAfter = Number.isFinite(error?.retryAfter) ? Math.ceil(error.retryAfter) : 0;
  if (isRestricted(error)) return { state: 'blocked', code: 'restricted', delay: Math.max(24 * HOUR, retryAfter) };
  if (error?.permanent || [400, 404, 422].includes(error?.status) || error?.code === 'SOURCE_NOT_FOUND')
    return { state: 'review', code: 'edition_mismatch', delay: 0 };
  if (attempts >= MAX_ATTEMPTS) return { state: 'review', code: 'unavailable', delay: 0 };
  return { state: 'retry', code: 'unavailable', delay: Math.max(retryDelay(attempts), retryAfter) };
}

function imageOutcome(images, attempts) {
  if (images?.reason === 'restricted') return outcome({ code: 'SOURCE_RESTRICTED' }, attempts);
  if (images?.saved && !images.missing) return { state: 'done', code: 'complete', delay: 0 };
  if (images?.saved && images.reason === 'limit') return { state: 'done', code: 'limit', delay: 0 };
  return outcome({ permanent: !images?.retryable }, attempts);
}

function createReplenisher({ db, feeds = configuredFeeds(), read = readPublicArticle, parse = parseWechatEdition,
  download, clock = Date.now }) {
  return async (isLeader = () => true) => {
    const stopped = new AbortController();
    const active = () => {
      if (stopped.signal.aborted) return false;
      try { if (!isLeader()) stopped.abort(); }
      catch { stopped.abort(); }
      return !stopped.signal.aborted;
    };
    const assertLeader = () => {
      if (!active()) throw stopped.signal.reason;
    };
    if (!active() || !feeds.size) return;
    const lock = await acquireJobLock(db, 'activity-wechat-archive');
    if (!lock) return;
    let monitor;
    try {
      if (!active()) return;
      const now = clock();
      // Include per-approval cooldowns recorded by earlier workers.
      const [blocked] = await lock.connection.query(`SELECT 1 FROM runtime_state
        WHERE namespace='activity-wechat-archive' AND state_key='restricted' AND expires_at>?
        UNION ALL SELECT 1 FROM activity_wechat_archive_jobs
        WHERE state='blocked' AND next_run>? LIMIT 1`, [now, now]);
      if (blocked.length) return;
      const job = await findTarget(lock.connection, feeds, now);
      if (!job || !active()) return;
      const authorize = async (conn, cooldown = false) => {
        if (!cooldown && !active()) return false;
        const current = await findTarget(conn, feeds, clock(), job);
        if (!current || current.eventId !== job.eventId || current.url !== job.url ||
            current.title !== job.title || current.publishedAt !== job.publishedAt) return false;
        await lock.assertOwned();
        return cooldown || active();
      };
      const readArchive = conn => archiveLinked(conn, { scope: job.scope }, job.eventId, job.id,
        { capture: true, persist: false });
      const finish = (result, attempted) => withTransaction(db, async conn => {
        // Even a blocked job may only be updated under its original approval.
        const cooldown = result.state === 'blocked';
        if (!await authorize(conn, cooldown)) return;
        // A failed download can report the pre-request inventory even after a
        // manual retry has filled the same edition. Check under the approval lock.
        if (attempted && result.code === 'unavailable') {
          const current = await readArchive(conn);
          if (current && signature(current.blocks) === signature(attempted.blocks)) {
            const { saved, missing, pending } = archiveImagePlan(current);
            if (saved && !pending.length) result = imageOutcome({ saved, missing, reason: 'limit' }, job.attempts);
          }
          await lock.assertOwned();
        }
        const recorded = await record(conn, job, result, clock());
        if (!cooldown) assertLeader();
        return recorded;
      });
      // Pin the existing image positions before reading the publisher. A partial
      // copy with image blocks must never go through the text replacement path.
      const original = await readArchive(lock.connection);
      if (!active()) return;
      const legacy = job.partial && original;
      if (legacy) {
        if (!original.blocks.some(block => block.text?.trim()))
          return await finish({ state: 'review', code: 'edition_mismatch', delay: 0 });
        const { saved, missing, pending } = archiveImagePlan(original);
        if (!pending.length) return await finish(imageOutcome({ saved, missing, reason: 'limit' }, job.attempts));
      } else if (!job.partial) {
        const images = original && archiveImageResult(original);
        if (!images?.retryable) return await finish(imageOutcome(images, job.attempts));
      }
      if (job.attempts >= MAX_ATTEMPTS) return await finish({ state: 'review', code: 'unavailable', delay: 0 });
      // Commit one attempt before any publisher I/O. A crash during either
      // phase leaves the same bounded retry, never a second charge for images.
      job.attempts++;
      const reservation = { state: 'retry', code: 'capturing', delay: retryDelay(job.attempts) };
      if (!await finish(reservation) || !active()) return;
      await lock.assertOwned();
      if (!active()) return;
      monitor = setInterval(active, 200);
      monitor.unref();
      let result, article = original;
      try {
        const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(18000)]);
        const { html, finalUrl } = await read(job.url, { signal });
        if (!active()) return;
        const edition = parse({ url: job.url, title: job.title, publishedAt: job.publishedAt }, html);
        const feed = feeds.get(job.scope)?.get(job.feedKey);
        if (!edition || edition.partial || (finalUrl && finalUrl !== job.url) || edition.url !== job.url ||
            !feed || (feed.account && feed.account !== edition.publisher))
          throw Object.assign(Error('edition'), { permanent: true });
        article = await withTransaction(db, async conn => {
          if (!await authorize(conn)) return;
          const copy = await archiveLinked(conn, { scope: job.scope }, job.eventId, job.id,
            { capture: true, persist: !!job.partial && !legacy, approvedReport: edition });
          const expected = signature(edition.blocks);
          if (!copy || (!legacy && copy.unverified) || signature(copy.blocks) !== expected ||
              (legacy && signature(original.blocks) !== expected))
            throw Object.assign(Error('edition'), { permanent: true });
          await lock.assertOwned();
          assertLeader(); // Roll back a text upgrade on leadership loss.
          // Verification applies only to this capture. Leave the stored partial
          // flag, layout, text and every image position untouched.
          return { ...copy, unverified: false, eventId: job.eventId, approvalId: job.approvalId };
        });
        if (!article || !active()) return;
        const capture = createArchiveCapture({ wechat: true, verify: async () => edition, download,
          isActive: active, stopSignal: stopped.signal });
        const images = await capture(db, job.scope, article, authorize);
        result = imageOutcome(images, job.attempts);
      } catch (error) {
        if (error.code === 'JOB_LOCK_LOST' || error.sqlState) throw error;
        result = outcome(error, job.attempts);
      }
      if (result.state === 'blocked') {
        // Persist the queue deadline before rechecking the article. Its approval
        // may have been withdrawn or its job deleted while the request was in flight.
        await lock.assertOwned();
        await lock.connection.query(`INSERT INTO runtime_state (namespace,state_key,payload,expires_at)
          VALUES ('activity-wechat-archive','restricted',JSON_OBJECT(),?)
          ON DUPLICATE KEY UPDATE expires_at=GREATEST(expires_at,VALUES(expires_at))`, [clock() + result.delay]);
      } else if (!active()) return;
      return await finish(result, article);
    } catch (error) {
      if (!stopped.signal.aborted || error !== stopped.signal.reason) throw error;
    } finally {
      clearInterval(monitor);
      await lock.release();
    }
  };
}

module.exports = { createReplenisher };
