const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ReadableStream } = require('node:stream/web');
const { fetchPage, validateFeed } = require('../lib/activity_intel_client');

// 仅用进程内生成的占位串和模拟 Fetch，不访问网络、凭据文件或数据库。
const marker = randomUUID();
const operationId = randomUUID();
const topic = { kind: 'wechat', keyword: '零一大讲堂' };
const account = { kind: 'wechat', account: '校园通讯' };
const official = { kind: 'official', sourceId: 'campus_news' };
const post = {
  title: '零一大讲堂第十六期', source_id: 'campus_mp', author_display_name: '特约记者',
  post_url: 'http://mp.weixin.qq.com/s/abc?from=share#wechat_redirect',
  published_at: '2026-03-31T16:00:00Z', content_text: '活动现场\r\n往期回顾\n旧报道',
};

function request(fetchImpl, overrides = {}) {
  return fetchPage({ feed: topic, from: '2026-04-01', to: '2026-04-30', operationId,
    token: marker, fetchImpl, ...overrides });
}

function mockPages(...pages) {
  const calls = [];
  return {
    calls,
    fetch: async (url, options) => {
      calls.push({ url: new URL(url), options });
      return Response.json(pages.shift());
    },
  };
}

test('校验仅保留明确订阅，允许公众号账号、公共主题及带主题的信源限定', () => {
  assert.deepEqual(validateFeed(Object.freeze({ kind: 'wechat', account: ' 校园通讯 ' })), account);
  assert.deepEqual(validateFeed({ kind: 'wechat', keyword: ' 零一大讲堂 ' }), topic);
  assert.deepEqual(validateFeed({ ...topic, sourceId: ' campus_mp ' }), { ...topic, sourceId: 'campus_mp' });
  assert.deepEqual(validateFeed({ ...account, keyword: ' AI ' }), { ...account, keyword: 'AI' });
  assert.deepEqual(validateFeed(official), official);
  assert.deepEqual(validateFeed({ ...official, keyword: ' 人工智能 ' }), { ...official, keyword: '人工智能' });
});

test('拒绝订阅范围不明、未知字段、空账号、过短主题、公众号只填信源和官网缺少 ID', () => {
  for (const feed of [
    null, [], {}, { kind: 'x', keyword: '讲堂' }, { kind: 'wechat' }, { kind: 'official', keyword: '讲堂' },
    { ...topic, acount: '校园通讯' }, { ...topic, account_name: '校园通讯' }, { ...topic, source_id: 'campus_mp' },
    { ...topic, account: '  ' }, { ...topic, account: null }, { ...topic, account: undefined },
    { ...topic, sourceId: '' }, { ...account, sourceId: 'campus_mp' }, { kind: 'wechat', sourceId: 'campus_mp' },
    { ...account, account: '%' }, { ...official, sourceId: 'a,b' }, { ...official, account: '校园通讯' },
    { ...official, url: 'https://example.org' }, Object.create(topic),
    ...['', '　 ', '讲', ' 讲  ', '讲%', '*_', '讲\n堂', '字'.repeat(129), 22, null, ['讲堂']].map(keyword => ({ ...topic, keyword })),
  ]) assert.throws(() => validateFeed(feed));
});

test('无效参数在请求前失败，调用方必须注入授权和 UUID，不能回退到其他来源', async () => {
  const mock = mockPages();
  for (const overrides of [
    { feed: { ...topic, acount: '校园通讯' } }, { from: null }, { from: '2026-02-29' }, { to: '2026-3-31' },
    { to: '2026-03-31' }, { cursor: ['abc'] }, { cursor: 'a\nb' }, { cursor: 'x'.repeat(2049) },
    { operationId: '123' }, { operationId: operationId + '\r\n' }, { token: undefined }, { token: '' },
    { token: marker + '\n' }, { token: '  ' }, { token: 1 },
  ]) await assert.rejects(request(mock.fetch, overrides));
  assert.equal(mock.calls.length, 0);
});

test('主题订阅逐页读取并复用操作 ID，公众号信源仅本地精确过滤，整页跳过仍保留游标', async () => {
  const cursor = 'a+/=&cursor=other';
  const feed = { ...topic, sourceId: 'campus_mp' };
  const mock = mockPages({
    items: [{ ...post, source_id: 'CAMPUS_MP' }, { ...post, source_id: 'campus_mp_2' },
      { ...post, source_id: undefined, author_display_name: feed.sourceId }, { ...post, title: '其他报道' }],
    next_cursor: cursor,
  }, { items: [post], next_cursor: null });
  const first = await request(mock.fetch, { feed, cursor: null });
  assert.deepEqual(first, { items: [], nextCursor: cursor, skipped: 4 });
  assert.equal(mock.calls.length, 1);
  const second = await request(mock.fetch, { feed, cursor: first.nextCursor });
  assert.deepEqual(second, { items: [{
    title: post.title, channel: '公众号', url: 'https://mp.weixin.qq.com/s/abc', publishedAt: '2026-04-01',
    plainText: '活动现场\n往期回顾\n旧报道', summary: '活动现场 往期回顾 旧报道',
  }], nextCursor: null, skipped: 0 });
  assert.equal(mock.calls.length, 2);
  for (const [index, { url, options }] of mock.calls.entries()) {
    assert.equal(url.origin + url.pathname, 'https://intelligence.lab.bza.edu.cn/api/social-posts/wechat-mp');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      page_size: '20', sort_by: 'published_at', order: 'desc', keyword: topic.keyword,
      date_from: '2026-04-01T00:00:00+08:00', date_to: '2026-04-30T23:59:59.999999+08:00',
      ...(index ? { cursor } : {}),
    });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
    const headers = new Headers(options.headers);
    assert.equal(headers.get('X-Intel-Operation-Id'), operationId);
    assert.ok(headers.get('Authorization') === 'Bearer ' + marker);
    assert.equal(headers.get('Accept'), 'application/json');
  }
});

test('已指定公众号信源和公开词时避免上游账号名漏检，逐条核验信源和返回的账号名', async () => {
  const feed = { ...account, ...topic, sourceId: post.source_id };
  const mock = mockPages({ items: [post, { ...post, source_id: 'other' },
    { ...post, account_name: '其他账号' }, { ...post, source_id: null }] });
  const result = await request(mock.fetch, { feed });
  assert.equal(result.items.length, 1);
  assert.equal(result.skipped, 3);
  const params = mock.calls[0].url.searchParams;
  assert.equal(params.has('account_name'), false);
  assert.equal(params.has('source_id'), false);
  assert.equal(params.get('keyword'), topic.keyword);
});

test('公众号账号只用 account_name 定向及核对，署名不作为账号证据', async () => {
  const mock = mockPages({ items: [
    post, { ...post, account_name: account.account, author: '另一位作者' },
    { ...post, account_name: '其他账号', author: account.account, author_display_name: account.account },
  ] });
  const page = await request(mock.fetch, { feed: account, cursor: '' });
  const params = mock.calls[0].url.searchParams;
  assert.equal(params.get('account_name'), account.account);
  for (const key of ['keyword', 'source_id', 'cursor', 'author']) assert.equal(params.has(key), false);
  assert.equal(page.items.length, 2);
  assert.equal(page.skipped, 1);
  assert.equal(page.nextCursor, null);
});

test('无信源限制的公众号主题检索只发关键词，可跨账号命中，不要求回传账号', async () => {
  const mock = mockPages({ items: [post, { ...post, source_id: 'another_mp', account_name: '另一公众号',
    post_url: 'https://mp.weixin.qq.com/s/second', title: '校园动态', content_text: topic.keyword }] });
  const page = await request(mock.fetch);
  const params = mock.calls[0].url.searchParams;
  assert.equal(params.get('keyword'), topic.keyword);
  assert.equal(params.has('account_name'), false);
  assert.equal(params.has('source_id'), false);
  assert.equal(page.items.length, 2);
  assert.equal(page.skipped, 0);
});

test('官网按 UTC 日界和 source_id 定向，固定全文检索，规范原文链接，优先使用中文正文及独立摘要', async () => {
  const article = { title: '论坛回顾', source_id: official.sourceId, url: 'https://example.org/news?id=8&utm_source=share#top',
    published_at: '2026-05-01T07:59:59.999999+08:00', content_zh: '中文正文', content_text: 'Campus AI & IT', summary: '活动摘要' };
  const mock = mockPages({ items: [article, { ...article, source_id: 'other' }, { ...article, source_id: null },
    { ...article, published_at: '2026-04-01T07:59:59+08:00' }, { ...article, url: post.post_url }] });
  const page = await request(mock.fetch, { feed: { ...official, keyword: 'ai & IT' }, cursor: 'next/2' });
  const { url } = mock.calls[0];
  assert.equal(url.origin + url.pathname, 'https://intelligence.lab.bza.edu.cn/api/articles');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    source_id: official.sourceId, keyword: 'ai & IT', keyword_scope: 'all', count_exact: 'false',
    page_size: '20', sort_by: 'published_at', order: 'desc', cursor: 'next/2',
    date_from: '2026-04-01', date_to: '2026-04-30',
  });
  assert.deepEqual(page, { items: [{ title: '论坛回顾', channel: '官网新闻', publishedAt: '2026-04-30',
    url: 'https://example.org/news?id=8', plainText: '中文正文', originalText: 'Campus AI & IT', summary: '活动摘要' }], skipped: 4, nextCursor: null });
});

test('逐条跳过越界、错误或只有抓取时间的记录，以及非法、跨渠道链接和无关内容', async () => {
  const invalid = [
    null, [], { ...post, title: '其他话题', author: topic.keyword },
    ...[null, undefined, '2026-04-31', '2026-04-01junk', '2026-04-01T24:00:00Z', '2026-03-31T15:59:59Z',
      '2026-04-30T16:00:00Z'].map(published_at => ({ ...post, published_at, crawled_at: '2026-04-01' })),
    ...['', 'javascript:void(0)', 'https://example.org/s/other', 'https://mp.weixin.qq.com/s',
      'https://mp.weixin.qq.com/profile'].map(post_url => ({ ...post, post_url })),
  ];
  const mock = mockPages({ items: [...invalid, { ...post, published_at: '2026-04-30T15:59:59.999999Z' }] });
  const page = await request(mock.fetch);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].publishedAt, '2026-04-30');
  assert.equal(page.skipped, invalid.length);
});

test('缺标题取首行，按 UTF-16 长度安全截断，不传出多余响应字段', async () => {
  const mock = mockPages({ items: [
    { ...post, title: null, content_text: '现场速递\n' + topic.keyword, published_at: '2026-04-08' },
    { ...post, title: topic.keyword + '字'.repeat(300), summary: '字'.repeat(199) + '📷',
      content_text: '文'.repeat(1999) + '📷', extra: '内部字段' },
    { ...post, title: '讲座', content_text: null, summary: topic.keyword },
  ] });
  const { items } = await request(mock.fetch);
  assert.equal(items[0].title, '现场速递');
  assert.equal(items[1].title.length, 255);
  assert.equal(items[1].summary, '字'.repeat(199));
  assert.equal(items[1].plainText, '文'.repeat(1999));
  assert.equal(items[1].originalText, '文'.repeat(1999) + '📷');
  assert.deepEqual(Object.keys(items[1]).sort(), ['channel', 'originalText', 'plainText', 'publishedAt', 'summary', 'title', 'url']);
  assert.equal(items[2].plainText, topic.keyword);
});

test('拒绝错误分页结构、超量记录和无进展游标', async () => {
  for (const payload of [null, [], {}, { items: {} }, { items: Array(21).fill(post) },
    ...[123, {}, 'again', 'a\nb', 'x'.repeat(2049)].map(next_cursor => ({ items: [], next_cursor }))]) {
    await assert.rejects(request(mockPages(payload).fetch, { cursor: 'again' }));
  }
});

test('拒绝重定向、错误状态、无效 JSON 和读取异常，异常不带原始内容或授权信息', async () => {
  for (const fetch of [
    async () => { throw new Error(marker); },
    async () => new Response(marker, { status: 401, statusText: marker }),
    async () => new Response(marker, { status: 302 }),
    async () => Object.defineProperty(Response.json({ items: [] }), 'redirected', { value: true }),
    async () => Object.defineProperty(Response.json({ items: [] }), 'url', { value: 'https://example.org/' }),
    async () => new Response(marker),
    async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(marker)); } })),
    mockPages({ items: [], next_cursor: marker }).fetch,
    mockPages({ items: [{ ...post, summary: '上游回显 ' + marker }] }).fetch,
  ]) {
    await assert.rejects(request(fetch), error => {
      assert.ok(!error.stack.includes(marker) && !JSON.stringify(error).includes(marker) && !error.cause);
      return true;
    });
  }
});

test('按声明长度及实际流式读取字节双重限量，超限停止读取', async () => {
  await assert.rejects(request(async () => Response.json({ items: [] }, { headers: { 'Content-Length': '9000000' } })));
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(128 * 1024).fill(32)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(request(async () => new Response(stream)));
  assert.ok(cancelled);
});

test('超时覆盖请求与读取正文两个阶段，均主动中止', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stalled of [() => new Promise(() => {}), () => new Response(new ReadableStream())]) {
    let signal;
    const pending = request((url, options) => { signal = options.signal; return stalled(); });
    await Promise.resolve();
    t.mock.timers.tick(30000);
    await assert.rejects(pending, /超时/);
    assert.ok(signal.aborted);
  }
});
