// Read one already confirmed public article. No fetch, browser or fallback copy.
const cheerio = require('cheerio');
const { parseArticle, invalid } = require('./wechat_monitor_content');
const { assertAllowedWechatUrl } = require('./wechat_article_source');
const { extractFullArticleFromHtml } = require('./wechat_article_import');
const { unwrapProxyUrl } = require('./wechat_image_rehost');
const { wechatImageUrl } = require('./activity_article_photos');
const { wechatContent } = require('./activity_article_content');
const { normalizeReport } = require('./activity_reports');
const { MAX_ILLUSTRATIONS } = require('./activity_report_images');
const { imageDimensions, lazySrc } = require('./activity_web_source');

const CACHE_IMAGES = 32;
const ORNAMENT = 0, BACKDROP = 1, PHOTO = 2;
const compact = value => String(value || '').replace(/[\s\u200b\ufeff]/g, '');
const incomplete = () => invalid('ARTICLE_CONTENT_INCOMPLETE', '正文或正文配图无法完整核验', 422);
const hidden = node => /(?:^|;)\s*display\s*:\s*none\b/i.test(node.attribs.style || '');
const firstCell = (_, node) => /grid-column-start\s*:\s*1\b/i.test(node.attribs.style) &&
  /grid-row-start\s*:\s*1\b/i.test(node.attribs.style);

function verifiedSource({ url, title, publishedAt }, html) {
  const biz = assertAllowedWechatUrl(url).searchParams.get('__biz');
  if (typeof html !== 'string' || Buffer.byteLength(html) > 8 * 1024 * 1024) {
    throw invalid('ARTICLE_TOO_LARGE', '文章超过采集大小上限');
  }
  const $ = cheerio.load(html);
  const root = $('#js_content');
  const prompt = /^(?:环境异常|访问受限|访问过于频繁|安全验证|人机验证|访问验证|captcha|verify)/i;
  if ($('title, .weui-msg__title, .weui-msg__desc').toArray().some(node => prompt.test($(node).text().trim())) ||
      $('#captcha, #js_verify, form[action*="wappoc_appmsgcaptcha"]').length ||
      /(?:完成验证后继续|环境异常[，,。\s]*请.*验证)/.test($('body').text().trim().slice(0, 200) + root.text().trim().slice(0, 100))) {
    throw invalid('SOURCE_VERIFICATION_REQUIRED', '来源要求验证，已停止自动采集', 422);
  }
  const publisher = $('#js_name').first().text().trim() || $('meta[name="author"]').attr('content')?.trim();
  const account = biz ? { biz } : { expected_names: publisher ? [publisher] : [] };
  const source = parseArticle(html, url, { ...account, since_date: '1970-01-01' });
  if (!compact(source.author)) throw invalid('ACCOUNT_MISMATCH', '无法核验公众号名称', 422);
  if (!compact(title) || compact(source.title) !== compact(title)) {
    throw invalid('REPORT_TITLE_CHANGED', '原文标题与已确认报道不符', 422);
  }
  const day = new Date(source.publishedAt + 8 * 3600000).toISOString().slice(0, 10);
  const shown = $('#publish_time').text().match(/(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})/);
  const shownDay = shown && [shown[1], shown[2].padStart(2, '0'), shown[3].padStart(2, '0')].join('-');
  if ((publishedAt != null && publishedAt !== day) || (shownDay && shownDay !== day)) {
    throw invalid('REPORT_DATE_CHANGED', '原文发布日期与已确认报道不符', 422);
  }
  if (root.length !== 1 || root.is('[hidden],[aria-hidden="true"]') || hidden(root[0])) throw incomplete();

  // Import promotes lazy backgrounds before removing data-* attributes. Hidden
  // nodes must be excluded before that pass. The monitor also omits the importer's
  // partial flag when a standalone SVG raster could not be verified.
  let blocks = source.blocks;
  const excluded = root.find('[hidden],[aria-hidden="true"],noscript,template').add(root.find('[style]').filter((_, n) => hidden(n)));
  if (excluded.length || root.find('svg image').length) {
    excluded.remove();
    const imported = extractFullArticleFromHtml($.html());
    if (imported.partial) throw incomplete();
    blocks = imported.blocks;
  }
  return { publisher: source.author, publishedAt: day, blocks };
}

function imagePriority(el, src, background) {
  const style = el.attr('style') || '';
  const { width = Number(el.attr('width')) || 0, height } = imageDimensions(el[0].attribs);
  const displayWidth = parseFloat(/(?:^|;)\s*width\s*:\s*([\d.]+)px/i.exec(style)?.[1]);
  if (/(?:_gif\/|\.gif\b|wx_fmt=gif\b)/i.test(src)) return ORNAMENT;
  if (background && el[0].name === 'svg') return PHOTO;
  if ((width && width <= 160) || (displayWidth <= 160 && width < 800) || width / height > 4) return ORNAMENT;
  if (background) {
    // A caption can overlay a real photo. Cover sizing alone is also used
    // for decorative title strips, and does not identify a photograph.
    if (/(?:_jpe?g\/|\.jpe?g\b|wx_fmt=jpe?g\b)/i.test(src)) return PHOTO;
    return el.children().not('br').length || compact(el.text()) ? BACKDROP : PHOTO;
  }
  // Layered title artwork shares a single grid cell. Ordinary grids, scrolling
  // strips and SVG carousel frames are independent content photos.
  if (!/(?:_png\/|\.png\b|wx_fmt=png\b)/i.test(src)) return PHOTO;
  const cells = el.parents('[style*="grid-column-start"]').filter(firstCell);
  if (cells.siblings('[style*="grid-column-start"]').filter(firstCell).length) return ORNAMENT;
  let wrapper = el;
  while (wrapper.length && !wrapper.prev().length) wrapper = wrapper.parent();
  return /(?:排版|责编|审核|校对)\s*[：:｜|]/.test(wrapper.prev().text().slice(-160)) ? ORNAMENT : PHOTO;
}

// Select on the imported DOM, before readBody's 60-URL cap. Remove image
// references only, so text, repeated frames and the reader's layout stay aligned.
function selectImages(blocks) {
  const $ = cheerio.load(blocks.join(''));
  const images = new Map();
  function record(el, src, background, remove) {
    const priority = imagePriority(el, unwrapProxyUrl(src), background);
    let url;
    try {
      url = wechatImageUrl(src);
      if (/\.svgz?$/i.test(new URL(url).pathname)) throw incomplete();
    } catch {
      if (priority === PHOTO) throw incomplete();
      remove();
      return;
    }
    const item = images.get(url) || { priority, removals: [] };
    item.priority = Math.max(item.priority, priority);
    item.removals.push(remove);
    images.set(url, item);
  }
  $('body').find('img,image,[style]').each((_, node) => {
    const el = $(node);
    if (node.name === 'img' || node.name === 'image') {
      const src = lazySrc(node);
      const pixel = [el.attr('width'), el.attr('height')].some(v => /^[012](?:px)?$/i.test(v));
      if (!src || pixel) { el.remove(); return; }
      record(el, src, false, () => el.remove());
    }
    const style = el.attr('style') || '';
    for (const [rule, src] of style.matchAll(/background(?:-image)?\s*:[^;]*?url\(\s*['"]?([^)'"]+)['"]?\s*\)/gi)) {
      const remove = () => el.attr('style', el.attr('style').replace(rule, ''));
      if (/^data:/i.test(src)) remove();
      else record(el, src, true, remove);
    }
  });
  if (images.size > CACHE_IMAGES) {
    const ranked = [...images.values()].sort((a, b) => b.priority - a.priority);
    for (const [index, item] of ranked.entries()) {
      if (index >= MAX_ILLUSTRATIONS || (index >= CACHE_IMAGES && item.priority < PHOTO)) {
        for (const remove of item.removals) remove();
      }
    }
  }
  return [$('body').html()];
}

function parseWechatEdition(article, html) {
  try {
    const source = verifiedSource(article, html);
    const content = wechatContent({ title: article.title, blocks: selectImages(source.blocks) });
    if (!content || content.partial) throw incomplete();
    const text = content.blocks.map(b => b.text || '').join('');
    if (compact(text).length < 20 || !/[\p{L}\p{N}]/u.test(text)) {
      throw invalid('ARTICLE_TEXT_INSUFFICIENT', '缺少可核验的正文文字', 422);
    }
    const { url, title, publishedAt, publisher, blocks, illustrationUrls } = normalizeReport({
      url: article.url, title: article.title, publishedAt: source.publishedAt, publisher: source.publisher, blocks: content.blocks,
    });
    if (!illustrationUrls.length) throw invalid('ARTICLE_IMAGES_MISSING', '正文没有有效配图', 422);
    return { url, title, publishedAt, publisher, blocks, ...(content.layout && { layout: content.layout }) };
  } catch (error) {
    if (error.code) throw error;
    throw incomplete();
  }
}

module.exports = { parseWechatEdition };
