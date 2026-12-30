const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { configuredWebScopes, deepseekKey } = require('../lib/activity_web_config');
const { createDeepseek } = require('../lib/activity_web_deepseek');
const { fetchWebContent } = require('../lib/activity_article_content');
const { fetchDiscoveryArticle } = require('../lib/activity_web_publication');
const { createSourceBackoff } = require('../lib/activity_web_backoff');
const { runBatch } = require('../lib/activity_web_worker');
const webDao = require('../lib/queries/activity_web');
const { targets, history, linkedSince } = webDao;

const config = { organization: '海岚大学', projects: [1, 3, 4], dailyLimit: 2 };
const scopesFor = value => configuredWebScopes({ ACTIVITY_WEB_ENABLED: '1',
  ACTIVITY_WEB_SCOPES: JSON.stringify({ '10:20': value }) }, { error() {} });

test('web discovery requires opt-in, an explicit scope, a valid budget and its own key', async () => {
  assert.equal(configuredWebScopes({}).size, 0);
  assert.deepEqual(scopesFor(config).get('10:20'), config);
  assert.deepEqual(scopesFor({ ...config, groupFaces: false }).get('10:20'), config);
  assert.equal(scopesFor({ ...config, groupFaces: true }).get('10:20').groupFaces, true);
  for (const groupFaces of [1, 'true', 'false', null]) {
    assert.equal(scopesFor({ ...config, groupFaces }).size, 0);
  }
  assert.equal(scopesFor({ ...config, projects: 'all' }).get('10:20').projects, null);
  for (const bad of [{ projects: [] }, { projects: undefined }, { projects: [1, 0] }, { dailyLimit: 0 }, { org: 1 }]) {
    assert.equal(scopesFor({ ...config, ...bad }).size, 0);
  }
  await assert.rejects(deepseekKey({ OPENAI_API_KEY: 'wrong-provider' }), /MISSING_DEEPSEEK_KEY/);
  await assert.rejects(deepseekKey({ DEEPSEEK_API_KEY_FILE: 'relative', DEEPSEEK_API_KEY: 'fallback' }));
});

const name = '潮汐大讲堂 · 第十六期', date = '2026-06-01';
const hour = 3600000;
const title = '海岚大学第16期潮汐大讲堂开讲';
const lead = '6月1日，海岚大学举办第十六期潮汐大讲堂。';
const body = lead + '主讲报告题为《水下声学的边界》。科研团队带来深海浮标，现场演示如何用传感器测量海水盐度。学生分组完成了标定实验。';
const latest = lead + '参加本期活动的学生还参观了浮标研制车间，与工程师讨论实验数据。他们将整理一份面向中学生的科普手册。';
const url = 'https://news.example.org/story/1';
async function seed(db) {
  await addPhotoFields(db);
  await db.query(`UPDATE projects SET name=?,event_date=?,created_at='2025-01-01',description='原始描述不外发';
    INSERT INTO photos(id,project_id) VALUES(1,1),(2,2),(3,3),(4,4),(5,5)`, [name, date]);
}

function apiFor(base) {
  return async (p, body, status = body ? 201 : 200, headers = {}) => {
    const res = await fetch(base + '/api/activity-assets' + p, { method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(res.status, status, p);
    return res.json();
  };
}

function offlinePoll(t, { now, event, photos = [], lastSuccess = 0, createdAt = now - 140 * 24 * hour, rejected = [] }) {
  const state = { scope: '10:20', projectId: 1, eventId: 1, sectionId: null, fingerprint: 'fixture',
    round: lastSuccess ? 1 : 0, lastSuccess, failures: 0, lastNovelAt: 0, createdAt, event };
  const previous = [];
  t.mock.method(webDao, 'targets', async () => [{ ...state }]);
  t.mock.method(webDao, 'legacyPhotoEvidence', async () => []);
  t.mock.method(webDao, 'remaining', async () => 1);
  t.mock.method(webDao, 'refreshableCandidates', async () => []);
  t.mock.method(webDao, 'history', async () => ({ previous, confirmed: [] }));
  t.mock.method(webDao, 'linkedSince', async () => []);
  t.mock.method(webDao, 'rejectedEditions', async (_db, job) => job.eventId === 1 ? rejected : []);
  t.mock.method(webDao, 'unseen', async (_db, _job, links) => links);
  t.mock.method(webDao, 'reserve', async () => {});
  t.mock.method(webDao, 'finish', async (_db, job, _now, schedule, accepted) => {
    Object.assign(state, job, { nextRun: schedule(accepted) });
    previous.unshift(...accepted);
    return accepted.length;
  });
  const db = { async query(sql) {
    if (sql.includes('WITH distinctPhotos AS')) return [[{ day: event.date }]];
    assert.match(sql, /WITH numbered AS/);
    return [photos];
  } };
  return {
    state, previous,
    run: options => runBatch({ db, scopes: scopesFor(config), clock: () => now,
      comparePhotos: async () => new Map(), ...options }),
  };
}

for (const [failure, code, stage] of [
  ['search 400', 'HTTP_400', 'search'],
  ['review 400', 'HTTP_400', 'review'],
  ['missing sources', 'DISCOVERY_FAILED', 'search'],
  ['unreadable pages', 'DISCOVERY_FAILED', 'discovery'],
  ['invalid verdicts', 'DISCOVERY_FAILED', 'review'],
]) {
  test('gateway failure logs only the code and stage for ' + failure, async t => {
    const now = Date.parse('2026-06-04');
    const poll = offlinePoll(t, { now, createdAt: now - hour, event: { name, date, organization: config.organization } });
    const logs = [], calls = [];
    const apiKey = 'fixture-only';
    const provider = createDeepseek({ provider: 'lightingtheword', apiKey, fetchImpl: async endpoint => {
      const step = endpoint.endsWith('/responses') ? 'search' : 'review';
      calls.push(step);
      if (failure === step + ' 400') return new Response([apiKey, url, body].join(' '), { status: 400 });
      if (step === 'review') return Response.json({ choices: [{ message: { content: body } }] });
      return Response.json({ status: 'completed', output: failure === 'missing sources' ? [] : [
        { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [{ url }] } },
      ] });
    } });
    const result = await poll.run({ provider, logger: { error: (...args) => logs.push(args) },
      fetchArticle: async () => {
        if (failure === 'unreadable pages') throw Error(url);
        return { title, blocks: [{ type: 'paragraph', text: body }] };
      },
    });
    assert.deepEqual(result, { searched: 1, added: 0, failed: 1 });
    assert.deepEqual(calls, stage === 'review' ? ['search', 'review'] : ['search']);
    assert.equal(webDao.reserve.mock.callCount(), 1);
    assert.equal(poll.state.failures, 1);
    assert.equal(poll.state.lastSuccess, 0);
    assert.ok(poll.state.nextRun >= now + 24 * hour);
    assert.deepEqual(logs, [['[activity-web]', code, stage]]);
  });
}

test('only string error codes can trigger fallback or reach the logger', async t => {
  const poll = offlinePoll(t, { now: Date.parse('2026-06-04'), event: { name, date, organization: config.organization },
    photos: [1, 2, 3].map(id => ({ id, thumbUrl: 'thumb-' + id })) });
  const scopes = scopesFor({ ...config, listings: ['https://campus.example.org/news'] });
  const invalid = { toString: () => 'HTTP_503', url, body };
  for (const code of [invalid, 'HTTP_400', 'HTTP_401', 'HTTP_403', 'HTTP_429', 'REQUEST_FAILED', 'HTTP_503', 'TIMEOUT']) {
    const readListings = t.mock.fn(async () => []);
    const logs = [];
    const provider = { search: async () => { throw Object.assign(Error(body), { code, stage: url }); } };
    await poll.run({ provider, scopes, readListings, logger: { error: (...args) => logs.push(args) } });
    assert.equal(readListings.mock.callCount(), Number(code === 'HTTP_503' || code === 'TIMEOUT'));
    assert.deepEqual(logs, [['[activity-web]', code === invalid ? 'DISCOVERY_FAILED' : code, 'search']]);
  }
});

for (const code of ['HTTP_503', 'TIMEOUT', null]) {
  test('unreadable directory pages after ' + (code || 'a successful search') + ' keep the failure stage', async t => {
    const now = Date.parse('2026-06-04');
    const poll = offlinePoll(t, { now, event: { name, date, organization: config.organization },
      photos: [1, 2, 3].map(id => ({ id, thumbUrl: 'thumb-' + id })) });
    const scopes = scopesFor({ ...config, listings: ['https://campus.example.org/news'] });
    const calls = [], logs = [];
    const result = await poll.run({ scopes, logger: { error: (...args) => logs.push(args) },
      provider: { search: async () => {
        calls.push('search');
        if (code) throw Object.assign(Error(body), { code });
        return [];
      } },
      readListings: async () => { calls.push('list'); return [{ url, publishedAt: date }]; },
      fetchArticle: async () => { calls.push('article'); throw Error(url); },
    });
    assert.deepEqual(calls, ['search', 'list', 'article']);
    assert.deepEqual(result, { searched: 1, added: 0, failed: 1 });
    assert.equal(webDao.reserve.mock.callCount(), 1);
    assert.equal(poll.state.failures, 1);
    assert.equal(poll.state.lastSuccess, 0);
    assert.ok(poll.state.nextRun >= now + 24 * hour);
    assert.deepEqual(logs, [['[activity-web]', code || 'DISCOVERY_FAILED', code ? 'search' : 'discovery']]);
  });
}

test('revocation during reservation keeps the charge without searching or finishing', async t => {
  const poll = offlinePoll(t, { now: Date.parse('2026-06-04'), event: { name, date, organization: config.organization } });
  webDao.reserve.mock.mockImplementation(async () => {
    webDao.targets.mock.mockImplementation(async () => []);
  });
  const search = t.mock.fn(async () => []);
  const stats = await poll.run({ provider: { search } });
  assert.equal(webDao.reserve.mock.callCount(), 1);
  assert.equal(search.mock.callCount(), 0);
  assert.equal(webDao.finish.mock.callCount(), 0);
  assert.deepEqual(stats, { searched: 0, added: 0, failed: 0 });
});

test('a report unlinked during reservation cannot supply a search term', async t => {
  const now = Date.parse('2026-06-04');
  const poll = offlinePoll(t, { now, lastSuccess: now - 24 * hour, event: { name, date, organization: config.organization } });
  let confirmed = [{ title, plainText: body }];
  webDao.history.mock.mockImplementation(async () => ({ previous: [], confirmed }));
  webDao.reserve.mock.mockImplementation(async () => { confirmed = []; });
  const search = t.mock.fn(async () => []);
  await poll.run({ provider: { search } });
  assert.equal(webDao.reserve.mock.callCount(), 1);
  assert.equal(search.mock.callCount(), 0);
  assert.equal(webDao.finish.mock.callCount(), 0);
});

test('an approval-only search stops when its triggering report is unlinked during reservation', async t => {
  const now = Date.parse('2026-06-04');
  const poll = offlinePoll(t, { now, lastSuccess: now - 24 * hour, event: { name, date, organization: config.organization } });
  const approvedAt = now - hour;
  Object.assign(poll.state, { approvalOnly: true, approvalAt: approvedAt });
  const item = { assetId: 1, state: 'linked', approvedAt, publishedAt: '2026-06-04', plainText: latest };
  webDao.history.mock.mockImplementation(async () => ({ previous: [{ ...item }], confirmed: [] }));
  webDao.reserve.mock.mockImplementation(async () => { item.state = 'excluded'; });
  const search = t.mock.fn(async () => []);
  await poll.run({ provider: { search } });
  assert.equal(webDao.reserve.mock.callCount(), 1);
  assert.equal(search.mock.callCount(), 0);
  assert.equal(webDao.finish.mock.callCount(), 0);
});

test('verification uses only reports still confirmed after publisher reads', async t => {
  const poll = offlinePoll(t, { now: Date.parse('2026-06-04'), event: { name, date, organization: config.organization } });
  const retained = { title, plainText: latest, publishedAt: date };
  const approved = { title: '新确认稿', plainText: lead, publishedAt: date };
  let confirmed = [{ title, plainText: body }, retained];
  webDao.history.mock.mockImplementation(history);
  const reads = { candidates: 0, assets: 0, confirmed: 0 };
  const db = { async query(sql, params) {
    if (sql.includes('WITH numbered AS')) return [[]];
    if (sql.includes('FROM activity_web_candidates w')) { reads.candidates++; return [[]]; }
    if (sql.includes('AS assetId')) { reads.assets++; return [[]]; }
    reads.confirmed++;
    if (sql.includes('ROW_NUMBER()')) return [confirmed.map(row => ({ ...row, eventId: poll.state.eventId }))];
    assert.deepEqual(params, [poll.state.eventId, poll.state.scope]);
    assert.match(sql, /a\.event_id=\? AND e\.scope_key=\? AND a\.state='linked'/);
    assert.match(sql, /c\.plain_text<>''/);
    assert.match(sql, /ORDER BY a\.id DESC LIMIT 3/);
    return [confirmed];
  } };
  const verify = t.mock.fn(async () => []);
  const stats = await poll.run({
    db, provider: { search: async () => Array.from({ length: 10 }, (_, i) => ({ url: url + i, title })), verify },
    fetchArticle: async () => {
      confirmed = [approved, retained];
      return { blocks: [{ type: 'paragraph', text: lead }] };
    },
  });
  assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
  assert.equal(verify.mock.callCount(), 1);
  assert.deepEqual(verify.mock.calls[0].arguments[1], [approved, retained]);
  assert.deepEqual(reads, { candidates: 1, assets: 1, confirmed: 2 });
  assert.equal(webDao.linkedSince.mock.callCount(), 0, 'no verified candidate to compare');
  assert.equal(webDao.history.mock.callCount(), 1, 'the first-round query uses no confirmed terms');
});

test('a report linked during verification suppresses a reprint and preserves weekly polling', async t => {
  const now = Date.parse('2026-06-04T02:00:00Z');
  const poll = offlinePoll(t, { now, lastSuccess: now - 7 * 24 * hour,
    event: { name, date, organization: config.organization } });
  webDao.history.mock.mockImplementation(history);
  webDao.linkedSince.mock.mockImplementation(linkedSince);
  const pending = { assetId: 7, state: 'pending', title, url: url + '/manual', historyId: 41 };
  let linked = [];
  const db = { async query(sql, params) {
    if (sql.includes('WITH numbered AS') || sql.includes('FROM activity_web_candidates w')) return [[]];
    if (sql.includes('ROW_NUMBER()')) return [[]];
    if (sql.includes('AS assetId')) {
      assert.deepEqual(params, [poll.state.eventId, poll.state.eventId, poll.state.scope]);
      assert.match(sql, /MAX\(id\) FROM activity_history WHERE event_id=\?/);
      return [[pending]];
    }
    assert.deepEqual(params, [poll.state.eventId, pending.historyId, poll.state.scope]);
    assert.match(sql, /h\.id>\? AND h\.action='linked' AND a\.state='linked'/);
    assert.match(sql, /ORDER BY h\.id DESC LIMIT 60/);
    return [linked];
  } };
  const stats = await poll.run({
    db, provider: { search: async () => [{ url, title }], verify: async () => {
      linked = [{ ...pending, state: 'linked', plainText: body }];
      return [{ index: 0, sameEvent: true, evidence: lead }];
    } },
    fetchArticle: async () => ({ blocks: [{ type: 'paragraph', text: body }], publishedAt: '2026-06-04' }),
  });
  assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
  assert.equal(webDao.history.mock.callCount(), 1);
  assert.equal(webDao.linkedSince.mock.callCount(), 1);
  assert.equal(poll.state.lastNovelAt, 0);
  assert.ok(poll.state.nextRun - now >= 150 * hour);
});

test('a concurrent confirmation keeps only a reprint with independent album matches, without a boost', async t => {
  const now = Date.parse('2026-06-04T02:00:00Z');
  const photos = [1, 2, 3, 4].map(id => ({ id, day: date, thumbUrl: 'fixture-' + id }));
  const poll = offlinePoll(t, { now, photos, lastSuccess: now - 7 * 24 * hour,
    event: { name, date, organization: config.organization } });
  const links = [url, url + '/same', url + '/mirror', url + '/gallery'];
  const { byId } = require('../lib/activity_web_context').albumContext(photos);
  const linked = [];
  webDao.linkedSince.mock.mockImplementation(async () => linked);
  const stats = await poll.run({
    provider: {
      search: async () => links.map(url => ({ url, title })),
      verify: async () => links.map((_, index) => ({ index, sameEvent: true, evidence: lead })),
    },
    fetchArticle: async row => {
      if (row.url === url) linked.push({ title, url, plainText: body,
        imageUrls: [links[1] + '.jpg'], photoRefs: [byId.get(1).ref, byId.get(2).ref] });
      return { blocks: [{ type: 'paragraph', text: body }, { type: 'image', url: row.url + '.jpg' }],
        publishedAt: '2026-06-04' };
    },
    comparePhotos: async () => new Map(links.map(link => [link, link === links[2] ? [1, 2] : [3, 4]])),
  });
  assert.deepEqual(stats, { searched: 1, added: 1, failed: 0 });
  assert.equal(webDao.linkedSince.mock.callCount(), 1);
  assert.equal(poll.previous[0].url, links[3]);
  assert.equal(poll.previous[0].novel, false);
  assert.equal(poll.previous[0].photoEvidence.textCopy, true);
  assert.equal(poll.state.lastNovelAt, 0);
});

test('revocation during confirmed report refresh prevents verification and finish', async t => {
  const poll = offlinePoll(t, { now: Date.parse('2026-06-04'), event: { name, date, organization: config.organization } });
  const confirmed = [{ title, plainText: latest, publishedAt: date }];
  webDao.history.mock.mockImplementation(async () => ({ previous: [], confirmed }));
  const verify = t.mock.fn(async () => []);
  const db = { async query(sql) {
    if (sql.includes('WITH numbered AS')) return [[]];
    assert.match(sql, /a\.state='linked'/);
    webDao.targets.mock.mockImplementation(async () => []);
    return [confirmed];
  } };
  const stats = await poll.run({
    db, provider: { search: async () => [{ url, title }], verify },
    fetchArticle: async () => ({ blocks: [{ type: 'paragraph', text: lead }] }),
  });
  assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(webDao.finish.mock.callCount(), 0);
});

for (const [stage, allowedReads, refill] of [
  ['during search', 0, false],
  ['after the first pair of pages', 2, false],
  ['before URL-only refill', 4, true],
  ['before image comparison', 4, false],
]) {
  test('album access revoked ' + stage + ' stops new work and keeps the reservation', async t => {
    const poll = offlinePoll(t, { now: Date.parse('2026-06-04'), event: { name, date, organization: config.organization },
      photos: [{ id: 1, day: date, thumbUrl: 'fixture' }] });
    const denied = t.mock.fn(async () => []);
    const revoke = () => webDao.targets.mock.mockImplementation(denied);
    let reads = 0, comparisons = 0, verifies = 0;
    const stats = await poll.run({
      provider: {
        search: async () => {
          if (!allowedReads) revoke();
          return Array.from({ length: 8 }, (_, i) => ({ url: url + '/' + i, title: refill ? '' : title }));
        },
        verify: async () => { verifies++; return []; },
      },
      fetchArticle: async row => {
        if (++reads === allowedReads) revoke();
        if (refill && reads === 1) throw Error('NO_VERIFIED_ARTICLE');
        return { title, blocks: [{ type: 'paragraph', text: body }, { type: 'image', url: row.url + '.jpg' }] };
      },
      comparePhotos: async () => { comparisons++; return new Map(); },
    });
    assert.deepEqual({ reads, comparisons, verifies }, { reads: allowedReads, comparisons: 0, verifies: 0 });
    assert.equal(denied.mock.callCount(), 1, 'concurrent readers share the check and stop on denial');
    assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
    assert.equal(webDao.reserve.mock.callCount(), 1);
    assert.equal(webDao.finish.mock.callCount(), 0);
  });
}

test('cached image refresh rechecks album access after loading pending pages', async t => {
  const now = Date.parse('2026-06-04');
  const poll = offlinePoll(t, { now, lastSuccess: now - 24 * hour, event: { name, date, organization: config.organization },
    photos: [{ id: 1, day: date, thumbUrl: 'fixture' }] });
  webDao.refreshableCandidates.mock.mockImplementation(async () => {
    webDao.targets.mock.mockImplementation(async () => []);
    return [{ url, plainText: body, blocks: [{ type: 'image', url: url + '.jpg' }] }];
  });
  const comparePhotos = t.mock.fn(async () => new Map());
  const stats = await poll.run({ comparePhotos });
  assert.equal(comparePhotos.mock.callCount(), 0);
  assert.equal(webDao.reserve.mock.callCount(), 0);
  assert.deepEqual(stats, { searched: 0, added: 0, failed: 0 });
});

test('URL-only discovery skips list pages and verifies publisher titles within one search', async t => {
  const poll = offlinePoll(t, { now: Date.parse('2026-06-04'),
    event: { name: '深海科技交流日', date, organization: config.organization } });
  let queries = 0, titles;
  const provider = {
    search: async () => {
      queries++;
      return Array.from({ length: 8 }, (_, i) => ({ url: 'https://publisher.example.org/' + i, title: '' }));
    },
    verify: async (_, __, rows) => { titles = rows.map(r => r.title); return []; },
  };
  const fetchArticle = async ({ url }) => {
    if (url.endsWith('0')) throw Error('NO_VERIFIED_ARTICLE');
    return { title: '原文' + url.at(-1), blocks: [{ type: 'paragraph', text: '新闻内容' }] };
  };
  assert.deepEqual(await poll.run({ provider, fetchArticle }), { searched: 1, added: 0, failed: 0 });
  assert.deepEqual(titles, ['原文1', '原文2', '原文3', '原文4']);
  assert.equal(queries, 1);
  assert.equal(webDao.history.mock.callCount(), 1, 'no confirmed text to recheck');
});

test('reprints compete using their own photo matches within one bounded discovery round', async t => {
  const photo = (id, sectionId, sectionName) => ({ id, sectionId, sectionName, day: date, thumbUrl: 'fixture-' + id });
  const now = Date.parse('2026-06-04');
  const poll = offlinePoll(t, { now, event: { name: '活动现场', date, organization: config.organization },
    photos: [photo(1, 11, '课程展演'), photo(2, 12, '实验操作'), photo(3, 12, '实验操作')] });
  const quote = '6月1日，海岚大学举办深海科技交流日';
  const copy = quote + '。团队展示了深海实验装置，现场演示声学测量。';
  const links = Array.from({ length: 5 }, (_, i) => 'https://publisher' + i + '.example.org/article');
  let independentMatches = [2];
  const downloads = [], checked = [];
  let comparisons = 0;
  const provider = {
    search: async () => links.map((url, i) => ({ url, title: '校园科技日侧记 ' + i, publishedAt: date })),
    verify: async (_event, _confirmed, rows) => {
      checked.push(rows);
      return rows.map((row, index) => ({ index, sameEvent: row.plainText === copy, evidence: quote })).reverse();
    },
  };
  const fetchArticle = async ({ url }) => {
    downloads.push(url);
    return { blocks: [{ type: 'paragraph', text: links.indexOf(url) < 2 ? copy : '另一条无关的合成消息。' },
      { type: 'image', url: url + '/photo.jpg' }] };
  };
  const comparePhotos = async ({ pages }) => {
    comparisons++;
    assert.equal(pages.length, 4);
    assert.deepEqual(pages.slice(0, 2).map(row => row.url), links.slice(0, 2));
    return new Map([[links[0], [1]], [links[1], independentMatches]]);
  };
  const run = () => poll.run({ provider, fetchArticle, comparePhotos });
  assert.deepEqual(await run(), { searched: 1, added: 0, failed: 0 }, 'separate one-photo matches may not be combined');
  independentMatches = [1, 2];
  assert.deepEqual(await run(), { searched: 1, added: 1, failed: 0 });
  assert.equal(checked[1][0].signals.photos, 2);
  assert.equal(poll.previous[0].url, links[1]);
  assert.equal(poll.previous[0].blocks[1].url, links[1] + '/photo.jpg');
  assert.equal(poll.previous[0].photoRefs.length, 2);
  assert.equal(comparisons, 2);
  assert.equal(downloads.length, 8);
  assert.equal(checked.length, 2);
});

test('a publisher-dated new article wakes an old album, while undated material and reprints do not restart cadence', async t => {
  const now = Date.parse('2026-10-19T02:00:00Z');
  const poll = offlinePoll(t, { now, lastSuccess: now - 7 * 24 * hour, createdAt: now - 133 * 24 * hour,
    event: { name, date, organization: config.organization } });
  const quote = '2026年6月1日，海岚大学举办第十六期潮汐大讲堂。';
  let result = { url, title, publishedAt: '2026-06-02' };
  const provider = {
    search: async () => [result],
    verify: async () => [{ index: 0, sameEvent: true, evidence: quote }],
  };
  const articles = [quote + '实验团队在现场展示了水下测绘的完整步骤。',
    quote + '参会师生围绕海洋装备的长期监测和维护交换了意见，随后开展了分组交流。'];
  let article = articles[0], sourceDay = '2026-06-02';
  const run = (clock = () => now) => poll.run({ provider, clock, fetchArticle: async () =>
    ({ blocks: [{ type: 'paragraph', text: article }], publishedAt: sourceDay }) });
  assert.equal((await run()).added, 1, 'a verified dated backfill is still retained');
  assert.equal(poll.state.lastNovelAt, 0);
  assert.ok(poll.state.nextRun - now >= 150 * hour);

  const later = now + 7 * 24 * hour;
  result = { url: 'https://publisher.example.org/undated', title };
  article = articles[1];
  sourceDay = null;
  assert.deepEqual(await run(() => later), { searched: 1, added: 1, failed: 0 });
  assert.equal(poll.state.lastNovelAt, 0);
  assert.equal(poll.previous[0].publishedAt, null, 'the verified event date is not a publication date');
  result = { ...result, url: 'https://syndicated.example.org/dated-reprint' };
  sourceDay = '2026-10-26';
  assert.equal((await run(() => later)).added, 0);
  assert.equal(poll.state.lastNovelAt, 0);

  result = { ...result, url: 'https://publisher.example.org/new-story' };
  article = quote + '校档案馆公布仪器原型，此次首次展示了三代浮标的设计手稿。与会人员整理了手稿的作者名单。';
  assert.equal((await run(() => later)).added, 1);
  assert.equal(poll.state.lastNovelAt, later);
  assert.equal(poll.state.nextRun, later + 12 * hour);

});

test('a rejected web edition needs a complete matching gallery and exact occurrence to suppress a rewrite', async t => {
  const { albumContext, supportFor } = require('../lib/activity_web_context');
  const now = Date.parse('2026-10-19T02:00:00Z');
  const day = '2026-10-18';
  const event = { name, date: day, organization: config.organization };
  const photos = [1, 2, 3].map(id => ({ id, day, sectionId: id, thumbUrl: 'fixture-' + id }));
  const evidence = '2026年10月18日，海岚大学举办第十六期潮汐大讲堂。';
  const original = evidence + '报告团队展示了深海浮标和声学探测流程，现场演示如何校准仪器。';
  const rewrite = evidence + '全校师生在会议厅聆听讲座，并互相交流，来访学生随后参观海洋装备展厅。';
  const photoRefs = supportFor(albumContext(photos), original, [1, 2], day).refs;
  const rejected = [{ title, evidence, plainText: original, publishedAt: day, imageCount: 2,
    discoveredAt: now - 120 * hour, excludedAt: now - 12 * hour, photoRefs: JSON.stringify(photoRefs) }];
  const poll = offlinePoll(t, { now, event, photos, lastSuccess: now - 24 * hour, rejected });
  let results = [{ url: 'https://mirror.example.org/rewrite', title }];
  let matched = [1, 2], verifies = 0;
  const run = () => poll.run({
    provider: { search: async () => results, verify: async () => {
      verifies++;
      return [{ index: 0, sameEvent: true, evidence }];
    } },
    fetchArticle: async () => ({ blocks: [{ type: 'paragraph', text: rewrite },
      ...[1, 2].map(id => ({ type: 'image', url: 'https://mirror.example.org/image-' + id }))] }),
    comparePhotos: async () => new Map([[results[0].url, matched]]),
  });
  assert.deepEqual(await run(), { searched: 1, added: 0, failed: 0 });
  assert.equal(verifies, 0);
  assert.equal(poll.state.lastNovelAt, 0);

  results = [{ url: 'https://mirror.example.org/new-edition', title, publishedAt: '2026-10-19' }];
  assert.equal((await run()).added, 1, 'a newer dated edition may reuse the gallery');
  poll.previous.length = 0;

  results = [{ url: 'https://mirror.example.org/different-selection', title }];
  matched = [1, 3];
  assert.equal((await run()).added, 1, 'a different gallery survives');
  poll.previous.length = 0;
  matched = [1, 2];
  poll.state.eventId = 2;
  assert.equal((await run()).added, 1, 'an exclusion in another event cannot veto');
});

test('a previously cached same-gallery rewrite disappears from review and remains available to manual linking', async () => {
  const { albumContext, supportFor } = require('../lib/activity_web_context');
  const eventId = 5, projectId = 3, scope = '10:20';
  const evidence = '2026年6月1日，海岚大学举办第十六期潮汐大讲堂。';
  const original = evidence + '主讲报告围绕实验室仪器的校准与维护。';
  const plainText = evidence + '活动还包括集体参观、小组演示以及主题讨论。';
  const photo = id => ({ id, sectionId: id, day: date, thumbUrl: 'fixture-' + id });
  const photos = [photo(1), photo(2)];
  const photoRefs = JSON.stringify(supportFor(albumContext(photos), original, [1, 2], date).refs);
  const discoveredAt = Date.parse('2026-06-02T02:00:00Z');
  const rejected = { title, evidence, plainText: original, photoRefs, imageCount: 2, discoveredAt };
  const manualUrl = 'https://rewrite.example.org/story';
  const candidate = { eventId, projectId, url: manualUrl, title, evidence, plainText, completeText: 1,
    partial: 0, imageCount: 2, photoRefs, discoveredAt: discoveredAt + 12 * hour, reportKey: 'fixture' };
  let rejectionReads = 0;
  const ctx = { scope, web: { organization: config.organization } };
  const db = { async query(sql, params) {
    if (sql.includes('LEFT JOIN activity_web_polls')) return [[{ eventId, projectId, eventDate: date, name }]];
    if (sql.includes('JOIN activity_web_candidates w ON w.project_id')) return [[candidate]];
    if (sql.includes('ROW_NUMBER() OVER (PARTITION BY a.event_id')) return [[]];
    if (sql.includes('WITH numbered AS')) return [photos];
    if (sql.includes('FROM activity_assets a JOIN activity_events e') && sql.includes('JSON_SEARCH')) {
      rejectionReads++;
      assert.match(sql, /a.event_id=\? AND a.state='excluded' AND e.scope_key=\?/);
      assert.match(sql, /w.scope_key=e.scope_key AND w.project_id=\?/);
      assert.deepEqual(params.slice(0, 3), [eventId, scope, projectId]);
      return [[rejected]];
    }
    throw Error(sql);
  } };
  const exclusions = new Map([[eventId, new Set(['url:https://publisher.example.org/original'])]]);
  assert.deepEqual(await webDao.recommendations(db, ctx, { eventId }, { exclusions }), []);
  assert.equal(rejectionReads, 1);
  const [manual] = await webDao.recommendations(db, ctx, { eventId }, { manualUrl });
  assert.equal(manual.url, manualUrl);
  assert.equal(rejectionReads, 1);

  candidate.plainText += '更新说明：增加了观众的现场反馈。';
  assert.equal((await webDao.recommendations(db, ctx, { eventId }, { exclusions })).length, 1);
  candidate.plainText = plainText;
  photos[1] = { ...photos[1], thumbUrl: 'replacement' };
  assert.equal((await webDao.recommendations(db, ctx, { eventId }, { exclusions })).length, 1);
});

function pollDatabase() {
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.function('GREATEST', (a, b) => Math.max(a, b));
  sqlite.function('FLOOR', Math.floor);
  sqlite.function('SHA2', (value, _bits) => value == null ? null : createHash('sha256').update(value).digest('hex'));
  sqlite.function('CONCAT', (a, b) => a + b);
  sqlite.function('CONCAT_WS', { varargs: true }, (separator, ...parts) => parts.filter(part => part != null).join(separator));
  sqlite.function('CRC32', require('node:zlib').crc32);
  sqlite.function('CONV', (value, from, to) => parseInt(value, from).toString(to));
  sqlite.function('DATEDIFF', (a, b) => (Date.parse(a) - Date.parse(b)) / 86400000);
  sqlite.function('UNIX_TIMESTAMP', value => Date.parse(value) / 1000);
  sqlite.function('DATE_FORMAT', (value, _format) => value);
  sqlite.function('FROM_UNIXTIME', seconds => new Date(seconds * 1000).toISOString());
  sqlite.function('SUBSTRING_INDEX', (value, _separator, _count) => value);
  sqlite.function('REGEXP', (_pattern, _value) => 0);
  sqlite.function('JSON_UNQUOTE', value => String(value));
  sqlite.exec(`
    CREATE TABLE projects (id, name, created_at, description, event_date, organization_id, unit_id, restricted_to_user_id);
    CREATE TABLE photos (id, project_id, timeline_section_id,type DEFAULT 'image',organization_id DEFAULT 10,
      unit_id DEFAULT 20,playback_url,url,thumb_url,activity_media_version DEFAULT 0,updated_at DEFAULT '2026-06-01');
    CREATE TABLE activity_history (id,event_id,asset_id,action,created_at);
    CREATE TABLE activity_assets (id,event_id,state,source_url,published_at,url_hash);
    CREATE TABLE activity_web_candidates (scope_key,project_id,event_id,fingerprint,source_url,candidate_key,blocks,discovered_at);
    CREATE TABLE activity_web_reviews (asset_id,candidate_key);
    CREATE TABLE activity_web_photo_evidence (candidate_key,photo_refs);
    CREATE TABLE activity_albums (project_id, event_id, detached, section_id);
    CREATE TABLE activity_events (id, scope_key, name, event_date);
    CREATE TABLE project_timeline_sections (id, project_id, name);
    CREATE TABLE activity_web_polls (
      scope_key, project_id, event_id, fingerprint, next_run, quota_day, last_photo, quota_used,
      last_success DEFAULT 0, last_novel DEFAULT 0, round_no DEFAULT 0, failures DEFAULT 0,
      last_visual_at DEFAULT 0,last_visual_photo DEFAULT 0,
      PRIMARY KEY (scope_key,project_id,event_id));
    INSERT INTO projects VALUES (1,'潮汐大讲堂第十六期','2026-06-03','','2026-06-01',10,20,NULL);
    INSERT INTO photos(id,project_id,timeline_section_id) VALUES (1,1,NULL);
  `);
  const db = {
    async beginTransaction() { sqlite.exec('BEGIN'); },
    async commit() { sqlite.exec('COMMIT'); },
    async rollback() { sqlite.exec('ROLLBACK'); },
    async query(sql, args) {
      if (/SELECT w.title,w.source_url|WITH numbered AS|SELECT w.candidate_key AS reportKey/.test(sql)) return [[]];
      const dialect = sql.replace('IGNORE INDEX (PRIMARY)', '')
        .replace(/LEFT\(([\w.]+),(\d+)\)/g, 'SUBSTR($1,1,$2)')
        .replace('ON DUPLICATE KEY UPDATE', 'ON CONFLICT(scope_key,project_id,event_id) DO UPDATE SET')
        .replace(/VALUES\((\w+)\)/g, 'excluded.$1');
      const statement = sqlite.prepare(dialect);
      if (sql.startsWith('INSERT')) return [statement.run(...args)];
      return [statement.all(...args)];
    },
  };
  return { db, sqlite };
}

test('a queued album made private during an earlier search leaves quota for the next album', async t => {
  const { db, sqlite } = pollDatabase();
  t.after(() => sqlite.close());
  sqlite.exec(`
    INSERT INTO projects VALUES (2,'海洋考察交流日','2026-06-03','','2026-06-01',10,20,NULL),
      (3,'深海科技交流日','2026-06-03','','2026-06-01',10,20,NULL);
    INSERT INTO photos(id,project_id) VALUES (2,2),(3,3);
  `);
  const scopes = new Map([['10:20', { organization: config.organization, dailyLimit: 2 }]]);
  const queries = [];
  const result = await runBatch({ db, scopes, clock: () => Date.parse('2026-06-04T01:00:00Z'),
    provider: { search: async query => {
      queries.push(query);
      if (queries.length === 1) sqlite.exec('UPDATE projects SET restricted_to_user_id=7 WHERE id=2');
      return [];
    } },
  });
  assert.deepEqual(result, { searched: 2, added: 0, failed: 0 });
  assert.match(queries[0], /深海科技交流日/);
  assert.match(queries[1], /潮汐大讲堂/);
  const polls = sqlite.prepare('SELECT project_id,quota_used FROM activity_web_polls ORDER BY project_id').all();
  assert.deepEqual(polls.map(row => [row.project_id, row.quota_used]), [[1, 1], [3, 1]]);
});

test('losing album access while reading the publisher prevents a subsequent verification request', async t => {
  const { db, sqlite } = pollDatabase();
  t.after(() => sqlite.close());
  t.mock.method(webDao, 'unseen', async (_db, _job, links) => links);
  const scopes = new Map([['10:20', { organization: config.organization, dailyLimit: 2 }]]);
  const first = Date.parse('2026-06-04T01:00:00Z');
  let verified = 0;
  const run = now => runBatch({ db, scopes, clock: () => now,
    provider: {
      search: async () => [{ url, title }],
      verify: async () => { verified++; return []; },
    },
    fetchArticle: async () => {
      if (now === first) sqlite.exec('UPDATE projects SET restricted_to_user_id=7 WHERE id=1');
      return { blocks: [{ type: 'paragraph', text: body }] };
    },
  });
  assert.deepEqual(await run(first), { searched: 1, added: 0, failed: 0 });
  assert.equal(verified, 0);
  const poll = sqlite.prepare('SELECT * FROM activity_web_polls').get();
  assert.equal(poll.quota_used, 1);
  assert.equal(poll.last_success, 0);
  sqlite.exec('UPDATE projects SET restricted_to_user_id=NULL WHERE id=1');
  assert.equal((await run(first + 12 * hour - 1)).searched, 0);
  assert.equal((await run(first + 12 * hour)).searched, 1);
  assert.equal(verified, 1);
});

test('an album without a first query wakes once when new photos enable date search', async t => {
  const { db, sqlite } = pollDatabase();
  t.after(() => sqlite.close());
  sqlite.exec("UPDATE projects SET name='活动'; UPDATE photos SET thumb_url='one'");
  const query = db.query;
  db.query = async (sql, args) => {
    if (sql.startsWith('WITH numbered AS')) {
      return [sqlite.prepare('SELECT id,thumb_url AS thumbUrl FROM photos WHERE project_id=?').all(args[0])];
    }
    if (sql.startsWith('WITH distinctPhotos AS')) return [[]];
    return query(sql, args);
  };
  const scopes = new Map([['10:20', { organization: config.organization, dailyLimit: 5 }]]);
  const search = t.mock.fn(async () => []);
  const first = Date.parse('2026-06-04T01:00:00Z');
  const run = minutes => runBatch({ db, scopes, clock: () => first + minutes * 60000, provider: { search } });
  const poll = () => sqlite.prepare('SELECT * FROM activity_web_polls').get();

  assert.equal((await run(0)).searched, 0);
  assert.equal(poll().last_success, 0);
  assert.equal(poll().quota_used, 0);
  sqlite.exec("INSERT INTO photos(id,project_id,thumb_url) VALUES (2,1,'two')");
  assert.equal((await run(5)).searched, 0);
  assert.equal(poll().quota_used, 0);
  assert.deepEqual(await targets(db, '10:20', scopes.get('10:20'), { now: first + 6 * 60000, limit: 3 }), [],
    'an insufficient update should not occupy the next batch');
  sqlite.exec("INSERT INTO photos(id,project_id,thumb_url) VALUES (3,1,'three')");
  assert.equal((await run(10)).searched, 1);
  assert.match(search.mock.calls[0].arguments[0], /海岚大学 2026年6月1日/);
  assert.equal((await run(15)).searched, 0);
  assert.equal(search.mock.callCount(), 1);
  assert.equal(poll().quota_used, 1);
});

test('a charged interruption survives a restart and new photos until the 12h floor', async () => {
  const { db, sqlite } = pollDatabase();
  const settings = { organization: config.organization, dailyLimit: 5 };
  const scopes = new Map([['10:20', settings]]);
  const now = Date.parse('2026-06-04T01:00:00Z');
  let active = true, paid = 0;
  const search = async () => { paid++; active = false; return []; };
  const run = (at, search) => runBatch({ db, scopes, clock: () => at, active: () => active,
    provider: { search }, logger: { error() {} } });
  const poll = () => sqlite.prepare('SELECT * FROM activity_web_polls').get();
  try {
    await run(now, async () => []);
    assert.equal(poll().last_success, now);
    await run(now + 12 * hour, search);
    assert.equal(paid, 1);
    assert.equal(poll().quota_used, 2);
    assert.equal(poll().last_success, now, 'reserve does not masquerade as success');
    assert.equal(poll().next_run, now + 24 * hour);

    active = true;
    sqlite.exec('INSERT INTO photos(id,project_id,timeline_section_id) VALUES (2,1,NULL)');
    await run(now + 12 * hour + 5 * 60000, search);
    await run(now + 24 * hour - 1, search);
    sqlite.exec("INSERT INTO activity_events VALUES (3,'10:20','潮汐大讲堂第十六期','2026-06-01'); INSERT INTO activity_albums VALUES (1,3,0,NULL)");
    await run(now + 24 * hour - 1, search);
    assert.equal(paid, 1, 'a new whole-album binding also observes the unfinished reservation');
    sqlite.exec('DELETE FROM activity_albums');

    await run(now + 24 * hour, async () => { paid++; throw Error('fixture provider failure'); });
    assert.equal(paid, 2);
    assert.equal(poll().failures, 1);
    assert.equal(poll().last_success, now);
    assert.ok(poll().next_run > now + 36 * hour);
    sqlite.exec('INSERT INTO photos(id,project_id,timeline_section_id) VALUES (3,1,NULL)');
    await run(poll().next_run - 1, search);
    assert.equal(paid, 2, 'a completed failure retains its normal backoff');
    const retryAt = poll().next_run;
    await run(retryAt, search);
    assert.equal(paid, 3);
    assert.equal((await targets(db, '10:20', settings, { projectId: 1 }))[0].failures, 1);
    active = true;
    await run(retryAt + 12 * hour - 1, search);
    assert.equal(paid, 3);
    await run(retryAt + 12 * hour, async () => { paid++; return []; });
    assert.equal(paid, 4);
    assert.equal(poll().last_success, retryAt + 12 * hour);
    assert.equal(poll().failures, 0);
  } finally {
    sqlite.close();
  }
});

test('reattached albums in backoff leave a batch slot for a due 12h poll', async t => {
  const { db, sqlite } = pollDatabase();
  t.after(() => sqlite.close());
  const settings = { organization: config.organization, dailyLimit: 10 };
  const scopes = new Map([['10:20', settings]]);
  const first = Date.parse('2026-06-04T01:00:00Z');
  const fail = async () => { throw Error('offline'); };
  const run = (now, search) => runBatch({ db, scopes, clock: () => now, provider: { search }, logger: { error() {} } });
  sqlite.exec(`
    INSERT INTO projects VALUES (2,'海洋考察交流日','2026-06-03','','2026-06-01',10,20,NULL),
      (3,'深海科技交流日','2026-06-03','','2026-06-01',10,20,NULL);
    INSERT INTO photos(id,project_id) VALUES (2,2),(3,3);
  `);
  assert.equal((await run(first, fail)).failed, 3);
  sqlite.exec(`
    INSERT INTO activity_events SELECT id,'10:20',name,event_date FROM projects;
    INSERT INTO activity_albums SELECT id,id,0,NULL FROM projects;
  `);
  assert.equal((await run(first + 5 * 60000, fail)).searched, 0);
  sqlite.exec('UPDATE activity_albums SET detached=1');
  const retry = sqlite.prepare('SELECT MAX(next_run) AS due FROM activity_web_polls').get().due;
  assert.equal((await run(retry, fail)).failed, 3);
  sqlite.exec(`
    INSERT INTO projects VALUES (4,'蓝鲸保护交流日','2026-06-04','','2026-06-01',10,20,NULL);
    INSERT INTO photos(id,project_id) VALUES (4,4);
  `);
  const search = t.mock.fn(async () => []);
  assert.equal((await run(retry, search)).searched, 1);
  sqlite.exec('UPDATE activity_albums SET detached=0');
  assert.equal((await run(retry + 12 * hour - 1, search)).searched, 0);
  assert.equal((await run(retry + 12 * hour, search)).searched, 1);
  assert.match(search.mock.calls[1].arguments[0], /蓝鲸保护交流日/);

  const { due } = sqlite.prepare('SELECT next_run AS due FROM activity_web_polls WHERE project_id=1 AND event_id=0').get();
  const jobs = now => targets(db, '10:20', settings, { projectId: 1, now, limit: 3 });
  assert.deepEqual(await jobs(due - 1), []);
  const [resumed] = await jobs(due);
  assert.equal(resumed.due, true);
  assert.equal(resumed.failures, 2);
});

test('new albums run immediately, then wait at least 12h even with legacy deadlines', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async pool => {
    const db = await pool.getConnection();
    try {
      await seed(db);
      const now = Date.parse('2026-06-04T00:00:00Z');
      await db.query('UPDATE projects SET created_at=FROM_UNIXTIME(?) WHERE id=1', [now / 1000]);
      const due = async at => (await targets(db, '10:20', config, { now: at, limit: 3 })).filter(job => job.due).length;
      const first = await runBatch({ db, scopes, clock: () => now, provider: { search: async () => [] } });
      assert.equal(first.searched, 1);
      const [[poll]] = await db.query('SELECT next_run FROM activity_web_polls');
      assert.equal(poll.next_run, now + 12 * hour);

      for (const hours of [2, 6]) {
        await db.query('UPDATE activity_web_polls SET next_run=?', [now + hours * hour]);
        assert.equal(await due(now + hours * hour), 0);
        assert.equal(await due(now + 12 * hour - 1), 0);
        assert.equal(await due(now + 12 * hour), 1);
      }

      await db.query('UPDATE activity_web_polls SET failures=1,next_run=?', [now + 24 * hour]);
      await db.query('INSERT INTO photos(id,project_id) VALUES(99,1)');
      assert.equal(await due(now + 12 * hour), 0, 'photos cannot bypass backoff');
      assert.equal(await due(now + 24 * hour), 1);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('pasting a discovered link reuses its archive and removing it keeps it out of later web rounds', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async (pool, base) => {
    const api = apiFor(base), db = await pool.getConnection();
    try {
      await seed(db);
      let now = Date.parse('2026-06-04');
      const downloads = [];
      const run = () => runBatch({ db, scopes, clock: () => now,
        provider: {
          search: async () => [{ title, url, publishedAt: date }],
          verify: async () => [{ index: 0, sameEvent: true, evidence: lead }],
        },
        fetchArticle: async row => {
          downloads.push(row.url);
          return { blocks: [{ type: 'paragraph', text: body }] };
        } });
      assert.equal((await run()).added, 1);
      const rail = '/albums/1/articles';
      const saved = await api(rail, { title: '手动粘贴', url: url + '?utm_source=test', channel: '其他' });
      const { articles, editableEvents: [event] } = await api(rail);
      assert.equal(articles[0].title, title);
      assert.equal(articles[0].sourceLabel, '全网报道');
      const item = rail + '/' + saved.id;
      assert.equal((await api(item)).blocks[0].text, body);
      const scope = { eventId: event.id, version: event.version };
      const remove = await fetch(base + '/api/activity-assets' + item, { method: 'DELETE',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(scope) });
      assert.equal(remove.status, 200);
      assert.equal((await api(rail)).pendingWeb, undefined);
      const [job] = await targets(db, '10:20', config, { projectId: 1 });
      assert.deepEqual((await history(db, job)).confirmed, []);
      assert.equal((await run()).searched, 0, 'creating a whole-album event must not immediately repeat the unbound search');
      now += 12 * hour;
      assert.deepEqual(await run(), { searched: 0, added: 0, failed: 0 });
      const [[schedule]] = await db.query('SELECT next_run FROM activity_web_polls WHERE event_id=?', [event.id]);
      now = Number(schedule.next_run);
      assert.deepEqual(await run(), { searched: 1, added: 0, failed: 0 });
      assert.deepEqual(downloads, [url]);
      assert.deepEqual((await api('/events/' + event.id + '/candidates')).candidates, []);
      await api(rail, { ...scope, url, previousState: 'excluded' });
      assert.equal((await history(db, job)).confirmed[0].plainText, body);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('a WeChat result from web discovery keeps the verified layout through review without sending markup to the model', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async (pool, base) => {
    const api = apiFor(base);
    const db = await pool.getConnection();
    try {
      await seed(db);
      const event = await api('/albums/1/events', { name, date });
      const path = '/events/' + event.id;
      const url = 'https://mp.weixin.qq.com/s/web-report';
      let reads = 0;
      const provider = {
        search: async () => [{ url, title, publishedAt: date }],
        verify: async (event, confirmed, pages) => {
          assert.doesNotMatch(JSON.stringify(pages), /style|#136|layout|mmbiz/);
          return [{ index: 0, sameEvent: true, evidence: lead }];
        },
      };
      const fetchArticle = row => fetchWebContent(row, async target => {
        reads++;
        const html = '<h1 id="activity-name">' + title + '</h1><div id="js_content">' +
          '<p style="color:#136">' + body + '</p><img data-src="https://mmbiz.qpic.cn/news/640"></div>';
        const response = Readable.from([Buffer.from(html)]);
        response.headers = { 'content-type': 'text/html' };
        response.statusCode = 200;
        return { response, url: target };
      });
      const result = await runBatch({ db, scopes, provider, fetchArticle, clock: () => Date.parse('2026-06-04T00:00:00Z') });
      assert.equal(result.added, 1);
      const [row] = (await api(path + '/candidates')).candidates;
      assert.equal(row.layout, undefined);
      const saved = await api(path + '/assets', { reportKey: row.reportKey, state: 'linked', layout: '<script></script>' });
      const copy = await api('/albums/1/articles/' + saved.id);
      assert.match(copy.layout, /color:\s*#136/);
      assert.doesNotMatch(copy.layout, /mmbiz|script/i);
      assert.equal(copy.blocks[0].text, body);
      assert.equal(reads, 1);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('discovery → private suggestions → manual confirmation → ordered archive → scoped search and next round', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async (pool, base) => {
    const api = apiFor(base);
    const db = await pool.getConnection();
    try {
      await seed(db);
      const event = await api('/albums/1/events', { name, date });
      const path = '/events/' + event.id;
      const queries = [], checks = [], downloads = [];
      let now = Date.parse('2026-06-04T00:00:00Z');
      let results = [{ url, title, date: '2026-06-03', content: '不可信的搜索摘要' }];
      const provider = createDeepseek({ apiKey: 'fixture-only', fetchImpl: async (endpoint, opts) => {
        const payload = JSON.parse(opts.body);
        if (endpoint.endsWith('/search')) {
          queries.push(payload.query);
          return Response.json({ results });
        }
        checks.push(JSON.parse(payload.messages[1].content));
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          verdicts: [{ index: 0, sameEvent: true, evidence: lead }],
        }) } }] });
      } });
      const fetchArticle = row => fetchDiscoveryArticle(row, { now, open: async target => {
        downloads.push(target);
        const text = target === url ? body : latest;
        const published = results.find(result => result.url === target)?.date;
        const html = '<head><meta property="article:published_time" content="' + published + '"></head><article><h1>' +
          row.title + '</h1><p>' + text +
          '</p><img data-src="/a.jpg"><p>海上实验记录和志愿者讲解纪实。</p></article>';
        const response = Readable.from([Buffer.from(html)]);
        response.headers = { 'content-type': 'text/html' };
        response.statusCode = 200;
        return { response, url: target };
      } });
      const run = () => runBatch({ db, scopes, provider, fetchArticle, clock: () => now });
      const state = async () => (await db.query('SELECT * FROM activity_web_polls'))[0][0];
      assert.deepEqual(await run(), { searched: 1, added: 1, failed: 0 });
      assert.equal((await run()).searched, 0);
      assert.equal((await state()).last_novel, 0);
      assert.deepEqual(downloads, [url]);
      assert.doesNotMatch(JSON.stringify(checks), /原始描述|不可信的搜索摘要|a\.jpg/);
      assert.equal((await api('/albums/1/articles')).articles.length, 0);
      assert.equal((await api('/albums/1/articles')).pendingWeb, 1);
      assert.equal((await api('/albums/1/articles', null, 200, { 'x-test-role': 'contributor', 'x-test-user': '8' })).pendingWeb, undefined);
      await api(path + '/candidates', null, 403, { 'x-test-role': 'contributor', 'x-test-user': '8' });
      await api(path + '/candidates', null, 404, { 'x-test-unit': '30' });
      const [row] = (await api(path + '/candidates')).candidates;
      assert.equal(row.url, url);
      assert.equal(row.fromWeb, true);
      assert.equal(row.blocks, undefined);
      assert.match(row.reason, /机构/);
      const next = (await state()).next_run;
      assert.ok(next - now >= 150 * hour);
      await db.query('INSERT INTO photos(id,project_id) VALUES(99,1),(100,1)');
      now += 12 * hour - 1;
      assert.equal((await run()).searched, 0);
      now++;
      assert.equal((await run()).searched, 1, 'coalesce new photos and check before the weekly deadline');
      assert.equal((await run()).added, 0);
      assert.equal(downloads.length, 1);
      assert.doesNotMatch(queries[1], /水下声学/);
      await api(path + '/assets', { reportKey: 'a'.repeat(64), state: 'linked' }, 409);
      const saved = await api(path + '/assets', { reportKey: row.reportKey, title: '不可信字段', state: 'linked' });
      assert.equal((await api(path + '/candidates')).candidates.length, 0);
      const [linked] = (await api('/albums/1/articles')).articles;
      assert.equal((await api('/albums/1/articles')).pendingWeb, undefined);
      assert.equal(linked.title, title);
      assert.equal(linked.sourceLabel, '全网报道');
      const reader = await api('/albums/1/articles/' + saved.id);
      assert.deepEqual(reader.blocks.map(b => b.type), ['paragraph', 'image', 'paragraph']);
      assert.equal(reader.blocks[1].url, undefined);
      assert.match(reader.blocks[1].key, /^[a-f0-9]{64}$/);
      assert.equal((await api('/search?q=' + encodeURIComponent('志愿者讲解'))).events[0].id, event.id);
      // Start the boost at 08:00 China time so the next 12h poll uses the same day's budget.
      now = Math.ceil((await state()).next_run / (24 * hour)) * 24 * hour;
      results.push({ url: 'https://other.example.org/b', title: '海岚大学第十六期潮汐大讲堂活动侧记',
        date: new Date(now).toISOString() });
      assert.equal((await run()).added, 1);
      const boosted = await state();
      assert.equal(boosted.last_novel, now);
      assert.match(queries.at(-1), /水下声学/);
      assert.match(checks.at(-1).confirmed[0].plainText, /水下声学/);
      assert.equal(boosted.next_run - now, 12 * hour);
      now = boosted.next_run;
      results = [{ ...results[1], url: 'https://syndicated.example.org/reprint' }];
      assert.equal((await run()).added, 0);
      const repeat = await state();
      assert.equal(repeat.last_novel, boosted.last_novel);
      assert.equal(repeat.quota_used, 2);
      assert.equal(repeat.next_run - now, 12 * hour);
      scopes.get('10:20').projects.push(2);
      assert.equal((await run()).searched, 0, 'repeat searches exhausted the budget for a new target');
      now = repeat.next_run;
      assert.equal((await run()).searched, 2, 'both targets can run on the next budget day');
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('once an edition is confirmed, a different edition in the same batch becomes ineligible even with a saved key', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async (pool, base) => {
    const api = apiFor(base), db = await pool.getConnection();
    try {
      await seed(db);
      const event = await api('/albums/1/events', { name: '潮汐大讲堂', date });
      const path = '/events/' + event.id;
      const other = '海岚大学第十七期潮汐大讲堂举行';
      const provider = {
        search: async () => [{ title, url, publishedAt: date }, { title: other, url: url + 'b', publishedAt: date }],
        verify: async () => [title, other].map((evidence, index) => ({ index, sameEvent: true, evidence })),
      };
      await runBatch({ db, scopes, provider, clock: () => Date.parse('2026-06-02'),
        fetchArticle: async row => ({ blocks: [{ type: 'paragraph', text: row.url === url ? body :
          '6月2日，海岚大学举办第十七期潮汐大讲堂。与会老师围绕海洋塑料污染治理分享了研究成果。' }] }) });
      const before = (await api(path + '/candidates')).candidates;
      assert.equal(before.length, 2);
      const review = item => ({ reportKey: item.reportKey, state: 'linked' });
      await api(path + '/assets', review(before.find(item => item.title === title)));
      assert.equal((await api(path + '/candidates')).candidates.length, 0);
      assert.equal((await api('/albums/1/articles')).pendingWeb, undefined);
      await api(path + '/assets', review(before.find(item => item.title === other)), 409);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('alternate queries always check the top two results and rotate coverage of lower ranks', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async pool => {
    const db = await pool.getConnection();
    try {
      await seed(db);
      const visits = [];
      let now = Date.parse('2026-06-04');
      const provider = {
        search: async () => Array.from({ length: 8 }, (_, i) => ({ title, url: url + i, publishedAt: date })),
        verify: async () => [],
      };
      for (let i = 0; i < 6; i++) {
        visits.push([]);
        await runBatch({ db, scopes, provider, clock: () => now,
          fetchArticle: async row => {
            visits[i].push(row.url.at(-1));
            return { blocks: [{ type: 'paragraph', text: body }] };
          } });
        assert.deepEqual(visits[i].slice(0, 2), ['0', '1']);
        assert.equal(visits[i].length, 4);
        now += 8 * 24 * hour;
      }
      for (const parity of [0, 1]) assert.equal(new Set(visits.filter((_, i) => i % 2 === parity).flat()).size, 8);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('unbound album hints survive a matching attachment, reviewed sources stay scoped, errors and stale work fail closed', activityDbTest, async () => {
  const scopes = scopesFor({ ...config, dailyLimit: 10 });
  await sandbox(async (pool, base) => {
    const db = await pool.getConnection();
    const api = apiFor(base);
    try {
      await seed(db);
      let now = Date.parse('2026-06-04T00:00:00Z');
      const logs = [];
      const provider = { search: async () => { throw Error('do not log'); },
        verify: async () => [{ index: 0, sameEvent: true, evidence: lead }] };
      const run = () => runBatch({ db, scopes, provider, clock: () => now,
        logger: { error: (...args) => logs.push(args) },
        fetchArticle: async () => ({ blocks: [{ type: 'paragraph', text: body }] }),
      });
      assert.equal((await run()).failed, 1);
      assert.equal((await run()).searched, 0, 'a failed first search must wait for its retry');
      assert.doesNotMatch(JSON.stringify(logs), /do not log/);
      now += 8 * 24 * hour;
      provider.search = async () => [{ url, title, publishedAt: date }];
      assert.equal((await run()).added, 1);
      const hints = (await api('/albums/1')).monitorHints;
      assert.equal(hints[0].url, url);
      const event = await api('/albums/1/events', { name, date });
      const root = '/events/' + event.id;
      const [item] = (await api(root + '/candidates')).candidates;
      assert.equal(item.reportKey, hints[0].reportKey);
      await db.query('UPDATE projects SET restricted_to_user_id=7 WHERE id=1');
      await api(root + '/assets', { reportKey: item.reportKey, state: 'linked' }, 409);
      await db.query('UPDATE projects SET restricted_to_user_id=NULL WHERE id=1');
      now += 12 * hour;
      assert.equal((await run()).searched, 0, 'keep the full unbound deadline after matching attachment');
      const [[schedule]] = await db.query('SELECT next_run FROM activity_web_polls WHERE event_id=?', [event.id]);
      now = Number(schedule.next_run);
      provider.search = async () => {
        await db.query('UPDATE projects SET restricted_to_user_id=7 WHERE id=1');
        return [{ url: url + '2', title, publishedAt: date }];
      };
      assert.equal((await run()).added, 0);
      assert.deepEqual(await targets(db, '10:20', config), []);
      assert.equal((await db.query('SELECT COUNT(*) AS n FROM activity_web_candidates'))[0][0].n, 1);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('discover by photo day → match an alias by image sequence → recheck evidence before linking', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async (pool, base) => {
    const db = await pool.getConnection(), api = apiFor(base);
    try {
      await seed(db);
      await db.query(`UPDATE projects SET name='活动现场', event_date=NULL, description='未对外发布的备注' WHERE id=1;
        UPDATE project_timeline_sections SET name=IF(id=11,'课程展演','实验操作'),section_time='2024-01-01' WHERE project_id=1;
        UPDATE photos SET timeline_section_id=11, thumb_url='private-photo-1',capture_time='2026-06-01' WHERE id=1;
        INSERT INTO photos(id,project_id,timeline_section_id,thumb_url,capture_time,ocr_text) VALUES
          (6,1,11,'private-photo-6','2026-06-01','海洋公开讲座现场'),
          (7,1,12,'private-photo-7','2026-06-01','海洋公开讲座现场'),
          (8,1,12,'private-photo-8','2026-06-01',NULL);
        UPDATE photos SET activity_media_version=1 WHERE id=7`);
      const calls = [];
      const alternate = '听见海洋的声音，校园科技日侧记';
      const text = '6月1日，海岚大学举办深海科技交流日。学生走进实验室，体验水下声学实验。';
      const provider = createDeepseek({ apiKey: 'fixture-only', fetchImpl: async (endpoint, opts) => {
        calls.push(JSON.parse(opts.body));
        if (endpoint.endsWith('/search')) return Response.json({ results: [{ url, title: alternate, date: '2026-06-03' }] });
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          verdicts: [{ index: 0, sameEvent: true, evidence: text.split('。')[0] }],
        }) } }] });
      } });
      const compared = [];
      const result = await runBatch({ db, scopes, provider, clock: () => Date.parse('2026-06-04'),
        fetchArticle: async () => ({ blocks: [{ type: 'paragraph', text },
          { type: 'image', url: url + '.jpg' }, { type: 'image', url: url + '-b.jpg' }] }),
        comparePhotos: async ({ photos, pages }) => {
          compared.push([photos.map(p => p.id), pages.map(p => p.url)]);
          return new Map([[url, [1, 7]]]);
        },
      });
      assert.deepEqual(result, { searched: 1, added: 1, failed: 0 });
      assert.deepEqual(compared, [[[1, 6, 7, 8], [url]]]);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].query, '海岚大学 2026年6月1日 讲座');
      const request = JSON.parse(calls[1].messages[1].content);
      assert.equal(request.event.date, date);
      assert.deepEqual(request.rows[0].signals, { photos: 2, sections: 2, inOrder: true, steps: 0, repeated: false });
      assert.doesNotMatch(JSON.stringify(calls), /private-photo|海洋公开|课程展演|实验操作|备注|\.jpg|photoRefs|thumbUrl/);
      const [hint] = (await api('/albums/1')).monitorHints;
      assert.match(hint.reason, /匹配 2 张配图，覆盖 2 个环节且顺序一致/);
      assert.doesNotMatch(JSON.stringify(hint), /photoRefs|private-photo|海洋公开/);
      assert.deepEqual((await api('/albums/1/articles')).articles, []);
      const event = await api('/albums/1/events', { name: '活动现场' });
      const path = '/events/' + event.id;
      const decision = { reportKey: hint.reportKey, state: 'linked' };
      assert.equal((await api('/albums/1/articles')).pendingWeb, 1);
      await db.query('UPDATE photos SET project_id=2 WHERE id=7');
      assert.deepEqual((await api(path + '/candidates')).candidates, []);
      assert.equal((await api('/albums/1/articles')).pendingWeb, undefined);
      await api(path + '/assets', decision, 409);
      await db.query("UPDATE photos SET project_id=1, thumb_url='new-image' WHERE id=7");
      await api(path + '/assets', decision, 409);
      await db.query("UPDATE photos SET thumb_url='private-photo-7',updated_at='2026-06-02 01:00:00' WHERE id=7");
      await api(path + '/assets', decision, 409);
      await db.query("UPDATE photos SET activity_media_version=1 WHERE id=7");
      await api(path + '/assets', decision);
      assert.equal((await api('/albums/1/articles')).articles[0].title, alternate);
      assert.equal(calls.length, 2, 'badge and approval must not request the external service');
      assert.equal(compared.length, 1);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('missing visual service preserves the strict text path and cannot invent alias support', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async (pool, base) => {
    const db = await pool.getConnection();
    try {
      await seed(db);
      await db.query("UPDATE photos SET thumb_url='local-thumb' WHERE project_id=1");
      const second = '海岚大学海洋节开幕';
      let comparisons = 0;
      const result = await runBatch({ db, scopes, clock: () => Date.parse('2026-06-04'),
        provider: {
          search: async () => [{ url, title, publishedAt: date }, { url: url + 'b', title: second, publishedAt: date }],
          verify: async (event, confirmed, rows) => rows.map((r, index) => ({
            index, sameEvent: true, evidence: r.title, signals: { photos: 9, repeated: true },
          })),
        },
        fetchArticle: async r => ({ blocks: [{ type: 'image', url: url + '.jpg' }, {
          type: 'paragraph', text: r.url === url ? body : '6月1日，海岚大学举行第16期海洋节活动。' }] }),
        comparePhotos: async () => { comparisons++; throw Error('Unavailable'); },
      });
      assert.deepEqual(result, { searched: 1, added: 1, failed: 0 });
      assert.equal(comparisons, 1);
      assert.deepEqual((await apiFor(base)('/albums/1')).monitorHints.map(item => item.title), [title]);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopes);
});

test('whole-album bindings inherit the weekly deadline; video uploads and reapproval do not wake it',
  activityDbTest, () => sandbox(async (pool, base) => {
    const db = await pool.getConnection();
    const api = apiFor(base);
    const scopes = scopesFor({ ...config, dailyLimit: 10 });
    const first = Date.parse('2026-06-09T18:00:00Z');
    let now = first;
    const queries = [];
    const provider = { search: async query => { queries.push(query); return []; } };
    const run = () => runBatch({ db, scopes, provider, clock: () => now });
    try {
      await seed(db);
      assert.equal((await run()).searched, 1);
      await db.query("UPDATE activity_web_polls SET round_no=3; INSERT INTO photos(id,project_id,type) VALUES(30,1,'video'),(31,1,'normal'); UPDATE photos SET playback_url='clip.mp4' WHERE id=31");
      const [[prior]] = await db.query('SELECT next_run,last_success,last_photo FROM activity_web_polls');
      now = first + 13 * hour;
      assert.equal((await run()).searched, 0);
      const event = await api('/albums/1/events', { name, date });
      assert.equal((await run()).searched, 0);
      const [[bound]] = await db.query('SELECT * FROM activity_web_polls WHERE event_id=?', [event.id]);
      assert.equal(bound.next_run, prior.next_run);
      assert.equal(bound.last_success, prior.last_success);
      assert.equal(bound.round_no, 3);
      assert.equal(bound.last_photo, prior.last_photo);
      assert.equal(bound.quota_used, 0);
      assert.equal(queries.length, 1);

      const priorUrl = 'https://local-fixture.example/old-unbound';
      await db.query(`INSERT INTO activity_web_candidates
        (candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,reason,plain_text,blocks,partial,discovered_at)
        VALUES(?,'10:20',1,0,?,?,?,?,?,'[]',0,?);
        INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state,published_at)
        VALUES(61,?,'其他',?,?, '61','linked','2026-06-10'),
          (62,?,'其他','历史报道','https://local-fixture.example/prior','62','linked','2026-06-09'),
          (63,?,'其他','日期未知','https://local-fixture.example/undated','63','linked',NULL);
        INSERT INTO activity_history(event_id,actor_id,asset_id,action,created_at)
        VALUES(?,7,61,'linked',FROM_UNIXTIME(?/1000)),(?,7,62,'linked',FROM_UNIXTIME(?/1000)),
          (?,7,63,'linked',FROM_UNIXTIME(?/1000))`, ['6'.repeat(64), bound.fingerprint, '旧相册已发现报道', priorUrl, lead, latest, first,
          event.id, title, priorUrl, event.id, event.id, event.id, first + hour, event.id, first + 3 * hour,
          event.id, first + 4 * hour]);
      for (const offset of [13, 14, 15]) {
        now = first + offset * hour;
        assert.equal((await run()).searched, 0, 'inherited discovery, previous China day and undated confirmations cannot wake');
      }

      await db.query(`INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state,published_at)
        VALUES(81,?,'其他',?,?,'81','linked','2026-06-10');
        INSERT INTO activity_history(event_id,actor_id,asset_id,action,created_at) VALUES(?,7,81,'linked',FROM_UNIXTIME(?/1000));
        INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES(81,?,?)`,
      [event.id, title, url, event.id, first + 2 * hour, JSON.stringify([{ type: 'paragraph', text: body }]), body]);
      assert.equal((await run()).searched, 1, 'a new confirmation wakes the bound schedule after the floor');
      const [[noticed]] = await db.query('SELECT last_novel, next_run FROM activity_web_polls WHERE event_id=?', [event.id]);
      assert.equal(noticed.last_novel, first + 2 * hour);
      assert.equal(noticed.next_run, now + 12 * hour);
      assert.equal((await run()).searched, 0);
      await db.query(`INSERT INTO activity_history(event_id,actor_id,asset_id,action,created_at)
        VALUES(?,7,81,'excluded',FROM_UNIXTIME(?/1000)),(?,7,81,'linked',FROM_UNIXTIME(?/1000))`,
      [event.id, now + hour, event.id, now + 2 * hour]);
      const later = first + 40 * hour;
      await db.query('UPDATE activity_web_polls SET next_run=? WHERE event_id=?', [later + 24 * hour, event.id]);
      now = later;
      assert.equal((await run()).searched, 0, 'reapproval of the same asset does not reset cadence');
      const variant = 'https://mirror.example.org/alternate-gallery', variantKey = '9'.repeat(64);
      await db.query(`INSERT INTO activity_web_candidates
        (candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,reason,plain_text,blocks,partial,discovered_at)
        VALUES(?,'10:20',1,?,?,?,?,?,?,?,0,?);
        INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state,published_at)
          VALUES(82,?,'其他',?,?,'82','linked','2026-06-10');
        INSERT INTO activity_web_reviews(asset_id,candidate_key) VALUES(82,?);
        INSERT INTO activity_web_photo_evidence(candidate_key,photo_refs) VALUES(?,'{"refs":[],"textCopy":true}');
        INSERT INTO activity_history(event_id,actor_id,asset_id,action,created_at) VALUES(?,7,82,'linked',FROM_UNIXTIME(?/1000))`,
      [variantKey, event.id, bound.fingerprint, title, variant, lead, body, JSON.stringify([{ type: 'paragraph', text: body }]), now,
        event.id, title, variant, variantKey, variantKey, event.id, now - hour]);
      assert.equal((await run()).searched, 0, 'approving an independent gallery edition does not wake web search');
      const [[normalized]] = await db.query(`SELECT JSON_TYPE(v.photo_refs) AS shape,
        JSON_UNQUOTE(JSON_EXTRACT(w.blocks,'$[0].activityWebEvidence.textCopy')) AS copy
        FROM activity_web_photo_evidence v JOIN activity_web_candidates w USING(candidate_key) WHERE v.candidate_key=?`, [variantKey]);
      assert.deepEqual(normalized, { shape: 'ARRAY', copy: 'true' });
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopesFor(config)));

test('replacement and new photos refresh existing web evidence without search quota or changing the review decision',
  activityDbTest, () => sandbox(async (pool, base) => {
    const db = await pool.getConnection();
    const api = apiFor(base);
    const scopes = scopesFor({ ...config, dailyLimit: 1 });
    const first = Date.parse('2026-06-04T01:00:00Z');
    let now = first, searches = 0, compares = 0, hits = [1, 11];
    const quote = '6月1日，海岚大学举办深海科技交流日';
    const text = quote + '。团队展示了深海实验装置，现场演示声学测量。';
    const rows = [{ type: 'paragraph', text }, ...[1, 2].map(n => ({ type: 'image', url: url + n + '.jpg' }))];
    const run = () => runBatch({ db, scopes, clock: () => now,
      provider: {
        search: async () => { searches++; return [{ title: '校园科技日侧记', url, publishedAt: date }]; },
        verify: async () => [{ index: 0, sameEvent: true, evidence: quote }],
      },
      fetchArticle: async () => ({ blocks: rows }),
      comparePhotos: async () => { compares++; return new Map([[url, hits]]); },
    });
    try {
      await seed(db);
      await db.query(`UPDATE photos SET thumb_url='first.jpg',timeline_section_id=11,capture_time='2026-06-01' WHERE id=1;
        UPDATE project_timeline_sections SET name=IF(id=11,'课程展演','实验操作') WHERE project_id=1;
        INSERT INTO photos(id,project_id,thumb_url,timeline_section_id,capture_time)
          VALUES(11,1,'second.jpg',12,'2026-06-01'),(12,1,'third.jpg',12,'2026-06-01')`);
      await db.query('UPDATE photos SET activity_media_version=0 WHERE project_id=1');
      const event = await api('/albums/1/events', { name: '活动现场', date });
      assert.equal((await run()).added, 1);
      const path = '/events/' + event.id + '/candidates';
      const [initial] = (await api(path)).candidates;
      assert.ok(initial);
      await db.query("SET timestamp=?; UPDATE photos SET url='replaced-original.jpg' WHERE id=11; SET timestamp=DEFAULT",
        [(first + hour) / 1000]);
      now = first + 12 * hour;
      assert.deepEqual(await run(), { searched: 0, added: 0, failed: 0 });
      assert.equal(compares, 2, 'same URL and photo ID with a changed version wakes local comparison');
      const [[replacement]] = await db.query(`SELECT v.photo_refs AS refs,
        JSON_EXTRACT(w.blocks,'$[0].activityWebEvidence') AS evidence
        FROM activity_web_photo_evidence v JOIN activity_web_candidates w USING(candidate_key) WHERE candidate_key=?`,
      [initial.reportKey]);
      const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
      assert.ok(parse(replacement.refs).every(ref => typeof ref === 'string'));
      assert.ok(parse(replacement.evidence).versions.includes(first + hour));

      await db.query(`INSERT INTO photos(id,project_id,thumb_url,timeline_section_id,capture_time,updated_at)
        VALUES(15,1,'new.jpg',12,'2026-06-01',FROM_UNIXTIME(?/1000))`, [first + 2 * hour]);
      hits = [1, 15];
      now += 5 * 60000;
      assert.deepEqual(await run(), { searched: 0, added: 0, failed: 0 });
      assert.equal(searches, 1);
      assert.equal(compares, 3);
      const [refreshed] = (await api(path)).candidates;
      assert.equal(refreshed.reportKey, initial.reportKey);
      assert.equal((await api('/events/' + event.id)).assets.length, 0);
      await run();
      assert.equal(compares, 3, 'the same photo revision is not compared again');
      await api('/events/' + event.id + '/assets', { reportKey: initial.reportKey, state: 'excluded' });
      await db.query("UPDATE photos SET thumb_url='replacement.jpg' WHERE id=15");
      now += 24 * hour;
      await run();
      assert.equal(compares, 3, 'an excluded source is not re-compared or suggested');
      assert.deepEqual((await api(path)).candidates, []);
    } finally { db.release(); }
  }, new Map(), null, new Map(), null, scopesFor(config)));

test('two local galleries can retain the same text as separate sources without resetting cadence', async t => {
  const now = Date.parse('2026-06-04T02:00:00Z');
  const photos = [1, 2, 3, 4].map(id => ({ id, sectionId: id % 2 ? 11 : 12, sectionName: id % 2 ? '开幕' : '报告',
    day: date, thumbUrl: 'fixture-' + id }));
  const poll = offlinePoll(t, { now, photos, lastSuccess: now - 3 * 24 * hour,
    event: { name, date, organization: config.organization } });
  const sourceA = 'https://publisher-a.example.org/story';
  const sourceB = 'https://publisher-b.example.org/story';
  const mirror = 'https://mirror.example.org/story';
  let links = [sourceA];
  const compared = [];
  const run = (clock = () => now) => poll.run({
    clock,
    provider: { search: async () => links.map(url => ({ url, title, publishedAt: '2026-06-04' })),
      verify: async (_event, _confirmed, rows) => rows.map((_, index) => ({ index, sameEvent: true, evidence: lead })) },
    fetchArticle: async row => ({
      blocks: [{ type: 'paragraph', text: body }, { type: 'image', url: row.url + '/photo.jpg' }],
      publishedAt: '2026-06-04',
    }),
    comparePhotos: async ({ pages }) => {
      compared.push(...pages.map(row => row.url));
      return new Map(pages.map(row => [row.url, row.url === sourceA ? [1, 2] : [3, 4]]));
    },
  });
  assert.equal((await run()).added, 1);
  assert.equal(poll.state.lastNovelAt, now);
  links = [sourceB, mirror];
  assert.equal((await run(() => now + 13 * hour)).added, 1);
  assert.deepEqual(compared, [sourceA, sourceB, mirror], 'each publisher reaches visual matching before copy rejection');
  assert.equal(poll.previous[0].url, sourceB);
  assert.equal(poll.previous[0].novel, false);
  assert.equal(poll.previous[0].photoEvidence.textCopy, true);
  assert.equal(poll.state.lastNovelAt, now, 'photo editions must not restart the 12-hour boost');
});

test('deferring a verification wall frees a page slot without changing transient failure behavior', async t => {
  const now = Date.parse('2026-06-04T02:00:00Z');
  const poll = offlinePoll(t, { now, event: { name, date, organization: config.organization } });
  const links = Array.from({ length: 6 }, (_, i) => 'https://backoff.example.org/story/' + i);
  const visits = [];
  const backoff = createSourceBackoff();
  const run = at => poll.run({ clock: () => at, backoff,
    provider: { search: async () => links.map(url => ({ url, title })), verify: async () => [] },
    fetchArticle: async ({ url }) => {
      const i = Number(url.at(-1));
      visits.push(i);
      if (i === 0) throw Object.assign(Error('verification'), { code: 'SOURCE_VERIFICATION_REQUIRED' });
      if (i === 1) throw Object.assign(Error('temporary'), { status: 503 });
      return { blocks: [{ type: 'paragraph', text: body }] };
    },
  });
  await run(now);
  assert.equal(visits.length, 4);
  assert.deepEqual(visits.slice(0, 2), [0, 1]);
  visits.length = 0;
  await run(now + 12 * hour);
  assert.equal(visits.length, 4);
  assert.ok(!visits.includes(0));
  assert.ok(visits.includes(1));
  visits.length = 0;
  await run(now + 24 * hour);
  assert.ok(visits.includes(0));
});

test('history retains the suffix of a shared 3000-character lead and keeps the source date on a backfill',
  activityDbTest, () => sandbox(async pool => {
    const db = await pool.getConnection();
    const scopes = scopesFor({ ...config, dailyLimit: 6 });
    const other = 'https://another.example.org/independent';
    const prefix = (lead + '学校通报了相关工作。').repeat(120).slice(0, 3000);
    const originals = {
      [url]: prefix + '研究人员介绍了声学浮标的工作原理。'.repeat(190),
      [other]: prefix + '志愿者讨论现场路线、海报展示与应急演练。'.repeat(190),
    };
    let now = Date.parse('2026-06-04T00:00:00Z'), current = url;
    const run = () => runBatch({ db, scopes, clock: () => now, provider: {
      search: async () => [{ url: current, title, publishedAt: new Date(now).toISOString().slice(0, 10) }],
      verify: async () => [{ index: 0, sameEvent: true, evidence: lead }],
    }, fetchArticle: row => fetchDiscoveryArticle(row, { now, open: async target => {
      const html = '<head><meta property="article:published_time" content="2026-06-01"></head>' +
        '<article><h1>' + title + '</h1><p>' + originals[target] + '</p></article>';
      return { url: target, response: Object.assign(Readable.from([Buffer.from(html)]),
        { statusCode: 200, headers: { 'content-type': 'text/html' } }) };
    } }) });
    try {
      await seed(db);
      assert.equal((await run()).added, 1);
      now += 8 * 24 * hour;
      current = other;
      assert.equal((await run()).added, 1);
      const [stored] = await db.query("SELECT source_url AS url,DATE_FORMAT(published_at,'%Y-%m-%d') AS day FROM activity_web_candidates");
      assert.deepEqual(new Set(stored.map(row => row.url)), new Set([url, other]));
      assert.ok(stored.every(row => row.day === '2026-06-01'));
      const [[poll]] = await db.query('SELECT last_novel FROM activity_web_polls');
      assert.equal(poll.last_novel, 0);
    } finally { db.release(); }
  }));

test('three unusable editorial wakeups cannot starve the next album or spend search budget', activityDbTest,
  () => sandbox(async pool => {
    const db = await pool.getConnection();
    const first = Date.parse('2026-06-04T01:00:00Z');
    let now = first;
    const projects = [1, 2, 3, 4];
    const scopes = scopesFor({ ...config, projects, dailyLimit: 10 });
    const run = () => runBatch({ db, scopes, clock: () => now, provider: { search: async () => [] } });
    try {
      await seed(db);
      await db.query(`UPDATE projects SET unit_id=20,restricted_to_user_id=NULL WHERE id IN (1,2,3,4);
        UPDATE photos SET activity_media_version=0;
        INSERT INTO activity_events(id,scope_key,name,event_date,created_by) VALUES ?;
        INSERT INTO activity_albums(event_id,project_id,section_id) VALUES ?`, [
        projects.map(id => [100 + id, '10:20', name, date, 7]), projects.map(id => [100 + id, id, null]),
      ]);
      assert.equal((await run()).searched, 3);
      assert.equal((await run()).searched, 1);
      const later = first + 48 * hour;
      await db.query(`UPDATE activity_web_polls SET last_visual_photo=last_photo,last_visual_at=?,
          next_run=?+IF(project_id=1,3600000,0);
        INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state,published_at) VALUES ?;
        INSERT INTO activity_history(event_id,actor_id,asset_id,action,created_at) VALUES ?;
        INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES(81,?,?)`, [
        first, later,
        projects.map(id => [80 + id, 100 + id, '其他', title, url + id, String(id), 'linked', '2026-06-04']),
        projects.map(id => [100 + id, 7, 80 + id, 'linked', '2026-06-04 10:00:00']),
        JSON.stringify([{ type: 'paragraph', text: body }]), body,
      ]);
      now += 13 * hour;
      assert.equal((await run()).searched, 0);
      now += 5 * 60_000;
      assert.equal((await run()).searched, 1);
      const [polls] = await db.query('SELECT last_success,quota_used,next_run FROM activity_web_polls ORDER BY project_id');
      assert.equal(polls[0].last_success, now);
      assert.equal(polls[0].quota_used, 2);
      for (const other of polls.slice(1)) assert.deepEqual(other, { last_success: first, quota_used: 1, next_run: later });
    } finally { db.release(); }
  }));

test('quota zero drains local album progress without sampling the same three albums again', activityDbTest,
  () => sandbox(async pool => {
    const db = await pool.getConnection();
    const first = Date.parse('2026-06-04T01:00:00Z');
    let now = first;
    const settings = { ...config, projects: [1, 2, 3, 4], dailyLimit: 4 };
    const scopes = scopesFor(settings);
    let searches = 0;
    const run = () => runBatch({ db, scopes, clock: () => now, provider: { search: async () => { searches++; return []; } } });
    try {
      await seed(db);
      await db.query('UPDATE projects SET unit_id=20,restricted_to_user_id=NULL WHERE id IN (1,2,3,4)');
      await db.query('UPDATE photos SET activity_media_version=0');
      assert.equal((await run()).searched, 3);
      assert.equal((await run()).searched, 1);
      now += 13 * hour;
      await db.query(`SET timestamp=?;
        INSERT INTO photos(id,project_id) VALUES(91,1),(92,2),(93,3),(94,4);
        SET timestamp=DEFAULT;
        UPDATE activity_web_polls SET quota_day='2026-06-04'`, [now / 1000]);
      const written = async () => (await db.query('SELECT project_id FROM activity_web_polls WHERE last_visual_at=? ORDER BY project_id', [now]))[0]
        .map(row => row.project_id);
      assert.equal((await run()).searched, 0);
      assert.equal((await written()).length, 3);
      assert.equal((await run()).searched, 0);
      assert.deepEqual(await written(), [1, 2, 3, 4]);
      assert.deepEqual(await targets(db, '10:20', settings, { now, limit: 3, localOnly: true }), []);
      assert.equal(searches, 4);
    } finally { db.release(); }
  }));

test('metadata edits leave media evidence current while replacement and section movement advance its revision', activityDbTest,
  () => sandbox(async pool => {
    const db = await pool.getConnection();
    const first = Date.parse('2026-06-04T01:00:00Z');
    const now = first + 13 * hour;
    const scopes = scopesFor(config);
    const run = at => runBatch({ db, scopes, clock: () => at, provider: { search: async () => [] } });
    try {
      await seed(db);
      await db.query("ALTER TABLE photos ADD COLUMN tags JSON, ADD COLUMN description TEXT; UPDATE photos SET activity_media_version=0");
      await run(first);
      await run(first + 1);
      const jobs = async () => (await targets(db, '10:20', config, { now, limit: 3 })).filter(job => job.due);
      await db.query(`UPDATE photos SET tags=JSON_ARRAY('编辑标签'),description='补上图片说明',
        updated_at=FROM_UNIXTIME(?/1000) WHERE id=1`, [now]);
      assert.equal((await jobs()).length, 0);
      const [[edited]] = await db.query('SELECT activity_media_version AS version FROM photos WHERE id=1');
      assert.equal(edited.version, 0);
      await db.query("SET timestamp=?; UPDATE photos SET url='new-source.jpg' WHERE id=1; SET timestamp=DEFAULT", [now / 1000]);
      assert.equal((await jobs())[0].photoChanged, true);
      await db.query("SET timestamp=?; UPDATE photos SET timeline_section_id=11 WHERE id=1; SET timestamp=DEFAULT", [now / 1000]);
      const [[moved]] = await db.query('SELECT activity_media_version AS version FROM photos WHERE id=1');
      assert.ok(moved.version > now);
    } finally { db.release(); }
  }));

test('reattaching the same event honors the intervening whole-album success and reservation', activityDbTest,
  () => sandbox(async (pool, base) => {
    const db = await pool.getConnection();
    const api = apiFor(base);
    const scopes = scopesFor({ ...config, dailyLimit: 8 });
    const first = Date.parse('2026-06-04T01:00:00Z');
    let now = first;
    const run = () => runBatch({ db, scopes, clock: () => now, provider: { search: async () => [] } });
    try {
      await seed(db);
      await db.query('UPDATE photos SET activity_media_version=0');
      const event = await api('/albums/1/events', { name, date });
      assert.equal((await run()).searched, 1);
      await db.query('UPDATE activity_albums SET detached=1 WHERE project_id=1');
      now += 13 * hour;
      assert.equal((await run()).searched, 1);
      await db.query('UPDATE activity_albums SET detached=0 WHERE project_id=1; UPDATE activity_web_polls SET next_run=? WHERE event_id=?',
        [now, event.id]);
      now += 5 * 60000;
      assert.equal((await run()).searched, 0);
      const reservedUntil = now + 24 * hour;
      await db.query('UPDATE activity_web_polls SET failures=8,next_run=? WHERE event_id=0', [reservedUntil]);
      now += 13 * hour;
      assert.equal((await run()).searched, 0, 'an in-flight whole-album reservation also blocks the bound row');
      now = reservedUntil;
      assert.ok((await targets(db, '10:20', config, { now, limit: 3 })).some(job => job.eventId === event.id && job.due));
    } finally { db.release(); }
  }));

test('a failed first visual comparison retries independently of paid search and shares its next-round budget',
  activityDbTest, () => sandbox(async pool => {
    const db = await pool.getConnection();
    const scopes = scopesFor({ ...config, dailyLimit: 8 });
    const first = Date.parse('2026-06-04T01:00:00Z');
    let now = first, searches = 0, error = true, reports = [url];
    const slots = [];
    const blocks = [{ type: 'paragraph', text: body }, ...Array.from({ length: 19 }, (_, i) =>
      ({ type: 'image', url: url + '/photo-' + i + '.jpg' }))];
    const run = () => runBatch({ db, scopes, clock: () => now,
      provider: {
        search: async () => { searches++; return reports.map(link => ({ title, url: link, publishedAt: date })); },
        verify: async () => [{ index: 0, sameEvent: true, evidence: lead.slice(0, -1) }],
      },
      fetchArticle: async row => ({ blocks: row.url === url ? blocks : [
        { type: 'paragraph', text: latest }, ...blocks.slice(1),
      ] }),
      comparePhotos: async ({ pages, imageBudget, onImageSlots }) => {
        slots.push(imageBudget);
        onImageSlots(imageBudget);
        if (error) throw Error('fixture image timeout');
        return new Map(pages.map(page => [page.url, [1]]));
      },
    });
    const stored = async () => (await db.query(`SELECT JSON_LENGTH(v.photo_refs) AS refs,
      JSON_UNQUOTE(JSON_EXTRACT(w.blocks,'$[0].activityWebEvidence.retryAt')) AS retryAt
      FROM activity_web_photo_evidence v JOIN activity_web_candidates w USING(candidate_key) WHERE w.source_url=?`, [url]))[0][0];
    try {
      await seed(db);
      await db.query("UPDATE photos SET thumb_url='fixture.jpg' WHERE id=1; UPDATE photos SET activity_media_version=0");
      assert.deepEqual(await run(), { searched: 1, added: 1, failed: 0 });
      assert.deepEqual(await stored(), { refs: 0, retryAt: String(now + hour / 2) });
      now += hour / 2;
      error = false;
      assert.equal((await run()).searched, 0);
      assert.deepEqual(await stored(), { refs: 1, retryAt: null });
      assert.equal(searches, 1);

      now = first + 13 * hour;
      reports = ['https://news.example.org/second'];
      slots.length = 0;
      await db.query('SET timestamp=?; UPDATE photos SET url=\'alternate.jpg\' WHERE id=1; SET timestamp=DEFAULT', [now / 1000]);
      assert.equal((await run()).searched, 1);
      assert.deepEqual(slots, [8, 8]);
    } finally { db.release(); }
  }));

test('untimed list and confirmation require an eligible photo in the event section and workspace', activityDbTest,
  () => {
    const scopes = scopesFor(config);
    return sandbox(async (pool, base) => {
      const db = await pool.getConnection(), api = apiFor(base);
      try {
        await seed(db);
        const event = await api('/albums/1/events', { name, date });
        const route = '/events/' + event.id;
        await db.query(`UPDATE activity_albums SET section_id=11 WHERE project_id=1;
          UPDATE photos SET timeline_section_id=11 WHERE id=1;
          INSERT INTO photos(id,project_id,timeline_section_id,organization_id,unit_id,type)
            VALUES(10,1,12,10,20,'photo'),(11,1,11,99,20,'photo'),(12,1,11,10,99,'photo'),
              (13,1,11,10,20,'video'),(14,2,11,10,20,'photo')`);
        const key = '3'.repeat(64);
        const [job] = await targets(db, '10:20', config, { projectId: 1, eventId: event.id });
        await db.query(`INSERT INTO activity_web_candidates
          (scope_key,project_id,event_id,fingerprint,candidate_key,title,source_url,published_at,reason,plain_text,blocks,partial,discovered_at)
          VALUES('10:20',1,?,?,?,?,?,?,?,?,'[]',0,1)`, [event.id, job.fingerprint, key, title, url, date, lead, body]);
        assert.equal((await api(route + '/candidates')).candidates.length, 1);
        await db.query("UPDATE photos SET playback_url='clip.mp4' WHERE id=1");
        assert.deepEqual((await api(route + '/candidates')).candidates, []);
        const decision = { reportKey: key, state: 'linked' };
        await api(route + '/assets', decision, 409);
        await db.query('UPDATE photos SET playback_url=NULL,timeline_section_id=21 WHERE id=1');
        assert.deepEqual((await api(route + '/candidates')).candidates, []);
        await api(route + '/assets', decision, 409);
        await db.query('UPDATE photos SET timeline_section_id=11 WHERE id=1');
        await api(route + '/assets', decision);
      } finally { db.release(); }
    }, new Map(), null, new Map(), null, scopes);
  });

test('a manually removed link suppresses its HTTPS alias beyond the history window and from cached suggestions',
  activityDbTest, () => {
    const scopes = scopesFor(config);
    return sandbox(async (pool, base) => {
      const db = await pool.getConnection(), api = apiFor(base);
      const rail = '/albums/1/articles', older = 'http://news.example.org/removed', alias = 'https://news.example.org/removed';
      try {
        await seed(db);
        const linked = await api(rail, { url: older, title: '手工报道', channel: '其他' });
        const { editableEvents: [event] } = await api(rail);
        const binding = { eventId: event.id, version: event.version };
        const removed = await fetch(base + '/api/activity-assets' + rail + '/' + linked.id, {
          method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(binding),
        });
        assert.equal(removed.status, 200);
        await db.query('INSERT INTO activity_assets (event_id,channel,title,source_url,url_hash,state) VALUES ?', [
          Array.from({ length: 60 }, (_, i) => [event.id, '其他', '补充报道' + i,
            'https://fixture.example.org/other/' + i, 'fixture' + i, 'pending']),
        ]);
        const [job] = await targets(db, '10:20', config, { projectId: 1, eventId: event.id });
        assert.equal((await history(db, job)).previous.some(item => item.url === older), false);
        const visited = [];
        const run = await runBatch({ db, scopes, clock: () => Date.parse('2026-06-04T01:00:00Z'),
          provider: {
            search: async () => [alias, url].map(link => ({ title, url: link, publishedAt: date })),
            verify: async () => [{ index: 0, sameEvent: true, evidence: lead }],
          },
          fetchArticle: async row => {
            visited.push(row.url);
            return { blocks: [{ type: 'paragraph', text: body }] };
          },
        });
        assert.equal(run.added, 1);
        assert.deepEqual(visited, [url]);
        const staleKey = '7'.repeat(64);
        await db.query(`INSERT INTO activity_web_candidates
          (candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,published_at,reason,plain_text,blocks,partial,discovered_at)
          VALUES(?, '10:20',1,?,?,?,?,?,?,?,'[]',0,1)`,
        [staleKey, event.id, job.fingerprint, title, alias, date, lead, body]);
        const route = '/events/' + event.id;
        assert.deepEqual((await api(route + '/candidates')).candidates.map(item => item.url), [url]);
        await api(route + '/assets', { reportKey: staleKey, state: 'linked' }, 409);
        assert.equal((await api(rail, { ...binding, url: older, previousState: 'excluded' })).id, linked.id);
      } finally { db.release(); }
    }, new Map(), null, new Map(), null, scopes);
  });

test('a late commit to an older photo wakes the full album and its section once, including outside the visual sample',
  activityDbTest, () => sandbox(async pool => {
    const db = await pool.getConnection(), writer = await pool.getConnection();
    const settings = { ...config, projects: [1], dailyLimit: 12 };
    const scopes = scopesFor(settings);
    const first = Date.parse('2026-06-04T01:00:00Z');
    let now = first;
    let compared = 0;
    const run = () => runBatch({ db, scopes, clock: () => now, provider: { search: async () => [] },
      comparePhotos: async () => { compared++; return new Map(); } });
    const jobs = localOnly => targets(db, '10:20', settings, { now, limit: 3, localOnly });
    try {
      await seed(db);
      await db.query(`UPDATE photos SET timeline_section_id=11 WHERE id=1;
        UPDATE project_timeline_sections SET name=IF(id=11,'现场报告','会后交流') WHERE project_id=1;
        INSERT INTO photos(id,project_id,timeline_section_id,thumb_url) VALUES ?;
        UPDATE photos SET activity_media_version=0;
        INSERT INTO activity_events(id,scope_key,name,event_date,created_by) VALUES ?;
        INSERT INTO activity_albums(event_id,project_id,section_id) VALUES (101,1,NULL),(102,1,11),(103,1,12)`, [
        [...Array.from({ length: 700 }, (_, i) => [i + 10, 1, 11, 'fixture-' + i]), [800, 1, 12, 'other-section']],
        [101, 102, 103].map(id => [id, '10:20', '海岚大学潮汐大讲堂第十六期', date, 7]),
      ]);
      const { albumSample } = require('../lib/queries/activity_web_album');
      const sample = await albumSample(db, { scope: '10:20', projectId: 1, sectionId: null });
      const section = await albumSample(db, { scope: '10:20', projectId: 1, sectionId: 11 });
      const sampled = new Set([...sample, ...section].map(photo => photo.id));
      const oldPhoto = Array.from({ length: 699 }, (_, i) => i + 10).find(id => !sampled.has(id));
      assert.ok(oldPhoto, 'the edited photo is older and outside both visual samples');
      assert.equal((await run()).searched, 3);
      const blocks = JSON.stringify([{ type: 'paragraph', text: body }, { type: 'image', url: url + '.jpg' }]);
      const [paid] = await db.query('SELECT event_id,fingerprint FROM activity_web_polls WHERE event_id IN (101,102)');
      await db.query(`INSERT INTO activity_web_candidates
        (scope_key,project_id,event_id,fingerprint,candidate_key,title,source_url,reason,plain_text,blocks,partial,discovered_at)
        VALUES ?`, [paid.map(row => ['10:20', 1, row.event_id,row.fingerprint, '1'.repeat(61) + row.event_id, title, url,
          lead, body, blocks, 0, first])]);
      await writer.query("SET time_zone='+08:00'; SET timestamp=?", [(first + hour) / 1000]);
      await writer.beginTransaction();
      await writer.query("UPDATE photos SET url='late-replacement.jpg' WHERE id=?", [oldPhoto]);
      const [[pending]] = await writer.query('SELECT activity_media_version AS version FROM photos WHERE id=?', [oldPhoto]);
      assert.equal(Number(pending.version), first + hour);

      now = first + 13 * hour;
      await db.query('UPDATE activity_web_polls SET next_run=?', [now]);
      assert.equal((await run()).searched, 3, 'last_success advances while the writer remains uncommitted');
      assert.equal(compared, 2, 'each stored edition gets its initial comparison');
      assert.deepEqual(await jobs(true), []);
      await writer.commit();

      now += 5 * 60000;
      assert.deepEqual((await jobs(true)).map(job => job.eventId).sort(), [101, 102]);
      assert.equal((await run()).searched, 0, 'local recovery cannot bypass the paid 12 hour floor');
      assert.deepEqual(await jobs(true), [], 'unchanged gallery does not repeat local work');
      assert.equal(compared, 2, 'an unsampled change does not download the same article images again');
      now = first + 25 * hour;
      assert.deepEqual((await jobs(false)).filter(job => job.due).map(job => job.eventId).sort(), [101, 102]);
      assert.equal((await run()).searched, 2);
      assert.deepEqual(await jobs(false), [], 'recovered galleries do not keep waking either queue');
    } finally {
      await writer.rollback();
      writer.release();
      db.release();
    }
  }));


test('legacy photo IDs acquire snapshot cursors without an early paid search', activityDbTest, () => sandbox(async pool => {
  const db = await pool.getConnection();
  const first = Date.parse('2026-06-04T01:00:00Z');
  const scopes = scopesFor(config);
  const run = now => runBatch({ db, scopes, clock: () => now, provider: { search: async () => [] } });
  try {
    await seed(db);
    await db.query('UPDATE photos SET activity_media_version=0');
    assert.equal((await run(first)).searched, 1);
    await db.query('UPDATE activity_web_polls SET last_photo=1,last_visual_photo=1,last_visual_at=?', [first]);
    const now = first + 13 * hour;
    assert.equal((await run(now)).searched, 0);
    const [[row]] = await db.query('SELECT last_photo,last_visual_photo,last_success,quota_used FROM activity_web_polls');
    assert.ok(Number(row.last_photo) > 0xffffffff);
    assert.equal(row.last_photo, row.last_visual_photo);
    assert.equal(row.last_success, first);
    assert.equal(row.quota_used, 1);
    assert.deepEqual(await targets(db, '10:20', config, { now, limit: 3, localOnly: true }), []);
  } finally { db.release(); }
}));


test('latest-photo lookup keeps album and section scope without any named secondary photo index',
  activityDbTest, () => sandbox(async db => {
    await seed(db);
    await db.query(`ALTER TABLE photos DROP INDEX ix_photo_activity_media_version, DROP INDEX project_id;
      INSERT INTO activity_events(id,scope_key,name,event_date,created_by)
        VALUES(91,'10:20',?,? ,7),(92,'10:20',?,? ,7);
      INSERT INTO activity_albums(event_id,project_id,section_id) VALUES (91,1,NULL),(92,1,11);
      INSERT INTO photos(id,project_id,timeline_section_id,organization_id,unit_id,type,url) VALUES
        (10,1,11,10,20,'image','target.jpg'),(20,1,12,10,20,'image','other-section.jpg'),
        (21,1,11,10,30,'image','other-unit.jpg'),(22,1,11,11,20,'image','other-org.jpg'),
        (23,1,11,10,20,'image','clip.mp4'),(24,1,21,10,20,'image','foreign-section.jpg'),
        (25,2,11,10,20,'image','other-album.jpg')`, [name, date, name, date]);
    const settings = { ...config, projects: [1] };
    const options = { projectId: 1, eventIds: [91, 92] };
    const pairs = rows => rows.map(job => [job.eventId, job.photoId]).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(pairs(await targets(db, '10:20', settings, options)), [[91, 20], [92, 10]]);
    assert.deepEqual(pairs(await targets(db, '10:20', settings,
      { ...options, now: Date.parse('2026-06-04T01:00:00Z'), limit: 3 })), [[91, 20], [92, 10]]);
  }));
