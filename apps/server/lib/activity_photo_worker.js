const archiveStorage = require('./activity_archive_storage');
const { withTransaction } = require('./db_transaction');
const { hash } = require('./wechat_monitor_content');
const { configuredReports } = require('./activity_reports');
const { articles } = require('./activity_assets');
const { archivedImage } = require('./queries/activity_assets');
const { createArticlePhotoLookup, matchArticlePhotos } = require('./activity_article_photos');
const { preparedStore } = require('./activity_photo_lookup');
const { createRelatedAlbums } = require('./activity_related_albums');

const RELATED_CHECKS = 8;
const START = { projectId: 0, assetId: 0 };
const INTERVAL = 5 * 60_000;
const PAGE = 32;

// No person is impersonated. Only native, unrestricted albums and confirmed
// links are candidates. The ordinary visibility checks still run on delivery.
async function targets(db, after) {
  const [rows] = await db.query(`SELECT p.id AS projectId, p.organization_id AS orgId, p.unit_id AS unitId
    FROM projects p WHERE p.id>? AND p.restricted_to_user_id IS NULL
    AND EXISTS (SELECT 1 FROM activity_albums b JOIN activity_events e ON e.id=b.event_id
      JOIN activity_assets a ON a.event_id=e.id AND a.state='linked'
      WHERE b.project_id=p.id AND b.detached=0
        AND e.scope_key=CONCAT(p.organization_id,':',COALESCE(p.unit_id,0)))
    ORDER BY p.id LIMIT ?`, [after, PAGE]);
  return rows;
}

function createWorker({ db, isLeader = () => true, matcher = matchArticlePhotos, matchRelatedPhotos, reports = configuredReports(), replenish }) {
  const prepared = preparedStore(db);
  const lookup = createArticlePhotoLookup({ db, matcher, prepared });
  const readArchived = (scope, url, signal, assetId) => archivedImage(db, scope, assetId, hash(url), signal);
  const related = createRelatedAlbums({ pool: db, readImage: readArchived, match: matchRelatedPhotos });
  let after = START;
  let timer, running, stopped = false;
  const active = () => !stopped && isLeader();
  const warn = error => console.warn('[activity-photo-worker]', error.code || error.name);

  async function runSweep() {
    if (active() && archiveStorage.enabled()) await archiveStorage.offloadEditions(db, active).catch(warn);
    if (active() && replenish) await replenish(active).catch(warn);
    // Keep only IDs from the existing pass. A hot album or a failing article
    // must not monopolize the one comparison batch allowed per sweep.
    const remaining = [], first = [];
    let cursor = 0;
    while (active()) {
      const page = await targets(db, cursor);
      for (const { projectId, orgId, unitId } of page) {
        if (!active()) return;
        cursor = projectId;
        const workspace = { enabled: unitId != null, role: 'viewer', orgId, unitId, userId: null };
        const scope = `${orgId}:${unitId || 0}`;
        const ctx = { scope, workspace, reports: reports.get(scope) };
        try {
          await lookup.prepare({ scope, projectId }, withPhotos => withTransaction(db, async conn => {
            const input = await articles(conn, ctx, projectId, withPhotos);
            // One extra ID distinguishes a full final group from a page with more work.
            function collect(group, minId) {
              if (!unitId || group.length > RELATED_CHECKS) return;
              const ids = input.articles.filter(a => !a.unavailable && a.id > minId)
                .map(a => a.id).sort((a, b) => a - b);
              for (const assetId of ids.slice(0, RELATED_CHECKS + 1 - group.length)) {
                group.push({ projectId, assetId, orgId, unitId, reports: ctx.reports });
              }
            }
            if (projectId >= after.projectId) collect(remaining, projectId === after.projectId ? after.assetId : 0);
            // The tail may have disappeared since the last sweep. Keep a bounded fallback.
            if (projectId <= after.projectId && !remaining.length) collect(first, 0);
            return { ...input, readArchived };
          }));
        } catch (error) {
          if (error.status !== 404 && error.code !== 'MATCH_BUSY') warn(error);
        }
      }
      if (page.length < PAGE) break;
    }
    if (active()) await prepared.pruneExpired(128).catch(warn);
    const candidates = remaining.length ? remaining : first;
    for (const candidate of candidates.slice(0, RELATED_CHECKS)) {
      if (!active()) return;
      after = candidate === candidates.at(-1)
        ? START : { projectId: candidate.projectId, assetId: candidate.assetId };
      try {
        if (await related.prepare(candidate, active)) return;
      } catch (error) { warn(error); }
    }
  }
  function sweep() {
    if (stopped) return running || Promise.resolve();
    running ??= runSweep().finally(() => { running = null; });
    return running;
  }
  function wake() {
    if (stopped || running) return;
    sweep().catch(warn);
  }
  return {
    sweep,
    start(leader = isLeader) {
      if (timer || (stopped && running)) return;
      isLeader = leader;
      stopped = false;
      timer = setInterval(wake, INTERVAL);
      timer.unref();
      wake();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
      await running?.catch(() => {});
    },
  };
}

let instance;
function start(isLeader = () => true) {
  if (!instance) {
    const db = require('../db').pool;
    const enabled = !process.env.MAMAGE_DEV_SOCKET && process.env.ACTIVITY_INTEL_ENABLED === '1' &&
      process.env.ACTIVITY_WECHAT_ARCHIVE_ENABLED === '1';
    const replenish = enabled ? require('./activity_wechat_worker').createReplenisher({ db }) : null;
    instance = createWorker({ db, replenish });
  }
  instance.start(isLeader);
}

module.exports = { createWorker, start, stop: () => instance?.stop() };
