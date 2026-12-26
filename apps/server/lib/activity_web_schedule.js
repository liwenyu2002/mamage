const { createHash } = require('node:crypto');
const { acquireJobLock } = require('./job_lock');

const HOUR = 3600000, DAY = 24 * HOUR, WEEK = 7 * DAY;
const LOCK = 'activity-web-search';

// A new report briefly raises the rate by its own clock. Only album creation
// can qualify for the fastest tier. Repeated matches must not move lastNovelAt.
function cadence(age, sinceNovel) {
  if (age <= 2 * DAY) return 2 * HOUR;
  if (age <= 7 * DAY || sinceNovel <= 2 * DAY) return 6 * HOUR;
  if (age <= 30 * DAY || sinceNovel <= 7 * DAY) return DAY;
  if (age <= 90 * DAY || sinceNovel <= 30 * DAY) return 3 * DAY;
  return WEEK;
}

function nextPoll({ now, createdAt, lastNovelAt = 0, failures = 0, seed = '' }) {
  const sinceNovel = lastNovelAt > 0 && lastNovelAt <= now ? now - lastNovelAt : Infinity;
  const base = cadence(now - createdAt, sinceNovel);
  // Double the current interval from the first failure. Seven doublings
  // already saturate even the two-hour tier.
  const delay = Math.min(WEEK, base * 2 ** Math.min(7, Math.max(0, failures)));
  // Spread even the capped retries across a window instead of clipping to one instant.
  const offset = createHash('sha256').update(seed).digest().readUInt32BE(0) / 0x100000000;
  const low = delay * 0.9, high = Math.min(WEEK, delay * 1.1);
  return now + Math.round(low + offset * (high - low));
}

function createScheduler({ pool, isLeader = () => true, runBatch, intervalMs = 300000, logger = console }) {
  // Node reduces out-of-range timer delays to 1 ms.
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 0x7fffffff) {
    throw new RangeError('Invalid activity web scheduler intervalMs');
  }
  let timer, running, stopped = false;
  const active = () => !stopped && isLeader();

  async function run() {
    const lock = await acquireJobLock(pool, LOCK);
    if (!lock) return;
    try {
      if (!active()) return;
      // The session lock covers the batch without opening a transaction.
      return await runBatch({ db: lock.connection, active });
    } finally {
      await lock.release();
    }
  }

  function pump() {
    if (running || !active()) return;
    running = run().finally(() => { running = null; });
    return running;
  }

  async function wake() {
    try { await pump(); }
    catch { logger.error('[activity-web] scheduled batch failed'); }
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(wake, intervalMs);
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

module.exports = { nextPoll, createScheduler };
