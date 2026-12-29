const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: flush } = require('node:timers/promises');
const { acquireJobLock } = require('../lib/job_lock');
const { nextPoll, pollState, createScheduler } = require('../lib/activity_web_schedule');

const HOUR = 3600000, DAY = 24 * HOUR, WEEK = 7 * DAY;
const createdAt = Date.UTC(2026, 0, 1);

function delay(age, options = {}) {
  const now = createdAt + age;
  const next = nextPoll({ now, createdAt, lastNovelAt: 0, failures: 0, seed: 'album-1', ...options });
  assert.ok(Number.isSafeInteger(next));
  return next - now;
}

function near(actual, expected) {
  assert.ok(actual >= expected * 0.9 && actual <= Math.min(WEEK, expected * 1.1),
    'expected about ' + expected / HOUR + 'h, got ' + actual / HOUR + 'h');
}

test('successful polls stay exactly 12 hours apart through the first week', () => {
  for (const age of [0, 2 * DAY, 2 * DAY + 1, WEEK]) {
    for (const seed of ['', 'album-1', 'album-2']) {
      assert.equal(delay(age, { seed }), 12 * HOUR);
    }
  }
});

test('polling slows after the first week, including tier boundaries', () => {
  for (const [age, interval] of [
    [WEEK + 1, DAY], [30 * DAY, DAY], [30 * DAY + 1, 3 * DAY], [90 * DAY, 3 * DAY],
    [90 * DAY + 1, WEEK], [365 * DAY, WEEK],
  ]) near(delay(age), interval);
});

test('one new report revives an old album temporarily without slowing a new album', () => {
  const age = 120 * DAY, lastNovelAt = createdAt + age;
  near(delay(age), WEEK);
  assert.equal(delay(age, { lastNovelAt }), 12 * HOUR);
  assert.equal(delay(age + 2 * DAY, { lastNovelAt }), 12 * HOUR);
  for (const [elapsed, interval] of [
    [2 * DAY + 1, DAY], [WEEK, DAY], [WEEK + 1, 3 * DAY], [30 * DAY, 3 * DAY], [30 * DAY + 1, WEEK],
  ]) {
    near(delay(age + elapsed, { lastNovelAt }), interval);
  }
  assert.equal(delay(WEEK, { lastNovelAt: createdAt + DAY }), 12 * HOUR);
  near(delay(age, { lastNovelAt: lastNovelAt + DAY }), WEEK);
});

test('failures double the current interval from the first failure and never accelerate old albums', () => {
  for (let failures = 1; failures <= 7; failures++) {
    near(delay(DAY, { failures }), Math.min(WEEK, 12 * HOUR * 2 ** failures));
  }
  near(delay(120 * DAY, { failures: 1 }), WEEK);
  near(delay(120 * DAY, { lastNovelAt: createdAt + 119 * DAY, failures: 2 }), 2 * DAY);
  assert.equal(delay(DAY, { failures: 0 }), 12 * HOUR);
});

test('reattaching a matching event keeps a later whole-album retry even before the first success', () => {
  const firstRetry = createdAt + DAY, secondRetry = firstRetry + 2 * DAY;
  const row = {
    fingerprint: 'album', lastSuccess: 0, lastNovelAt: 0, roundNo: 0, failures: 1, nextRun: firstRetry,
    baseFingerprint: 'album', baseSuccess: 0, baseNovel: 0, baseRound: 0, baseFailures: 2, baseNext: secondRetry,
  };
  assert.equal(pollState(row, 'album', secondRetry - 1).due, false);
  const retry = pollState(row, 'album', secondRetry);
  assert.equal(retry.due, true);
  assert.equal(retry.failures, 2);
  assert.equal(pollState({ ...row, baseFingerprint: 'other' }, 'album', firstRetry).due, true);
  assert.equal(pollState({ ...row, nextRun: secondRetry + DAY }, 'album', secondRetry).due, false);
});

test('stable seeds spread slower polls and retries, including capped retries', () => {
  for (const [age, failures, expected] of [[8 * DAY, 0, DAY], [DAY, 1, DAY], [DAY, 100000, WEEK]]) {
    const times = new Set();
    for (let i = 0; i < 32; i++) {
      const options = { failures, seed: 'album-' + i };
      const interval = delay(age, options);
      near(interval, expected);
      assert.equal(delay(age, options), interval);
      times.add(interval);
    }
    assert.ok(times.size > 20);
  }
});

// Exercise job_lock itself, with only session-level lock operations available.
function fakePool() {
  const owners = new Map();
  const pool = {
    owners, attempts: 0, releases: 0,
    async getConnection() {
      pool.attempts++;
      const db = {
        async query(sql, [name, wait]) {
          if (sql.startsWith('SELECT GET_LOCK(')) {
            assert.equal(wait, 0);
            if (owners.has(name)) return [[{ acquired: 0 }]];
            owners.set(name, db);
            return [[{ acquired: 1 }]];
          }
          assert.match(sql, /^SELECT RELEASE_LOCK\(/);
          assert.equal(owners.get(name), db);
          owners.delete(name);
          return [[]];
        },
        release() {
          assert.ok(![...owners.values()].includes(db));
          pool.releases++;
        },
      };
      return db;
    },
  };
  return pool;
}

test('the web lock excludes overlapping pumps and replicas while the intel worker runs', async () => {
  const pool = fakePool(), gate = Promise.withResolvers();
  const intel = await acquireJobLock(pool, 'activity-intelligence-sync');
  const first = createScheduler({ pool, runBatch: ({ db }) => {
    assert.ok([...pool.owners.values()].includes(db));
    assert.notEqual(db, intel.connection);
    return gate.promise;
  } });
  const second = createScheduler({ pool, runBatch: () => 'second' });
  const running = first.pump();
  assert.equal(first.pump(), undefined);
  await flush();
  assert.equal(pool.attempts, 2);
  assert.equal(pool.owners.size, 2);
  assert.equal(await second.pump(), undefined);
  gate.resolve('first');
  assert.equal(await running, 'first');
  assert.equal(await second.pump(), 'second');
  await intel.release();
  assert.equal(pool.owners.size, 0);
  assert.equal(pool.releases, pool.attempts);
});

test('leadership and shutdown are checked again after asynchronous lock acquisition', async () => {
  const pool = fakePool();
  let leader = false, calls = 0;
  const job = createScheduler({ pool, isLeader: () => leader, runBatch: () => calls++ });
  assert.equal(job.pump(), undefined);
  assert.equal(pool.attempts, 0);
  leader = true;
  const pending = job.pump();
  leader = false;
  await pending;
  leader = true;
  const stopping = job.pump();
  await job.stop();
  await stopping;
  assert.equal(calls, 0);
  assert.equal(pool.releases, 2);
});

test('manual pump propagates a batch failure and stop still drains the lock', async () => {
  const pool = fakePool(), gate = Promise.withResolvers();
  const job = createScheduler({ pool, runBatch: () => gate.promise });
  const running = job.pump();
  await flush();
  assert.equal(pool.owners.size, 1);
  const stopped = job.stop();
  gate.reject(Error('offline'));
  await assert.rejects(running, /offline/);
  await stopped;
  assert.equal(pool.owners.size, 0);
  assert.equal(pool.releases, 1);
});

test('reject timer delays that Node would shorten to one millisecond', () => {
  for (const intervalMs of [0, -1, NaN, 2 ** 31]) {
    assert.throws(() => createScheduler({ pool: fakePool(), runBatch() {}, intervalMs }), RangeError);
  }
});

test('start wakes once, retries on the next five-minute tick and logs no batch payload', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pool = fakePool(), logs = [];
  let runs = 0;
  const job = createScheduler({ pool, logger: { error: (...args) => logs.push(args.join(' ')) },
    async runBatch() { if (++runs === 1) throw Error('private-example'); } });
  job.start();
  job.start();
  await flush();
  assert.equal(runs, 1);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /private-example/);
  assert.equal(pool.releases, 1);
  t.mock.timers.tick(299999);
  assert.equal(pool.attempts, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(runs, 2);
  await job.stop();
  t.mock.timers.tick(300000);
  assert.equal(pool.attempts, 2);
});

test('stop deactivates the batch immediately and waits for completion and lock release', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pool = fakePool(), gate = Promise.withResolvers();
  let active, leader = false, exited = false;
  const job = createScheduler({ pool, intervalMs: 1000, isLeader: () => leader,
    runBatch(options) { active = options.active; return gate.promise; } });
  job.start();
  leader = true;
  t.mock.timers.tick(999);
  assert.equal(pool.attempts, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(active(), true);
  leader = false;
  assert.equal(active(), false);
  leader = true;
  t.mock.timers.tick(3000);
  assert.equal(pool.attempts, 1);
  const stopped = job.stop().then(() => { exited = true; });
  assert.equal(active(), false);
  await flush();
  assert.equal(exited, false);
  assert.equal(pool.owners.size, 1);
  gate.resolve();
  await stopped;
  assert.equal(pool.releases, 1);
  assert.equal(job.pump(), undefined);
  job.start();
  t.mock.timers.tick(1000);
  assert.equal(pool.attempts, 1);
});
