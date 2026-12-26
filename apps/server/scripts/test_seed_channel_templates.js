const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkChannelTemplates, seedChannelTemplates } = require('./seed_channel_templates');

function database(initial = []) {
  const rows = structuredClone(initial);
  const events = [];
  let heldLock;
  let waiters = [];
  const pool = {
    async query(sql) {
      if (sql === 'SELECT DATABASE() AS database_name') return [[{ database_name: 'channel_fixture' }]];
      assert.match(sql, /^SELECT channel_key, version, is_active FROM channel_templates ORDER BY channel_key, version DESC$/);
      events.push('check');
      return [[...rows].sort((left, right) => left.channel_key.localeCompare(right.channel_key) || right.version - left.version)];
    },
    async getConnection() {
      const connection = {
        async query(sql, values) {
          if (sql.startsWith('SELECT GET_LOCK')) {
            events.push('waiting');
            await pool.onLock?.();
            while (heldLock) await new Promise(resolve => waiters.push(resolve));
            heldLock = connection;
            events.push('locked');
            return [[{ acquired: 1 }]];
          }
          assert.equal(heldLock, connection, 'preflight and inserts stay on the locked connection');
          if (sql.startsWith('SELECT RELEASE_LOCK')) {
            events.push('unlocked');
            heldLock = null;
            const pending = waiters;
            waiters = [];
            for (const resolve of pending) resolve();
            return [[{ released: 1 }]];
          }
          if (sql.startsWith('SET TRANSACTION')) {
            assert.equal(sql, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            return [];
          }
          if (sql.startsWith('SELECT id')) {
            assert.match(sql, /ORDER BY id LIMIT 1 FOR UPDATE$/);
            events.push('read');
            return [rows.slice(0, 1)];
          }
          assert.match(sql, /^INSERT INTO channel_templates/);
          assert.doesNotMatch(sql, /UPDATE|IGNORE/i);
          assert.equal(rows.length, 0);
          events.push('insert');
          await pool.beforeInsert?.();
          for (const [channel_key, name, version, output_schema, prompt_fragments, render_target, default_max_tokens, is_active] of values[0]) {
            rows.push({ channel_key, name, version, output_schema, prompt_fragments, render_target, default_max_tokens, is_active });
          }
          return [{ affectedRows: values[0].length }];
        },
        async beginTransaction() { events.push('begin'); },
        async commit() { events.push('commit'); },
        async rollback() { events.push('rollback'); },
        release() {
          assert.notEqual(heldLock, connection);
          events.push('released');
        },
      };
      return connection;
    },
  };
  return { pool, rows, events };
}

test('concurrent initializers serialize the empty check and insert five channels once', { timeout: 3000 }, async () => {
  const { pool, rows, events } = database();
  const firstInsert = Promise.withResolvers();
  const secondWaiting = Promise.withResolvers();
  const releaseInsert = Promise.withResolvers();
  pool.beforeInsert = async () => {
    firstInsert.resolve();
    await releaseInsert.promise;
  };
  let lockCalls = 0;
  pool.onLock = () => { if (++lockCalls === 2) secondWaiting.resolve(); };
  const first = seedChannelTemplates(pool);
  const second = seedChannelTemplates(pool);
  try {
    await Promise.all([firstInsert.promise, secondWaiting.promise]);
    assert.equal(events.filter(event => event === 'read').length, 1);
  } finally {
    releaseInsert.resolve();
  }
  assert.deepEqual((await Promise.all([first, second])).sort((a, b) => a - b), [0, 5]);
  assert.equal(events.filter(event => event === 'insert').length, 1);
  assert.equal(events.filter(event => event === 'commit').length, 2);
  assert.deepEqual(rows.map(row => row.channel_key).sort(), ['press_release', 'report_brief', 'wechat_article', 'weibo', 'xiaohongshu']);
  assert(rows.every(row => row.version === 1 && row.is_active === 1));
  assert.equal(await seedChannelTemplates(pool), 0);
});

test('check reads persisted state without locking or seeding, and latest disabled revisions stay disabled', async () => {
  const empty = database();
  assert.deepEqual(await checkChannelTemplates(empty.pool), { status: 'empty', totalRows: 0, enabledKeys: [] });
  assert.deepEqual(empty.events, ['check']);
  const initial = [
    { id: 1, channel_key: 'weibo', version: 1, is_active: 1, name: '旧配置' },
    { id: 2, channel_key: 'weibo', version: 2, is_active: 0, name: '保留此禁用设置' },
  ];
  const existing = database(initial);
  assert.deepEqual(await checkChannelTemplates(existing.pool), { status: 'all_disabled', totalRows: 2, enabledKeys: [] });
  assert.deepEqual(existing.events, ['check']);
  assert.equal(await seedChannelTemplates(existing.pool), 0);
  assert.deepEqual(existing.rows, initial);
  assert(!existing.events.includes('insert'));
  existing.rows.push({ id: 3, channel_key: 'custom', version: 1, is_active: '1' });
  assert.deepEqual(await checkChannelTemplates(existing.pool), { status: 'active', totalRows: 3, enabledKeys: ['custom'] });
  assert.equal(await seedChannelTemplates(existing.pool), 0);
  assert.equal(existing.rows.length, 3);
});

test('a failed bulk insert rolls back and releases the lock for a later initialization', async () => {
  const { pool, rows, events } = database();
  pool.beforeInsert = () => { throw new Error('fixture insert failure'); };
  await assert.rejects(seedChannelTemplates(pool), /fixture insert failure/);
  assert.deepEqual(events.slice(-3), ['rollback', 'unlocked', 'released']);
  assert.deepEqual(rows, []);
  delete pool.beforeInsert;
  assert.equal(await seedChannelTemplates(pool), 5);
});
