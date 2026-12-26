const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { configuredWebScopes, deepseekKey } = require('../lib/activity_web_config');
const { createDeepseek } = require('../lib/activity_web_deepseek');
const { fetchWebContent } = require('../lib/activity_article_content');
const { runBatch } = require('../lib/activity_web_worker');
const webDao = require('../lib/queries/activity_web');
const { targets, history } = webDao;

const config = { organization: '海岚大学', projects: [1, 3, 4], dailyLimit: 2 };
const scopesFor = value => configuredWebScopes({ ACTIVITY_WEB_ENABLED: '1',
  ACTIVITY_WEB_SCOPES: JSON.stringify({ '10:20': value }) }, { error() {} });

test('web discovery requires opt-in, an explicit scope, a valid budget and its own key', async () => {
  assert.equal(configuredWebScopes({}).size, 0);
  assert.deepEqual(scopesFor(config).get('10:20'), config);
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

function offlinePoll(t, { now, event, photos = [], lastSuccess = 0, createdAt = now - 140 * 24 * hour }) {
  const state = { scope: '10:20', projectId: 1, eventId: 1, sectionId: null, fingerprint: 'fixture',
    round: lastSuccess ? 1 : 0, lastSuccess, failures: 0, lastNovelAt: 0, createdAt, event };
  const previous = [];
  t.mock.method(webDao, 'targets', async () => [{ ...state }]);
  t.mock.method(webDao, 'remaining', async () => 1);
  t.mock.method(webDao, 'history', async () => ({ previous, confirmed: [] }));
  t.mock.method(webDao, 'unseen', async (_db, _job, links) => links);
  t.mock.method(webDao, 'reserve', async () => {});
  t.mock.method(webDao, 'finish', async (_db, job, _now, nextRun, accepted) => {
    Object.assign(state, job, { nextRun });
    previous.unshift(...accepted);
  });
  const db = { async query(sql) {
    assert.match(sql, /WITH numbered AS/);
    return [photos];
  } };
  return {
    state, previous,
    run: options => runBatch({ db, scopes: scopesFor(config), clock: () => now,
      comparePhotos: async () => new Map(), ...options }),
  };
}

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

test('a newly verified undated article wakes a 140-day album at 12h without redating or rebumping a reprint', async t => {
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
  let article = articles[0];
  const run = (clock = () => now) => poll.run({ provider, clock, fetchArticle: async () =>
    ({ blocks: [{ type: 'paragraph', text: article }] }) });
  assert.equal((await run()).added, 1, 'a verified dated backfill is still retained');
  assert.equal(poll.state.lastNovelAt, 0);
  assert.ok(poll.state.nextRun - now >= 150 * hour);

  const later = now + 7 * 24 * hour;
  result = { url: 'https://publisher.example.org/undated', title };
  article = articles[1];
  assert.deepEqual(await run(() => later), { searched: 1, added: 1, failed: 0 });
  assert.equal(poll.state.lastNovelAt, later);
  assert.equal(poll.state.nextRun, later + 12 * hour);
  assert.equal(poll.previous[0].publishedAt, null, 'the verified event date is not a publication date');
  result = { ...result, url: 'https://syndicated.example.org/undated' };
  const repeat = later + 3 * 24 * hour;
  assert.equal((await run(() => repeat)).added, 0);
  assert.equal(poll.state.lastNovelAt, later);
  assert.ok(poll.state.nextRun - repeat >= 21 * hour, 'the boost decays even if the same story resurfaces');
});

test('new albums run immediately, then wait at least 12h even with legacy deadlines', activityDbTest, async () => {
  const scopes = scopesFor(config);
  await sandbox(async pool => {
    const db = await pool.getConnection();
    try {
      await seed(db);
      const now = Date.parse('2026-06-04T00:00:00Z');
      await db.query('UPDATE projects SET created_at=FROM_UNIXTIME(?) WHERE id=1', [now / 1000]);
      const due = async at => (await targets(db, '10:20', config, { now: at, limit: 3 })).length;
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
      const fetchArticle = row => fetchWebContent(row, async target => {
        downloads.push(target);
        const text = target === url ? body : latest;
        const html = '<article><h1>' + row.title + '</h1><p>' + text +
          '</p><img data-src="/a.jpg"><p>海上实验记录和志愿者讲解纪实。</p></article>';
        const response = Readable.from([Buffer.from(html)]);
        response.headers = { 'content-type': 'text/html' };
        response.statusCode = 200;
        return { response, url: target };
      });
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
          (8,1,12,'private-photo-8','2026-06-01',NULL)`);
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
      await db.query("UPDATE photos SET thumb_url='private-photo-7' WHERE id=7");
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
