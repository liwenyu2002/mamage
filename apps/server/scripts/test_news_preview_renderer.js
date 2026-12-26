const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { test } = require('node:test');
const vm = require('node:vm');

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=', 'base64');
const authHeader = 'Bearer local-preview-fixture';
const workspaceHeader = '57';

async function fixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

function sendImage(res) {
  res.writeHead(200, { 'Content-Type': 'image/png' });
  res.end(image);
}

test('isolated Chromium uses scoped media headers, enforces asset and layout limits, and releases timed-out work', async t => {
  const dns = require('../lib/public_remote_fetch');
  const resolvePublicHost = dns.resolvePublicHost;
  dns.resolvePublicHost = async host => {
    assert.equal(host, 'assets.invalid', 'no live DNS resolutions are part of this test');
    return { address: '127.0.0.1', family: 4 };
  };
  t.after(() => { dns.resolvePublicHost = resolvePublicHost; });
  const { chromium } = require('playwright');
  const launch = chromium.launch;
  let browser;
  chromium.launch = async function (...args) { browser = await launch.apply(this, args); return browser; };
  t.after(async () => { chromium.launch = launch; await browser?.close(); });

  const externalRequests = [], libraryRequests = [];
  let libraryOrigin;
  const externalPort = await fixture(t, (req, res) => {
    externalRequests.push({ path: req.url, headers: req.headers });
    if (req.url === '/to-private') {
      res.writeHead(302, { Location: libraryOrigin + '/api/image/bounce' }).end();
    } else sendImage(res);
  });
  const externalOrigin = 'http://assets.invalid:' + externalPort;
  let hanging = 0, closed = 0, bothHanging;
  const stalled = new Promise(resolve => { bothHanging = resolve; });
  const libraryPort = await fixture(t, (req, res) => {
    libraryRequests.push({ path: req.url, headers: req.headers });
    switch (req.url) {
      case '/api/image/original':
        if (req.headers.authorization !== authHeader || req.headers['x-mamage-unit-id'] !== workspaceHeader) res.writeHead(403).end();
        else sendImage(res);
        break;
      case '/api/image/redirect':
        res.writeHead(302, { Location: '/api/image/original', 'Set-Cookie': 'fixture_session=never-forward' }).end();
        break;
      case '/api/image/external':
        res.writeHead(302, { Location: externalOrigin + '/redirect-target' }).end();
        break;
      case '/api/image/missing':
        res.writeHead(404).end();
        break;
      case '/api/image/corrupt':
        res.writeHead(200, { 'Content-Type': 'image/png' }).end('invalid PNG data');
        break;
      case '/api/image/oversize':
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': 25 * 1024 * 1024 }).end();
        break;
      case '/api/image/stall':
        hanging++;
        if (hanging === 2) bothHanging();
        res.on('close', () => { closed++; });
        break;
      default:
        sendImage(res);
    }
  });
  libraryOrigin = 'http://127.0.0.1:' + libraryPort;
  const { renderNewsPreviewPng } = require('../lib/news_preview_renderer');
  const render = (html, options = {}) => renderNewsPreviewPng({
    html, width: 720, height: 420, baseHref: libraryOrigin, authHeader, workspaceHeader, timeoutMs: 5000, ...options,
  });

  await t.test('renders protected lazy images and follows redirects without disclosing headers', async () => {
    const png = await render('<p>First line</p><div style="height:4400px"></div>'
      + '<img loading="lazy" src="/api/image/redirect"><img src="/api/image/external">'
      + '<img src="/logo"><img src="' + externalOrigin + '/direct">');
    assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.ok(png.readUInt32BE(20) > 6600, 'the PNG must include content below the initial viewport');
    assert.deepEqual(externalRequests.map(request => request.path).sort(), ['/direct', '/redirect-target']);
    for (const { path, headers } of [...libraryRequests, ...externalRequests]) {
      const libraryMedia = path.startsWith('/api/image/');
      assert.equal(headers.authorization, libraryMedia ? authHeader : undefined);
      assert.equal(headers['x-mamage-unit-id'], libraryMedia ? workspaceHeader : undefined);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers.referer, undefined);
    }
    await assert.rejects(render('<img src="' + externalOrigin + '/to-private">'), { code: 'PREVIEW_RENDERER_ASSET_FAILED' });
    assert.ok(!libraryRequests.some(request => request.path === '/api/image/bounce'));
  });

  await t.test('rejects broken assets and excessive rendered height or pixel area', async () => {
    for (const name of ['missing', 'corrupt', 'oversize']) {
      await assert.rejects(render(`<img src="/api/image/${name}">`), { code: 'PREVIEW_RENDERER_ASSET_FAILED' });
    }
    await assert.rejects(render('<div style="background-image:url(/api/image/missing);height:30px">Photo</div>'),
      { code: 'PREVIEW_RENDERER_ASSET_FAILED' });
    await assert.rejects(render('<div style="height:13000px">Very tall</div>'), { code: 'PREVIEW_RENDERER_TOO_LARGE' });
    await assert.rejects(render('<div style="height:7000px">Very wide</div>', { width: 1800 }), { code: 'PREVIEW_RENDERER_TOO_LARGE' });
  });

  await t.test('limits simultaneous renders and cancels stalled network requests and browser contexts', async () => {
    const timedOut = [1, 2].map(() => assert.rejects(render('<img src="/api/image/stall">', { timeoutMs: 2000 }),
      { code: 'PREVIEW_RENDERER_TIMEOUT' }));
    let readyTimer;
    try {
      await Promise.race([stalled, new Promise((_, reject) => {
        readyTimer = setTimeout(() => reject(new Error('Both fixture requests should be in flight')), 1500);
      })]);
      await assert.rejects(render('<p>Third request</p>'), { code: 'PREVIEW_RENDERER_BUSY' });
    } finally { clearTimeout(readyTimer); await Promise.all(timedOut); }
    for (let attempt = 0; attempt < 50 && (closed < 2 || browser.contexts().length); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(closed, 2);
    assert.equal(browser.contexts().length, 0);
    assert.ok((await render('<p>Capacity reused</p>')).length);
  });
});

test('render-preview keeps the AI permission guard and exposes actionable fallback errors', async () => {
  const source = fs.readFileSync(require.resolve('../routes/ai_news'), 'utf8');
  const start = source.indexOf("router.post('/render-preview'");
  const end = source.indexOf('// POST /api/ai/news/generate', start);
  let handler, options, failure;
  vm.runInNewContext(source.slice(start, end), {
    URL, MAX_PREVIEW_HTML_CHARS: 300000, console,
    router: { post(path, guard, next) { assert.equal(path, '/render-preview'); assert.equal(guard, 'ai.generate'); handler = next; } },
    requirePermission: permission => permission,
    renderNewsPreviewPng: async value => {
      options = value;
      if (failure) throw Object.assign(new Error('Use browser export'), { code: failure });
      return image;
    },
  });
  const request = async (baseHref, { unit = 'legacy', workspace } = {}) => {
    const headers = { host: 'library.invalid', 'x-forwarded-proto': 'https', authorization: authHeader,
      'x-mamage-unit-id': unit };
    const res = { headers: {}, setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.code = code; return this; }, send(value) { this.body = value; }, json(value) { this.body = value; } };
    await handler({ protocol: 'http', get: key => headers[key], workspace, body: { html: '<p>Draft</p>', baseHref } }, res);
    return res;
  };

  const png = await request('http://library.invalid/wrong-scheme');
  assert.equal(png.code, 200);
  assert.equal(png.headers['Cache-Control'], 'no-store');
  assert.equal(options.baseHref, 'https://library.invalid/');
  assert.equal(options.authHeader, authHeader);
  assert.equal(options.workspaceHeader, 'legacy');
  await request('https://library.invalid/draft/', { unit: '', workspace: { enabled: true, unitId: 57 } });
  assert.equal(options.baseHref, 'https://library.invalid/draft/');
  assert.equal(options.workspaceHeader, '57');
  for (const [code, status] of Object.entries({
    PREVIEW_RENDERER_ASSET_FAILED: 422, PREVIEW_RENDERER_TOO_LARGE: 413,
    PREVIEW_RENDERER_BUSY: 503, PREVIEW_RENDERER_TIMEOUT: 504,
  })) {
    failure = code;
    const res = await request('https://different.invalid/');
    assert.equal(res.code, status);
    assert.equal(res.body.code, code);
    assert.equal(res.body.message, 'Use browser export');
    assert.equal(options.baseHref, 'https://library.invalid/');
  }
});
