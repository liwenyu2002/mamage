const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox } = require('./test_activity_assets_mysql');
const { createWorker, duePages } = require('../lib/activity_intel_worker');
const { subscriptions } = require('../lib/activity_intel_config');
const { acquireJobLock } = require('../lib/job_lock');

const scope = '10:20';
const feed = { kind: 'wechat', keyword: '零一大讲堂' };
const env = { ACTIVITY_INTEL_ENABLED: '1', ACTIVITY_INTEL_FEEDS: JSON.stringify({ [scope]: [feed] }) };
const sources = subscriptions(env);
const clock = () => Date.parse('2025-10-11T08:00:00+08:00');
const tick = 300000;
const article = { url: 'https://mp.weixin.qq.com/s/activity-test', title: '创业企业的财务底层逻辑',
  summary: '财务实务分享', plainText: '9月23日，零一大讲堂第十六期举行。', publishedAt: '2025-10-10', channel: '公众号' };
const page = (...items) => ({ items, nextCursor: null, skipped: 0 });
const options = { sources, getToken: async () => 'test-only', logger: { info() {}, warn() {} } };

test('only explicit workspaces and allowlisted feeds; no default sources', () => {
  assert.equal(subscriptions({}).size, 0);
  for (const bad of [{}, { '*': [feed] }, { '10:0': [feed] }, { [scope]: [{ kind: 'wechat' }] }]) {
    assert.throws(() => subscriptions({ ...env, ACTIVITY_INTEL_FEEDS: JSON.stringify(bad) }));
  }
  assert.deepEqual([...sources.keys()], [scope]);
});

test('Shanghai days, leap month, bounded backfill and overlap after an outage', () => {
  const feeds = sources.get(scope), [feedKey] = feeds.keys();
  const albums = Array(80).fill({ from: '2024-02-15', to: '2024-03-30' });
  const result = duePages(feeds, [{ feedKey, slot: 'recent', completedDay: '2025-09-11' }], albums,
    Date.parse('2025-10-10T16:01:00Z'));
  assert.deepEqual(result.map(r => [r.from, r.to]), [['2025-09-04', '2025-10-11'], ['2024-02-01', '2024-02-29']]);
});

test('scheduler wakes once at startup and every five minutes, shutdown cancels the timer', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let attempts = 0;
  const pool = { async getConnection() {
    attempts++;
    return { query: async () => [[{ acquired: 0 }]], release() {} };
  } };
  const job = createWorker({ ...options, pool });
  job.start();
  job.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  t.mock.timers.tick(tick - 1);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  assert.equal(attempts, 2);
  await job.stop();
  t.mock.timers.tick(tick);
  assert.equal(attempts, 2);
});

function integration(name, run) {
  test(name, { skip: !process.env.MAMAGE_ACTIVITY_TEST_SOCKET && 'Requires an isolated test MySQL socket' },
    () => sandbox(async (pool, base) => {
      async function api(path, body, status = 200, headers = {}) {
        const response = await fetch(base + '/api/activity-assets' + path, { method: body ? 'POST' : 'GET',
          headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
        const data = await response.json();
        assert.equal(response.status, status, path + ' ' + JSON.stringify(data));
        return data;
      }
      const [[ignored]] = await pool.query('SELECT COUNT(*) AS n FROM activity_intel_articles');
      assert.equal(ignored.n, 0);
      await run(pool, api);
    }, sources));
}

integration('new article reaches existing event without opening it; only review can affect writing, exclusions or lookup', async (pool, api) => {
  const { id } = await api('/albums/1/events', { name: '零一大讲堂第16期', sectionId: 11, date: '2025-09-23' }, 201);
  const event = '/events/' + id;
  const other = await api('/albums/1/events', { name: '零一大讲堂第13期', sectionId: 12, date: '2025-09-23' }, 201);
  const member = { 'x-test-role': 'contributor', 'x-test-user': '8' };
  let now = clock(), results = page();
  const worker = createWorker({ ...options, pool, clock: () => now,
    pull: async request => request.from === '2025-09-01' ? page() : results });
  await worker.pump();
  const cached = async () => (await pool.query('SELECT JSON_LENGTH(suggestions) AS n FROM activity_intel_matches WHERE event_id=?', [id]))[0][0].n;
  assert.equal(await cached(), 0);
  results = page(article, { ...article, url: 'https://mp.weixin.qq.com/s/second' });
  now += 3600000;
  await worker.pump();
  assert.equal(await cached(), 2);
  assert.equal((await api(event + '/material')).text, '');
  assert.equal((await api('/search?q=财务')).events.length, 0);
  assert.equal((await api('/albums/1')).events.find(e => e.id === id).intelCount, 2);
  assert.equal((await api('/albums/1', null, 200, member)).events[0].intelCount, undefined);
  await api(event + '/candidates', null, 403, member);
  await api(event + '/candidates', null, 404, { 'x-test-unit': '30' });
  const candidates = async () => (await api(event + '/candidates')).candidates.filter(c => c.intelId);
  const [a, b] = await candidates();
  assert.match(a.reason, /第16期/);
  const decision = { intelId: a.intelId, version: a.version, state: 'linked', title: '伪造' };
  await api(event + '/assets', { ...decision, version: '0'.repeat(64) }, 409);
  await api('/events/' + other.id + '/assets', decision, 409);
  await api(event + '/assets', decision, 403, member);
  await api(event + '/assets', decision, 201);
  await api(event + '/assets', { intelId: b.intelId, version: b.version, state: 'excluded' }, 201);
  assert.match((await api(event + '/material')).text, /创业企业的财务底层逻辑/);
  assert.equal((await api('/search?q=财务')).events.length, 1);
  assert.deepEqual((await api(event, null, 200, member)).assets.map(asset => asset.intelId), [a.intelId]);
  now += 3600000;
  await worker.pump();
  assert.deepEqual(await candidates(), []);
  results = page({ ...article, url: a.url, title: '修订版' });
  now += 3600000;
  await worker.pump();
  assert.deepEqual(await candidates(), []);
  const snapshot = (await api(event)).assets.find(item => item.intelId === a.intelId);
  assert.ok(snapshot.stale);
  assert.equal(snapshot.title, article.title);
  assert.equal((await pool.query('SELECT COUNT(*) AS n FROM activity_intel_articles'))[0][0].n, 2);
});

integration('late photo triggers history, reuses local reports on a new binding, never sends private metadata', async (pool, api) => {
  let now = Date.parse('2026-01-03T08:00:00+08:00');
  const sent = [];
  const worker = createWorker({ ...options, pool, clock: () => now, pull: async req => {
    sent.push(req);
    return req.from === '2025-10-01' ? page(article) : page();
  } });
  await worker.pump();
  assert.equal(sent.length, 1);
  await pool.query(`UPDATE projects SET name='0923零一大讲堂第16期' WHERE id=1;
    INSERT INTO photos VALUES(1,1,11,'2025-09-23'),(2,3,NULL,'2025-08-03'),(3,4,NULL,'2024-04-04')`);
  for (let i = 0; i < 2; i++) {
    now += tick;
    await worker.pump();
  }
  assert.deepEqual(sent.map(r => r.from), ['2025-12-27', '2025-09-01', '2025-10-01']);
  assert.ok(sent.every(r => JSON.stringify(r.feed) === JSON.stringify(feed) && !JSON.stringify(r).includes('0923')));
  const [rows] = await pool.query('SELECT project_id,event_id,JSON_LENGTH(suggestions) AS n FROM activity_intel_matches');
  assert.deepEqual(rows.map(row => [row.project_id, row.event_id, row.n]), [[1, 0, 1]]);
  assert.equal((await api('/albums/1')).intelHints[0].url, article.url);
  assert.equal((await api('/albums/1', null, 200, { 'x-test-role': 'contributor', 'x-test-user': '8' })).intelHints, undefined);
  assert.deepEqual((await api('/events')).events, []);
  const { id } = await api('/albums/1/events', { name: '零一大讲堂第16期', sectionId: 11 }, 201);
  const recommendations = async () => (await api('/events/' + id + '/candidates')).candidates.filter(c => c.intelId);
  assert.equal((await recommendations()).length, 1);
  now += tick;
  assert.equal((await worker.pump())[scope].refreshed, 1);
  await pool.query("INSERT INTO photos VALUES (4,1,12,'2025-09-24')");
  now += tick;
  assert.equal((await worker.pump())[scope].refreshed, 0);
  await pool.query("INSERT INTO photos VALUES (5,1,11,'2025-09-24')");
  now += tick;
  assert.equal((await worker.pump())[scope].refreshed, 1);
  assert.equal(sent.length, 3);
  assert.deepEqual(await recommendations(), []);
  // A new upload the following week requests another pass over an already
  // cached month. Repeat uploads on the same day only rerank locally.
  now += 7 * 86400000;
  await pool.query("INSERT INTO photos VALUES (6,1,11,'2025-09-23')");
  await worker.pump();
  now += tick;
  await worker.pump();
  assert.deepEqual(sent.slice(3).map(r => r.from), ['2025-12-27', '2025-09-01', '2025-10-01']);
  assert.equal((await recommendations()).length, 1);
  await pool.query('DELETE FROM project_timeline_sections WHERE id=11');
  assert.deepEqual(await recommendations(), []);
});

integration('same URL in monitor and intel has a single review path, deleted or disabled sources cannot be confirmed', async (pool, api) => {
  const { id } = await api('/albums/1/events', { name: '零一大讲堂第16期', date: '2025-09-23' }, 201);
  const path = '/events/' + id;
  const worker = createWorker({ ...options, pool, clock, pull: async () => page(article,
    { ...article, url: 'https://mp.weixin.qq.com/s/demo-1' }) });
  await worker.pump();
  const { candidates } = await api(path + '/candidates');
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].articleId, 1);
  const { intelId, version } = candidates[1];
  await pool.query('UPDATE activity_intel_articles SET feed_key=?', ['a'.repeat(64)]);
  await api(path + '/assets', { intelId, version, state: 'linked' }, 409);
  assert.equal((await api(path + '/candidates')).candidates.length, 1);
});

integration('a missing service credential is reported safely and does not block local reranking', async (pool, api) => {
  const lines = [];
  await pool.query("INSERT INTO photos VALUES(1,1,11,'2025-09-23')");
  const worker = createWorker({ ...options, pool, clock, getToken: async () => { throw Error('do-not-log'); },
    logger: { info() {}, warn(...args) { lines.push(args.join(' ')); } } });
  const result = await worker.pump();
  assert.equal(result[scope].refreshed, 1);
  assert.equal(result[scope].failures, 2);
  assert.match(lines.join(' '), /SERVICE_CREDENTIAL/);
  assert.doesNotMatch(lines.join(' '), /do-not-log/);
});

integration('restart resumes the exact cursor, failures back off, inactive leaders and lock contenders do no work', async pool => {
  let now = clock(), attempts = 0;
  const worker = () => createWorker({ ...options, pool, clock: () => now, pull: async ({ cursor, from, to }) => {
    attempts++;
    assert.equal(from, '2025-10-04');
    assert.equal(to, '2025-10-11');
    if (attempts === 1) return { ...page(), nextCursor: 'page-two' };
    assert.equal(cursor, 'page-two');
    if (attempts === 2) throw Error('offline');
    return page(article);
  } });
  const lock = await acquireJobLock(pool, 'activity-intelligence-sync');
  try { await worker().pump(); } finally { await lock.release(); }
  assert.equal(attempts, 0);
  const instance = worker();
  const first = instance.pump();
  assert.equal(instance.pump(), undefined);
  await first;
  await instance.stop();
  assert.equal(instance.pump(), undefined);
  now += 86400000;
  assert.equal((await worker().pump())[scope].failures, 1);
  await worker().pump();
  assert.equal(attempts, 2);
  const state = async () => (await pool.query('SELECT page_cursor,CAST(completed_day AS CHAR) AS day FROM activity_intel_windows'))[0][0];
  assert.deepEqual(await state(), { page_cursor: 'page-two', day: null });
  now += tick;
  await worker().pump();
  assert.deepEqual(await state(), { page_cursor: null, day: '2025-10-11' });
  assert.equal(attempts, 3);
  assert.equal(createWorker({ ...options, pool, isLeader: () => false }).pump(), undefined);
});
