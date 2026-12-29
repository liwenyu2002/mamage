const { createHash } = require('node:crypto');
const { acquireJobLock } = require('./job_lock');
const { chinaDay } = require('./activity_candidates');

const HOUR = 3600000, DAY = 24 * HOUR, WEEK = 7 * DAY;
const MIN_POLL_MS = 12 * HOUR;
const LOCK = 'activity-web-search';

// Keep the persisted attempt flags readable across worker versions.
const ATTEMPT_PENDING = 8, NO_QUERY = 16;
const storedFailure = job => job.noQuery ? NO_QUERY : job.failures;
const pendingFailure = job => ATTEMPT_PENDING + job.failures;

function pollState(row, fingerprint, now) {
  const inherited = !row.fingerprint && fingerprint === row.baseFingerprint;
  const same = fingerprint === row.fingerprint;
  const sameBase = fingerprint === row.baseFingerprint;
  // A failed retry while detached advances the deadline without advancing last_success.
  const laterBaseRetry = same && Number(row.baseSuccess) === Number(row.lastSuccess) &&
    row.baseFailures > 0 && row.baseFailures < ATTEMPT_PENDING && Number(row.baseNext) > Number(row.nextRun);
  const baseNewer = sameBase && (inherited || laterBaseRetry || Number(row.baseSuccess) > Number(row.lastSuccess));
  const flags = Number(baseNewer ? row.baseFailures : same ? row.failures : 0);
  const lastSuccess = Number(baseNewer ? row.baseSuccess : same ? row.lastSuccess : 0);
  const lastNovelAt = Math.max(Number(sameBase ? row.baseNovel : 0), Number(same ? row.lastNovelAt : 0));
  const nextRun = Number(baseNewer ? row.baseNext : row.nextRun) || 0;
  const lastPhoto = baseNewer ? row.basePhoto : row.lastPhoto;
  const approvalAt = Number(row.approvalAt) || 0;
  const noQuery = flags === NO_QUERY;
  // A skipped first poll has a photo cursor but no success. More photos can enable date search.
  const photoChanged = (lastSuccess > 0 || noQuery) && Boolean(row.photoChanged);
  const baseReserved = sameBase && Number(row.baseFailures) % NO_QUERY >= ATTEMPT_PENDING && row.baseNext > now;
  const boundReserved = same && Number(row.failures) % NO_QUERY >= ATTEMPT_PENDING && row.nextRun > now;
  const available = (!lastSuccess || lastSuccess <= now - MIN_POLL_MS) && !baseReserved && !boundReserved;
  const dueWithoutApproval = nextRun <= now || (!flags && photoChanged) || (noQuery && photoChanged);
  const approvalOnly = !dueWithoutApproval && !flags && approvalAt > lastSuccess;
  const due = available && (dueWithoutApproval || approvalOnly);
  return { inherited, due, nextRun, approvalAt, photoChanged, lastPhoto, noQuery, lastSuccess, lastNovelAt, approvalOnly,
    localDue: Boolean(row.localDue), lastVisualAt: Number(row.lastVisualAt) || 0,
    lastVisualPhoto: Number(row.lastVisualPhoto) || 0, pollFingerprint: row.fingerprint || (inherited ? fingerprint : null),
    round: Number(baseNewer ? row.baseRound : same ? row.roundNo : 0), failures: flags % ATTEMPT_PENDING };
}

function recentPublication(day, lastSuccess, now) {
  return Boolean(day && lastSuccess && day >= chinaDay(lastSuccess) && day <= chinaDay(now));
}

// A new report briefly raises the rate by its own clock. Repeated matches
// must not move lastNovelAt.
function cadence(age, sinceNovel) {
  if (age <= WEEK || sinceNovel <= 2 * DAY) return MIN_POLL_MS;
  if (age <= 30 * DAY || sinceNovel <= 7 * DAY) return DAY;
  if (age <= 90 * DAY || sinceNovel <= 30 * DAY) return 3 * DAY;
  return WEEK;
}

function nextPoll({ now, createdAt, lastNovelAt = 0, failures = 0, seed = '' }) {
  const sinceNovel = lastNovelAt > 0 && lastNovelAt <= now ? now - lastNovelAt : Infinity;
  const base = cadence(now - createdAt, sinceNovel);
  // Double the current interval from the first failure, up to a week.
  const delay = Math.min(WEEK, base * 2 ** Math.min(7, Math.max(0, failures)));
  if (delay === MIN_POLL_MS) return now + delay;
  // Spread slower polls and retries, even when the backoff reaches the cap.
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

module.exports = { MIN_POLL_MS, ATTEMPT_PENDING, NO_QUERY, storedFailure, pendingFailure,
  pollState, recentPublication, nextPoll, createScheduler };
