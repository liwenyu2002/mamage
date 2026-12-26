const { randomUUID } = require('node:crypto');
const { acquireJobLock } = require('./job_lock');
const { hash } = require('./wechat_monitor_content');
const { chinaDay } = require('./activity_candidates');
const { configuredFeeds, readServiceToken } = require('./activity_intel_config');
const { fetchPage } = require('./activity_intel_client');
const { shift, targets, refresh } = require('./activity_intel_matches');

const MINUTE = 60000, DAY = 1440 * MINUTE;
const TICK = 5 * MINUTE;
const ARCHIVE_INTERVAL = 30 * DAY;
const LOCK = 'activity-intelligence-sync';

function monthEnd(month) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
}

// Each feed has a rolling poll plus only the historical months that intersect
// actual photo/event windows. Multiple photo uploads share the same month.
function monthsFor(albums, before) {
  const months = new Set();
  for (const { from, to } of albums) {
    for (let d = from; d <= to && d < before; d = shift(monthEnd(d.slice(0, 7)), 1)) {
      months.add(d.slice(0, 7));
    }
  }
  return months;
}

function duePages(feeds, windows, albums, now) {
  const today = chinaDay(now);
  const recentStart = shift(today, -7);
  const recent = [], history = [];
  const existing = new Map(windows.map(w => [w.feedKey + w.slot, w]));
  const months = monthsFor(albums, recentStart);
  for (const [feedKey, feed] of feeds) {
    for (const slot of ['recent', ...months]) {
      const row = existing.get(feedKey + slot);
      if (row?.nextRun > now) continue;
      const live = slot === 'recent';
      let from = live ? shift(row?.completedDay || today, -7) : slot + '-01';
      let to = live ? today : monthEnd(slot);
      if (to > today) to = today;
      // Do not change filter parameters while resuming a paginated query.
      if (row?.pageCursor) { from = row.startDay; to = row.endDay; }
      (live ? recent : history).push({ feedKey, feed, slot, from, to, cursor: row?.pageCursor || null,
        failures: row?.failures || 0, nextRun: row?.nextRun || 0 });
    }
  }
  // A busy feed must not monopolize the live polling budget.
  const oldest = (a, b) => a.nextRun - b.nextRun;
  history.sort((a, b) => Number(!!b.cursor) - Number(!!a.cursor) || oldest(a, b));
  return [...recent.sort(oldest).slice(0, 4), ...history.slice(0, 1)];
}

async function saveArticles(db, scope, feedKey, items) {
  const changed = new Set();
  for (const item of items) {
    const { channel, title, url, publishedAt, summary, plainText, originalText = null } = item;
    const values = [channel, title, url, publishedAt, summary, plainText];
    const version = hash(originalText ? [...values, originalText] : values), key = [scope, feedKey, hash(url)];
    const [[old]] = await db.query(`SELECT version,DATE_FORMAT(published_at,'%Y-%m-%d') AS day
      FROM activity_intel_articles WHERE scope_key=? AND feed_key=? AND url_hash=?`, key);
    if (old?.version === version) continue;
    await db.query(`INSERT INTO activity_intel_articles
      (scope_key,feed_key,url_hash,version,channel,title,source_url,published_at,summary,plain_text,original_text)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE
      version=?, channel=?,title=?,source_url=?,published_at=?,summary=?,plain_text=?,original_text=?`,
    [...key, version, ...values, originalText, version, ...values, originalText]);
    if (old) changed.add(old.day);
    changed.add(publishedAt);
  }
  if (changed.size) {
    await db.query(`DELETE FROM activity_intel_matches WHERE scope_key=? AND
      (${[...changed].map(() => '? BETWEEN from_day AND to_day').join(' OR ')})`, [scope, ...changed]);
  }
  return changed.size;
}

async function syncPage(lock, scope, job, options) {
  const db = lock.connection;
  const { feedKey, feed, slot, from, to, cursor, failures } = job;
  const { now, interval, operationId, token, pull } = options;
  const key = [scope, feedKey, slot];
  let page;
  try {
    page = await pull({ feed, from, to, cursor, operationId, token: await token() });
  } catch (error) {
    const delay = Math.min(360, 5 * 2 ** Math.min(failures, 7)) * MINUTE;
    // A provider can expire cursors. Retry from the last successful window
    // after three failures, never advance completed_day on an error.
    await db.query(`INSERT INTO activity_intel_windows(scope_key,feed_key,slot,from_day,to_day,next_run,failures)
      VALUES (?,?,?,?,?,?,1) ON DUPLICATE KEY UPDATE
      page_cursor=IF(failures>=2,NULL,page_cursor), failures=failures+1,next_run=?`,
    [...key, from, to, now + delay, now + delay]);
    const code = /^(HTTP_[45]\d\d|TIMEOUT|REQUEST_FAILED|SERVICE_CREDENTIAL)$/.test(error?.code)
      ? error.code : 'INVALID_RESPONSE';
    return { failed: code };
  }

  await lock.assertOwned();
  const next = page.nextCursor ? now + TICK : now + (slot === 'recent' ? interval : ARCHIVE_INTERVAL);
  const completed = page.nextCursor ? null : to;
  await db.beginTransaction();
  try {
    const changes = await saveArticles(db, scope, feedKey, page.items);
    await db.query(`INSERT INTO activity_intel_windows
      (scope_key,feed_key,slot,from_day,to_day,page_cursor,completed_day,next_run) VALUES (?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE from_day=?,to_day=?,page_cursor=?,completed_day=COALESCE(?,completed_day),
        next_run=?,failures=0`,
    [...key, from, to, page.nextCursor, completed, next, from, to, page.nextCursor, completed, next]);
    await db.commit();
    return { changes, skipped: page.skipped };
  } catch (error) {
    await db.rollback().catch(() => {});
    throw error;
  }
}

async function syncScope(lock, scope, feeds, options) {
  const db = lock.connection, keys = [...feeds.keys()].sort();
  const today = chinaDay(options.now);
  let albums = await targets(db, scope, keys, today);
  // Recheck stale archive months on a new photo even if the publisher added an
  // older post after our first backfill. Coalesce within a day and persist all
  // due windows before limiting the number of upstream requests in this tick.
  const slots = monthsFor(albums.filter(a => a.changed && a.event.date), shift(today, -7));
  if (slots.size) {
    await db.query(`UPDATE activity_intel_windows SET next_run=? WHERE scope_key=? AND feed_key IN (?)
      AND slot IN (?) AND page_cursor IS NULL AND failures=0 AND completed_day IS NOT NULL
      AND next_run BETWEEN ? AND ?`, [options.now, scope, keys, [...slots], options.now, options.now + ARCHIVE_INTERVAL - DAY]);
  }
  const [windows] = await db.query(`SELECT feed_key AS feedKey,slot,page_cursor AS pageCursor,
    DATE_FORMAT(from_day,'%Y-%m-%d') AS startDay,DATE_FORMAT(to_day,'%Y-%m-%d') AS endDay,
    DATE_FORMAT(completed_day,'%Y-%m-%d') AS completedDay,next_run AS nextRun,failures
    FROM activity_intel_windows WHERE scope_key=? AND feed_key IN (?)`, [scope, keys]);
  const result = { pages: 0, failures: 0, skipped: 0, refreshed: 0 };
  let receivedChanges = false;
  for (const job of duePages(feeds, windows, albums, options.now)) {
    if (!options.active()) break;
    const page = await syncPage(lock, scope, job, options);
    if (page.failed) {
      result.failures++;
      options.logger.warn('[activity-intel] retry scheduled', scope, job.feed.kind, job.slot, page.failed);
    }
    else {
      result.pages++;
      result.skipped += page.skipped || 0;
      if (page.changes) receivedChanges = true;
    }
  }
  if (!options.active()) return result;
  if (receivedChanges) albums = await targets(db, scope, keys, today);
  // Even when the upstream has no new publications or is unavailable, process
  // new photos against cached reports. No upload requests wait for this work.
  result.refreshed = await refresh(db, scope, keys, albums);
  return result;
}

function createWorker({ pool, sources, getToken = readServiceToken, pull = fetchPage, clock = Date.now,
  isLeader = () => true, interval = 60 * MINUTE, logger = console }) {
  let timer, running, stopped = false;
  const active = () => !stopped && isLeader();
  async function run() {
    const lock = await acquireJobLock(pool, LOCK);
    if (!lock) return;
    try {
      let credential;
      const token = () => (credential ||= Promise.resolve().then(() => getToken()).catch(() => {
        throw Object.assign(Error('Service credential unavailable'), { code: 'SERVICE_CREDENTIAL' });
      }));
      const options = { now: clock(), interval, operationId: randomUUID(), active, pull, token, logger };
      const stats = {};
      for (const [scope, feeds] of sources) {
        if (!active()) break;
        stats[scope] = await syncScope(lock, scope, feeds, options);
        const result = stats[scope];
        if (result.pages || result.refreshed) logger.info('[activity-intel]', scope, result);
      }
      return stats;
    } finally { await lock.release(); }
  }
  function pump() {
    if (!active() || running || !sources.size) return;
    running = run().finally(() => { running = null; });
    return running;
  }
  function wake() {
    pump()?.catch(() => logger.error('[activity-intel] check service credential, configuration and database'));
  }
  function start() {
    if (timer || stopped || !sources.size) return;
    timer = setInterval(wake, TICK);
    timer.unref();
    wake();
  }
  async function stop() {
    stopped = true;
    clearInterval(timer);
    await running?.catch(() => {});
  }
  return { start, stop, pump };
}

let instance;
function start(isLeader) {
  if (instance || process.env.ACTIVITY_INTEL_ENABLED !== '1') return;
  const sources = configuredFeeds();
  const minutes = Number(process.env.ACTIVITY_INTEL_INTERVAL_MINUTES || 60);
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 1440) {
    console.error('[activity-intel] invalid ACTIVITY_INTEL_INTERVAL_MINUTES, disabled');
    return;
  }
  instance = createWorker({ pool: require('../db').pool, sources, isLeader, interval: minutes * MINUTE });
  instance.start();
}

module.exports = { saveArticles, createWorker, duePages, start, stop: () => instance?.stop() };
