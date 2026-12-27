const { acquireJobLock } = require('./job_lock');
const { withTransaction } = require('./db_transaction');
const { configuredFeeds } = require('./activity_intel_config');
const { isRestricted } = require('./activity_web_backoff');
const { archiveLinked, signature } = require('./activity_article_archive');
const { createArchiveCapture } = require('./activity_article_images');
const { readPublicArticle } = require('./activity_wechat_browser');
const { parseWechatEdition } = require('./activity_wechat_edition');

const HOUR = 3600000;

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
  const filter = expected ? 'a.id=? AND h.id=? AND i.version=? AND i.id=?' :
    `(j.asset_id IS NULL OR j.approval_id<>h.id OR (j.state IN ('retry','blocked') AND j.next_run<=?))
      AND (c.partial=1 OR j.asset_id IS NOT NULL)`;
  args.push(...(expected ? [expected.id, expected.approvalId, expected.version, expected.intelId] : [now]));
  const [rows] = await db.query(`SELECT a.id,a.event_id AS eventId,a.title,a.source_url AS url,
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
    WHERE a.state='linked' AND a.article_id IS NULL AND a.channel='公众号'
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

async function record(conn, job, [state, code, delay], now) {
  await conn.query(`INSERT INTO activity_wechat_archive_jobs(asset_id,approval_id,attempts,state,last_code,next_run)
    VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE approval_id=VALUES(approval_id),attempts=VALUES(attempts),
    state=VALUES(state),last_code=VALUES(last_code),next_run=VALUES(next_run)`,
  [job.id, job.approvalId, job.attempts + 1, state, code, delay ? now + delay : 0]);
  return { state, code };
}

function outcome(error, attempts) {
  if (isRestricted(error)) return ['blocked', 'restricted', 24 * HOUR];
  if (error?.permanent || [400, 404, 422].includes(error?.status) || error?.code === 'SOURCE_NOT_FOUND')
    return ['review', 'edition_mismatch', 0];
  return attempts < 3 ? ['retry', 'unavailable', attempts === 1 ? HOUR : 6 * HOUR] : ['review', 'unavailable', 0];
}

function createReplenisher({ db, feeds = configuredFeeds(), read = readPublicArticle, parse = parseWechatEdition,
  download, clock = Date.now }) {
  return async (active = () => true) => {
    if (!active() || !feeds.size) return;
    const lock = await acquireJobLock(db, 'activity-wechat-archive');
    if (!lock) return;
    try {
      const now = clock();
      const [blocked] = await lock.connection.query(`SELECT 1 FROM activity_wechat_archive_jobs
        WHERE state='blocked' AND next_run>? LIMIT 1`, [now]);
      if (blocked.length) return;
      const job = await findTarget(lock.connection, feeds, now);
      if (!job || !active()) return;
      const authorize = async conn => {
        await lock.assertOwned();
        return active() && !!await findTarget(conn, feeds, clock(), job);
      };
      const attempts = job.attempts + 1;
      let result;
      try {
        const { html, finalUrl } = await read(job.url, { signal: AbortSignal.timeout(18000) });
        if (!active()) return;
        const edition = parse({ url: job.url, title: job.title, publishedAt: job.publishedAt }, html);
        const feed = feeds.get(job.scope)?.get(job.feedKey);
        if (!edition || edition.partial || (finalUrl && finalUrl !== job.url) || edition.url !== job.url ||
            !feed || (feed.account && feed.account !== edition.publisher))
          throw Object.assign(Error('edition'), { permanent: true });
        const article = await withTransaction(db, async conn => {
          if (!await authorize(conn)) return;
          const copy = await archiveLinked(conn, { scope: job.scope }, job.eventId, job.id,
            { capture: true, approvedReport: edition });
          if (!copy || copy.unverified || signature(edition.blocks) !== signature(copy.blocks))
            throw Object.assign(Error('edition'), { permanent: true });
          // If the process exits after committing the text but before saving
          // the image bytes, the now-complete text still has a scheduled retry.
          await record(conn, job, ['retry', 'capturing', HOUR], clock());
          return { ...copy, eventId: job.eventId, approvalId: job.approvalId };
        });
        if (!article || !active()) return;
        const capture = createArchiveCapture({ verify: async () => edition, download });
        const images = await capture(db, job.scope, article, authorize);
        if (images.saved && !images.missing) result = ['done', 'complete', 0];
        else if (images.saved && images.reason === 'limit') result = ['done', 'limit', 0];
        else result = outcome({ permanent: !images.retryable }, attempts);
      } catch (error) {
        if (error.code === 'JOB_LOCK_LOST' || error.sqlState) throw error;
        result = outcome(error, attempts);
      }
      return await withTransaction(db, async conn => {
        if (!await authorize(conn)) return;
        return record(conn, job, result, clock());
      });
    } finally { await lock.release(); }
  };
}

module.exports = { createReplenisher };
