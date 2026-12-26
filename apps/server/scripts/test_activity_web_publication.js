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
  assert.equal(result.publishedAt, '2026-06-01');
  assert.ok(result.blocks.some(block => block.text === body));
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
  for (const target of [wechat, article]) {
    await assert.rejects(fetchDiscoveryArticle(target, { now,
      open: fixture('', { status: 429, headers: { 'retry-after': '72000' } }) }),
    { code: 'SOURCE_RESTRICTED', retryAfter: 72000000 });
  }
  await assert.rejects(fetchDiscoveryArticle(wechat, { now, open: fixture('<title>安全验证</title><p>请完成验证</p>') }),
    { code: 'SOURCE_VERIFICATION_REQUIRED' });
  await assert.rejects(fetchDiscoveryArticle(article, { now,
    open: fixture('<title>请先登录</title><form><input type="password"></form>') }), { code: 'SOURCE_RESTRICTED' });
  const paywall = { '@type': 'NewsArticle', headline: title, isAccessibleForFree: false };
  await assert.rejects(fetchDiscoveryArticle(article, { now,
    open: fixture(page('<script type="application/ld+json">' + JSON.stringify(paywall) + '</script>')) }),
  { code: 'SOURCE_RESTRICTED' });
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
