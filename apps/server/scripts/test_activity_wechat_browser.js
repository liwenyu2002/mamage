const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const dns = require('node:dns').promises;
const https = require('node:https');
const cheerio = require('cheerio');
const { chromium } = require('playwright');
const remote = require('../lib/public_remote_fetch');
const { readPublicArticle } = require('../lib/activity_wechat_browser');

const url = 'https://mp.weixin.qq.com/s/sample-01';
const cdn = 'https://mmbiz.qpic.cn/mmbiz_jpg/';
const original = '<h1 id="activity-name">报道</h1><div id="js_content"><p>正文</p></div>';

function response(body, statusCode = 200, headers = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode, headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function source(t, body = original) {
  return t.mock.method(remote, 'openPublicHttps', async target => ({ url: target, response: response(body) }));
}

// No test may resolve a real name or make a connection, even if a mock is missed.
beforeEach(t => {
  t.mock.method(dns, 'lookup', async () => assert.fail('unexpected DNS lookup'));
  t.mock.method(https, 'request', () => assert.fail('unexpected HTTPS request'));
});

function browser(t, overrides = {}) {
  const closed = t.mock.fn(async () => {});
  const page = {
    setContent: t.mock.fn(async () => {}),
    evaluate: t.mock.fn(async (compute, data) => {
      // Exercise the trusted layout function without a browser binary. Only the CSS
      // cascade is simulated. No publisher markup is parsed or run in this stub.
      const element = () => ({ style: {}, append() {} });
      globalThis.document = { createElement: element, body: element(), head: element() };
      globalThis.getComputedStyle = el => ({
        display: el.className === 'invisible' ? 'none' : 'block',
        width: el.className === 'pixel' ? '1px' : 'auto',
        backgroundImage: el.className === 'cover' ? 'url("' + cdn + 'cover/640?from=share")' : 'none',
      });
      try { return compute(data); } finally { delete globalThis.document; delete globalThis.getComputedStyle; }
    }),
    ...overrides,
  };
  const context = { route: t.mock.fn(async () => {}), newPage: async () => page };
  const newContext = t.mock.fn(async () => context);
  const launch = t.mock.method(chromium, 'launch', async () => ({ newContext, close: closed }));
  return { launch, newContext, context, page, closed };
}

test('one pinned anonymous GET and an isolated offline layout yield only public article fields', async t => {
  const fixture = '<head><title>页面</title><base href="https://example.invalid/">' +
    '<link rel="preconnect" href="https://example.invalid"><style>.invisible {display:none}</style></head>' +
    '<body>推荐阅读<h1 id="activity-name">现场 &amp; 报道<script>bad()</script></h1>' +
    '<a id="js_name" href="https://example.invalid">发布单位</a><em id="publish_time">2026-04-30</em>' +
    '<div id="js_content"><!--tracking--><p style="text-align:center" onclick="bad()">开头' +
    '<a href="http://127.0.0.1/?token=hidden" ping="https://example.invalid/">链接文字</a></p>' +
    '<img alt="师生" data-w="800" data-ratio="0.75" src="https://example.invalid/placeholder" ' +
    'data-src="//mmbiz.qpic.cn/mmbiz_jpg/real/640?wx_fmt=jpeg&amp;wxfrom=5&amp;token=hidden#rd" onerror="bad()">' +
    '<section class="cover" data-lazy-bgimg="' + cdn + 'lazy/640?scene=1"></section>' +
    '<p class="invisible">隐藏内容</p><section class="cover"></section>' +
    '<svg><image data-src="https://mmecoa.qpic.cn/sz_mmecoa_gif/demo/640?wx_fmt=gif&spm=x"/></svg>' +
    '<script>fetch("https://example.invalid")</script><iframe src="http://127.0.0.1/"></iframe>' +
    '<form action="/s/track">表单</form><p>结束</p></div>广告</body>';
  const mock = browser(t);
  const requestOptions = [];
  dns.lookup.mock.mockImplementation(async hostname => {
    assert.equal(hostname, 'mp.weixin.qq.com');
    return [{ address: '93.184.216.34', family: 4 }];
  });
  https.request.mock.mockImplementation((target, options, done) => {
    requestOptions.push({ target, options });
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => options.lookup(target.hostname, {}, (err, address) => {
      assert.ifError(err);
      assert.equal(address, '93.184.216.34');
      done(response(fixture, 200, { 'set-cookie': 'unused=fixture' }));
    });
    return request;
  });
  const { html, finalUrl } = await readPublicArticle(url.replace('https:', 'http:') + '?from=timeline&pass_ticket=fixture#wechat_redirect');
  assert.equal(finalUrl, url);
  assert.equal(dns.lookup.mock.callCount(), 1);
  assert.equal(requestOptions.length, 1);
  const [{ target, options }] = requestOptions;
  assert.equal(target.href, url);
  assert.equal(options.method, 'GET');
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'User-Agent']);
  assert.ok(options.signal instanceof AbortSignal);
  const launch = mock.launch.mock.calls[0].arguments[0];
  assert.deepEqual(launch.env, {});
  assert.equal(launch.headless, true);
  assert.ok(launch.args.includes('--host-resolver-rules=MAP * ~NOTFOUND'));
  const settings = mock.newContext.mock.calls[0].arguments[0];
  assert.equal(settings.offline, true);
  assert.equal(settings.javaScriptEnabled, false);
  assert.equal(settings.serviceWorkers, 'block');
  assert.equal(settings.storageState, undefined);
  const [pattern, handler] = mock.context.route.mock.calls[0].arguments;
  assert.equal(pattern, '**/*');
  const abort = t.mock.fn();
  await handler({ abort });
  assert.equal(abort.mock.callCount(), 1);
  const shell = mock.page.setContent.mock.calls[0].arguments[0];
  assert.match(shell, /default-src 'none'/);
  assert.doesNotMatch(shell, /报道|http:|https:|script/);
  assert.doesNotMatch(JSON.stringify(mock.page.evaluate.mock.calls[0].arguments[1]), /bad\(\)|127\.0\.0|example\.invalid|unused=fixture/);
  assert.equal(mock.closed.mock.callCount(), 1);
  const $ = cheerio.load(html);
  assert.deepEqual($('[id]').toArray().map(el => el.attribs.id), ['activity-name', 'js_name', 'publish_time', 'js_content']);
  assert.equal($('#activity-name').text(), '现场 & 报道');
  assert.equal($('#js_name').text(), '发布单位');
  assert.equal($('#publish_time').text(), '2026-04-30');
  assert.equal($('#js_content').text(), '开头链接文字结束');
  assert.equal($('img').attr('src'), cdn + 'real/640?wx_fmt=jpeg');
  assert.equal($('img').attr('alt'), '师生');
  assert.equal($('img').attr('data-w'), '800');
  assert.equal($('image').attr('href'), 'https://mmecoa.qpic.cn/sz_mmecoa_gif/demo/640?wx_fmt=gif');
  assert.match($('section').eq(0).attr('style'), /lazy\/640/);
  assert.match($('section').eq(1).attr('style'), /cover\/640/);
  assert.match($('p').first().attr('style'), /text-align:\s*center/);
  assert.doesNotMatch(html, /广告|推荐阅读|表单|tracking|script|iframe|bad\(\)|example\.invalid|127\.0\.0|token|scene|from=|spm=|pass_ticket/);
});

test('keeps only long-link identity and safe CDN references, never an active link or arbitrary CSS URL', async t => {
  const open = source(t, '<div id="js_content"><p>正文</p>' +
    '<img src="file:///local"><img src="http://[::1]/"><img src="https://mmbiz.qpic.cn.evil.test/x">' +
    '<img src="https://mmbiz.qpic.cn:8443/x"><img src="https://user@mmbiz.qpic.cn/x">' +
    '<img src="https://mmecoa.qpic.cn/other/1"><img src="data:text/html,x">' +
    '<img src="https://mmbiz.qpic.cn/file.svg"><img data-src="http://localhost/" src="' + cdn + 'fallback/640">' +
    '<a href="javascript:bad()">内容</a><section data-lazy-bgimg="https://169.254.169.254/x" ' +
    'style="background:url(https://example.invalid);list-style-image:url(file:///tmp/test)"></section></div>');
  browser(t);
  const long = 'https://mp.weixin.qq.com/s?__biz=abcd&mid=123&idx=1&sn=abc';
  const result = await readPublicArticle(long + '&scene=share&key=fixture&token=fixture#rd');
  assert.equal(result.finalUrl, long);
  assert.equal(open.mock.calls[0].arguments[0], long);
  const $ = cheerio.load(result.html);
  assert.equal($('img').length, 1);
  assert.equal($('img').attr('src'), cdn + 'fallback/640');
  assert.doesNotMatch(result.html, /href|style|file:|javascript|localhost|evil|user@|169\.254|data:|script/);
});

test('rejects non-articles, credentials, signed links, encoded paths and challenges before networking', async t => {
  const open = source(t);
  const mock = browser(t);
  for (const value of ['https://127.0.0.1/s/article', 'https://mp.weixin.qq.com.evil.test/s/article',
    'https://user:pass@mp.weixin.qq.com/s/private', 'file:///s/article', 'https://mp.weixin.qq.com:8443/s/article',
    'https://mp.weixin.qq.com/s?signature=fixture', 'https://mp.weixin.qq.com/s', 'https://mp.weixin.qq.com/s/%2Fnext',
    'https://mp.weixin.qq.com/s?__biz=a&mid=10&idx=1&sn=x&mid=11']) {
    await assert.rejects(readPublicArticle(value), { code: 'INVALID_ARTICLE_URL' });
  }
  await assert.rejects(readPublicArticle('https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha'), { code: 'SOURCE_VERIFICATION_REQUIRED' });
  assert.equal(open.mock.callCount(), 0);
  assert.equal(mock.launch.mock.callCount(), 0);
});

test('mixed private DNS results and every redirect stop before any second lookup or request', async t => {
  const mock = browser(t);
  const addresses = [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }];
  dns.lookup.mock.mockImplementation(async () => addresses);
  await assert.rejects(readPublicArticle(url), { code: 'PRIVATE_ADDRESS' });
  assert.equal(https.request.mock.callCount(), 0);
  addresses.pop();
  const redirects = ['/mp/wappoc_appmsgcaptcha?poc_token=fixture', '/s/other', '/s/sample-01',
    '/s/sample-01?from=tracker', 'https://tracker.invalid/log', 'https://127.0.0.1/'];
  let reply;
  https.request.mock.mockImplementation((target, options, done) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => done(reply);
    return request;
  });
  for (const location of redirects) {
    reply = response('', 302, { location });
    // Literal IPs are rejected by the shared transport before validateUrl is called.
    const code = location.includes('captcha') ? 'SOURCE_VERIFICATION_REQUIRED'
      : location.includes('127.0.0.1') ? 'INVALID_SOURCE_URL' : 'SOURCE_REDIRECT';
    await assert.rejects(readPublicArticle(url), { code });
    assert.equal(reply.destroyed, true);
  }
  assert.equal(dns.lookup.mock.callCount(), redirects.length + 1);
  assert.equal(https.request.mock.callCount(), redirects.length);
  assert.equal(mock.launch.mock.callCount(), 0);
});

test('rejects mismatched final URLs, verification notices with a decoy article, refresh and empty pages before launch', async t => {
  const mock = browser(t);
  const open = source(t);
  for (const [finalUrl, body, code] of [
    [url + '/other', original, 'SOURCE_REDIRECT'],
    ['https://example.invalid/', original, 'SOURCE_REDIRECT'],
    [url, '<title>环境异常</title>请完成验证', 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<title>安全验证</title>' + original, 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<div id="js_content">点击验证</div>', 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<div>请完 成验证后继续访问</div>' + original, 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<div id="js_content">访问过于频繁</div>', 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<iframe src="/mp/wappoc_appmsgcaptcha"></iframe>' + original, 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<script>location.replace("/mp/wappoc_appmsgcaptcha")</script>' + original, 'SOURCE_VERIFICATION_REQUIRED'],
    [url, '<meta http-equiv="Refresh" content="0;url=/s/other">' + original, 'SOURCE_REDIRECT'],
    [url, '页面已删除', 'ARTICLE_UNAVAILABLE'],
  ]) {
    const stream = response(body);
    open.mock.mockImplementation(async () => ({ url: finalUrl, response: stream }));
    await assert.rejects(readPublicArticle(url), { code });
    assert.equal(stream.destroyed, true);
  }
  assert.equal(mock.launch.mock.callCount(), 0);
});

test('reads the publication day in Beijing without executing scripts and checks the source account', async t => {
  const link = 'https://mp.weixin.qq.com/s?__biz=school&mid=1&idx=1&sn=example';
  const raw = original + '<script>var ct = "1711987260"; var biz = "school";</script>';
  const open = source(t, raw);
  browser(t);
  const { html } = await readPublicArticle(link);
  assert.match(html, /2024-04-02/);
  assert.doesNotMatch(html, /script|1711987260/);
  for (const body of [raw.replace('school', 'other'), raw + '<time id="publish_time">2024年4月3日</time>']) {
    open.mock.mockImplementation(async () => ({ url: link, response: response(body) }));
    await assert.rejects(readPublicArticle(link), { code: 'ARTICLE_UNAVAILABLE' });
  }
});

test('ordinary reporting about an experiment is distinct from a verification prompt', async t => {
  source(t, '<title>实验验证与应用</title><h1 id="activity-name">实验验证与应用</h1>' +
    '<div id="js_content" data-lazy-bgimg="url(//mmbiz.qpic.cn/bg/640?from=share)">' +
    '<p>同学们用实验去验证假设。</p><img src="https://mmbiz.qpic.cn/placeholder" ' +
    'data-lazy-bgimg="//mmbiz.qpic.cn/illustration/640"><p>图注</p></div>');
  browser(t);
  const { html } = await readPublicArticle(url);
  const $ = cheerio.load(html);
  assert.match($('#js_content > section').attr('style'), /bg\/640/);
  assert.equal($('#js_content img').attr('src'), 'https://mmbiz.qpic.cn/illustration/640');
  assert.equal($('#js_content').text(), '同学们用实验去验证假设。图注');
  assert.doesNotMatch(html, /placeholder|from=share/);
});

test('可见的正文大图被过滤时拒绝残缺版本，忽略隐藏图片、跟踪像素和装饰', async t => {
  const valid = '<img data-src="' + cdn + 'photo/640">';
  const missing = '<img data-src="https://invalid.example/photo.jpg" data-w="1080" data-ratio="0.667">';
  const page = extra => original.replace('</div>', valid + extra + '</div>');
  const open = source(t, page(missing));
  browser(t);
  await assert.rejects(readPublicArticle(url), { code: 'ARTICLE_CONTENT_INCOMPLETE', status: 422 });
  const ignored = '<section class="invisible">' + missing + '</section>' +
    missing.replace('<img ', '<img class="pixel" ') +
    missing.replace('<img ', '<img width="1" height="1" ') +
    missing.replace('1080', '48') + missing.replace('0.667', '0.05') +
    '<img src="https://invalid.example/tracker"><section data-lazy-bgimg="https://invalid.example/button.png">标题</section>';
  open.mock.mockImplementation(async () => ({ url, response: response(page(ignored) + missing) }));
  const { html } = await readPublicArticle(url);
  assert.equal(cheerio.load(html)('img').length, 1);
  assert.doesNotMatch(html, /invalid\.example/);
});

test('正文大图的无效懒加载地址不能被 CDN 占位图掩盖', async t => {
  const page = attrs => original.replace('</div>', '<img src="' + cdn + 'lead/640">' +
    '<img data-w="1080" data-ratio="0.667" ' + attrs + '></div>');
  const open = source(t);
  browser(t);
  const read = attrs => {
    open.mock.mockImplementation(async () => ({ url, response: response(page(attrs)) }));
    return readPublicArticle(url);
  };
  const placeholder = cdn + 'placeholder.jpg';
  const invalid = 'https://invalid.example/photo.jpg';
  for (const attrs of [
    'data-src="' + invalid + '" src="' + placeholder + '"',
    'data-lazy-bgimg="' + invalid + '"',
    'data-lazy-bgimg="' + invalid + '" src="about:blank"',
    'data-lazy-bgimg="url(' + invalid + ')" src="' + placeholder + '"',
  ]) await assert.rejects(read(attrs), { code: 'ARTICLE_CONTENT_INCOMPLETE', status: 422 }, attrs);

  for (const attrs of [
    'data-src="' + placeholder + '" src="' + cdn + 'real/640"',
    'data-lazy-bgimg="' + invalid + '" src="' + cdn + 'real/640"',
  ]) {
    const $ = cheerio.load((await read(attrs)).html);
    assert.equal($('img').eq(1).attr('src'), cdn + 'real/640');
  }
  const ignored = await read('data-lazy-bgimg="https://invalid.example/blank.jpg" src="' + placeholder + '"');
  assert.equal(cheerio.load(ignored.html)('img').length, 1);
});

test('empty or CSS-hidden content is unavailable and its browser is closed', async t => {
  source(t, '<div id="js_content"><p class="invisible">隐藏</p><img src="data:,nothing"></div>');
  const mock = browser(t);
  await assert.rejects(readPublicArticle(url), { code: 'ARTICLE_UNAVAILABLE' });
  assert.equal(mock.closed.mock.callCount(), 1);
});

test('bounds the response, preserves retry hints and maps refusals without retries or leaking errors', async t => {
  const mock = browser(t);
  const open = source(t);
  for (const [status, code, headers = {}, body = ''] of [
    [401, 'SOURCE_ACCESS_DENIED'], [403, 'SOURCE_ACCESS_DENIED'], [404, 'SOURCE_NOT_FOUND'],
    [429, 'SOURCE_RATE_LIMITED', { 'retry-after': '120' }], [500, 'SOURCE_HTTP_ERROR'],
    [200, 'ARTICLE_UNAVAILABLE', { 'content-type': 'application/octet-stream' }],
    [200, 'SOURCE_VERIFICATION_REQUIRED', { refresh: '0;url=/mp/wappoc_appmsgcaptcha' }],
    [200, 'SOURCE_TOO_LARGE', { 'content-length': String(8 * 1024 * 1024 + 1) }],
    [200, 'SOURCE_TOO_LARGE', {}, 'x'.repeat(8 * 1024 * 1024 + 1)],
  ]) {
    const stream = response(body, status, headers);
    open.mock.mockImplementation(async () => ({ url, response: stream }));
    const before = open.mock.callCount();
    await assert.rejects(readPublicArticle(url), status === 429 ? { code, retryAfter: 120000 } : { code });
    assert.equal(open.mock.callCount(), before + 1);
    assert.equal(stream.destroyed, true);
  }
  open.mock.mockImplementation(async () => { throw Error('private transport detail'); });
  await assert.rejects(readPublicArticle(url), e => e.code === 'SOURCE_FETCH_FAILED' && !e.message.includes('private'));
  assert.equal(mock.launch.mock.callCount(), 0);
});

test('pre-cancellation, hanging DNS and a stalled response all respect cancellation', { timeout: 2000 }, async t => {
  const mock = browser(t);
  const open = source(t);
  await assert.rejects(readPublicArticle(url, { signal: AbortSignal.abort() }), { code: 'SOURCE_ABORTED' });
  assert.equal(open.mock.callCount(), 0);
  const late = Promise.withResolvers();
  open.mock.mockImplementation(() => late.promise);
  const waiting = new AbortController();
  const pending = readPublicArticle(url, { signal: waiting.signal });
  waiting.abort();
  await assert.rejects(pending, { code: 'SOURCE_ABORTED' });
  assert.equal(open.mock.calls[0].arguments[1].signal.aborted, true);
  const delayed = response(original);
  late.resolve({ url, response: delayed });
  await nextTurn();
  assert.equal(delayed.destroyed, true);

  const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-type': 'text/html' } });
  open.mock.mockImplementation(async () => ({ url, response: stream }));
  const controller = new AbortController();
  const reading = readPublicArticle(url, { signal: controller.signal });
  await nextTurn();
  controller.abort();
  await assert.rejects(reading, { code: 'SOURCE_ABORTED' });
  assert.equal(stream.destroyed, true);
  assert.equal(mock.launch.mock.callCount(), 0);
});

test('a single deadline covers layout and closes even a hung browser', { timeout: 2000 }, async t => {
  const expired = new AbortController();
  const timers = t.mock.method(AbortSignal, 'timeout', () => expired.signal);
  const open = source(t);
  const started = Promise.withResolvers();
  const mock = browser(t, { evaluate() { started.resolve(); return new Promise(() => {}); } });
  const pending = readPublicArticle(url);
  await started.promise;
  assert.equal(timers.mock.callCount(), 1);
  assert.equal(open.mock.calls[0].arguments[1].signal, expired.signal);
  expired.abort();
  await assert.rejects(pending, { code: 'SOURCE_TIMEOUT' });
  assert.equal(mock.closed.mock.callCount(), 1);
});

test('launch completing after cancellation is closed without creating a context', { timeout: 2000 }, async t => {
  source(t);
  const launching = Promise.withResolvers();
  const mock = browser(t);
  mock.launch.mock.mockImplementation(() => launching.promise);
  const controller = new AbortController();
  const pending = readPublicArticle(url, { signal: controller.signal });
  await nextTurn();
  assert.equal(mock.launch.mock.callCount(), 1);
  controller.abort();
  await assert.rejects(pending, { code: 'SOURCE_ABORTED' });
  launching.resolve({ close: mock.closed, newContext: mock.newContext });
  await nextTurn();
  assert.equal(mock.closed.mock.callCount(), 1);
  assert.equal(mock.newContext.mock.callCount(), 0);
});

test('a failed renderer is closed and never triggers an HTTP fallback', async t => {
  const open = source(t);
  const mock = browser(t, { evaluate: async () => { throw Error('private browser details'); } });
  await assert.rejects(readPublicArticle(url), e => e.code === 'SOURCE_BROWSER_UNAVAILABLE' && !e.message.includes('private'));
  assert.equal(mock.closed.mock.callCount(), 1);
  assert.equal(open.mock.callCount(), 1);
});

test('bundled Chromium resolves mobile CSS offline with publisher JavaScript disabled', async t => {
  const open = source(t, '<style>@media(max-width:480px){.wide{display:none}.photo{background:url(' +
    cdn + 'mobile/640?from=test) center/cover}}</style><div id="js_content"><p class="wide">桌面</p>' +
    '<section class="photo">移动版</section><script>document.body.innerHTML="replaced"</script></div>');
  const launch = chromium.launch.bind(chromium);
  let missing = false;
  t.mock.method(chromium, 'launch', async options => {
    try { return await launch(options); }
    catch (error) { missing = /Executable doesn't exist/.test(error.message); throw error; }
  });
  let result;
  try { result = await readPublicArticle(url); }
  catch (error) {
    if (missing) return t.skip('Playwright Chromium headless shell is not installed');
    throw error;
  }
  assert.equal(open.mock.callCount(), 1);
  assert.match(result.html, /移动版/);
  assert.match(result.html, /mobile\/640/);
  assert.doesNotMatch(result.html, /桌面|replaced|from=test/);
});
