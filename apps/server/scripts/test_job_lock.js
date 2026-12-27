const { test } = require('node:test');
const assert = require('node:assert/strict');
const { acquireJobLock } = require('../lib/job_lock');

function fixture(overrides = {}) {
  const calls = [];
  const replies = { GET_LOCK: { acquired: 1 }, IS_USED_LOCK: { owned: 1 }, RELEASE_LOCK: { released: 1 } };
  const connection = {
    query(sql, params) {
      const op = sql.match(/^SELECT (\w+)\(/)[1];
      calls.push(op);
      if (overrides[op]) return overrides[op](params);
      return Promise.resolve([[replies[op]]]);
    },
    release() { calls.push('release'); return overrides.release?.(); },
    destroy() { calls.push('destroy'); return overrides.destroy?.(); },
  };
  return { calls, connection, acquire: wait => acquireJobLock({ getConnection: async () => connection }, 'fixture', wait) };
}

test('concurrent and repeated releases wait for one unlock, then return the session once', async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ RELEASE_LOCK: () => gate.promise });
  const lock = await f.acquire();
  assert.equal(lock.connection, f.connection);
  await lock.assertOwned();
  const first = lock.release(), second = lock.release();
  assert.deepEqual(f.calls, ['GET_LOCK', 'IS_USED_LOCK', 'RELEASE_LOCK']);
  gate.resolve([[{ released: '1' }]]);
  await Promise.all([first, second]);
  await lock.release();
  await assert.rejects(lock.assertOwned(), { code: 'JOB_LOCK_LOST' });
  assert.deepEqual(f.calls, ['GET_LOCK', 'IS_USED_LOCK', 'RELEASE_LOCK', 'release']);
});

test('a normal lock wait timeout returns null and recycles the session', async () => {
  const f = fixture({ GET_LOCK: async ([, wait]) => {
    assert.equal(wait, 3);
    return [[{ acquired: 0 }]];
  } });
  assert.equal(await f.acquire(3), null);
  assert.deepEqual(f.calls, ['GET_LOCK', 'release']);
});

test('GET_LOCK errors discard the session and preserve the original error', async () => {
  const failure = Error('acquire');
  const f = fixture({ GET_LOCK: async () => { throw failure; }, destroy: () => { throw Error('cleanup'); } });
  await assert.rejects(f.acquire(), error => error === failure);
  assert.deepEqual(f.calls, ['GET_LOCK', 'destroy']);
  const unknown = fixture({ GET_LOCK: async () => [[{ acquired: null }]] });
  assert.equal(await unknown.acquire(), null);
  assert.deepEqual(unknown.calls, ['GET_LOCK', 'destroy']);
});

test('failed unlock discards the session once and never rejects worker cleanup', async () => {
  for (const RELEASE_LOCK of [
    () => { throw Error('sync'); },
    async () => { throw Error('async'); },
    async () => [[{ released: 0 }]],
    async () => [[{ released: null }]],
    async () => [[{}]],
    async () => [[]],
  ]) {
    const f = fixture({ RELEASE_LOCK, destroy: async () => { throw Error('cleanup'); } });
    const lock = await f.acquire();
    await Promise.all([lock.release(), lock.release()]);
    await lock.release();
    assert.deepEqual(f.calls, ['GET_LOCK', 'RELEASE_LOCK', 'destroy']);
  }
});

test('release-only worker doubles may omit the result, but explicit failures never recycle', async () => {
  for (const [result, reusable] of [
    [[], true], [[{}], true], [[{ released: 0 }], false], [[{ released: null }], false],
  ]) {
    const f = fixture({ RELEASE_LOCK: async () => [result] });
    delete f.connection.destroy;
    const lock = await f.acquire();
    await lock.release();
    assert.deepEqual(f.calls, ['GET_LOCK', 'RELEASE_LOCK', ...(reusable ? ['release'] : [])]);
  }
});

test('a failed unlock closes the owning session so a different worker can acquire', async () => {
  let held = false;
  const GET_LOCK = async () => {
    if (held) return [[{ acquired: 0 }]];
    held = true;
    return [[{ acquired: 1 }]];
  };
  const first = fixture({ GET_LOCK, RELEASE_LOCK: async () => { throw Error('lost reply'); },
    destroy() { held = false; } });
  const next = fixture({ GET_LOCK });
  const lock = await first.acquire();
  assert.equal(await next.acquire(), null);
  await lock.release();
  assert.deepEqual(first.calls, ['GET_LOCK', 'RELEASE_LOCK', 'destroy']);
  const replacement = await next.acquire();
  assert.ok(replacement);
  await replacement.release();
});

test('a pool return failure is never retried, including after a timeout', async () => {
  for (const acquired of [0, 1]) {
    const f = fixture({ GET_LOCK: async () => [[{ acquired }]], release: async () => { throw Error('pool'); } });
    const lock = await f.acquire();
    await lock?.release();
    assert.deepEqual(f.calls, ['GET_LOCK', ...(acquired ? ['RELEASE_LOCK'] : []), 'release', 'destroy']);
  }
});
