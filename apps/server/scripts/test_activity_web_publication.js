const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Readable } = require('node:stream');
const { fetchDiscoveryArticle } = require('../lib/activity_web_publication');
const { createSourceBackoff } = require('../lib/activity_web_backoff');

const title = '海岚大学潮汐大讲堂第十六期开讲';
const article = { title, url: 'https://news.example.org/story' };
const body = '海岚大学第十六期潮汐大讲堂于六月一日举办。研究团队在现场介绍了海上测绘与声学观测的基本方法。';
const now = Date.parse('2026-06-04T01:00:00Z');
function fixture(html, { status = 200, headers = {} } = {}) {
  return async url => ({
    url, response: Object.assign(Readable.from([Buffer.from(html.slice(0, 31)), Buffer.from(html.slice(31))]), {
      statusCode: status, headers: { 'content-type': 'text/html; charset=UTF-8', ...headers },
    }),
  });
}
const page = head => '<html><head><title>' + title + '</title>' + head +
  '</head><body><article><h1>' + title + '</h1><p>' + body + '</p><p>参会学生参加现场演示并完成分组交流。</p></article></body></html>';
const meta = (key, value) => '<meta property="' + key + '" content="' + value + '">';

test('publisher metadata chooses the original day from the same response without using the modification date', async () => {
  const raw = page(meta('article:modified_time', '2026-06-04') +
    meta('article:published_time', '2026-05-31T23:05:00Z'));
  let calls = 0;
  const result = await fetchDiscoveryArticle({ ...article, publishedAt: '2026-06-04' }, {
    now, open: async url => { calls++; return fixture(raw)(url); },
  });
  assert.equal(calls, 1);
  assert.equal(result.title, title);
  assert.equal(result.publishedAt, '2026-06-01');
  assert.ok(result.blocks.some(block => block.text === body));
});

test('URL-only discovery verifies a university headline, body and matching publication date in one request', async () => {
  const raw = '<title>' + title + '-海岚大学新闻网</title>' +
    '<script type="application/ld+json">' + JSON.stringify({ '@type': 'NewsArticle', headline: title, datePublished: '2026-05-31' }) +
    '</script><h2 class="arti_title">' + title + '</h2><div class="wp_articlecontent"><p>' + body + '</p></div>';
  const row = { ...article, title: '' };
  let calls = 0;
  const result = await fetchDiscoveryArticle(row, { now, open: async (target, options) => {
    calls++;
    assert.equal(target, article.url);
    assert.equal(options.maxRedirects, 2);
    assert.throws(() => options.validateUrl(new URL('https://elsewhere.example.org/post')));
    return fixture(raw)(target);
  } });
  assert.equal(calls, 1);
  assert.equal(row.title, '');
  assert.equal(result.title, title);
  assert.equal(result.publishedAt, '2026-05-31');
  assert.deepEqual(result.blocks, [{ type: 'paragraph', text: body }]);
  await assert.rejects(fetchDiscoveryArticle({ ...article, title: '不同的报道' }, { open: fixture(raw) }), /NO_VERIFIED_ARTICLE/);
});

const headerPage = (info, head = '', heading = '<h1>' + title + '</h1>') =>
  '<title>' + title + '-海岚大学新闻网</title>' + head +
  '<div class="new-info-page-header">' + heading + '<div class="new-info-page-header-info">' +
  info + '</div></div><div class="wp_articlecontent"><p>' + body + '</p></div>';
const label = '<span>日期： 2025-06-27</span>';

test('a labelled date under the verified headline works with or without a supplied title in one read', async () => {
  for (const row of [article, { ...article, title: '' }, { url: article.url }]) {
    let calls = 0;
    const result = await fetchDiscoveryArticle(row, { open: async url => {
      calls++;
      return fixture(headerPage(label))(url);
    } });
    assert.equal(calls, 1);
    assert.equal(result.title, title);
    assert.equal(result.publishedAt, '2025-06-27');
    assert.deepEqual(result.blocks, [{ type: 'paragraph', text: body }]);
  }
  const raw = '<article><header><h1>' + title + '</h1><div><span>来源：校报</span>' +
    '<span>发布时间: 2025-06-27 12:30</span></div></header><p>' + body + '</p></article>';
  assert.equal((await fetchDiscoveryArticle(article, { open: fixture(raw) })).publishedAt, '2025-06-27');
});

test('a header label cannot override publisher data or resolve invalid or conflicting publication metadata', async () => {
  const published = meta('article:published_time', '2025-06-26');
  const json = '<script type="application/ld+json">' + JSON.stringify({
    '@type': 'NewsArticle', headline: title, datePublished: '2025-06-25',
  }) + '</script>';
  for (const [head, expected] of [[published + json, '2025-06-26'], [json, '2025-06-25'],
    [published + meta('og:published_time', '2025-06-24'), null], [meta('article:published_time', '2025-02-30'), null]]) {
    assert.equal((await fetchDiscoveryArticle(article, { open: fixture(headerPage(label, head)) })).publishedAt, expected);
  }
  const raw = headerPage(label) + '<main><time class="pubdate" datetime="2025-06-23"></time></main>';
  assert.equal((await fetchDiscoveryArticle(article, { open: fixture(raw) })).publishedAt, '2025-06-23');
});

test('ambiguous headings, body dates, related stories and restricted pages cannot supply a header date', async () => {
  for (const raw of [
    headerPage('活动日期：2025-06-27'), headerPage('更新日期：2025-06-27'), headerPage('2025-06-27'),
    headerPage('日期：2025-02-29'), headerPage(label + '<span>发布日期：2025-06-28</span>'),
    headerPage('<a href="/related">' + label + '</a>'), headerPage('<span hidden>日期：2025-06-27</span>'),
    headerPage('活动' + label), headerPage(label, '', '<h1>' + title + '-其他栏目</h1>'),
    headerPage(label) + '<h1>' + title + '</h1>',
    page('').replace('<p>', '<div>' + label + '</div><p>'),
    headerPage(label).replace('new-info-page-header"', 'related-header"'),
  ]) {
    assert.equal((await fetchDiscoveryArticle(article, { open: fixture(raw) })).publishedAt, null);
  }
  await assert.rejects(fetchDiscoveryArticle({ url: article.url, title: '' }, {
    open: fixture(headerPage(label) + '<form><input type="password"></form>'),
  }), { code: 'SOURCE_RESTRICTED' });
});

test('URL-only WeChat discovery uses the imported headline and body, preserving the request boundary', async () => {
  const row = { title: '', url: 'https://mp.weixin.qq.com/s/fixture' };
  const content = '<div id="js_content"><p>' + title + '</p><p>' + body + '</p></div>';
  for (const head of ['<h1 id="activity-name">' + title + '</h1>', meta('og:title', title)]) {
    let calls = 0;
    const result = await fetchDiscoveryArticle(row, { open: async (url, options) => {
      calls++;
      assert.equal(options.maxRedirects, 5);
      assert.throws(() => options.validateUrl(article.url));
      return fixture(head + '<script>var ct="1780275600"</script>' + content)(url);
    } });
    assert.equal(calls, 1);
    assert.equal(result.title, title);
    assert.equal(result.publishedAt, '2026-06-01');
    assert.deepEqual(result.blocks, [{ type: 'paragraph', text: body }]);
    await assert.rejects(fetchDiscoveryArticle({ ...row, title: '不同的报道' }, { open: fixture(head + content) }), /NO_VERIFIED_ARTICLE/);
  }
  for (const raw of [content, '<title>' + title + '</title>' + content, meta('og:title', '安全验证') + content,
    meta('og:title', title) + '<div id="js_content"><p>当前环境异常，请完成验证后继续访问。</p></div>',
    meta('og:title', title) + '<div id="js_content"><p>正在加载...</p></div>',
    meta('og:title', title) + '<div id="js_content"><p>' + title + '</p></div>']) {
    await assert.rejects(fetchDiscoveryArticle(row, { open: fixture(raw) }));
  }
  await assert.rejects(fetchDiscoveryArticle(row, { open: fixture('<title>安全验证</title><p>请完成验证</p>') }),
    { code: 'SOURCE_VERIFICATION_REQUIRED' });
  await assert.rejects(fetchDiscoveryArticle(row, { open: fixture(meta('og:title', title) + content +
    '<form><input type="password"></form>') }), { code: 'SOURCE_RESTRICTED' });
});

test('invalid dates fall back to matching Article JSON-LD; inconsistent or modified-only dates are unknown', async () => {
  const data = { '@graph': [{ '@type': 'NewsArticle', headline: '另一篇报道', datePublished: '2026-06-03' },
    { '@type': 'NewsArticle', headline: title, datePublished: '2026-05-31' }] };
  const raw = page(meta('article:published_time', '2026-02-30') + meta('article:modified_time', '2026-06-04') +
    '<script type="application/ld+json">' + JSON.stringify(data) + '</script>');
  assert.equal((await fetchDiscoveryArticle(article, { now, open: fixture(raw) })).publishedAt, '2026-05-31');
  for (const metadata of [meta('article:modified_time', '2026-06-04'),
    meta('article:published_time', '2026-06-01') + meta('og:published_time', '2026-06-02')]) {
    assert.equal((await fetchDiscoveryArticle(article, { now, open: fixture(page(metadata)) })).publishedAt, null);
  }
});

test('WeChat timestamps and clear verification or login restrictions preserve the existing fetch boundary', async () => {
  const wechat = { ...article, url: 'https://mp.weixin.qq.com/s/fixture' };
  const raw = '<h1 id="activity-name">' + title + '</h1><script>var ct="' +
    Math.floor(Date.parse('2026-06-01T01:00:00Z') / 1000) + '";</script><div id="js_content"><p>' + body + '</p></div>';
  assert.equal((await fetchDiscoveryArticle(wechat, { now, open: fixture(raw) })).publishedAt, '2026-06-01');
  for (const target of [wechat, article, { ...wechat, title: '' }, { ...article, title: '' }]) {
    await assert.rejects(fetchDiscoveryArticle(target, { now,
      open: fixture('', { status: 429, headers: { 'retry-after': '72000' } }) }),
    { code: 'SOURCE_RESTRICTED', retryAfter: 72000000 });
  }
  await assert.rejects(fetchDiscoveryArticle(wechat, { now, open: fixture('<title>安全验证</title><p>请完成验证</p>') }),
    { code: 'SOURCE_VERIFICATION_REQUIRED' });
  await assert.rejects(fetchDiscoveryArticle(article, { now,
    open: fixture('<title>请先登录</title><form><input type="password"></form>') }), { code: 'SOURCE_RESTRICTED' });
  const paywall = { '@type': 'NewsArticle', headline: title, isAccessibleForFree: false };
  for (const target of [article, { ...article, title: '' }]) {
    await assert.rejects(fetchDiscoveryArticle(target, { now,
      open: fixture(page('<script type="application/ld+json">' + JSON.stringify(paywall) + '</script>')) }),
    { code: 'SOURCE_RESTRICTED' });
  }
});

test('restricted entries are scoped, expire, and evict old entries at the capacity', () => {
  const backoff = createSourceBackoff({ limit: 2 });
  const HOUR = 3600000;
  assert.equal(backoff.defer('scope', '/transient', { status: 503 }, now), false);
  assert.equal(backoff.pending('scope', '/transient', now), false);
  backoff.defer('scope', '/first', { status: 403 }, now);
  backoff.defer('scope', '/second', { status: 429, retryAfter: 72 * HOUR }, now);
  assert.equal(backoff.pending('scope', '/second', now + 23 * HOUR), true);
  assert.equal(backoff.pending('other', '/second', now), false);
  backoff.defer('scope', '/third', { code: 'SOURCE_VERIFICATION_REQUIRED' }, now);
  assert.equal(backoff.pending('scope', '/first', now), false);
  backoff.prune(now + 24 * HOUR);
  assert.equal(backoff.pending('scope', '/second', now + 24 * HOUR), false);
  assert.equal(backoff.pending('scope', '/third', now + 24 * HOUR), false);
});
