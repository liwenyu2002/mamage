const { test } = require('node:test');
const assert = require('node:assert/strict');
const { intelFileError, parseActivityIntel, parseXiaohongshuShare, publicArticleUrl, reportLink,
  xiaohongshuTitleSearch } = require('../src/utils/activityIntelImport.js');

const story = { title: ' 校园开放日 ', url: 'https://news.example.test/open-day' };
const parse = data => parseActivityIntel(JSON.stringify(data));

const noteId = '6ad78f03000000002a00da92';
const noteUrl = 'https://www.xiaohongshu.com/explore/' + noteId;
const tracking = '?xsec_token=PRIVATE&xsec_source=share&access_token=PRIVATE&user_id=PRIVATE#token=PRIVATE';

test('小红书分享保留笔记 ID 或原始短码，不带分享凭据', () => {
  for (const [link, url] of [
    [noteUrl, noteUrl], ['http://xiaohongshu.com/discovery/item/' + noteId.toUpperCase() + '/', noteUrl],
    ['https://www.xiaohongshu.com/user/profile/0123456789abcdef01234567/' + noteId, noteUrl],
    ['https://www.xiaohongshu.com/search_result/' + noteId, noteUrl],
    ['http://xhslink.com/o/xxx', 'https://xhslink.com/o/xxx'],
    ['http://xhslink.com/a/AbC123', 'https://xhslink.com/a/AbC123'],
    ['https://xhslink.com/Foo123', 'https://xhslink.com/Foo123'],
  ]) {
    const tracked = link + tracking;
    assert.deepEqual(parseXiaohongshuShare(tracked), { url, title: '' });
    assert.deepEqual(parseXiaohongshuShare('秋季论坛 🍁 ... \n' + tracked + '\n复制后打开【小红书】查看笔记！'),
      { url, title: '秋季论坛 🍁' });
    assert.equal(publicArticleUrl(tracked), url);
    assert.equal(reportLink(tracked, '小红书').href, url);
    const { article } = parse([{ ...story, url: tracked }]).articles[0];
    assert.equal(article.url, url);
    assert.equal(article.channel, '小红书');
  }
});

test('非笔记、伪域名、嵌套地址、含凭据或多个链接的文案不能当作笔记', () => {
  for (const link of [
    noteUrl.slice(0, -1), noteUrl + '0', noteUrl.slice(0, -1) + 'g', noteUrl + '/more',
    noteUrl.replace('explore', 'user/profile'), noteUrl.replace('explore', 'user/../explore'),
    noteUrl.replace('www.', 'evil.'), noteUrl.replace('.com/', '.com:8080/'),
    noteUrl.replace('www.', 'name:pass@www.'), 'https://www.xiaohongshu.com/search_result?keyword=test',
    'https://xhslink.com/', 'https://xhslink.com/m/ABC123', 'https://xhslink.com/user', 'https://xhslink.com/o/abc/more',
    'https://bad.xhslink.com/o/abc', 'https://xhslink.com@www.example.org/o/abc',
  ]) {
    assert.equal(parseXiaohongshuShare('论坛 ' + link), null, link);
    assert.equal(publicArticleUrl(link), '', link);
    assert.equal(reportLink(link), null, link);
  }
  for (const link of [
    'https://xhslink.com.example.org/o/abc', noteUrl.replace('.com/', '.com.evil.test/'),
    'https://example.org/?redirect=' + noteUrl, 'javascript:' + noteUrl, noteUrl + ' ' + noteUrl, story.url,
  ]) {
    assert.equal(parseXiaohongshuShare(link), null);
    assert.equal(reportLink(link, '小红书'), null);
  }
  assert.equal(publicArticleUrl(story.url), story.url);
  assert.equal(publicArticleUrl(story.url + '?Xsec%5FToken=PRIVATE'), '');
  assert.equal(reportLink(story.url + '#/login?xsec_token=PRIVATE'), null);
});

test('分享中的敏感内容不进标题和搜索，搜索词按一个参数编码', () => {
  assert.equal(parseXiaohongshuShare('xsec_token=PRIVATE ' + noteUrl).title, '');
  assert.equal(parseXiaohongshuShare('标'.repeat(254) + '🍁 ' + noteUrl).title, '标'.repeat(254));
  assert.equal(xiaohongshuTitleSearch('xsec_token=PRIVATE'), '');
  assert.equal(xiaohongshuTitleSearch(noteUrl + tracking), '');
  const search = new URL(xiaohongshuTitleSearch(' 秋季论坛 #01 & Q+A '));
  assert.equal(search.origin + search.pathname, 'https://www.xiaohongshu.com/search_result');
  assert.deepEqual([...search.searchParams], [['keyword', '秋季论坛 #01 & Q+A']]);
});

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
