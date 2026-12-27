// Public article pages only. No browser session, forwarded cookies, arbitrary
// request headers or client-supplied target. The transport pins a public IP on each hop.
const cheerio = require('cheerio');
const { parsePublicHttpsUrl, openPublicHttps } = require('./public_remote_fetch');
const { normalizeUrl } = require('./activity_values');
const { xiaohongshuNoteUrl } = require('./editor_shared/xiaohongshu.mjs');
const { downloadImage, isWechatImageSource } = require('./activity_article_photos');
const placeholder = /(^|[/.=_-])(beacon|spacer|blank|tracking|pixel|loading|transparent|placeholder|1x1)([/.?=_-]|$)/i;

function publicUrl(input) {
  const clean = normalizeUrl(input);
  const url = parsePublicHttpsUrl(clean);
  if (!url || !url.hostname.includes('.') || /\.(?:local|internal|localhost|test|invalid)$/i.test(url.hostname)) {
    throw Error('NOT_PUBLIC_HTTPS');
  }
  return url;
}

function assetUrl(src, page) {
  if (!src || /^(?:data:|blob:|#|javascript:)/i.test(src.trim()) || /[\u0000-\u001f\\]/.test(src)) throw Error('BAD_MEDIA_SOURCE');
  // Some publishers use an opaque JavaScript identifier in place of a URL.
  // Never turn it into a request to a guessed, relative path.
  if (/^[a-z0-9+_-][a-z0-9+/_-]{47,}={0,2}$/i.test(src.trim())) throw Error('UNRESOLVED_IMAGE');
  const resolved = new URL(src, page);
  if (resolved.protocol === 'http:') resolved.protocol = 'https:';
  const url = publicUrl(resolved.href);
  // Dynamic image endpoints must belong to the publisher. Cross-site hosts
  // are for static images only. Check redirects against the same rule.
  // Note galleries commonly use extensionless static objects with an image style suffix.
  const noteImage = xiaohongshuNoteUrl(page) && /^sns-(?:webpic|img|iup)(?:-[a-z0-9]+)*\.xhscdn\.com$/.test(url.hostname)
    && !resolved.search && !resolved.hash && /^\/[a-z0-9_!./~-]{12,}$/i.test(url.pathname);
  if (!noteImage && url.origin !== new URL(page).origin && !/\.(jpe?g|png|gif|webp|avif)$/i.test(url.pathname)
    && !isWechatImageSource(url)) throw Error('NOT_AN_IMAGE');
  if (placeholder.test(url.pathname)) return '';
  return url.href;
}

function srcsetUrls(value) {
  const results = [];
  const spacing = /[\s,]*/y, url = /\S+/y, descriptor = /[^,]*/y;
  let pos = 0;
  while (pos < value.length) {
    spacing.lastIndex = pos;
    spacing.exec(value);
    url.lastIndex = spacing.lastIndex;
    const match = url.exec(value);
    if (!match) break;
    pos = url.lastIndex;
    const raw = match[0], src = raw.replace(/,+$/, '');
    let size = 1;
    if (src === raw) {
      descriptor.lastIndex = pos;
      size = parseFloat(descriptor.exec(value)[0]) || 1;
      pos = descriptor.lastIndex;
    }
    if (src) results.push({ src, size });
  }
  return results.sort((a, b) => b.size - a.size).map(({ src }) => src);
}

function* imageCandidates(node) {
  const attrs = node.attribs || {};
  yield* [attrs['data-original'], attrs['data-src'], attrs['data-lazy-src'], attrs['data-actualsrc'],
    attrs['data-url'], attrs['data-backurl'], attrs['data-cacheurl']];
  const sources = node.parent?.name === 'picture' ? node.parent.children.filter(child => child.name === 'source') : [];
  for (const item of [attrs, ...sources.map(source => source.attribs)]) {
    if (item['data-srcset']) yield* srcsetUrls(item['data-srcset']);
    if (item.srcset) yield* srcsetUrls(item.srcset);
  }
  yield* node.name === 'image' ? [attrs.href, attrs['xlink:href']] : [attrs.src];
}

function lazySrc(node, validate = src => src) {
  let failure;
  for (const candidate of imageCandidates(node)) {
    const src = candidate?.trim();
    if (!src || /^data:/i.test(src)) continue;
    const pathname = src.replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0];
    if (placeholder.test(pathname)) continue;
    try {
      const url = validate(src);
      if (url) return url;
    } catch (error) { failure = error; }
  }
  if (failure) throw failure;
}

function imageDimensions(attrs) {
  const pixels = value => /^[1-9]\d{0,4}(?:px)?$/i.test(String(value ?? '').trim()) ? parseInt(value, 10) : 0;
  const width = pixels(attrs['data-width'] || attrs['data-w']) || pixels(attrs.width);
  const ratio = Number(attrs['data-ratio']);
  const height = pixels(attrs['data-height'] || attrs['data-h']) ||
    (ratio > 0 ? Math.round(width * ratio) : pixels(attrs.height));
  // Use dimensions only as a bounded layout hint. Downloads still validate the actual bytes.
  return width > 0 && height > 0 && Math.max(width, height) <= 32768 ? { width, height } : {};
}

async function fetchPage(url, open = openPublicHttps) {
  const original = publicUrl(url);
  const note = xiaohongshuNoteUrl(original.href);
  let destination = note && original.hostname !== 'xhslink.com' ? note : '';
  const validateUrl = next => {
    if (note) {
      // Permit a share link to resolve to a single public note, never to a
      // profile, sign-in page, second short link, unrelated site or other ID.
      if (!destination && next.href === original.href) return;
      const target = xiaohongshuNoteUrl(next.href);
      if (next.hostname === 'www.xiaohongshu.com' && /^\/(?:404|login|captcha|verify)(?:\/|$)/.test(next.pathname)) {
        throw Object.assign(Error('NOTE_UNAVAILABLE'), { code: 'SOURCE_RESTRICTED' });
      }
      if (next.protocol !== 'https:' || !target.startsWith('https://www.xiaohongshu.com/explore/') ||
          (destination && target !== destination)) throw Error('UNRELATED_REDIRECT');
      destination = target;
      return;
    }
    if (publicUrl(next.href).origin !== original.origin) throw Error('UNRELATED_REDIRECT');
  };
  const { response, url: finalUrl } = await open(original.href, {
    validateUrl, timeoutMs: 9000, maxRedirects: 2, accept: 'text/html,application/xhtml+xml',
  });
  const mime = response.headers['content-type'] || '';
  const maxBytes = 4 * 1024 * 1024;
  if (response.statusCode !== 200 || !/^(?:text\/html|application\/xhtml\+xml)\b/i.test(mime)
    || Number(response.headers['content-length']) > maxBytes) {
    response.destroy();
    throw Error('ARTICLE_UNAVAILABLE');
  }
  const timer = setTimeout(() => response.destroy(Error('ARTICLE_TIMEOUT')), 12000);
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw Error('ARTICLE_TOO_LARGE');
      chunks.push(chunk);
    }
    const encoding = { defaultEncoding: 'utf-8', transportLayerEncodingLabel: /charset\s*=\s*['"]?([\w.-]+)/i.exec(mime)?.[1] };
    const resolved = finalUrl || original.href;
    return { $: cheerio.loadBuffer(Buffer.concat(chunks), { encoding }), url: note ? xiaohongshuNoteUrl(resolved) : resolved };
  } finally {
    clearTimeout(timer);
    response.destroy();
  }
}

async function downloadWebImage(url, signal) {
  const origin = publicUrl(url).origin;
  return downloadImage(url, signal, next => {
    if (!assetUrl(next.href, origin)) throw Error('NOT_AN_IMAGE');
  });
}

module.exports = { publicUrl, assetUrl, lazySrc, imageDimensions, fetchPage, downloadWebImage };
