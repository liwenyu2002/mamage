const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nearbySources, activeSources, sourceKey, publishedSeriesQuery } = require('../lib/queries/activity_web_seeds');

const scope = '12:34', date = '2024-02-27', keys = ['a'.repeat(64), 'b'.repeat(64)];
const options = { scope, date, keys };
const version = 'c'.repeat(64);
const base = 'https://mp.weixin.qq.com/s';
const article = (id, changes) => ({
  id, version, scope, key: keys[0], channel: '公众号', url: base + '/post-' + id, publishedAt: date,
  title: '内部标题', summary: '订阅摘要', plainText: '订阅内容', ...changes,
});

function database(articles) {
  return {
    calls: [],
    async query(sql, params) {
      this.calls.push(params);
      assert.match(sql, /FROM activity_intel_articles/);
      assert.doesNotMatch(sql, /\*|title|summary|plain_text|original_text|LIKE|OFFSET/i);
      assert.match(sql, /scope_key=\? AND feed_key IN \(\?\) AND channel='公众号'/);
      const [workspace, feeds, range, end] = params;
      const visible = articles.filter(a => a.scope === workspace && feeds.includes(a.key) && a.channel === '公众号');
      if (Array.isArray(range)) {
        assert.match(sql, /id IN \(\?\)/);
        return [visible.filter(a => range.includes(a.id))];
      }
      assert.match(sql, /FORCE INDEX \(ix_activity_intel_date\)/);
      assert.match(sql, /published_at BETWEEN \? AND \?\s+ORDER BY published_at ASC,id ASC LIMIT \d+$/);
      const limit = Number(sql.match(/LIMIT (\d+)$/)[1]);
      assert.ok(limit > 0 && limit <= 64);
      return [visible.filter(a => a.publishedAt >= range && a.publishedAt <= end)
        .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.id - b.id).slice(0, limit)];
    },
  };
}

test('跨闰日包含当日到第七天，按活动范围和订阅过滤，只暴露公开原链与复核字段', async () => {
  const long = base + '?__biz=abc&mid=12&idx=1&sn=def';
  const db = database([
    article(1, { publishedAt: '2024-03-05', url: long, key: keys[1] }),
    article(2, { publishedAt: '2024-02-26' }), article(3, { publishedAt: '2024-03-06' }),
    article(4, { scope: '12:35' }), article(5, { key: 'd'.repeat(64) }), article(6, { channel: '官网新闻' }),
    article(7), article(8, { url: article(7).url, key: keys[1] }),
  ]);
  assert.deepEqual(await nearbySources(db, options), [
    { url: article(7).url, title: '', publishedAt: date, feed: { id: 7, version } },
    { url: long, title: '', publishedAt: '2024-03-05', feed: { id: 1, version } },
  ]);
  assert.deepEqual(db.calls, [[scope, keys, date, '2024-03-05']]);
});

test('每轮最多四个不同原链，当天优先，重复链接不占用轮转名额', async () => {
  const db = database([article(9, { url: article(1).url }), ...Array.from({ length: 8 }, (_, i) =>
    article(8 - i, { publishedAt: i < 4 ? '2024-02-28' : date }))]);
  const ids = async round => (await nearbySources(db, { ...options, round })).map(row => row.feed.id);
  assert.deepEqual(await ids(0), [1, 2, 3, 4]);
  assert.deepEqual(await ids(1), [2, 3, 4, 5]);
  assert.deepEqual(await ids(4), [5, 6, 7, 8]);
  assert.deepEqual(await ids(7), [8, 1, 2, 3]);
  assert.deepEqual(await ids(8), await ids(0));
  const few = database([article(1), article(2), article(3)]);
  assert.deepEqual((await nearbySources(few, { ...options, round: 2 })).map(row => row.feed.id), [3, 1, 2]);
});

test('复核批量按编号比对，删除、撤权、换范围、链接或版本变化均失效', async () => {
  const articles = Array.from({ length: 6 }, (_, i) => article(i + 1));
  const refs = articles.map(({ id, url }) => ({ url, feed: { id, version } }));
  const db = database([article(1), article(2, { url: article(2).url.toUpperCase() }),
    article(3, { version: version.toUpperCase() }), article(4, { scope: '12:35' }), article(5, { key: keys[1] })]);
  const active = await activeSources(db, scope, [keys[0]], [...refs, refs[0], null, { url: refs[0].url }]);
  assert.deepEqual(active, new Set([sourceKey(refs[0])]));
  assert.deepEqual(db.calls, [[scope, [keys[0]], [1, 2, 3, 4, 5, 6]]]);
});

test('不同版本或订阅即使网址相同也不能借用另一条记录的授权', async () => {
  const { url } = article(1);
  const refs = [{ url, feed: { id: 1, version } }, { url, feed: { id: 1, version: '4'.repeat(64) } },
    { url, feed: { id: 2, version } }];
  const db = database([article(1), article(2, { url, key: keys[1] })]);
  assert.deepEqual(await activeSources(db, scope, [keys[0]], refs), new Set([sourceKey(refs[0])]));
});

test('两次校验均拒绝伪域名、凭据、验证页、缺少标识或夹带参数的链接', async () => {
  const urls = ['https://mp.weixin.qq.com.invalid/s/x', 'https://user@mp.weixin.qq.com/s/x',
    'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha', base, base + '/', base + '?mid=1',
    base + '?signature=x', base + '/post?token=x', base + '/x/y', null];
  const db = database(urls.map((url, i) => article(i + 1, { url })));
  assert.deepEqual(await nearbySources(db, options), []);
  assert.deepEqual(await activeSources(db, scope, keys,
    urls.map((url, i) => ({ url, feed: { id: i + 1, version } }))), new Set());
  assert.equal(db.calls.length, 1);
});

test('无效输入直接返回，不访问数据库', async () => {
  const db = database([]);
  const url = article(1).url, feed = { id: 1, version };
  for (const change of [{ scope: '0:2' }, { scope: [scope] }, { scope: '1:2x' }, { keys: [] },
    { keys: keys[0] }, { keys: [keys[0], {}] }, { keys: ['g'.repeat(64)] }]) {
    const input = { ...options, ...change };
    assert.deepEqual(await nearbySources(db, input), []);
    assert.deepEqual(await activeSources(db, input.scope, input.keys, [{ url, feed }]), new Set());
  }
  for (const change of [{ date: '2025-02-29' }, { date: '2024-2-27' }, { date: null }, { round: -1 }]) {
    assert.deepEqual(await nearbySources(db, { ...options, ...change }), []);
  }
  for (const rows of [null, {}, [], [null, { url }, { url, feed: { id: [1], version } },
    { url, feed: { id: 0, version } }, { url, feed: { id: 1, version: 'x' } }]]) {
    assert.deepEqual(await activeSources(db, scope, keys, rows), new Set());
  }
  assert.equal(db.calls.length, 0);
});

const project = { scope, projectId: 7, sectionId: null };
const event = { organization: '上海市摄影协会', date, name: '摄影培训交流会' };
const series = { kind: 'manual', name: '光影之旅系列活动', projectIds: [7, 8] };

function seriesDatabase(groups, published = false) {
  return {
    calls: 0,
    async query(sql, params) {
      if (++this.calls === 1) {
        assert.match(sql, /FROM album_desktop_workspaces WHERE organization_id=\? AND unit_key=\?/);
        assert.deepEqual(params, [12, 34]);
        return [[{ state: JSON.stringify({ groups }) }]];
      }
      assert.match(sql, /SELECT 1 FROM .*LEFT\(plain_text,4000\).*FROM activity_intel_articles/);
      assert.match(sql, /FORCE INDEX \(ix_activity_intel_date\).*scope_key=\? AND feed_key IN \(\?\) AND channel='公众号'/);
      assert.match(sql, /ORDER BY published_at DESC,id DESC LIMIT 192\).*WHERE LOCATE\(\?,textSample\)>0 AND REGEXP_LIKE\(textSample,\?,'c'\) LIMIT 1$/);
      const [workspace, feeds, organization, pattern] = params;
      assert.deepEqual([workspace, feeds, organization], [scope, keys, event.organization]);
      const marker = new RegExp(pattern);
      assert.match('「光影之旅」第三站', marker);
      assert.match('光影之旅系列', marker);
      assert.doesNotMatch('光影之旅摄影培训交流会', marker);
      return [published ? [{ 1: 1 }] : []];
    },
  };
}

test('仅项目本身且有授权订阅时读取手工系列文件夹', async () => {
  const db = seriesDatabase([series], true);
  for (const change of [{ sectionId: 1 }, { sectionId: undefined }, { projectId: '7' }]) {
    assert.equal(await publishedSeriesQuery(db, { ...project, ...change }, event, keys), '');
  }
  assert.equal(await publishedSeriesQuery(db, project, event, []), '');
  assert.equal(db.calls, 0);
});

test('非手工、单成员、归属不明确或系列名冲突时不查文章', async () => {
  for (const groups of [[{ ...series, kind: 'auto' }], [{ ...series, projectIds: [7] }],
    [{ ...series, projectIds: [8, 9] }], [{ ...series, projectIds: ['7', 8] }],
    [series, { ...series, name: '城市记忆系列' }]]) {
    const db = seriesDatabase(groups, true);
    assert.equal(await publishedSeriesQuery(db, project, event, keys), '');
    assert.equal(db.calls, 1);
  }
});

test('重复或无效编号不能充当第二个项目，有其他有效项目时仍可推断', async () => {
  for (const projectIds of [[7, 7], [7, '8', null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]]) {
    const db = seriesDatabase([{ ...series, projectIds }], true);
    assert.equal(await publishedSeriesQuery(db, project, event, keys), '');
    assert.equal(db.calls, 1);
  }
  const db = seriesDatabase([{ ...series, projectIds: [7, 7, 8] }], true);
  assert.equal(await publishedSeriesQuery(db, project, event, keys), '上海市摄影协会 光影之旅 2024年2月27日');
});

test('同名系列仅查一次近期公开证据，有证据才返回机构、系列和活动日期', async () => {
  const groups = [series, { ...series, name: '光影之旅系列' }];
  for (const published of [false, true]) {
    const db = seriesDatabase(groups, published);
    assert.equal(await publishedSeriesQuery(db, project, event, keys),
      published ? '上海市摄影协会 光影之旅 2024年2月27日' : '');
    assert.equal(db.calls, 2);
  }
});
