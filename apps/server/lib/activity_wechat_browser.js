const cheerio = require('cheerio');
const remote = require('./public_remote_fetch');
const { assertAllowedWechatUrl } = require('./wechat_article_source');
const { canonicalUrl, scriptValue } = require('./wechat_monitor_content');
const { imageDimensions, lazySrc } = require('./activity_web_source');

const MAX_BYTES = 8 * 1024 * 1024;
const TOTAL_MS = 15000;

class SourceError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = this.httpStatus = status;
  }
}

function unavailable() {
  return new SourceError('ARTICLE_UNAVAILABLE', '公众号文章不可用或没有正文', 422);
}

function verification() {
  return new SourceError('SOURCE_VERIFICATION_REQUIRED', '公众号页面要求验证，已停止该链接的自动处理', 422);
}

function articleUrl(value) {
  const url = assertAllowedWechatUrl(value);
  // The monitor can also handle signed links. This reader accepts only public article identifiers.
  const identified = url.pathname === '/s' && ['__biz', 'mid', 'idx', 'sn'].every(key => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 && /^[\w+/=-]{1,300}$/.test(values[0]);
  });
  if (!identified && !/^\/s\/[\w-]+\/?$/.test(url.pathname)) {
    throw new SourceError('INVALID_ARTICLE_URL', '仅支持公开的公众号原文链接', 400);
  }
  return canonicalUrl(url.href);
}

function rejectRedirect(target) {
  if (/captcha|\/verify|验证/i.test(target)) throw verification();
  throw new SourceError('SOURCE_REDIRECT', '公众号原文发生跳转，已停止读取');
}

function checkResponse({ statusCode, headers }) {
  if (statusCode !== 200) {
    const code = statusCode === 429 ? 'SOURCE_RATE_LIMITED' : [401, 402, 403, 451].includes(statusCode)
      ? 'SOURCE_ACCESS_DENIED' : statusCode === 404 ? 'SOURCE_NOT_FOUND' : 'SOURCE_HTTP_ERROR';
    const error = new SourceError(code, '公众号页面返回 HTTP ' + statusCode);
    const value = headers['retry-after'];
    const seconds = Number(value);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
    if (Number.isFinite(delay) && delay > 0) error.retryAfter = Math.min(delay, 86400000);
    throw error;
  }
  if (headers.refresh) rejectRedirect(headers.refresh);
  if (!/^(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(headers['content-type'] || '')) throw unavailable();
  if (Number(headers['content-length']) > MAX_BYTES) throw new SourceError('SOURCE_TOO_LARGE', '公众号页面超过 8MB 上限');
}

async function fetchOriginal(url, signal) {
  let validated = false;
  const opened = await remote.openPublicHttps(url, {
    method: 'GET', accept: 'text/html,application/xhtml+xml', timeoutMs: 10000, signal,
    // A zero cap hides the Location. The callback runs BEFORE DNS on every hop:
    // inspect the first redirect for a challenge and unconditionally stop there.
    maxRedirects: 1,
    validateUrl(next) {
      if (validated || next.href !== url) rejectRedirect(next.href);
      validated = true;
    },
  });
  const { response } = opened;
  const stop = () => response.destroy();
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    if (opened.url !== url) rejectRedirect(opened.url);
    checkResponse(response);
    return await remote.readLimitedText(response, MAX_BYTES);
  } finally {
    signal.removeEventListener('abort', stop);
    response.destroy();
  }
}

function imageSource(raw) {
  if (!raw || raw.length > 4096 || /[\\\x00-\x1f]/.test(raw)) return;
  raw = raw.trim();
  return /^url\(\s*['"]?([^'")]+)['"]?\s*\)$/i.exec(raw)?.[1] || raw;
}

function imageUrl(value) {
  const raw = imageSource(value);
  if (!raw || !/^(?:https?:)?\/\//i.test(raw)) return;
  let url;
  try { url = new URL(raw, 'https://mp.weixin.qq.com'); } catch { return; }
  // Same CDN scope as activity_article_photos. Keep only the format hint, never a token or referrer.
  if (url.username || url.password || url.port || !(/^mmbiz(?:-\w+)?\.qpic\.cn$/.test(url.hostname)
    || (url.hostname === 'mmecoa.qpic.cn' && /^\/sz_mmecoa_gif\/[^/]/.test(url.pathname)))) return;
  if (url.pathname === '/' || /['"();]|\.svgz?$/i.test(url.pathname)) return;
  const format = url.searchParams.get('wx_fmt');
  url.protocol = 'https:';
  url.search = url.hash = '';
  if (/^(?:jpe?g|png|gif|webp|avif)$/i.test(format)) url.searchParams.set('wx_fmt', format);
  return url.href;
}

const tags = new Set(('section div p br hr span strong b i em u s small sub sup mark font h1 h2 h3 h4 h5 h6 ' +
  'blockquote pre code ul ol li table thead tbody tr td th figure figcaption img svg g image foreignObject text tspan').split(' '));
const geometry = /^(?:width|height|data-w|data-width|data-height|data-ratio|colspan|rowspan|viewBox|preserveAspectRatio|x|y)$/;
const presentation = new Set(('text-align font-size font-weight font-style line-height letter-spacing color ' +
  'grid-column-start grid-row-start display background-color background-position background-size background-repeat border-radius width height min-width ' +
  'min-height max-width max-height margin margin-left margin-right margin-top margin-bottom padding padding-left ' +
  'padding-right padding-top padding-bottom').split(' '));

// The edition parser drops placeholders even on a trusted CDN. Skip them
// before choosing a fallback so they cannot mask a missing or usable photo.
function photoUrl(value) {
  const src = imageUrl(value);
  return src && lazySrc({ attribs: { src } });
}

function safeAttributes(attrs, name) {
  const safe = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (geometry.test(key) && /^[\w.,% +-]{1,80}$/.test(value)) safe[key] = value;
  }
  if (name === 'img' || name === 'image') {
    const src = photoUrl(attrs['data-src']) || photoUrl(attrs['data-lazy-bgimg']) || photoUrl(attrs['data-original']) ||
      photoUrl(attrs.src) || photoUrl(attrs.href) || photoUrl(attrs['xlink:href']);
    if (!src) return {};
    safe[name === 'img' ? 'src' : 'href'] = src;
    if (attrs.alt) safe.alt = attrs.alt.slice(0, 256);
  }
  return safe;
}

// Only flag an actual illustration with explicit photo-sized geometry. Page
// chrome, background artwork and unlabelled external pixels are not evidence.
function missingPhoto(node, safe) {
  if ((node.name !== 'img' && node.name !== 'image') || safe.src || safe.href) return false;
  const attrs = node.attribs;
  const { width, height } = imageDimensions(attrs);
  if (!(width > 160 && height > 160 && width / height <= 4)) return false;
  if ([attrs.width, attrs.height].some(value => /^\s*[012](?:px)?\s*$/i.test(value))) return false;
  const photo = src => /^(?:https?:)?\/\//i.test(src) && !/(?:_gif\/|\.gif\b|wx_fmt=gif\b)/i.test(src);
  return !!(lazySrc(node, photo) || lazySrc({ attribs: { src: imageSource(attrs['data-lazy-bgimg']) } }, photo));
}

function extract(raw, url) {
  const $ = cheerio.load(raw);
  const refresh = $('meta[http-equiv="refresh" i]');
  const challenge = $('[id*="captcha" i], [class*="captcha" i], iframe[src*="captcha" i], ' +
    'iframe[src*="verify" i], form[action*="verify" i], #js_verify, #verify').length
    || /(?:location(?:\.href)?\s*=|location\.(?:replace|assign)\s*\()\s*['"][^'"]{0,300}wappoc_appmsgcaptcha/i.test($('script').text());
  // WeChat often fills an empty publish_time from an inline timestamp.
  // Read only known scalar fields and discard every script before layout.
  const scripts = $('script:not([src])').toArray().map(node => $(node).text()).join('\n');
  const biz = scriptValue(scripts, ['biz']);
  const expectedBiz = new URL(url).searchParams.get('__biz');
  const stamp = scriptValue(scripts, ['ct', 'oriCreateTime', 'createTime']);
  const css = $('style').toArray().map(node => $(node).text()).join('\n');
  $('script, style, link, noscript, template, iframe, object, embed, video, audio, canvas').remove();
  const body = $('#js_content');
  const hidden = body.closest('form, [hidden], [aria-hidden="true"]').length;
  const result = cheerio.load('<h1 id="activity-name"></h1><span id="js_name"></span><time id="publish_time"></time>', null, false);
  for (const id of ['#activity-name', '#js_name', '#publish_time']) result(id).text($(id).first().text().trim());
  body.remove();
  const notice = $('title, body').text().replace(/[\s\u200b\ufeff]/g, '');
  const text = body.text().replace(/[\s\u200b\ufeff]/g, '');
  const prompt = /环境(?:存在)?异常|(?:访问|操作)过于频繁|访问受限|(?:请|点击|点此|^去)(?:先|进行)?(?:完成|通过)?(?:安全|滑块|身份)?验证|完成验证后|captcha|verificationrequired/i;
  if (challenge || prompt.test(notice) || prompt.test(text) || /安全验证|验证码|verify/i.test(notice)
    || /^(?:安全)?验证$/.test(text) || /^验证$/.test($('title').text().trim()) || (!text && /验证/.test(notice))) throw verification();
  if (biz && expectedBiz && biz !== expectedBiz) throw unavailable();
  if (/^\d{10,13}$/.test(stamp)) {
    const date = new Date(Number(stamp) * (stamp.length === 10 ? 1000 : 1) + 8 * 3600000);
    const day = date.toISOString().slice(0, 10);
    const visible = result('#publish_time').text().match(/(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})/);
    if (visible && [visible[1], visible[2].padStart(2, '0'), visible[3].padStart(2, '0')].join('-') !== day)
      throw unavailable();
    result('#publish_time').text(day);
  }
  if (refresh.length) rejectRedirect(refresh.attr('content'));
  if (body.length !== 1 || hidden) throw unavailable();
  body.find('form, button, input, select, textarea, [hidden], [aria-hidden="true"], defs, symbol, mask, pattern').remove();

  body[0].name = 'div';
  const nodes = [body[0], ...body.find('*').toArray()];
  if (nodes.length > 30000) throw new SourceError('SOURCE_TOO_LARGE', '公众号正文元素过多');
  const indexes = new Map(nodes.map((node, index) => [node, index]));
  const lazy = new Map();
  // Pass only a layout tree and CSS to Chromium. Never parse publisher HTML there
  // or attach any resource attributes. CSP also blocks imports and CSS resources.
  const elements = nodes.map((node, index) => {
    const attrs = node.attribs;
    if (!tags.has(node.name)) node.name = 'span';
    $(node).contents().filter((_, child) => child.type === 'comment').remove();
    const safe = safeAttributes(attrs, node.name);
    const missing = missingPhoto(node, safe);
    node.attribs = safe;
    if (!index) node.attribs.id = 'js_content';
    if (node.name !== 'img' && node.name !== 'image' && attrs['data-lazy-bgimg']) {
      lazy.set(index, imageUrl(attrs['data-lazy-bgimg']));
    }
    return {
      tag: node.name, parent: indexes.get(node.parent), className: attrs.class || '', missing,
      style: attrs.style || '', hasText: node.children.some(child => child.type === 'text'),
    };
  });
  return { $, body, result, nodes, lazy, elements, css };
}

// Only this trusted function runs via Playwright. Chromium resolves the CSS cascade,
// including media queries, background shorthands and class-based hidden sections.
function computedLayout({ elements, css }) {
  const doc = globalThis.document;
  const sheet = doc.createElement('style');
  sheet.textContent = css;
  doc.head.append(sheet);
  const nodes = [];
  for (const item of elements) {
    const el = doc.createElement(item.tag);
    if (!nodes.length) el.id = 'js_content';
    el.className = item.className;
    el.style.cssText = item.style;
    if (item.hasText) el.append(' '); // Preserve :empty matching without copying article text.
    (nodes[item.parent] || doc.body).append(el);
    nodes.push(el);
  }
  return nodes.map((el, index) => {
    const style = globalThis.getComputedStyle(el);
    if (style.display === 'none' || style.contentVisibility === 'hidden') return null;
    if (elements[index].missing) {
      // The offline tree has no image sources, so auto dimensions may resolve
      // to zero even for a large photo. Only trust explicit small sizes.
      const small = [style.width, style.height].some(value => parseFloat(value) > 0 && parseFloat(value) <= 2);
      if (small || style.visibility === 'hidden' || style.opacity === '0') return null;
    }
    const background = style.backgroundImage;
    return { background: background.length <= 4096 ? background : '', inline: el.style.cssText };
  });
}

function serialize({ $, body, result, nodes, lazy, elements }, layout) {
  if (!layout[0] || layout.length !== nodes.length) throw unavailable();
  nodes.forEach((node, index) => {
    const attrs = node.attribs;
    // A child can have display:block even inside a display:none ancestor.
    if (index && !layout[elements[index].parent]) layout[index] = null;
    if (layout[index] && elements[index].missing) {
      throw new SourceError('ARTICLE_CONTENT_INCOMPLETE', '正文配图无法完整核验', 422);
    }
    if (!layout[index] || (node.name === 'img' && !attrs.src) || (node.name === 'image' && !attrs.href)) {
      $(node).remove();
      return;
    }
    const { inline, background } = layout[index];
    const styles = inline.split(';').filter(pair => {
      const match = /^\s*([\w-]+):([\w.%# ,+-]+)$/.exec(pair);
      return match && presentation.has(match[1]);
    });
    const bg = lazy.get(index) || imageUrl(background);
    if (bg) styles.push('background-image: url("' + bg + '")');
    if (styles.length) attrs.style = styles.join(';');
  });
  // The archive importer reads children of #js_content, including background pictures.
  if (body.attr('style')?.includes('background-image:')) {
    const wrapper = $('<section>').attr('style', body.attr('style')).append(body.contents());
    body.removeAttr('style').append(wrapper);
  }
  if (!body.text().replace(/[\s\u200b\ufeff]/g, '') && !body.find('img, image, [style*="background-image:"]').length) throw unavailable();
  const html = result.html() + $.html(body);
  if (Buffer.byteLength(html) > MAX_BYTES) throw new SourceError('SOURCE_TOO_LARGE', '公众号页面超过 8MB 上限');
  return html;
}

async function render(article, signal) {
  // Playwright otherwise honours a remote Selenium endpoint even for launch().
  if (Object.hasOwn(process.env, 'SELENIUM_REMOTE_URL')) throw new SourceError('SOURCE_BROWSER_UNAVAILABLE', '需要本机独立浏览器');
  const { chromium } = require('playwright');
  const browser = await chromium.launch({
    headless: true, env: {}, timeout: 6000,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking', '--no-proxy-server'],
  });
  let closing;
  const close = () => closing ||= browser.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      offline: true, javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false,
      viewport: { width: 390, height: 844 },
    });
    await context.route('**/*', route => route.abort('blockedbyclient'));
    const page = await context.newPage();
    await page.setContent('<!doctype html><meta http-equiv="Content-Security-Policy" ' +
      'content="default-src \'none\'; base-uri \'none\'; form-action \'none\'; style-src \'unsafe-inline\'"><body>');
    signal.throwIfAborted();
    const layout = await page.evaluate(computedLayout, { elements: article.elements, css: article.css });
    signal.throwIfAborted();
    return serialize(article, layout);
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}

async function readPublicArticle(url, { signal } = {}) {
  const finalUrl = articleUrl(url);
  const deadline = AbortSignal.timeout(TOTAL_MS);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const cancelled = () => deadline.aborted || signal?.reason?.name === 'TimeoutError'
    ? new SourceError('SOURCE_TIMEOUT', '公众号原文读取超时')
    : new SourceError('SOURCE_ABORTED', '已取消公众号原文读取');
  if (stop.aborted) throw cancelled();
  let abort;
  const interrupted = new Promise((_, reject) => { abort = () => reject(cancelled()); });
  stop.addEventListener('abort', abort, { once: true });
  let rendering = false;
  try {
    const read = async () => {
      const raw = await fetchOriginal(finalUrl, stop);
      stop.throwIfAborted();
      const article = extract(raw, finalUrl);
      rendering = true;
      const html = await render(article, stop);
      return { html, finalUrl };
    };
    return await Promise.race([read(), interrupted]);
  } catch (error) {
    if (stop.aborted) throw cancelled();
    if (error instanceof SourceError) throw error;
    if (error.name === 'TimeoutError' || error.code === 'SOURCE_TIMEOUT') throw new SourceError('SOURCE_TIMEOUT', '公众号原文读取超时');
    if (error.code === 'SOURCE_TOO_LARGE') throw new SourceError('SOURCE_TOO_LARGE', '公众号页面超过 8MB 上限');
    if (rendering) throw new SourceError('SOURCE_BROWSER_UNAVAILABLE', '公众号原文浏览器读取失败');
    throw new SourceError(error.code || 'SOURCE_FETCH_FAILED', '公众号原文读取失败');
  } finally {
    stop.removeEventListener('abort', abort);
  }
}

module.exports = { readPublicArticle };
