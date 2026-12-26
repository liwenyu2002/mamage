const { test } = require('node:test');
const assert = require('node:assert/strict');
const { intelFileError, parseActivityIntel } = require('../src/utils/activityIntelImport.js');

const story = { title: ' 校园开放日 ', url: 'https://news.example.test/open-day' };
const parse = data => parseActivityIntel(JSON.stringify(data));

test('search-external wechat maps only the five form fields and keeps the source separate', () => {
  const post = {
    kind: 'wechat', title: ' 讲座回顾 ', snippet: ' 介绍了研究进展 ', author: '文章署名',
    id: 'post-id', source_id: 'wechat-source', category: '讲座', published_at: '2026-03-31T16:00:00Z',
    url: 'https://mp.weixin.qq.com/s?__biz=example&mid=12&idx=1&sn=sample',
  };
  const data = { keyword: '讲座', limit_per_kind: 10, collections: {
    wechat: { items: [post], next_cursor: 'cursor', search_mode: 'title_and_body' },
  } };
  assert.deepEqual(parseActivityIntel('\uFEFF' + JSON.stringify(data) + '\n'), {
    articles: [{ source: 'wechat-source', article: {
      title: '讲座回顾', url: post.url, channel: '公众号', summary: '介绍了研究进展', publishedAt: '2026-04-01',
    } }],
  });
});

test('official results use the source name before the ID, never the byline', () => {
  const items = [
    { ...story, source_name: ' 新闻中心 ', source_id: 'center', author: '稿件作者' },
    { ...story, source_id: 42, author: '稿件作者' },
    { ...story, author: '稿件作者', id: 100 },
  ];
  const { articles } = parse({ collections: { official: { items, next_cursor: null, search_mode: 'title' } } });
  assert.deepEqual(articles.map(item => item.source), ['新闻中心', '42', 'news.example.test']);
  assert.deepEqual(articles[0].article, {
    title: '校园开放日', url: story.url, channel: '官网新闻', summary: '', publishedAt: '',
  });
});

test('direct arrays honor kind and infer a missing kind from the exact WeChat host', () => {
  const { articles } = parse([
    { ...story, kind: 'wechat' }, { ...story, url: 'https://mp.weixin.qq.com/s/test' },
    { ...story, url: 'http://mp.weixin.qq.com.example.test/' }, story,
    { ...story, kind: 'x' }, { ...story, kind: 'unknown' },
  ]);
  assert.deepEqual(articles.map(({ article }) => article.channel), ['公众号', '公众号', '官网新闻', '官网新闻']);
  assert.equal(parse({ kind: 'wechat', items: [story] }).articles[0].article.channel, '公众号');
});

test('grouped exports skip other collections, conflicting kinds and invalid rows', () => {
  const { articles } = parse({ collections: {
    x: { items: [story] }, official: { items: [null, {}, story, { ...story, kind: 'wechat' }] },
    wechat: { items: [{ ...story, kind: 'wechat' }, { title: '无链接' }] },
  } });
  assert.deepEqual(articles.map(item => item.article.channel).sort(), ['公众号', '官网新闻'].sort());
});

test('Shanghai days handle offsets, leap years, missing zones and invalid calendar dates', () => {
  const cases = [
    ['2026-01-01', '2026-01-01'], ['2024-02-29 23:59:59', '2024-02-29'],
    ['2025-12-31T15:59:59.999999Z', '2025-12-31'], ['2025-12-31T16:00:00Z', '2026-01-01'],
    ['2026-01-01T01:00+10:00', '2025-12-31'], ['2026-01-01 23:00:00-0500', '2026-01-02'],
    ['2026-03-01T00:01:00+08:00', '2026-03-01'], ['2026-02-29', ''], ['2026-02-30T12:00Z', ''],
    ['2026-01-01T24:00', ''], ['2026-01-01T00:00+36:00', ''], ['bad date', ''], [null, ''], [123, ''],
  ];
  for (const [published_at, expected] of cases) {
    assert.equal(parse([{ ...story, published_at }]).articles[0].article.publishedAt, expected, String(published_at));
  }
});

test('limits title and snippet without cutting a surrogate pair and never truncates links', () => {
  const url = story.url.padEnd(2048, 'a');
  const { articles } = parse([
    { title: '标'.repeat(256), snippet: '摘'.repeat(1001), url },
    { ...story, title: '文'.repeat(254) + '🎉', snippet: '稿'.repeat(999) + '🎉' },
    { ...story, url: url + 'b' },
  ]);
  assert.equal(articles.length, 2);
  assert.equal(articles[0].article.title.length, 255);
  assert.equal(articles[0].article.summary.length, 1000);
  assert.equal(articles[0].article.url, url);
  assert.equal(articles[1].article.title, '文'.repeat(254));
  assert.equal(articles[1].article.summary, '稿'.repeat(999));
});

test('invalid links, local files, scripts and URLs with credentials never become choices', () => {
  for (const url of [
    undefined, [], '', './news', '//example.test', 'file:///sample.json', 'javascript:alert(1)',
    'blob:https://example.test/1', 'data:text/html,test', 'ftp://example.test', 'https:', 'https:///bad',
    'http://bad host/', 'https://example.test/\nabc', 'https://example.test/\\foo',
    'https://user:pass@example.test/', 'https://user@example.test/', 'https://example.test/?access_token=example',
    'https://example.test/?%74oken=example', 'https://example.test/#/auth?API_KEY=example',
    'https://example.test/?accessToken=example', 'https://example.test/?X-Amz-Signature=example',
  ]) {
    assert.ok(parse([{ ...story, url }]).error, String(url));
  }
});

test('only article fields survive and obvious credentials embedded in them are skipped', () => {
  const { articles } = parse([
    { ...story, title: 'Authorization: Bearer sample-only' },
    { ...story, snippet: '{"token":"sample-only"}' },
    { ...story, snippet: 'api-key=sample-only' },
    { ...story, snippet: '普通报道', token: 'sample-only', extra: { note: 'sample-only' } },
  ]);
  assert.equal(articles.length, 1);
  assert.equal(articles[0].article.summary, '普通报道');
  assert.doesNotMatch(JSON.stringify(articles), /sample-only/);
});

test('unrelated or broken files have no selectable data and errors do not echo file contents', () => {
  const bad = ['', 'sample-private-text', '{', 'null', '[]', '{}', '{"token":"sample-private-text"}',
    '{"collections":{"official":{"items":{}}}}', JSON.stringify([{ ...story, title: '  ' }, { ...story, title: {} }])];
  for (const json of bad) {
    const result = parseActivityIntel(json);
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /sample-private-text/);
    assert.equal(result.articles, undefined);
  }
});

test('file checks reject empty, non-JSON, credentials and oversized files before reading', () => {
  const file = { name: 'search-external.JSON', size: 1024 * 1024 };
  assert.equal(intelFileError(file), '');
  assert.ok(intelFileError({ ...file, size: 0 }));
  assert.ok(intelFileError({ ...file, size: file.size + 1 }));
  assert.ok(intelFileError({ ...file, name: 'credentials.json' }));
  assert.ok(intelFileError({ ...file, name: 'result.json.txt' }));
});

test('public WeChat article identifiers survive a tracked export without forwarding session parameters', () => {
  const clean = 'https://mp.weixin.qq.com/s?__biz=example&mid=12&idx=1&sn=sample';
  const tracked = clean + '&sessionid=fixture&from=timeline&chksm=abcd#rd';
  const { articles } = parse([{ ...story, url: tracked }, { ...story, url: 'https://mp.weixin.qq.com/s/test?sessionid=fixture' }]);
  assert.deepEqual(articles.map(item => item.article.url), [clean, 'https://mp.weixin.qq.com/s/test']);
});
