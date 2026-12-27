const cheerio = require('cheerio');
const { fetchWebContent, fetchUntitledContent } = require('./activity_article_content');
const { openPublicHttps } = require('./public_remote_fetch');
const { date } = require('./activity_values');
const { isRestricted } = require('./activity_web_backoff');

const HTML_SAMPLE = 512 * 1024;
const normalize = title => String(title || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();

function publicationDay(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d\d-\d\d)(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/i.exec(value.trim());
  if (!match) return null;
  try {
    const calendar = date(match[1]);
    if (!match[2]) return calendar;
    const time = Date.parse(value.trim().replace(' ', 'T'));
    return date(new Date(time + 8 * 3600000).toISOString().slice(0, 10));
  } catch { return null; }
}

function articleNodes($, article, publisherUrl) {
  const nodes = [];
  const title = normalize(article.title);
  for (const script of $('script[type="application/ld+json"]').slice(0, 12).toArray()) {
    const raw = $(script).text();
    if (raw.length > 64 * 1024) continue;
    let root;
    try { root = JSON.parse(raw); } catch { continue; }
    const queue = Array.isArray(root) ? root.slice(0, 32) : [root];
    for (let i = 0; i < queue.length && i < 32; i++) {
      const node = queue[i];
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node['@graph'])) queue.push(...node['@graph'].slice(0, 32));
      if (node.mainEntity && typeof node.mainEntity === 'object') queue.push(node.mainEntity);
      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      if (!types.some(type => /^(?:https?:\/\/schema\.org\/)?(?:[\w]*Article|BlogPosting)$/i.test(String(type)))) continue;
      const headline = normalize(node.headline || node.name);
      const link = node.url || node.mainEntityOfPage?.['@id'] || node.mainEntityOfPage;
      // On a failed URL-only read there may be no resolved title yet. Keep
      // restriction evidence for backoff, never use these nodes to date a result.
      if (article.title === '' || (headline && headline === title) || link === publisherUrl) nodes.push(node);
    }
  }
  return nodes;
}

// A bare 日期 is only meaningful in a dedicated headline header. Never
// search the article text or walk past the immediately adjacent byline.
function headerDay($, title) {
  const heading = $('h1');
  if (heading.length !== 1 || normalize(heading.text()) !== normalize(title)) return null;
  const header = heading.parent('header,div');
  const info = heading.next('div,span,time');
  if (!header.length || !info.length || header.children().length !== 2) return null;
  const mark = node => [node.attribs.id, node.attribs.class].join(' ').replace(/_/g, '-');
  if (!header.is('header') && !/\b(?:head|header)\b/i.test(mark(header[0]))) return null;
  const scope = [...header.parents(), header[0], ...header.find('*')];
  if ($(scope).is('aside,nav,footer,a,template,form,[hidden],[aria-hidden="true"]') ||
      scope.some(node => /\b(?:related|recommend\w*|sidebar|hidden|d-none|event-date)\b/i.test(mark(node)) ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(node.attribs.style))) return null;
  const hasText = el => el.contents().toArray().some(node => node.type === 'text' && node.data.trim());
  const fields = info.children();
  if (hasText(header) || (fields.length && hasText(info)) || info.find(':not(span,time)').length) return null;
  const labels = (fields.length ? fields : info).toArray()
    .map(node => /^(?:日期|发布日期|发布时间)\s*[:：](.*)$/s.exec($(node).text().trim())).filter(Boolean);
  return labels.length === 1 ? publicationDay(labels[0][1]) : null;
}

function publisherMetadata(html, article, publisherUrl, mime) {
  const encoding = { transportLayerEncodingLabel: /charset\s*=\s*['"]?([^\s;'"]+)/i.exec(mime)?.[1] };
  const $ = cheerio.loadBuffer(html, { encoding });
  const nodes = articleNodes($, article, publisherUrl);
  const valid = day => day && day >= '1900-01-01';
  const metadata = $('head').find('meta[property="article:published_time"],meta[property="og:published_time"],meta[name="datePublished"],meta[name="pubdate"],meta[itemprop="datePublished"]')
    .toArray().map(node => $(node).attr('content'));
  const specific = $('article,main').find('time[itemprop="datePublished"],time.pubdate').toArray()
    .map(node => $(node).attr('datetime') || $(node).text());
  const wechat = [];
  if (new URL(publisherUrl).hostname === 'mp.weixin.qq.com') {
    const stamp = /\b(?:var|let|const)\s+ct\s*=\s*['"]?(\d{10})\b/.exec(html.toString('utf8'));
    if (stamp) {
      const time = Number(stamp[1]) * 1000;
      wechat.push(new Date(time).toISOString());
    }
  }
  const structured = nodes.filter(node => Object.hasOwn(node, 'datePublished')).map(node => node.datePublished);
  const tiers = [metadata, structured, specific, wechat];
  let publishedAt = null;
  for (const tier of tiers) {
    const days = new Set(tier.map(publicationDay).filter(valid));
    if (days.size) {
      if (days.size === 1) publishedAt = days.values().next().value;
      break;
    }
  }
  const title = $('title').first().text().trim();
  const restricted = nodes.some(node => node.isAccessibleForFree === false || node.isAccessibleForFree === 'false') ||
    /^(?:访问受限|访问验证|安全验证|人机验证|请先登录|仅限订阅用户|captcha|access denied|verify (?:that )?you are human|sign in required)(?:$|[\s:：｜|—-])/i.test(title);
  const loginForm = $('form input[type="password"]').length > 0;
  if (article.title && !restricted && !loginForm && !tiers.some(tier => tier.length)) {
    const day = headerDay($, article.title);
    if (valid(day)) publishedAt = day;
  }
  return { publishedAt, restricted, loginForm };
}

function restrictedError(response, now) {
  const error = Object.assign(Error('Publisher restricted the article request'), {
    code: 'SOURCE_RESTRICTED', status: response.statusCode, httpStatus: response.statusCode,
  });
  const value = response.headers['retry-after'];
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  if (Number.isFinite(delay) && delay > 0) error.retryAfter = delay;
  return error;
}

// Observe the same response being consumed by the existing parser, stopping at
// a bounded prefix. This does not issue a second request or change its profile.
async function fetchDiscoveryArticle(article, { open = openPublicHttps, now = Date.now() } = {}) {
  if (article.title == null) article = { ...article, title: '' };
  const chunks = [];
  let size = 0, mime = '', publisherUrl = article.url;
  const observe = async (url, options) => {
    const opened = await open(url, options);
    const { response } = opened;
    if (isRestricted({ status: response.statusCode })) {
      response.destroy();
      throw restrictedError(response, now);
    }
    mime = response.headers['content-type'] || '';
    publisherUrl = opened.url || url;
    if (response.statusCode === 200) {
      const iterator = response[Symbol.asyncIterator].bind(response);
      response[Symbol.asyncIterator] = async function* () {
        for await (const chunk of { [Symbol.asyncIterator]: iterator }) {
          if (size < HTML_SAMPLE) {
            const copy = Buffer.from(chunk.subarray(0, HTML_SAMPLE - size));
            chunks.push(copy);
            size += copy.length;
          }
          yield chunk;
        }
      };
    }
    return opened;
  };
  let content;
  try {
    content = article.title === '' ? await fetchUntitledContent(article.url, observe) : await fetchWebContent(article, observe);
  } catch (error) {
    if (chunks.length && !isRestricted(error)) {
      const { restricted, loginForm } = publisherMetadata(Buffer.concat(chunks), article, publisherUrl, mime);
      if (restricted || loginForm) throw restrictedError({ headers: {} }, now);
    }
    throw error;
  }
  const title = content.title || article.title;
  const { publishedAt, restricted, loginForm } = publisherMetadata(Buffer.concat(chunks), { title }, publisherUrl, mime);
  if (restricted || (article.title === '' && loginForm)) throw restrictedError({ headers: {} }, now);
  return { ...content, title, publishedAt };
}

module.exports = { fetchDiscoveryArticle };
