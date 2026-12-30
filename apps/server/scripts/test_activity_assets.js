const assert = require('node:assert/strict');
const { test } = require('node:test');

// Import the business module without loading application configuration.
for (const modulePath of ['../db', '../lib/cos_storage']) {
  const filename = require.resolve(modulePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports: {} };
}

const activities = require('../lib/activity_assets');
const { hash } = require('../lib/wechat_monitor_content');

const workspace = { userId: 7, enabled: true, orgId: 10, unitId: 20, role: 'manager' };
const ctx = { workspace, scope: '10:20', web: { organization: '海岚大学' } };
const name = '潮汐大讲堂 · 第十六期', date = '2026-06-01';
const title = '海岚大学第16期潮汐大讲堂开讲';
const quote = '6月1日，海岚大学举办第十六期潮汐大讲堂。';
const plainText = quote + '科研团队带来深海浮标，现场演示如何用传感器测量海水盐度。';
const url = 'https://news.example.org/story/1', reportKey = 'a'.repeat(64);
const project = { id: 1, name, organization_id: 10, unit_id: 20, restricted_to_user_id: null, admin_id: 7 };
const binding = { ...project, eventId: 2, eventName: name, eventDate: date,
  bindingCount: 1, sectionId: null, sectionName: null, detached: 0 };
const webTarget = { projectId: 1, eventId: 2, name, eventDate: date, sectionName: null, sectionId: null };

function runQueries(steps) {
  const pending = [...steps];
  return {
    async query(sql, params) {
      assert.ok(pending.length, '意外的查询 ' + sql);
      const [expected, result, args] = pending.shift();
      assert.match(sql.trim(), expected);
      if (args) assert.deepEqual(params, args);
      return [result];
    },
    done() { assert.equal(pending.length, 0); },
  };
}

const lockProject = [/FROM projects p WHERE p.id=\? FOR UPDATE$/, [project], [1]];
const lockEvent = [/FROM activity_events e JOIN .*\s[\s\S]*FOR UPDATE$/, [binding], ['10:20', 10, 20, 7, 2]];
const byUrl = [/WHERE event_id=\? AND url_hash=\? FOR UPDATE$/, [], [2, hash(url)]];
const exclusions = [/a.state='excluded'/, [], ['10:20', '10:20', [2]]];
const reviewSources = [
  [/SELECT a.id, a.title, a.source_url AS url/, [], ['10:20', '10:20', 2]],
  [/AS albumDate FROM projects p WHERE p.id=\?$/, [project], [1]],
  [/FROM wechat_monitor_articles/, []],
  [/LEFT JOIN activity_web_polls/, [webTarget], ['10:20', 10, 20, '10:20', 2]],
  [/JOIN activity_web_candidates w/, [
    { projectId: 1, eventId: 2, reportKey, title, url, publishedAt: date, evidence: quote, plainText },
  ]],
  [/JOIN activity_article_archives c ON c.asset_id=a.id/, [], [[2], '10:20']],
];

test('按链接关联全网报道只检索一次，并保存候选来源和正文', async () => {
  const blocks = [{ type: 'paragraph', text: plainText }];
  const db = runQueries([
    lockProject, lockEvent, byUrl, ...reviewSources,
    [/^INSERT INTO activity_assets/, { insertId: 13 }, [2, null, null, '其他', title, url, hash(url), date, plainText, 'linked']],
    [/^INSERT INTO activity_web_reviews/, {}, [13, reportKey]],
    [/SELECT a.id, a.event_id AS eventId/, [{ id: 13, eventId: 2, url, revisionId: null }], ['10:20', [2], 13]],
    [/w.blocks AS webBlocks/, [{ id: 13, webBlocks: JSON.stringify(blocks) }], ['10:20', '10:20', [13]]],
    [/^INSERT INTO activity_article_archives.*a\.state='linked'.*a\.event_id=\?.*a\.source_url=BINARY \?.*a\.revision_id <=> \?/s,
      { affectedRows: 1 }, [JSON.stringify(blocks), plainText, null, 0, 13, 2, url, null]],
    [/^INSERT INTO activity_history/, {}, [2, 7, 'linked', null, null, 13]],
  ]);
  assert.deepEqual(await activities.linkArticle(db, ctx, 1, {
    eventId: 2, version: hash([2, [[1, null]]]), url: url + '?utm_source=test',
    title: '伪造标题', reportKey: 'b'.repeat(64),
  }), { id: 13, state: 'linked' });
  db.done();
});

test('活动绑定版本过期或报道键缺失时无写入', async () => {
  const staleBinding = runQueries([lockProject, lockEvent]);
  await assert.rejects(activities.linkArticle(staleBinding, ctx, 1, {
    eventId: 2, version: hash([2, [[1, 99]]]), url,
  }), { code: 'ACTIVITY_CHANGED' });
  staleBinding.done();

  const staleReport = runQueries([lockEvent, exclusions, ...reviewSources]);
  await assert.rejects(activities.add(staleReport, ctx, 2, {
    reportKey: 'b'.repeat(64), state: 'linked', url,
  }), { code: 'ACTIVITY_CHANGED' });
  staleReport.done();
});

test('直接排除全网报道时按报道键重新核对并记录来源', async () => {
  const db = runQueries([
    lockEvent, exclusions, ...reviewSources,
    [/^INSERT INTO activity_assets/, { insertId: 13 }, [2, null, null, '其他', title, url, hash(url), date, plainText, 'excluded']],
    [/^INSERT INTO activity_web_reviews/, {}, [13, reportKey]],
    [/^INSERT INTO activity_history/, {}, [2, 7, 'excluded', null, null, 13]],
  ]);
  assert.deepEqual(await activities.add(db, { ...ctx, intelKeys: ['news'] }, 2, {
    reportKey, state: 'excluded', title: '伪造标题',
  }), { id: 13, state: 'excluded' });
  db.done();
});

test('按链接选中情报候选后仍锁定来源并拒绝过期版本', async () => {
  const version = 'c'.repeat(64);
  // The editor provided the exact link. A generic album name cannot establish the match by itself.
  const intel = { intelId: 9, version, title, url, channel: '其他', publishedAt: date, plainText };
  const db = runQueries([
    lockProject, lockEvent, byUrl, ...reviewSources.slice(0, 3),
    [/LEFT JOIN activity_intel_matches/, [
      { projectId: 1, eventId: 2, eventName: '第三期', eventDate: date, albumTitle: '第三期', albumDate: date },
    ]],
    [/FROM activity_intel_articles WHERE .*url_hash=\? AND source_url=\?/, [intel], ['10:20', ['news'], hash(url), url]],
    [/FROM activity_intel_articles WHERE .*id IN/, [intel]],
    [/FROM activity_assets a LEFT JOIN activity_article_archives r/, []],
    [/^SELECT version FROM activity_intel_articles .* FOR UPDATE$/, [{ version: 'd'.repeat(64) }], ['10:20', 9]],
  ]);
  await assert.rejects(activities.linkArticle(db, { ...ctx, web: undefined, intelKeys: ['news'] }, 1, {
    eventId: 2, version: hash([2, [[1, null]]]), url,
  }), { code: 'ACTIVITY_CHANGED' });
  db.done();
});

test('新建活动在相册锁下查重，命中时不绑定也不记历史', async () => {
  const args = ['10:20', name, null, 7, 1, null, '10:20', name, null];
  const duplicate = runQueries([lockProject, [/^INSERT INTO activity_events/, { affectedRows: 0, insertId: 0 }, args]]);
  await assert.rejects(activities.attach(duplicate, ctx, 1, { name }), { code: 'DUPLICATE_ACTIVITY' });
  duplicate.done();

  const first = runQueries([
    lockProject,
    [/^INSERT INTO activity_events/, { affectedRows: 1, insertId: 2 }, args],
    [/^INSERT INTO activity_albums/, {}, [2, 1, null, null]],
    [/^INSERT INTO activity_history/, {}, [2, 7, 'create', 1, null, null]],
  ]);
  assert.deepEqual(await activities.attach(first, ctx, 1, { name }), { id: 2 });
  first.done();
});

test('相册报道保留阅读时的环节，供视频载入复核', async () => {
  const db = runQueries([
    [/FROM projects p WHERE p.id=/, [project]],
    [/FROM activity_events e JOIN/, [{ ...binding, sectionId: 8, sectionName: '圆桌' }]],
    [/COUNT\(\*\) AS n FROM activity_assets/, [{ event_id: 2, n: 1 }]],
    [/SELECT a.id, a.event_id AS eventId/, [{ id: 42, eventId: 2, title, url }]],
  ]);
  const { articles } = await activities.articles(db, { ...ctx, web: null }, 1);
  assert.equal(articles[0].sectionId, 8);
  db.done();
});
