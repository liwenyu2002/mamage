// The searchable, ordered blocks are authoritative even when a layout is available.
const cheerio = require('cheerio');
const { extractFullArticleFromHtml } = require('./wechat_article_import');
const { fetchWechatArticleHtml } = require('./wechat_article_source');
const { wechatLayout } = require('./activity_wechat_layout');
const { parsed, hash } = require('./wechat_monitor_content');
const { wechatImageUrl, normalizeReportImages } = require('./activity_article_photos');
const { openPublicHttps, readLimitedText } = require('./public_remote_fetch');
const { assetUrl, lazySrc, imageDimensions, fetchPage } = require('./activity_web_source');
const { findArticleBody, discoverArticleBody, discoveryTitle, validDiscoveryText } = require('./activity_page');
const { xhsContent } = require('./activity_xhs_content');
const { isXiaohongshuHost } = require('./editor_shared/xiaohongshu.mjs');

const clean = value => String(value || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
const same = value => clean(value).replace(/\s/g, '');
const textTypes = new Set(['paragraph', 'heading', 'quote', 'caption', 'list']);
const boundaries = /^(p|section|div|article|h[1-6]|blockquote|li|figcaption|figure|tr|br|hr)$/;

function validateBlocks(blocks, reportUrls, pageUrl) {
  if (!Array.isArray(blocks) || blocks.length > 5000 ||
    Buffer.byteLength(JSON.stringify(blocks)) > 1024 * 1024) throw Error('INVALID_ARTICLE_CONTENT');
  const images = new Set();
  const result = blocks.map(block => {
    if (block?.type === 'image' && typeof block.url === 'string') {
      images.add(block.url);
      const verified = reportUrls ? reportUrls.includes(block.url) :
        (pageUrl ? assetUrl(block.url, pageUrl) : wechatImageUrl(block.url)) === block.url;
      if (images.size > 60 || !verified) {
        throw Error('INVALID_ARTICLE_IMAGE');
      }
      const alt = clean(block.alt).slice(0, 256);
      return { type: 'image', url: block.url, ...(alt && { alt }), ...imageDimensions(block) };
    }
    if (!textTypes.has(block?.type) || typeof block.text !== 'string' || !clean(block.text)) throw Error('INVALID_ARTICLE_TEXT');
    return { type: block.type, text: clean(block.text) };
  });
  if (reportUrls && [...images].join('\n') !== reportUrls.join('\n')) throw Error('REPORT_IMAGES_CHANGED');
  return result;
}

function readBody($, root, title, reportUrls, pageUrl) {
  if (!root.length) throw Error('ARTICLE_BODY_MISSING');
  root.find('script,style,noscript,template,iframe,form,object,video,audio,[hidden],[aria-hidden="true"],[style*="display:none"],[style*="display: none"]').remove();
  if (reportUrls) root.find('a[title="点击进入搜狐首页"]').remove();
  if (pageUrl) root.find('a').filter((_, node) =>
    /^(?:返回.{1,14}[，, ]*)?(?:查看更多|点击阅读原文|更多精彩|read more)$/i.test(clean($(node).text()))).remove();
  const blocks = [], seenImages = new Set();
  let buffer = '', type = 'paragraph', imageIndex = 0, partial = false;
  function flush() {
    const text = clean(buffer);
    if (text) {
      const caption = blocks.at(-1)?.type === 'image' && type === 'paragraph' && text.length <= 35 && !/[。！？]$/.test(text);
      blocks.push({ type: caption ? 'caption' : type, text });
    }
    buffer = '';
  }
  function imageUrl(src) {
    if (reportUrls) {
      // The publisher uses opaque lazy-load placeholders. Use only the editor's
      // previously verified image manifest, in order, never page-supplied URLs.
      const url = reportUrls[imageIndex++];
      if (!url || (/^(https?:)?\/\//i.test(src) && new URL(src, 'https://www.sohu.com').href !== url)) {
        throw Error('REPORT_IMAGES_CHANGED');
      }
      return url;
    }
    if (src && !/^data:/i.test(src.trim())) return pageUrl ? assetUrl(src, pageUrl) : wechatImageUrl(src);
  }
  function addImage(resolve, attr = {}) {
    let url;
    try { url = resolve(); }
    catch (error) {
      if (reportUrls) throw error;
      partial = true;
      return;
    }
    if (!url) return;
    if (seenImages.size >= 60 && !seenImages.has(url)) { partial = true; return; }
    seenImages.add(url);
    flush();
    blocks.push({ type: 'image', url, alt: attr.alt, ...imageDimensions(attr) });
  }
  function visit(node, depth) {
    if (node.type === 'text') { buffer += node.data; return; }
    if (!node.name) return;
    if (depth > 100) { partial = true; return; }
    const name = node.name, attr = node.attribs || {};
    const boundary = boundaries.test(name), previous = type;
    if (boundary) {
      flush();
      const el = $(node);
      if (/^h[1-6]$/.test(name)) type = 'heading';
      else if (name === 'blockquote') type = 'quote';
      else if (name === 'li') type = 'list';
      else if (name === 'figcaption') type = 'caption';
      else if (name === 'p' && type === 'paragraph') {
        const strong = el.find('strong,b').first();
        if (strong.length && clean(el.text()).length <= 50 && clean(el.text()) === clean(strong.text())) type = 'heading';
      }
    }
    if (name === 'img') {
      if (pageUrl && [attr.width, attr.height].some(d => d && Number(d) <= 2)) return;
      addImage(() => reportUrls ? imageUrl(attr['data-src'] || attr.src || '') : lazySrc(node, imageUrl), attr);
    }
    else if (!reportUrls && name === 'image') addImage(() => lazySrc(node, src => {
      const url = imageUrl(src);
      if (url && /\.svgz?$/i.test(new URL(url).pathname)) throw Error('UNSUPPORTED_IMAGE');
      return url;
    }), attr);
    if (!reportUrls && attr.style) {
      for (const m of attr.style.matchAll(/background(?:-image)?\s*:[^;]*?url\(\s*['"]?([^)'"]+)/gi)) addImage(() => imageUrl(m[1]));
    }
    for (const child of node.children || []) visit(child, depth + 1);
    if (boundary) { flush(); type = previous; }
  }
  root.contents().each((_, node) => visit(node, 0));
  flush();
  // Some publishers repeat the title in several short paragraphs under the page headline.
  let prefix = '';
  for (let i = 0; i < Math.min(blocks.length, 6) && blocks[i].text; i++) {
    prefix += same(blocks[i].text);
    if (prefix === same(title)) {
      blocks.splice(0, i + 1);
      // The reader already prints this heading. Remove its whole leading
      // wrapper when it is purely text, including any empty decorative grid.
      if (!reportUrls && !pageUrl) {
        for (let first = root.children().first(); first.length; first = first.children().first()) {
          if (same(first.text()) !== prefix || first.find('img,image,[style*="url("]').addBack('[style*="url("]').length) continue;
          first.remove();
          break;
        }
      }
      break;
    }
    if (!same(title).startsWith(prefix)) break;
  }
  return { blocks: validateBlocks(blocks, reportUrls, pageUrl), partial };
}

function fetchWebContent(article, open) {
  return fetchContent(article, open, false);
}

function fetchUntitledContent(url, open) {
  return fetchContent({ url, title: '' }, open, true);
}

function discoveredContent(content, title) {
  if (!validDiscoveryText(content.blocks.map(b => b.text).join(''), title)) throw Error('NO_VERIFIED_ARTICLE');
  return { ...content, title };
}

async function fetchContent({ url, title }, open, discover) {
  const host = new URL(url).hostname;
  if (host === 'mp.weixin.qq.com') {
    const { html } = await fetchWechatArticleHtml(url, { open });
    const source = extractFullArticleFromHtml(html);
    if (discover) title = discoveryTitle(source.title);
    const content = verifiedWechatContent(title, source);
    if (!content?.blocks.some(b => b.text)) throw Error('NO_VERIFIED_ARTICLE');
    return discover ? discoveredContent(content, title) : content;
  }
  const { $, url: finalUrl } = await fetchPage(url, open);
  if (isXiaohongshuHost(host)) {
    // Never let an unavailable note fall through to a recommended article.
    const note = xhsContent($, { url, finalUrl, title, discover });
    return { ...note, blocks: validateBlocks(note.blocks, null, finalUrl) };
  }
  const found = discover ? discoverArticleBody($) : findArticleBody($, title);
  if (!found?.root?.length) throw Error('NO_VERIFIED_ARTICLE');
  if (discover) title = found.title;
  const content = readBody($, found.root, title, null, finalUrl);
  if (found.partial) content.partial = true;
  if (!content.blocks.some(b => b.text)) throw Error('NO_ARTICLE_TEXT');
  return discover ? discoveredContent(content, title) : content;
}

function wechatContent({ blocks, title }, html) {
  return html ? verifiedWechatContent(title, extractFullArticleFromHtml(html)) : readWechatBlocks(title, parsed(blocks));
}

function verifiedWechatContent(title, article) {
  if (!same(title) || same(article.title) !== same(title)) return null;
  return readWechatBlocks(title, article.blocks, article.partial);
}

function readWechatBlocks(title, source, partial) {
  if (!Array.isArray(source) || !source.every(item => typeof item === 'string')) return null;
  const $ = cheerio.load(source.join(''));
  const root = $('body');
  const content = readBody($, root, title);
  if (partial) content.partial = true;
  const layout = !content.partial && wechatLayout($, root, content.blocks);
  if (layout) content.layout = layout;
  return content;
}

async function fetchReportBlocks(report, open = openPublicHttps) {
  const { url, title } = report;
  const urls = normalizeReportImages(url, report.illustrationUrls);
  const { response } = await open(url, { maxRedirects: 0, timeoutMs: 10000, accept: 'text/html' });
  if (response.statusCode !== 200 || !/^text\/html\b/i.test(response.headers['content-type'] || '')) {
    response.resume();
    throw Error('REPORT_UNAVAILABLE');
  }
  const $ = cheerio.load(await readLimitedText(response));
  const headline = same($('h1').first().text());
  if (!same(title) || ![same(title), same(title).repeat(2)].includes(headline)) throw Error('REPORT_TITLE_CHANGED');
  const { blocks, partial } = readBody($, $('#mp-editor').first(), title, urls);
  if (partial || !blocks.some(b => b.text)) throw Error('REPORT_BODY_MISSING');
  return blocks;
}

// 有的订阅源把整篇合集压成一行。只在阅读时拆开连续的“编号 标题 + 完整日期”。
function numberedSections(blocks) {
  if (blocks.length !== 1 || blocks[0].type !== 'paragraph' || typeof blocks[0].text !== 'string') return blocks;
  const { text } = blocks[0];
  const headings = [...text.matchAll(/(?:^|(?<=[。！？）]))(\d{2})[ \t]+[^\d。！？；\n]{2,40}(?=(?:19|20)\d{2}年\d{1,2}月\d{1,2}日)/g)];
  if (headings.length < 2 || headings.some((h, i) => Number(h[1]) !== i + 1)) return blocks;
  const result = [];
  let start = 0;
  for (const heading of headings) {
    if (start < heading.index) result.push({ type: 'paragraph', text: text.slice(start, heading.index) });
    result.push({ type: 'heading', text: heading[0] });
    start = heading.index + heading[0].length;
  }
  result.push({ type: 'paragraph', text: text.slice(start) });
  return result;
}

function forReader({ blocks, partial, summary, layout, imageKeys }) {
  const saved = imageKeys && new Set(imageKeys);
  const imageCounts = new Map();
  const output = blocks.map(block => {
    if (block.type !== 'image') return { type: block.type, text: block.text };
    const key = hash(block.url);
    const imageStatus = saved && (saved.has(key) ? 'saved' : 'missing');
    if (imageStatus) imageCounts.set(key, imageStatus);
    return { type: 'image', key, ...(imageStatus && { imageStatus }), ...(block.alt && { alt: block.alt }),
      ...imageDimensions(block) };
  });
  const missing = [...imageCounts.values()].filter(status => status === 'missing').length;
  const images = imageCounts.size ? { saved: imageCounts.size - missing, missing } : null;
  const readingBlocks = partial && !layout ? numberedSections(output) : output;
  return { summary, ...(layout && { layout }), blocks: readingBlocks, ...(images && { images }),
    ...((partial || missing > 0) && { partial: true }) };
}

module.exports = { validateBlocks, wechatContent, fetchWebContent, fetchUntitledContent, fetchReportBlocks, forReader };
