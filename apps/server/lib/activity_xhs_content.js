// Only the public note DOM and head metadata from this response are evidence.
const { xiaohongshuNoteUrl } = require('./editor_shared/xiaohongshu.mjs');
const { assetUrl, lazySrc, imageDimensions } = require('./activity_web_source');
const { validDiscoveryText } = require('./activity_page');

const clean = value => String(value || '').replace(/[\u200b\u200e\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
const compact = value => clean(value).normalize('NFKC').toLowerCase().replace(/\s/g, '');
const headline = value => clean(value).replace(/[-_|｜—–]{1,3}\s*小红书(?:\s*[-_|｜—–]\s*你的生活(?:指南|兴趣社区))?$/u, '').trim();
const credential = /(?:token|signature|authorization|cookie|secret|password)["']?\s*(?:[=:]|%3[da])/i;
const unavailable = [
  /(?:笔记|内容|页面|链接)(?:可能|当前)?(?:已被?|暂时?)?(?:删除|下架|失效|违规|不存在|不可见|不可用|无法|不见了|走丢了|仅自己可见)/,
  /(?:扫码|请先?|需要)登[录陆]|登录(?:\/?注册|小红书|后.{0,6}(?:查看|阅读|浏览|继续|可见))|(?:安全|人机|身份|访问|滑块)验证/,
  /(?:打开|前往|请在)小红书(?:app)?(?:内|扫码)?(?:查看|打开|阅读|浏览)|仅可在.{0,8}app.{0,4}查看/,
  /(?:系统|服务器|网络|网络环境)(?:错误|异常)|加载失败|出错了|访问受限|请稍后重试/,
];
const generic = /^(?:小红书(?:$|[-_|—–,。!:]|是一个)|你的生活(?:指南|兴趣社区)|发现更多|推荐阅读|猜你喜欢|相关推荐|热门推荐|登录|注册|404|403|notfound|login|captcha|accessdenied|https?:)/;
const container = '#noteContainer, #note-container, .note-container, .note-detail';
const detail = ':is(' + container + ', .note-content)';
const description = '#detail-desc, .note-desc, ' + detail + ' .desc';
const gallery = '.media-container img, .note-images img, .note-media img, .swiper-wrapper img, .swiper-slide img, img.note-slider-img, img.note-image, video[poster]';

function reject() {
  throw Error('NO_VERIFIED_ARTICLE');
}

function verifyText(text, title = '') {
  const key = compact(text);
  if (!/[\p{L}\p{N}]/u.test(key) || generic.test(key) || unavailable.some(pattern => pattern.test(key)) ||
      credential.test(key) || !validDiscoveryText(text, title)) reject();
}

function verifyNote($, url, finalUrl, meta) {
  const requested = xiaohongshuNoteUrl(url);
  const resolved = xiaohongshuNoteUrl(finalUrl);
  if (!requested || !resolved.startsWith('https://www.xiaohongshu.com/explore/') ||
      (!requested.startsWith('https://xhslink.com/') && requested !== resolved)) reject();
  const links = meta('url').concat($('head > link[rel~="canonical" i]').map((_, n) => n.attribs.href).get());
  for (const link of links) {
    const absolute = link.startsWith('//') ? 'https:' + link : link.startsWith('/') ? new URL(resolved).origin + link : link;
    if (xiaohongshuNoteUrl(absolute) !== resolved) reject();
  }
  return { id: resolved.split('/').pop(), identified: links.length > 0 };
}

const hiddenStyle = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)\s*(?:!important\s*)?(?:;|$)/i;
const skip = /^(?:script|style|noscript|template|iframe|object|svg|header|footer|nav|aside|button|textarea)$/;
const barrier = /\b(?:login-(?:modal|container|mask|required|page|dialog|wall)|captcha|error-page|not-found|access-denied|verify-page)\b/;
const noise = /\b(?:comments?|avatar|author|emoji|icon|swiper-slide-duplicate|login-btn|is-hidden|hidden)\b/;
const list = /\b(?:recommend\w*|related|suggestions?|feeds?-container|note-item)\b/;

// Bound depth before using Cheerio's recursive text reader. A hidden note or a
// feed with a stale social preview is not an OG-only version of the article.
function publicBody($) {
  const body = $('body');
  let allowExcerpt = !body.find(container + ', ' + description + ', .note-content').length;
  function visit(node, depth) {
    if (depth > 100) reject();
    const attr = node.attribs;
    const mark = [attr.id, attr.class].join(' ').replace(/([a-z])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase();
    const unrelated = list.test(mark);
    if (unrelated) allowExcerpt = false;
    if (skip.test(node.name) || unrelated || noise.test(mark) || attr.hidden != null ||
        attr['aria-hidden']?.trim().toLowerCase() === 'true' || hiddenStyle.test(attr.style)) {
      if (!depth) reject();
      $(node).remove();
      return;
    }
    if (barrier.test(mark) || (node.name === 'input' && /^password$/i.test(attr.type))) reject();
    for (const child of [...node.children]) if (child.attribs) visit(child, depth + 1);
  }
  if (!body.length) reject();
  visit(body[0], 0);
  const visible = compact(body.text());
  if (visible && ((allowExcerpt && generic.test(visible)) || !validDiscoveryText(visible, '') ||
      unavailable.some(pattern => pattern.test(visible)))) reject();
  return { body, allowExcerpt };
}

function noteTitle($, root, meta, expected, discover) {
  const local = root.find('#detail-title, .note-title, h1, ' + detail + ' .title');
  if (local.length > 1 || local.closest('a').length || local.find('a').length) reject();
  const candidates = [local.text(), ...meta('title'), ...$('head > title').map((_, n) => $(n).text()).get()]
    .filter(value => clean(value)).map(headline);
  const title = candidates[0], key = compact(title);
  if (!key || title.length > 255 || !/\p{L}/u.test(title) || /[\p{Cc}<>]/u.test(title) ||
      candidates.some(value => compact(value) !== key) || (!discover && compact(headline(expected)) !== key)) reject();
  verifyText(title);
  return title;
}

function noteBlocks(root, desc, excerpt, page, meta) {
  const blocks = [], seen = new Set();
  let partial = !desc.length;
  function source(src) {
    // Neither link parameters nor page-provided attributes belong in the archive.
    if (!src || /[?#]/.test(src) || credential.test(src)) return;
    const url = assetUrl(src, page);
    if (!url) return;
    const { hostname, pathname } = new URL(url);
    if (!/(?:^|\.)xhscdn\.com$/.test(hostname) || /avatar|^fe-static/.test(hostname)) return;
    if (/\.[a-z\d]{2,6}$/i.test(pathname) && !/\.(?:jpe?g|png|gif|webp|avif)$/i.test(pathname)) return;
    return url;
  }
  function addImage(node, src) {
    const attrs = node?.attribs || {};
    if ([attrs.width, attrs.height].some(d => d && Number(d.trim().replace(/px$/i, '')) <= 2)) return;
    let url;
    try { url = node?.name === 'img' ? lazySrc(node, source) : source(src); }
    catch { partial = true; return; }
    if (!url) { partial = true; return; }
    if (seen.has(url)) return;
    if (seen.size >= 60) { partial = true; return; }
    seen.add(url);
    flush();
    blocks.push({ type: 'image', url, ...imageDimensions(attrs) });
  }
  let buffer = excerpt || '';
  function flush() {
    const lines = buffer.split(/[\r\n]+/, 5001);
    if (lines.length > 5000) reject();
    for (const line of lines) {
      const text = clean(line);
      if (text) blocks.push({ type: 'paragraph', text });
    }
    buffer = '';
  }
  function read(node) {
    if (node.type === 'text') { buffer += node.data; return; }
    if (node.name === 'img' || node.name === 'video') {
      addImage(node, node.attribs.poster);
      return;
    }
    const boundary = /^(br|p|div|li|section)$/.test(node.name);
    if (boundary) flush();
    for (const child of node.children || []) read(child);
    if (boundary) flush();
  }
  if (desc.length) {
    const scope = root.is('body') ? desc.closest('.note-content, article, main') : root;
    scope.find(gallery).not(desc.find(gallery)).add(desc).each((_, node) => {
      if (node === desc[0]) { read(node); flush(); }
      else addImage(node, node.attribs.poster);
    });
  } else flush();
  if (!seen.size) {
    for (const src of meta('image')) addImage(null, src);
  }
  return { blocks, partial };
}

function xhsContent($, { url, finalUrl, title: expected, discover }) {
  const meta = name => $('head > meta[property="og:' + name + '" i], head > meta[name="og:' + name + '" i]')
    .map((_, node) => node.attribs.content?.trim()).get().filter(Boolean);
  const { id, identified } = verifyNote($, url, finalUrl, meta);
  const { body, allowExcerpt } = publicBody($);
  const roots = body.find(container).filter((_, node) => !$(node).parents(container).length);
  if (roots.length > 1) reject();
  const root = roots.length ? roots : body;
  let desc = root.find(description);
  if (!desc.length) desc = root.find('.note-content .note-text');
  if (desc.length > 1 || desc.closest('a').length) reject();
  for (const node of root.find('[data-note-id]').addBack('[data-note-id]').add(root.parents('[data-note-id]')).get()) {
    const claimed = node.attribs['data-note-id'];
    if (claimed && claimed.toLowerCase() !== id) reject();
  }
  const title = noteTitle($, root, meta, expected, discover);
  let excerpt;
  if (!desc.length) {
    // An OG excerpt cannot override a missing note in a feed or an empty detail page.
    const excerpts = meta('description');
    if (!allowExcerpt || !identified || !meta('title').length || excerpts.length !== 1) reject();
    excerpt = excerpts[0];
  }
  const content = noteBlocks(root, desc, excerpt, finalUrl, meta);
  verifyText(content.blocks.map(b => b.text).join(''), title);
  return discover ? { ...content, title } : content;
}

module.exports = { xhsContent };
