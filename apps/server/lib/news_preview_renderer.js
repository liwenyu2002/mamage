const fs = require('fs');
const http = require('node:http');
const https = require('node:https');
const { isIP } = require('node:net');
const { isPublicIp, resolvePublicHost } = require('./public_remote_fetch');

const MAX_ACTIVE_RENDERS = 2;
const MAX_RENDER_HEIGHT = 12000;
const MAX_RENDER_PIXELS = 20_000_000;
const DEVICE_SCALE = 1.5;
const MAX_ASSETS = 64;
const MAX_ASSET_BYTES = 24 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 64 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const ASSET_TYPES = new Set(['image', 'stylesheet', 'font']);

let playwrightLib;
let browserPromise = null;
let activeRenders = 0;

function renderError(code, message) {
  return Object.assign(new Error(message), { code });
}

const assetError = () => renderError('PREVIEW_RENDERER_ASSET_FAILED', '有配图或排版资源未能加载，可切换到浏览器导出');
const sizeError = () => renderError('PREVIEW_RENDERER_TOO_LARGE', '稿件超出服务器可安全渲染的尺寸，可切换到浏览器导出');

function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return Math.floor(v);
}

function sanitizeHtmlInput(html) {
  const src = String(html || '');
  if (!src) return '';
  // 纵深防御第一层（主防线是下面的请求路由拦截）：
  // 去掉可执行脚本的常见载体——script/iframe/object/embed 与内联事件属性
  return src
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?(?:iframe|object|embed|frame|frameset)[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

function parseAssetUrl(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw assetError();
  return url;
}

function isLibraryMedia(url) {
  return url.pathname.startsWith('/api/image/') || url.pathname.startsWith('/uploads/');
}

async function publicAddress(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (!family) return resolvePublicHost(host);
  if (!isPublicIp(host)) throw assetError();
  return { address: host, family };
}

// Node's HTTP client neither follows redirects nor stores cookies. Recompute trust and
// headers on every hop. An external redirect chain never acquires the user's credentials.
async function fetchAsset(url, { signal, origin, mediaHeaders, agents, consumeBytes, accept, isImage }) {
  let trusted = true;
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    trusted = trusted && url.origin === origin;
    const address = trusted ? null : await publicAddress(url);
    signal.throwIfAborted();
    const transport = url.protocol === 'https:' ? https : http;
    const headers = { accept: accept || '*/*' };
    if (trusted && isImage && isLibraryMedia(url)) Object.assign(headers, mediaHeaders);
    const response = await new Promise((resolve, reject) => {
      const request = transport.get(url, {
        signal, headers, agent: agents[url.protocol],
        ...(address ? { lookup: (_host, options, done) => {
          queueMicrotask(() => options.all ? done(null, [address]) : done(null, address.address, address.family));
        } } : {}),
      }, resolve);
      request.on('error', reject);
    });
    if (REDIRECTS.has(response.statusCode)) {
      response.destroy();
      if (!response.headers.location || hop === 3) throw assetError();
      url = parseAssetUrl(new URL(response.headers.location, url));
      continue;
    }
    const length = Number(response.headers['content-length']);
    const encoding = response.headers['content-encoding'];
    if (response.statusCode !== 200 || length > MAX_ASSET_BYTES || (encoding && encoding !== 'identity')) {
      response.destroy();
      throw assetError();
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response) {
      bytes += chunk.length;
      consumeBytes(chunk.length);
      if (bytes > MAX_ASSET_BYTES) throw assetError();
      chunks.push(chunk);
    }
    return { body: Buffer.concat(chunks, bytes), contentType: response.headers['content-type'] };
  }
  throw assetError();
}

function escAttr(v) {
  return String(v || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function ensurePlaywrightLib() {
  if (playwrightLib !== undefined) return playwrightLib;
  try {
    playwrightLib = require('playwright');
  } catch (e1) {
    try {
      playwrightLib = require('playwright-core');
    } catch (e2) {
      playwrightLib = null;
    }
  }
  return playwrightLib;
}

async function ensureBrowser() {
  const pw = await ensurePlaywrightLib();
  if (!pw || !pw.chromium) {
    const err = new Error('Playwright is not installed');
    err.code = 'PREVIEW_RENDERER_NOT_INSTALLED';
    throw err;
  }

  const launchBaseOptions = {
    headless: true,
    timeout: 10000,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  };

  function pickSystemChromiumPath() {
    const byEnv = [
      process.env.PREVIEW_RENDERER_CHROMIUM_PATH,
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      process.env.CHROME_BIN,
    ].filter(Boolean);
    const candidates = [
      ...byEnv,
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/snap/bin/chromium',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ];
    for (const p of candidates) {
      try {
        if (p && fs.existsSync(p)) return p;
      } catch (e) {
        // ignore
      }
    }
    return '';
  }

  async function launchWithFallback() {
    try {
      return await pw.chromium.launch(launchBaseOptions);
    } catch (err) {
      const msg = String((err && (err.message || err.stack)) || '');
      const missingBundled = /Executable doesn't exist/i.test(msg) || /playwright install/i.test(msg);
      if (!missingBundled) throw err;

      const systemPath = pickSystemChromiumPath();
      if (!systemPath) {
        const e = new Error('Playwright browser executable is missing');
        e.code = 'PREVIEW_RENDERER_BROWSER_MISSING';
        throw e;
      }

      try {
        return await pw.chromium.launch({
          ...launchBaseOptions,
          executablePath: systemPath,
        });
      } catch (sysErr) {
        const e = new Error(`System Chromium launch failed at ${systemPath}: ${sysErr && sysErr.message ? sysErr.message : sysErr}`);
        e.code = 'PREVIEW_RENDERER_SYSTEM_BROWSER_FAILED';
        throw e;
      }
    }
  }

  if (!browserPromise) {
    const launching = launchWithFallback().then(browser => {
      browser.once('disconnected', () => { if (browserPromise === launching) browserPromise = null; });
      return browser;
    }).catch((err) => {
      browserPromise = null;
      throw err;
    });
    browserPromise = launching;
  }
  return browserPromise;
}

async function renderNewsPreviewPng({
  html,
  width,
  height,
  baseHref,
  authHeader,
  workspaceHeader,
  timeoutMs = 25000,
} = {}) {
  const cleanedHtml = sanitizeHtmlInput(html);
  if (!cleanedHtml) throw renderError('PREVIEW_RENDERER_BAD_INPUT', 'html is required');
  if (Number(height) > MAX_RENDER_HEIGHT) throw sizeError();

  const safeWidth = clamp(width, 480, 1800);
  const safeHeight = clamp(height, 420, 2400);
  const base = parseAssetUrl(baseHref);
  const budgetMs = clamp(timeoutMs, 1, 25000);
  if (activeRenders >= MAX_ACTIVE_RENDERS) {
    throw renderError('PREVIEW_RENDERER_BUSY', '服务器渲染繁忙，可切换到浏览器导出');
  }
  activeRenders++;

  const controller = new AbortController();
  const { signal } = controller;
  const timeoutError = renderError('PREVIEW_RENDERER_TIMEOUT', '服务器渲染超时，可切换到浏览器导出');
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, budgetMs);
  });
  const agents = {
    'http:': new http.Agent({ maxTotalSockets: 6 }),
    'https:': new https.Agent({ maxTotalSockets: 6 }),
  };
  let contextPromise;

  async function render() {
    const browser = await ensureBrowser();
    signal.throwIfAborted();
    contextPromise = browser.newContext({
      viewport: { width: safeWidth, height: safeHeight },
      deviceScaleFactor: DEVICE_SCALE,
      javaScriptEnabled: false,
      serviceWorkers: 'block',
    });
    const context = await contextPromise;
    signal.throwIfAborted();

    const mediaHeaders = {};
    if (authHeader) mediaHeaders.authorization = authHeader;
    if (workspaceHeader) mediaHeaders['x-mamage-unit-id'] = workspaceHeader;
    let assetCount = 0, assetBytes = 0, assetFailure = false;
    await context.route('**/*', async route => {
      const request = route.request();
      const type = request.resourceType();
      if (request.method() !== 'GET' || !ASSET_TYPES.has(type)) return route.abort().catch(() => null);
      try {
        if (++assetCount > MAX_ASSETS) throw assetError();
        const resource = await fetchAsset(parseAssetUrl(request.url()), {
          signal, origin: base.origin, mediaHeaders, agents,
          accept: request.headers().accept, isImage: type === 'image',
          consumeBytes(bytes) {
            assetBytes += bytes;
            if (assetBytes > MAX_TOTAL_ASSET_BYTES) throw assetError();
          },
        });
        await route.fulfill({
          body: resource.body, contentType: resource.contentType,
          headers: { 'Access-Control-Allow-Origin': '*' },
        });
      } catch {
        assetFailure = true;
        await route.abort().catch(() => null);
      }
    });
    const page = await context.newPage();

    const shell = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <base href="${escAttr(base.href)}" />
    <style>
      html, body { margin: 0; padding: 0; background: #ffffff; color: #111827; }
      #capture-root {
        box-sizing: border-box;
        width: ${safeWidth}px;
        min-height: ${safeHeight}px;
        padding: 20px 24px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei",
          "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC",
          "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", "Droid Sans Fallback",
          "Arial Unicode MS", sans-serif;
        overflow: hidden;
      }
      img { max-width: 100%; height: auto; display: block; margin: 12px auto; }
    </style>
  </head>
  <body>
    <div id="capture-root">${cleanedHtml}</div>
  </body>
</html>`;

    await page.setContent(shell, { waitUntil: 'domcontentloaded', timeout: 0 });
    await page.evaluate(() => {
      for (const image of document.images) image.loading = 'eager';
    });
    await page.waitForLoadState('networkidle', { timeout: 0 });
    const { imagesReady, contentWidth, contentHeight } = await page.evaluate(() => ({
      imagesReady: Array.from(document.images).every(img => img.complete && img.naturalWidth > 0),
      contentWidth: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth),
      contentHeight: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
    }));
    if (assetFailure || !imagesReady) throw assetError();
    if (contentHeight > MAX_RENDER_HEIGHT || contentWidth * contentHeight * DEVICE_SCALE ** 2 > MAX_RENDER_PIXELS) {
      throw sizeError();
    }
    const png = await page.screenshot({ type: 'png', fullPage: true, animations: 'disabled', timeout: 0 });
    if (assetFailure) throw assetError();
    return png;
  }

  try {
    return await Promise.race([render(), deadline]);
  } finally {
    clearTimeout(timer);
    const timedOut = signal.aborted;
    controller.abort();
    for (const agent of Object.values(agents)) agent.destroy();
    // If context creation finishes after the deadline, close it before releasing capacity.
    const cleanup = Promise.resolve(contextPromise).then(context => context?.close()).catch(() => null)
      .finally(() => { activeRenders--; });
    if (!timedOut) await cleanup;
  }
}

module.exports = {
  renderNewsPreviewPng,
};
