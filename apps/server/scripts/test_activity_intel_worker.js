const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { createWorker, duePages, saveArticles } = require('../lib/activity_intel_worker');
const { subscriptions } = require('../lib/activity_intel_config');
const { targets, suggestions } = require('../lib/activity_intel_matches');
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
  const { hash } = require('../lib/wechat_monitor_content');
  const scoped = { ...feed, account: '校园通讯', sourceId: 'campus' };
  const config = subscriptions({ ...env, ACTIVITY_INTEL_FEEDS: JSON.stringify({ [scope]: [scoped, feed] }) });
  assert.ok(config.get(scope).has(hash(feed)));
  assert.ok(!config.get(scope).has(hash(scoped)), 'do not reuse account-filtered pagination cursors');
});

test('Shanghai days, leap month, bounded backfill and overlap after an outage', () => {
  const feeds = sources.get(scope), [feedKey] = feeds.keys();
  const albums = Array(80).fill({ from: '2024-02-15', to: '2024-03-30' });
  const result = duePages(feeds, [{ feedKey, slot: 'recent', completedDay: '2025-09-11' }], albums,
    Date.parse('2025-10-10T16:01:00Z'));
  assert.deepEqual(result.map(r => [r.from, r.to]), [['2025-09-04', '2025-10-11'], ['2024-02-01', '2024-02-29']]);
});

const congress = '共青团星海大学第三次代表大会';
const album = { projectId: 1, photoId: 5, albumTitle: '2026团代会', albumDate: null, captureDate: null,
  albumDescription: congress + '胜利召开\n\n7月14日下午，' + congress + '在学校礼堂召开。' };
async function target(changes = {}) {
  const db = { query: async () => [[{ ...album, ...changes }]] };
  const [result] = await targets(db, scope, [...sources.get(scope).keys()], '2026-12-11');
  return result;
}

test('缺少元数据时回查描述所指的历史月份，编辑描述后不复用原推荐', async () => {
  const first = await target();
  assert.deepEqual([first.event.date, first.from, first.to], ['2026-07-14', '2026-06-30', '2026-08-13']);
  const pages = duePages(sources.get(scope), [], [first], Date.parse('2026-12-11T00:00:00+08:00'));
  assert.deepEqual(pages.map(job => job.slot), ['recent', '2026-06']);
  const previous = first.fingerprint;
  assert.deepEqual((await target({ previous, suggestions: '[]' })).cached, []);
  const edited = await target({ previous, albumDescription: album.albumDescription.replace('学校礼堂', '报告厅') });
  assert.equal(edited.changed, true);
  assert.equal(edited.cached, null);
  const moved = await target({ previous, albumDescription: album.albumDescription.replace('7月14日', '4月5日') });
  assert.deepEqual([moved.changed, moved.from, moved.to], [true, '2026-03-22', '2026-05-05']);
});

test('已有场次、整册、拍摄日依次优先，分区与整册描述及整册日期隔离', async () => {
  const dates = { eventDate: '2026-01-02', albumDate: '2026-02-03', captureDate: '2026-03-04' };
  const whole = await target(dates);
  assert.equal(whole.event.date, dates.eventDate);
  assert.equal((await target({ ...dates, eventDate: null })).event.date, dates.albumDate);
  assert.equal((await target({ captureDate: dates.captureDate })).event.date, dates.captureDate);
  const section = { eventId: 2, sectionId: 11, sectionName: '场次一', albumDate: dates.albumDate };
  const scoped = await target(section);
  assert.equal(scoped.event.date, null);
  assert.equal(scoped.event.albumDescription, undefined);
  assert.equal((await target({ ...section, albumDescription: '改写相册描述' })).fingerprint, scoped.fingerprint);
  assert.equal((await target({ ...section, captureDate: dates.captureDate })).event.date, dates.captureDate);
  assert.equal((await target({ ...section, ...dates })).event.date, dates.eventDate);
});

test('场次登记的起始日可用于整册连续拍摄核对，冲突或分场不扩展', async () => {
  const start = '2025-09-23', later = '2025-09-24';
  const name = '星海计算大会';
  const binding = { projectId: 1, photoId: 6, eventId: 1, eventName: name, albumTitle: name,
    eventDate: start, albumDate: null, captureDate: later };
  const report = { ...article, intelId: 1, version: 'a'.repeat(64), title: name + '现场',
    publishedAt: later, summary: '', plainText: `举办日期：9月24日，${name}举办主旨报告。` };
  const days = [{ shotDay: start, n: 3 }, { shotDay: later, n: 3 }];
  const intelKeys = [...sources.get(scope).keys()];
  async function candidates({ bindingChanges, shotDays = days, reportChanges, readsDays = true } = {}) {
    let reads = 0;
    const db = { async query(sql, params) {
      if (sql.includes('FROM projects p')) return [[{ ...binding, ...bindingChanges }]];
      if (sql.includes('AS shotDay')) {
        assert.deepEqual(params, [binding.projectId, 10, 20]);
        reads++;
        return [shotDays];
      }
      if (sql.includes('FROM activity_intel_articles')) return [[{ ...report, ...reportChanges }]];
      if (sql.includes('FROM activity_assets')) return [[]];
      assert.fail(sql);
    } };
    const found = await suggestions(db, { scope, intelKeys }, { eventIds: [1] });
    assert.equal(reads, Number(readsDays));
    return found.get(1) || [];
  }
  assert.match((await candidates())[0]?.reason || '', /连续拍摄日一致（2025-09-24）/);
  assert.match((await candidates({ bindingChanges: { eventDate: null, albumDate: start } }))[0]?.reason || '', /连续拍摄日一致/);
  for (const bindingChanges of [
    { albumDate: later },
    { eventDate: null, captureDate: start },
    { eventName: '星海计算大会分论坛' },
    { sectionId: 11, sectionName: '专题分场' },
  ]) {
    assert.deepEqual(await candidates({ bindingChanges, readsDays: false }), []);
  }
  for (const shotDays of [
    [{ shotDay: later, n: 6 }],
    [days[0], { shotDay: later, n: 2 }],
    [days[0], { shotDay: '2025-09-25', n: 3 }],
    Array.from({ length: 8 }, (_, i) => ({ shotDay: `2025-09-${23 + i}`, n: 3 })),
  ]) {
    assert.deepEqual(await candidates({ shotDays }), []);
  }
  assert.deepEqual(await candidates({ reportChanges: { publishedAt: start } }), []);
  assert.deepEqual(await candidates({ bindingChanges: { eventName: name + '第2届', albumTitle: name + '第2届' },
    reportChanges: { title: name + '第3届现场' } }), []);
  const [publicationOnly] = await candidates({ reportChanges: { plainText: `9月24日发布${name}报道。` } });
  assert.doesNotMatch(publicationOnly.reason, /连续拍摄日一致/);
});

test('只采用可验证的举办日，避免上传年份、报名日、其他会议或多日期定错窗口', async () => {
  const withLead = lead => congress + '胜利召开\n' + lead;
  for (const changes of [
    { albumTitle: '团代会' },
    { albumTitle: '2025-2026 团代会' },
    { eventName: '志愿者工作交流会' },
    { eventName: '第二次团代会' },
    { albumDescription: withLead('2025年7月14日，' + congress + '召开。') },
    { albumDescription: withLead('2月29日，' + congress + '召开。') },
    { albumDescription: withLead('7月14日至16日，' + congress + '召开。') },
    { albumDescription: withLead('7月14日、7月15日，' + congress + '召开。') },
    { albumDescription: withLead('7月14日发布' + congress + '召开通知。') },
    { albumDescription: withLead('发稿于7月14日下午，' + congress + '召开。') },
    { albumDescription: withLead('7月14日下午发布通知，' + congress + '即将召开。') },
    { albumDescription: withLead('报名截止时间：7月14日，' + congress + '即将召开。') },
    { albumDescription: withLead('7月14日，迎新筹备会在学校礼堂召开。') },
    { albumDescription: withLead('往期回顾\n7月14日，' + congress + '召开。') },
    { albumDescription: ' '.repeat(2000) + album.albumDescription },
  ]) {
    const result = await target(changes);
    assert.deepEqual([result.event.date, result.from, result.to], [null, '2026-10-28', '2026-12-11'], JSON.stringify(changes).slice(0, 100));
  }
  const exact = await target({ albumTitle: '团代会', albumDescription: withLead('２０２４ 年 ２ 月 ２９ 日，' + congress + '召开。') });
  assert.equal(exact.event.date, '2024-02-29');
  const label = await target({ albumTitle: '团代会', albumDescription: withLead('活动时间：2025-12-31 16:00') });
  assert.equal(label.event.date, '2025-12-31');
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
  test(name, activityDbTest,
    () => sandbox(async (pool, base) => {
      async function api(path, body, status = 200, headers = {}) {
        const response = await fetch(base + '/api/activity-assets' + path, { method: body ? 'POST' : 'GET',
          headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
        const data = await response.json();
        assert.equal(response.status, status, path + ' ' + JSON.stringify(data));
        return data;
      }
      await addPhotoFields(pool);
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
  const originalText = '正文'.repeat(1100) + '\n结尾唯一词';
  results = page({ ...article, originalText }, { ...article, originalText, url: 'https://mp.weixin.qq.com/s/second' });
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
  assert.equal((await api('/search?q=结尾唯一词')).events.length, 1);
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
  assert.equal((await api('/search?q=结尾唯一词')).events.length, 1, 'source refresh must not rewrite a reviewed archive');
  assert.equal((await pool.query('SELECT COUNT(*) AS n FROM activity_intel_articles'))[0][0].n, 2);
});

integration('连续拍摄日支持大会后续报道，保留独立稿件并合并同稿异链，不套用到分场', async (pool, api) => {
  const name = '星海计算大会';
  await pool.query("UPDATE project_timeline_sections SET name='主会场' WHERE id=11");
  await pool.query(`UPDATE projects SET name=?,event_date=NULL WHERE id=1;
    INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES (1,1,11,'2025-09-23'),(2,1,11,'2025-09-23'),(3,1,11,'2025-09-23'),
      (4,1,11,'2025-09-24'),(5,1,11,'2025-09-24'),(6,1,11,'2025-09-24')`, [name]);
  const { id } = await api('/albums/1/events', { name, date: '2025-09-23' }, 201);
  const story = (key, day, body) => ({ ...article, title: name + '现场', url: article.url + '-' + key,
    plainText: '9月' + day + '日，' + name + '举办。' + body.repeat(50) });
  const result = page(...Array.from({ length: 22 }, (_, i) => story('reprint-' + i, 23, '开幕致辞和报告')),
    story(1, 23, '开幕致辞和报告'), story(2, 24, '专家交流和讨论'),
    { ...story(3, 24, '专家交流和讨论'), title: name + '再聚首' }, story(4, 25, '隔日其他场次'));
  const worker = createWorker({ ...options, pool, clock, pull: async () => result });
  await worker.pump();
  const candidates = async event => (await api('/events/' + event + '/candidates')).candidates.filter(c => c.intelId);
  const first = await candidates(id);
  assert.equal(first.length, 2);
  assert.ok(first.some(item => item.reason.includes('连续拍摄日一致（2025-09-24）')));
  assert.ok(first.every(item => !('plainText' in item) && !('captureDay' in item)));
  await pool.query('DELETE FROM photos WHERE id=4');
  assert.deepEqual((await candidates(id)).map(item => item.url), [article.url + '-1']);
  await pool.query("INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES (7,1,11,'2025-09-24')");
  const later = (await candidates(id)).find(item => item.url !== article.url + '-1');
  await api('/events/' + id + '/assets', { intelId: later.intelId, version: later.version, state: 'excluded' }, 201);
  // A reprint must remain suppressed even when its preferred URL changes.
  await pool.query('DELETE FROM activity_intel_matches');
  await pool.query("UPDATE activity_intel_articles SET published_at='2025-10-11' WHERE id=?", [later.intelId]);
  assert.deepEqual((await candidates(id)).map(item => item.url), [article.url + '-1']);
  const part = await api('/albums/1/events', { name, sectionId: 11, date: '2025-09-23' }, 201);
  assert.deepEqual((await candidates(part.id)).map(item => item.url), [article.url + '-1']);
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
    INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES(1,1,11,'2025-09-23'),(2,3,NULL,'2025-08-03'),(3,4,NULL,'2024-04-04')`);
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
  await pool.query("INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES (4,1,12,'2025-09-24')");
  now += tick;
  assert.equal((await worker.pump())[scope].refreshed, 0);
  await pool.query("INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES (5,1,11,'2025-09-24')");
  now += tick;
  assert.equal((await worker.pump())[scope].refreshed, 1);
  assert.equal(sent.length, 3);
  assert.deepEqual(await recommendations(), []);
  // A new upload the following week requests another pass over an already
  // cached month. Repeat uploads on the same day only rerank locally.
  now += 7 * 86400000;
  await pool.query("INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES (6,1,11,'2025-09-23')");
  await worker.pump();
  now += tick;
  await worker.pump();
  assert.deepEqual(sent.slice(3).map(r => r.from), ['2025-12-27', '2025-09-01', '2025-10-01']);
  assert.equal((await recommendations()).length, 1);
  await pool.query('DELETE FROM project_timeline_sections WHERE id=11');
  assert.deepEqual(await recommendations(), []);
});

integration('无相册日期和拍摄日时回查历史报道，改描述后旧建议立即失效且不自动建场次', async (pool, api) => {
  let now = Date.parse('2026-12-11T08:00:00+08:00');
  await pool.query('UPDATE projects SET name=?,description=? WHERE id=1', [album.albumTitle, album.albumDescription]);
  await pool.query('INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES(1,1,NULL,NULL)');
  const sent = [];
  const worker = createWorker({ ...options, pool, clock: () => now, pull: async req => {
    sent.push(req);
    return req.from === '2026-07-01' ? page({ ...article, title: congress + '胜利召开',
      publishedAt: '2026-07-15', summary: '', plainText: '7月14日下午，大会召开。' }) : page();
  } });
  await worker.pump();
  now += tick;
  await worker.pump();
  assert.deepEqual(sent.map(r => r.from), ['2026-12-04', '2026-06-01', '2026-07-01']);
  assert.ok(sent.every(r => !/星海大学|学校礼堂|团代会/.test(JSON.stringify(r))));
  const hints = async () => (await api('/albums/1')).intelHints || [];
  const [hint] = await hints();
  assert.equal(hint.url, article.url);
  assert.match(hint.reason, /相册描述.*2026-07-14/);
  await pool.query('UPDATE projects SET description=? WHERE id=1', [album.albumDescription.replaceAll('星海大学', '海滨大学')]);
  assert.deepEqual(await hints(), []);
  now += tick;
  assert.equal((await worker.pump())[scope].refreshed, 1);
  assert.deepEqual(await hints(), []);
  assert.deepEqual((await api('/events')).events, []);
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
  await pool.query("INSERT INTO photos (id,project_id,timeline_section_id,capture_time) VALUES(1,1,11,'2025-09-23')");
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

integration('excluding an intel copy exposes a distinct article hidden by the old similarity cache', async (pool, api) => {
  const { id } = await api('/albums/1/events', { name: '零一大讲堂第16期', sectionId: 11, date: '2025-09-23' }, 201);
  const event = '/events/' + id;
  const title = '零一大讲堂第十六期现场';
  const common = article.plainText +
    '记者跟随参会者记录公开课程的各个环节，讲师系统介绍了创业企业如何核对初始财务记录，并逐项回答听众就筹备开支、票据管理和预算审计提出的问题。'.repeat(5);
  const different = { ...article, title, url: article.url + '-different', plainText: common + '课堂案例采用公益机构。' };
  const removed = { ...article, title, plainText: common + '课堂案例采用小型商铺。' };
  const worker = createWorker({ ...options, pool, clock, pull: async () => page(different, removed) });
  await worker.pump();
  const candidates = async () => (await api(event + '/candidates')).candidates.filter(row => row.intelId);
  const before = await candidates();
  assert.deepEqual(before.map(row => row.url), [removed.url]);
  await api(event + '/assets', { intelId: before[0].intelId, version: before[0].version, state: 'excluded' }, 201);
  assert.deepEqual((await candidates()).map(row => row.url), [different.url]);
});

integration('videos, foreign photos and invalid sections do not change the historical photo window', async pool => {
  const key = [...sources.get(scope).keys()][0];
  const date = '2025-09-23';
  await pool.query(`UPDATE projects SET name='零一大讲堂第16期',event_date=NULL WHERE id=1;
    INSERT INTO photos(id,project_id,type,url,capture_time,timeline_section_id) VALUES(1,1,'image','fixture.jpg',?,11)`,
  [date]);
  await saveArticles(pool, scope, key, [article]);
  const read = async () => (await targets(pool, scope, [key], '2025-12-26', { projectId: 1 }))[0];
  const before = await read();
  assert.equal(before.event.date, date);
  await pool.query(`INSERT INTO photos(id,project_id,organization_id,unit_id,type,url,capture_time,timeline_section_id)
    VALUES(2,1,10,20,'video','movie.jpg','2025-12-01',11),
      (3,1,10,20,'normal','old.MOV?fixture=1','2025-12-02',11),
      (4,1,10,30,'image','other-unit.jpg','2025-12-03',11),
      (5,1,11,20,'image','other-org.jpg','2025-12-04',11),
      (6,1,10,20,'image','foreign-section.jpg','2025-12-05',21)`);
  const after = await read();
  assert.equal(after.event.date, date);
  assert.equal(after.fingerprint, before.fingerprint);
  assert.deepEqual([after.from, after.to], [before.from, before.to]);
  assert.equal((await suggestions(pool, { scope, intelKeys: [key] }, { projectId: 1 })).get(0)?.[0]?.url, article.url);
});

integration('overlapping normalized subscription links cannot fill the pre-ranking limit', async pool => {
  const { project } = require('../lib/activity_intel_client');
  const { hash } = require('../lib/wechat_monitor_content');
  const feedA = { kind: 'wechat', account: '北京中关村学院' };
  const feedB = { kind: 'wechat', keyword: '北京中关村学院' };
  const first = hash(feedA), second = hash(feedB);
  const activityDate = '2026-07-14';
  await pool.query('UPDATE projects SET name=?,description=?,event_date=? WHERE id=1',
    [album.albumTitle, album.albumDescription, activityDate]);
  await pool.query('INSERT INTO photos(id,project_id) VALUES(1,1)');
  const raw = (i, variant) => ({
    title: '北京中关村学院科研资料 ' + i, account_name: feedA.account,
    post_url: (variant ? 'http' : 'https') + '://mp.weixin.qq.com/s/overlap-' + i + (variant ? '?utm_source=fixture' : ''),
    published_at: activityDate, summary: '无关资料',
  });
  const copies = (config, variant) => Array.from({ length: 90 }, (_, i) =>
    project(raw(i, variant), config, activityDate, activityDate));
  const named = { ...article, url: 'https://mp.weixin.qq.com/s/independent-fixture',
    title: congress + '胜利召开', plainText: album.albumDescription, publishedAt: '2026-07-16' };
  await saveArticles(pool, scope, first, [...copies(feedA, false), named]);
  await saveArticles(pool, scope, second, [...copies(feedB, true),
    { ...named, title: '北京中关村学院动态', plainText: '栏目摘要', summary: '', publishedAt: '2026-07-13' }]);
  const [[volume]] = await pool.query('SELECT COUNT(*) AS storedRows,COUNT(DISTINCT url_hash) AS uniqueUrls FROM activity_intel_articles');
  assert.deepEqual(volume, { storedRows: 182, uniqueUrls: 91 });
  const options = { projectId: 1 };
  const read = keys => suggestions(pool, { scope, intelKeys: keys }, options);
  const selected = (await read([first])).get(0);
  assert.deepEqual(selected?.map(item => item.url), [named.url]);
  assert.deepEqual((await read([first, second])).get(0), selected);
  assert.equal((await read([second])).size, 0, 'a disabled feed cannot supply the surviving edition');
});
